"""Load the knowledge graph into PostgreSQL (schema `ort`): with psycopg 3 when installed, else the psql client.

Tables: objects (one row per segmented object, with its box in feet, holder, slot and travel distance),
triples (every asserted and inferred RDF triple, numeric objects also as numbers), findings (the rules'),
class_labels (the ontology's labels and synonyms). Views and functions:

  ort.class_counts           instances per class, after reasoning (a crate counts as Load, Goods, PhysicalObject)
  ort.class_tree             the subclass hierarchy, by a recursive CTE over the asserted subClassOf triples
  ort.count_of('crates')     how many of a thing, by any of its names (skos:altLabel synonyms, plurals)
  ort.load_locations         every load with its rack, bay, level, side, position or pallet

    python -m app.knowledge build --scene-dir ... --postgres postgresql://user:pass@host/db
"""
from __future__ import annotations

import json
import os
import re
import subprocess

from .rdf import Lit

SCHEMA = r"""
create schema if not exists ort;
drop view if exists ort.class_counts, ort.class_tree, ort.load_locations cascade;
drop function if exists ort.count_of(text);
drop table if exists ort.triples, ort.objects, ort.findings, ort.class_labels cascade;
create table ort.objects (
  id text primary key, class text not null, ort_class text, label text, confidence real,
  x_min double precision, y_min double precision, z_min double precision,
  x_max double precision, y_max double precision, z_max double precision,
  host text, kind text, bay int, level int, side text, pos int, system text, nominal_size text, travel_ft double precision,
  attrs jsonb);
create table ort.triples (s text not null, p text not null, o text not null, o_num double precision, o_is_literal boolean not null, inferred boolean not null);
create table ort.findings (rule text, about text, other text, severity text, message text);
create table ort.class_labels (class text, label text, preferred boolean);
"""

POST = r"""
create index on ort.triples (s, p);
create index on ort.triples (p, o);
create index on ort.objects (class);
create view ort.class_counts as
  select o as class, count(distinct s) as n from ort.triples where p = 'rdf:type' and s like 'site:%' group by o;
create view ort.class_tree as
  with recursive t(class, ancestor, depth) as (
    select s, o, 1 from ort.triples where p = 'rdfs:subClassOf' and not inferred and o not like '\_:%'
    union
    select t.class, x.o, t.depth + 1 from t join ort.triples x on x.s = t.ancestor and x.p = 'rdfs:subClassOf' and not x.inferred
  ) select * from t;
create view ort.load_locations as
  select id, host, kind, bay, level, side, pos, round(travel_ft::numeric, 1) as travel_ft from ort.objects where class = 'load';
create function ort.count_of(word text) returns table(class text, label text, n bigint) language sql stable as $$
  select distinct c.class, l.label, c.n from ort.class_labels l join ort.class_counts c on c.class = l.class
  where lower(word) in (lower(l.label), lower(l.label) || 's', lower(l.label) || 'es', regexp_replace(lower(l.label), 'y$', 'ies'))
$$;
analyze ort.triples; analyze ort.objects;
"""


def _tsv(v) -> str:
    if v is None:
        return r"\N"
    if isinstance(v, bool):
        return "t" if v else "f"
    s = str(v)
    return s.replace("\\", "\\\\").replace("\t", "\\t").replace("\n", "\\n").replace("\r", "\\r")


def _copy(table: str, cols: list[str], rows) -> str:
    body = "\n".join("\t".join(_tsv(x) for x in r) for r in rows)
    return f"copy {table} ({', '.join(cols)}) from stdin;\n{body}\n\\.\n"


def sql_script(S: dict, G, triples_all: set, asserted: set, findings: list[dict], labels: list[tuple[str, str, bool]]) -> str:
    """The whole load as one psql script."""
    objs = []
    for o in S["objects"]:
        d = G.nodes[o["id"]] if o["id"] in G else {}
        st = o.get("storage") or {}
        m = o.get("mep") or {}
        objs.append([o["id"], o["class"], f"ort:{d.get('cls', 'UnclassifiedObject')}", d.get("label"), o.get("confidence"),
                     *o["bbox_min"], *o["bbox_max"], st.get("host"), st.get("kind"), st.get("bay"), st.get("level"), st.get("side"), st.get("pos"),
                     m.get("system"), m.get("size"), d.get("travelFt"),
                     json.dumps({k: v for k, v in o.items() if k in ("dims", "rack", "storage", "mep", "volume_cuft")}, separators=(",", ":"))])
    trip = []
    for s, p, o in triples_all:
        lit = isinstance(o, Lit)
        val = o.value if lit else o
        num = float(val) if lit and isinstance(val, (int, float)) and not isinstance(val, bool) else None
        trip.append([s, p, val if not isinstance(val, bool) else ("true" if val else "false"), num, lit, (s, p, o) not in asserted])
    return (SCHEMA
            + _copy("ort.objects", ["id", "class", "ort_class", "label", "confidence", "x_min", "y_min", "z_min", "x_max", "y_max", "z_max",
                                    "host", "kind", "bay", "level", "side", "pos", "system", "nominal_size", "travel_ft", "attrs"], objs)
            + _copy("ort.triples", ["s", "p", "o", "o_num", "o_is_literal", "inferred"], trip)
            + _copy("ort.findings", ["rule", "about", "other", "severity", "message"],
                    [[f["rule"], f["about"], f.get("other"), f["severity"], f["message"]] for f in findings])
            + _copy("ort.class_labels", ["class", "label", "preferred"], labels)
            + POST)


def driver() -> str:
    """'psycopg' (psycopg 3, pip install "psycopg[binary]") when installed, else 'psql' (the command-line client).
    ORT_PG_DRIVER=psql forces the client."""
    if os.environ.get("ORT_PG_DRIVER", "").strip().lower() != "psql":
        try:
            import psycopg  # noqa: F401
            return "psycopg"
        except ImportError:
            pass
    return "psql"


_COPY = re.compile(r"^(copy [^\n]+ from stdin);\n(.*?)\n\\\.\n", re.DOTALL | re.MULTILINE)


def load(dsn: str, script: str) -> str:
    """Run the load script against `dsn` in one transaction; returns the driver used."""
    if driver() == "psql":
        r = subprocess.run(["psql", dsn, "-v", "ON_ERROR_STOP=1", "-1", "-q", "-f", "-"], input=script, text=True, capture_output=True)
        if r.returncode:
            raise RuntimeError(f"psql failed: {r.stderr.strip()[:2000]}")
        return "psql"
    import psycopg

    with psycopg.connect(dsn) as conn, conn.cursor() as cur:  # commits on success, rolls back on error
        pos = 0
        for m in _COPY.finditer(script):
            if script[pos:m.start()].strip():
                cur.execute(script[pos:m.start()])
            with cur.copy(m.group(1)) as cp:
                if m.group(2):
                    cp.write(m.group(2) + "\n")
            pos = m.end()
        if script[pos:].strip():
            cur.execute(script[pos:])
    return "psycopg"


def query(dsn: str, sql: str) -> list[dict]:
    """Rows as dicts (PostgreSQL's JSON aggregation, so both drivers give identical values)."""
    wrapped = f"select coalesce(json_agg(q), '[]') from ({sql}) q"
    if driver() == "psql":
        r = subprocess.run(["psql", dsn, "-At", "-v", "ON_ERROR_STOP=1", "-c", wrapped], text=True, capture_output=True)
        if r.returncode:
            raise RuntimeError(r.stderr.strip())
        return json.loads(r.stdout or "[]")
    import psycopg

    with psycopg.connect(dsn) as conn:
        return conn.execute(wrapped).fetchone()[0]

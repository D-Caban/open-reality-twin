"""Command line:

    python -m app.knowledge build --scene-dir ../web/public/samples/warehouse [--update-scene] [--postgres DSN] [--owlrl]
    python -m app.knowledge sparql --scene-dir DIR "SELECT ?l WHERE { ?l a ort:Load } LIMIT 5"     (needs rdflib)
    python -m app.knowledge sql --postgres DSN "select * from ort.count_of('crates')"

build: segments loads into objects (--update-scene rewrites scene.json, scene_ft.json and voxels.json),
builds the networkx graph, runs the CLIPS rules and the OWL reasoner, and writes knowledge.json (the page),
knowledge.ttl (RDF), ontology.ttl, knowledge.graphml (networkx / Gephi) next to the scene; with --postgres
it also loads PostgreSQL.
"""
from __future__ import annotations

import argparse
import json
import shutil
import sys
import time
from pathlib import Path

from . import ONTOLOGY, build_knowledge, turtle, web_payload
from .graph import to_graphml
from .instances import add_loads
from .rdf import parse_turtle, reason, sparql, to_rdflib


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m app.knowledge")
    sub = ap.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("build")
    b.add_argument("--scene-dir", required=True)
    b.add_argument("--update-scene", action="store_true", help="segment loads and rewrite scene.json, scene_ft.json, voxels.json")
    b.add_argument("--exports", help="where knowledge.ttl, ontology.ttl and knowledge.graphml go (default: the scene dir)")
    b.add_argument("--postgres", help="PostgreSQL DSN to load (psycopg 3 if installed, else psql on PATH)")
    b.add_argument("--owlrl", action="store_true", help="use owlrl for the closure (pip install rdflib owlrl)")
    q = sub.add_parser("sparql")
    q.add_argument("--scene-dir", required=True)
    q.add_argument("query")
    s = sub.add_parser("sql")
    s.add_argument("--postgres", required=True)
    s.add_argument("query")
    a = ap.parse_args(argv)

    if a.cmd == "sql":
        from .postgres import query
        print(json.dumps(query(a.postgres, a.query), indent=1))
        return 0
    d = Path(a.scene_dir)
    if a.cmd == "sparql":
        data, _ = parse_turtle((d / "knowledge.ttl").read_text())  # --scene-dir: the folder holding knowledge.ttl
        onto, _ = parse_turtle(ONTOLOGY.read_text())
        closure, _ = reason(set(data) | set(onto))  # query what the page sees: asserted + inferred
        print(json.dumps(sparql(to_rdflib(closure), a.query), indent=1, default=str))
        return 0

    t0 = time.perf_counter()
    S = json.loads((d / "scene_ft.json").read_text())
    report: dict = {}
    if a.update_scene:
        from seg3d.voxcore import find_payload, read_payload, write_payload

        Sm = json.loads((d / "scene.json").read_text())
        vpath = find_payload(d)
        if vpath is None:
            raise SystemExit(f"No voxels.json or voxels.vxm in {d}")
        V = read_payload(vpath)
        report["instances"] = add_loads(Sm, S, V)
        for name, obj in (("scene.json", Sm), ("scene_ft.json", S)):
            (d / name).write_text(json.dumps(obj, separators=(",", ":")), encoding="utf-8")
        write_payload(vpath, V)
    K = build_knowledge(S, use_owlrl=a.owlrl)
    name = S.get("meta", {}).get("name", d.name)
    web = web_payload(K, name)
    (d / "knowledge.json").write_text(json.dumps(web, separators=(",", ":")), encoding="utf-8")
    ex = Path(a.exports) if a.exports else d
    ex.mkdir(parents=True, exist_ok=True)
    (ex / "knowledge.ttl").write_text(turtle(K, name), encoding="utf-8")
    shutil.copyfile(ONTOLOGY, ex / "ontology.ttl")
    if ex != d:
        shutil.copyfile(ONTOLOGY, d / "ontology.ttl")  # the page offers the ontology for download
    to_graphml(K["graph"], ex / "knowledge.graphml")
    if a.postgres:
        from .postgres import load, sql_script
        labels = [(c, v["label"], True) for c, v in K["vocab"]["classes"].items() if v["label"]]
        labels += [(c, alt, False) for c, v in K["vocab"]["classes"].items() for alt in v["alt"]]
        report["postgres"] = f"loaded with {load(a.postgres, sql_script(S, K['graph'], K['closure'], K['asserted'], K['findings'], labels))}"
    report.update({"graph": K["graph_stats"], "reasoning": K["reasoning"], "reasoner": K["reasoner"], "rule_engine": K["rule_engine"],
                   "findings": len(K["findings"]), "knowledge_json_kb": round((d / "knowledge.json").stat().st_size / 1024),
                   "seconds": round(time.perf_counter() - t0, 2)})
    print(json.dumps(report, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())

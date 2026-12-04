"""Knowledge layer for a segmented scan: instances, a networkx graph, OWL / RDF with reasoning, CLIPS rules,
PostgreSQL. `build_knowledge(scene_ft)` returns everything the page and the server need.

    graph.py      networkx MultiDiGraph: objects, slots, systems, aisles, doors; spatial relations; analytics
    ontology.ttl  the OWL ontology (classes, properties, synonyms, defined classes)
    rdf.py        Turtle in / out, OWL 2 RL reasoning (built in, or owlrl), rdflib + SPARQL when installed
    rules.clp     CLIPS rules (clipspy), with the same rules in rules.py when clipspy is not installed
    instances.py  loads (crates) segmented from the voxels into objects
    postgres.py   the graph into PostgreSQL (schema ort) through psql
"""
from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .graph import build_graph, stats
from .rdf import PREFIXES, TYPE, Lit, have_rdflib, parse_turtle, reason, write_turtle
from .rules import run_rules

ONTOLOGY = Path(__file__).with_name("ontology.ttl")
SKIP_ATTRS = {"cls", "bbox"}


def _lit(v: Any) -> Lit:
    if isinstance(v, bool):
        return Lit(v, "xsd:boolean")
    if isinstance(v, int):
        return Lit(v, "xsd:integer")
    if isinstance(v, float):
        return Lit(round(v, 4), "xsd:decimal")
    return Lit(str(v))


def graph_triples(G, findings: list[dict]) -> set:
    """The instance data as RDF: types, data properties, relations, findings."""
    T: set = set()
    for n, d in G.nodes(data=True):
        s = f"site:{n}"
        T.add((s, TYPE, f"ort:{d.get('cls', 'UnclassifiedObject')}"))
        T.add((s, "ort:id", Lit(str(n))))
        for k, v in d.items():
            if k in SKIP_ATTRS or v is None or k == "strayFromSystem":
                continue
            p = "rdfs:label" if k == "label" else f"ort:{k}"
            T.add((s, p, _lit(v)))
    for u, v, k in G.edges(keys=True):
        T.add((f"site:{u}", f"ort:{k}", f"site:{v}"))
    for i, f in enumerate(findings, 1):
        s = f"site:finding-{i}"
        T |= {(s, TYPE, "ort:Finding"), (s, "ort:rule", Lit(f["rule"])), (s, "ort:severity", Lit(f["severity"])),
              (s, "ort:message", Lit(f["message"])), (s, "ort:about", f"site:{f['about']}")}
        if f.get("other") not in (None, "none"):
            T.add((s, "ort:involves", f"site:{f['other']}"))
    return T


def vocabulary(onto: list) -> dict:
    """Labels, synonyms and parents of the ontology's classes and properties, for the page and the prompt."""
    classes: dict[str, dict] = {}
    props: dict[str, dict] = {}
    for s, p, o in onto:
        if str(s).startswith("_:"):
            continue
        if p == TYPE and o == "owl:Class":
            classes.setdefault(s, {"label": None, "alt": [], "parents": []})
        if p == TYPE and o in ("owl:ObjectProperty", "owl:DatatypeProperty"):
            props.setdefault(s, {"label": None, "kind": o.split(":")[1], "comment": None})
    for s, p, o in onto:
        if s in classes:
            if p == "rdfs:label":
                classes[s]["label"] = o.value
            elif p == "skos:altLabel":
                classes[s]["alt"].append(o.value)
            elif p == "rdfs:subClassOf" and not str(o).startswith("_:"):
                classes[s]["parents"].append(o)
        if s in props:
            if p == "rdfs:label":
                props[s]["label"] = o.value
            elif p == "rdfs:comment":
                props[s]["comment"] = o.value
            elif p == "owl:inverseOf":
                props[s]["inverse"] = o
    return {"classes": classes, "properties": props}


def build_knowledge(S: dict, use_owlrl: bool = False) -> dict:
    """Everything, from a scene graph in feet (with loads already segmented)."""
    G = build_graph(S)
    findings, engine = run_rules(G)
    onto, _ = parse_turtle(ONTOLOGY.read_text())
    data = graph_triples(G, findings)
    asserted = set(onto) | data
    if use_owlrl and have_rdflib():
        from .rdf import from_rdflib, owlrl_closure, to_rdflib  # full OWL 2 RL with owlrl
        g = to_rdflib(asserted)
        owlrl_closure(g)
        reasoner = "owlrl (OWL 2 RL)"
        closure = from_rdflib(g) | asserted
        closure = {t for t in closure if not (t[1] == TYPE and str(t[2]).startswith("_:"))}  # as the built-in reasoner
        rs = {"asserted": len(asserted), "total": len(closure), "inferred": len(closure - asserted)}
    else:
        closure, rs = reason(asserted)
        reasoner = "built-in OWL 2 RL subset"
    return {"graph": G, "findings": findings, "rule_engine": engine, "ontology": onto, "data": data, "asserted": asserted,
            "closure": closure, "reasoning": rs, "reasoner": reasoner, "vocab": vocabulary(onto), "graph_stats": stats(G)}


def web_payload(K: dict, scene_name: str) -> dict:
    """knowledge.json for the page: a dictionary-encoded triple table (asserted first) plus the vocabulary."""
    terms: list = []
    index: dict = {}

    def code(t) -> int:
        key = ("L", t.value, t.datatype) if isinstance(t, Lit) else ("I", t)
        if key not in index:
            index[key] = len(terms)
            if isinstance(t, Lit):
                v = t.value
                terms.append(v if isinstance(v, (bool, int, float)) else {"s": str(v)})
            else:
                terms.append(t)
        return index[key]

    flat: list[int] = []
    asserted = sorted(K["asserted"], key=str)
    inferred = sorted(K["closure"] - K["asserted"], key=str)
    for s, p, o in [*asserted, *inferred]:
        if str(s).startswith("_:") or str(o).startswith("_:"):
            continue  # anonymous restriction plumbing
        flat += [code(s), code(p), code(o)]
    n_asserted = sum(1 for t in asserted if not (str(t[0]).startswith("_:") or str(t[2]).startswith("_:")))
    return {
        "version": 1, "scene": scene_name, "generated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "prefixes": PREFIXES, "terms": terms, "triples": flat, "asserted": n_asserted,
        "vocab": K["vocab"], "findings": K["findings"], "rule_engine": K["rule_engine"], "reasoner": K["reasoner"],
        "stats": {**K["graph_stats"], "triples": len(flat) // 3, "inferred": len(flat) // 3 - n_asserted},
    }


def turtle(K: dict, scene_name: str) -> str:
    return write_turtle(K["data"], f"{scene_name}: instance data (asserted). Load with ontology.ttl and run an OWL 2 RL reasoner for the inferred triples.")

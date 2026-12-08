"""Knowledge layer on the bundled warehouse: loads as instances, the graph, reasoning, rules, Turtle, PostgreSQL.

    cd api && python -m pytest tests/test_knowledge.py -q
    ORT_TEST_PG=postgresql://ort:ort@localhost/ort python -m pytest ...   # also loads and queries PostgreSQL
"""
from __future__ import annotations

import copy
import importlib.util
import json
import os
import shutil
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.knowledge import ONTOLOGY, build_knowledge, turtle, web_payload  # noqa: E402
from app.knowledge.instances import add_loads  # noqa: E402
from app.knowledge.rdf import TYPE, parse_turtle, reason  # noqa: E402
from app.knowledge.rules import _python_rules, facts, thresholds  # noqa: E402

SAMPLE = Path(__file__).resolve().parents[2] / "web/public/samples/warehouse"


@pytest.fixture(scope="module")
def scenes():
    from seg3d.voxcore import find_payload, read_payload

    return (*(json.loads((SAMPLE / n).read_text()) for n in ("scene.json", "scene_ft.json")),
            read_payload(find_payload(SAMPLE)))


@pytest.fixture(scope="module")
def K(scenes):
    return build_knowledge(scenes[1])


def test_loads_are_instances_and_idempotent(scenes):
    sm, sf, v = (copy.deepcopy(x) for x in scenes)
    r1 = add_loads(sm, sf, v)
    r2 = add_loads(sm, sf, v)
    assert r1 == r2 == {"loads": 337, "in_racks": 330, "on_floor_pallets": 7}
    loads = [o for o in sf["objects"] if o["class"] == "load"]
    assert len(loads) == 337 and len(sm["objects"]) == len(sf["objects"])
    # every rack load is one pallet position: about 4 ft on each side
    for o in loads:
        if o["storage"]["kind"] == "rack":
            assert 3.5 < o["dims"]["height"] < 5 and 3.5 < o["dims"]["length"] < 5, o["id"]
    # the voxels agree with the slot record everywhere
    for r in (o for o in sf["objects"] if o["class"] == "rack"):
        for s in r["rack"]["slots"]:
            assert bool(s["occupied"]) == ("load" in s)


def test_reasoner_infers_defined_classes_and_closures(K):
    T = K["closure"]
    assert ("site:L332", TYPE, "ort:FloorLoad") in T and ("site:P3", TYPE, "ort:LoadedPallet") in T
    assert ("site:L1", TYPE, "ort:RackedLoad") in T and ("site:L1", TYPE, "ort:Goods") in T
    assert ("site:L1", "ort:locatedIn", "site:R1") in T and ("site:L1", "ort:locatedIn", "site:S1") in T  # storedIn ⊑ locatedIn, transitive
    assert ("site:R1", "ort:contains", "site:L1") in T  # inverse
    occupied = {s for s, p, o in T if p == TYPE and o == "ort:OccupiedSlot"}
    assert len(occupied) == 330
    fp = {s for s, p, o in T if p == TYPE and o == "ort:FireProtectionElement"}
    assert len(fp) == 137


def test_synonyms_find_loads(K):
    alt = {o.value for s, p, o in K["ontology"] if s == "ort:Load" and p == "skos:altLabel"}
    assert {"crate", "box", "carton"} <= alt


def test_rules_python_matches_thresholds(K):
    t = thresholds()
    assert t["sprinkler-clearance-ft"] == 1.5 and t["aisle-headroom-ft"] == 22.0
    got = {(f["rule"], f["about"]) for f in _python_rules(facts(K["graph"]))}
    assert got == {("empty-pallet", "P1"), ("empty-pallet", "P2"), ("empty-pallet", "P7"), ("tall-floor-stack", "L337")}


def test_turtle_round_trip_and_web_payload(K):
    ttl = turtle(K, "warehouse")
    back, _ = parse_turtle(ttl)
    assert len(back) == len(K["data"])
    web = web_payload(K, "warehouse")
    assert web["asserted"] < len(web["triples"]) // 3 and web["vocab"]["classes"]["ort:Load"]["label"] == "load"
    onto, _ = parse_turtle(ONTOLOGY.read_text())
    _, st = reason(onto)
    assert st["inferred"] > 0


@pytest.mark.skipif(not os.environ.get("ORT_TEST_PG") or not shutil.which("psql"), reason="set ORT_TEST_PG to a PostgreSQL DSN")
@pytest.mark.parametrize("drv", ["psycopg", "psql"])
def test_postgres(K, scenes, drv, monkeypatch):
    if drv == "psycopg":
        pytest.importorskip("psycopg")
    monkeypatch.setenv("ORT_PG_DRIVER", drv)
    from app.knowledge.postgres import driver, load, query, sql_script

    assert driver() == drv

    labels = [(c, v["label"], True) for c, v in K["vocab"]["classes"].items() if v["label"]]
    labels += [(c, a, False) for c, v in K["vocab"]["classes"].items() for a in v["alt"]]
    dsn = os.environ["ORT_TEST_PG"]
    assert load(dsn, sql_script(scenes[1], K["graph"], K["closure"], K["asserted"], K["findings"], labels)) == drv
    assert query(dsn, "select n from ort.count_of('crates')") == [{"n": 337}]
    assert query(dsn, "select count(*) as n from ort.load_locations where host = 'R2' and level = 3") == [{"n": 28}]
    tree = [r["ancestor"] for r in query(dsn, "select ancestor from ort.class_tree where class = 'ort:Load' order by depth")]
    assert tree[:2] == ["ort:Goods", "ort:PhysicalObject"]


# --------------------------------------------------------------- optional engines (run when installed)
@pytest.mark.skipif(importlib.util.find_spec("clips") is None, reason="pip install clipspy")
def test_clips_engine_matches_python_rules(K):
    from app.knowledge.rules import run_rules

    found, engine = run_rules(K["graph"])
    assert engine == "clips"
    assert found == _python_rules(facts(K["graph"]))


@pytest.mark.skipif(importlib.util.find_spec("owlrl") is None, reason="pip install rdflib owlrl")
def test_owlrl_closure_contains_builtin_closure(K, scenes):
    full = build_knowledge(scenes[1], use_owlrl=True)
    assert full["reasoner"].startswith("owlrl")
    assert K["closure"] <= full["closure"]  # the built-in subset never infers what full OWL 2 RL does not
    assert full["reasoning"]["inferred"] >= K["reasoning"]["inferred"] > 0
    # owlrl's generalized-RDF bookkeeping is dropped
    assert not any(p == "owl:sameAs" and s == o for s, p, o in full["closure"])
    web = web_payload(full, "warehouse")
    assert web["stats"]["inferred"] > 0


@pytest.mark.skipif(importlib.util.find_spec("rdflib") is None, reason="pip install rdflib")
def test_server_sparql_sees_inferences(tmp_path, K):
    from app.main import _reasoned_graph
    from app.knowledge.rdf import sparql

    ttl = tmp_path / "knowledge.ttl"
    ttl.write_text(turtle(K, "warehouse"))
    g = _reasoned_graph(str(ttl), ttl.stat().st_mtime_ns)
    n = sparql(g, "SELECT (COUNT(?x) AS ?n) WHERE { ?x a ort:Goods }")["rows"][0]["n"]
    assert n == 337
    assert sparql(g, "ASK { site:R1 ort:contains site:L1 }") == {"boolean": True}

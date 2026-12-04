"""Expert rules over the knowledge graph: CLIPS (rules.clp, run with clipspy) or the same rules in Python.

`pip install clipspy` gives the real CLIPS engine (clipspy is the maintained Python binding for CLIPS;
the older PyCLIPS only runs on Python 2). Without it, `run_rules` applies the same rules in Python, with
the thresholds read from the defglobals in rules.clp, so both paths give the same findings.
"""
from __future__ import annotations

import re
from pathlib import Path

import networkx as nx

CLP = Path(__file__).with_name("rules.clp")
MEP = {"pipe", "duct", "cable_tray", "conduit", "light", "sprinkler", "diffuser", "hanger", "fitting", "mep"}


def thresholds() -> dict[str, float]:
    return {m.group(1): float(m.group(2)) for m in re.finditer(r"\?\*([\w-]+)\*\s*=\s*([\d.]+)", CLP.read_text())}


def facts(G: nx.MultiDiGraph) -> dict[str, list[dict]]:
    """The facts the rules read, from the graph."""
    out: dict[str, list[dict]] = {"element": [], "over": [], "in-aisle": [], "aisle": []}
    host = {u: v for u, v, k in G.edges(keys=True) if k in ("storedIn", "on")}
    kind = {u: ("rack" if k == "storedIn" else "pallet") for u, v, k in G.edges(keys=True) if k in ("storedIn", "on")}
    for n, d in G.nodes(data=True):
        if "className" not in d:
            continue
        out["element"].append({"id": n, "class": d["className"], "bottom": d.get("bottomFt", 0.0), "top": d.get("topFt", 0.0),
                              "height": d.get("heightFt", 0.0), "host": host.get(n, "none"), "kind": kind.get(n, "none"),
                              "utilization": d.get("utilization", -1.0) if d.get("utilization") is not None else -1.0,
                              "stray": bool(d.get("strayFromSystem"))})
    lowest: dict[str, tuple[float, str]] = {}
    for u, v, k, d in G.edges(keys=True, data=True):
        if k == "over" and "clearanceFt" in d:
            out["over"].append({"upper": u, "lower": v, "clearance": d["clearanceFt"]})
        elif k == "over" and G.nodes[v].get("cls") == "Aisle":
            z = G.nodes[u].get("bottomFt", 999.0)
            if v not in lowest or z < lowest[v][0]:
                lowest[v] = (z, u)
        elif k == "inAisle":
            out["in-aisle"].append({"id": u, "aisle": v})
    for n, d in G.nodes(data=True):
        if d.get("cls") == "Aisle":
            z, by = lowest.get(n, (999.0, "none"))
            out["aisle"].append({"id": n, "lowest": z, "by": by})
    return out


def _clips_value(v) -> str:
    if isinstance(v, bool):
        return "TRUE" if v else "FALSE"
    if isinstance(v, (int, float)):
        return repr(float(v))
    s = str(v)
    return s if re.fullmatch(r"[A-Za-z][\w-]*", s) else '"' + s.replace('"', '\\"') + '"'


def run_rules(G: nx.MultiDiGraph) -> tuple[list[dict], str]:
    """Findings, and which engine produced them ('clips' or 'python')."""
    F = facts(G)
    try:
        import clips  # clipspy
    except ImportError:
        return _python_rules(F), "python"
    env = clips.Environment()
    env.load(str(CLP))
    env.reset()
    for tmpl, rows in F.items():
        for r in rows:
            env.assert_string(f"({tmpl} " + " ".join(f"({k} {_clips_value(v)})" for k, v in r.items()) + ")")
    env.run()
    out = []
    for f in env.facts():
        if f.template.name == "finding":
            out.append({k: (str(v) if not isinstance(v, (int, float)) else v) for k, v in dict(f).items()})
    return sorted(out, key=lambda x: (x["rule"], x["about"])), "clips"


def _python_rules(F: dict[str, list[dict]]) -> list[dict]:
    t = thresholds()
    objs = {o["id"]: o for o in F["element"]}
    out: list[dict] = []

    def add(rule, about, severity, message, other="none"):
        out.append({"rule": rule, "about": about, "other": other, "severity": severity, "message": message})

    loads_on = {o["host"] for o in F["element"] if o["class"] == "load"}
    for o in F["element"]:
        u = o["utilization"]
        if o["class"] == "rack" and u >= t["near-capacity"]:
            add("rack-near-capacity", o["id"], "warning", f"{o['id']} is {round(100 * u)}% full")
        if o["class"] == "rack" and 0 <= u < t["under-used"]:
            add("rack-under-used", o["id"], "info", f"{o['id']} is only {round(100 * u)}% full")
        if o["class"] == "pallet" and o["id"] not in loads_on:
            add("empty-pallet", o["id"], "info", f"{o['id']} has no load on it")
        if o["class"] == "load" and o["kind"] == "pallet" and o["height"] > t["floor-stack-ft"]:
            add("tall-floor-stack", o["id"], "warning", f"{o['id']} stands {round(o['height'], 1)} ft tall on the floor: check stacking stability")
        if o["stray"]:
            add("stray-mep-element", o["id"], "warning", f"{o['id']} ({o['class']}) is not connected to the rest of its system")
    for r in F["over"]:
        s, low = objs.get(r["upper"]), objs.get(r["lower"])
        if s and low and s["class"] == "sprinkler" and low["class"] == "load" and r["clearance"] < t["sprinkler-clearance-ft"]:
            add("sprinkler-clearance", low["id"], "high", f"{low['id']} is {round(12 * r['clearance'])} in below sprinkler {s['id']}; 18 in required", s["id"])
    for r in F["in-aisle"]:
        o = objs.get(r["id"])
        if o and o["class"] in ("pallet", "load", "equipment", "object", "furniture"):
            add("obstruction-in-aisle", o["id"], "warning", f"{o['id']} ({o['class']}) stands in aisle {r['aisle']}", r["aisle"])
    for a in F["aisle"]:
        if a["lowest"] < t["aisle-headroom-ft"]:
            add("low-aisle-headroom", a["id"], "warning", f"Aisle {a['id']} has {round(a['lowest'], 1)} ft of headroom under {a['by']}", a["by"])
    return sorted(out, key=lambda x: (x["rule"], x["about"]))

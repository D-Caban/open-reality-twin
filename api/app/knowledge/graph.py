"""The scene as a knowledge graph (networkx MultiDiGraph), with the spatial relations worked out.

Nodes: every segmented object (loads included), rack slots, MEP systems, aisles, doors, spaces.
Edges (key = the ontology property): partOf, connectsTo, hangsFrom, storedIn, inSlot, slotOf, on,
locatedIn, inAisle, accessedFrom, over, adjacentTo, between, nearestDoor.

Spatial joins are sweep-and-prune on x (O(n log n + k)), so a scan with tens of thousands of objects stays
fast. networkx then answers the graph questions: which aisle reaches which rack faces, the walking distance
from every load to the nearest door (Dijkstra over an aisle graph), and whether each MEP system is one
connected run or has stray parts.
"""
from __future__ import annotations

from typing import Any

import networkx as nx
import numpy as np

CLASS_IRI = {
    "column": "Column", "wall": "Wall", "partition": "Partition", "rack": "Rack", "load": "Load", "forklift": "Forklift",
    "pallet": "Pallet", "furniture": "Furniture", "object": "UnclassifiedObject", "chair": "Chair", "table": "Table",
    "pipe": "Pipe", "duct": "Duct", "cable_tray": "CableTray", "conduit": "Conduit", "light": "LightFixture",
    "sprinkler": "SprinklerHead", "diffuser": "Diffuser", "hanger": "Hanger", "fitting": "Fitting", "mep": "MEPElement",
    "equipment": "Equipment", "unclassified": "UnclassifiedObject",
}
SYSTEM_IRI = {"fire_protection": "FireProtectionSystem", "hvac_supply": "HVACSupplySystem", "hvac_return": "HVACReturnSystem",
              "electrical": "ElectricalSystem", "lighting": "LightingSystem", "plumbing": "PlumbingSystem"}
MEP = {"pipe", "duct", "cable_tray", "conduit", "light", "sprinkler", "diffuser", "hanger", "fitting", "mep"}
SOLID = {"column", "rack", "pallet", "load", "forklift", "equipment", "furniture", "object", "table", "chair", "partition"}


def slot_id(rack: str, s: dict) -> str:
    return f"{rack}-B{s['bay']}-L{s['level']}-{s['side']}{s['pos']}"


def _sweep(boxes: list[tuple[str, np.ndarray, np.ndarray]], margin: float):
    """Pairs of boxes within `margin` ft on every axis."""
    order = sorted(boxes, key=lambda b: b[1][0])
    open_: list[tuple[str, np.ndarray, np.ndarray]] = []
    for b in order:
        open_ = [a for a in open_ if a[2][0] + margin >= b[1][0]]
        for a in open_:
            gap = np.maximum(a[1] - b[2], b[1] - a[2])
            if (gap <= margin).all():
                yield a[0], b[0], gap
        open_.append(b)


def build_graph(S: dict) -> nx.MultiDiGraph:
    G = nx.MultiDiGraph(name=S.get("meta", {}).get("name", "scene"), units="ft")
    objs = S["objects"]
    byid = {o["id"]: o for o in objs}

    def add_node(n: str, cls: str, **attrs: Any) -> None:
        G.add_node(n, cls=cls, **{k: v for k, v in attrs.items() if v is not None})

    # ---------------------------------------------------------------- nodes
    for o in objs:
        lo, hi = np.asarray(o["bbox_min"], float), np.asarray(o["bbox_max"], float)
        m = o.get("mep") or {}
        r = o.get("rack") or {}
        st = o.get("storage") or {}
        add_node(o["id"], CLASS_IRI.get(o["class"], "UnclassifiedObject"), className=o["class"], label=f"{o['id']} {o.get('label') or o['class'].replace('_', ' ')}",
                 confidence=round(float(o.get("confidence", 0)), 2), xFt=round(float((lo[0] + hi[0]) / 2), 2), yFt=round(float((lo[1] + hi[1]) / 2), 2),
                 bottomFt=round(float(m.get("bottom_elev_ft", lo[2])), 2), topFt=round(float(m.get("top_elev_ft", hi[2])), 2),
                 heightFt=round(float(hi[2] - lo[2]), 2), lengthFt=round(float(max(hi[0] - lo[0], hi[1] - lo[1])), 2),
                 widthFt=round(float(min(hi[0] - lo[0], hi[1] - lo[1])), 2), volumeCuFt=o.get("volume_cuft"),
                 nominalSize=m.get("size"), runLengthFt=round(float(m["length_ft"]), 1) if m.get("length_ft") else None,
                 slotsTotal=r.get("slots_total"), slotsOccupied=r.get("slots_occupied"), utilization=r.get("utilization"),
                 bay=st.get("bay"), level=st.get("level"), side=st.get("side"), position=st.get("pos"),
                 bbox=(lo, hi))
    for s in S.get("systems", []):
        add_node(s["id"], SYSTEM_IRI.get(s.get("type", ""), "System"), label=f"{s['id']} {s.get('label', '')}".strip(), confidence=s.get("confidence"))
    for sp in S.get("spaces", []):
        add_node(sp["id"], "Zone", label=f"{sp['id']} {sp.get('label', sp.get('name', 'space'))}", areaSqFt=sp.get("area_ft2") or sp.get("area"))
    for a in S.get("aisles", []):
        add_node(a["id"], "Aisle", label=f"aisle {a['id']}", widthFt=a.get("width"), lengthFt=a.get("length"),
                 xFt=round((a["x_range"][0] + a["x_range"][1]) / 2, 2), yFt=round((a["y_range"][0] + a["y_range"][1]) / 2, 2))
        for r in a.get("between", []):
            G.add_edge(a["id"], r, key="between")
    for d in S.get("doors", []):
        add_node(d["id"], "Door", label=f"door {d['id']}", widthFt=d.get("width"), heightFt=d.get("height"), xFt=d["center"][0], yFt=d["center"][1])

    # ---------------------------------------------------------------- stated relations
    for o in objs:
        m = o.get("mep") or {}
        if m.get("system") and m["system"] in G:
            G.add_edge(o["id"], m["system"], key="partOf")
        for x in m.get("connects_to") or []:
            if x in byid:
                G.add_edge(o["id"], x, key="connectsTo")
        for x in m.get("holds") or []:
            if x in byid:
                G.add_edge(x, o["id"], key="hangsFrom")
        if o.get("space") and o["space"] in G:
            G.add_edge(o["id"], o["space"], key="locatedIn")
        st = o.get("storage") or {}
        if st.get("kind") == "rack":
            G.add_edge(o["id"], st["host"], key="storedIn")
        elif st.get("kind") == "pallet":
            G.add_edge(o["id"], st["host"], key="on")
        r = o.get("rack") or {}
        for s in r.get("slots", []):
            sid = slot_id(o["id"], s)
            add_node(sid, "RackSlot", label=f"{o['id']} bay {s['bay']} level {s['level']} side {s['side']} position {s['pos']}",
                     bay=s["bay"], level=s["level"], side=s["side"], position=s["pos"], occupied=bool(s.get("occupied")),
                     xFt=s["center"][0], yFt=s["center"][1], bottomFt=None)
            G.add_edge(sid, o["id"], key="slotOf")
            if s.get("load") in byid:
                G.add_edge(s["load"], sid, key="inSlot")

    # ---------------------------------------------------------------- worked-out spatial relations
    aisles = S.get("aisles", [])
    for o in objs:
        if o["class"] in MEP:
            continue
        cx, cy = (o["bbox_min"][0] + o["bbox_max"][0]) / 2, (o["bbox_min"][1] + o["bbox_max"][1]) / 2
        for a in aisles:
            if a["x_range"][0] <= cx <= a["x_range"][1] and a["y_range"][0] <= cy <= a["y_range"][1]:
                G.add_edge(o["id"], a["id"], key="inAisle")

    # the aisle a slot (and its load) is picked from: the nearest aisle beside it that spans it
    for n, d in list(G.nodes(data=True)):
        if d.get("cls") != "RackSlot":
            continue
        best, gap = None, 1e9
        for a in aisles:
            if not (a["x_range"][0] - 1 <= d["xFt"] <= a["x_range"][1] + 1):
                continue
            g = 0 if a["y_range"][0] <= d["yFt"] <= a["y_range"][1] else min(abs(d["yFt"] - a["y_range"][0]), abs(d["yFt"] - a["y_range"][1]))
            if g < gap:
                best, gap = a["id"], g
        if best and gap < 8:
            G.add_edge(n, best, key="accessedFrom")
            for ld, _, k in G.in_edges(n, keys=True):
                if k == "inSlot":
                    G.add_edge(ld, best, key="accessedFrom")

    # MEP over aisles, racks and loads (in plan, and above them)
    mep = [o for o in objs if o["class"] in MEP]
    below = [o for o in objs if o["class"] in ("rack", "load", "pallet", "forklift", "equipment")]
    if mep and below:
        M = np.array([[*o["bbox_min"][:2], *o["bbox_max"][:2], (o.get("mep") or {}).get("bottom_elev_ft", o["bbox_min"][2])] for o in mep])
        B = np.array([[*o["bbox_min"][:2], *o["bbox_max"][:2], o["bbox_max"][2]] for o in below])
        ov = (M[:, None, 0] < B[None, :, 2]) & (B[None, :, 0] < M[:, None, 2]) & (M[:, None, 1] < B[None, :, 3]) & (B[None, :, 1] < M[:, None, 3]) & (M[:, None, 4] >= B[None, :, 4] - 0.05)
        for i, j in zip(*np.nonzero(ov)):
            G.add_edge(mep[i]["id"], below[j]["id"], key="over", clearanceFt=round(float(M[i, 4] - B[j, 4]), 2))
    for o in mep:
        for a in aisles:
            if o["bbox_min"][0] < a["x_range"][1] and a["x_range"][0] < o["bbox_max"][0] and o["bbox_min"][1] < a["y_range"][1] and a["y_range"][0] < o["bbox_max"][1]:
                G.add_edge(o["id"], a["id"], key="over")

    # touching solids (within 1 ft): pallets, loads, racks, columns ...
    solid = [(o["id"], np.asarray(o["bbox_min"], float), np.asarray(o["bbox_max"], float)) for o in objs if o["class"] in SOLID]
    for a, b, gap in _sweep(solid, 1.0):
        # a load and its own rack or pallet are already related; neighbours in a rack are what this adds
        if G.has_edge(a, b) or G.has_edge(b, a):
            continue
        G.add_edge(a, b, key="adjacentTo", gapFt=round(float(max(0.0, gap.max())), 2))

    _travel(G, S)
    _systems(G, S)
    return G


def _travel(G: nx.MultiDiGraph, S: dict) -> None:
    """Walking distance (ft) to the nearest door: down the aisle to an end, then along the cross aisle."""
    doors = S.get("doors", [])
    aisles = S.get("aisles", [])
    if not doors:
        return
    W = nx.Graph()
    ends = {}
    for a in aisles:
        ym = (a["y_range"][0] + a["y_range"][1]) / 2
        for side, x in (("w", a["x_range"][0]), ("e", a["x_range"][1])):
            ends[(a["id"], side)] = (x, ym)
            W.add_node((a["id"], side))
        W.add_edge((a["id"], "w"), (a["id"], "e"), weight=a["x_range"][1] - a["x_range"][0])
    for (k1, p1) in ends.items():  # cross aisles: ends on the same side are connected
        for (k2, p2) in ends.items():
            if k1 < k2 and k1[1] == k2[1]:
                W.add_edge(k1, k2, weight=abs(p1[1] - p2[1]) + abs(p1[0] - p2[0]))
    for d in doors:
        W.add_node(d["id"])
        for k, p in ends.items():
            W.add_edge(d["id"], k, weight=abs(p[0] - d["center"][0]) + abs(p[1] - d["center"][1]))
    dist, src = {}, {}
    for d in doors:
        for k, v in nx.single_source_dijkstra_path_length(W, d["id"], weight="weight").items():
            if k not in dist or v < dist[k]:
                dist[k], src[k] = v, d["id"]
    for n, data in G.nodes(data=True):
        if data.get("cls") not in ("Load", "Pallet", "Rack", "Forklift", "RackSlot"):
            continue
        x, y = data.get("xFt"), data.get("yFt")
        if x is None:
            continue
        aisle = next((v for _, v, k in G.out_edges(n, keys=True) if k == "accessedFrom"), None)
        best, door = None, None
        if aisle:
            for side in ("w", "e"):
                k = (aisle, side)
                if k in dist:
                    t = abs(ends[k][0] - x) + abs(ends[k][1] - y) + dist[k]
                    if best is None or t < best:
                        best, door = t, src[k]
        for d in doors:  # straight across open floor
            t = abs(d["center"][0] - x) + abs(d["center"][1] - y)
            if not aisle and (best is None or t < best):
                best, door = t, d["id"]
        if best is not None:
            data["travelFt"] = round(best, 1)
            G.add_edge(n, door, key="nearestDoor")


def _systems(G: nx.MultiDiGraph, S: dict) -> None:
    """Connectivity of each MEP system: its parts as a graph of connectsTo / hangsFrom edges."""
    for s in S.get("systems", []):
        els = [e for e in s.get("elements", []) if e in G]
        H = nx.Graph()
        H.add_nodes_from(els)
        for u, v, k in G.subgraph(els).edges(keys=True):
            if k in ("connectsTo", "hangsFrom"):
                H.add_edge(u, v)
        comps = sorted(nx.connected_components(H), key=len, reverse=True)
        if H.number_of_edges() == 0:  # free-standing terminals (light fixtures): nothing is meant to connect
            G.nodes[s["id"]]["components"] = len(comps)
            G.nodes[s["id"]]["elements"] = len(els)
            continue
        G.nodes[s["id"]]["components"] = len(comps)
        G.nodes[s["id"]]["elements"] = len(els)
        for c in comps[1:]:
            for e in c:
                G.nodes[e]["strayFromSystem"] = True


def stats(G: nx.MultiDiGraph) -> dict:
    keys: dict[str, int] = {}
    for _, _, k in G.edges(keys=True):
        keys[k] = keys.get(k, 0) + 1
    cls: dict[str, int] = {}
    for _, d in G.nodes(data=True):
        cls[d.get("cls", "?")] = cls.get(d.get("cls", "?"), 0) + 1
    return {"nodes": G.number_of_nodes(), "edges": G.number_of_edges(), "edges_by_relation": dict(sorted(keys.items())), "nodes_by_class": dict(sorted(cls.items()))}


def to_graphml(G: nx.MultiDiGraph, path) -> None:
    """GraphML (Gephi, yEd, Neo4j import): scalar attributes only."""
    H = nx.MultiDiGraph()
    for n, d in G.nodes(data=True):
        H.add_node(n, **{k: v for k, v in d.items() if isinstance(v, (str, int, float, bool))})
    for u, v, k, d in G.edges(keys=True, data=True):
        H.add_edge(u, v, key=k, relation=k, **{a: b for a, b in d.items() if isinstance(b, (str, int, float, bool))})
    nx.write_graphml(H, path)

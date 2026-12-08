"""Scene graph interop: NetworkX graph and OpenUSD stage.

Following the "semantic point cloud -> scene graph -> OpenUSD" pattern (F. Poux, 3D Geodata Academy):
every object, space, MEP element and system becomes a node / prim carrying its class, confidence and
measurements, and every relation (in, connects_to, supported_by, part_of, serves, next_to, on_top_of,
blocks) becomes an edge / USD relationship, so the same graph can feed NetworkX analysis, an LLM, or
Omniverse / any USD tool.

    to_networkx(scene)            -> networkx.MultiDiGraph          (pip install networkx)
    write_usd(scene, "out.usda")  -> OpenUSD stage (.usda / .usdc)  (pip install usd-core)

Works on metric scene.json (seg3d scene) and imperial scene.json (seg3d voxelize / the app).
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

_SCALAR = (int, float, str, bool)


def _units(scene: dict) -> tuple[str, float]:
    """('m' | 'ft', metres per unit); imperial scenes measure z from the floor."""
    return ("ft", 0.3048) if scene.get("meta", {}).get("units") == "ft" else ("m", 1.0)


def _flat_attrs(o: dict) -> dict[str, Any]:
    out = {k: v for k, v in o.items() if isinstance(v, _SCALAR)}
    for k, v in (o.get("mep") or {}).items():
        if isinstance(v, _SCALAR) and v is not None:
            out[f"mep_{k}"] = v
    if o.get("dims"):
        out.update({f"dim_{k}": v for k, v in o["dims"].items()})
    if "rack" in o:
        out.update({f"rack_{k}": v for k, v in o["rack"].items() if isinstance(v, _SCALAR)})
    return out


# ------------------------------------------------------------------ NetworkX
def to_networkx(scene: dict):
    """MultiDiGraph: nodes = objects, spaces, doors, aisles, systems (attribute `kind`); edges = relations
    (attribute `p`, plus width / gap where the relation carries one)."""
    import networkx as nx

    G = nx.MultiDiGraph(name=scene.get("meta", {}).get("name", "scan"), units=_units(scene)[0])
    for o in scene.get("objects", []):
        G.add_node(o["id"], kind="mep_element" if "mep" in o else "object", **_flat_attrs(o))
    for sp in scene.get("spaces", []):
        G.add_node(sp["id"], kind="space", **{k: v for k, v in sp.items() if isinstance(v, _SCALAR)})
    for d in scene.get("doors", []):
        G.add_node(d["id"], kind="door", **{k: v for k, v in d.items() if isinstance(v, _SCALAR)})
    for a in scene.get("aisles", []):
        G.add_node(a["id"], kind="aisle", **{k: v for k, v in a.items() if isinstance(v, _SCALAR)})
    for sy in scene.get("systems", []):
        G.add_node(sy["id"], kind="system", **{k: v for k, v in sy.items() if isinstance(v, _SCALAR)})
    for r in scene.get("relations", []):
        G.add_edge(r["s"], r["o"], key=r["p"], p=r["p"], **{k: v for k, v in r.items() if k not in ("s", "p", "o") and isinstance(v, _SCALAR)})
    for o in scene.get("objects", []):  # hangers record what they hold, not always mirrored in relations
        for h in (o.get("mep") or {}).get("holds", []):
            if not G.has_edge(h, o["id"], key="supported_by"):
                G.add_edge(h, o["id"], key="supported_by", p="supported_by")
    return G


def write_graph(scene: dict, path: str | Path) -> Path:
    """GraphML (.graphml, opens in Gephi / yEd / NetworkX) or node-link JSON (.json)."""
    import json

    import networkx as nx
    from networkx.readwrite import json_graph

    path = Path(path)
    G = to_networkx(scene)
    if path.suffix.lower() == ".json":
        path.write_text(json.dumps(json_graph.node_link_data(G, edges="links")), encoding="utf-8")
    else:
        nx.write_graphml(G, path)
    return path


# ------------------------------------------------------------------ OpenUSD
def write_usd(scene: dict, path: str | Path, meshes: dict | None = None, structure: list | None = None) -> Path:
    """OpenUSD stage of the scene graph for Omniverse / Isaac Sim: Z up, metres, materials, semantics
    labels and physics (see seg3d.scene.omniverse.write_stage)."""
    from .omniverse import write_stage

    return write_stage(scene, path, meshes=meshes, structure=structure)

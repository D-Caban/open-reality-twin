"""BIM segmentation: a design model's own elements become the scene graph's objects.

A scan has to be segmented: planes found, points clustered, classes guessed from size and shape. A BIM
model (IFC, Revit through APS, DXF, STEP, glTF ...) already says what every element is. Sampling the whole
model into anonymous points and guessing again throws that away (and is slow: 1.5 M points). Here each
element is sampled on its own, at a density set by the model's surface area, and keeps its class:

    IfcWall -> wall (exterior walls on the hull bound the envelope, the rest become partitions)
    IfcSlab -> floor (the main ground slab), else an object (mezzanines, canopies); site paving is left out
    IfcRoof / IfcCovering (ceiling) / IfcBeam -> ceiling structure
    IfcColumn -> column; portal frames and trusses (IfcMember) split into their legs (columns) and the
                 overhead part (ceiling structure), so a frame does not block the whole width of the hall
    IfcFurniture / proxies named "rack", "racking", "shelving" -> rack; "pallet", "forklift" by name
    IfcPipeSegment / IfcDuctSegment / IfcCableCarrierSegment / fittings / lights / sprinkler heads -> MEP
    IfcDoor / IfcWindow / IfcOpeningElement / IfcSpace -> not sampled (walls keep their openings, which is
                 how the scene graph finds doors)

Input is the converter's output (app.models): model.glb (metres, Y up, a node e<N> per element) and
model.json (element names and IFC classes). Output points are Z-up metres, ready for build_scene().
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np

SKIP_CLASSES = {
    "ifcspace", "ifcopeningelement", "ifcopeningstandardcase", "ifcvirtualelement", "ifcannotation", "ifcgrid",
    "ifcsite", "ifcgeographicelement", "ifcdoor", "ifcdoorstandardcase", "ifcwindow", "ifcwindowstandardcase",
    "ifczone", "ifcspatialzone", "ifcbuildingstorey", "ifcbuilding",
}
CLASS_MAP = {
    "ifccolumn": "column", "ifccolumnstandardcase": "column", "ifcpile": "column",
    "ifcpipesegment": "pipe", "ifcpipefitting": "fitting", "ifcductsegment": "duct", "ifcductfitting": "fitting",
    "ifccablecarriersegment": "cable_tray", "ifccablecarrierfitting": "fitting", "ifccablesegment": "conduit",
    "ifccablefitting": "fitting", "ifclightfixture": "light", "ifclamp": "light",
    "ifcfiresuppressionterminal": "sprinkler", "ifcairterminal": "diffuser", "ifcflowfitting": "fitting",
    "ifcflowsegment": "pipe", "ifcvalve": "fitting",
    "ifcunitaryequipment": "equipment", "ifcfan": "equipment", "ifcpump": "equipment", "ifcboiler": "equipment",
    "ifcchiller": "equipment", "ifcelectricdistributionboard": "equipment", "ifctransformer": "equipment",
    "ifctank": "equipment", "ifcflowterminal": "equipment", "ifcenergyconversiondevice": "equipment",
    "ifcstair": "object", "ifcstairflight": "object", "ifcramp": "object", "ifcrampflight": "object",
    "ifcrailing": "object", "ifcfooting": None, "ifcplate": "object", "ifcchimney": "object",
    "ifcfurniture": "furniture", "ifcfurnishingelement": "furniture", "ifcsystemfurnitureelement": "furniture",
    "ifcbuildingelementproxy": "object",
}
STRUCTURE = {"wall", "floor", "ceiling"}
# classes that seg3d's MEP stage segments into runs and systems (sizes, lengths, elevations)
MEP = {"pipe", "duct", "cable_tray", "conduit", "light", "sprinkler", "diffuser", "fitting"}
NAMED = [
    (r"rack|racking|shelv|pallet\s*rack|storage\s*system", "rack"),
    (r"forklift|reach\s*truck|lift\s*truck", "forklift"),
    (r"\bpallet", "pallet"),
    (r"sprinkler", "sprinkler"), (r"\bduct", "duct"), (r"\bpipe|\bmain\b", "pipe"),
    (r"cable\s*tray|tray", "cable_tray"), (r"conduit", "conduit"), (r"light|lamp|luminaire", "light"),
    (r"column|pillar|\bpost\b|stanchion", "column"),
    (r"portal|frame|truss|rafter|purlin|girder|\bbeam|joist|brace|bracing", "frame"),
    (r"\bwall|partition|cladding|facade|façade", "wall"),
    (r"roof|ceiling|soffit", "ceiling"), (r"\bslab|\bfloor", "slab"),
    (r"\bdoor|\bwindow|\bopening|\bspace\b|\broom\b|\bzone", None),
    (r"yard|paving|landscap|site|terrain|ground\s*works", None),
    (r"conveyor|machine|equipment|charger|dock\s*leveller|leveler|ahu|chiller|boiler|panel", "equipment"),
    (r"desk|table|chair|sofa|cabinet|locker|bench", "furniture"),
]
SITE = re.compile(r"yard|paving|landscap|\bsite\b|terrain|car\s*park|parking|ground\s*works", re.I)
CANOPY = re.compile(r"canopy|awning|overhang", re.I)


def element_class(el: dict[str, Any]) -> str | None:
    """seg3d class for a BIM element (None: not sampled). Names win over generic classes (proxies, members,
    furniture), IFC classes win over names for specific ones (IfcWall named 'Rack wall' is still a wall)."""
    cat = str(el.get("category") or "").strip().lower()
    name = f'{el.get("name") or ""} {el.get("type") or ""}'.lower()
    if cat in SKIP_CLASSES:
        return None
    if cat.startswith("ifcwall") or cat in ("ifccurtainwall", "ifcmember") and re.search(r"cladding|wall", name):
        return "wall"
    if cat.startswith("ifcslab"):
        return None if SITE.search(name) else "slab"
    if cat in ("ifcroof", "ifcbeam", "ifcbeamstandardcase") or (cat == "ifccovering" and re.search(r"ceiling|roof", name)):
        return "ceiling"
    if cat == "ifcmember":
        return "frame"
    specific = CLASS_MAP.get(cat, "")
    if specific not in ("", "furniture", "object", "equipment"):
        return specific
    for pattern, cls in NAMED:
        if re.search(pattern, name):
            return cls
    if cat == "ifccovering":
        return "object"
    return specific or "object"


@dataclass
class BimSample:
    points: np.ndarray                 # (n, 3) Z-up metres
    colors: np.ndarray                 # (n, 3) 0..1
    part_idx: np.ndarray               # (n,) index into parts, -1 none
    parts: list[dict[str, Any]]        # {"id", "label", "name", "element", "category"}
    structure: list[dict[str, Any]]    # {"label": floor|wall|ceiling, "idx": array, "id"}
    spacing: float
    skipped: dict[str, int] = field(default_factory=dict)
    info: dict[str, Any] = field(default_factory=dict)
    tris: list[tuple[int, np.ndarray]] = field(default_factory=list)  # (part index, triangles Z-up)


YUP_TO_ZUP = np.array([[1.0, 0, 0], [0, 0, -1.0], [0, 1.0, 0]])  # (x, y, z) Y-up -> (x, -z, y) Z-up
NODE_KEY = re.compile(r"^(e\d+)(?:_\d+)?$")


def _surface_points(tri: np.ndarray, spacing: float, rng: np.random.Generator) -> np.ndarray:
    """Points on triangles (k, 3, 3) about `spacing` apart, plus every triangle's centroid (small parts stay)."""
    a, b, c = tri[:, 0], tri[:, 1], tri[:, 2]
    area = 0.5 * np.linalg.norm(np.cross(b - a, c - a), axis=1)
    n = np.floor(2.0 * area / spacing**2 + rng.random(len(tri))).astype(np.int64)
    out = [(a + b + c) / 3.0]
    total = int(n.sum())
    if total:
        owner = np.repeat(np.arange(len(tri)), n)
        u, v = rng.random(total, np.float32), rng.random(total, np.float32)
        flip = u + v > 1
        u[flip], v[flip] = 1 - u[flip], 1 - v[flip]
        out.append(a[owner] + (b[owner] - a[owner]) * u[:, None] + (c[owner] - a[owner]) * v[:, None])
    return np.concatenate(out)


def sample_model(glb: str | Path, model_json: str | Path | dict | None = None, *, max_points: int = 900_000,
                 min_spacing: float = 0.06) -> BimSample:
    """Sample every element of a converted model (model.glb + model.json) into labelled Z-up points."""
    import trimesh

    info = model_json if isinstance(model_json, dict) else (
        json.loads(Path(model_json).read_text(encoding="utf-8")) if model_json and Path(model_json).exists() else {})
    elements: dict[str, dict] = info.get("elements", {}) if isinstance(info, dict) else {}
    scene = trimesh.load(str(glb), force="scene")
    rng = np.random.default_rng(0)

    # every element's triangles in world coordinates (Y up), grouped by element
    groups: dict[str, list[np.ndarray]] = {}
    colours: dict[str, np.ndarray] = {}
    for node in scene.graph.nodes_geometry:
        T, gname = scene.graph[node]
        g = scene.geometry.get(gname)
        if not isinstance(g, trimesh.Trimesh) or len(g.faces) == 0:
            continue
        m = NODE_KEY.match(node)
        key = m.group(1) if m else node
        v = np.asarray(g.vertices, np.float64) @ np.asarray(T)[:3, :3].T + np.asarray(T)[:3, 3]
        groups.setdefault(key, []).append(v[np.asarray(g.faces)])
        try:
            rgba = np.asarray(g.visual.material.baseColorFactor, np.float64)  # type: ignore[union-attr]
            colours.setdefault(key, rgba[:3] / (255.0 if rgba.max() > 1 else 1.0))
        except Exception:  # noqa: BLE001 — colour is cosmetic
            pass

    labelled: list[tuple[str, dict, str, np.ndarray]] = []
    skipped: dict[str, int] = {}
    area = 0.0
    for key, tris in groups.items():
        el = elements.get(key) or {"name": key, "category": ""}
        cls = element_class(el)
        if cls is None:
            cat = str(el.get("category") or "other")
            skipped[cat] = skipped.get(cat, 0) + 1
            continue
        tri = np.concatenate(tris) @ YUP_TO_ZUP.T  # (k, 3 corners, xyz): Y up -> Z up
        area += float(0.5 * np.linalg.norm(np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0]), axis=1).sum())
        labelled.append((key, el, cls, tri))
    if not labelled:
        raise ValueError("The model has no elements to segment" + (f" (left out: {skipped})" if skipped else ""))
    # one-sided density: about max_points over the whole model, never finer than min_spacing
    spacing = max(min_spacing, float(np.sqrt(2.0 * area / max(max_points, 1))))

    pts_l, col_l, part_l = [], [], []
    parts: list[dict[str, Any]] = []
    raw: list[tuple[int, str, np.ndarray]] = []  # (element index, class, points)
    for key, el, cls, tri in labelled:
        p = _surface_points(tri, spacing, rng)
        raw.append((len(raw), cls, p))
    z_all = np.concatenate([p[:, 2] for _, _, p in raw])
    zlo = float(np.percentile(z_all, 0.5))

    # slabs: the big one at the bottom is the floor; raised or outside ones (mezzanines, canopies) are objects
    walls_xy = [p[:, :2] for (_, c, p) in raw if c == "wall"]
    hall = (np.vstack(walls_xy).min(0), np.vstack(walls_xy).max(0)) if walls_xy else None

    def inside_hall(p: np.ndarray) -> float:
        if hall is None:
            return 1.0
        lo, hi = hall[0] - 0.5, hall[1] + 0.5
        return float(np.mean(np.all((p[:, :2] >= lo) & (p[:, :2] <= hi), axis=1)))

    structure_idx: dict[str, list[np.ndarray]] = {"floor": [], "wall": [], "ceiling": []}
    wall_entries: list[dict[str, Any]] = []  # one per wall element: the envelope fits a plane to each
    count = 0

    def add(points: np.ndarray, label: str, el: dict, key: str, suffix: str = "", structure: str | None = None) -> None:
        nonlocal count
        if len(points) == 0:
            return
        pid = len(parts)
        parts.append({"id": f"{key}{suffix}", "label": label, "name": f'{el.get("name") or key}{suffix and " " + suffix.strip("_")}',
                      "element": key, "category": el.get("category") or ""})
        pts_l.append(points)
        col_l.append(np.tile(colours.get(key, np.array([0.72, 0.74, 0.76])), (len(points), 1)))
        part_l.append(np.full(len(points), pid, np.int64))
        if structure == "wall":
            wall_entries.append({"label": "wall", "idx": np.arange(count, count + len(points)), "id": f"{key}{suffix}"})
        elif structure:
            structure_idx[structure].append(np.arange(count, count + len(points)))
        count += len(points)

    part_tris: list[tuple[int, np.ndarray]] = []
    for (k, cls, p), (key, el, _, tri) in zip(raw, labelled):
        first_part = len(parts)
        if cls == "slab":
            name = f'{el.get("name") or ""}'
            low = float(np.median(p[:, 2])) < zlo + 0.6
            if low and inside_hall(p) > 0.6 and not CANOPY.search(name):
                add(p, "floor", el, key, structure="floor")
            else:
                add(p, "object", el, key)
        elif cls == "wall":
            # a wall is structure (bounds the envelope) and a part (interior walls: partitions). The model may
            # say which walls are external (Pset_WallCommon.IsExternal, or the name); otherwise the hull decides
            ext = (el.get("props") or {}).get("Pset_WallCommon.IsExternal")
            if ext is None and re.search(r"exterior|external|facade|façade|perimeter|cladding", str(el.get("name") or ""), re.I):
                ext = True
            if ext is False or str(ext).lower() == "false":
                add(p, "partition", el, key)
            else:
                add(p, "partition", el, key, structure="wall")
                if ext:
                    wall_entries[-1]["trusted"] = True
        elif cls == "ceiling":
            add(p, "ceiling", el, key, structure="ceiling")
        elif cls == "frame":
            _split_frame(p, el, key, zlo, add)
        else:
            add(p, cls, el, key)
        # the element's triangles go to its (first) part; split frames keep theirs on the leg / top they touch
        if len(parts) == first_part + 1:
            part_tris.append((first_part, tri))
        elif len(parts) > first_part:
            cen = tri.mean(1)
            starts = [first_part + j for j in range(len(parts) - first_part)]
            owner = np.zeros(len(tri), np.int64) + starts[-1]
            for j in starts:
                q = pts_l[j]
                lo, hi = q.min(0) - 0.05, q.max(0) + 0.05
                inside = np.all((cen >= lo) & (cen <= hi), axis=1)
                owner[inside & (owner == starts[-1])] = j
            for j in starts:
                part_tris.append((j, tri[owner == j]))

    points = np.concatenate(pts_l)
    structure = [{"label": lab, "idx": np.concatenate(ix), "id": lab} for lab, ix in structure_idx.items() if ix] + wall_entries
    return BimSample(points=points, colors=np.concatenate(col_l), part_idx=np.concatenate(part_l), parts=parts,
                     structure=structure, spacing=spacing, skipped=skipped, tris=part_tris,
                     info={"elements": len(labelled), "points": int(len(points)), "spacing_m": round(spacing, 3),
                           "area_m2": round(area, 1)})


def _split_frame(p: np.ndarray, el: dict, key: str, zlo: float, add) -> None:  # noqa: ANN001
    """A portal frame / truss: its legs (vertical parts reaching the floor) are columns, the rest is overhead
    structure. Legs are found as separate footprints in the lower part of the element."""
    from .accel import ndimage  # SciPy, or CuPy on an NVIDIA GPU

    zmin, zmax = float(p[:, 2].min()), float(p[:, 2].max())
    if zmax - zmin < 1.5 or zmin > zlo + 1.0:  # a beam or brace in the air: overhead structure
        add(p, "ceiling", el, key, structure="ceiling")
        return
    low = p[:, 2] < zmin + 0.6 * (zmax - zmin)
    cell = 0.25
    xy = p[low, :2]
    lo = xy.min(0)
    ij = np.floor((xy - lo) / cell).astype(np.int64)
    grid = np.zeros(ij.max(0) + 1, bool)
    grid[ij[:, 0], ij[:, 1]] = True
    lab, n = ndimage.label(ndimage.binary_dilation(grid))
    leg_of = lab[ij[:, 0], ij[:, 1]]
    low_idx = np.where(low)[0]
    taken = np.zeros(len(p), bool)
    legs = 0
    for k in range(1, n + 1):
        sel = low_idx[leg_of == k]
        if len(sel) < 10 or np.ptp(p[sel, :2], axis=0).max() >= 2.0:  # not a compact footprint: not a leg
            continue
        legs += 1
        # the leg runs up from its footprint to where the rafter starts
        fp_lo, fp_hi = p[sel, :2].min(0) - 0.15, p[sel, :2].max(0) + 0.15
        col = np.all((p[:, :2] >= fp_lo) & (p[:, :2] <= fp_hi), axis=1) & (p[:, 2] < zmin + 0.85 * (zmax - zmin)) & ~taken
        taken |= col
        add(p[col], "column", el, key, suffix=f"_leg{legs}")
    rest = p[~taken]
    if len(rest):
        add(rest, "ceiling", el, key, suffix="_top" if legs else "", structure="ceiling")


# ------------------------------------------------------------------ MEP straight from the model
_SYS = {  # system type by element class, unless its name says otherwise
    "sprinkler": "fire_protection", "duct": "hvac_supply", "diffuser": "hvac_supply", "cable_tray": "electrical",
    "conduit": "electrical", "light": "lighting", "pipe": "plumbing", "fitting": "plumbing",
}
_RUN = ("pipe", "duct", "cable_tray", "conduit")


def _system_type(cls: str, name: str) -> str:
    n = name.lower()
    if re.search(r"sprinkler|fire|esfr|standpipe|hydrant", n):
        return "fire_protection"
    if re.search(r"return|exhaust|extract", n) and cls in ("duct", "diffuser", "fitting"):
        return "hvac_return"
    if re.search(r"supply|\bsa\b|air", n) and cls in ("duct", "diffuser", "fitting"):
        return "hvac_supply"
    if re.search(r"cable|tray|conduit|electric|power", n):
        return "electrical"
    return _SYS.get(cls, "unknown")


def _size(cls: str, name: str, cross: list[float]) -> str | None:
    m = re.search(r"\bDN\s*(\d+)", name, re.I)
    if m:
        return f"DN{m.group(1)}"
    m = re.search(r"(\d+(?:\.\d+)?)\s*[x×]\s*(\d+(?:\.\d+)?)\s*in", name, re.I)
    if m:
        return f"{m.group(1)}x{m.group(2)} in"
    a, b = (round(c / 0.0254) for c in cross)
    if cls in ("pipe", "conduit"):
        return f"{max(a, 1)} in"
    if cls in ("duct", "cable_tray"):
        return f"{a}x{b} in"
    return None


def mep_from_parts(P: np.ndarray, comps: list[dict], fz: float) -> tuple[list[dict], list[dict]]:
    """MEP elements and systems from a design model's own MEP elements (class and size kept, one system per
    discipline), in the same shape seg3d.scene.mep.detect_mep returns."""
    from .scene.mep import SYSTEM_TYPES

    els = []
    for c in comps:
        Q = P[c["pidx"]]
        if len(Q) < 2:
            continue
        cls = c["label"]
        name = str((c.get("bim") or {}).get("name") or "")
        lo, hi = Q.min(0), Q.max(0)
        ext = hi - lo
        a = int(np.argmax(ext))
        cross = sorted([float(ext[k]) for k in range(3) if k != a], reverse=True)
        rec: dict[str, Any] = {"kind": cls}
        if cls in _RUN and ext[a] > 3 * max(cross[0], 0.05):
            mid = (lo + hi) / 2
            p0, p1 = mid.copy(), mid.copy()
            p0[a], p1[a] = lo[a], hi[a]
            rec.update(axis="xyz"[a], start=[round(float(x), 3) for x in p0], end=[round(float(x), 3) for x in p1],
                       length_m=round(float(ext[a]), 2))
            if cls in ("pipe", "conduit"):
                rec["diameter_m"] = round(cross[0], 3)
            else:
                rec["width_m"], rec["height_m"] = round(cross[0], 3), round(cross[1], 3)
        size = _size(cls, name, cross)
        if size:
            rec["size"] = size
        rec["bottom_elev_m"] = round(float(lo[2] - fz), 3)
        rec["system_type"] = _system_type(cls, name)
        if "length_m" in rec and a != 2:
            dims = {"length": rec["length_m"], "depth": round(cross[0], 2), "height": round(cross[1], 2)}
        else:
            dims = {"length": round(float(max(ext[0], ext[1])), 2), "depth": round(float(min(ext[0], ext[1])), 2), "height": round(float(ext[2]), 2)}
        els.append({"class": cls, "confidence": 0.97, "points": int(len(Q)), "voxels": 0,
                    "bbox_min": [round(float(x), 2) for x in lo], "bbox_max": [round(float(x), 2) for x in hi], "dims": dims,
                    "centroid": [round(float(x), 2) for x in Q.mean(0)], "parts": [c["part"]] if c.get("part") else [],
                    "mep": rec, "name": name or None,
                    "bim": c.get("bim"), "_pidx": c["pidx"], "_f": None})
    order = list(SYSTEM_TYPES)
    els.sort(key=lambda e: (order.index(e["mep"]["system_type"]), e["class"], e["centroid"][1], e["centroid"][0]))
    systems: list[dict] = []
    for t in order:
        members = [e for e in els if e["mep"]["system_type"] == t]
        if not members:
            continue
        pre, label, colour = SYSTEM_TYPES[t]
        sid = f"{pre}1"
        by_size: dict[str, float] = {}
        counts: dict[str, int] = {}
        for e in members:
            e["mep"]["system"] = sid
            counts[e["class"]] = counts.get(e["class"], 0) + 1
            if "length_m" in e["mep"]:
                k = f'{e["class"].replace("_", " ")} {e["mep"].get("size", "")}'.strip()
                by_size[k] = by_size.get(k, 0.0) + e["mep"]["length_m"]
        systems.append({"id": sid, "type": t, "label": label, "colour": colour, "confidence": 0.97, "elements": [],
                        "counts": counts, "length_m": round(sum(by_size.values()), 2),
                        "lengths_by_size": [{"size": k, "length_m": round(v, 2)} for k, v in sorted(by_size.items(), key=lambda kv: -kv[1])],
                        # what hangs lowest overhead: risers and drops that come down to the floor are not overhead
                        "lowest_elev_m": round(min((e["mep"]["bottom_elev_m"] for e in members if e["mep"].get("axis") != "z")
                                                   or [min(e["mep"]["bottom_elev_m"] for e in members)]), 3)})
    for k, e in enumerate(els):
        e["id"] = f"M{k + 1}"
        next(s for s in systems if s["id"] == e["mep"]["system"])["elements"].append(e["id"])
    return els, systems


def voxel_points(tris: list[tuple[int, np.ndarray]], vs: float, origin: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Triangles to voxels: every element's triangles rasterised into a grid of size vs (sampled at vs / 2,
    then one point per occupied voxel, at its centre). Returns (centres (n, 3), part index (n,)).

    Voxels are keyed as one int64 each (21 bits a side) so the de-duplication is a 1-D sort, and points are
    sampled in float32: several times faster than unique rows of float64 on the millions of samples a
    distribution centre's racks make."""
    rng = np.random.default_rng(1)
    o32 = np.asarray(origin, np.float32)
    inv = np.float32(1.0 / vs)
    flats, owners = [], []
    for part, tri in tris:
        if len(tri) == 0:
            continue
        tri32 = np.asarray(tri, np.float32)
        for s in range(0, len(tri32), 20000):
            p = _surface_points(tri32[s:s + 20000], vs / 2.0, rng)
            g = np.floor((p - o32) * inv).astype(np.int64)
            f = np.unique((g[:, 0] << 42) | (g[:, 1] << 21) | g[:, 2])
            flats.append(f)
            owners.append(np.full(len(f), part, np.int64))
    if not flats:
        return np.zeros((0, 3)), np.zeros(0, np.int64)
    flat = np.concatenate(flats)
    parts = np.concatenate(owners)
    # one voxel, one part: the first element to claim it (walls before what touches them); unique's index is
    # the first occurrence
    u, first = np.unique(flat, return_index=True)
    m = (1 << 21) - 1
    keys = np.stack([u >> 42, (u >> 21) & m, u & m], axis=1)
    return np.asarray(origin, np.float64) + (keys + 0.5) * vs, parts[first]

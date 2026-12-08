"""Scene graph -> an Omniverse / Isaac Sim ready OpenUSD stage (SimReady conventions).

    write_stage(scene, "scene.usda", meshes=None, structure=None)

What makes it open and simulate as is in Omniverse, Isaac Sim or any USD tool:

- stage: Z up, metres (metersPerUnit 1), kilograms (kilogramsPerUnit 1), defaultPrim /World, the floor at z 0
- prim paths: /World/<Group>/<class or MEP system>/<id>, the same paths the web app's Stage panel and its
  in-browser .usda export use (Architecture, Storage, Equipment, MEP, Furniture, Objects), plus
  /World/Looks (materials), /World/PhysicsScene, /World/Spaces and /World/Aisles (guides)
- appearance: a UsdPreviewSurface material per class (colour, roughness, metallic) bound to every prim
- semantics: UsdSemantics LabelsAPI, taxonomy "class" (what Replicator and Isaac Sim read for synthetic
  data); confidence, id, name and measurements as vm:* attributes
- physics (UsdPhysics): a physics scene with gravity, a collider on every solid prim, a rigid body with an
  estimated mass on movable things (pallets, loads, forklifts, furniture), a physics material (friction,
  restitution, density) bound with the "physics" purpose. Masses are estimates: box volume x solid share x
  density, the same table as the web app (web/src/spatial/physics.ts)
- geometry: real triangle meshes when given (a design model's elements), otherwise a box per object or a
  cylinder per round pipe / duct run; for scans, the floor and exterior walls from the envelope, the walls
  cut where the doors are so vehicles can drive through
- relations as USD relationships: vm:partOf, vm:connectsTo, vm:supportedBy, vm:in, vm:serves, vm:nextTo,
  vm:onTopOf
"""
from __future__ import annotations

import math
import re
from pathlib import Path
from typing import Any

import numpy as np

FT = 0.3048

# density kg/m3, static friction, restitution, UsdPreviewSurface roughness and metallic
MATERIALS: dict[str, tuple[float, float, float, float, float]] = {
    "steel": (7850, 0.6, 0.3, 0.45, 0.6), "galvanised steel": (7850, 0.55, 0.3, 0.35, 0.7),
    "aluminium": (2700, 0.45, 0.3, 0.3, 0.8), "brass": (8500, 0.5, 0.3, 0.35, 0.9),
    "concrete": (2400, 0.7, 0.1, 0.9, 0.0), "wood": (550, 0.5, 0.2, 0.7, 0.0),
    "cardboard": (250, 0.45, 0.1, 0.85, 0.0), "plastic": (950, 0.35, 0.4, 0.5, 0.0),
    "gypsum": (800, 0.5, 0.1, 0.9, 0.0), "glass": (2500, 0.4, 0.2, 0.05, 0.0),
    "rubber": (1100, 0.9, 0.6, 0.9, 0.0), "mixed": (1000, 0.5, 0.2, 0.7, 0.0),
}
# class -> (physical material, solid share of the bounding box, movable)
CLASS_DEFAULT: dict[str, tuple[str, float, bool]] = {
    "column": ("steel", 0.06, False), "rack": ("steel", 0.0012, False), "load": ("cardboard", 0.6, True),
    "forklift": ("steel", 0.065, True), "pallet": ("wood", 0.22, True), "furniture": ("wood", 0.15, True),
    "chair": ("plastic", 0.05, True), "table": ("wood", 0.06, True), "partition": ("gypsum", 0.9, False),
    "pipe": ("steel", 0.2, False), "sprinkler": ("brass", 0.3, False), "hanger": ("steel", 0.2, False),
    "duct": ("galvanised steel", 0.006, False), "diffuser": ("aluminium", 0.05, False),
    "conduit": ("steel", 0.15, False), "cable_tray": ("steel", 0.04, False), "light": ("aluminium", 0.08, False),
    "equipment": ("steel", 0.15, False), "mep": ("steel", 0.1, False), "wall": ("concrete", 1, False),
    "floor": ("concrete", 1, False), "ceiling": ("gypsum", 1, False), "object": ("mixed", 0.3, True),
    "unclassified": ("mixed", 0.3, False),
}
CLASS_COLOURS = {  # sRGB, the web app's class palette
    "unclassified": "#8a8f96", "floor": "#9b9a94", "wall": "#c9c4b8", "ceiling": "#d8d6d0", "column": "#7f8c99",
    "rack": "#e07b39", "load": "#c9a66b", "forklift": "#f2c230", "pallet": "#a87c4f", "furniture": "#8d6e63",
    "object": "#6f7f8f", "partition": "#b5b0a5", "chair": "#5b7aa6", "table": "#9c7a5b", "pipe": "#d7263d",
    "sprinkler": "#ff5a5f", "hanger": "#6b6f75", "duct": "#1f6fd1", "diffuser": "#58a6ff", "conduit": "#f08a24",
    "cable_tray": "#e0a030", "light": "#f2e6a0", "equipment": "#7b4fb8", "mep": "#7b4fb8", "fitting": "#9aa0a6",
}
GROUPS = (("Architecture", ("floor", "wall", "ceiling", "column", "partition")),
          ("Storage", ("rack", "load", "pallet")), ("Equipment", ("forklift", "equipment")),
          ("MEP", ("pipe", "sprinkler", "hanger", "duct", "diffuser", "conduit", "cable_tray", "light", "mep", "fitting")),
          ("Furniture", ("furniture", "chair", "table")))
_GROUP_OF = {c: g for g, cs in GROUPS for c in cs}
RELATIONS = {"part_of": "vm:partOf", "connects_to": "vm:connectsTo", "supported_by": "vm:supportedBy", "in": "vm:in",
             "serves": "vm:serves", "next_to": "vm:nextTo", "on_top_of": "vm:onTopOf"}
WALL_T = 0.2  # m, exterior wall thickness when the scan does not give one
_SCALAR = (int, float, str, bool)

Mesh = tuple[np.ndarray, np.ndarray]  # (V (n, 3) metres, scene frame), F (m, 3) int


def prim_name(s: Any) -> str:
    n = re.sub(r"[^A-Za-z0-9_]", "_", str(s))
    return n if n and not n[0].isdigit() else f"_{n}"


def group_of(o: dict) -> str:
    return _GROUP_OF.get(o["class"]) or ("MEP" if o.get("mep") else "Objects")


def prim_path(o: dict) -> str:
    """/World/<Group>/<class or MEP system>/<id> (web/src/lib/stage.ts primPath)."""
    g = group_of(o)
    sub = ((o.get("mep") or {}).get("system") or o["class"]) if g == "MEP" else o["class"]
    return f"/World/{g}/{prim_name(sub)}/{prim_name(o['id'])}"


def physical(cls: str, size_m) -> dict[str, Any]:
    mat, fill, movable = CLASS_DEFAULT.get(cls, CLASS_DEFAULT["unclassified"])
    vol = float(np.prod([max(0.01, float(s)) for s in size_m]))
    return {"material": mat, "mass": vol * fill * MATERIALS[mat][0], "movable": movable}


def _linear(hex_colour: str) -> tuple[float, float, float]:
    h = hex_colour.lstrip("#")
    c = [int(h[i:i + 2], 16) / 255 for i in (0, 2, 4)]
    return tuple(v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4 for v in c)  # type: ignore[return-value]


def _units(scene: dict) -> tuple[float, float]:
    """(metres per scene unit, z of the floor in scene units): imperial scenes measure z from the floor."""
    if (scene.get("meta") or {}).get("units") == "ft":
        return FT, 0.0
    return 1.0, float((scene.get("envelope") or {}).get("floor_z", 0.0))


def _val(d: dict, key: str, u: float) -> float | None:
    """d['<key>_m'] or d['<key>_ft'], in metres."""
    if f"{key}_m" in d:
        return float(d[f"{key}_m"])
    if f"{key}_ft" in d:
        return float(d[f"{key}_ft"]) * FT
    return float(d[key]) * u if isinstance(d.get(key), (int, float)) else None


def _attrs(o: dict) -> dict[str, Any]:
    out = {k: v for k, v in o.items() if isinstance(v, _SCALAR) and k not in ("id", "class", "confidence")}
    for k, v in (o.get("mep") or {}).items():
        if isinstance(v, _SCALAR):
            out[f"mep_{k}"] = v
    for k, v in (o.get("dims") or {}).items():
        out[f"dim_{k}"] = v
    for k, v in (o.get("rack") or {}).items():
        if isinstance(v, _SCALAR):
            out[f"rack_{k}"] = v
    for k, v in (o.get("bim") or {}).items():
        if isinstance(v, _SCALAR):
            out[f"bim_{k}"] = v
    return out


class _Writer:
    def __init__(self, stage, u: float, fz: float):
        from pxr import Sdf, UsdShade

        self.stage, self.u, self.fz = stage, u, fz
        self.Sdf, self.UsdShade = Sdf, UsdShade
        self.looks: dict[str, Any] = {}
        self.phys: dict[str, Any] = {}

    # ------------------------------------------------------------------ materials
    def look(self, cls: str):
        if cls not in self.looks:
            from pxr import Gf, UsdShade

            mat_name = CLASS_DEFAULT.get(cls, CLASS_DEFAULT["unclassified"])[0]
            _, _, _, rough, metal = MATERIALS[mat_name]
            path = f"/World/Looks/{prim_name(cls)}"
            m = UsdShade.Material.Define(self.stage, path)
            sh = UsdShade.Shader.Define(self.stage, f"{path}/PreviewSurface")
            sh.CreateIdAttr("UsdPreviewSurface")
            sh.CreateInput("diffuseColor", self.Sdf.ValueTypeNames.Color3f).Set(Gf.Vec3f(*_linear(CLASS_COLOURS.get(cls, "#8a8f96"))))
            sh.CreateInput("roughness", self.Sdf.ValueTypeNames.Float).Set(rough)
            sh.CreateInput("metallic", self.Sdf.ValueTypeNames.Float).Set(metal)
            if mat_name == "glass":
                sh.CreateInput("opacity", self.Sdf.ValueTypeNames.Float).Set(0.4)
            m.CreateSurfaceOutput().ConnectToSource(sh.ConnectableAPI(), "surface")
            self.looks[cls] = m
        return self.looks[cls]

    def physics_material(self, name: str):
        if name not in self.phys:
            from pxr import UsdPhysics, UsdShade

            m = UsdShade.Material.Define(self.stage, f"/World/Looks/Physics/{prim_name(name)}")
            api = UsdPhysics.MaterialAPI.Apply(m.GetPrim())
            density, friction, restitution, _, _ = MATERIALS[name]
            api.CreateStaticFrictionAttr(friction)
            api.CreateDynamicFrictionAttr(round(friction * 0.9, 4))
            api.CreateRestitutionAttr(restitution)
            api.CreateDensityAttr(float(density))
            self.phys[name] = m
        return self.phys[name]

    # ------------------------------------------------------------------ prims
    def ensure_parent(self, path: str) -> None:
        """Typed Xforms down to path's parent (a prim defined under a missing parent leaves it typeless)."""
        from pxr import UsdGeom

        parent = path.rsplit("/", 1)[0]
        if not parent:
            return
        prim = self.stage.GetPrimAtPath(parent)
        if not prim or not prim.GetTypeName():
            self.ensure_parent(parent)
            UsdGeom.Xform.Define(self.stage, parent)

    def box(self, path: str, lo, hi, yaw_deg: float = 0.0):
        """A unit cube scaled to [lo, hi] (metres, z from the floor), turned yaw_deg about its centre."""
        from pxr import Gf, UsdGeom

        self.ensure_parent(path)
        cube = UsdGeom.Cube.Define(self.stage, path)
        cube.CreateSizeAttr(1.0)
        cube.CreateExtentAttr([Gf.Vec3f(-0.5, -0.5, -0.5), Gf.Vec3f(0.5, 0.5, 0.5)])
        xf = UsdGeom.XformCommonAPI(cube)
        xf.SetTranslate(Gf.Vec3d(*((float(a) + float(b)) / 2 for a, b in zip(lo, hi))))
        if yaw_deg:
            xf.SetRotate(Gf.Vec3f(0, 0, float(yaw_deg)))
        xf.SetScale(Gf.Vec3f(*(max(float(b) - float(a), 1e-3) for a, b in zip(lo, hi))))
        return cube

    def cylinder(self, path: str, a, b, radius: float, axis: str):
        from pxr import Gf, UsdGeom

        self.ensure_parent(path)
        cyl = UsdGeom.Cylinder.Define(self.stage, path)
        h = float(max(abs(b[i] - a[i]) for i in range(3)))
        cyl.CreateAxisAttr(axis)
        cyl.CreateRadiusAttr(float(radius))
        cyl.CreateHeightAttr(h)
        e = [radius, radius, radius]
        e["XYZ".index(axis)] = h / 2
        cyl.CreateExtentAttr([Gf.Vec3f(*(-v for v in e)), Gf.Vec3f(*e)])
        UsdGeom.XformCommonAPI(cyl).SetTranslate(Gf.Vec3d(*((float(a[i]) + float(b[i])) / 2 for i in range(3))))
        return cyl

    def mesh(self, path: str, V: np.ndarray, F: np.ndarray):
        from pxr import Gf, UsdGeom, Vt

        self.ensure_parent(path)
        m = UsdGeom.Mesh.Define(self.stage, path)
        V = np.asarray(V, np.float32)
        m.CreatePointsAttr(Vt.Vec3fArray.FromNumpy(V))
        m.CreateFaceVertexCountsAttr(Vt.IntArray.FromNumpy(np.full(len(F), 3, np.int32)))
        m.CreateFaceVertexIndicesAttr(Vt.IntArray.FromNumpy(np.asarray(F, np.int32).ravel()))
        m.CreateSubdivisionSchemeAttr(UsdGeom.Tokens.none)  # CAD triangles, not a subdivision cage
        # flat normals, one per face corner: CAD faces are flat and meet at hard edges
        tri = V[np.asarray(F, np.int64)]
        n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
        n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)
        m.CreateNormalsAttr(Vt.Vec3fArray.FromNumpy(np.repeat(n.astype(np.float32), 3, axis=0)))
        m.SetNormalsInterpolation(UsdGeom.Tokens.faceVarying)
        m.CreateExtentAttr([Gf.Vec3f(*V.min(0).tolist()), Gf.Vec3f(*V.max(0).tolist())])
        return m

    def finish(self, geom, cls: str, size_m, *, movable: bool | None = None, collide: bool = True,
               mass: float | None = None, label: str | None = None, mesh: bool = False) -> dict[str, Any]:
        """Material, semantics and physics on a geometry prim."""
        from pxr import Gf, UsdPhysics, UsdSemantics, UsdShade

        p = geom.GetPrim()
        phy = physical(cls, size_m)
        if movable is not None:
            phy["movable"] = movable
        if mass is not None:
            phy["mass"] = mass
        geom.CreateDisplayColorAttr([Gf.Vec3f(*_linear(CLASS_COLOURS.get(cls, "#8a8f96")))])
        bind = UsdShade.MaterialBindingAPI.Apply(p)
        bind.Bind(self.look(cls))
        UsdSemantics.LabelsAPI.Apply(p, "class").CreateLabelsAttr([cls])
        if label:
            p.SetDisplayName(label)
        if collide:
            UsdPhysics.CollisionAPI.Apply(p)
            if mesh:  # dynamic bodies need a convex shape; static ones keep their triangles
                UsdPhysics.MeshCollisionAPI.Apply(p).CreateApproximationAttr(
                    UsdPhysics.Tokens.convexHull if phy["movable"] else UsdPhysics.Tokens.none)
            bind.Bind(self.physics_material(phy["material"]), UsdShade.Tokens.weakerThanDescendants, "physics")
            if phy["movable"]:
                UsdPhysics.RigidBodyAPI.Apply(p)
                UsdPhysics.MassAPI.Apply(p).CreateMassAttr(float(max(0.1, phy["mass"])))
        return phy

    def custom(self, prim, attrs: dict[str, Any]) -> None:
        T = self.Sdf.ValueTypeNames
        for k, v in attrs.items():
            if v is None:
                continue
            tn = T.Bool if isinstance(v, bool) else T.Int if isinstance(v, int) else T.Double if isinstance(v, float) else T.String
            prim.CreateAttribute(f"vm:{prim_name(k)}", tn, custom=True).Set(v)


def _wall_pieces(w: dict, doors: dict[str, dict], u: float, height: float) -> list[tuple[float, float, float, float]]:
    """A wall's solid pieces along its length (s0, s1, z0, z1), metres: cut where its doors are."""
    a, b = np.asarray(w["start"], float) * u, np.asarray(w["end"], float) * u
    L = float(np.linalg.norm(b - a))
    if L < 1e-6:
        return []
    d = (b - a) / L
    cuts = []
    for did in w.get("doors") or []:
        dr = doors.get(did)
        if not dr or "center" not in dr:
            continue
        s = float(np.dot(np.asarray(dr["center"][:2], float) * u - a, d))
        half = float(dr.get("width", 0)) * u / 2
        top = min(height, float(dr.get("height", height / u)) * u)
        if half > 0:
            cuts.append((max(0.0, s - half), min(L, s + half), top))
    cuts.sort()
    pieces, s0 = [], 0.0
    for c0, c1, top in cuts:
        if c0 > s0:
            pieces.append((s0, c0, 0.0, height))
        if top < height - 1e-3:
            pieces.append((c0, c1, top, height))  # lintel
        s0 = max(s0, c1)
    if s0 < L:
        pieces.append((s0, L, 0.0, height))
    return [p for p in pieces if p[1] - p[0] > 1e-3]


def write_stage(scene: dict, path: str | Path, meshes: dict[str, Mesh] | None = None,
                structure: list[dict[str, Any]] | None = None) -> Path:
    """scene: a seg3d scene graph (metric or imperial). meshes: object id -> (V, F), metres in the scene
    frame (z not yet from the floor). structure: [{"id", "class", "name", "V", "F"}] for building elements
    that are not scene objects (a design model's slabs, walls, roof). Writes .usda or .usdc by suffix."""
    from pxr import Gf, Sdf, Usd, UsdGeom, UsdPhysics

    path = Path(path)
    u, fz = _units(scene)
    meshes = meshes or {}
    stage = Usd.Stage.CreateNew(str(path))
    UsdGeom.SetStageUpAxis(stage, UsdGeom.Tokens.z)
    UsdGeom.SetStageMetersPerUnit(stage, 1.0)
    UsdPhysics.SetStageKilogramsPerUnit(stage, 1.0)
    world = UsdGeom.Xform.Define(stage, "/World")
    stage.SetDefaultPrim(world.GetPrim())
    meta = scene.get("meta") or {}
    stage.GetRootLayer().customLayerData = {
        "generator": "VoxelMind (seg3d.scene.omniverse)", "source": str(meta.get("name", "")),
        "units": "metres, Z up, floor at z 0", "masses": "estimates: box volume x solid share x density"}
    stage.GetRootLayer().documentation = (f"{meta.get('name', 'VoxelMind scene')}: VoxelMind scene graph as an "
                                          "Omniverse / Isaac Sim stage (semantics, materials, physics).")
    for scope in ("/World/Looks", "/World/Looks/Physics"):
        UsdGeom.Scope.Define(stage, scope)
    ps = UsdPhysics.Scene.Define(stage, "/World/PhysicsScene")
    ps.CreateGravityDirectionAttr(Gf.Vec3f(0, 0, -1))
    ps.CreateGravityMagnitudeAttr(9.81)
    W = _Writer(stage, u, fz)

    def zf(p, z_index=2):  # scene units -> metres, z from the floor
        return [float(p[i]) * u - (fz * u if i == z_index else 0.0) for i in range(3)]

    systems = {sy["id"]: sy for sy in scene.get("systems", [])}
    for sid, sy in systems.items():
        W.ensure_parent(f"/World/MEP/{prim_name(sid)}")
        x = UsdGeom.Xform.Define(stage, f"/World/MEP/{prim_name(sid)}")
        x.GetPrim().SetDisplayName(str(sy.get("label", sid)))
        W.custom(x.GetPrim(), {"system_type": sy.get("type"), "label": sy.get("label"), "colour": sy.get("colour"),
                               "length_m": _val(sy, "length", u)})

    paths: dict[str, str] = {}
    shown = {"floor": False, "wall": False}
    for o in scene.get("objects", []):
        pp = prim_path(o)
        m = o.get("mep") or {}
        lo, hi = zf(o["bbox_min"]), zf(o["bbox_max"])
        size = [b - a for a, b in zip(lo, hi)]
        dia = _val(m, "diameter", u) if m else None
        if o["id"] in meshes:
            V, F = meshes[o["id"]]
            geom = W.mesh(pp, np.asarray(V, float) - [0, 0, fz * u], F)
            is_mesh = True
        elif m.get("shape") == "round" and dia and m.get("start") and m.get("end"):
            geom = W.cylinder(pp, zf(m["start"]), zf(m["end"]), dia / 2, str(m.get("axis", "z")).upper())
            is_mesh = False
        else:
            geom = W.box(pp, lo, hi)
            is_mesh = False
        phy = W.finish(geom, o["class"], size, label=o.get("name"), mesh=is_mesh)
        prim = geom.GetPrim()
        W.custom(prim, {"id": o["id"], "confidence": float(o.get("confidence", 0)), **_attrs(o),
                        "mass_estimate_kg": round(phy["mass"], 2), "physical_material": phy["material"]})
        paths[o["id"]] = pp
        shown[o["class"]] = True

    # building elements that are not objects: a design model's own meshes, else the scan's envelope
    height = None
    env = scene.get("envelope") or {}
    if env.get("clear_height") is not None:
        height = float(env["clear_height"]) * u
    for el in structure or []:
        pp = f"/World/Architecture/{prim_name(el['class'])}/{prim_name(el['id'])}"
        V = np.asarray(el["V"], float) - [0, 0, fz * u]
        geom = W.mesh(pp, V, el["F"])
        W.finish(geom, el["class"], np.ptp(V, 0), movable=False, label=el.get("name"), mesh=True)
        W.custom(geom.GetPrim(), {"id": el["id"], **{f"bim_{k}": v for k, v in (el.get("bim") or {}).items()
                                                     if isinstance(v, _SCALAR)}})
        shown[el["class"]] = True
    walls = scene.get("walls") or []
    if not structure and walls and height:
        doors = {d["id"]: d for d in scene.get("doors", [])}
        xy = np.array([w[k] for w in walls for k in ("start", "end")], float) * u
        for w in walls:
            if w.get("kind") not in (None, "exterior"):
                continue
            a = np.asarray(w["start"], float) * u
            d = np.asarray(w["end"], float) * u - a
            L = float(np.linalg.norm(d))
            if L < 1e-6:
                continue
            d /= L
            n = np.array([-d[1], d[0]])
            if np.dot(xy.mean(0) - (a + d * L / 2), n) > 0:  # thickness outward, away from the hall
                n = -n
            t = float(w.get("thickness_m") or WALL_T)
            yaw = math.degrees(math.atan2(d[1], d[0]))
            h = _val(w, "height", u) or height
            for k, (s0, s1, z0, z1) in enumerate(_wall_pieces(w, doors, u, h)):
                c = a + d * (s0 + s1) / 2 + n * t / 2
                half = np.array([(s1 - s0) / 2, t / 2])
                pp = f"/World/Architecture/wall/{prim_name(w['id'])}" + (f"/piece_{k}" if k else "/piece_0")
                geom = W.box(pp, [c[0] - half[0], c[1] - half[1], z0], [c[0] + half[0], c[1] + half[1], z1], yaw)
                W.finish(geom, "wall", [s1 - s0, t, z1 - z0], movable=False)
            wp = stage.GetPrimAtPath(f"/World/Architecture/wall/{prim_name(w['id'])}")
            W.custom(wp, {"id": w["id"], "kind": w.get("kind"), "length_m": round(L, 3),
                          "doors": ",".join(w.get("doors") or [])})
            paths[w["id"]] = str(wp.GetPath())
        if not shown["floor"]:
            lo, hi = xy.min(0) - WALL_T, xy.max(0) + WALL_T
            geom = W.box("/World/Architecture/floor/Floor", [lo[0], lo[1], -0.2], [hi[0], hi[1], 0.0])
            W.finish(geom, "floor", [hi[0] - lo[0], hi[1] - lo[1], 0.2], movable=False)

    for sp in scene.get("spaces", []):  # footprints: guides, no physics
        mn, mx = sp["bbox_min"], sp["bbox_max"]
        cube = W.box(f"/World/Spaces/{prim_name(sp['id'])}", [mn[0] * u, mn[1] * u, 0.0], [mx[0] * u, mx[1] * u, 0.02])
        UsdGeom.Imageable(cube).CreatePurposeAttr(UsdGeom.Tokens.guide)
        from pxr import UsdSemantics

        UsdSemantics.LabelsAPI.Apply(cube.GetPrim(), "class").CreateLabelsAttr(["space"])
        W.custom(cube.GetPrim(), {"id": sp["id"], "name": sp.get("name"), "area_m2": sp.get("area_m2"),
                                  "area_ft2": sp.get("area_ft2")})
        paths[sp["id"]] = f"/World/Spaces/{prim_name(sp['id'])}"
    for ai in scene.get("aisles", []):  # drivable aisles: guides for navigation
        if not ai.get("x_range") or not ai.get("y_range"):
            continue
        x0, x1 = (float(v) * u for v in ai["x_range"])
        y0, y1 = (float(v) * u for v in ai["y_range"])
        cube = W.box(f"/World/Aisles/{prim_name(ai['id'])}", [x0, y0, 0.0], [x1, y1, 0.02])
        UsdGeom.Imageable(cube).CreatePurposeAttr(UsdGeom.Tokens.guide)
        from pxr import UsdSemantics

        UsdSemantics.LabelsAPI.Apply(cube.GetPrim(), "class").CreateLabelsAttr(["aisle"])
        W.custom(cube.GetPrim(), {"id": ai["id"], "width_m": _val(ai, "width", u),
                                  "effective_width_m": _val(ai, "effective_width", u),
                                  "between": ",".join(ai.get("between") or [])})
        paths[ai["id"]] = f"/World/Aisles/{prim_name(ai['id'])}"
    for sid in systems:
        paths[sid] = f"/World/MEP/{prim_name(sid)}"

    for r in scene.get("relations", []):
        name = RELATIONS.get(r["p"])
        if not name or r["s"] not in paths or r["o"] not in paths:
            continue
        prim = stage.GetPrimAtPath(paths[r["s"]])
        rel = prim.GetRelationship(name) or prim.CreateRelationship(name, custom=True)
        rel.AddTarget(Sdf.Path(paths[r["o"]]))
    for o in scene.get("objects", []):  # hangers record what they hold
        for h in (o.get("mep") or {}).get("holds", []):
            if h in paths and o["id"] in paths:
                prim = stage.GetPrimAtPath(paths[h])
                rel = prim.GetRelationship("vm:supportedBy") or prim.CreateRelationship("vm:supportedBy", custom=True)
                if Sdf.Path(paths[o["id"]]) not in rel.GetTargets():
                    rel.AddTarget(Sdf.Path(paths[o["id"]]))
    stage.GetRootLayer().Save()
    return path


# ---------------------------------------------------------------------------------- design-model meshes


def model_meshes(glb: str | Path, model_json: dict | None, scene: dict) -> tuple[dict[str, Mesh], list[dict]]:
    """A converted design model's element meshes (Z up, metres, the BIM scene frame): object id -> mesh for
    every scene object made from one element, and the building elements left (slabs, walls, roof) as
    structure entries."""
    import trimesh

    from ..bim import NODE_KEY, YUP_TO_ZUP, element_class

    elements = (model_json or {}).get("elements", {})
    sc = trimesh.load(str(glb), force="scene")
    groups: dict[str, list[tuple[np.ndarray, np.ndarray]]] = {}
    for node in sc.graph.nodes_geometry:
        T, gname = sc.graph[node]
        g = sc.geometry.get(gname)
        if not isinstance(g, trimesh.Trimesh) or len(g.faces) == 0:
            continue
        mm = NODE_KEY.match(node)
        key = mm.group(1) if mm else node
        V = (np.asarray(g.vertices, float) @ np.asarray(T)[:3, :3].T + np.asarray(T)[:3, 3]) @ YUP_TO_ZUP.T
        groups.setdefault(key, []).append((V, np.asarray(g.faces)))

    def merged(key: str) -> Mesh:
        parts = groups[key]
        off = np.cumsum([0] + [len(v) for v, _ in parts[:-1]])
        V = np.concatenate([v for v, _ in parts])
        F = np.concatenate([f + o for (_, f), o in zip(parts, off)])
        t = trimesh.Trimesh(V, F, process=True)  # weld duplicate vertices
        return np.asarray(t.vertices), np.asarray(t.faces)

    meshes: dict[str, Mesh] = {}
    used: set[str] = set()
    for o in scene.get("objects", []):
        parts = [p for p in (o.get("parts") or []) if p in groups]
        if len(parts) == 1:
            meshes[o["id"]] = merged(parts[0])
            used.add(parts[0])
    structure = []
    for key in groups:
        if key in used:
            continue
        el = elements.get(key) or {"name": key, "category": ""}
        cls = {"slab": "floor", "frame": "column"}.get(element_class(el) or "", element_class(el))
        if cls not in ("floor", "wall", "ceiling", "partition", "column"):
            continue
        V, F = merged(key)
        structure.append({"id": key, "class": cls, "name": el.get("name"), "V": V, "F": F,
                          "bim": {"name": el.get("name"), "category": el.get("category"), "guid": el.get("guid")}})
    return meshes, structure

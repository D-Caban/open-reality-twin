"""Design models appended to a scan: BIM, CAD and mesh files -> one glTF (model.glb) + element data (model.json).

Every converter writes the same thing, so the viewer handles one format:

  model.glb   metres, Y up (glTF). One node per element, named e<N> (e<N>_<k> when an element has several
              materials), so a click maps back to the element.
  model.json  {format, source, units, up, assumed_unit, offset_m, bbox_m, counts, elements: {e<N>: {...}}, warnings}

Readers (all open source, installed with the `models` extra):

  IFC / IFCZIP              ifcopenshell: every product with its class, GlobalId, storey, type and property sets
  DXF                       ezdxf: faces, meshes, polyface meshes and linework, one element per layer
  STEP / STP / IGES / IGS   gmsh (OpenCASCADE): solids meshed, one element per solid / part name
  3DM                       rhino3dm: meshes, render meshes of breps / extrusions, layer and object names
  FBX DAE 3DS BLEND X LWO   assimp
  AC ASE MS3D X3D AMF ...
  OBJ STL PLY OFF GLB GLTF  trimesh
  3MF

Autodesk formats (Revit RVT/RFA, Navisworks NWD/NWC, AutoCAD DWG, DGN, SketchUp SKP, Inventor IPT/IAM, Fusion
F3D, SolidWorks, CATIA, ...) are closed. With APS_CLIENT_ID / APS_CLIENT_SECRET (Autodesk Platform Services) they
are translated by Autodesk's Model Derivative service (app.aps); without them the error says which open format
to export from the authoring tool.
"""

from __future__ import annotations

import json
import math
import shutil
import subprocess
import tempfile
import zipfile
from collections import Counter
from pathlib import Path
from typing import Any, Callable

import numpy as np

Progress = Callable[[str], None]

# metres per unit
UNITS = {"m": 1.0, "mm": 0.001, "cm": 0.01, "dm": 0.1, "in": 0.0254, "ft": 0.3048, "yd": 0.9144, "km": 1000.0,
         "mi": 1609.344, "um": 1e-6}

ZUP_TO_YUP = np.array([[1, 0, 0, 0], [0, 0, 1, 0], [0, -1, 0, 0], [0, 0, 0, 1]], dtype=np.float64)

NATIVE = {
    ".ifc": "IFC", ".ifczip": "IFC",
    ".dxf": "DXF",
    ".step": "STEP", ".stp": "STEP", ".iges": "IGES", ".igs": "IGES",
    ".3dm": "Rhino 3DM",
    ".obj": "OBJ", ".stl": "STL", ".off": "OFF", ".glb": "glTF", ".gltf": "glTF", ".3mf": "3MF",
    ".fbx": "FBX", ".dae": "Collada", ".zae": "Collada", ".3ds": "3DS", ".blend": "Blender", ".x": "DirectX",
    ".lwo": "LightWave", ".ac": "AC3D", ".ase": "ASE", ".ms3d": "MilkShape", ".x3d": "X3D", ".amf": "AMF",
    ".ply": "PLY mesh", ".ogex": "OpenGEX", ".smd": "Valve SMD", ".q3o": "Quick3D", ".nff": "NFF",
}
TRIMESH_EXT = {".obj", ".stl", ".off", ".glb", ".gltf", ".3mf", ".ply"}
ASSIMP_EXT = {".fbx", ".dae", ".zae", ".3ds", ".blend", ".x", ".lwo", ".ac", ".ase", ".ms3d", ".x3d", ".amf",
              ".ogex", ".smd", ".q3o", ".nff"}

# closed formats: Autodesk Model Derivative reads them (app.aps); otherwise, what to export instead
AUTODESK = {
    ".rvt": ("Revit", "In Revit: File > Export > IFC (or FBX from a 3-D view)."),
    ".rfa": ("Revit family", "In Revit: File > Export > IFC, or load it into a project and export IFC."),
    ".rte": ("Revit template", "In Revit: File > Export > IFC."),
    ".nwd": ("Navisworks", "In Navisworks: Output > Export Scene > FBX."),
    ".nwc": ("Navisworks cache", "In Navisworks: open it, then Output > Export Scene > FBX."),
    ".nwf": ("Navisworks file set", "In Navisworks: Output > Export Scene > FBX (an NWF only links other files)."),
    ".dwg": ("AutoCAD", "In AutoCAD: SAVEAS > DXF (3-D solids: EXPORT > FBX or STEP)."),
    ".dwf": ("Design Web Format", "Export DXF, FBX or IFC from the authoring tool."),
    ".dwfx": ("Design Web Format", "Export DXF, FBX or IFC from the authoring tool."),
    ".dgn": ("MicroStation", "In MicroStation: File > Export > IFC, DXF or STEP."),
    ".skp": ("SketchUp", "In SketchUp: File > Export > 3D Model > COLLADA (.dae), FBX or IFC."),
    ".ipt": ("Inventor part", "In Inventor: Export > CAD Format > STEP."),
    ".iam": ("Inventor assembly", "In Inventor: Export > CAD Format > STEP."),
    ".f3d": ("Fusion", "In Fusion: File > Export > STEP or FBX."),
    ".sldprt": ("SolidWorks part", "In SolidWorks: Save As > STEP."),
    ".sldasm": ("SolidWorks assembly", "In SolidWorks: Save As > STEP."),
    ".catpart": ("CATIA part", "In CATIA: Save As > STEP."),
    ".catproduct": ("CATIA product", "In CATIA: Save As > STEP."),
    ".prt": ("NX / Creo part", "Export STEP from NX or Creo."),
    ".x_t": ("Parasolid", "Export STEP from the authoring tool."),
    ".x_b": ("Parasolid", "Export STEP from the authoring tool."),
    ".sat": ("ACIS", "Export STEP from the authoring tool."),
    ".max": ("3ds Max", "In 3ds Max: Export > FBX."),
    ".rcp": ("ReCap project", "In ReCap: Export > E57 (or RCS) and upload it as a scan."),
    ".pln": ("Archicad", "In Archicad: File > Save As > IFC."),
}

MAX_PROPS = 60
MAX_TRIANGLES = 8_000_000


def formats() -> dict[str, Any]:
    from . import aps

    return {
        "native": sorted(NATIVE),
        "autodesk": sorted(AUTODESK),
        "autodesk_enabled": aps.enabled(),
        "names": {**NATIVE, **{k: v[0] for k, v in AUTODESK.items()}},
        "units": sorted(UNITS, key=UNITS.get),
        "generate_enabled": _gen_provider() is not None,
        "generate_provider": _gen_provider(),
    }


def _gen_provider() -> str | None:
    from . import fal, hfspaces

    return "fal" if fal.enabled() else "huggingface" if hfspaces.enabled() else None


def accepted(ext: str) -> bool:
    ext = ext.lower()
    if ext in NATIVE:
        return True
    if ext in AUTODESK:
        from . import aps

        return aps.enabled()
    return False


def reject_reason(ext: str) -> str | None:
    ext = ext.lower()
    if ext in NATIVE:
        return None
    if ext in AUTODESK:
        from . import aps

        if aps.enabled():
            return None
        name, how = AUTODESK[ext]
        return (f"{name} ({ext}) files are read through Autodesk Platform Services, which is not set up on this "
                f"server (APS_CLIENT_ID / APS_CLIENT_SECRET). {how}")
    return f"{ext} is not a supported model format. Supported: {' '.join(sorted(NATIVE) + sorted(AUTODESK))}"


# ------------------------------------------------------------------ output
class Builder:
    """Collects element meshes (source units, source up axis) and writes model.glb + model.json."""

    def __init__(self, fmt: str, source: str, unit: str = "m", up: str = "z", assumed_unit: bool = False):
        import trimesh

        self.trimesh = trimesh
        self.fmt, self.source, self.unit, self.up, self.assumed = fmt, source, unit, up, assumed_unit
        self.parts: list[tuple[str, np.ndarray, np.ndarray, tuple | None]] = []  # node, verts, faces, rgba
        self.lines: list[tuple[str, np.ndarray, tuple | None]] = []  # node, segments (n,2,3)
        self.elements: dict[str, dict[str, Any]] = {}
        self.warnings: list[str] = []
        self._count = 0

    def element(self, name: str = "", category: str = "", **info: Any) -> str:
        key = f"e{self._count}"
        self._count += 1
        el = {"name": str(name or category or key)[:200], "category": str(category or "")[:120]}
        for k, v in info.items():
            if v not in (None, "", {}, []):
                el[k] = v
        self.elements[key] = el
        return key

    def mesh(self, key: str, verts: Any, faces: Any, rgba: tuple | None = None) -> None:
        v = np.asarray(verts, np.float64).reshape(-1, 3)
        f = np.asarray(faces, np.int64).reshape(-1, 3)
        if len(v) and len(f):
            self.parts.append((key, v, f, rgba))

    def segments(self, key: str, segs: Any, rgba: tuple | None = None) -> None:
        s = np.asarray(segs, np.float64).reshape(-1, 2, 3)
        if len(s):
            self.lines.append((key, s, rgba))

    def write(self, out_dir: Path, progress: Progress | None = None) -> dict[str, Any]:
        trimesh = self.trimesh
        if not self.parts and not self.lines:
            raise ValueError("No 3-D geometry found in this file" + (f" ({'; '.join(self.warnings)})" if self.warnings else ""))
        if progress:
            progress("writing glTF")
        scale = UNITS[self.unit]
        T = np.eye(4)
        T[:3, :3] *= scale
        if self.up == "z":
            T = ZUP_TO_YUP @ T
        allv = [p[1] for p in self.parts] + [ln[1].reshape(-1, 3) for ln in self.lines]
        pts = np.concatenate(allv) @ T[:3, :3].T
        lo, hi = pts.min(0), pts.max(0)
        # float32 in glTF: move far-away (georeferenced) models near the origin and remember the offset
        offset = np.zeros(3)
        centre = (lo + hi) / 2
        if np.abs(centre).max() > 10_000:
            offset = np.array([centre[0], lo[1], centre[2]])
            self.warnings.append("Model was far from the origin (georeferenced); it was moved next to it.")
        T[:3, 3] = -offset
        scene = trimesh.Scene()
        tris = 0
        seen: Counter = Counter()
        for key, v, f, rgba in self.parts:
            vv = v @ T[:3, :3].T + T[:3, 3]
            m = trimesh.Trimesh(vv, f, process=False)
            if rgba is not None:
                c = [int(max(0, min(255, round(x * 255 if max(rgba) <= 1 else x)))) for x in rgba]
                if len(c) == 3:
                    c.append(255)
                mat = trimesh.visual.material.PBRMaterial(
                    baseColorFactor=c, metallicFactor=0.0, roughnessFactor=0.9,
                    alphaMode="BLEND" if c[3] < 250 else None, doubleSided=True)
                m.visual = trimesh.visual.TextureVisuals(material=mat)
            k = seen[key]
            seen[key] += 1
            node = key if k == 0 else f"{key}_{k}"
            scene.add_geometry(m, node_name=node, geom_name=node)
            tris += len(f)
        for key, s, rgba in self.lines:
            ss = s.reshape(-1, 3) @ T[:3, :3].T + T[:3, 3]
            path = trimesh.load_path(ss.reshape(-1, 2, 3))
            k = seen[key]
            seen[key] += 1
            node = key if k == 0 else f"{key}_{k}"
            scene.add_geometry(path, node_name=node, geom_name=node)
        if tris > MAX_TRIANGLES:
            self.warnings.append(f"{tris:,} triangles: large models load slowly in the browser.")
        out_dir.mkdir(parents=True, exist_ok=True)
        tmp = out_dir / "model.glb.tmp"
        tmp.write_bytes(scene.export(file_type="glb"))
        tmp.replace(out_dir / "model.glb")
        lo, hi = lo - offset, hi - offset
        used = {k for k, *_ in self.parts} | {k for k, *_ in self.lines}
        info = {
            "format": self.fmt, "source": self.source, "units": self.unit, "up": self.up,
            "assumed_unit": self.assumed, "offset_m": [float(x) for x in offset],
            "bbox_m": [[float(x) for x in lo], [float(x) for x in hi]],
            "counts": {"elements": len(used), "triangles": int(tris), "line_sets": len(self.lines)},
            "elements": {k: v for k, v in self.elements.items() if k in used},
            "warnings": self.warnings,
        }
        (out_dir / "model.json").write_text(json.dumps(info, separators=(",", ":"), default=str), encoding="utf-8")
        return info


def guess_unit(extent: float) -> str:
    """Files that do not say their unit: a building-sized extent in millimetres is in the thousands."""
    return "mm" if extent > 5000 else "m"


def _clean(v: Any) -> Any:
    if isinstance(v, float):
        return None if not math.isfinite(v) else round(v, 6)
    if isinstance(v, (str, int, bool)) or v is None:
        return v if not isinstance(v, str) else v[:300]
    if isinstance(v, (list, tuple)):
        return [_clean(x) for x in v[:12]]
    return str(v)[:300]


# ------------------------------------------------------------------ IFC
def _ifc(src: Path, b: Builder, progress: Progress) -> None:
    import multiprocessing

    import ifcopenshell
    import ifcopenshell.geom
    import ifcopenshell.util.element as uel

    path = src
    if src.suffix.lower() == ".ifczip":
        tmpdir = Path(tempfile.mkdtemp(prefix="ifczip"))
        with zipfile.ZipFile(src) as zf:
            names = [n for n in zf.namelist() if n.lower().endswith(".ifc")]
            if not names:
                raise ValueError("No .ifc file inside the IFCZIP")
            zf.extract(names[0], tmpdir)
            path = tmpdir / names[0]
    progress("reading IFC")
    f = ifcopenshell.open(str(path))
    b.fmt = f"IFC ({f.schema})"
    settings = ifcopenshell.geom.settings()
    settings.set("use-world-coords", True)
    settings.set("weld-vertices", True)
    settings.set("apply-default-materials", True)
    it = ifcopenshell.geom.iterator(settings, f, max(1, min(8, multiprocessing.cpu_count())))
    if not it.initialize():
        raise ValueError("The IFC file has no 3-D geometry")
    done = 0
    while True:
        shape = it.get()
        el = f.by_id(shape.id)
        geo = shape.geometry
        verts = np.asarray(geo.verts, np.float64).reshape(-1, 3)
        faces = np.asarray(geo.faces, np.int64).reshape(-1, 3)
        if len(faces):
            props: dict[str, Any] = {}
            try:
                for pset, vals in uel.get_psets(el).items():
                    for k, v in vals.items():
                        if k != "id" and len(props) < MAX_PROPS:
                            props[f"{pset}.{k}"] = _clean(v)
            except Exception:  # noqa: BLE001 — properties are a bonus
                pass
            storey = None
            try:
                c = uel.get_container(el)
                storey = getattr(c, "Name", None) if c is not None else None
            except Exception:  # noqa: BLE001
                pass
            etype = None
            try:
                t = uel.get_type(el)
                etype = getattr(t, "Name", None) if t is not None else None
            except Exception:  # noqa: BLE001
                pass
            key = b.element(getattr(el, "Name", None) or el.is_a(), el.is_a(), guid=getattr(el, "GlobalId", None),
                            level=storey, type=etype, props=props)
            mids = np.asarray(geo.material_ids, np.int64) if len(geo.material_ids) else np.zeros(len(faces), np.int64)
            mats = list(geo.materials)
            for mid in np.unique(mids):
                rgba = None
                if 0 <= mid < len(mats):
                    m = mats[mid]
                    d = m.diffuse
                    try:
                        rgb = (d.r(), d.g(), d.b())
                    except TypeError:  # older bindings: a tuple
                        rgb = tuple(d)[:3]
                    alpha = 1.0 - float(getattr(m, "transparency", 0.0) or 0.0)
                    if not math.isfinite(alpha):
                        alpha = 1.0
                    rgba = (*rgb, max(0.15, alpha))
                b.mesh(key, verts, faces[mids == mid], rgba)
        done += 1
        if done % 200 == 0:
            progress(f"reading IFC: {done:,} elements")
        if not it.next():
            break


# ------------------------------------------------------------------ DXF
DXF_UNITS = {1: "in", 2: "ft", 3: "mi", 4: "mm", 5: "cm", 6: "m", 7: "km", 10: "yd", 13: "um", 14: "dm"}


def _dxf(src: Path, b: Builder, progress: Progress) -> None:
    import ezdxf
    from ezdxf import colors, disassemble, recover

    progress("reading DXF")
    try:
        doc = ezdxf.readfile(str(src))
    except ezdxf.DXFStructureError:
        doc, _ = recover.readfile(str(src))
    code = int(doc.header.get("$INSUNITS", 0) or 0)
    if code in DXF_UNITS:
        b.unit = DXF_UNITS[code]
    else:  # unitless drawing: AutoCAD's imperial template draws in inches, metric in millimetres
        b.unit = "in" if int(doc.header.get("$MEASUREMENT", 0) or 0) == 0 else "mm"
        b.assumed = True
    msp = doc.modelspace()
    layers: dict[str, str] = {}
    tris: dict[str, list] = {}
    segs: dict[str, list] = {}
    skipped: Counter = Counter()

    def layer_key(name: str) -> str:
        if name not in layers:
            layer = doc.layers.get(name) if doc.layers.has_entry(name) else None
            rgb = None
            if layer is not None:
                try:
                    rgb = layer.rgb or colors.aci2rgb(abs(layer.color) or 7)
                except Exception:  # noqa: BLE001
                    rgb = None
            layers[name] = b.element(name, "Layer", color=rgb and [int(c) for c in rgb])
        return layers[name]

    for prim in disassemble.to_primitives(disassemble.recursive_decompose(msp)):
        e = prim.entity
        kind = e.dxftype()
        if kind in ("3DSOLID", "BODY", "REGION", "SURFACE"):
            skipped[kind] += 1
            continue
        key = layer_key(e.dxf.get("layer", "0"))
        if kind == "3DFACE":  # a 3- or 4-sided face (the primitive is only its outline)
            vs = [tuple(v) for v in e.wcs_vertices()]
            if len(vs) == 4 and vs[3] == vs[2]:
                vs = vs[:3]
            for i in range(1, len(vs) - 1):
                tris.setdefault(key, []).append((vs[0], vs[i], vs[i + 1]))
            continue
        mesh = prim.mesh
        if mesh is not None and len(mesh.faces):
            vs = np.asarray([tuple(v) for v in mesh.vertices], np.float64)
            for face in mesh.faces:
                for i in range(1, len(face) - 1):
                    tris.setdefault(key, []).append((vs[face[0]], vs[face[i]], vs[face[i + 1]]))
            continue
        pts = [tuple(v) for v in prim.vertices()]
        if len(pts) >= 2 and kind not in ("TEXT", "MTEXT", "ATTRIB", "DIMENSION", "HATCH", "POINT"):
            segs.setdefault(key, []).extend(zip(pts[:-1], pts[1:]))
    for name, key in layers.items():
        rgb = b.elements[key].get("color")
        rgba = tuple(c / 255 for c in rgb) + (1.0,) if rgb else None
        if key in tris:
            t = np.asarray(tris[key], np.float64)
            b.mesh(key, t.reshape(-1, 3), np.arange(len(t) * 3).reshape(-1, 3), rgba)
        if key in segs:
            b.segments(key, segs[key], rgba)
    if skipped:
        b.warnings.append("ACIS solids are not readable here (" + ", ".join(f"{n} {k}" for k, n in skipped.items())
                          + "); export them as STEP or FBX.")


# ------------------------------------------------------------------ STEP / IGES
def _occ(src: Path, b: Builder, progress: Progress) -> None:
    import gmsh

    progress("reading STEP / IGES")
    gmsh.initialize(["-noenv"])
    try:
        gmsh.option.setNumber("General.Terminal", 0)
        gmsh.option.setNumber("Geometry.OCCImportLabels", 1)
        gmsh.option.setString("Geometry.OCCTargetUnit", "M")
        gmsh.model.add("m")
        gmsh.model.occ.importShapes(str(src))
        gmsh.model.occ.synchronize()
        xmin, ymin, zmin, xmax, ymax, zmax = gmsh.model.getBoundingBox(-1, -1)
        diag = math.dist((xmin, ymin, zmin), (xmax, ymax, zmax)) or 1.0
        gmsh.option.setNumber("Mesh.MeshSizeMax", diag / 40)
        gmsh.option.setNumber("Mesh.MeshSizeFromCurvature", 12)
        gmsh.option.setNumber("Mesh.Algorithm", 1)
        progress("meshing solids")
        gmsh.model.mesh.generate(2)
        b.unit, b.up = "m", "z"
        owner: dict[int, str] = {}
        for _, vol in gmsh.model.getEntities(3):
            name = gmsh.model.getEntityName(3, vol) or ""
            label = name.split("/")[-1]
            if not label or label.startswith("Open CASCADE"):  # unnamed solids get the translator's name
                label = f"Solid {vol}"
            key = b.element(label, "Solid", path=name or None)
            _, surfs = gmsh.model.getAdjacencies(3, vol)
            for s in surfs:
                owner.setdefault(int(s), key)
        for _, surf in gmsh.model.getEntities(2):
            key = owner.get(surf)
            if key is None:
                key = owner[surf] = b.element(gmsh.model.getEntityName(2, surf) or f"Surface {surf}", "Surface")
            tags, coords, _ = gmsh.model.mesh.getNodes(2, surf, includeBoundary=True)
            etypes, _, enodes = gmsh.model.mesh.getElements(2, surf)
            if not len(tags):
                continue
            index = {int(t): i for i, t in enumerate(tags)}
            verts = np.asarray(coords, np.float64).reshape(-1, 3)
            for et, nodes in zip(etypes, enodes):
                if et != 2:  # 3-node triangles
                    continue
                faces = np.vectorize(index.get)(np.asarray(nodes, np.int64)).reshape(-1, 3)
                b.mesh(key, verts, faces, (0.72, 0.74, 0.78, 1.0))
    finally:
        gmsh.finalize()


# ------------------------------------------------------------------ Rhino
RHINO_UNITS = {1: "um", 2: "mm", 3: "cm", 4: "m", 5: "km", 8: "in", 9: "ft", 10: "mi"}


def _rhino(src: Path, b: Builder, progress: Progress) -> None:
    import rhino3dm as r

    progress("reading 3DM")
    model = r.File3dm.Read(str(src))
    if model is None:
        raise ValueError("Could not read the 3DM file")
    try:
        code = int(model.Settings.ModelUnitSystem)
    except (TypeError, ValueError):
        code = getattr(model.Settings.ModelUnitSystem, "value", 4)
    b.unit = RHINO_UNITS.get(code, "m")
    layers = {i: model.Layers[i] for i in range(len(model.Layers))}
    no_mesh = 0
    for obj in model.Objects:
        geo, attr = obj.Geometry, obj.Attributes
        meshes = []
        if isinstance(geo, r.Mesh):
            meshes = [geo]
        elif isinstance(geo, r.Brep):
            meshes = [m for m in (geo.Faces[i].GetMesh(r.MeshType.Any) for i in range(len(geo.Faces))) if m]
        elif isinstance(geo, r.Extrusion):
            m = geo.GetMesh(r.MeshType.Any)
            meshes = [m] if m else []
        else:
            continue
        if not meshes:
            no_mesh += 1
            continue
        layer = layers.get(attr.LayerIndex)
        col = attr.ObjectColor if int(attr.ColorSource) == 1 else (layer.Color if layer else None)
        rgba = tuple(c / 255 for c in col[:3]) + (1.0,) if col else None
        key = b.element(attr.Name or type(geo).__name__, layer.FullPath if layer else "", id=str(attr.Id))
        for m in meshes:
            m.Faces.ConvertQuadsToTriangles()
            v = np.array([[p.X, p.Y, p.Z] for p in m.Vertices], np.float64)
            fs = np.array([m.Faces[i][:3] for i in range(len(m.Faces))], np.int64)
            b.mesh(key, v, fs, rgba)
    if no_mesh:
        b.warnings.append(f"{no_mesh} surfaces were saved without render meshes; in Rhino, shade the view and save "
                          "again (or export OBJ / STEP).")


# ------------------------------------------------------------------ meshes (trimesh / assimp)
def _scene_meshes(src: Path, b: Builder, fmt_up: str, unit: str | None, progress: Progress) -> None:
    import trimesh

    progress(f"reading {src.suffix[1:].upper()}")
    loaded = trimesh.load(str(src), force="scene", process=False)
    b.up = fmt_up
    # node -> (category = parent node name)
    parents = {}
    try:
        for a, c in loaded.graph.to_edgelist():
            parents[c] = a
    except Exception:  # noqa: BLE001
        pass
    extent = float(np.linalg.norm(loaded.extents)) if loaded.geometry else 0.0
    if unit:
        b.unit = unit
    else:
        b.unit, b.assumed = guess_unit(extent), True
    for node in loaded.graph.nodes_geometry:
        T, gname = loaded.graph[node]
        g = loaded.geometry[gname]
        parent = parents.get(node)
        cat = parent if parent and parent != loaded.graph.base_frame else ""
        if isinstance(g, trimesh.Trimesh):
            if not len(g.faces):
                continue
            rgba = None
            try:
                if g.visual.kind == "face" or g.visual.kind == "vertex":
                    rgba = tuple(np.asarray(g.visual.main_color[:4], np.float64) / 255)
                elif hasattr(g.visual, "material"):
                    m = g.visual.material
                    c = getattr(m, "baseColorFactor", None)
                    if c is None and hasattr(m, "diffuse"):
                        c = m.diffuse
                    if c is not None:
                        c = np.asarray(c, np.float64)
                        rgba = tuple(c / 255 if c.max() > 1 else c)
            except Exception:  # noqa: BLE001
                pass
            key = b.element(str(node), str(cat))
            v = trimesh.transform_points(g.vertices, T)
            b.mesh(key, v, g.faces, rgba)
        elif isinstance(g, trimesh.path.Path3D):
            key = b.element(str(node), str(cat))
            segs = []
            for ent in g.entities:
                pts = trimesh.transform_points(g.vertices[ent.points], T)
                segs.extend(zip(pts[:-1], pts[1:]))
            b.segments(key, segs)


def _assimp(src: Path, b: Builder, unit: str | None, progress: Progress) -> None:
    exe = shutil.which("assimp")
    if not exe:
        raise RuntimeError("assimp is not installed on this server (apt install assimp-utils)")
    progress(f"converting {src.suffix[1:].upper()} with assimp")
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp) / "a.glb"
        run = subprocess.run([exe, "export", str(src), str(out), "-fglb2", "-tri", "-jiv"],
                             capture_output=True, text=True, timeout=900)
        if run.returncode != 0 or not out.exists():
            raise ValueError(f"assimp could not read the file: {(run.stderr or run.stdout).strip()[-400:]}")
        if unit is None and src.suffix.lower() == ".fbx":
            unit = _fbx_unit(src)
        _scene_meshes(out, b, "y", unit, progress)


def _fbx_unit(src: Path) -> str | None:
    """FBX stores UnitScaleFactor (centimetres per unit); find it in the first megabytes (ASCII or binary)."""
    import re
    import struct

    head = src.open("rb").read(4_000_000)
    i = head.find(b"UnitScaleFactor")
    if i < 0:
        return None
    if head.startswith(b"Kaydara FBX Binary"):
        j = head.find(b"D", i + 15, i + 80)  # property record: type code 'D' + little-endian double
        while j >= 0:
            try:
                val = struct.unpack("<d", head[j + 1:j + 9])[0]
            except struct.error:
                return None
            if 1e-6 < val < 1e7:
                break
            j = head.find(b"D", j + 1, i + 80)
        else:
            return None
    else:
        m = re.search(rb"UnitScaleFactor\"\s*,[^,]*,[^,]*,[^,]*,\s*([0-9.eE+-]+)", head[i - 2:i + 200])
        if not m:
            return None
        val = float(m.group(1))
    cm = {1.0: "cm", 0.1: "mm", 100.0: "m", 2.54: "in", 30.48: "ft", 100000.0: "km"}
    best = min(cm, key=lambda k: abs(math.log(k / val)))
    return cm[best] if abs(math.log(best / val)) < 0.01 else None


# ------------------------------------------------------------------ entry point
def convert_model(src: Path | str, out_dir: Path | str, progress: Progress | None = None,
                  unit: str | None = None, name: str | None = None) -> dict[str, Any]:
    """Read any supported model file and write model.glb + model.json to out_dir. `unit` overrides the file's
    unit when it does not say (mm, cm, m, in, ft, ...)."""
    src, out_dir = Path(src), Path(out_dir)
    prog = progress or (lambda _s: None)
    ext = src.suffix.lower()
    if unit is not None and unit not in UNITS:
        raise ValueError(f"Unknown unit {unit}; one of {', '.join(UNITS)}")
    b = Builder(NATIVE.get(ext, ext[1:].upper()), name or src.name)
    if ext in (".ifc", ".ifczip"):
        _ifc(src, b, prog)
        b.unit, b.up = "m", "z"  # ifcopenshell returns metres
    elif ext == ".dxf":
        _dxf(src, b, prog)
    elif ext in (".step", ".stp", ".iges", ".igs"):
        _occ(src, b, prog)
    elif ext == ".3dm":
        _rhino(src, b, prog)
    elif ext in TRIMESH_EXT:
        up = "y" if ext in (".glb", ".gltf", ".obj") else "z"  # glTF / OBJ are Y-up; STL, PLY, 3MF, OFF are Z-up
        _scene_meshes(src, b, up, unit or ("m" if ext in (".glb", ".gltf") else ("mm" if ext == ".3mf" else None)), prog)
    elif ext in ASSIMP_EXT:
        _assimp(src, b, unit, prog)
    elif ext in AUTODESK:
        from . import aps

        if not aps.enabled():
            raise ValueError(reject_reason(ext))
        aps.convert(src, b, prog)
    else:
        raise ValueError(reject_reason(ext) or f"Unsupported file {ext}")
    if unit is not None:
        b.unit, b.assumed = unit, False
    return b.write(out_dir, prog)

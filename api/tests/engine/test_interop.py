"""Scene graph -> NetworkX / OpenUSD (skipped when networkx / usd-core are not installed)."""

import json

import pytest

from seg3d.scene import build_scene
from seg3d.scene.render import to_imperial
from seg3d.scene.synth import make_warehouse


@pytest.fixture(scope="module")
def scene():
    xyz, *_ = make_warehouse(7, 0.7)
    return build_scene(xyz, include_voxels=False)[0]


def test_networkx_graph(scene, tmp_path):
    nx = pytest.importorskip("networkx")
    from seg3d.scene.interop import to_networkx, write_graph

    G = to_networkx(scene)
    kinds = {d["kind"] for _, d in G.nodes(data=True)}
    assert {"object", "mep_element", "space", "system", "door", "aisle"} <= kinds
    fp = [n for n, d in G.nodes(data=True) if d.get("mep_system") == "FP1" and d.get("class") != "hanger"]
    assert nx.is_connected(G.subgraph(fp).to_undirected())          # the sprinkler system is one network
    assert G.has_edge(fp[0], "FP1", key="part_of")
    write_graph(scene, tmp_path / "g.graphml")
    assert json.loads(write_graph(scene, tmp_path / "g.json").read_text())["links"]


@pytest.mark.parametrize("imperial", [False, True])
def test_usd_stage(scene, tmp_path, imperial):
    """Omniverse / Isaac Sim stage: metres and Z up whatever the scene's units, web-app prim paths, semantics
    labels, a UsdPreviewSurface material and physics on every solid prim."""
    pytest.importorskip("pxr")
    from pxr import Usd, UsdGeom, UsdPhysics, UsdSemantics, UsdShade

    from seg3d.scene.interop import write_usd

    sc = to_imperial(scene) if imperial else scene
    st = Usd.Stage.Open(str(write_usd(sc, tmp_path / "s.usda")))
    assert UsdGeom.GetStageUpAxis(st) == UsdGeom.Tokens.z
    assert UsdGeom.GetStageMetersPerUnit(st) == 1.0 and UsdPhysics.GetStageKilogramsPerUnit(st) == 1.0
    assert st.GetDefaultPrim().GetPath() == "/World"
    assert st.GetPrimAtPath("/World/PhysicsScene").IsA(UsdPhysics.Scene)
    assert all(p.GetTypeName() for p in st.Traverse())  # no typeless prims

    def label(p):
        return list(UsdSemantics.LabelsAPI(p, "class").GetLabelsAttr().Get())

    branch = next(o for o in scene["objects"] if o["class"] == "pipe" and o["mep"].get("nominal") == '1-1/4"')
    p = st.GetPrimAtPath(f"/World/MEP/FP1/{branch['id']}")
    assert p.GetTypeName() == "Cylinder" and label(p) == ["pipe"]
    assert p.GetRelationship("vm:partOf").GetTargets()[0].name == "FP1"
    assert p.GetRelationship("vm:supportedBy").GetTargets()
    assert p.HasAPI(UsdPhysics.CollisionAPI) and not p.HasAPI(UsdPhysics.RigidBodyAPI)  # fixed MEP
    r = st.GetPrimAtPath("/World/Storage/rack/R1")
    assert r.GetAttribute("vm:rack_slots_total").Get() == 80
    surface = UsdShade.MaterialBindingAPI(r).ComputeBoundMaterial()[0]
    assert surface.GetPath() == "/World/Looks/rack"
    assert UsdShade.Shader(st.GetPrimAtPath("/World/Looks/rack/PreviewSurface")).GetIdAttr().Get() == "UsdPreviewSurface"
    phys = UsdShade.MaterialBindingAPI(r).ComputeBoundMaterial("physics")[0]
    assert phys.GetPrim().HasAPI(UsdPhysics.MaterialAPI)
    assert sum(1 for x in st.Traverse() if x.HasAPI(UsdSemantics.LabelsAPI) and label(x) == ["sprinkler"]) == 80
    # movable things are rigid bodies with a mass
    pallet = next(x for x in st.Traverse() if x.HasAPI(UsdSemantics.LabelsAPI) and label(x) == ["pallet"])
    assert pallet.HasAPI(UsdPhysics.RigidBodyAPI) and 5 < UsdPhysics.MassAPI(pallet).GetMassAttr().Get() < 1000
    # the envelope: a floor and walls cut at the doors, so a forklift can drive out
    assert st.GetPrimAtPath("/World/Architecture/floor/Floor").HasAPI(UsdPhysics.CollisionAPI)
    walls = [w for w in scene["walls"] if w.get("doors")]
    assert walls and len(st.GetPrimAtPath(f"/World/Architecture/wall/{walls[0]['id']}").GetChildren()) > 1
    # imperial and metric scenes give the same stage
    bb = UsdGeom.BBoxCache(Usd.TimeCode.Default(), ["default"]).ComputeWorldBound(st.GetPrimAtPath("/World/Storage"))
    lo, hi = bb.ComputeAlignedRange().GetMin(), bb.ComputeAlignedRange().GetMax()
    xs = [v for o in scene["objects"] if o["class"] in ("rack", "load", "pallet") for v in (o["bbox_min"][0], o["bbox_max"][0])]
    assert lo[0] == pytest.approx(min(xs), abs=0.01) and hi[0] == pytest.approx(max(xs), abs=0.01) and lo[2] >= -0.01


def test_wall_pieces_cut_at_doors():
    from seg3d.scene.omniverse import _wall_pieces

    w = {"start": [0, 0], "end": [10, 0], "doors": ["D1"]}
    pieces = _wall_pieces(w, {"D1": {"center": [4, 0], "width": 2, "height": 3}}, 1.0, 6.0)
    assert pieces == [(0.0, 3.0, 0.0, 6.0), (3.0, 5.0, 3.0, 6.0), (5.0, 10.0, 0.0, 6.0)]
    assert _wall_pieces({"start": [0, 0], "end": [5, 0]}, {}, 1.0, 4.0) == [(0.0, 5.0, 0.0, 4.0)]


def test_design_model_meshes(tmp_path):
    """Design-model elements keep their own triangles: a mesh per object, slabs and walls as structure."""
    pytest.importorskip("pxr")
    trimesh = pytest.importorskip("trimesh")
    from pxr import Usd, UsdGeom, UsdPhysics

    from seg3d.scene.omniverse import model_meshes, write_stage

    sc = trimesh.Scene()
    box = trimesh.creation.box(extents=(2, 1, 1))  # Y up in the glTF: 2 x 1 x 1 m
    sc.add_geometry(box, node_name="e0", geom_name="e0")
    slab = trimesh.creation.box(extents=(20, 0.2, 10))
    sc.add_geometry(slab, node_name="e1", geom_name="e1", transform=trimesh.transformations.translation_matrix([0, -0.1, 0]))
    sc.export(tmp_path / "m.glb")
    info = {"elements": {"e0": {"name": "Forklift", "category": "IfcTransportElement"},
                         "e1": {"name": "Ground floor slab", "category": "IfcSlab"}}}
    scene = {"meta": {"units": "m", "bim": {}}, "envelope": {"floor_z": 0.0},
             "objects": [{"id": "F1", "class": "forklift", "parts": ["e0"], "bbox_min": [-1, -0.5, -0.5],
                          "bbox_max": [1, 0.5, 0.5], "name": "Forklift"}]}
    meshes, structure = model_meshes(tmp_path / "m.glb", info, scene)
    assert set(meshes) == {"F1"} and [s["class"] for s in structure] == ["floor"]
    V, F = meshes["F1"]
    assert len(F) == 12 and len(V) == 8  # welded
    st = Usd.Stage.Open(str(write_stage(scene, tmp_path / "m.usda", meshes, structure)))
    f = st.GetPrimAtPath("/World/Equipment/forklift/F1")
    assert f.GetTypeName() == "Mesh" and UsdGeom.Mesh(f).GetNormalsInterpolation() == "faceVarying"
    assert UsdPhysics.MeshCollisionAPI(f).GetApproximationAttr().Get() == "convexHull"  # a rigid body
    floor = st.GetPrimAtPath("/World/Architecture/floor/e1")
    assert floor.GetDisplayName() == "Ground floor slab"
    assert UsdPhysics.MeshCollisionAPI(floor).GetApproximationAttr().Get() == "none"

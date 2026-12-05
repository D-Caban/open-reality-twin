"""BIM segmentation (seg3d.bim): a design model's elements become the scene graph's objects, classes kept."""

import json

import numpy as np
import pytest

trimesh = pytest.importorskip("trimesh")

from seg3d.bim import element_class, mep_from_parts, sample_model  # noqa: E402
from seg3d.orient import UpAxis  # noqa: E402
from seg3d.scene import build_scene  # noqa: E402


def test_element_classes_from_ifc_and_names():
    c = element_class
    assert c({"category": "IfcWall", "name": "Exterior wall Gr-01"}) == "wall"
    assert c({"category": "IfcSlab", "name": "Ground floor floor slab"}) == "slab"
    assert c({"category": "IfcSlab", "name": "Yard paving"}) is None  # site work is not the building
    assert c({"category": "IfcFurniture", "name": "Pallet racking row 1"}) == "rack"
    assert c({"category": "IfcMember", "name": "Portal frame 3"}) == "frame"
    assert c({"category": "IfcPipeSegment", "name": "Sprinkler main DN100"}) == "pipe"
    assert c({"category": "IfcRoof", "name": "Gable roof"}) == "ceiling"
    assert c({"category": "IfcDoor", "name": "Dock door 1"}) is None  # walls keep their openings
    assert c({"category": "IfcSpace", "name": "Warehouse hall"}) is None
    assert c({"category": "IfcBuildingElementProxy", "name": "Reach truck 2"}) == "forklift"
    assert c({"category": "", "name": "Steel column"}) == "column"  # a glTF / OBJ with names only


def _box(x0, y0, z0, x1, y1, z1):
    """A box in Z-up metres, as glTF's Y-up mesh."""
    m = trimesh.creation.box(extents=[x1 - x0, y1 - y0, z1 - z0])
    m.apply_translation([(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2])
    m.apply_transform(np.array([[1, 0, 0, 0], [0, 0, 1, 0], [0, -1, 0, 0], [0, 0, 0, 1.0]]))  # Z-up -> Y-up
    return m


@pytest.fixture()
def hall(tmp_path):
    """A 30 x 20 m hall: slab, walls with a door gap, a portal frame (legs + rafter, one element), two racks
    (plain boxes, as many models draw them), a sprinkler main and a light."""
    parts = {
        "e0": ("IfcSlab", "Ground floor slab", [_box(0, 0, -0.2, 30, 20, 0)]),
        "e1": ("IfcWall", "Exterior wall south", [_box(0, 0, 0, 12, 0.25, 8), _box(15, 0, 0, 30, 0.25, 8), _box(12, 0, 4, 15, 0.25, 8)]),
        "e2": ("IfcWall", "Exterior wall north", [_box(0, 19.75, 0, 30, 20, 8)]),
        "e3": ("IfcWall", "Exterior wall west", [_box(0, 0, 0, 0.25, 20, 8)]),
        "e4": ("IfcWall", "Exterior wall east", [_box(29.75, 0, 0, 30, 20, 8)]),
        "e5": ("IfcRoof", "Roof", [_box(0, 0, 8, 30, 20, 8.2)]),
        "e6": ("IfcMember", "Portal frame 1", [_box(15, 0.3, 0, 15.3, 0.6, 7.5), _box(15, 19.4, 0, 15.3, 19.7, 7.5),
                                                 _box(15, 0.3, 7.3, 15.3, 19.7, 7.8)]),
        "e7": ("IfcFurniture", "Pallet racking row 1", [_box(4, 5, 0, 26, 6.1, 6)]),
        "e8": ("IfcFurniture", "Pallet racking row 2", [_box(4, 9.5, 0, 26, 10.6, 6)]),
        "e9": ("IfcPipeSegment", "Sprinkler main DN100", [_box(1, 14, 7.0, 29, 14.11, 7.11)]),
        "e10": ("IfcLightFixture", "LED high-bay 1", [_box(10, 8, 6.8, 10.6, 8.4, 6.95)]),
        "e11": ("IfcDoor", "Dock door", [_box(12, 0.05, 0, 15, 0.12, 4)]),
        "e12": ("IfcSpace", "Hall", [_box(0.25, 0.25, 0, 29.75, 19.75, 8)]),
    }
    scene = trimesh.Scene()
    for key, (_, _, meshes) in parts.items():
        for k, m in enumerate(meshes):
            scene.add_geometry(m, node_name=key if k == 0 else f"{key}_{k}", geom_name=f"{key}_{k}")
    (tmp_path / "model.glb").write_bytes(scene.export(file_type="glb"))
    info = {"units": "m", "elements": {k: {"category": c, "name": n} for k, (c, n, _) in parts.items()}}
    (tmp_path / "model.json").write_text(json.dumps(info))
    return tmp_path


def test_hall_segments_by_its_elements(hall):
    s = sample_model(hall / "model.glb", hall / "model.json", max_points=150_000)
    assert s.skipped == {"IfcDoor": 1, "IfcSpace": 1}
    labels = [p["label"] for p in s.parts]
    assert labels.count("column") == 2  # the frame's two legs, not one 20 m "column"
    up = UpAxis(np.array([0, 0, 1.0]), np.eye(3), "model")
    scene, lab = build_scene(s.points, up=up, structure=s.structure, parts=(s.part_idx, s.parts), labelled=True,
                             include_voxels=False)
    classes = {}
    for o in scene["objects"]:
        classes[o["class"]] = classes.get(o["class"], 0) + 1
    assert classes.get("rack") == 2 and classes.get("column") == 2
    assert classes.get("pipe") == 1 and classes.get("light") == 1
    racks = [o for o in scene["objects"] if o["class"] == "rack"]
    assert {o["name"] for o in racks} == {"Pallet racking row 1", "Pallet racking row 2"}
    assert len(scene["aisles"]) == 1 and abs(scene["aisles"][0]["width"] - 3.4) < 0.2
    env = scene["envelope"]
    assert abs(env["floor_z"]) < 0.05
    assert 7.2 < env["clear_height"] < 8.0  # to the underside of the frame's rafter / the roof, not the top
    assert len(scene["doors"]) >= 1  # the gap where the door element was left out
    pipe = next(o for o in scene["objects"] if o["class"] == "pipe")
    assert pipe["mep"]["size"] == "DN100" and pipe["mep"]["system"] == "FP1"
    assert {sy["id"] for sy in scene["systems"]} == {"FP1", "LT1"}


def test_mep_systems_by_discipline():
    P = np.array([[0, 0, 5.0], [10, 0, 5.0], [0, 2, 5.0], [10, 2, 5.0], [5, 4, 4.8], [5.4, 4.3, 4.9]])
    comps = [{"pidx": np.array([0, 1]), "label": "pipe", "bim": {"name": "Sprinkler branch DN50"}},
             {"pidx": np.array([2, 3]), "label": "duct", "bim": {"name": "Return air duct 24x12 in"}},
             {"pidx": np.array([4, 5]), "label": "light", "bim": {"name": "High bay"}}]
    els, systems = mep_from_parts(P, [c for c in comps if len(c["pidx"]) >= 2], 0.0)
    assert [s["type"] for s in systems] == ["fire_protection", "hvac_return", "lighting"]
    duct = next(e for e in els if e["class"] == "duct")
    assert duct["mep"]["size"] == "24x12 in" and duct["mep"]["length_m"] == 10.0


def test_compound_question_gets_both_answers(hall):
    from seg3d.scene.ask import ask

    s = sample_model(hall / "model.glb", hall / "model.json", max_points=150_000)
    up = UpAxis(np.array([0, 0, 1.0]), np.eye(3), "model")
    scene, _ = build_scene(s.points, up=up, structure=s.structure, parts=(s.part_idx, s.parts), labelled=True,
                           include_voxels=False)
    a = ask("What is the clear height and how many rack rows are there?", scene, mode="rules")
    assert "Clear height" in a["answer"] and "2 rack rows" in a["answer"]
    assert a["tools"] == ["get_scene_summary", "list_objects"]

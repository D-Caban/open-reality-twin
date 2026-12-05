"""Appended models: every native reader writes model.glb (metres, Y up) + model.json, and the API runs it."""

import json
import os
from pathlib import Path

import numpy as np
import pytest

os.environ.setdefault("ORT_DATA_DIR", "/tmp/ort-test-data")

from app.models import UNITS, convert_model, reject_reason  # noqa: E402

trimesh = pytest.importorskip("trimesh")


def _glb_nodes(path: Path) -> set[str]:
    data = path.read_bytes()
    n = int.from_bytes(data[12:16], "little")
    return {node.get("name") for node in json.loads(data[20:20 + n])["nodes"]}


def _check(info: dict, out: Path, size_m: tuple[float, float, float], tol: float = 0.02) -> None:
    lo, hi = np.array(info["bbox_m"])
    assert np.allclose(hi - lo, size_m, atol=tol), (hi - lo, size_m)
    assert (out / "model.glb").stat().st_size > 100
    stored = json.loads((out / "model.json").read_text())
    assert set(stored["elements"]) <= {n.split("_")[0] for n in _glb_nodes(out / "model.glb")}


def test_stl_assumes_metres_and_turns_z_up(tmp_path):
    trimesh.creation.box((2, 1, 3)).export(tmp_path / "b.stl")
    info = convert_model(tmp_path / "b.stl", tmp_path)
    assert info["assumed_unit"] and info["units"] == "m"
    _check(info, tmp_path, (2, 3, 1))  # Z (3) becomes glTF Y


def test_unit_override(tmp_path):
    trimesh.creation.box((6000, 3000, 9000)).export(tmp_path / "b.obj")
    assert convert_model(tmp_path / "b.obj", tmp_path / "a")["units"] == "mm"  # building-sized in mm
    info = convert_model(tmp_path / "b.obj", tmp_path / "b", unit="in")
    assert not info["assumed_unit"]
    _check(info, tmp_path / "b", tuple(np.array([6000, 3000, 9000]) * UNITS["in"]), tol=0.5)


def test_ifc_elements_with_properties(tmp_path):
    pytest.importorskip("ifcopenshell")
    import ifcopenshell.api as api

    f = api.run("project.create_file", version="IFC4")
    proj = api.run("root.create_entity", f, ifc_class="IfcProject", name="Demo")
    api.run("unit.assign_unit", f)
    ctx = api.run("context.add_context", f, context_type="Model")
    body = api.run("context.add_context", f, context_type="Model", context_identifier="Body",
                   target_view="MODEL_VIEW", parent=ctx)
    storey = api.run("root.create_entity", f, ifc_class="IfcBuildingStorey", name="Level 1")
    api.run("aggregate.assign_object", f, relating_object=proj, products=[storey])
    wall = api.run("root.create_entity", f, ifc_class="IfcWall", name="W-01")
    rep = api.run("geometry.add_wall_representation", f, context=body, length=5, height=3, thickness=0.2)
    api.run("geometry.assign_representation", f, product=wall, representation=rep)
    api.run("geometry.edit_object_placement", f, product=wall)
    api.run("spatial.assign_container", f, relating_structure=storey, products=[wall])
    pset = api.run("pset.add_pset", f, product=wall, name="Pset_WallCommon")
    api.run("pset.edit_pset", f, pset=pset, properties={"FireRating": "2HR"})
    f.write(str(tmp_path / "w.ifc"))
    info = convert_model(tmp_path / "w.ifc", tmp_path)
    _check(info, tmp_path, (5, 3, 0.2))
    (el,) = info["elements"].values()
    assert el["category"] == "IfcWall" and el["name"] == "W-01" and el["level"] == "Level 1"
    assert el["props"]["Pset_WallCommon.FireRating"] == "2HR" and el["guid"]


def test_dxf_layers_and_units(tmp_path):
    ezdxf = pytest.importorskip("ezdxf")
    doc = ezdxf.new()
    doc.header["$INSUNITS"] = 2  # feet
    msp = doc.modelspace()
    msp.add_3dface([(0, 0, 0), (10, 0, 0), (10, 0, 8), (0, 0, 8)], dxfattribs={"layer": "A-WALL"})
    msp.add_line((0, 0, 0), (0, 20, 0), dxfattribs={"layer": "A-GRID"})
    doc.saveas(tmp_path / "p.dxf")
    info = convert_model(tmp_path / "p.dxf", tmp_path)
    assert info["units"] == "ft"
    _check(info, tmp_path, (10 * 0.3048, 8 * 0.3048, 20 * 0.3048))
    assert {e["name"] for e in info["elements"].values()} == {"A-WALL", "A-GRID"}
    assert info["counts"]["line_sets"] == 1


def test_step_solids_in_metres(tmp_path):
    gmsh = pytest.importorskip("gmsh")
    gmsh.initialize()
    gmsh.option.setNumber("General.Terminal", 0)
    gmsh.model.occ.addBox(0, 0, 0, 1000, 500, 300)  # millimetres
    gmsh.model.occ.addBox(2000, 0, 0, 200, 200, 2000)
    gmsh.model.occ.synchronize()
    gmsh.write(str(tmp_path / "parts.step"))
    gmsh.finalize()
    info = convert_model(tmp_path / "parts.step", tmp_path)
    assert info["counts"]["elements"] == 2
    _check(info, tmp_path, (2.2, 2.0, 0.5))


def test_rhino_feet(tmp_path):
    r = pytest.importorskip("rhino3dm")
    m3 = r.File3dm()
    m3.Settings.ModelUnitSystem = r.UnitSystem.Feet
    box = trimesh.creation.box((10, 8, 9))
    mesh = r.Mesh()
    for v in box.vertices:
        mesh.Vertices.Add(*map(float, v))
    for a, b, c in box.faces:
        mesh.Faces.AddFace(int(a), int(b), int(c))
    attr = r.ObjectAttributes()
    attr.Name = "Crate"
    m3.Objects.AddMesh(mesh, attr)
    m3.Write(str(tmp_path / "c.3dm"), 7)
    info = convert_model(tmp_path / "c.3dm", tmp_path)
    assert info["units"] == "ft" and list(info["elements"].values())[0]["name"] == "Crate"
    _check(info, tmp_path, (10 * 0.3048, 9 * 0.3048, 8 * 0.3048))


def test_fbx_through_assimp(tmp_path):
    import shutil

    if not shutil.which("assimp"):
        pytest.skip("assimp CLI not installed")
    trimesh.creation.box((2, 1, 3)).export(tmp_path / "b.obj")
    import subprocess

    subprocess.run(["assimp", "export", str(tmp_path / "b.obj"), str(tmp_path / "b.dae"), "-fcollada"], check=True,
                   capture_output=True)
    info = convert_model(tmp_path / "b.dae", tmp_path / "o")
    assert info["counts"]["triangles"] == 12


def test_closed_formats_explain_the_export(monkeypatch):
    monkeypatch.delenv("APS_CLIENT_ID", raising=False)
    why = reject_reason(".rvt")
    assert "Revit" in why and "IFC" in why
    assert "Navisworks" in reject_reason(".nwd") and "FBX" in reject_reason(".nwd")
    assert reject_reason(".ifc") is None
    monkeypatch.setenv("APS_CLIENT_ID", "x")
    monkeypatch.setenv("APS_CLIENT_SECRET", "y")
    assert reject_reason(".rvt") is None


def test_aps_manifest_parsing():
    from app.aps import svf_guids, urn_of

    assert urn_of("urn:adsk.objects:os.object:b/k.rvt") == "dXJuOmFkc2sub2JqZWN0czpvcy5vYmplY3Q6Yi9rLnJ2dA"
    m = {"derivatives": [{"outputType": "svf", "children": [
        {"role": "3d", "type": "geometry", "children": [
            {"role": "graphics", "mime": "application/autodesk-svf", "guid": "g3d"}]},
        {"role": "2d", "type": "geometry", "children": [
            {"role": "graphics", "mime": "application/autodesk-f2d", "guid": "g2d"}]}]}]}
    assert svf_guids(m) == ["g3d"]


def test_model_job_through_the_api(tmp_path):
    from fastapi.testclient import TestClient

    from app.main import app

    c = TestClient(app)
    trimesh.creation.box((2, 1, 3)).export(tmp_path / "b.stl")
    data = (tmp_path / "b.stl").read_bytes()
    assert c.post("/jobs/upload", json={"filename": "x.rvt", "bytes": 10, "kind": "model"}).status_code in (200, 400)
    job = c.post("/jobs/upload", json={"filename": "b.stl", "bytes": len(data), "kind": "model"}).json()["job_id"]
    assert c.put(f"/jobs/{job}/chunk?offset=0", content=data).status_code == 200
    assert c.post(f"/jobs/{job}/upload/finish").json()["status"] == "uploaded"
    meta = c.post(f"/jobs/{job}/convert?wait=true", json={"unit": "ft"}).json()
    assert meta["status"] == "converted", meta
    assert meta["model"]["units"] == "ft"
    assert c.get(f"/jobs/{job}/model.glb").content[:4] == b"glTF"
    assert c.get(f"/jobs/{job}/model.json").json()["counts"]["triangles"] == 12
    assert c.get("/models/formats").json()["native"]
    # a scan remembers what was appended to it
    scan = c.post("/jobs/upload", json={"filename": "s.ply", "bytes": 5}).json()["job_id"]
    placed = {"models": [{"job_id": job, "name": "b.stl", "position": [1, 0, 2], "rotation_deg": 90}]}
    assert c.put(f"/jobs/{scan}/models", json=placed).status_code == 200
    assert c.get(f"/jobs/{scan}/models").json() == placed
    assert c.post(f"/jobs/{scan}/convert").status_code == 400  # scans are segmented, not converted

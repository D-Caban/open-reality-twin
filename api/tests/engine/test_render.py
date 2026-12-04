"""Any-format pipeline: mesh room -> scene graph, units / colour handling, and exports."""

import numpy as np

from seg3d.formats import Cloud, load_any
from seg3d.scene import build_scene
from seg3d.scene.render import process_cloud


def _room_obj(path):
    def box(x0, y0, z0, x1, y1, z1):
        V = [[x, y, z] for x in (x0, x1) for y in (y0, y1) for z in (z0, z1)]
        return V, [[0, 1, 3, 2], [4, 6, 7, 5], [0, 4, 5, 1], [2, 3, 7, 6], [0, 2, 6, 4], [1, 5, 7, 3]]
    parts = [box(0, 0, -0.1, 8, 6, 0), box(0, 0, 0, 8, 0.15, 2.8), box(0, 5.85, 0, 8, 6, 2.8), box(0, 0, 0, 0.15, 6, 2.8),
             box(7.85, 0, 0, 8, 2.5, 2.8), box(7.85, 3.5, 0, 8, 6, 2.8), box(7.85, 2.5, 2.1, 8, 3.5, 2.8),
             box(2, 2, 0.72, 4, 3, 0.76)] + [box(x, y, 0, x + 0.07, y + 0.07, 0.72) for x in (2.05, 3.88) for y in (2.05, 2.88)] \
        + [box(5.6, 4.3, 0, 6.4, 5.2, 1.6)]
    lines, base = [], 0
    for V, F in parts:
        lines += [f"v {x} {y} {z}" for x, y, z in V]
        lines += ["f " + " ".join(str(base + i + 1) for i in f) for f in F]
        base += len(V)
    path.write_text("\n".join(lines))


def test_mesh_room_has_table_cabinet_one_door(tmp_path):
    f = tmp_path / "room.obj"
    _room_obj(f)
    c = load_any(f, mesh_points=600_000)
    scene, _ = build_scene(c.points, include_voxels=False)
    classes = sorted(o["class"] for o in scene["objects"])
    assert "table" in classes and "furniture" in classes and "column" not in classes
    table = next(o for o in scene["objects"] if o["class"] == "table")
    assert abs(table["dims"]["length"] - 2.0) < 0.15 and abs(table["dims"]["height"] - 0.76) < 0.12
    assert len(scene["doors"]) == 1 and abs(scene["doors"][0]["width"] - 1.0) < 0.15


def test_units_and_colour(tmp_path):
    from seg3d.scene.synth import make_warehouse

    xyz, *_ = make_warehouse(7, 0.7, density=1.5)
    rgb = np.tile(np.array([[0.2, 0.4, 0.8]], np.float32), (len(xyz), 1))
    sc_m, vox_m = process_cloud(Cloud(xyz.astype(float), info={"format": "t"}))
    sc_mm, vox_mm = process_cloud(Cloud(xyz.astype(float) * 1000 + 5e6, rgb, info={"format": "t"}))  # mm, georeferenced
    assert sc_mm["source"]["units_in_file"] == "mm" and sc_mm["counts"] == sc_m["counts"]
    assert abs(sc_mm["envelope"]["footprint"][0] - sc_m["envelope"]["footprint"][0]) < 0.5  # feet
    assert vox_mm["colour_source"].startswith("scan")
    import base64
    cols = np.frombuffer(base64.b64decode(vox_mm["rgb"]), np.uint8).reshape(-1, 3).astype(int)
    assert np.abs(np.median(cols, 0) - [51, 102, 204]).max() <= 12


def test_exports_documents_and_object_plys(tmp_path):
    """Hand-over documents in feet and every object as its own PLY, in the scan's own coordinates."""
    from plyfile import PlyData

    from seg3d.scene.extras import write_documents, write_object_plys

    f = tmp_path / "room.obj"
    _room_obj(f)
    c = load_any(f, mesh_points=300_000)
    pts = c.points + [1000.0, 2000.0, 50.0]  # georeferenced offset must survive the round trip
    scene, lab = build_scene(pts, include_voxels=False)
    docs = write_documents(scene, tmp_path / "out", units="ft")
    assert {"floorplan.svg", "floorplan.dxf", "report.html"} <= set(docs)
    report = (tmp_path / "out" / "report.html").read_text()
    assert "′" in report and "ft²" in report and " m²" not in report
    dxf = (tmp_path / "out" / "floorplan.dxf").read_text().split("\n")
    assert dxf[dxf.index("$INSUNITS") + 2] == "2"  # feet
    made = write_object_plys(pts, None, lab, scene, tmp_path / "out")
    table = next(o for o in scene["objects"] if o["class"] == "table")
    v = PlyData.read(str(tmp_path / "out" / made[table["id"]]["file"]))["vertex"]
    xyz = np.c_[v["x"], v["y"], v["z"]]
    assert made[table["id"]]["points"] == len(xyz) > 100
    assert np.all(xyz.min(0) > [1001.5, 2001.5, 49.9]) and np.all(xyz.max(0) < [1004.5, 2003.5, 51.0])
    assert (tmp_path / "out" / "objects.zip").stat().st_size > 0

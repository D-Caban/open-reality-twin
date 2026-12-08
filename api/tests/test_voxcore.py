"""seg3d.voxcore: VXM codec, octree, spatial index, graph export, and the API routes that serve them."""
import io
import json
import sys
import uuid
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from seg3d import voxcore as vc  # noqa: E402

SAMPLE = Path(__file__).resolve().parents[2] / "web/public/samples/warehouse"


def _payload(rng, n=4000, dims=(60, 50, 40), colours=None, as_b64=True):
    ijk = np.unique(rng.integers(0, dims, (n, 3)), axis=0)
    rng.shuffle(ijk)
    m = len(ijk)
    if colours is None:
        rgb = rng.integers(0, 256, (m, 3))
    else:
        rgb = rng.integers(0, 256, (colours, 3))[rng.integers(0, colours, m)]
    a = {"ijk": ijk.astype(np.uint16), "rgb": rgb.astype(np.uint8), "cls": rng.integers(0, 24, m).astype(np.uint8),
         "obj": rng.integers(-1, 3000, m).astype(np.int16)}
    meta = {"voxel_size_ft": 0.5, "origin_ft": [1.0, -2.0, 0.0], "dims": list(dims), "classes": {"floor": 1, "rack": 5},
            "frame": {"rotation_to_zup": np.eye(3).tolist(), "floor_z_m": 0.0}}
    return vc.to_json_payload(meta, a) if as_b64 else {**meta, "n": m, **a}


def _morton_sorted(a):
    order = np.argsort(vc.morton(a["ijk"].astype(np.int64)), kind="stable")
    return {k: v[order] for k, v in a.items()}


def test_morton_round_trip():
    rng = np.random.default_rng(1)
    ijk = rng.integers(0, 2 ** 16, (5000, 3))
    assert np.array_equal(vc.unmorton(vc.morton(ijk)), ijk)
    assert vc.morton(np.array([[1, 0, 0], [0, 1, 0], [0, 0, 1]])).tolist() == [1, 2, 4]


@pytest.mark.parametrize("dims", [(1, 1, 1), (2, 1, 1), (3, 5, 7), (64, 64, 64), (1000, 3, 2)])
def test_octree_round_trip(dims):
    rng = np.random.default_rng(sum(dims))
    ijk = np.unique(rng.integers(0, dims, (min(500, int(np.prod(dims))), 3)), axis=0)
    codes = np.sort(vc.morton(ijk))
    depth = vc.depth_for(dims)
    back = vc.octree_leaves(vc.octree_masks(codes, depth), depth)
    assert np.array_equal(back, vc.unmorton(codes))


@pytest.mark.parametrize("colours,layout", [(None, "rgb"), (40, "palette8"), (3000, "palette16")])
def test_vxm_round_trip(colours, layout):
    rng = np.random.default_rng(7)
    big = layout == "rgb"  # more distinct colours than a 16-bit palette holds
    vox = _payload(rng, n=90000 if big else 6000, dims=(100, 100, 100) if big else (60, 50, 40), colours=colours)
    data = vc.encode(vox)
    header, got = vc.decode(data)
    assert {s["name"]: s["layout"] for s in header["sections"]}["rgb"] == layout
    want = _morton_sorted(vc.arrays(vox))
    for k in vc.ARRAYS:
        assert np.array_equal(got[k], want[k]), k
    assert header["frame"] == vox["frame"] and header["classes"] == vox["classes"] and header["n"] == vox["n"]
    # and back to the JSON payload, same keys as voxels.json
    assert set(vc.to_json_payload(header, got)) == set(vox)


def test_vxm_rejects_bad_input():
    with pytest.raises(ValueError):
        vc.decode(b"JSON{}")
    vox = _payload(np.random.default_rng(3), n=50, as_b64=False)
    vox["ijk"] = np.concatenate([vox["ijk"][:1], vox["ijk"][:49]])  # a voxel twice
    with pytest.raises(ValueError, match="duplicate"):
        vc.encode(vox)


def test_empty_model():
    vox = {"voxel_size_ft": 1.0, "origin_ft": [0, 0, 0], "dims": [1, 1, 1], "n": 0, "ijk": "", "rgb": "", "cls": "",
           "obj": "", "classes": {}}
    _, a = vc.decode(vc.encode(vox))
    assert all(len(v) == 0 for v in a.values())


def test_payload_files(tmp_path):
    vox = _payload(np.random.default_rng(5), n=300)
    vc.write_payload(tmp_path / "voxels.vxm", vox)
    assert vc.find_payload(tmp_path).name == "voxels.vxm"
    back = vc.read_payload(tmp_path / "voxels.vxm")
    assert set(back) == set(vox) and back["n"] == vox["n"]
    vc.write_payload(tmp_path / "voxels.json", back)
    assert vc.find_payload(tmp_path).name == "voxels.json"
    assert vc.read_payload(tmp_path / "voxels.json") == back


def test_index_lookup_and_neighbours():
    rng = np.random.default_rng(11)
    dims = (20, 15, 10)
    ijk = np.unique(rng.integers(0, dims, (900, 3)), axis=0)
    rng.shuffle(ijk)
    idx = vc.VoxelIndex(ijk, dims)
    dense = np.full(dims, -1)
    dense[tuple(ijk.T)] = np.arange(len(ijk))
    cells = np.stack(np.meshgrid(*[np.arange(-1, d + 1) for d in dims], indexing="ij"), -1).reshape(-1, 3)
    inside = np.all((cells >= 0) & (cells < dims), 1)
    want = np.full(len(cells), -1)
    want[inside] = dense[tuple(cells[inside].T)]
    assert np.array_equal(idx.lookup(cells), want)
    v = 17
    nb = set(idx.neighbours(v, 26).tolist())
    brute = {u for u in range(len(ijk)) if u != v and np.abs(ijk[u] - ijk[v]).max() == 1}
    assert nb == brute
    box = idx.in_box((2, 2, 2), (5, 6, 7))
    assert set(box) == {u for u in range(len(ijk)) if np.all(ijk[u] >= (2, 2, 2)) and np.all(ijk[u] <= (5, 6, 7))}
    tops = idx.column_top()
    i, j, k = ijk[0]
    assert tops[(int(i), int(j))] == ijk[(ijk[:, 0] == i) & (ijk[:, 1] == j), 2].max()


@pytest.mark.parametrize("connectivity,maxsum", [(6, 1), (18, 2), (26, 3)])
def test_edges_match_brute_force(connectivity, maxsum):
    rng = np.random.default_rng(connectivity)
    ijk = np.unique(rng.integers(0, 9, (300, 3)), axis=0)
    e = vc.VoxelIndex(ijk, (9, 9, 9)).edges(connectivity)
    d = np.abs(ijk[:, None, :] - ijk[None, :, :])
    adj = (d.max(-1) == 1) & (d.sum(-1) <= maxsum)
    want = set(zip(*np.nonzero(adj)))
    assert set(zip(e[0].tolist(), e[1].tolist())) == want and e.shape[1] == len(want)
    assert np.all(np.diff(e[0]) >= 0)  # sorted by source


def test_coarsen_majority_and_mean():
    a = {"ijk": np.array([[0, 0, 0], [1, 0, 0], [1, 1, 1], [2, 0, 0]], np.uint16),
         "rgb": np.array([[0, 0, 0], [100, 100, 100], [200, 200, 200], [9, 9, 9]], np.uint8),
         "cls": np.array([5, 5, 1, 2], np.uint8), "obj": np.array([-1, 7, 7, 3], np.int16)}
    c = vc.coarsen(a, 1)
    order = np.lexsort(c["ijk"].T[::-1])
    c = {k: v[order] for k, v in c.items()}
    assert c["ijk"].tolist() == [[0, 0, 0], [1, 0, 0]]
    assert c["cls"].tolist() == [5, 2] and c["obj"].tolist() == [7, 3]
    assert c["rgb"].tolist() == [[100, 100, 100], [9, 9, 9]]


def test_graph_layout():
    vox = _payload(np.random.default_rng(2), n=3000, dims=(30, 30, 30))
    g = vc.graph(vox, connectivity=6)
    n = vox["n"]
    assert g["pos"].shape == (n, 3) and g["x"].shape == (n, 4) and g["y"].shape == (n,)
    assert g["edge_index"].dtype == np.int64 and g["edge_index"].shape[0] == 2
    e = set(zip(*g["edge_index"].tolist()))
    assert all((b, a) in e for a, b in e)  # both directions
    assert g["classes"].tolist() == ["floor", "rack"]
    z = np.load(io.BytesIO(vc.graph_npz(vox, 26, levels=1)))
    assert int(z["connectivity"]) == 26 and len(z["pos"]) < n


def test_sample_is_vxm_and_smaller():
    path = vc.find_payload(SAMPLE)
    assert path is not None and path.suffix == ".vxm"
    vox = vc.read_payload(path)
    assert vox["n"] > 100_000 and len(path.read_bytes()) < 0.15 * len(json.dumps(vox))


# --------------------------------------------------------------------------------------------- API routes


def test_api_serves_vxm_and_graph():
    from fastapi.testclient import TestClient

    from app.main import DATA_ROOT, app

    vox = _payload(np.random.default_rng(9), n=2000)
    job_id = uuid.uuid4().hex[:12]
    job = DATA_ROOT / job_id
    job.mkdir(parents=True)
    (job / "meta.json").write_text(json.dumps({"status": "segmented", "created_at": 0}))
    (job / "scene.json").write_text(json.dumps({"objects": []}))
    (job / "voxels.json").write_text(json.dumps(vox))
    c = TestClient(app)

    r = c.get(f"/jobs/{job_id}/voxels.vxm")
    assert r.status_code == 200 and r.content[:4] == b"VXM1"
    _, a = vc.decode(r.content)
    assert np.array_equal(a["cls"], _morton_sorted(vc.arrays(vox))["cls"])

    # a newer voxels.json (the knowledge step rewrites it) remakes the VXM
    vox2 = _payload(np.random.default_rng(10), n=500)
    import os
    import time
    (job / "voxels.json").write_text(json.dumps(vox2))
    later = time.time() + 5
    os.utime(job / "voxels.json", (later, later))
    assert vc.decode(c.get(f"/jobs/{job_id}/voxels.vxm").content)[0]["n"] == vox2["n"]

    assert "voxel-graph.npz" in c.get(f"/jobs/{job_id}/deliverables").json()["documents"]
    r = c.get(f"/jobs/{job_id}/deliverables/voxel-graph.npz")
    assert r.status_code == 200 and "voxel-graph-c6.npz" in r.headers["content-disposition"]
    z = np.load(io.BytesIO(r.content))
    assert len(z["pos"]) == vox2["n"] and z["edge_index"].shape[0] == 2
    r = c.get(f"/jobs/{job_id}/voxel-graph.npz", params={"connectivity": 26, "levels": 1})
    assert r.status_code == 200 and int(np.load(io.BytesIO(r.content))["connectivity"]) == 26
    assert c.get(f"/jobs/{job_id}/voxel-graph.npz", params={"connectivity": 7}).status_code == 400

    (job / "voxels.json").unlink()
    (job / "voxels.vxm").unlink()
    assert c.get(f"/jobs/{job_id}/voxels.vxm").status_code == 409

"""Gaussian splats: more formats read through splat-transform, and the compressed SPZ download."""

import os
from pathlib import Path

import numpy as np
import pytest

os.environ.setdefault("ORT_DATA_DIR", "/tmp/ort-test-data")

from seg3d.formats import load_any, splat_transform, splat_transform_cmd  # noqa: E402

C0 = 0.28209479177387814
NAMES = ["x", "y", "z", "f_dc_0", "f_dc_1", "f_dc_2", "opacity", "scale_0", "scale_1", "scale_2",
         "rot_0", "rot_1", "rot_2", "rot_3"]


def gaussian_ply(path: Path, n: int = 4000) -> Path:
    """A flat 2 m x 2 m patch of opaque splats plus 100 transparent floaters."""
    rng = np.random.default_rng(1)
    a = np.zeros((n + 100, len(NAMES)), np.float32)
    a[:n, 0:2] = rng.uniform(0, 2, (n, 2))
    a[n:, 0:3] = rng.uniform(0, 2, (100, 3))
    a[:, 3:6] = (0.6 - 0.5) / C0
    a[:n, 6] = 4.0  # sigmoid -> 0.98
    a[n:, 6] = -5.0  # floaters
    a[:, 7:10] = np.log(0.01)
    a[:, 10] = 1.0
    head = f"ply\nformat binary_little_endian 1.0\nelement vertex {len(a)}\n" + "".join(
        f"property float {k}\n" for k in NAMES) + "end_header\n"
    path.write_bytes(head.encode() + a.tobytes())
    return path


needs_tool = pytest.mark.skipif(not splat_transform_cmd(), reason="splat-transform (Node) not installed")


@needs_tool
@pytest.mark.parametrize("ext", [".sog", ".spz"])
def test_compressed_splats_read_back(tmp_path, ext):
    ply = gaussian_ply(tmp_path / "patch.ply")
    out = splat_transform(ply, tmp_path / f"patch{ext}")  # .spz: version 4, beyond the built-in reader
    cloud = load_any(out)
    assert 3800 <= len(cloud) <= 4000  # floaters dropped
    assert np.allclose(cloud.points[:, 2], 0, atol=0.02)
    assert cloud.info["format"] in (ext[1:], "spz")


@needs_tool
def test_splat_spz_download(tmp_path):
    from fastapi.testclient import TestClient

    from app.main import app

    c = TestClient(app)
    data = gaussian_ply(tmp_path / "cap.ply").read_bytes()
    job = c.post("/jobs/upload", json={"filename": "cap.ply", "bytes": len(data)}).json()["job_id"]
    c.put(f"/jobs/{job}/chunk?offset=0", content=data)
    assert c.post(f"/jobs/{job}/upload/finish").status_code == 200
    r = c.get(f"/jobs/{job}/splat.spz")
    assert r.status_code == 200 and r.content[:4] in (b"NGSP", b"\x1f\x8b\x08\x00")  # SPZ v4 / older gzip
    assert len(r.content) < len(data) / 3
    assert c.get(f"/jobs/{job}/deliverables/splat.spz").status_code == 200


def test_point_cloud_is_not_a_splat(tmp_path):
    from fastapi.testclient import TestClient

    from app.main import app

    c = TestClient(app)
    pts = np.random.default_rng(0).random((50, 3)).astype(np.float32)
    data = b"ply\nformat binary_little_endian 1.0\nelement vertex 50\nproperty float x\nproperty float y\nproperty float z\nend_header\n" + pts.tobytes()
    job = c.post("/jobs/upload", json={"filename": "p.ply", "bytes": len(data)}).json()["job_id"]
    c.put(f"/jobs/{job}/chunk?offset=0", content=data)
    c.post(f"/jobs/{job}/upload/finish")
    assert c.get(f"/jobs/{job}/splat.spz").status_code == 404

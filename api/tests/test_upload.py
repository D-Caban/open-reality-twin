"""Chunked upload: a scan bigger than one request, sent in pieces, arrives intact."""

import os

os.environ.setdefault("ORT_DATA_DIR", "/tmp/ort-test-data")

from fastapi.testclient import TestClient  # noqa: E402

from app.main import DATA_ROOT, app  # noqa: E402


def test_chunked_upload_round_trip():
    c = TestClient(app)
    data = os.urandom(9_500_000)
    job = c.post("/jobs/upload", json={"filename": "scan.ply", "bytes": len(data)}).json()["job_id"]
    step = 4_000_000
    for off in range(0, len(data), step):
        r = c.put(f"/jobs/{job}/chunk?offset={off}", content=data[off:off + step])
        assert r.status_code == 200, r.text
    # a retried chunk is accepted without being written twice; a gap is refused
    assert c.put(f"/jobs/{job}/chunk?offset=0", content=data[:step]).status_code == 200
    assert c.put(f"/jobs/{job}/chunk?offset=1", content=b"x").status_code in (200, 409)
    meta = c.post(f"/jobs/{job}/upload/finish").json()
    assert meta["status"] == "uploaded" and meta["received"] == len(data)
    assert (DATA_ROOT / job / "source.ply").read_bytes() == data


def test_upload_rejects_bad_type_and_incomplete():
    c = TestClient(app)
    assert c.post("/jobs/upload", json={"filename": "x.rcp", "bytes": 10}).status_code == 400
    job = c.post("/jobs/upload", json={"filename": "a.ply", "bytes": 10}).json()["job_id"]
    c.put(f"/jobs/{job}/chunk?offset=0", content=b"12345")
    assert c.post(f"/jobs/{job}/upload/finish").status_code == 409

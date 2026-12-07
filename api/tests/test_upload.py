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


def test_suspended_blob_store_falls_back_to_this_instance(monkeypatch):
    """A Blob store suspended for its plan's limits must not break uploads: the instance keeps them on disk."""
    import sys
    import types

    from app import store

    class BlobStoreSuspendedError(Exception):
        pass

    class BlobNotFoundError(Exception):
        pass

    def refuse(*_a, **_k):
        raise BlobStoreSuspendedError("Vercel Blob: Store is suspended")

    fake = types.ModuleType("vercel.blob.sync")
    fake.put_blob = fake.get_blob = fake.query_blobs = fake.delete_blob = fake.stream_blob = refuse
    fake.multipart_upload_blob = refuse
    fake.BlobNotFoundError = BlobNotFoundError
    pkg, blob = types.ModuleType("vercel"), types.ModuleType("vercel.blob")
    blob.sync = fake
    pkg.blob = blob
    monkeypatch.setitem(sys.modules, "vercel", pkg)
    monkeypatch.setitem(sys.modules, "vercel.blob", blob)
    monkeypatch.setitem(sys.modules, "vercel.blob.sync", fake)
    monkeypatch.setenv("BLOB_READ_WRITE_TOKEN", "vercel_blob_rw_test_x")
    monkeypatch.setattr(store, "_off", None)

    c = TestClient(app)
    data = os.urandom(5_000_000)
    job = c.post("/jobs/upload", json={"filename": "model.ifc", "bytes": len(data), "kind": "model"}).json()["job_id"]
    for off in range(0, len(data), 4_000_000):
        r = c.put(f"/jobs/{job}/chunk?offset={off}", content=data[off:off + 4_000_000])
        assert r.status_code == 200, r.text
    meta = c.post(f"/jobs/{job}/upload/finish").json()
    assert meta["status"] == "uploaded" and (DATA_ROOT / job / "source.ifc").read_bytes() == data
    assert c.get("/health").json()["storage"].startswith("off: BlobStoreSuspendedError")


def _fake_blob(monkeypatch, **funcs):
    """Install a fake vercel.blob.sync with the given functions; the rest raise."""
    import sys
    import types

    from app import store

    class BlobStoreSuspendedError(Exception):
        pass

    class BlobNotFoundError(Exception):
        pass

    def refuse(*_a, **_k):
        raise BlobStoreSuspendedError("Vercel Blob: Store is suspended")

    fake = types.ModuleType("vercel.blob.sync")
    for name in ("put_blob", "get_blob", "query_blobs", "delete_blob", "stream_blob", "multipart_upload_blob"):
        setattr(fake, name, funcs.get(name, refuse))
    fake.BlobNotFoundError = BlobNotFoundError
    pkg, blob = types.ModuleType("vercel"), types.ModuleType("vercel.blob")
    blob.sync = fake
    pkg.blob = blob
    monkeypatch.setitem(sys.modules, "vercel", pkg)
    monkeypatch.setitem(sys.modules, "vercel.blob", blob)
    monkeypatch.setitem(sys.modules, "vercel.blob.sync", fake)
    monkeypatch.setenv("BLOB_READ_WRITE_TOKEN", "vercel_blob_rw_test_x")
    monkeypatch.setattr(store, "_off", None)
    monkeypatch.setattr(store, "_checked", 0.0)
    monkeypatch.setattr(store, "_pruned", 0.0)
    return store


def test_health_checks_the_store_before_saying_shared(monkeypatch):
    """A fresh instance must not report shared storage while the store is suspended."""
    _fake_blob(monkeypatch)
    assert TestClient(app).get("/health").json()["storage"].startswith("off: BlobStoreSuspendedError")


def test_unknown_job_says_why_when_storage_is_off(monkeypatch):
    _fake_blob(monkeypatch)
    r = TestClient(app).get("/jobs/abcdef123456")
    assert r.status_code == 404 and "Shared job storage is off" in r.json()["detail"]


def test_prune_deletes_only_old_jobs(monkeypatch):
    """The shared store keeps the same TTL as local disk, so it cannot grow until its plan suspends it."""
    from datetime import datetime, timedelta, timezone
    from types import SimpleNamespace

    now = datetime.now(timezone.utc)
    listing = [
        SimpleNamespace(pathname="jobs/oldjob000001/meta.json", uploaded_at=now - timedelta(days=5)),
        SimpleNamespace(pathname="jobs/oldjob000001/source.ifc", uploaded_at=now - timedelta(days=4)),
        SimpleNamespace(pathname="jobs/newjob000002/meta.json", uploaded_at=now - timedelta(days=5)),
        SimpleNamespace(pathname="jobs/newjob000002/model.glb", uploaded_at=now - timedelta(hours=1)),
        SimpleNamespace(pathname="jobs/runjob000003/meta.json", uploaded_at=now - timedelta(days=9)),
    ]
    deleted: list[str] = []
    store = _fake_blob(monkeypatch, query_blobs=lambda **_k: iter(listing),
                       delete_blob=lambda names: deleted.extend(names))
    assert store.prune(72 * 3600, keep={"runjob000003"}) == ["oldjob000001"]
    assert sorted(deleted) == ["jobs/oldjob000001/meta.json", "jobs/oldjob000001/source.ifc"]
    assert store.prune(72 * 3600) == []  # at most once an hour per instance

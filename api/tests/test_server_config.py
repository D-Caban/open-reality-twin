"""Running the API as one server (Railway or any host) with the web app on another domain."""

import os
import shutil
from collections import namedtuple

os.environ.setdefault("ORT_DATA_DIR", "/tmp/ort-test-data")

from fastapi.testclient import TestClient  # noqa: E402

from app import main  # noqa: E402

PREVIEW = r"^https://open-reality-twin(-[a-z0-9]+)*-d-cabans-projects\.vercel\.app$"


def _client_with_regex(monkeypatch, regex):
    """The CORS middleware reads its options when the stack is built; rebuild it with `regex`."""
    for m in main.app.user_middleware:
        if m.cls.__name__ == "CORSMiddleware":
            monkeypatch.setitem(m.kwargs, "allow_origin_regex", regex)
    monkeypatch.setattr(main.app, "middleware_stack", None)
    return TestClient(main.app)


def _preflight(c, origin):
    return c.options("/health", headers={"Origin": origin, "Access-Control-Request-Method": "GET"})


def test_vercel_previews_allowed_by_regex(monkeypatch):
    c = _client_with_regex(monkeypatch, PREVIEW)
    ok = _preflight(c, "https://open-reality-twin-id5or5a8k-d-cabans-projects.vercel.app")
    assert ok.status_code == 200
    assert ok.headers["access-control-allow-origin"] == "https://open-reality-twin-id5or5a8k-d-cabans-projects.vercel.app"
    assert _preflight(c, "https://evil.example.com").status_code == 400
    assert _preflight(c, "https://open-reality-twin-x-d-cabans-projects.vercel.app.evil.com").status_code == 400


def test_upload_refused_when_disk_is_full(monkeypatch):
    """A small volume must refuse a file it cannot hold before any of it arrives, with a reason."""
    usage = namedtuple("usage", "total used free")
    monkeypatch.setattr(shutil, "disk_usage", lambda _p: usage(10**9, 10**9 - 300 * 2**20, 300 * 2**20))
    c = TestClient(main.app)
    r = c.post("/jobs/upload", json={"filename": "scan.e57", "bytes": 200 * 2**20})
    assert r.status_code == 507 and "disk is too full" in r.json()["detail"]
    assert c.post("/jobs/upload", json={"filename": "scan.e57", "bytes": 10 * 2**20}).status_code == 200

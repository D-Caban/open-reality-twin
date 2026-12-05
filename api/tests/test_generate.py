"""Generative 3-D through fal: the queue flow, scaling to a height, and the API job (fal mocked)."""

import json
import os

import numpy as np
import pytest

os.environ.setdefault("ORT_DATA_DIR", "/tmp/ort-test-data")
trimesh = pytest.importorskip("trimesh")


@pytest.fixture
def fake_fal(monkeypatch, tmp_path):
    from app import fal

    glb = tmp_path / "chair.glb"
    trimesh.Scene([trimesh.creation.box((0.5, 1.0, 0.5))]).export(glb)  # 1 unit tall, centred on the origin
    calls = []

    def http(method, url, body=None, timeout=120):
        calls.append((method, url, body))
        if method == "POST":
            return {"request_id": "r1", "status_url": "https://q/s", "response_url": "https://q/r"}
        if url.endswith("/s"):
            return {"status": "COMPLETED"}
        return {"model_glb": {"url": "https://files/chair.glb"}}

    monkeypatch.setenv("FAL_KEY", "test")
    monkeypatch.setattr(fal, "_http", http)
    monkeypatch.setattr(fal, "_download", lambda url, dest: dest.write_bytes(glb.read_bytes()))
    monkeypatch.setattr(fal.time, "sleep", lambda s: None)
    return calls


def test_generate_scales_and_stands_on_floor(fake_fal, tmp_path):
    from app import fal

    info = fal.generate(tmp_path, lambda s: None, prompt="an office chair", height_m=0.9144)
    lo, hi = np.array(info["bbox_m"])
    assert abs(hi[1] - 0.9144) < 1e-3 and abs(lo[1]) < 1e-6  # 3 ft tall, on Y = 0
    assert (tmp_path / "model.glb").read_bytes()[:4] == b"glTF"
    method, url, body = fake_fal[0]
    assert url.endswith(fal.TEXT_TO_3D) and body["prompt"] == "an office chair"


def test_photo_goes_to_image_to_3d(fake_fal, tmp_path):
    from app import fal

    fal.generate(tmp_path, lambda s: None, image_data_url="data:image/png;base64,AAAA", quality="detail")
    _, url, body = fake_fal[0]
    assert url.endswith(fal.IMAGE_TO_3D) and body["face_count"] == fal.FACES["detail"]


def test_generate_job_through_the_api(fake_fal, monkeypatch):
    from fastapi.testclient import TestClient

    from app import main
    from app.main import app

    # the worker normally runs in a spawned process, where the fal mock would not apply
    monkeypatch.setattr(main, "_in_process", lambda target, job, arg, what="": target(str(job), arg))

    c = TestClient(app)
    meta = c.post("/models/generate?wait=true", json={"prompt": "a forklift", "height_ft": 7}).json()
    assert meta["status"] == "converted", meta
    job = meta["job_id"]
    assert c.get(f"/jobs/{job}/model.glb").content[:4] == b"glTF"
    assert abs(c.get(f"/jobs/{job}/model.json").json()["bbox_m"][1][1] - 7 * 0.3048) < 1e-3
    assert c.get("/models/formats").json()["generate_enabled"] is True


def test_without_a_key(monkeypatch):
    from fastapi.testclient import TestClient

    from app.main import app

    monkeypatch.delenv("FAL_KEY", raising=False)
    monkeypatch.setenv("ORT_HF_SPACES", "0")
    r = TestClient(app).post("/models/generate", json={"prompt": "x"})
    assert r.status_code == 503 and "FAL_KEY" in r.json()["detail"]


def test_free_hugging_face_route(monkeypatch, tmp_path):
    """Without FAL_KEY: text -> FLUX Space picture -> TRELLIS Space GLB (gradio_client mocked)."""
    pytest.importorskip("gradio_client")
    from app import hfspaces
    from app.main import _generator

    monkeypatch.delenv("FAL_KEY", raising=False)
    monkeypatch.delenv("ORT_HF_SPACES", raising=False)
    assert _generator() is hfspaces
    glb = tmp_path / "t.glb"
    trimesh.Scene([trimesh.creation.box((1.0, 2.0, 1.0))]).export(glb)
    png = tmp_path / "p.webp"
    png.write_bytes(b"img")
    calls = []

    class FakeClient:
        def __init__(self, space):
            self.space = space

        def predict(self, *args, api_name=None, **kw):
            calls.append((self.space, api_name, kw))
            if api_name == "/infer":
                return (str(png), 1)
            if api_name == "/preprocess_image":
                return str(png)
            if api_name == "/generate_and_extract_glb":
                return ("video.mp4", str(glb), str(glb))
            return None

    monkeypatch.setattr(hfspaces, "_client", FakeClient)
    out = tmp_path / "out"
    out.mkdir()
    info = hfspaces.generate(out, lambda s: None, prompt="a pallet", height_m=0.3048)
    assert [c[1] for c in calls] == ["/infer", "/start_session", "/preprocess_image", "/generate_and_extract_glb"]
    assert calls[0][0] == hfspaces.TEXT_IMAGE_SPACE and calls[-1][0] == hfspaces.IMAGE_3D_SPACES[0]
    assert abs(info["bbox_m"][1][1] - 0.3048) < 1e-3 and "free" in info["format"]


def test_quota_errors_are_explained():
    from app.hfspaces import _friendly

    msg = str(_friendly(Exception("You have exceeded your GPU quota (60s left)"), "microsoft/TRELLIS"))
    assert "quota" in msg and "HF_TOKEN" in msg

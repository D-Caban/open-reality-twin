"""Generative 3-D through fal (fal.ai): a photo or a text prompt becomes a textured 3-D model (GLB) that is added to the
scene like any appended design model.

  FAL_KEY            fal API key (required; generations are billed to that fal account)
  ORT_FAL_IMAGE_3D   image-to-3D endpoint (default hunyuan-3d/v3.6/image-to-3d)
  ORT_FAL_TEXT_3D    text-to-3D endpoint  (default hunyuan-3d/v3.6/text-to-3d)

Requests go through fal's queue (submit, poll status, fetch the result), so long generations survive slow models.
"""

from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable

QUEUE = "https://queue.fal.run"
IMAGE_TO_3D = os.environ.get("ORT_FAL_IMAGE_3D", "hunyuan-3d/v3.6/image-to-3d")
TEXT_TO_3D = os.environ.get("ORT_FAL_TEXT_3D", "hunyuan-3d/v3.6/text-to-3d")
# triangles: enough for an object in a room, light enough for a phone
FACES = {"fast": 60_000, "detail": 250_000}


def enabled() -> bool:
    return bool(os.environ.get("FAL_KEY"))


def _http(method: str, url: str, body: dict | None = None, timeout: float = 120) -> Any:
    req = urllib.request.Request(url, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Authorization": f"Key {os.environ['FAL_KEY']}",
                                          "Content-Type": "application/json", "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        detail = e.read()[:400].decode("utf-8", "replace")
        if e.code in (401, 403):
            raise RuntimeError("fal refused the key (FAL_KEY): check it at fal.ai/dashboard/keys") from e
        raise RuntimeError(f"fal {e.code}: {detail}") from e


def run(endpoint: str, payload: dict[str, Any], progress: Callable[[str], None], timeout: float = 1500) -> dict:
    sub = _http("POST", f"{QUEUE}/{endpoint}", payload)
    status_url = sub.get("status_url") or f"{QUEUE}/{endpoint}/requests/{sub['request_id']}/status"
    result_url = sub.get("response_url") or f"{QUEUE}/{endpoint}/requests/{sub['request_id']}"
    t0 = time.time()
    while True:
        st = _http("GET", status_url)
        state = st.get("status")
        if state == "COMPLETED":
            return _http("GET", result_url)
        if state in ("FAILED", "ERROR", "CANCELLED"):
            raise RuntimeError(f"fal generation {state.lower()}: {st.get('error') or st}")
        pos = st.get("queue_position")
        progress("waiting in fal's queue" + (f" (position {pos})" if pos else "") if state == "IN_QUEUE" else "generating the 3-D model")
        if time.time() - t0 > timeout:
            raise TimeoutError("fal took too long")
        time.sleep(3)


def _download(url: str, dest: Path) -> None:
    with urllib.request.urlopen(url, timeout=600) as r, dest.open("wb") as fh:
        while chunk := r.read(1 << 20):
            fh.write(chunk)


def generate(out_dir: Path, progress: Callable[[str], None], *, prompt: str | None = None,
             image_data_url: str | None = None, quality: str = "fast", height_m: float | None = None,
             name: str = "Generated model") -> dict[str, Any]:
    """Generate a model with fal and write model.glb (metres, Y up; textures kept) + model.json to out_dir."""
    if not enabled():
        raise RuntimeError("Generative 3-D needs a fal API key on the server (FAL_KEY in the Vercel project)")
    payload: dict[str, Any] = {"face_count": FACES.get(quality, FACES["fast"]), "generate_type": "Normal",
                               "texture_resolution": "2k" if quality == "fast" else "4k"}
    if image_data_url:
        payload["image_url"] = image_data_url
        endpoint = IMAGE_TO_3D
    elif prompt:
        payload["prompt"] = prompt[:1000]
        endpoint = TEXT_TO_3D
    else:
        raise ValueError("Give a prompt or a photo")
    progress("sending to fal")
    res = run(endpoint, payload, progress)
    glb = (res.get("model_glb") or {}).get("url") or (res.get("model_mesh") or {}).get("url")
    if not glb:
        raise RuntimeError(f"fal returned no GLB: {list(res)}")
    progress("downloading the model")
    raw = out_dir / "generated.glb"
    _download(glb, raw)
    return finish(raw, out_dir, height_m=height_m, name=name, source=endpoint, prompt=prompt)


def finish(raw: Path, out_dir: Path, *, height_m: float | None, name: str, source: str,
           prompt: str | None = None) -> dict[str, Any]:
    """Stand the generated GLB on Y = 0, scale it to `height_m`, and write model.glb + model.json (one element)."""
    import numpy as np
    import trimesh

    scene = trimesh.load(str(raw), force="scene")
    lo, hi = scene.bounds
    h = float(hi[1] - lo[1]) or 1.0
    s = (height_m / h) if height_m else 1.0
    T = np.eye(4)
    T[:3, :3] *= s
    T[:3, 3] = [-(lo[0] + hi[0]) / 2 * s, -lo[1] * s, -(lo[2] + hi[2]) / 2 * s]
    scene.apply_transform(T)
    tmp = out_dir / "model.glb.tmp"
    tmp.write_bytes(scene.export(file_type="glb"))
    tmp.replace(out_dir / "model.glb")
    lo, hi = scene.bounds
    tris = int(sum(len(g.faces) for g in scene.geometry.values() if hasattr(g, "faces")))
    info = {
        "format": "Generated (fal)", "source": name, "units": "m", "up": "y", "assumed_unit": False,
        "offset_m": [0, 0, 0], "bbox_m": [[float(x) for x in lo], [float(x) for x in hi]],
        "counts": {"elements": 1, "triangles": tris, "line_sets": 0},
        "elements": {}, "warnings": [], "generated": {"endpoint": source, "prompt": prompt},
    }
    (out_dir / "model.json").write_text(json.dumps(info), encoding="utf-8")
    raw.unlink(missing_ok=True)
    return info

"""Autodesk Platform Services (APS) Model Derivative: Revit, Navisworks, AutoCAD DWG and other closed formats.

Set APS_CLIENT_ID and APS_CLIENT_SECRET (a free APS app at aps.autodesk.com, with the Model Derivative and Data
Management APIs). The file is uploaded to a transient OSS bucket (deleted by Autodesk after 24 hours), translated
to SVF, and svf-utils (Node, app/svf) turns the SVF geometry and property database into glTF + element data,
which app.models scales to metres and stores like any other model.

  APS_CLIENT_ID / APS_CLIENT_SECRET   credentials (required)
  APS_BUCKET                          bucket key (default ort-<hash of the client id>)
  APS_REGION                          US (default), EMEA or AUS
  ORT_SVF_DIR                         where app/svf's node_modules live (default: next to this file)
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import shutil
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Callable

import numpy as np

HOST = "https://developer.api.autodesk.com"
SCOPES = "data:read data:write data:create bucket:create bucket:read viewables:read"
PART = 64 * 1024 * 1024
SVF_DIR = Path(os.environ.get("ORT_SVF_DIR", Path(__file__).resolve().parent / "svf"))

_token: dict[str, Any] = {}


def enabled() -> bool:
    return bool(os.environ.get("APS_CLIENT_ID") and os.environ.get("APS_CLIENT_SECRET"))


def _http(method: str, url: str, *, token: str | None = None, body: bytes | dict | None = None,
          headers: dict[str, str] | None = None, ok: tuple[int, ...] = (200, 201, 202)) -> tuple[int, Any]:
    h = dict(headers or {})
    if token:
        h["Authorization"] = f"Bearer {token}"
    data = body
    if isinstance(body, dict):
        data = json.dumps(body).encode()
        h.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url if url.startswith("http") else HOST + url, data=data, headers=h, method=method)
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            raw, code = r.read(), r.status
    except urllib.error.HTTPError as e:
        raw, code = e.read(), e.code
    if code not in ok:
        raise RuntimeError(f"Autodesk {method} {url.split('?')[0]} -> {code}: {raw[:300].decode('utf-8', 'replace')}")
    try:
        return code, json.loads(raw) if raw else {}
    except ValueError:
        return code, raw


def token() -> str:
    if _token.get("value") and _token.get("expires", 0) > time.time() + 120:
        return _token["value"]
    cid, secret = os.environ["APS_CLIENT_ID"], os.environ["APS_CLIENT_SECRET"]
    basic = base64.b64encode(f"{cid}:{secret}".encode()).decode()
    _, res = _http("POST", "/authentication/v2/token",
                   body=urllib.parse.urlencode({"grant_type": "client_credentials", "scope": SCOPES}).encode(),
                   headers={"Authorization": f"Basic {basic}", "Content-Type": "application/x-www-form-urlencoded",
                            "Accept": "application/json"})
    _token.update(value=res["access_token"], expires=time.time() + int(res.get("expires_in", 3600)))
    return _token["value"]


def bucket_key() -> str:
    if os.environ.get("APS_BUCKET"):
        return os.environ["APS_BUCKET"]
    return "ort-" + hashlib.sha1(os.environ["APS_CLIENT_ID"].encode()).hexdigest()[:16] + "-models"


def urn_of(object_id: str) -> str:
    return base64.urlsafe_b64encode(object_id.encode()).decode().rstrip("=")


def upload(src: Path, object_key: str, progress: Callable[[str], None]) -> str:
    tok, bucket = token(), bucket_key()
    region = os.environ.get("APS_REGION", "US")
    _http("POST", "/oss/v2/buckets", token=tok, body={"bucketKey": bucket, "policyKey": "transient"},
          headers={"x-ads-region": region}, ok=(200, 409))
    size = src.stat().st_size
    parts = max(1, -(-size // PART))
    path = f"/oss/v2/buckets/{bucket}/objects/{urllib.parse.quote(object_key)}/signeds3upload"
    _, signed = _http("GET", f"{path}?parts={parts}&minutesExpiration=60", token=tok)
    with src.open("rb") as fh:
        for i, url in enumerate(signed["urls"]):
            progress(f"uploading to Autodesk ({i + 1}/{parts})")
            _http("PUT", url, body=fh.read(PART), headers={"Content-Type": "application/octet-stream"})
    _, done = _http("POST", path, token=tok, body={"uploadKey": signed["uploadKey"]})
    return done["objectId"]


def translate(urn: str, root: str | None = None) -> None:
    body: dict[str, Any] = {"input": {"urn": urn}, "output": {"formats": [{"type": "svf", "views": ["3d"]}]}}
    if root:
        body["input"].update(compressedUrn=True, rootFilename=root)
    _http("POST", "/modelderivative/v2/designdata/job", token=token(), body=body, headers={"x-ads-force": "true"})


def manifest(urn: str) -> dict[str, Any]:
    _, m = _http("GET", f"/modelderivative/v2/designdata/{urn}/manifest", token=token(), ok=(200, 202))
    return m


def svf_guids(m: dict[str, Any]) -> list[str]:
    """3-D SVF graphics derivatives in a manifest."""
    out: list[str] = []

    def walk(node: dict[str, Any], three_d: bool) -> None:
        three_d = three_d or node.get("role") == "3d"
        if node.get("role") == "graphics" and node.get("mime") == "application/autodesk-svf" and three_d:
            out.append(node["guid"])
        for c in node.get("children", []) or []:
            walk(c, three_d)

    for d in m.get("derivatives", []):
        if d.get("outputType") == "svf":
            walk(d, False)
    return out


def wait(urn: str, progress: Callable[[str], None], timeout: float = 3600) -> dict[str, Any]:
    t0 = time.time()
    while True:
        m = manifest(urn)
        status = m.get("status")
        if status == "success":
            return m
        if status in ("failed", "timeout"):
            msgs = [x.get("message") for d in m.get("derivatives", []) for x in d.get("messages", []) or []]
            raise RuntimeError("Autodesk could not translate the file: " + "; ".join(str(x) for x in msgs if x)[:400])
        progress(f"Autodesk translating: {m.get('progress', 'queued')}")
        if time.time() - t0 > timeout:
            raise TimeoutError("Autodesk translation took too long")
        time.sleep(5)


def svf_to_gltf(urn: str, guid: str, out: Path) -> dict[str, Any]:
    """Run app/svf/convert.cjs: out/model.gltf + out/props.json + out/meta.json."""
    node = shutil.which("node")
    if not node or not (SVF_DIR / "node_modules" / "svf-utils").exists():
        raise RuntimeError("svf-utils is not installed on this server (cd api/app/svf && npm ci)")
    env = {**os.environ, "APS_ACCESS_TOKEN": token()}
    run = subprocess.run([node, str(SVF_DIR / "convert.cjs"), urn, guid, str(out)], env=env, capture_output=True,
                         text=True, timeout=3600)
    if run.returncode != 0:
        raise RuntimeError(f"SVF to glTF failed: {(run.stderr or run.stdout).strip()[-400:]}")
    return json.loads((out / "meta.json").read_text(encoding="utf-8"))


SVF_UNITS = {"ft": "ft", "feet": "ft", "foot": "ft", "in": "in", "inch": "in", "m": "m", "meter": "m", "metre": "m",
             "mm": "mm", "millimeter": "mm", "cm": "cm", "centimeter": "cm", "decimal-ft": "ft", "decimal-in": "in",
             "ft-and-fractional-in": "ft", "ft-and-decimal-in": "ft", "fractional-in": "in"}


def convert(src: Path, b: Any, progress: Callable[[str], None]) -> None:
    """Translate src with APS and fill the app.models Builder `b` with its elements."""
    import trimesh

    progress("uploading to Autodesk")
    key = f"{int(time.time())}-{hashlib.sha1(src.read_bytes()[:1 << 20]).hexdigest()[:10]}{src.suffix.lower()}"
    urn = urn_of(upload(src, key, progress))
    translate(urn)
    m = wait(urn, progress)
    guids = svf_guids(m)
    if not guids:
        raise RuntimeError("Autodesk made no 3-D view of this file (2-D sheets only?)")
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp)
        progress("reading Autodesk geometry and properties")
        meta = svf_to_gltf(urn, guids[0], out)
        props = json.loads((out / "props.json").read_text(encoding="utf-8")) if (out / "props.json").exists() else {}
        if meta.get("transformed"):  # svf-utils already wrote metres, Y up
            b.unit, b.up = "m", "y"
        else:
            b.unit = SVF_UNITS.get(str(meta.get("unit") or "").lower(),
                                   "ft" if src.suffix.lower() in (".rvt", ".rfa") else "m")
            up = meta.get("up") or [0, 0, 1]
            b.up = "z" if abs(up[2]) > abs(up[1]) else "y"
        loaded = trimesh.load(str(out / "model.gltf"), force="scene", process=False)
        keys: dict[str, str] = {}
        for node in loaded.graph.nodes_geometry:
            T, gname = loaded.graph[node]
            g = loaded.geometry[gname]
            dbid = str(node).split("_")[0]
            if dbid not in keys:
                p = props.get(dbid, {})
                keys[dbid] = b.element(p.get("name") or f"Object {dbid}", p.get("category", ""), dbid=int(dbid) if dbid.isdigit() else dbid,
                                       level=p.get("level"), type=p.get("type"), props=p.get("props", {}))
            if isinstance(g, trimesh.Trimesh) and len(g.faces):
                rgba = None
                mat = getattr(g.visual, "material", None)
                c = getattr(mat, "baseColorFactor", None)
                if c is not None:
                    c = np.asarray(c, np.float64)
                    rgba = tuple(c / 255 if c.max() > 1 else c)
                b.mesh(keys[dbid], trimesh.transform_points(g.vertices, T), g.faces, rgba)
            elif isinstance(g, trimesh.path.Path3D):
                segs = []
                for ent in g.entities:
                    pts = trimesh.transform_points(g.vertices[ent.points], T)
                    segs.extend(zip(pts[:-1], pts[1:]))
                b.segments(keys[dbid], segs)
        # glTF from svf-utils keeps the SVF frame; app.models rotates Z-up to Y-up and scales to metres
        b.fmt = f"{b.fmt} via Autodesk"

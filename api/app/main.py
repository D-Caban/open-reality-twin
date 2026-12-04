"""FastAPI backend: upload PLY → seg3d selectables → VoxelMind scene graph → ask questions.

Jobs run in a background thread; clients poll GET /jobs/{id}. Configuration (env):
  ORT_DATA_DIR          where jobs are stored (default api/data)
  ORT_ALLOWED_ORIGINS   comma-separated CORS origins (default: local Vite dev server)
  ORT_MAX_UPLOAD_MB     upload size cap (default 2048)
  ORT_JOB_TTL_HOURS     delete jobs older than this (default 72; 0 keeps forever)
  ORT_MAX_RUNNING       concurrent segmentation jobs (default 1)
  ANTHROPIC_API_KEY     optional: Claude answers questions (otherwise offline rules)
  VOXELMIND_MODEL       optional: Claude model id
"""

from __future__ import annotations

import json
import os
import shutil
import threading
import time
import traceback
import uuid
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

DATA_ROOT = Path(os.environ.get("ORT_DATA_DIR", Path(__file__).resolve().parents[1] / "data"))
DATA_ROOT.mkdir(parents=True, exist_ok=True)
MAX_UPLOAD = int(float(os.environ.get("ORT_MAX_UPLOAD_MB", "2048")) * 1024 * 1024)
JOB_TTL_H = float(os.environ.get("ORT_JOB_TTL_HOURS", "72"))
ORIGINS = [o.strip() for o in os.environ.get(
    "ORT_ALLOWED_ORIGINS", "http://localhost:5173,http://127.0.0.1:5173").split(",") if o.strip()]
_RUN_SLOTS = threading.BoundedSemaphore(int(os.environ.get("ORT_MAX_RUNNING", "1")))
_LOCK = threading.Lock()

app = FastAPI(
    title="Open Reality Twin API",
    description="Upload point clouds / Gaussian PLYs, segment selectable objects, and ask questions (VoxelMind).",
    version="0.2.0",
)
app.add_middleware(
    CORSMiddleware,
    allow_origins=ORIGINS,
    allow_credentials=False,
    allow_methods=["GET", "POST"],
    allow_headers=["*"],
)


class SegmentRequest(BaseModel):
    job_id: str | None = None
    max_planes: int = Field(6, ge=0, le=32)
    max_points: int = Field(3_000_000, ge=10_000, le=20_000_000)  # thinning cap for converted formats
    plane_dist: float = Field(0.03, gt=0)
    min_object_points: int = Field(80, ge=10)
    max_objects: int = Field(40, ge=1, le=200)
    method: str = Field("graph", pattern="^(graph|dbscan)$")
    skip_downsample: bool = True
    voxel: float = 0.0
    up_axis: str = Field("auto", pattern="^(auto|-?[xyz])$")


class AskRequest(BaseModel):
    question: str = Field(..., min_length=1, max_length=2000)
    history: list[dict[str, Any]] = Field(default_factory=list, max_length=12)
    mode: str = Field("auto", pattern="^(auto|claude|rules)$")


# ------------------------------------------------------------------ job store
def _job_dir(job_id: str) -> Path:
    if not job_id.isalnum():
        raise HTTPException(400, "Invalid job id")
    path = DATA_ROOT / job_id
    if not path.exists():
        raise HTTPException(404, f"Unknown job_id: {job_id}")
    return path


def _read_meta(job: Path) -> dict[str, Any]:
    return json.loads((job / "meta.json").read_text(encoding="utf-8"))


def _write_meta(job: Path, **updates: Any) -> dict[str, Any]:
    with _LOCK:
        meta = _read_meta(job) if (job / "meta.json").exists() else {}
        meta.update(updates)
        tmp = job / "meta.json.tmp"
        tmp.write_text(json.dumps(meta, indent=2), encoding="utf-8")
        tmp.replace(job / "meta.json")
    return meta


def _cleanup_old_jobs() -> None:
    if JOB_TTL_H <= 0:
        return
    cutoff = time.time() - JOB_TTL_H * 3600
    for job in DATA_ROOT.iterdir():
        try:
            if job.is_dir() and job.stat().st_mtime < cutoff and _read_meta(job).get("status") != "running":
                shutil.rmtree(job, ignore_errors=True)
        except Exception:  # noqa: BLE001 — cleanup is best effort
            continue


# ------------------------------------------------------------------ pipeline
def _run_selectables(input_ply: Path, out_dir: Path, req: SegmentRequest) -> dict[str, Any]:
    from seg3d.graph import GraphConfig
    from seg3d.objects import ObjectConfig
    from seg3d.preprocess import PreprocessConfig
    from seg3d.segment import SegmentConfig
    from seg3d.selectables import SelectablesConfig, run_selectables

    out_dir.mkdir(parents=True, exist_ok=True)
    pre = PreprocessConfig(
        skip_downsample=req.skip_downsample or req.voxel <= 0,
        voxel_size=0.0 if req.skip_downsample else req.voxel,
        skip_outlier=False,
    )
    objects = ObjectConfig(
        segment=SegmentConfig(
            max_planes=req.max_planes,
            distance_threshold=req.plane_dist,
            min_plane_inliers=50,
            dbscan_eps=0.15,
            dbscan_min_points=20,
        ),
        graph=GraphConfig(),
        method=req.method,
        min_object_points=req.min_object_points,
        max_objects=req.max_objects,
    )
    cfg = SelectablesConfig(
        input_path=input_ply,
        output_dir=out_dir,
        preprocess=pre,
        objects=objects,
        include_noise=False,
        write_labels_npy=True,  # VoxelMind links points to objects through labels.npy
        up_axis=req.up_axis,
    )
    return run_selectables(cfg)


def _public_result(job_id: str, manifest: dict[str, Any], out_dir: Path, scene: dict | None,
                   scene_error: str | None) -> dict[str, Any]:
    keys = ("id", "kind", "label", "shape", "aabb", "centroid", "point_count", "path")
    result: dict[str, Any] = {
        "job_id": job_id,
        "status": "segmented",
        "is_gaussian": manifest.get("is_gaussian"),
        "working_points": manifest.get("working_points"),
        "object_count": manifest.get("object_count"),
        "structure_count": manifest.get("structure_count"),
        "selectable_count": manifest.get("selectable_count"),
        "up_axis": manifest.get("up_axis"),
        "objects": [{k: o.get(k) for k in keys} for o in manifest.get("objects", [])],
        "overview": "selectables/overview.ply" if (out_dir / "overview.ply").exists() else None,
        "scene": None,
        "scene_error": scene_error,
    }
    if scene:
        result["scene"] = {"counts": scene["counts"], "doors": len(scene["doors"]),
                           "aisles": len(scene["aisles"]), "envelope": scene["envelope"],
                           "pipeline": scene["meta"].get("pipeline")}
    return result


def _needs_conversion(ply: Path) -> bool:
    """Mesh PLYs (with faces) are sampled to points first; point / splat PLYs go straight to seg3d."""
    with ply.open("rb") as fh:
        head = fh.read(4096).split(b"end_header", 1)[0]
    return b"element face" in head and b"element face 0" not in head


_CONVERT_LOCK = threading.Lock()


def _ensure_ply(job: Path, source: Path, max_points: int = 3_000_000) -> Path:
    """E57, LAS/LAZ, meshes, .splat/.spz, text clouds -> converted.ply (cached) that seg3d and the viewer read."""
    if source.suffix.lower() == ".ply" and not _needs_conversion(source):
        return source
    converted = job / "converted.ply"
    with _CONVERT_LOCK:
        if not converted.exists():
            from seg3d.formats import load_any, write_ply

            _write_meta(job, stage=f"converting {source.suffix[1:].upper()} to PLY")
            cloud = load_any(source, max_points=max_points)
            tmp = job / "converted.tmp"
            write_ply(tmp, cloud)
            tmp.replace(converted)
            _write_meta(job, stage=None, source_info={k: v for k, v in cloud.info.items() if isinstance(v, (int, float, str))})
    return converted


def _segment_worker(job: Path, req: SegmentRequest) -> None:
    job_id = job.name
    with _RUN_SLOTS:
        _write_meta(job, status="running", stage="segmenting", started_at=time.time(), error=None)
        try:
            source = next(job.glob("source.*"))
            source = _ensure_ply(job, source, req.max_points)
            out_dir = job / "selectables"
            if out_dir.exists():
                shutil.rmtree(out_dir)
            manifest = _run_selectables(source, out_dir, req)

            _write_meta(job, stage="building scene graph")
            scene, scene_error = None, None
            try:
                from seg3d.scene import build_scene_from_selectables

                # labels transferred to the full-resolution cloud: the export is downsampled and
                # outlier-filtered, which strips thin MEP (hanger rods, sprinkler heads, conduit)
                scene, _ = build_scene_from_selectables(out_dir, points=source, include_voxels=False)
                (job / "scene.json").write_text(json.dumps(scene, separators=(",", ":")), encoding="utf-8")
            except Exception as exc:  # noqa: BLE001 — segmentation is still useful without Q&A
                scene_error = f"Scene graph failed: {exc}"

            result = _public_result(job_id, manifest, out_dir, scene, scene_error)
            (job / "result.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
            _write_meta(job, status="segmented", stage=None, finished_at=time.time())
        except Exception as exc:  # noqa: BLE001 — surface pipeline errors to the client
            (job / "error.log").write_text(traceback.format_exc(), encoding="utf-8")
            _write_meta(job, status="failed", stage=None, error=f"Segmentation failed: {exc}")


# ------------------------------------------------------------------ routes
@app.get("/health")
def health() -> dict[str, Any]:
    seg3d_ok, scene_ok = False, False
    try:
        import seg3d.selectables  # noqa: F401

        seg3d_ok = True
    except ImportError:
        pass
    try:
        import seg3d.scene  # noqa: F401

        scene_ok = True
    except ImportError:
        pass
    return {"ok": True, "seg3d": seg3d_ok, "voxelmind": scene_ok,
            "claude": bool(os.environ.get("ANTHROPIC_API_KEY"))}


@app.post("/jobs")
async def create_job(file: UploadFile = File(...)) -> dict[str, Any]:
    _cleanup_old_jobs()
    name = file.filename or "upload.ply"
    ext = Path(name).suffix.lower()
    try:
        from seg3d.formats import SUPPORTED, UNSUPPORTED
    except ImportError:
        SUPPORTED, UNSUPPORTED = [".ply", ".pcd"], {}
    if ext in UNSUPPORTED:
        raise HTTPException(400, f"{ext} is not supported. {UNSUPPORTED[ext]}")
    if ext not in SUPPORTED:
        raise HTTPException(400, f"Upload one of: {' '.join(SUPPORTED)}")

    job_id = uuid.uuid4().hex[:12]
    job = DATA_ROOT / job_id
    job.mkdir(parents=True, exist_ok=True)
    dest = job / f"source{Path(name).suffix.lower()}"
    size = 0
    with dest.open("wb") as out:
        while chunk := await file.read(8 * 1024 * 1024):
            size += len(chunk)
            if size > MAX_UPLOAD:
                out.close()
                shutil.rmtree(job, ignore_errors=True)
                raise HTTPException(413, f"File is larger than {MAX_UPLOAD // (1024 * 1024)} MB")
            out.write(chunk)
    return _write_meta(job, job_id=job_id, filename=Path(name).name, bytes=size, source=dest.name,
                       status="uploaded", created_at=time.time())


@app.post("/jobs/{job_id}/segment")
def segment_job(job_id: str, req: SegmentRequest | None = None, wait: bool = False) -> dict[str, Any]:
    """Start segmentation in the background; poll GET /jobs/{id}. `?wait=true` blocks (scripts)."""
    job = _job_dir(job_id)
    body = req or SegmentRequest()
    if not list(job.glob("source.*")):
        raise HTTPException(400, "No uploaded source file on this job")
    try:
        import seg3d.selectables  # noqa: F401
    except ImportError as exc:
        raise HTTPException(503, "seg3d is not installed. See api/requirements.txt.") from exc
    meta = _read_meta(job)
    if meta.get("status") == "running":
        return meta
    for stale in ("result.json", "scene.json", "error.log"):
        (job / stale).unlink(missing_ok=True)
    shutil.rmtree(job / "deliverables", ignore_errors=True)
    _write_meta(job, status="queued", stage="waiting for a free worker", error=None)
    thread = threading.Thread(target=_segment_worker, args=(job, body), daemon=True)
    thread.start()
    if wait:
        thread.join()
        return get_job(job_id)
    return _read_meta(job)


@app.get("/jobs/{job_id}")
def get_job(job_id: str) -> dict[str, Any]:
    job = _job_dir(job_id)
    meta = _read_meta(job)
    result_path = job / "result.json"
    if result_path.exists():
        meta["result"] = json.loads(result_path.read_text(encoding="utf-8"))
    return meta


@app.get("/jobs/{job_id}/preview.ply")
def preview_ply(job_id: str) -> FileResponse:
    """The upload as a point PLY (converted from E57 / LAS / mesh / splat when needed) for the browser viewer."""
    job = _job_dir(job_id)
    sources = list(job.glob("source.*"))
    if not sources:
        raise HTTPException(404, "No uploaded source file on this job")
    try:
        path = _ensure_ply(job, sources[0])
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(422, f"Could not read {sources[0].suffix} file: {exc}") from exc
    return FileResponse(path, media_type="application/octet-stream", filename="preview.ply")


@app.get("/jobs/{job_id}/scene")
def get_scene(job_id: str) -> dict[str, Any]:
    job = _job_dir(job_id)
    path = job / "scene.json"
    if not path.exists():
        raise HTTPException(409, "No scene graph yet: run segmentation first")
    return json.loads(path.read_text(encoding="utf-8"))


@app.post("/jobs/{job_id}/ask")
def ask_job(job_id: str, req: AskRequest) -> dict[str, Any]:
    from seg3d.scene import ask

    scene = get_scene(job_id)
    history = [{"role": h.get("role"), "content": str(h.get("content", ""))[:4000]}
               for h in req.history if h.get("role") in ("user", "assistant")]
    try:
        return ask(req.question, scene, history=history, mode=req.mode)
    except RuntimeError as exc:
        raise HTTPException(503, str(exc)) from exc


DELIVERABLES = {"floorplan.svg": "image/svg+xml", "floorplan.dxf": "application/dxf", "report.html": "text/html"}


@app.get("/jobs/{job_id}/deliverables/{name}")
def get_deliverable(job_id: str, name: str) -> FileResponse:
    """Floor plan (SVG / DXF) or audit report (HTML), generated from the scene graph on first request."""
    if name not in DELIVERABLES:
        raise HTTPException(404, f"Unknown deliverable. Available: {', '.join(DELIVERABLES)}")
    job = _job_dir(job_id)
    out = job / "deliverables"
    if not (out / name).exists():
        from seg3d.scene.deliver import write_deliverables

        write_deliverables(get_scene(job_id), out)
    return FileResponse(out / name, media_type=DELIVERABLES[name], filename=f"{job_id}-{name}")


@app.get("/jobs/{job_id}/files/{file_path:path}")
def get_file(job_id: str, file_path: str) -> FileResponse:
    job = _job_dir(job_id)
    target = (job / file_path).resolve()
    if not target.is_relative_to(job.resolve()):
        raise HTTPException(400, "Invalid path")
    if not target.is_file():
        raise HTTPException(404, "File not found")
    media = "application/octet-stream"
    if target.suffix.lower() == ".ply":
        media = "application/x-ply"
    elif target.suffix.lower() == ".json":
        media = "application/json"
    return FileResponse(target, media_type=media, filename=target.name)

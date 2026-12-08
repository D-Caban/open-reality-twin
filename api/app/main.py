"""FastAPI backend: upload PLY → seg3d selectables → VoxelMind scene graph → ask questions.

Jobs run in a background thread; clients poll GET /jobs/{id}. Configuration (env):
  ORT_DATA_DIR          where jobs are stored (default api/data)
  ORT_ALLOWED_ORIGINS   comma-separated CORS origins (default: local Vite dev server)
  ORT_ALLOWED_ORIGIN_REGEX  optional regex for more origins (e.g. every Vercel preview of the web app)
  ORT_MAX_UPLOAD_MB     upload size cap (default 2048)
  ORT_MIN_FREE_MB       refuse uploads that would leave less disk free than this (default 200)
  ORT_JOB_TTL_HOURS     delete jobs older than this (default 72; 0 keeps forever)
  ORT_MAX_RUNNING       concurrent segmentation jobs (default 1)
  ANTHROPIC_API_KEY     optional: Claude answers questions (otherwise offline rules)
  VOXELMIND_MODEL       optional: Claude model id
"""

from __future__ import annotations

import functools
import json
import os
import shutil
import threading
import time
import traceback
import uuid
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import store

DATA_ROOT = Path(os.environ.get("ORT_DATA_DIR", Path(__file__).resolve().parents[1] / "data"))
DATA_ROOT.mkdir(parents=True, exist_ok=True)
MAX_UPLOAD = int(float(os.environ.get("ORT_MAX_UPLOAD_MB", "2048")) * 1024 * 1024)
JOB_TTL_H = float(os.environ.get("ORT_JOB_TTL_HOURS", "72"))
ORIGINS = [o.strip() for o in os.environ.get(
    "ORT_ALLOWED_ORIGINS", "http://localhost:5173,http://127.0.0.1:5173,http://localhost:4173,http://127.0.0.1:4173").split(",") if o.strip()]
# e.g. ^https://open-reality-twin(-[a-z0-9]+)*-d-cabans-projects\.vercel\.app$ for every Vercel preview
ORIGIN_REGEX = os.environ.get("ORT_ALLOWED_ORIGIN_REGEX") or None
MIN_FREE = int(float(os.environ.get("ORT_MIN_FREE_MB", "200")) * 1024 * 1024)  # keep this much disk free
STALE_S = float(os.environ.get("ORT_STALE_MINUTES", "15")) * 60  # no progress for this long: report it as stopped
_RUN_SLOTS = threading.BoundedSemaphore(int(os.environ.get("ORT_MAX_RUNNING", "1")))
_LOCK = threading.Lock()

app = FastAPI(
    title="VoxelMind API",
    description="Upload point clouds / Gaussian PLYs, segment selectable objects, and ask questions (VoxelMind).",
    version="0.2.0",
)
app.add_middleware(
    CORSMiddleware,
    allow_origins=ORIGINS,
    allow_origin_regex=ORIGIN_REGEX,
    allow_credentials=False,
    allow_methods=["GET", "POST", "PUT"],
    allow_headers=["*"],
)


class SegmentRequest(BaseModel):
    job_id: str | None = None
    max_planes: int = Field(6, ge=0, le=32)
    max_points: int = Field(3_000_000, ge=10_000, le=20_000_000)  # thinning cap for converted formats
    plane_dist: float = Field(0.03, gt=0)
    min_object_points: int = Field(80, ge=10)
    max_objects: int = Field(40, ge=1, le=200)
    # graph / dbscan: a scan, clustered and classified from its geometry; bim: a design model (IFC, Revit,
    # DXF, glTF ...) converted on this job, segmented by its own elements and classes (seg3d.bim)
    method: str = Field("graph", pattern="^(graph|dbscan|bim)$")
    skip_downsample: bool = True
    voxel: float = 0.0
    up_axis: str = Field("auto", pattern="^(auto|-?[xyz])$")


class AskRequest(BaseModel):
    question: str = Field(..., min_length=1, max_length=2000)
    history: list[dict[str, Any]] = Field(default_factory=list, max_length=12)
    mode: str = Field("auto", pattern="^(auto|claude|rules)$")
    # the scene graph is metric; imperial converts feet / inches in the question to metres and the
    # answer's metres to feet and inches
    units: str = Field("imperial", pattern="^(imperial|metric)$")


_NUM = r"(\d+(?:\.\d+)?)"


def _ft_in(m: float) -> str:
    inches = round(m / 0.0254)
    ft, inch = divmod(inches, 12)
    return f"{ft}′ {inch}″" if ft else f"{inch}″"


def _len_ft(m: float) -> str:
    """A length: feet and inches, or decimal feet over 30 m."""
    return f"{m / 0.3048:,.1f} ft" if m >= 30 else _ft_in(m)


def answer_to_imperial(text: str) -> str:
    """Metres in an answer -> feet and inches (lengths over 30 m in feet), m² -> sq ft, cm / mm -> inches."""
    import re

    def sq(mt):
        return f"{round(float(mt.group(1)) * 10.7639):,} sq ft"

    def lin(mt):
        return _len_ft(float(mt.group(1)))

    text = re.sub(_NUM + r"\s?(?:m²|m2|sq\.? ?m)\b", sq, text)
    # "16.73×1.07×9.66 m": three sides, all metres (before the two-sided rule takes the last two)
    text = re.sub(_NUM + r"\s?([×x])\s?" + _NUM + r"\s?[×x]\s?" + _NUM + r"\s?m\b(?![/²])",
                  lambda mt: " ".join([_len_ft(float(mt.group(1))), mt.group(2), _ft_in(float(mt.group(3))), mt.group(2),
                                       _ft_in(float(mt.group(4)))]), text)
    # plan positions "at (22.53, 44.66)" (metres, no unit) -> feet
    text = re.sub(r"\bat \(" + _NUM + r", " + _NUM + r"\)",
                  lambda mt: f"at ({float(mt.group(1)) / 0.3048:.1f} ft, {float(mt.group(2)) / 0.3048:.1f} ft)", text)
    # "3.96 × 3.05 m": both sides are metres
    text = re.sub(_NUM + r"\s?([×x])\s?" + _NUM + r"\s?m\b(?![/²])",
                  lambda mt: f"{_ft_in(float(mt.group(1)))} {mt.group(2)} {_ft_in(float(mt.group(3)))}", text)
    # plan coordinates "x 0.27–4.23" (metres, no unit) -> feet
    text = re.sub(r"\b([xyz]) " + _NUM + r"[–-]" + _NUM + r"\b(?!\s?(?:m|ft|in)\b)",
                  lambda mt: f"{mt.group(1)} {float(mt.group(2)) / 0.3048:.1f}–{float(mt.group(3)) / 0.3048:.1f} ft", text)
    text = re.sub(_NUM + r"\s?cm\b", lambda mt: f"{float(mt.group(1)) / 2.54:.1f} in", text)
    text = re.sub(_NUM + r"\s?mm\b", lambda mt: f"{float(mt.group(1)) / 25.4:.2f} in", text)
    return re.sub(_NUM + r"\s?m\b(?![/²])", lin, text)


def question_to_metric(text: str) -> str:
    """Feet / inches in a question -> metres, so the metric scene graph tools read it."""
    import re

    text = re.sub(_NUM + r"\s?(?:ft|feet|foot|')\s?" + _NUM + r"\s?(?:in|inch|inches|\")",
                  lambda mt: f"{float(mt.group(1)) * 0.3048 + float(mt.group(2)) * 0.0254:.2f} m", text)
    text = re.sub(_NUM + r"\s?x\s?" + _NUM + r"\s?(?:ft|feet|foot)\b",
                  lambda mt: f"{float(mt.group(1)) * 0.3048:.2f} x {float(mt.group(2)) * 0.3048:.2f} m", text)
    text = re.sub(_NUM + r"\s?(?:sq\.? ?ft|ft²|square feet)", lambda mt: f"{float(mt.group(1)) * 0.092903:.1f} m²", text)
    text = re.sub(_NUM + r"\s?(?:ft|feet|foot)\b|" + _NUM + r"'", lambda mt: f"{float(mt.group(1) or mt.group(2)) * 0.3048:.2f} m", text)
    return re.sub(_NUM + r"\s?(?:in|inch|inches)\b|" + _NUM + r'"(?! )', lambda mt: f"{float(mt.group(1) or mt.group(2)) * 0.0254:.3f} m", text)


# ------------------------------------------------------------------ job store
# Local disk is the working copy; app.store mirrors it to Vercel Blob when BLOB_READ_WRITE_TOKEN is set, so a
# job started on one instance can be polled, segmented and downloaded on any other.
def _job_dir(job_id: str) -> Path:
    if not job_id.isalnum():
        raise HTTPException(400, "Invalid job id")
    path = DATA_ROOT / job_id
    if not path.exists() or not (path / "meta.json").exists():
        try:
            found = store.pull_job(path)
        except Exception:  # noqa: BLE001 — storage hiccup: treat as unknown
            found = False
        if not found:
            if store.status().startswith("off"):
                raise HTTPException(404, f"Unknown job_id: {job_id}. Shared job storage is off ({store.status()[5:]}), "
                                         "so this server instance cannot see a job another instance received. "
                                         "Try again in a moment, or open the file again.")
            raise HTTPException(404, f"Unknown job_id: {job_id}")
    return path


def _local(job: Path, rel: str) -> Path | None:
    """job/rel on this instance, fetched from shared storage when another instance made it."""
    path = job / rel
    if not path.is_file():
        try:
            store.get_file(job, rel)
        except Exception:  # noqa: BLE001
            pass
    return path if path.is_file() else None


def _read_meta(job: Path) -> dict[str, Any]:
    path = job / "meta.json"
    local = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    if store.enabled():  # the newest status may have been written by the instance running the job
        try:
            raw = store.get_bytes(job.name, "meta.json")
            shared = json.loads(raw) if raw else {}
            # storage reads can be a few seconds stale: never let an older copy replace a newer one
            if shared and shared.get("updated_at", 0) > local.get("updated_at", 0):
                with _LOCK:
                    path.write_text(json.dumps(shared, indent=2), encoding="utf-8")
                return shared
        except Exception:  # noqa: BLE001
            pass
    return local


def _write_meta(job: Path, **updates: Any) -> dict[str, Any]:
    with _LOCK:
        meta = json.loads((job / "meta.json").read_text(encoding="utf-8")) if (job / "meta.json").exists() else {}
        meta.update(updates)
        meta["updated_at"] = time.time()
        tmp = job / "meta.json.tmp"
        tmp.write_text(json.dumps(meta, indent=2), encoding="utf-8")
        tmp.replace(job / "meta.json")
        try:
            store.put_file(job, "meta.json")
        except Exception:  # noqa: BLE001 — local copy still serves this instance
            pass
    return meta


def _share(job: Path, *rels: str) -> None:
    for rel in rels:
        try:
            store.put_file(job, rel)
        except Exception:  # noqa: BLE001
            pass


def _cleanup_old_jobs() -> None:
    if JOB_TTL_H <= 0:
        return
    cutoff = time.time() - JOB_TTL_H * 3600
    running = set()
    for job in DATA_ROOT.iterdir():
        try:
            if json.loads((job / "meta.json").read_text(encoding="utf-8")).get("status") in ("running", "queued",
                                                                                              "uploading"):
                running.add(job.name)
        except Exception:  # noqa: BLE001
            continue
    # the shared copies too (at most hourly, in the background so the request is not held up)
    threading.Thread(target=store.prune, args=(JOB_TTL_H * 3600, running), daemon=True).start()
    for job in DATA_ROOT.iterdir():
        try:
            meta = json.loads((job / "meta.json").read_text(encoding="utf-8"))
            if job.is_dir() and job.stat().st_mtime < cutoff and meta.get("status") != "running":
                shutil.rmtree(job, ignore_errors=True)
        except Exception:  # noqa: BLE001 — cleanup is best effort
            continue


def _check_disk(incoming: int) -> None:
    """Refuse an upload the disk cannot hold, before any of it arrives (a single server with a small volume).
    A job needs about three times its source: the file, its conversion and the voxel / scene outputs."""
    need = 3 * incoming + MIN_FREE
    if shutil.disk_usage(DATA_ROOT).free >= need:
        return
    raise HTTPException(507, f"The server's disk is too full for this {incoming / 1048576:.0f} MB file "
                             f"({shutil.disk_usage(DATA_ROOT).free / 1048576:.0f} MB free). Jobs are deleted after "
                             f"{JOB_TTL_H:g} h; try again later or with a smaller file.")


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
        if not converted.exists() and not _local(job, converted.name):
            from seg3d.formats import load_any, write_ply

            _write_meta(job, stage=f"converting {source.suffix[1:].upper()} to PLY")
            cloud = load_any(source, max_points=max_points)
            tmp = job / "converted.tmp"
            write_ply(tmp, cloud)
            tmp.replace(converted)
            _share(job, converted.name)
            _write_meta(job, stage=None, source_info={k: v for k, v in cloud.info.items() if isinstance(v, (int, float, str))})
    return converted


def _in_process(target: Any, job: Path, arg: Any, what: str = "Segmentation") -> None:
    """Run a job step in its own process so the API keeps answering (status polls, downloads) while
    Open3D / NumPy / the model readers keep the CPU busy; one slot per ORT_MAX_RUNNING."""
    import multiprocessing as mp

    with _RUN_SLOTS:
        proc = mp.get_context("spawn").Process(target=target, args=(str(job), arg), daemon=True)
        proc.start()
        proc.join()
        if proc.exitcode != 0:
            meta = json.loads((job / "meta.json").read_text(encoding="utf-8"))
            if meta.get("status") in ("queued", "running"):
                _write_meta(job, status="failed", stage=None,
                            error=f"{what} stopped unexpectedly (exit code {proc.exitcode}; out of memory?)")


def _segment_in_process(job: Path, req: SegmentRequest) -> None:
    _in_process(_segment_worker, job, req.model_dump())


def _segment_worker(job: Path | str, req: SegmentRequest | dict) -> None:
    job = Path(job)
    req = req if isinstance(req, SegmentRequest) else SegmentRequest(**req)
    job_id = job.name
    if True:  # (indentation kept from the in-thread version)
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
                from seg3d.formats import load_any
                from seg3d.scene import build_scene_from_selectables

                # labels transferred to the full-resolution cloud: the export is downsampled and
                # outlier-filtered, which strips thin MEP (hanger rods, sprinkler heads, conduit)
                full = load_any(source, max_points=None)
                scene, lab = build_scene_from_selectables(out_dir, points=full.points, include_voxels=False)
                (job / "scene.json").write_text(json.dumps(scene, separators=(",", ":")), encoding="utf-8")
                _write_meta(job, stage="building voxel model")
                try:
                    _write_voxels(job, full.points, full.colors, lab, scene)
                except Exception as exc:  # noqa: BLE001 — the point cloud still shows without it
                    (job / "voxels.error.log").write_text(f"{exc}\n{traceback.format_exc()}", encoding="utf-8")
                _write_meta(job, stage="building knowledge graph")
                try:
                    _write_knowledge(job)
                except Exception as exc:  # noqa: BLE001 — Q&A still works on the scene graph without it
                    (job / "knowledge.error.log").write_text(f"{exc}\n{traceback.format_exc()}", encoding="utf-8")
                _write_meta(job, stage="exporting objects")
                try:  # every scene-graph object as its own PLY (after the knowledge step, which adds loads)
                    from seg3d.scene.extras import write_object_plys

                    final = json.loads((job / "scene.json").read_text(encoding="utf-8"))
                    write_object_plys(full.points, full.colors, lab, final, job)
                except Exception as exc:  # noqa: BLE001 — the rest of the job is still useful
                    (job / "objects.error.log").write_text(f"{exc}\n{traceback.format_exc()}", encoding="utf-8")
            except Exception as exc:  # noqa: BLE001 — segmentation is still useful without Q&A
                scene_error = f"Scene graph failed: {exc}"

            result = _public_result(job_id, manifest, out_dir, scene, scene_error)
            (job / "result.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
            if store.enabled():
                _write_meta(job, stage="saving results")
                store.put_tree(job, skip=tuple(p.name for p in job.glob("source.*")) + ("meta.json",))
            _write_meta(job, status="segmented", stage=None, finished_at=time.time())
        except Exception as exc:  # noqa: BLE001 — surface pipeline errors to the client
            (job / "error.log").write_text(traceback.format_exc(), encoding="utf-8")
            _share(job, "error.log")
            _write_meta(job, status="failed", stage=None, error=f"Segmentation failed: {exc}")


def _bim_in_process(job: Path, req: SegmentRequest) -> None:
    _in_process(_bim_worker, job, req.model_dump())


def _bim_voxel_size(shown: list, span: float, origin: Any, voxel_points: Any, target: float = 1.7e6) -> float:
    """The voxel size that gives about `target` voxels (what a browser draws smoothly, phones included).

    Two cheap coarse passes measure how the count grows as the voxels shrink (n ~ vs^-a: a is near 2 for
    walls and slabs, less while racks and pipes are still thinner than a voxel), and the size is read off
    that curve, so the full pass usually runs once."""
    import numpy as np

    vs0 = max(span / 150.0, 0.3)
    n0 = len(voxel_points(shown, vs0, origin)[0])
    n1 = len(voxel_points(shown, vs0 / 2, origin)[0])
    a = float(np.clip(np.log(max(n1, 1) / max(n0, 1)) / np.log(2.0), 1.2, 2.4))
    vs = (vs0 / 2) * (max(n1, 1) / target) ** (1.0 / a)
    vs = float(np.clip(vs, 0.0254, 0.5))
    return max(vs, min(span / 1500.0, 0.0254 * 6))  # no finer than the model needs


def _bim_worker(job: Path | str, req: SegmentRequest | dict) -> None:
    """A converted design model -> scene graph from its own elements (no clustering, classes kept), then the
    same voxel model, knowledge graph and object exports as a scan."""
    import numpy as np

    job = Path(job)
    req = req if isinstance(req, SegmentRequest) else SegmentRequest(**req)
    job_id = job.name
    _write_meta(job, status="running", stage="sampling the model's elements", started_at=time.time(), error=None)
    try:
        for rel in ("model.glb", "model.json"):
            if not (job / rel).exists():
                _local(job, rel)
        from seg3d.bim import sample_model, voxel_points
        from seg3d.formats import Cloud, write_ply
        from seg3d.orient import UpAxis
        from seg3d.scene import build_scene

        info = json.loads((job / "model.json").read_text(encoding="utf-8"))
        s = sample_model(job / "model.glb", info, max_points=min(req.max_points, 900_000))
        # triangles to voxels, element by element: the voxel model, and dense rack geometry for levels and slots
        _write_meta(job, stage="voxelizing the model's triangles")
        span = float(np.ptp(s.points, axis=0).max())
        shown = [(k, t) for k, t in s.tris if s.parts[k]["label"] != "ceiling"]
        # the voxel size for about 1.7 M voxels (what a browser draws smoothly, phones included): count the
        # voxels of a quick coarse pass, then scale (surface voxels grow with 1 / vs²)
        origin = s.points.min(0) - 0.6
        vs = _bim_voxel_size(shown, span, origin, voxel_points)
        for _ in range(3):
            centres, owner = voxel_points(shown, vs, origin)
            if len(centres) <= 2_000_000:
                break
            vs *= float(np.sqrt(len(centres) / 1.7e6)) * 1.04
        # racks at 4 in, on their own: beam levels and pallet positions need the finer grid
        racks = [(k, t) for k, t in s.tris if s.parts[k]["label"] == "rack"]
        if racks:
            rc, ro = voxel_points(racks, 0.1016, origin)
            for k, _ in racks:
                s.parts[k]["dense"] = rc[ro == k]
        # the sampled points are this job's point cloud (preview, per-object PLYs)
        write_ply(job / "converted.ply", Cloud(points=s.points, colors=s.colors.astype(np.float32)))
        _share(job, "converted.ply")
        _write_meta(job, stage="building scene graph")
        up = UpAxis(np.array([0.0, 0.0, 1.0]), np.eye(3), "model")
        scene, lab = build_scene(s.points, up=up, structure=s.structure, parts=(s.part_idx, s.parts), labelled=True,
                                 include_voxels=False, name=str(info.get("source") or job_id))
        scene["meta"]["pipeline"] = "BIM elements (seg3d.bim): one object per element, classes from the model"
        scene["meta"]["units"] = "m"
        scene["meta"]["bim"] = {**s.info, "format": info.get("format"), "left_out": s.skipped}
        (job / "scene.json").write_text(json.dumps(scene, separators=(",", ":"), default=str), encoding="utf-8")
        _write_meta(job, stage="building voxel model")
        try:
            # each voxel takes the class its element ended up with in the scene graph (exterior walls,
            # partitions, the floor, MEP...), and the element's colour
            n = len(s.parts)
            pair = s.part_idx.astype(np.int64) * 256 + lab.astype(np.int64)
            hist = np.bincount(pair, minlength=n * 256).reshape(n, 256)
            part_cls = hist.argmax(1).astype(np.uint8)
            part_col = np.zeros((n, 3))
            part_col[s.part_idx] = s.colors
            from seg3d.scene.render import voxel_payload

            # and the object it became (its scene graph index), so a click on a voxel selects the element
            part_obj = np.full(n, -1, np.int32)
            pid = {pm["id"]: k for k, pm in enumerate(s.parts)}
            for j, o in enumerate(scene["objects"]):
                for p_id in o.get("parts") or []:
                    k = pid.get(p_id)
                    if k is not None and part_obj[k] < 0:
                        part_obj[k] = j
            vox = voxel_payload(centres, part_cls[owner], scene, colors=part_col[owner], vs=vs, obj=part_obj[owner],
                                exact=True)
            vox["frame"] = {"rotation_to_zup": scene["frame"]["rotation_to_zup"], "floor_z_m": scene["envelope"]["floor_z"]}
            (job / "voxels.json").write_text(json.dumps(vox, separators=(",", ":")), encoding="utf-8")
        except Exception as exc:  # noqa: BLE001
            (job / "voxels.error.log").write_text(f"{exc}\n{traceback.format_exc()}", encoding="utf-8")
        _write_meta(job, stage="building knowledge graph")
        try:
            _write_knowledge(job)
        except Exception as exc:  # noqa: BLE001
            (job / "knowledge.error.log").write_text(f"{exc}\n{traceback.format_exc()}", encoding="utf-8")
        _write_meta(job, stage="exporting objects")
        try:
            from seg3d.scene.extras import write_object_plys

            final = json.loads((job / "scene.json").read_text(encoding="utf-8"))
            write_object_plys(s.points, s.colors, lab, final, job)
        except Exception as exc:  # noqa: BLE001
            (job / "objects.error.log").write_text(f"{exc}\n{traceback.format_exc()}", encoding="utf-8")
        manifest = {"is_gaussian": False, "working_points": int(len(s.points)), "object_count": len(scene["objects"]),
                    "structure_count": len(s.structure), "selectable_count": len(scene["objects"]),
                    "up_axis": up.to_dict(), "objects": []}
        result = _public_result(job_id, manifest, job / "selectables", scene, None)
        (job / "result.json").write_text(json.dumps(result, indent=2, default=str), encoding="utf-8")
        if store.enabled():
            _write_meta(job, stage="saving results")
            store.put_tree(job, skip=tuple(p.name for p in job.glob("source.*")) + ("meta.json",))
        _write_meta(job, status="segmented", stage=None, finished_at=time.time())
    except Exception as exc:  # noqa: BLE001
        (job / "error.log").write_text(traceback.format_exc(), encoding="utf-8")
        _share(job, "error.log")
        _write_meta(job, status="failed", stage=None, error=f"Segmentation failed: {exc}")


def _write_voxels(job: Path, points: Any, colors: Any, lab: Any, scene: dict) -> None:
    """VoxelMind voxel model (feet, scene frame) plus the transform back to the scan's frame."""
    import numpy as np
    from seg3d.scene.render import voxel_payload

    R = np.array(scene["frame"]["rotation_to_zup"], dtype=np.float64)
    vox = voxel_payload(np.asarray(points, np.float64) @ R.T, lab, scene, colors=colors)
    vox["frame"] = {"rotation_to_zup": scene["frame"]["rotation_to_zup"], "floor_z_m": scene["envelope"]["floor_z"]}
    tmp = job / "voxels.tmp"
    tmp.write_text(json.dumps(vox, separators=(",", ":")), encoding="utf-8")
    tmp.replace(job / "voxels.json")


def _write_knowledge(job: Path) -> dict:
    """Loads (crates) segmented into objects, then the knowledge graph: knowledge.json for the page,
    knowledge.ttl for RDF tools. Rewrites scene.json and voxels.json with the new objects."""
    from seg3d.scene.render import to_imperial

    from .knowledge import build_knowledge, turtle, web_payload
    from .knowledge.instances import add_loads

    scene = json.loads((job / "scene.json").read_text(encoding="utf-8"))
    scene_ft = to_imperial(scene)
    vpath = job / "voxels.json"
    if vpath.exists():
        vox = json.loads(vpath.read_text(encoding="utf-8"))
        add_loads(scene, scene_ft, vox)
        (job / "scene.json").write_text(json.dumps(scene, separators=(",", ":")), encoding="utf-8")
        vpath.write_text(json.dumps(vox, separators=(",", ":")), encoding="utf-8")
        scene_ft = to_imperial(scene)
        try:  # the viewer's compact copy, made now so the first view does not wait for it
            _voxels_vxm(job)
        except Exception:  # noqa: BLE001 — made on request instead
            pass
    K = build_knowledge(scene_ft, use_owlrl=_use_owlrl())
    name = (scene.get("meta") or {}).get("name", job.name)
    web = web_payload(K, name)
    (job / "knowledge.json").write_text(json.dumps(web, separators=(",", ":")), encoding="utf-8")
    (job / "knowledge.ttl").write_text(turtle(K, name), encoding="utf-8")
    return web


def _fresh(out: Path, src: Path) -> bool:
    return out.is_file() and out.stat().st_mtime_ns >= src.stat().st_mtime_ns


def _write_atomic(out: Path, data: bytes) -> None:
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_name(f"{out.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    tmp.write_bytes(data)
    tmp.replace(out)


def _voxels_vxm(job: Path) -> Path:
    """voxels.vxm (seg3d.voxcore): the voxel model as a sparse octree plus deflated attributes, about a
    fifteenth of voxels.json. Remade whenever voxels.json is newer (the knowledge step rewrites it)."""
    src = _local(job, "voxels.json")
    if src is None:
        raise HTTPException(409, "No voxel model for this job: run segmentation first")
    out = job / "voxels.vxm"
    if not _fresh(out, src):
        from seg3d import voxcore

        _write_atomic(out, voxcore.encode(json.loads(src.read_text(encoding="utf-8"))))
    return out


# ------------------------------------------------------------------ routes
def _gpu_probe() -> None:
    try:
        from seg3d import accel

        accel.info()  # imports CuPy and asks the driver once; can take seconds on the first call
    except Exception:  # noqa: BLE001 - the CPU path never depends on this
        pass


_GPU_PROBE = threading.Thread(target=_gpu_probe, name="gpu-probe", daemon=True)
_GPU_PROBE.start()


def _gpu_info() -> dict[str, Any]:
    """What the engine computes on (seg3d.accel): an NVIDIA GPU through CuPy, or the CPU, and why."""
    if _GPU_PROBE.is_alive():
        return {"backend": "checking"}
    try:
        from seg3d import accel

        return accel.info()
    except Exception as exc:  # noqa: BLE001
        return {"backend": "cpu", "reason": str(exc)[:200]}


@app.get("/health")
def health() -> dict[str, Any]:
    seg3d_ok, scene_ok, problems = False, False, {}
    try:
        import seg3d.selectables  # noqa: F401

        seg3d_ok = True
    except (ImportError, OSError) as exc:  # OSError: a missing system library under Open3D
        problems["seg3d"] = str(exc)[:300]
    try:
        import seg3d.scene  # noqa: F401

        scene_ok = True
    except (ImportError, OSError) as exc:
        problems["voxelmind"] = str(exc)[:300]
    models: dict[str, Any] = {}
    for mod, label in (("ifcopenshell", "ifc"), ("ezdxf", "dxf"), ("gmsh", "step"), ("rhino3dm", "3dm"),
                       ("trimesh", "mesh")):
        try:
            __import__(mod)
            models[label] = True
        except (ImportError, OSError) as exc:
            models[label] = False
            problems[mod] = str(exc)[:300]
    models["assimp"] = bool(shutil.which("assimp"))
    try:
        from seg3d.formats import splat_transform_cmd

        out_splats = bool(splat_transform_cmd())
    except ImportError:
        out_splats = False
    from . import aps

    models["autodesk"] = aps.enabled()
    out = {"ok": True, "seg3d": seg3d_ok, "voxelmind": scene_ok,
           "claude": bool(os.environ.get("ANTHROPIC_API_KEY")), "models": models,
           "splat_transform": out_splats, "storage": store.status(), "gpu": _gpu_info()}
    if problems:
        out["problems"] = problems
    return out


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
    _check_disk(file.size or 0)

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
    _share(job, dest.name)
    return _write_meta(job, job_id=job_id, filename=Path(name).name, bytes=size, source=dest.name,
                       status="uploaded", created_at=time.time())


class UploadStart(BaseModel):
    filename: str = Field(..., min_length=1, max_length=255)
    bytes: int = Field(..., gt=0)
    kind: str = Field("scan", pattern="^(scan|model)$")  # model: a BIM / CAD / mesh file to append to a scan


def _check_ext(name: str, kind: str = "scan") -> str:
    ext = Path(name).suffix.lower()
    if kind == "model":
        from .models import reject_reason

        why = reject_reason(ext)
        if why:
            raise HTTPException(400, why)
        return ext
    try:
        from seg3d.formats import SUPPORTED, UNSUPPORTED
    except ImportError:
        SUPPORTED, UNSUPPORTED = [".ply", ".pcd"], {}
    if ext in UNSUPPORTED:
        raise HTTPException(400, f"{ext} is not supported. {UNSUPPORTED[ext]}")
    if ext not in SUPPORTED:
        raise HTTPException(400, f"Upload one of: {' '.join(SUPPORTED)}")
    return ext


@app.post("/jobs/upload")
def start_upload(req: UploadStart) -> dict[str, Any]:
    """Chunked upload for scans larger than one request allows (Vercel caps a request body at 4.5 MB):
    POST /jobs/upload {filename, bytes} -> PUT /jobs/{id}/chunk?offset=N (raw bytes, in order)
    -> POST /jobs/{id}/upload/finish. Small files can still use POST /jobs."""
    _cleanup_old_jobs()
    ext = _check_ext(req.filename, req.kind)
    if req.bytes > MAX_UPLOAD:
        raise HTTPException(413, f"File is larger than {MAX_UPLOAD // (1024 * 1024)} MB")
    _check_disk(req.bytes)
    job_id = uuid.uuid4().hex[:12]
    job = DATA_ROOT / job_id
    job.mkdir(parents=True, exist_ok=True)
    # also with the shared store: if it stops working mid-upload, this instance takes the pieces itself
    (job / "upload.part").write_bytes(b"")
    return _write_meta(job, job_id=job_id, filename=Path(req.filename).name, bytes=req.bytes, source=f"source{ext}",
                       received=0, status="uploading", kind=req.kind, created_at=time.time())


@app.put("/jobs/{job_id}/chunk")
async def upload_chunk(job_id: str, offset: int, request: Request) -> dict[str, Any]:
    job = _job_dir(job_id)
    meta = _read_meta(job)
    data = await request.body()
    if meta.get("status") != "uploading":
        raise HTTPException(409, "This job is not receiving an upload")
    if store.enabled():  # each piece is its own object: the pieces may reach different instances
        if offset < 0 or offset + len(data) > meta["bytes"] or not data:
            raise HTTPException(400, "Piece outside the announced size")
        try:
            store.put_bytes(job_id, f"chunks/{offset:015d}", data)
            return {"job_id": job_id, "received": offset + len(data)}
        except store.Unavailable:
            pass  # the shared store is off (suspended): this instance keeps the upload on its own disk
    part = job / "upload.part"
    if not part.exists():
        raise HTTPException(409, "This job is not receiving an upload")
    have = part.stat().st_size
    if offset + len(data) <= have:  # a retried chunk that already arrived
        return {"job_id": job_id, "received": have}
    if offset != have:
        raise HTTPException(409, f"Expected offset {have}, got {offset}")
    if have + len(data) > meta["bytes"]:
        raise HTTPException(400, "More data than announced")
    with part.open("ab") as fh:
        fh.write(data)
    return {"job_id": job_id, "received": have + len(data)}


@app.post("/jobs/{job_id}/upload/finish")
def finish_upload(job_id: str) -> dict[str, Any]:
    job = _job_dir(job_id)
    meta = _read_meta(job)
    if meta.get("status") != "uploading":
        raise HTTPException(409, "This job is not receiving an upload")
    part = job / "upload.part"
    if store.enabled():
        pieces = sorted(store.names(job_id, "chunks/"))
        offsets = [int(r.rsplit("/", 1)[1]) for r in pieces]
        with part.open("wb") as fh:
            for rel, off in zip(pieces, offsets):
                if off != fh.tell():
                    raise HTTPException(409, f"Upload incomplete: missing data at byte {fh.tell()}")
                fh.write(store.get_bytes(job_id, rel) or b"")
    elif not part.exists():
        raise HTTPException(409, "This job is not receiving an upload")
    got = part.stat().st_size
    if got != meta["bytes"]:
        raise HTTPException(409, f"Upload incomplete: {got} of {meta['bytes']} bytes")
    part.replace(job / meta["source"])
    if store.enabled():
        store.put_file(job, meta["source"])
        store.delete(job_id, pieces)
    return _write_meta(job, status="uploaded", received=got)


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
    for stale in ("result.json", "scene.json", "error.log", "objects.json", "objects.zip", "objects.error.log"):
        (job / stale).unlink(missing_ok=True)
    shutil.rmtree(job / "deliverables", ignore_errors=True)
    shutil.rmtree(job / "objects", ignore_errors=True)
    bim = body.method == "bim" or meta.get("kind") == "model"
    if bim and not ((job / "model.glb").exists() or _local(job, "model.glb")):
        raise HTTPException(400, "Convert the model on this job first (POST /jobs/{id}/convert)")
    if bim:
        body = body.model_copy(update={"method": "bim"})
    _write_meta(job, status="queued", stage="waiting for a free worker", error=None)
    thread = threading.Thread(target=_bim_in_process if bim else _segment_in_process, args=(job, body), daemon=True)
    thread.start()
    if wait:
        thread.join()
        return get_job(job_id)
    return _read_meta(job)


@app.get("/jobs/{job_id}")
def get_job(job_id: str) -> dict[str, Any]:
    job = _job_dir(job_id)
    meta = _read_meta(job)
    if meta.get("status") in ("queued", "running") and time.time() - meta.get("updated_at", time.time()) > STALE_S:
        what = "Model conversion" if meta.get("kind") == "model" else "Segmentation"
        meta = _write_meta(job, status="failed", stage=None,
                           error=f"{what} stopped (the server instance running it was recycled). Run it again.")
    result_path = job / "result.json"
    if meta.get("status") == "segmented" and not result_path.exists():
        _local(job, "result.json")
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
    # a design model segmented by its elements: the points it was sampled into
    sampled = job / "converted.ply"
    if _read_meta(job).get("kind") == "model" and (sampled.exists() or _local(job, "converted.ply")):
        return FileResponse(sampled, media_type="application/octet-stream", filename="preview.ply")
    try:
        path = _ensure_ply(job, sources[0])
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(422, f"Could not read {sources[0].suffix} file: {exc}") from exc
    return FileResponse(path, media_type="application/octet-stream", filename="preview.ply")


@app.get("/jobs/{job_id}/scene")
def get_scene(job_id: str, units: str = "m") -> dict[str, Any]:
    """The scene graph; `?units=ft` in feet with heights from the floor (the viewer's in-browser tools)."""
    job = _job_dir(job_id)
    path = _local(job, "scene.json") or job / "scene.json"
    if not path.exists():
        raise HTTPException(409, "No scene graph yet: run segmentation first")
    scene = json.loads(path.read_text(encoding="utf-8"))
    if units == "ft":
        from seg3d.scene.render import to_imperial

        return to_imperial(scene)
    return scene


@app.get("/jobs/{job_id}/voxels.json")
def get_voxels(job_id: str) -> FileResponse:
    """Voxel model for the 3-D viewer (built with the scene graph)."""
    job = _job_dir(job_id)
    path = _local(job, "voxels.json") or job / "voxels.json"
    if not path.exists():
        raise HTTPException(409, "No voxel model for this job: run segmentation first")
    return FileResponse(path, media_type="application/json")


@app.get("/jobs/{job_id}/voxels.vxm")
def get_voxels_vxm(job_id: str) -> FileResponse:
    """The voxel model in the compact VXM format (sparse octree; see seg3d.voxcore): what the viewer loads."""
    return FileResponse(_voxels_vxm(_job_dir(job_id)), media_type="application/octet-stream")


@app.get("/jobs/{job_id}/voxel-graph.npz")
def get_voxel_graph(job_id: str, connectivity: int = 6, levels: int = 0) -> FileResponse:
    """The voxel model as a graph for GNN training, NumPy .npz in PyTorch Geometric layout: pos, x (r, g, b,
    height), y (class), obj, ijk and edge_index (2, E). connectivity 6, 18 or 26 neighbours; levels > 0
    merges 2**levels-voxel cubes first."""
    if connectivity not in (6, 18, 26):
        raise HTTPException(400, "connectivity must be 6, 18 or 26")
    if not 0 <= levels <= 4:
        raise HTTPException(400, "levels must be 0 to 4")
    job = _job_dir(job_id)
    src = _local(job, "voxels.json")
    if src is None:
        raise HTTPException(409, "No voxel model for this job: run segmentation first")
    out = job / "deliverables" / f"voxel-graph-c{connectivity}-l{levels}.npz"
    if not _fresh(out, src):
        from seg3d import voxcore

        vox = json.loads(src.read_text(encoding="utf-8"))
        _write_atomic(out, voxcore.graph_npz(vox, connectivity, levels))
    suffix = f"-c{connectivity}" + (f"-l{levels}" if levels else "")
    return FileResponse(out, media_type="application/octet-stream", filename=f"{job_id}-voxel-graph{suffix}.npz")


# ------------------------------------------------------------------ operations (seg3d.scene.ops)
_OPS_LOCK = threading.Lock()  # a site's shortest-path cache is not thread-safe


def _ops_scene(job_id: str) -> tuple[str, int]:
    job = _job_dir(job_id)
    path = _local(job, "scene.json")
    if path is None:
        raise HTTPException(409, "No scene graph yet: run segmentation first")
    return str(path), path.stat().st_mtime_ns


@functools.lru_cache(maxsize=4)
def _ops_site(scene_path: str, _mtime_ns: int):
    from seg3d.scene import ops

    site = ops.build_site(json.loads(Path(scene_path).read_text(encoding="utf-8")))
    if not site.docks or not site.slots:
        raise HTTPException(409, "Operations need loading doors (at least 2.4 m wide) and racks with pallet slots")
    return site


@functools.lru_cache(maxsize=6)
def _ops_plan(scene_path: str, mtime_ns: int, forklifts: int | None, strategy: str) -> bytes:
    """The day as gzipped JSON (a large building's day is a few MB of keyframes, a few hundred KB zipped)."""
    import gzip

    from seg3d.scene import ops

    site = _ops_site(scene_path, mtime_ns)
    day = ops.plan_day(site, forklifts, strategy)
    other = ops.plan_day(site, forklifts, "baseline" if strategy == "optimized" else "optimized", keys=False)
    body = {**day, "compare": other["kpis"], "bottlenecks": ops.bottlenecks(site, day)}
    return gzip.compress(json.dumps(body, separators=(",", ":")).encode(), compresslevel=6)


@app.get("/jobs/{job_id}/ops/plan")
def ops_plan(request: Request, job_id: str, forklifts: int | None = None, strategy: str = "optimized") -> Response:
    """A simulated day of dock operations on the job's floor, 6 am to 8 pm: trailers at the loading doors
    (the web twin's schedule), forklift put-away and picks routed on the floor grid. Returns trucks, tasks with
    keyframes (ms from local midnight; the twin plays them), slots filled, KPIs, the other strategy's KPIs
    (compare) and bottlenecks. strategy: optimized (most urgent trailer, nearest open slot) or baseline."""
    if strategy not in ("optimized", "baseline"):
        raise HTTPException(400, "strategy must be optimized or baseline")
    if forklifts is not None and not 1 <= forklifts <= 40:
        raise HTTPException(400, "forklifts must be 1 to 40")
    key = _ops_scene(job_id)
    with _OPS_LOCK:
        z = _ops_plan(*key, forklifts, strategy)
    if "gzip" in request.headers.get("accept-encoding", ""):
        return Response(z, media_type="application/json", headers={"Content-Encoding": "gzip", "Vary": "Accept-Encoding"})
    import gzip

    return Response(gzip.decompress(z), media_type="application/json")


@app.get("/jobs/{job_id}/ops/fleet")
def ops_fleet(job_id: str, max_forklifts: int = 30) -> dict[str, Any]:
    """Fleet sizing: optimized days for growing fleets until no pallet is late, with the KPIs of each size."""
    from seg3d.scene import ops

    if not 1 <= max_forklifts <= 60:
        raise HTTPException(400, "max_forklifts must be 1 to 60")
    key = _ops_scene(job_id)
    with _OPS_LOCK:
        return ops.fleet_size(_ops_site(*key), max_forklifts)


class SceneImport(BaseModel):
    scene: dict[str, Any]
    name: str = Field("scene.json", max_length=200)


@app.post("/jobs/from-scene")
def import_scene(body: SceneImport) -> dict[str, Any]:
    """Start a job from an existing VoxelMind scene graph (e.g. the bundled sample): Q&A and deliverables
    work at once, without uploading or segmenting a scan."""
    scene = body.scene
    if not isinstance(scene.get("objects"), list) or "envelope" not in scene or "frame" not in scene:
        raise HTTPException(400, "Not a VoxelMind scene graph (needs objects, envelope and frame)")
    if str((scene.get("meta") or {}).get("units", "m")).strip().lower() in ("ft", "feet", "imperial"):
        raise HTTPException(400, "Import the metric scene graph (meta.units = m)")
    _cleanup_old_jobs()
    job_id = uuid.uuid4().hex[:12]
    job = DATA_ROOT / job_id
    job.mkdir(parents=True, exist_ok=True)
    (job / "scene.json").write_text(json.dumps(scene, separators=(",", ":")), encoding="utf-8")
    summary = {"counts": scene.get("counts", {}), "doors": len(scene.get("doors", [])),
               "aisles": len(scene.get("aisles", [])), "envelope": scene["envelope"],
               "pipeline": (scene.get("meta") or {}).get("pipeline")}
    result = {"job_id": job_id, "status": "segmented", "objects": [], "object_count": 0,
              "scene": summary, "scene_error": None}
    (job / "result.json").write_text(json.dumps(result), encoding="utf-8")
    _share(job, "scene.json", "result.json")
    return _write_meta(job, job_id=job_id, filename=Path(body.name).name, status="segmented",
                       created_at=time.time(), result=result)


@app.get("/jobs/{job_id}/knowledge.json")
def get_knowledge(job_id: str) -> FileResponse:
    """The knowledge graph for the page: triples (asserted and inferred), vocabulary, rule findings."""
    job = _job_dir(job_id)
    path = job / "knowledge.json"
    if not _local(job, "knowledge.json"):
        if not _local(job, "scene.json"):
            raise HTTPException(409, "No scene graph yet: run segmentation first")
        _local(job, "voxels.json")
        _write_knowledge(job)
        _share(job, "scene.json", "voxels.json", "knowledge.json", "knowledge.ttl")
    return FileResponse(path, media_type="application/json")


class SparqlRequest(BaseModel):
    query: str = Field(..., max_length=20_000)


@app.post("/jobs/{job_id}/sparql")
def sparql_job(job_id: str, req: SparqlRequest) -> dict[str, Any]:
    """SPARQL 1.1 over the job's knowledge graph (ontology + instance data), with rdflib."""
    from .knowledge.rdf import have_rdflib, sparql

    if not have_rdflib():
        raise HTTPException(501, "SPARQL on the server needs rdflib: pip install rdflib owlrl")
    job = _job_dir(job_id)
    if not _local(job, "knowledge.ttl"):
        if not _local(job, "scene.json"):
            raise HTTPException(409, "No scene graph yet: run segmentation first")
        _local(job, "voxels.json")
        _write_knowledge(job)
        _share(job, "scene.json", "voxels.json", "knowledge.json", "knowledge.ttl")
    ttl = job / "knowledge.ttl"
    try:
        return sparql(_reasoned_graph(str(ttl), ttl.stat().st_mtime_ns), req.query)
    except Exception as exc:  # noqa: BLE001 — a bad query is the client's to fix
        raise HTTPException(400, f"SPARQL error: {exc}") from exc


@functools.lru_cache(maxsize=8)
def _reasoned_graph(ttl_path: str, _mtime_ns: int):
    """Ontology + instance data + OWL 2 RL inferences as an rdflib Graph, so server SPARQL sees what the
    page sees (?x a ort:Goods, ?rack ort:contains ?load ...). Cached per job and file version."""
    from .knowledge import ONTOLOGY
    from .knowledge.rdf import from_rdflib, owlrl_closure, parse_turtle, reason, to_rdflib

    data, _ = parse_turtle(Path(ttl_path).read_text(encoding="utf-8"))
    onto, _ = parse_turtle(ONTOLOGY.read_text(encoding="utf-8"))
    if _use_owlrl():
        g = to_rdflib(set(data) | set(onto))
        owlrl_closure(g)
        return to_rdflib(from_rdflib(g))
    closure, _ = reason(set(data) | set(onto))
    return to_rdflib(closure)


def _use_owlrl() -> bool:
    """ORT_OWLRL=1: full OWL 2 RL with owlrl (slower) instead of the built-in subset."""
    return os.environ.get("ORT_OWLRL", "").strip().lower() in ("1", "true", "yes")


@app.post("/jobs/{job_id}/ask")
def ask_job(job_id: str, req: AskRequest) -> dict[str, Any]:
    from seg3d.scene import ask

    scene = get_scene(job_id, units="m")
    history = [{"role": h.get("role"), "content": str(h.get("content", ""))[:4000]}
               for h in req.history if h.get("role") in ("user", "assistant")]
    question = question_to_metric(req.question) if req.units == "imperial" else req.question
    try:
        res = ask(question, scene, history=history, mode=req.mode)
    except RuntimeError as exc:
        raise HTTPException(503, str(exc)) from exc
    if req.units == "imperial" and isinstance(res.get("answer"), str):
        res["answer"] = answer_to_imperial(res["answer"])
        res["units"] = "imperial"
    return res


# ------------------------------------------------------------------ appended models (BIM / CAD / meshes)
class ConvertRequest(BaseModel):
    unit: str | None = Field(None, pattern="^(m|mm|cm|dm|in|ft|yd|km|mi|um)$")  # override when the file does not say


@app.get("/siemens/datasheet/{article}")
def siemens_datasheet(article: str) -> dict[str, Any]:
    """Technical datasheet of a Siemens article (MLFB), from the public Siemens MCP Server; cached for a day."""
    from . import siemens

    if not siemens.enabled():
        raise HTTPException(503, "Siemens lookups are turned off on this server")
    try:
        return siemens.datasheet(article)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except Exception as exc:  # noqa: BLE001 — the remote service is down or slow
        raise HTTPException(502, f"Siemens product data unavailable: {exc}") from exc


@app.get("/siemens/search")
def siemens_search(q: str, n: int = 8) -> dict[str, Any]:
    """Siemens catalog articles (article numbers) matching a query, from the Siemens MCP Server."""
    from . import siemens

    if not siemens.enabled():
        raise HTTPException(503, "Siemens lookups are turned off on this server")
    try:
        return {"articles": siemens.search_articles(q, n)}
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(502, f"Siemens search unavailable: {exc}") from exc


@app.get("/models/formats")
def model_formats() -> dict[str, Any]:
    """Model formats this server reads natively, and the Autodesk ones it reads when APS is configured."""
    from .models import formats

    return formats()


def _convert_worker(job: Path | str, unit: str | None) -> None:
    from .models import convert_model

    job = Path(job)
    _write_meta(job, status="running", stage="reading the model", started_at=time.time(), error=None)
    try:
        source = next(job.glob("source.*"))
        meta = json.loads((job / "meta.json").read_text(encoding="utf-8"))
        last = [0.0]

        def progress(stage: str) -> None:
            if time.time() - last[0] > 2:  # meta goes to shared storage: do not write it for every element
                last[0] = time.time()
                _write_meta(job, stage=stage)

        info = convert_model(source, job, progress, unit=unit, name=meta.get("filename"))
        _share(job, "model.glb", "model.json")
        summary = {k: info[k] for k in ("format", "units", "assumed_unit", "bbox_m", "counts", "warnings", "offset_m")}
        _write_meta(job, status="converted", stage=None, finished_at=time.time(), model=summary)
    except Exception as exc:  # noqa: BLE001 — surface reader errors to the client
        (job / "error.log").write_text(traceback.format_exc(), encoding="utf-8")
        _share(job, "error.log")
        _write_meta(job, status="failed", stage=None, error=f"Could not read the model: {exc}")


@app.post("/jobs/{job_id}/convert")
def convert_job(job_id: str, req: ConvertRequest | None = None, wait: bool = False) -> dict[str, Any]:
    """Convert an uploaded model (kind=model) to model.glb + model.json; poll GET /jobs/{id}. `?wait=true` keeps
    the request open until it is done (the web does this so the instance is not paused mid-job)."""
    job = _job_dir(job_id)
    if not list(job.glob("source.*")):
        raise HTTPException(400, "No uploaded source file on this job")
    meta = _read_meta(job)
    if meta.get("kind") != "model":
        raise HTTPException(400, "This job is a scan; upload models with kind=model")
    if meta.get("status") == "running":
        return meta
    for stale in ("model.glb", "model.json", "error.log"):
        (job / stale).unlink(missing_ok=True)
    _write_meta(job, status="queued", stage="waiting for a free worker", error=None)
    thread = threading.Thread(target=_in_process, args=(_convert_worker, job, (req or ConvertRequest()).unit,
                                                        "Model conversion"), daemon=True)
    thread.start()
    if wait:
        thread.join()
        return get_job(job_id)
    return _read_meta(job)


class GenerateRequest(BaseModel):
    prompt: str | None = Field(None, max_length=1000)
    image: str | None = Field(None, max_length=4_400_000)  # data:image/...;base64,... (the web resizes photos)
    quality: str = Field("fast", pattern="^(fast|detail)$")
    height_ft: float | None = Field(None, gt=0, le=1000)
    name: str | None = Field(None, max_length=120)
    # chosen by the client so it can poll while this request (?wait=true) keeps the instance working
    job_id: str | None = Field(None, pattern="^[a-f0-9]{12}$")


def _generator():
    """fal when FAL_KEY is set (paid, fastest); otherwise free public Hugging Face Spaces."""
    from . import fal, hfspaces

    if fal.enabled():
        return fal
    if hfspaces.enabled():
        return hfspaces
    return None


def _generate_worker(job: Path | str, req: dict) -> None:
    gen = _generator()

    job = Path(job)
    _write_meta(job, status="running", stage="starting", started_at=time.time(), error=None)
    try:
        last = [0.0]

        def progress(stage: str) -> None:
            if time.time() - last[0] > 2:
                last[0] = time.time()
                _write_meta(job, stage=stage)

        if gen is None:
            raise RuntimeError("no generator available")
        info = gen.generate(job, progress, prompt=req.get("prompt"), image_data_url=req.get("image"),
                            quality=req.get("quality", "fast"),
                            height_m=(req["height_ft"] * 0.3048) if req.get("height_ft") else None,
                            name=req.get("name") or "Generated model")
        _share(job, "model.glb", "model.json")
        summary = {k: info[k] for k in ("format", "units", "assumed_unit", "bbox_m", "counts", "warnings", "offset_m")}
        _write_meta(job, status="converted", stage=None, finished_at=time.time(), model=summary)
    except Exception as exc:  # noqa: BLE001
        (job / "error.log").write_text(traceback.format_exc(), encoding="utf-8")
        _share(job, "error.log")
        _write_meta(job, status="failed", stage=None, error=f"Could not generate the model: {exc}")


@app.post("/models/generate")
def generate_model(req: GenerateRequest, wait: bool = False) -> dict[str, Any]:
    """A text prompt or a photo becomes a textured 3-D model (fal: Hunyuan 3D by default), stored as a model job
    (poll GET /jobs/{id} until `converted`, then GET model.glb / model.json like any appended model)."""
    if _generator() is None:
        raise HTTPException(503, "Generative 3-D is not available on this server (install gradio_client for the free "
                                 "Hugging Face route, or set FAL_KEY)")
    if not (req.prompt or req.image):
        raise HTTPException(400, "Give a prompt or a photo")
    if req.image and not req.image.startswith("data:image/"):
        raise HTTPException(400, "The photo must be a data:image/... URL")
    job_id = req.job_id or uuid.uuid4().hex[:12]
    job = DATA_ROOT / job_id
    if job.exists() or store.names(job_id, "meta.json"):
        raise HTTPException(409, "That job id is taken")
    job.mkdir(parents=True)
    _write_meta(job, job_id=job_id, filename=req.name or (req.prompt or "photo")[:60], kind="model",
                source="generated", status="queued", stage="waiting for a free worker", created_at=time.time())
    thread = threading.Thread(target=_in_process, args=(_generate_worker, job, req.model_dump(), "Generation"),
                              daemon=True)
    thread.start()
    if wait:
        thread.join()
        return get_job(job_id)
    return _read_meta(job)


@app.get("/jobs/{job_id}/model.glb")
def get_model_glb(job_id: str) -> FileResponse:
    job = _job_dir(job_id)
    if not _local(job, "model.glb"):
        raise HTTPException(409, "No converted model on this job yet")
    return FileResponse(job / "model.glb", media_type="model/gltf-binary", filename="model.glb")


@app.get("/jobs/{job_id}/model.json")
def get_model_json(job_id: str) -> FileResponse:
    job = _job_dir(job_id)
    if not _local(job, "model.json"):
        raise HTTPException(409, "No converted model on this job yet")
    return FileResponse(job / "model.json", media_type="application/json")


class Attached(BaseModel):
    models: list[dict[str, Any]] = Field(default_factory=list, max_length=50)


@app.get("/jobs/{job_id}/models")
def get_attached(job_id: str) -> dict[str, Any]:
    """Models appended to this scan, with their placement (saved by the viewer)."""
    job = _job_dir(job_id)
    if not _local(job, "attached.json"):
        return {"models": []}
    return json.loads((job / "attached.json").read_text(encoding="utf-8"))


@app.put("/jobs/{job_id}/models")
def put_attached(job_id: str, body: Attached) -> dict[str, Any]:
    job = _job_dir(job_id)
    for m in body.models:
        mid = str(m.get("job_id", ""))
        if not mid.isalnum():
            raise HTTPException(400, "Each model needs the job_id of its converted model")
    (job / "attached.json").write_text(json.dumps(body.model_dump(), separators=(",", ":")), encoding="utf-8")
    _share(job, "attached.json")
    return body.model_dump()


DELIVERABLES = {"floorplan.svg": "image/svg+xml", "floorplan.dxf": "application/dxf", "report.html": "text/html",
                "scene.usda": "text/plain", "scene.usdc": "application/octet-stream", "scene.graphml": "application/xml",
                "objects.zip": "application/zip", "splat.spz": "application/octet-stream",
                "voxel-graph.npz": "application/octet-stream"}


def _splat_source(job: Path) -> Path | None:
    """The uploaded file when it is a Gaussian splat capture (3DGS .ply, .spz, .splat, .ksplat, .sog, .lcc)."""
    src = next(iter(job.glob("source.*")), None)
    if src is None:
        return None
    ext = src.suffix.lower()
    if ext in (".spz", ".splat", ".ksplat", ".sog", ".lcc"):
        return src
    if ext == ".ply":
        with src.open("rb") as fh:
            head = fh.read(16384).split(b"end_header", 1)[0]
        return src if b"f_dc_0" in head and b"opacity" in head else None
    return None


@app.get("/jobs/{job_id}/splat.spz")
def get_splat_spz(job_id: str) -> FileResponse:
    """The capture as a compressed SPZ (about a tenth of a 3DGS .ply; NaN splats removed), for sharing and for
    viewers such as SuperSplat, Spark or Niantic Scaniverse. Made on first request with splat-transform."""
    job = _job_dir(job_id)
    out = job / "deliverables" / "splat.spz"
    if not _local(job, "deliverables/splat.spz"):
        if not list(job.glob("source.*")):
            _local(job, _read_meta(job).get("source", "source.ply"))
        src = _splat_source(job)
        if src is None:
            raise HTTPException(404, "This job's upload is not a Gaussian splat capture")
        from seg3d.formats import FormatError, splat_transform

        out.parent.mkdir(parents=True, exist_ok=True)
        try:
            with _CONVERT_LOCK:
                splat_transform(src, out, "-N")
        except FormatError as exc:
            raise HTTPException(503, str(exc)) from exc
        _share(job, "deliverables/splat.spz")
    return FileResponse(out, media_type="application/octet-stream", filename=f"{job_id}-splats.spz")


def _design_meshes(job: Path, scene: dict) -> dict[str, Any] | None:
    """A design model's own element meshes for the OpenUSD stage (scene graphs made from BIM elements only):
    the stage then carries the model's real geometry instead of a box per object."""
    if not (scene.get("meta") or {}).get("bim") or not _local(job, "model.glb") or not _local(job, "model.json"):
        return None
    try:
        from seg3d.scene.omniverse import model_meshes

        meshes, structure = model_meshes(job / "model.glb", json.loads((job / "model.json").read_text(encoding="utf-8")),
                                         scene)
        return {"meshes": meshes, "structure": structure}
    except Exception:  # noqa: BLE001 — boxes still make a usable stage
        (job / "usd.error.log").write_text(traceback.format_exc(), encoding="utf-8")
        return None


@app.get("/jobs/{job_id}/deliverables")
def list_deliverables(job_id: str) -> dict[str, Any]:
    """What this job can hand over: documents (made on first request) and per-object PLYs (made by the job)."""
    job = _job_dir(job_id)
    if not _local(job, "scene.json"):
        raise HTTPException(409, "No scene graph yet: run segmentation first")
    objects = {}
    if _local(job, "objects.json"):
        objects = json.loads((job / "objects.json").read_text(encoding="utf-8"))
    docs = ["floorplan.svg", "floorplan.dxf", "report.html"]
    try:
        import pxr  # noqa: F401
        docs += ["scene.usda", "scene.usdc"]
    except ImportError:
        pass
    docs.append("scene.graphml")
    if (job / "objects.zip").exists() or "objects.zip" in store.names(job_id, "objects.zip"):
        docs.append("objects.zip")
    if _splat_source(job) is not None:
        docs.append("splat.spz")
    if (job / "voxels.json").exists() or "voxels.json" in store.names(job_id, "voxels.json"):
        docs.append("voxel-graph.npz")
    return {"documents": docs, "objects": objects, "units": "ft"}


@app.get("/jobs/{job_id}/deliverables/{name}")
def get_deliverable(job_id: str, name: str) -> FileResponse:
    """Floor plan (SVG / DXF, feet), audit report (HTML, feet and inches), OpenUSD stage, GraphML scene graph,
    or every object as a PLY (ZIP). Documents are generated from the scene graph on first request."""
    if name not in DELIVERABLES:
        raise HTTPException(404, f"Unknown deliverable. Available: {', '.join(DELIVERABLES)}")
    if name == "splat.spz":
        return get_splat_spz(job_id)
    if name == "voxel-graph.npz":
        return get_voxel_graph(job_id)
    job = _job_dir(job_id)
    if name == "objects.zip":
        if not _local(job, name):
            raise HTTPException(404, "No object point clouds for this job (it has no uploaded scan)")
        return FileResponse(job / name, media_type=DELIVERABLES[name], filename=f"{job_id}-objects.zip")
    out = job / "deliverables"
    if not _local(job, f"deliverables/{name}"):
        from seg3d.scene.extras import write_documents

        scene = get_scene(job_id, units="m")
        with _CONVERT_LOCK:
            made = write_documents(scene, out, units="ft", usd=_design_meshes(job, scene))
        _share(job, *(f"deliverables/{m}" for m in made))
    if not (out / name).exists():
        raise HTTPException(503, f"{name} needs an optional package on the API (usd-core for scene.usda and scene.usdc)")
    return FileResponse(out / name, media_type=DELIVERABLES[name], filename=f"{job_id}-{name}")


@app.get("/jobs/{job_id}/files/{file_path:path}")
def get_file(job_id: str, file_path: str) -> FileResponse:
    job = _job_dir(job_id)
    target = (job / file_path).resolve()
    if not target.is_relative_to(job.resolve()):
        raise HTTPException(400, "Invalid path")
    if not target.is_file():
        _local(job, target.relative_to(job.resolve()).as_posix())
    if not target.is_file():
        raise HTTPException(404, "File not found")
    media = "application/octet-stream"
    if target.suffix.lower() == ".ply":
        media = "application/x-ply"
    elif target.suffix.lower() == ".json":
        media = "application/json"
    return FileResponse(target, media_type=media, filename=target.name)


# ------------------------------------------------------------------ one app: the built web viewer
# `npm run build` in web/ (or ORT_WEB_DIST) and the API serves the viewer at /, so one process runs
# upload, segmentation, the scene graph, Q&A and the 3-D viewer together.
WEB_DIST = Path(os.environ.get("ORT_WEB_DIST", Path(__file__).resolve().parents[2] / "web" / "dist"))
if (WEB_DIST / "index.html").is_file():
    app.mount("/", StaticFiles(directory=WEB_DIST, html=True), name="web")

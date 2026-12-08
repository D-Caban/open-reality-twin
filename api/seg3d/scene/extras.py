"""Exports for a processed scan: hand-over documents and every object as its own point cloud.

  write_documents   floorplan.svg / floorplan.dxf / report.html (feet by default), scene.usda / .usdc (OpenUSD,
                    when usd-core is installed) and scene.graphml (when networkx is installed)
  write_object_plys objects/<ID>.ply for every scene-graph object, in the scan's own coordinates, plus objects.zip
"""

from __future__ import annotations

import io
import json
import zipfile
from pathlib import Path
from typing import Any

import numpy as np

from .render import object_index

DOCUMENTS = ("floorplan.svg", "floorplan.dxf", "report.html", "scene.usda", "scene.usdc", "scene.graphml")


def write_documents(scene: dict[str, Any], out_dir: str | Path, units: str = "ft",
                    usd: dict[str, Any] | None = None) -> list[str]:
    """`scene` is the metric scene graph; `usd`: extra write_usd arguments (a design model's meshes).
    Returns the file names written."""
    from .deliver import write_deliverables

    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    made = list(write_deliverables(scene, out, units=units))
    try:
        from .interop import write_usd

        from pxr import Sdf

        write_usd(scene, out / "scene.usda", **(usd or {}))
        Sdf.Layer.FindOrOpen(str(out / "scene.usda")).Export(str(out / "scene.usdc"))  # binary crate: Omniverse
        made += ["scene.usda", "scene.usdc"]
    except ImportError:  # usd-core not installed
        pass
    try:
        from .interop import write_graph

        write_graph(scene, out / "scene.graphml")
        made.append("scene.graphml")
    except ImportError:  # networkx not installed
        pass
    return made


def ply_bytes(xyz: np.ndarray, rgb: np.ndarray | None = None) -> bytes:
    """Binary little-endian PLY: double xyz (keeps georeferenced precision) + optional uchar rgb."""
    n = len(xyz)
    head = ["ply", "format binary_little_endian 1.0", f"element vertex {n}",
            "property double x", "property double y", "property double z"]
    dt = [("x", "<f8"), ("y", "<f8"), ("z", "<f8")]
    if rgb is not None:
        head += ["property uchar red", "property uchar green", "property uchar blue"]
        dt += [("red", "u1"), ("green", "u1"), ("blue", "u1")]
    head.append("end_header")
    arr = np.empty(n, dtype=dt)
    arr["x"], arr["y"], arr["z"] = xyz[:, 0], xyz[:, 1], xyz[:, 2]
    if rgb is not None:
        arr["red"], arr["green"], arr["blue"] = rgb[:, 0], rgb[:, 1], rgb[:, 2]
    return ("\n".join(head) + "\n").encode("ascii") + arr.tobytes()


def write_object_plys(points: np.ndarray, colors: np.ndarray | None, lab: np.ndarray, scene: dict[str, Any],
                      out_dir: str | Path) -> dict[str, Any]:
    """points: the cloud the scene was built from, in the scan's own frame (one row per label).
    Writes objects/<ID>.ply and objects.zip; returns {id: {"file", "points", "class"}} (also objects.json)."""
    out = Path(out_dir)
    (out / "objects").mkdir(parents=True, exist_ok=True)
    P = np.asarray(points, np.float64)
    R = np.array(scene["frame"]["rotation_to_zup"], np.float64)
    oid = object_index(P @ R.T, np.asarray(lab), scene)
    rgb = None if colors is None else np.clip(np.asarray(colors, np.float32) * 255 + 0.5, 0, 255).astype(np.uint8)
    order = np.argsort(oid, kind="stable")
    bounds = np.searchsorted(oid[order], np.arange(len(scene["objects"]) + 1) - 0.5)
    made: dict[str, Any] = {}
    zbuf = io.BytesIO()
    with zipfile.ZipFile(zbuf, "w", zipfile.ZIP_DEFLATED, compresslevel=5) as zf:
        for k, o in enumerate(scene["objects"]):
            idx = order[bounds[k]:bounds[k + 1]]
            if not len(idx):
                continue
            data = ply_bytes(P[idx], None if rgb is None else rgb[idx])
            (out / "objects" / f"{o['id']}.ply").write_bytes(data)
            zf.writestr(f"{o['id']}_{o['class']}.ply", data)
            made[o["id"]] = {"file": f"objects/{o['id']}.ply", "points": int(len(idx)), "class": o["class"]}
    if made:
        (out / "objects.zip").write_bytes(zbuf.getvalue())
    (out / "objects.json").write_text(json.dumps(made), encoding="utf-8")
    return made

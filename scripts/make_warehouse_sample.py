"""Build the bundled warehouse sample (web/public/samples/warehouse/) with seg3d.

    python scripts/make_warehouse_sample.py            # needs seg3d (pip install -e path/to/seg3d[all])

Writes:
  scene.json     VoxelMind scene graph (metric, Z-up scene frame): objects, MEP systems, API Q&A source
  scene_ft.json  the same in feet (heights from the floor): the viewer's in-browser Q&A tools
  voxels.vxm     voxel model (seg3d voxel_payload, feet, sparse-octree VXM; seg3d.voxcore) + "frame"
  warehouse.ply  a thinned copy of the synthetic scan, coloured like the voxel model
  knowledge.json the knowledge graph (loads as objects, RDF triples with the OWL 2 RL closure, rule findings)
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(Path(__file__).resolve().parents[1] / "web/public/samples/warehouse"))
    ap.add_argument("--points", type=int, default=600_000, help="points kept in warehouse.ply")
    ap.add_argument("--seed", type=int, default=7)
    a = ap.parse_args()

    from seg3d.scene import build_scene
    from seg3d.scene.render import to_imperial, voxel_payload
    from seg3d.scene.synth import make_warehouse

    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    xyz, _, _, _ = make_warehouse(a.seed, 0.7, density=4.0)
    scene, lab = build_scene(xyz, include_voxels=False, name="Sample warehouse (synthetic scan)")
    R = np.array(scene["frame"]["rotation_to_zup"])
    P = xyz @ R.T
    vox = voxel_payload(P, lab, scene, vs=0.1)
    vox["frame"] = {"rotation_to_zup": scene["frame"]["rotation_to_zup"], "floor_z_m": scene["envelope"]["floor_z"]}
    (out / "scene.json").write_text(json.dumps(scene, separators=(",", ":")), encoding="utf-8")
    (out / "scene_ft.json").write_text(json.dumps(to_imperial(scene), separators=(",", ":")), encoding="utf-8")
    from seg3d.voxcore import write_payload

    write_payload(out / "voxels.vxm", vox)  # sparse octree, about a twelfth of the JSON

    # point colours from the voxel model (the synthetic scan has none)
    import base64
    ijk = np.frombuffer(base64.b64decode(vox["ijk"]), "<u2").reshape(-1, 3).astype(np.int64)
    rgb = np.frombuffer(base64.b64decode(vox["rgb"]), np.uint8).reshape(-1, 3)
    dims = np.array(vox["dims"])
    vs = vox["voxel_size_ft"] * 0.3048
    origin = np.array(vox["origin_ft"]) * 0.3048 + np.array([0, 0, scene["envelope"]["floor_z"]])
    lut = np.full(int(np.prod(dims)), -1, np.int64)
    lut[np.ravel_multi_index(ijk.T, dims)] = np.arange(len(ijk))
    rng = np.random.default_rng(a.seed)
    keep = rng.choice(len(P), size=min(a.points, len(P)), replace=False)
    g = np.floor((P[keep] - origin) / vs).astype(np.int64)
    ok = np.all((g >= 0) & (g < dims), axis=1)
    hit = np.full(len(keep), -1, np.int64)
    hit[ok] = lut[np.ravel_multi_index(g[ok].T, dims)]
    col = np.full((len(keep), 3), 200, np.uint8)
    col[hit >= 0] = rgb[hit[hit >= 0]]
    # points that fell outside the cut-away model (the roof) in a pale grey
    col[hit < 0] = (214, 214, 208)
    pts = xyz[keep].astype("<f4")
    header = (f"ply\nformat binary_little_endian 1.0\ncomment VoxelMind sample (seg3d synthetic warehouse)\n"
              f"element vertex {len(pts)}\nproperty float x\nproperty float y\nproperty float z\n"
              "property uchar red\nproperty uchar green\nproperty uchar blue\nend_header\n").encode()
    rec = np.empty(len(pts), dtype=[("x", "<f4"), ("y", "<f4"), ("z", "<f4"), ("r", "u1"), ("g", "u1"), ("b", "u1")])
    rec["x"], rec["y"], rec["z"] = pts[:, 0], pts[:, 1], pts[:, 2]
    rec["r"], rec["g"], rec["b"] = col[:, 0], col[:, 1], col[:, 2]
    (out / "warehouse.ply").write_bytes(header + rec.tobytes())
    # loads (crates) as objects, then the knowledge graph (api/app/knowledge)
    import subprocess
    import sys
    api = Path(__file__).resolve().parents[1] / "api"
    subprocess.run([sys.executable, "-m", "app.knowledge", "build", "--scene-dir", str(out), "--update-scene",
                    "--exports", str(Path(__file__).resolve().parents[1] / "samples/warehouse-knowledge")], cwd=api, check=True)
    print(json.dumps({"scan_points": len(xyz), "ply_points": len(pts), "voxels": vox["n"],
                      "objects": len(scene["objects"]), "systems": len(scene.get("systems", []))}))


if __name__ == "__main__":
    main()

# Open Reality Twin

Open-source **web app** for uploading point clouds and Gaussian splat PLYs, navigating them in the browser, running **object segmentation** into selectable assets, highlighting objects, exporting per-object PLY, and **asking questions about the scan** (VoxelMind).

**Inspired by** publicly documented Prevu3D RealityPlatform / RealityTwin capabilities (viewer, RealityAssets-style objects, splat + point-cloud roles).  
**Not affiliated with, endorsed by, or derived from Prevu3D.** No proprietary Prevu3D code is used.

## Features (MVP)

- Drag-and-drop **PLY** upload (XYZRGB point clouds and Graphdeco-style Gaussian training PLYs)
- WebGL viewer with **Examine** (pan / orbit / zoom) and **Walk** (Navisworks-style feet) modes; Y-up auto-orient
- Optional **height (Y) filter**
- Local **FastAPI** job that runs `seg3d selectables` (plane RANSAC + residual graph/DBSCAN → object PLYs + manifest)
- Object list → click to highlight AABB / tint → **download object PLY**
- **Viewport picking:** click a point belonging to a segmented object to select it (syncs Objects panel)
- **Ask the scan (VoxelMind):** after segmentation the API builds a voxel scene graph: objects, spaces (rooms / zones) and their relationships, doors, rack bays / levels / slot occupancy, aisles, open floor, headroom. Ask about rooms and clutter, routes for a given width ("best route from D1 to S3 for a wheelchair"), accessibility, wall / paint areas, rack utilization, aisles and staging space. Ask in plain language; answers come from deterministic geometry tools and the objects involved are boxed in the viewer. Claude answers when `ANTHROPIC_API_KEY` is set on the API, otherwise an offline rule-based router does.

## Stack

| Part | Tech |
|---|---|
| Web | Vite, React, TypeScript, Three.js / R3F / drei |
| API | FastAPI + [seg3d](https://github.com/D-Caban/Segmentation_Multi-Order-RANSAC-DBSCAN) (Open3D) |
| License | MIT |

## Formats

| Format | MVP |
|---|---|
| `.ply` point cloud | Yes (client view + API seg) |
| `.ply` Graphdeco Gaussian | Yes (view as colored points; seg preserves Gaussian attrs via seg3d) |
| `.e57` / `.las` / `.laz` / `.pcd` / `.pts` / `.xyz` | Yes: the API converts to PLY (`seg3d.formats`), the viewer draws `GET /jobs/{id}/preview.ply`. `.laz` needs `laspy[lazrs]` on the API |
| Meshes `.obj` / `.stl` / `.glb` / `.gltf` / mesh `.ply` | Yes: sampled to surface points by the API |
| `.splat` / `.spz` | Yes: splat centres + colour (transparent floaters dropped) |
| `.rcp` / `.rcs` / `.fbx` / `.ksplat` / `.sog` | No: export E57 (ReCap), GLB (FBX) or PLY (splats) first |

## Quick start

### 1. Segmentation API

```bash
# Optional: reuse a local seg3d checkout
export LD_LIBRARY_PATH="$HOME/.local/lib:$LD_LIBRARY_PATH"   # Linux Open3D / libusb

cd api
python3.11 -m venv .venv   # 3.10–3.12 recommended (Open3D wheels)
source .venv/bin/activate
pip install -r requirements.txt
pip install -e ../../Segmentation_Multi-Order-RANSAC-DBSCAN   # seg3d >= 0.3
# or: pip install "seg3d @ git+https://github.com/D-Caban/Segmentation_Multi-Order-RANSAC-DBSCAN.git"
export ANTHROPIC_API_KEY=...   # optional: Claude answers questions (else offline rules)

uvicorn app.main:app --reload --host 127.0.0.1 --port 8787
```

Health check: http://127.0.0.1:8787/health — `"seg3d": true` means segmentation is ready, `"voxelmind": true` means Q&A is ready.

- **Deliverables:** floor plan as SVG or DXF (layered, for CAD) and an HTML audit report, one click from the Ask panel (`GET /jobs/{id}/deliverables/floorplan.svg | floorplan.dxf | report.html`).

API flow: `POST /jobs` (upload) → `POST /jobs/{id}/segment` (starts a background job) → poll `GET /jobs/{id}` until `status` is `segmented` → `GET /jobs/{id}/scene` and `POST /jobs/{id}/ask {"question": "..."}`.

| Env var | Default | Meaning |
|---|---|---|
| `ORT_ALLOWED_ORIGINS` | `http://localhost:5173,http://127.0.0.1:5173` | CORS origins (comma-separated) |
| `ORT_MAX_UPLOAD_MB` | `2048` | Upload size cap |
| `ORT_JOB_TTL_HOURS` | `72` | Delete jobs older than this (0 = keep) |
| `ORT_MAX_RUNNING` | `1` | Concurrent segmentation jobs |
| `ORT_DATA_DIR` | `api/data` | Job storage |
| `ANTHROPIC_API_KEY` / `VOXELMIND_MODEL` | — / `claude-sonnet-5-5` | Claude for Q&A (optional) |

### 2. Web app

```bash
cd web
npm install
npm run dev
```

Open http://localhost:5173 — drop a PLY, or load the sample room. With the API up, click **Segment objects**.

Set `VITE_API_URL` if the API is not on `http://127.0.0.1:8787`.

## Demo data

- Built-in sample: `web/public/samples/demo-room.ply`
- Larger Gaussian smoke: Faber House Graphdeco PLY (local), e.g.  
  `Faber_House_8M/Train_Splat/point_cloud_2.ply` (~2M Gaussians — expect longer segment times / more RAM)

## MVP vs later

| In MVP | Later |
|---|---|
| Orbit viewer, PLY upload, height clip | Fly navigation, photospheres |
| Classical selectables seg (planes + graph) | Browser neural “Magic Wand” AI |
| Object list + AABB highlight + PLY export | Multi-box refine UX, rich metadata forms |
| Local API on one machine | Container deploy / WASM-in-browser seg |
| | BIM/CAD floating layers, LAS native, compressed splat formats |

## Disclaimer

This project is an independent open-source experiment. Prevu3D® and related product names are trademarks of their respective owners. Capability ideas were taken from **public documentation only**.

## License

MIT — see [LICENSE](./LICENSE).

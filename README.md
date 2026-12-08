# VoxelMind

**Ask any 3D model, point cloud or digital twin.** Runs in the browser, or as a desktop app on your own computer ([desktop/](desktop/README.md)). Open-source spatial AI for 3D geometry: triangles and points are
turned into voxels (fast to draw, and a regular grid the spatial tools reason over), segmented into an
**OpenUSD scene graph**, and answered about in plain language: what fits, what is in the way, how much clearance,
how to get there.

## Interface

One screen, built around the question bar, with as few buttons as possible:

- **One flow, no pipeline buttons.** Open or drop a scan, splat capture or model and it is analyzed on its own: the
  engine voxelizes and segments it into the scene graph (a model alone takes the BIM path below), and one progress
  line says only *Uploading*, *Analyzing your space* and *Almost ready*. With the engine offline the page voxelizes
  the scan or model itself so it can still be explored. If analysis fails, one **Try again** button.
- **Top bar**: the file name, a status dot (engine and GPU / CPU in its tooltip), **Open**, and one **Export** menu:
  OpenUSD (.usda) made in the browser, SimReady style (one `Cube` prim per object with `SemanticsLabelsAPI` class
  labels, a UsdPreviewSurface material, a collider, a bound physics material, and a rigid body with an estimated mass
  on movable things, `web/src/lib/usd.ts`, including edits made in the page); with the engine, its documents (floor
  plan SVG / DXF, audit report, **Omniverse (.usdc)**, scene graph, objects); MuJoCo and label files.
- **Rail** (left): **Model** (the prim tree, `/World` → scan, splats, model → Architecture, Storage, Equipment, MEP
  systems → prims, with eye toggles, find by id, class or system, label review), **Add** (more data and design
  models), **Live twin** (when there is one), and **More**: clash tests, what fits, points (X, Y, Z), findings
  (knowledge graph), saved views, appearance (colour by material, object type or system; solid or volume; sky,
  shadows, edges).
- **Properties** (right) open only with a selection: prim path, Transform, Semantics (fix or confirm the class),
  Physics (material, body, mass, friction), MEP, condition.
- **Question bar** (bottom centre): ask anything, or type an id or class to find objects; with one selected it
  suggests questions about it. Answers number the objects they name in the model; *How* shows the spatial tools used. The answers panel stays small: it shows the latest answer; − minimises it to one line, ⤢ expands it to the whole conversation (the size is remembered).

The original MVP description follows.

Open-source **web app** for uploading point clouds and Gaussian splat PLYs, navigating them in the browser, running **object segmentation** into selectable assets, highlighting objects, exporting per-object PLY, and **asking questions about the scan** (VoxelMind).

**Inspired by** publicly documented Prevu3D RealityPlatform / RealityTwin capabilities (viewer, RealityAssets-style objects, splat + point-cloud roles).  
**Not affiliated with, endorsed by, or derived from Prevu3D.** No proprietary Prevu3D code is used.

## Features (MVP)

- Drag-and-drop **PLY** upload (XYZRGB point clouds and Graphdeco-style Gaussian training PLYs)
- **Navisworks-style navigation** (behaviour, not Autodesk's artwork): a vertical toolbar with Select, Orbit, Free Orbit, Pan, Zoom, Zoom Window, Fit to View, Walk, Fly, Look Around and Look At, each with a tooltip, keyboard shortcut and active state; a ViewCube (6 faces, 12 edges, 8 corners, animated, Home); a walk / fly HUD with **Exit to Orbit**. See [Navigation](#navigation).
- **Voxel model** (VoxelMind): exposed faces only, per-corner ambient occlusion, thin voxel edges, sun shadows, sky and filmic tone mapping; colour by materials / scan colour, class or **MEP system**; section by height. The point cloud draws as round, shaded points with level of detail while the camera moves.
- **Sample warehouse** built in (seg3d's synthetic scan: racks, columns, dock doors and 8 MEP systems) — `?sample=warehouse`
- **Workspace:** see [Interface](#interface) above
- **Prompt bar** (bottom centre): type to search the model instantly (ids like R2 or M14, classes, MEP systems, sizes;
  ↑↓ + Enter flies to a result), or ask a question in plain language. Answers come from the seg3d API when it runs;
  otherwise from Claude in the page (the artifact runtime's `sample` capability) calling the VoxelMind geometry tools
  in the browser (`web/src/ask/`, ported from seg3d's `web/tools.js`); otherwise from the same tools behind an offline
  rule router. Objects an answer names are highlighted and framed
- Imperial units throughout the UI (feet and inches); answers from the API are converted too
- Optional **section by height**
- Local **FastAPI** job that runs `seg3d selectables` (plane RANSAC + residual graph/DBSCAN → object PLYs + manifest)
- Object list → click to highlight AABB / tint → **download object PLY**
- **Viewport picking:** click a point belonging to a segmented object to select it (syncs Objects panel)
- **Ask the scan (VoxelMind):** after segmentation the API builds a voxel scene graph: objects, spaces (rooms / zones) and their relationships, doors, rack bays / levels / slot occupancy, aisles, open floor, headroom. Ask about rooms and clutter, routes for a given width ("best route from D1 to S3 for a wheelchair"), accessibility, wall / paint areas, rack utilization, aisles and staging space. Ask in plain language; answers come from deterministic geometry tools and the objects involved are boxed in the viewer. Claude answers when `ANTHROPIC_API_KEY` is set on the API, otherwise an offline rule-based router does.

## Stack

| Part | Tech |
|---|---|
| Web | Vite, React, TypeScript, Three.js / R3F / drei |
| API | FastAPI (`api/app`) + the **seg3d** engine in this repo (`api/seg3d`: Open3D RANSAC + graph / DBSCAN, MEP, VoxelMind scene graph) |
| License | MIT |

## Formats

| Format | MVP |
|---|---|
| `.ply` point cloud | Yes (client view + API seg) |
| Gaussian splats: 3DGS `.ply`, `.spz`, `.sog`, `.splat`, `.ksplat` | Yes: drawn as true splats (see *Gaussian splats* below); segmented from splat centres. `.sog` / `.ksplat` / SPZ v4 use splat-transform on the API |
| `.e57` / `.las` / `.laz` / `.pcd` / `.pts` / `.xyz` | Yes: the API converts to PLY (`seg3d.formats`), the viewer draws `GET /jobs/{id}/preview.ply`. `.laz` needs `laspy[lazrs]` on the API |
| Meshes `.obj` / `.stl` / `.glb` / `.gltf` / mesh `.ply` | Yes: sampled to surface points by the API |
| `.rcp` / `.rcs` | No: export E57 from ReCap first |

## Gaussian splats

Splat captures (3DGS `.ply`, compressed `.ply`, `.spz`, `.sog`, `.splat`, `.ksplat`) are drawn as real Gaussian splats
with [Spark](https://sparkjs.dev) (three.js, MIT), in the same scene as the voxel model, point cloud and BIM models:

- **Level of detail**: a LoD tree is built in a worker when the file opens; distant splats merge so the viewer draws
  at most 0.6 / 1.5 / 3.5 million splats (Display: *Fast · Balanced · Detail*), whatever the capture's size.
- **Collision and walking**: opaque, surface-sized splat centres (floaters and sky splats left out) fill the spatial
  index, so Walk / Fly collide with walls and stand on floors, and picking, measuring, the layout check and routes
  work inside the capture.
- **Sections**: the height section (slider on the right) and the section box cut the splats too.
- **Compressed export**: *Splats (SPZ)* in Scan & files (`GET /jobs/{id}/splat.spz`) re-encodes the upload with
  PlayCanvas splat-transform, about a tenth of a 3DGS `.ply`.
- *Sample splats* (Scan & files) opens a small synthetic splat room.

## Live twin (operations)

**Live twin** on the rail (with the sample warehouse; `?twin=1` opens it straight away) turns the scan into an operating digital twin, in the
spirit of NVIDIA Omniverse operations twins:

- **Equipment from the scan**: the systems and objects the scan found (supply / return air, sprinklers, lighting,
  electrical tray and conduit, racks with their real slot occupancy, forklifts) plus the equipment that runs them
  (switchboard and meter, air-handler drive, building controller, fire panel, dock PLC), placed by the entrance
  when the scan does not show it.
- **Live readings and status** in imperial units (kW, A, V, °F, CFM, in/s, psi, fc, mph): KPIs across the top,
  pins on the 3-D model, equipment that needs attention lit up in amber / red.
- **Timeline**: replay the last 24 hours at 60× or 600×; alarms and warnings are ticks on the track and a list.
- **Product data**: each piece of equipment is linked to a real Siemens article (SENTRON PAC3220, SINAMICS G120X,
  Desigo PXC7, Cerberus PRO FC724, SIMATIC S7-1500); its technical datasheet comes live from the public Siemens MCP
  Server (`GET /siemens/datasheet/{article}`, `GET /siemens/search?q=`; no key).

Readings are simulated (repeatable, with a daily profile and realistic faults: an afternoon fan-vibration rise, a
forklift running low, a night-time riser pressure dip) until a live feed is connected; `TelemetryFeed` in
`web/src/lib/twin.ts` takes pushed values that override the simulation sensor by sensor.

### Operations simulation (distribution warehouse)

With the live twin on, scans with dock doors, racks and aisles (the sample warehouse) run a 4-D operations
simulation in the 3-D view, on the twin's timeline (live, or replayed at 60× / 600×):

- **Trucks**: 53 ft trailers arrive on the yard road, back onto the scanned dock doors, are unloaded (inbound,
  mornings) or loaded (outbound, afternoons) and leave; roll-up doors open and dock lights turn red while a truck
  is at the door.
- **Forklifts**: a fleet carries pallets between the dock and the real rack positions (empty slots for put-away,
  pallets put away earlier for picks), along the real aisles and cross aisles, lifting to the real beam levels;
  dashed lines show each forklift's route.
- **Pallets** appear in the racks as they are put away and leave as they are picked; pallets wait on the dock while
  a trailer is worked.
- KPIs: trucks at the dock, pallets moved today; the drawer adds put-away / pick counts, the next arrival and a
  CSV of the day's dock schedule. Deterministic (`web/src/viewer/OpsSim.ts`), drawn by `OpsLayer.tsx`.

**Engine planner** (`api/seg3d/scene/ops.py`; a CPU take on what NVIDIA cuOpt does for vehicle routing with time
windows). With the engine running, the twin plays the engine's plan of the day instead of the in-browser rules:

- Routes are shortest paths on the scan's floor grid for a 1.2 m forklift (0.1 m margin each side), around racks,
  columns, staged pallets and parked equipment, whichever way the aisles run. Dock doors are openings at least
  2.4 m wide; narrower ones are personnel doors.
- Optimized dispatch: the trailer with the least slack before it leaves goes first; put-away goes to the open slot
  cheapest to reach from its door (drive plus lift), picks to the pallet nearest the outbound door. The drawer
  compares it with simple rules (random trailer, random slot): pallets moved, late pallets, pallets with no stock
  to ship or no open slot, travel per pallet, mean task time, fleet utilization. A forklift-count menu re-plans.
- Bottlenecks: where forklifts meet (within 3 m), the busiest aisles, doors whose trailers leave short, aisles
  narrower than 3.3 m (right-angle stacking) and racks no forklift can reach.
- Fleet sizing: the smallest fleet with no late pallets.
- Ask: "How many forklifts do we need?", "Where are the bottlenecks with 6 forklifts?" (`fleet_size`,
  `ops_report` tools).
- API: `GET /jobs/{id}/ops/plan?forklifts=&strategy=optimized|baseline` (gzipped JSON; tasks with keyframes in ms
  from local midnight) and `GET /jobs/{id}/ops/fleet`. On the 22-door IFC distribution centre (241 trailers,
  2,275 pallets, 6,783 slots) a day plans in about 1.5 s; the optimized plan cuts travel per pallet by
  25-30% and needs 7 forklifts to leave no pallet late.

## Scan vs model, and generated models

On each appended model's card (Models panel):

- **Fit to scan (ICP)**: scan-to-BIM registration in the browser. A heading search every 15°, then trimmed
  iterative-closest-point against the model's surfaces (three-mesh-bvh), kept level (turn about the vertical and
  move). Reports the RMS fit in inches and the share of scan samples that land on the model. Symmetric buildings can
  fit equally well turned 180°; check the heading.
- **Deviation**: as-built vs design. Every scan point (or splat centre) is coloured by its distance to the nearest
  model surface: ≤ ¼″, ¼–½″, ½–1″, 1–2″, > 2″, and grey for things the model does not have (beyond 1 ft).
- **Generate a 3-D model** (photo or text), stood on the floor at the height you give (feet).
  API: `POST /models/generate {prompt | image, quality, height_ft}`.
  - **Free (default):** public Hugging Face Spaces: TRELLIS (Microsoft, MIT; the community Space, falling back to TRELLIS.2) for photo to 3-D, and a FLUX.1
    [schnell] Space draws a prompt as a picture first. Shared GPU with a daily quota and a queue; set `HF_TOKEN`
    (free read token) for a bigger quota. Spaces: `ORT_HF_IMAGE_3D_SPACE`, `ORT_HF_TEXT_IMAGE_SPACE`.
  - **Paid (optional):** with `FAL_KEY` set, fal's Hunyuan 3D is used instead (faster, no quota; billed per
    generation). Endpoints: `ORT_FAL_IMAGE_3D` / `ORT_FAL_TEXT_3D`.

## Appending design models (BIM / CAD)

**Add** on the left rail appends design models to the open scan (or opens them on their own): drop the
file anywhere or press *Add a model…*. Each model is placed on the scan (centred, standing on its floor) and can be
moved (feet), turned (degrees), re-scaled to its true unit, faded or hidden. Its elements are picked, measured,
sectioned, cropped and layout- / clash-checked together with the scan; clicking one shows its name, category, type,
level, size (feet and inches), GlobalId and properties. Placements are saved with the scan's job.

| Files | How they are read |
|---|---|
| IFC 2x3 / IFC4 / IFC4x3 (`.ifc`, `.ifczip`) | IfcOpenShell: every product with its class, GlobalId, storey, type and property sets |
| AutoCAD DXF | ezdxf: 3-D faces, meshes, polyface meshes and linework, one element per layer (`$INSUNITS`) |
| STEP / IGES (`.step` `.stp` `.iges` `.igs`) | gmsh (OpenCASCADE): solids meshed, one element per part, in metres |
| Rhino (`.3dm`) | rhino3dm: meshes and render meshes, object and layer names, model units |
| FBX, Collada, 3DS, Blender, X3D, LightWave, AC3D … | assimp (FBX unit scale honoured) |
| glTF / GLB, OBJ, STL, 3MF, mesh PLY, OFF | trimesh |
| **Revit** (`.rvt` `.rfa`), **Navisworks** (`.nwd` `.nwc`), **DWG**, DGN, SketchUp, Inventor, Fusion, SolidWorks, CATIA | Autodesk Platform Services Model Derivative (set `APS_CLIENT_ID` / `APS_CLIENT_SECRET`): translated to SVF, read with svf-utils into glTF with every element's Revit / Navisworks properties. Without keys the API says what to export instead (IFC from Revit, FBX from Navisworks, DXF from AutoCAD, DAE from SketchUp) |

The API converts every format to the same thing: `model.glb` (metres, Y up, one node per element) and `model.json`
(units, bounding box, elements and their properties). Files that do not state a unit (OBJ, STL, unitless DXF) get a
guess the panel lets you correct. With the API offline, the browser itself reads glTF, OBJ, STL, FBX, Collada and 3MF.

### Segmenting a design model (BIM path)

A model opened on its own is analyzed like a scan, with no button to press. The engine does not treat the model as a
point cloud: the engine (`seg3d.bim`) reads its elements and keeps what
the model already knows.

- **Classes from the model.** IFC classes and element names become scene-graph classes (`IfcWall` → wall,
  `IfcColumn` → column, `IfcPipeSegment` → pipe, racks, forklifts, lights and sprinklers by name). Walls flagged
  `Pset_WallCommon.IsExternal` form the envelope; the rest are partitions. Doors, windows, spaces and site work are
  left out (walls keep their openings, which become the scene graph's doors).
- **Structure as drawn.** The floor is the top of the slab; the clear height runs to the underside of the roof
  structure (girders, purlins). A portal frame becomes its legs (columns) and its overhead part (structure).
- **MEP by discipline.** Pipes, ducts, trays and fixtures keep their sizes (DN, W×H in from the name, else the
  geometry) and form one system per discipline (fire protection, supply / return air, electrical, lighting, plumbing).
- **Triangles to voxels.** Each element is rasterised on its own, so every voxel belongs to one element and clicking a
  voxel selects it. The voxel size is chosen for about 1.7 M voxels from two coarse passes; racks are voxelized again
  at 4 in for beam levels and pallet slots.

The 400 × 250 ft sample distribution centre (`samples/warehouse-dc.ifc`, built by `scripts/make_warehouse_ifc.py`)
converts in about 12 s and segments in about 20 s into 30 rack rows with slot occupancy, 14 aisles, 18 columns, 25
openings, the sprinkler, HVAC, electrical and lighting systems, and the clear height to the girders.

API: `POST /jobs/{model}/segment {"method": "bim"}` (any `kind: "model"` job takes this path), then `GET /jobs/{model}/scene`,
`/voxels.vxm` (or `/voxels.json`), `/knowledge.json` and `POST /jobs/{model}/ask` as for a scan.

API: `POST /jobs/upload {"filename", "bytes", "kind": "model"}` → `PUT /jobs/{id}/chunk` → `POST /jobs/{id}/upload/finish`
→ `POST /jobs/{id}/convert {"unit": null}` (poll `GET /jobs/{id}` until `status` is `converted`) → `GET /jobs/{id}/model.glb`,
`GET /jobs/{id}/model.json`. `GET /models/formats` lists what the server reads; `GET` / `PUT /jobs/{scan}/models` keeps
the models appended to a scan with their placement.

## Quick start

### One app (API + viewer on one port)

```bash
./run.sh            # builds web/ if needed, starts the API on http://127.0.0.1:8787 and serves the viewer there
```

The API serves `web/dist` at `/` (or `ORT_WEB_DIST`), so upload, segmentation (seg3d / Open3D), the scene graph, the
voxel model, Q&A and the 3-D viewer run as one app. The two steps below run them separately for development.

### 1. Segmentation API

```bash
export LD_LIBRARY_PATH="$HOME/.local/lib:$LD_LIBRARY_PATH"   # Linux Open3D / libusb, if needed

cd api
python3 -m venv .venv
source .venv/bin/activate
pip install -e ".[all]"        # API + seg3d engine + Open3D, OpenUSD, NetworkX, laspy/lazrs, pye57, rdflib, Claude SDK
pip install -r requirements-spatial.txt   # optional: splat / voxel, SHACL, Brick, IFC, MCP tooling
export ANTHROPIC_API_KEY=...   # optional: Claude answers questions (else offline rules)

uvicorn app.main:app --reload --host 127.0.0.1 --port 8787
pytest                         # engine (tests/engine) + API tests
```

The segmentation engine lives in `api/seg3d` (its own docs: [api/seg3d/README.md](api/seg3d/README.md)) and installs
with the API; the same install gives the `seg3d` command line (`seg3d selectables | scene | ask | deliver | mcp |
convert | voxelize`).

Health check: http://127.0.0.1:8787/health — `"seg3d": true` means segmentation is ready, `"voxelmind": true` means Q&A is ready.

- **Deliverables** (Scan & files panel), all in feet and inches: floor plan as SVG or DXF (layered, units feet), an
  HTML audit report, the OpenUSD stage (`scene.usdc` for Omniverse / Isaac Sim, `scene.usda` as text; see
  "Omniverse stage" below), the scene graph (`scene.graphml`) and every
  object as its own PLY in the scan's coordinates (`objects.zip`; one object from the Selection panel).
  `GET /jobs/{id}/deliverables` lists them; `GET /jobs/{id}/deliverables/{floorplan.svg | floorplan.dxf | report.html |
  scene.usda | scene.usdc | scene.graphml | objects.zip | voxel-graph.npz}`; one object:
  `GET /jobs/{id}/files/objects/{ID}.ply`.
- **Omniverse stage** (`api/seg3d/scene/omniverse.py`), opened as is by Omniverse, Isaac Sim or any USD tool: Z up,
  metres, kilograms, `defaultPrim` `/World`, the same prim paths as the Stage panel; a UsdPreviewSurface material per
  class; `UsdSemantics` class labels (what Replicator reads for synthetic data); `UsdPhysics` scene with gravity,
  colliders on solid prims, rigid bodies with estimated masses on movable things, physics materials (friction,
  restitution, density); MEP relations as USD relationships. Design models keep their real element meshes (flat
  normals, convex hulls on rigid bodies, triangle colliders on fixed ones); scans get the floor and the exterior walls,
  cut at the doors so vehicles can drive out, plus aisles and spaces as guides. Checked with NVIDIA's USD Asset
  Validator (`usd-validation-nvidia`, all default rules and the Physics category): the sample warehouse passes with no
  issues, the IFC sample with no failures (warnings only for non-manifold edges in the IFC's own roof and wall solids).

API flow: `POST /jobs` (upload) → `POST /jobs/{id}/segment` (starts a background job) → poll `GET /jobs/{id}` until `status` is `segmented` → `GET /jobs/{id}/scene`, `GET /jobs/{id}/voxels.vxm` (voxel model; `voxels.json` is the same model as JSON) and `POST /jobs/{id}/ask {"question": "...", "units": "imperial"}`.
`POST /jobs/from-scene {"scene": {...}}` starts a job from an existing metric scene graph (the sample warehouse uses it, so Q&A and deliverables work without uploading a scan).

| Env var | Default | Meaning |
|---|---|---|
| `ORT_ALLOWED_ORIGINS` | `http://localhost:5173,http://127.0.0.1:5173` (+ `:4173`) | CORS origins (comma-separated) |
| `ORT_WEB_DIST` | `web/dist` | Built viewer served at `/` |
| `ORT_MAX_UPLOAD_MB` | `2048` | Upload size cap |
| `ORT_JOB_TTL_HOURS` | `72` | Delete jobs older than this (0 = keep) |
| `ORT_MAX_RUNNING` | `1` | Concurrent segmentation jobs |
| `ORT_DATA_DIR` | `api/data` | Job storage |
| `ANTHROPIC_API_KEY` / `VOXELMIND_MODEL` | — / `claude-fable-5-2` | Claude for Q&A (optional; when the key fails, for example an account out of credits, answers come from the rules and say why) |
| `APS_CLIENT_ID` / `APS_CLIENT_SECRET` | — | Autodesk Platform Services: Revit, Navisworks, DWG and other closed formats (optional) |
| `APS_REGION` / `APS_BUCKET` | `US` / derived | APS data region and the transient bucket models are uploaded to |
| `HF_TOKEN` | — | Hugging Face token: bigger free quota for photo / text to 3-D (optional) |
| `ORT_SIEMENS_MCP` | `https://mcp.siemens.com/mcp` | Siemens product data for the live twin (`off` disables) |
| `FAL_KEY` | — | fal API key: paid, faster photo / text to 3-D (optional; used instead of Hugging Face when set) |

### Deploy (Vercel)

One Vercel project runs the whole app (`vercel.json` at the root, project framework *Services*):

| Service | Root | What runs |
|---|---|---|
| `web` | `web/` | the viewer (Vite build, served from the CDN) |
| `api` | `api/` | the API and the full seg3d engine in a container (`api/Dockerfile`: Open3D, OpenUSD, laspy / pye57, rdflib, Claude SDK, and the model readers: IfcOpenShell, ezdxf, gmsh, rhino3dm, assimp, svf-utils) |

`/health`, `/jobs/*` and `/models/*` route to `api`, everything else to `web`, so the viewer talks to its API on its own origin.
Every push to `main` deploys to production; other branches get preview URLs. Set `ANTHROPIC_API_KEY` on the project
for Claude answers. The same image runs anywhere Docker does: `docker build -t ort-api api && docker run -p 8787:8080 ort-api`.

### 2. Web app

```bash
cd web
npm install
npm run dev
```

Open http://localhost:5173 — drop a scan, or open the sample warehouse. With the API up, click **Segment objects**.

Set `VITE_API_URL` if the API is not on `http://127.0.0.1:8787` (a build served by the API uses its own origin).

## Navigation

The two toolbar tools follow Navisworks' **Select** and **Walk**
([mouse wheel and middle button](https://help.autodesk.com/cloudhelp/2022/ENU/Navisworks/files/GUID-6ECFF513-A523-4D1C-8638-C87E2447F469.htm),
[Walk](https://help.autodesk.com/cloudhelp/2023/ENU/Navisworks/files/GUID-85883DD7-E2D4-4CEC-B244-9A36B07F2465.htm)):

- **Select** (`V`): click selects, Ctrl + click adds or removes, `Esc` clears; a left drag pans (Shift + drag orbits).
  Wheel zooms toward the cursor, middle drag pans, Shift + middle drag orbits around the pivot, Shift + Ctrl + middle
  drag sets the pivot where you release it; right drag orbits too (there is no context menu). Double-click zooms to an
  object. While orbiting, the pivot shows as a small see-through voxel.
- **Walk** (`7`): you stand on the floor at eye height (from an overview: on the ground floor, not on a rack or roof).
  Left drag drives: push forward to walk (further = faster), pull back to reverse, sideways to turn. Middle drag (or
  Ctrl + left drag) glides sideways and up / down, Shift faster; rising turns gravity off. The wheel tilts the view
  (*Reverse scroll in Walk* flips it); ↑ ↓ walk, ← → turn, Shift runs.

Settings (gear) are kept short: *Reverse orbit*, *Reverse scroll in Walk*, walk speed, eye height and field of view (20–120°, default 55°; drag the slider or type a number). Gravity and
collision are buttons on the Walk bar.

| Tool | Key | Mouse |
|---|---|---|
| Select (only) | `1` | click selects (Shift or Ctrl adds), double-click zooms to the object |
| Orbit | `2` | drag orbits the pivot: horizontal turns about the vertical axis, vertical tilts; the horizon stays level and the view stops short of the poles. Click a point (any tool: Ctrl+click) to set the pivot; *Orbit around selection* in settings |
| Free Orbit | `3` | trackball rotation about the pivot, roll allowed; leaving it levels the horizon |
| Pan | `4` | the grabbed point stays under the cursor, so speed follows its distance; orientation never changes |
| Zoom | `5` | drag up / down toward the grabbed point |
| Zoom Window | `6` | drag a rectangle: the view frames the geometry inside it |
| Fit to View | `F` | the selection, else the whole model |
| Walk | `7` | eye height 5′ 7″ (settings), WASD / arrows, drag to look (`L` locks the pointer), Shift runs, wheel sets speed. Gravity keeps the feet on the floor and climbs steps up to 1′ 6″; collision stops you at walls, columns and racks and slides along them. *Free movement* (no gravity): Space up, C down |
| Fly | `8` | WASD / arrows, Q / E down / up, drag to look, Shift boost; no collision unless turned on |
| Look Around | `9` | turn in place; Backspace returns to the starting view |
| Look At | `0` | click a point: the camera turns to face it and it becomes the pivot |
| Measure | `M` | click two points: the distance in feet and inches, with its horizontal (↔) and vertical (↕) parts |
| Point | `P` | click to pin the exact voxel under the cursor (X, Y, Z in feet with Z from the floor, its grid cell and layer, its object) |

**Mouse schemes** (Navisworks is the default; Revizto remains in the code, no longer in settings):

| | Navisworks (default) | Revizto |
|---|---|---|
| Left drag | Select: pan (Shift: orbit), a click selects; other tools: the tool | orbit around the point you pressed (a white dot marks it) |
| Click | Select selects (Ctrl adds or removes), Orbit sets the pivot | select |
| Middle drag | pan (Shift: orbit · Shift + Ctrl: set the pivot) | pan |
| Right drag | orbit | pan |
| Wheel | zoom toward the cursor | zoom toward the cursor |
| Walk / Fly: left drag | **drive**: push forward to walk (further = faster), pull back to reverse, sideways to turn | look around |
| Walk / Fly: middle drag | glide sideways and up / down, Shift faster (rising turns gravity off) | look around |
| Walk / Fly: wheel | tilt the view | step forward / back |

The walk mouse (drive / look) and wheel (tilt / step / speed) can also be set on their own. WASD / arrows work in both.

Everywhere: the wheel zooms toward the cursor and stops before it enters geometry; right-drag orbits, middle-drag pans;
`Esc` cancels a drag (the camera goes back) or leaves Walk / Fly / Look Around for Orbit; Home / the ViewCube's house returns
to the home view (right-click it to set the current view as Home). Switching tools never moves the camera, except that Walk
stands you on the floor (below you, or where the view centre lands when you enter from outside). Settings (gear) hold the
sensitivities, speeds, eye and step height, gravity, collision and transition time.

Picking, zoom-to-cursor, zoom window and walk collision query a sparse voxel index of the scene (`web/src/nav/SpatialIndex.ts`:
3-D DDA ray marching with empty-block skipping), not a per-point raycast, so they stay fast on multi-million-point scans and
federated models (point cloud + voxel model in one index). The controller (`web/src/nav/NavigationController.ts`) is
framework-free; three.js' OrbitControls / PointerLockControls were reviewed but not used, because neither has a pivot set by
picking, zoom toward the cursor with a geometry stop, or walk collision.

### Voxel core (file format, lookups, training graphs)

`api/seg3d/voxcore.py` holds the voxel model's storage and queries, with ideas from
[VoxelForge](https://github.com/andrewrgarcia/voxelforge) (BSD-3: per-voxel data, a sparse octree of child bit masks, the
grid as a graph for GNNs) rebuilt in NumPy so it needs no C++ build or PyTorch and scales to millions of voxels.

- **VXM files** (`voxels.vxm`): occupancy as a sparse octree (one byte per internal node), voxels in Morton order, colour
  as a palette plus an index per voxel, class and object ids, each section deflated. The viewer loads it with
  `web/src/lib/vxm.ts` (falls back to `voxels.json` for an older API). The IFC sample `samples/warehouse-dc.ifc` at 8 in (1.71 M
  voxels): 27.4 MB of JSON → 1.54 MB, decoded in the browser in about 80 ms. The sample warehouse: 9.6 MB → 0.81 MB.
- **Lookups**: `VoxelIndex` answers which voxel sits in a cell, a voxel's 6/18/26 neighbours, voxels in a box and the top
  of each column, with sorted keys and binary search (no dense grid in memory).
- **Training graphs**: `GET /jobs/{id}/voxel-graph.npz?connectivity=6|18|26&levels=0..4` (or the "Voxel graph" download)
  is the voxel adjacency graph in PyTorch Geometric layout: `pos`, `x` (r, g, b, height), `y` (class), `obj`, `ijk`,
  `edge_index`. `levels` merges 2ˡ-voxel cubes first (majority class, mean colour). Load it with
  `torch_geometric.data.Data(**{k: torch.from_numpy(z[k]) for k in ("pos", "x", "y", "edge_index")})`. The 1.71 M-voxel
  IFC warehouse makes 7.8 M directed edges in about 5 s.

### GPU acceleration (optional, NVIDIA CUDA-X)

The engine's heavy array work, 3-D morphology, connected components and distance transforms on voxel and floor
grids, and sorting and searching voxel keys for the training graph, runs on an NVIDIA GPU through CuPy
(`cupyx.scipy.ndimage`, CUDA-X) when one is usable, and on NumPy / SciPy otherwise (`api/seg3d/accel.py`):

- Automatic: a call goes to the GPU when CuPy finds a device and the array has at least `VOXELMIND_GPU_MIN`
  elements (default 2 million; smaller ones are not worth the copy). Any GPU error, such as running out of memory,
  falls back to the CPU for that call. Results are the same either way.
- `VOXELMIND_GPU=off` keeps everything on the CPU.
- `/health` reports `gpu`: the backend (`cuda` or `cpu`), the device, and why not (no NVIDIA GPU, CuPy not
  installed, driver too old). The app shows it under Reasoning as **Compute**, which also says when an NVIDIA GPU is
  present but not used.
- Check a machine: `python -m seg3d.accel` prints what it found and times CPU against GPU.
- To use a GPU: install the NVIDIA driver, then `pip install -e "api[gpu]"` (CuPy for CUDA 12) into the engine's
  Python. The installed desktop app leaves CuPy out (a few hundred MB of CUDA libraries) and runs on the CPU; to
  use the GPU there, run it from the repository (`cd desktop && npm start`) with `VOXELMIND_PYTHON` set to that
  Python.

### Rendering performance

The voxel model is drawn volumetrically (`web/src/viewer/VoxelModel.ts`): exposed faces are greedy-meshed (coplanar
neighbours merged into one rectangle) in 64-voxel chunks that the camera culls when out of view, and each voxel's colour
and occupancy sit in one 3-D texture. The fragment shader finds the voxel behind each pixel and computes its colour,
ambient occlusion (from the 8 cells in front of the face) and edge lines, so colour modes and selection rewrite only the
texture. Frames are drawn on demand (nothing is drawn while the camera is still), the sun's shadow map is redrawn only
when the scene changes, and the pixel ratio drops while the camera moves. The readout at the top left shows fps while
moving; `?voxels=faces` draws the old way for comparison, `?quality=low` turns off shadows and HiDPI.

**Ray-marched** (Display → Ray-marched, or `?render=raymarch`) removes the model's triangles altogether: the model is one
box, and each pixel walks the voxel grid (empty 8×8×8 bricks skipped) to the first voxel, then marches again toward the
sun for its shadow. The hidden chunk meshes still cast the model's shadow onto the ground.

Sample warehouse (603k voxels), triangles per frame: 2.12 M per pass + the same again for shadows every frame (before)
→ about 0.12 M merged (58 chunk draws, fewer inside) → 78 ray-marched. Which is faster depends on the GPU and the view:
ray marching costs per pixel and per step, so it wins in overviews and costs more inside long aisles at high resolution
(software rendering: 245 vs 339 ms overview, 758 vs 445 ms inside). Compare both on your machine with the fps readout.
`python tests/render_benchmark.py` measures all three.

Acceptance tests (headless Chromium, every tool driven with the mouse and keyboard):

```bash
cd web && npm run build && npx vite preview --port 4173 &
python tests/navigation_acceptance.py
```

Not supported yet: 360° imagery; meshes are sampled to points by the API rather than drawn as meshes.

## Working with the model

Everything lives in the translucent keys on the left and the prompt bar at the bottom.

| Where | What it does |
|---|---|
| Prompt bar | Ask in plain language, or search: ids (`R2`), classes, systems, sizes, and filters such as `class:rack AND conf<80`, `system:FP1 OR class:duct`, `height>20`, `material:steel`, `reviewed:no` |
| Prompt bar · eye | **Include the 3-D view**: Claude also sees a picture of your current view |
| Prompt bar · answers | Each answer shows its plan (the tools it called) and a **verify** line: every figure in Claude's answer is checked against the tool results, and ids that are not in the model are flagged |
| "What am I looking at?" | Answered from the view itself: a grid of rays through the image finds the voxels and objects behind each patch, listed with their position on screen, share of the view and distance |
| "Take me to R2" / "nearest exit" | A walkable route on the floor (A* over body-sized cells), with **Walk it** to follow it in first person; the wheelchair toggle plans a wider, step-free route |
| "Will a 10 x 8 x 12 ft crate fit…?" / **Layout check** | A what-if box on the floor, checked against the scan: clashes (green / red) and headroom; place it with a click, find space, rotate |
| "What is at 40, 22, 12?" / "What is above P1?" / **Points** | The exact voxel at a point: occupied or not and by what, cell and layer, height above the surface below, clear height above, objects within 5 ft. Type X, Y, Z to pin a point |
| Layer slider (right edge) | Step through the voxel layers like a slicer preview: layer number and height on each handle, arrow keys move one layer (Shift: ten) |
| Coordinate readout (bottom left) | X, Y, Z of the voxel under the cursor, its cell and layer, and its object |
| **Saved views** | Save viewpoints, go back to them with a smooth transition, play them as a flythrough |
| **Selection** | Facts in feet and inches; correct the class or confirm it; material, condition, notes; estimated mass and friction; crop to selection (a section box, also in ray-marched mode); route here |
| **Objects** · Review labels | Least confident first; corrections and reviews are kept per file in the browser and export as JSON or Markdown for training |
| **Objects** · MuJoCo scene | A sim-ready MJCF file: every object as a box with its material, friction and estimated mass; pallets, loads and forklifts as free bodies |

Claude in the page gets the same abilities as tools (`whats_in_view`, `route_to`, `check_fit`, `point_info`) beside the
VoxelMind geometry tools, and the current view (camera and visible objects, smallest first) and your pins in its context.

### Knowledge graph: semantics, SPARQL, reasoning and rules

The segmentation labels voxels by class; the knowledge layer (`api/app/knowledge/`) turns that into something the AI can
count, relate and reason over.

1. **Instances from the labels** (`instances.py`). Stored goods are segmented into objects: each rack load goes to the pallet
   slot nearest to it (distances scaled by bay width, level height and rack depth), and the load on a floor pallet is split
   from the pallet's deck. Voxels are relabelled, so every crate can be selected, counted and highlighted. On the sample:
   337 loads, 330 in rack slots and 7 on floor pallets; the voxels agree with the slot occupancy record in all 480 slots.
2. **A networkx graph** (`graph.py`) of objects, rack slots, systems, aisles, doors and spaces, with spatial relations worked
   out by sweep-and-prune: `storedIn`, `inSlot`, `on`, `partOf`, `connectsTo`, `hangsFrom`, `over` (with clearances),
   `adjacentTo`, `inAisle`, `accessedFrom`, `nearestDoor`, and graph analytics: walking distance to the nearest door
   (Dijkstra over the aisles) and connectivity of each MEP system.
3. **An OWL ontology** (`ontology.ttl`, OWL 2 RL, aligned with W3C BOT): the class hierarchy, properties (inverse, transitive,
   symmetric, domains and ranges), synonyms as `skos:altLabel` (a *crate*, *box* or *carton* is an `ort:Load`), and defined
   classes such as `ort:LoadedPallet ≡ Pallet ⊓ ∃supports.Load` and `ort:OccupiedSlot`.
4. **RDF and reasoning** (`rdf.py`): the graph as triples, the OWL 2 RL closure materialized (built in, or `owlrl` with
   `--owlrl` / `ORT_OWLRL=1`), Turtle out; with **rdflib** installed, SPARQL on the server (`POST /jobs/{id}/sparql`) and on
   the command line, both over the reasoned graph (so `?x a ort:Goods` matches every load, as in the page). The built-in
   subset infers nothing owlrl does not, and misses no site facts owlrl finds (`tests/test_knowledge.py`).
5. **Expert rules** (`rules.clp`, CLIPS): rack capacity, empty pallets, sprinkler clearance to storage, tall floor stacks,
   obstructions in aisles, aisle headroom, stray MEP parts. They run in CLIPS with **clipspy** installed (the maintained
   binding; PyCLIPS is Python 2 only), and otherwise in Python with the thresholds read from `rules.clp`.
6. **PostgreSQL** (`postgres.py`, with **psycopg 3** when installed, else the `psql` client): tables of objects, triples (asserted and inferred), findings and labels;
   views `ort.class_counts`, `ort.class_tree` (a recursive CTE), `ort.load_locations`, and `ort.count_of('crates')`.

```bash
cd api
python -m app.knowledge build --scene-dir ../web/public/samples/warehouse --update-scene \
    --exports ../samples/warehouse-knowledge --postgres postgresql://user:pass@localhost/db
python -m app.knowledge sql --postgres postgresql://user:pass@localhost/db "select * from ort.count_of('crates')"
python -m app.knowledge sparql --scene-dir ../samples/warehouse-knowledge \
    "SELECT ?rack (COUNT(?l) AS ?n) WHERE { ?l a ort:Load ; ort:storedIn ?rack } GROUP BY ?rack"   # needs rdflib
python -m pytest tests/ -q                            # ORT_TEST_PG=<dsn> also tests PostgreSQL (psycopg and psql)
pip install -r requirements-spatial.txt               # splat / voxel / SHACL / Oxigraph / IFC / MCP stack (see the file)
```

The API builds the same for every uploaded scan. In the page, **Knowledge graph** (left keys) lists the rule findings and
has a SPARQL console with examples. The page runs SPARQL itself over the triples: SELECT and ASK, OPTIONAL, UNION, FILTER,
[NOT] EXISTS, BIND, VALUES, property paths, GROUP BY and aggregates, in milliseconds. Claude gets `sparql_query` and
`describe_entity` and a summary of the vocabulary, and the built-in model, search and Claude all understand the synonyms.
Exports: `knowledge.ttl` and `ontology.ttl` (Protégé, GraphDB, rdflib), `knowledge.graphml` (Gephi, yEd, Neo4j).

Ideas taken from, with thanks (this project is not affiliated with any of them):

- **Pts3D-LLM** ([arXiv 2506.05689](https://arxiv.org/abs/2506.05689)): grounding language in 3-D by fusing image patches with
  the 3-D points behind them; here, rays through the view's patches to voxels and objects, and the view image sent with it.
- **Florent Poux, 3D Spatial Intelligence** ([learngeodata.eu](https://learngeodata.eu/3d-spatial-intelligence-education-mba/)) and the
  NEURONES 3D demos (Ask the Cloud, Label a Scan, Physics for Robots, Evacuation, Accessibility): an intent → plan → execute →
  verify agent loop with measured answers and evidence, query filters, human-in-the-loop labelling, materials and mass for
  simulation, exit routes and wheelchair access.
- **Prevu3D** ([prevu3d.com](https://www.prevu3d.com)): reality-twin operations such as layout planning against the as-built
  scan and guided navigation to equipment.
- **XGRIDS Lixel CyberColor** ([xgrids.com/us/lcc](https://www.xgrids.com/us/lcc)): measuring, saved views and flythroughs, and
  cropping large captures.
- **Bambu Studio** (Bambu Lab's slicer): the layer slider of its preview and exact coordinate entry, applied to voxel layers and points.

## Demo data

- Sample warehouse: `web/public/samples/warehouse/` (scene graph in metres and feet, voxel model as VXM, 600k-point scan, knowledge
  graph); rebuild with `python scripts/make_warehouse_sample.py` (needs seg3d), then the knowledge build above
- Built-in sample: `web/public/samples/demo-room.ply`
- Design-model sample: `samples/warehouse-dc.ifc`, a 400 × 250 ft IFC4 distribution centre (dock doors, office and
  mezzanine, 30 rack rows, sprinklers, HVAC, lighting, lift trucks); rebuild with `python scripts/make_warehouse_ifc.py`
  (needs ifcopenshell). Revit opens it with *Open > IFC* and saves it as `.rvt`
- Larger Gaussian smoke: Faber House Graphdeco PLY (local), e.g.  
  `Faber_House_8M/Train_Splat/point_cloud_2.ply` (~2M Gaussians — expect longer segment times / more RAM)

## MVP vs later

| In MVP | Later |
|---|---|
| Navisworks-style navigation, walk / fly, ViewCube, section | Photospheres (360° imagery) |
| Classical selectables seg (planes + graph) | Browser neural “Magic Wand” AI |
| Object list + AABB highlight + PLY export | Multi-box refine UX, rich metadata forms |
| Local API on one machine | Container deploy / WASM-in-browser seg |
| | BIM/CAD floating layers, LAS native, compressed splat formats |

## Disclaimer

This project is an independent open-source experiment. Prevu3D®, XGRIDS, Lixel, NEURONES 3D, Bambu Lab, Bambu Studio, Navisworks, Revizto and MuJoCo are trademarks of their respective owners. Capability ideas were taken from **public documentation only**; no code was copied.

## License

MIT — see [LICENSE](./LICENSE).

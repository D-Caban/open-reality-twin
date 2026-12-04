# Open Reality Twin Studio: build plan

One product that feels like **Autodesk Tandem** (digital twin, asset properties, systems), **Revizto** (section box,
hover-then-select, issues, clash), **Prevu3D** (scan to segmented objects, measure, edit), **XGrids Lixel
CyberColor / Studio Editor** (colourised points and splats, crop, clean) and **NVIDIA Omniverse** (physically based
look, simulation), with **VoxelForge-style voxel graphics** as the main view. All units imperial (ft-in, ft²).

Build it in an environment that can install packages (Open3D, npm). The chat that wrote this plan could not, so
nothing below has been started.

## Where things stand (Dec 2026)

| Piece | Repo / path | State |
|---|---|---|
| Engine `seg3d` 0.3 | `D-Caban/Segmentation_Multi-Order-RANSAC-DBSCAN` (`main`) | Format readers (`seg3d/formats.py`: E57, LAS/LAZ, PLY incl. 3DGS, PCD, PTS/XYZ, OBJ/STL/GLB, .splat/.spz), scene graph (`seg3d/scene/core.py`: up axis, floor/ceiling/walls by RANSAC, 26-connected object instances, geometric class rules, racks/levels/slots, aisles, doors), spaces and relations (`spatial.py`), 15+ deterministic tools (`tools.py`), Claude tool loop (`ask.py`), deliverables SVG/DXF/HTML (`deliver.py`), MCP server, voxel export (`render.py`), stdlib app server `seg3d serve` (`app.py`). 54 tests pass, 2 need Open3D. |
| VoxelMind page | `seg3d/web/index.html` + `tools.js` | Three.js r128 voxel viewer: exposed-face meshing, per-vertex AO, PCF shadows, ACES, section-cut height, click-to-pick by voxel ray march, upload/drag-drop, Ask panel (rules or Claude), imperial. Runs on the owner's Windows PC via `VoxelMind.bat`. |
| Open Reality Twin | `D-Caban/open-reality-twin` (`main`) | FastAPI `api/app/main.py` (upload any format, background segment jobs, `/jobs/{id}/scene`, `/ask`, deliverables, preview.ply) + React/Vite/R3F web (`web/src`: PLY/Gaussian viewer, selectables, Ask panel). Web build never run since the last change: run `npm ci && npm run build` first. |

Known limits to fix along the way: class labels are hand rules tuned for warehouses and simple rooms; flat
surfaces speckle on sparse scans; no MEP detection; no hover state; picking is CPU ray marching.

## Architecture (target)

```
seg3d (Python engine)            Open Reality Twin API (FastAPI)          Studio web (React + R3F)
formats -> scene graph -> MEP -> jobs, uploads, scene/voxels/points   ->  viewer, panels, tools
clash/clearance -> simulation      issues store, streams, ask relay        (VoxelMind page = proving ground)
```

* `seg3d` stays framework-free and owns every number (geometry, measurement, clash). The UI never measures.
* The API is the only server. `seg3d serve` stays as the zero-dependency local mode with the same endpoints.
* **Stage 1** proves each feature in the VoxelMind page (fast to iterate, already runs on the owner's PC).
  **Stage 2** ports the finished UI into the React app as the product. Keep one JSON contract for both.

## Stage 1: engine + VoxelMind

### 1. MEP segmentation (seg3d)
* **Sample data**: add MEP to `seg3d/scene/synth.py` with ground truth: sprinkler main (4 in) and branch lines
  (1¼ in) with pendent heads every 10–12 ft, rectangular supply duct (24×16 in) with round drops, return duct,
  12 in cable trays, ¾ in conduit, high-bay linear lights in rows, a plumbing riser. Also a sample office/plant room.
* **Detection** (`seg3d/scene/mep.py`): points in the overhead band (above storage tops, below the ceiling, not
  wall/column/ceiling) -> voxel components -> split by PCA into straight runs -> per run, cross-section in the
  plane normal to the axis: circle RANSAC (Open3D or numpy) -> pipe with diameter; rectangle fit -> duct W×H;
  wide, shallow, open-top -> cable tray; compact repeated boxes in rows -> light fixtures. Elbows/tees from run
  endpoints meeting. Use Open3D cylinder/plane primitives when installed, numpy fallbacks otherwise.
* **Systems**: connect runs whose endpoints meet (graph), then classify the connected system: small pipes with
  head pattern -> Fire protection (sprinkler); rectangular/large round ducts -> HVAC supply/return; trays and
  conduit -> Electrical; fixtures -> Lighting; other pipes -> Plumbing/process. Confidence on every label.
* **Scene graph additions**: `systems[]` (id, type, colour, members, length by size), MEP objects with
  size/diameter, length, bottom-of-pipe/duct elevation, slope, start/end, `connects_to`, `serves`, `supported_by`.
* **Validation**: per-system recall/precision and size error against synthetic ground truth, shown in the
  Validation tab; tests in `tests/test_mep.py`.

### 2. Clash and clearance (Revizto)
* Hard clashes: MEP vs structure/racks/doors (voxel overlap). Soft clearance: sprinkler deflector to top of
  storage ≥ 18 in (NFPA 13), duct/pipe headroom over aisles vs forklift mast height, door head vs MEP.
* Each clash becomes an issue candidate with the two objects, location, clearance shortfall (ft-in).
* Tools: `list_systems`, `get_system`, `find_clashes`, `clearance_between`, `trace_system` (upstream/downstream).

### 3. Viewer experience
* **Hover glow then select**: GPU picking (render object-id buffer), hovered object gets an animated
  outline/emissive glow; click keeps it highlighted (different colour) and opens the properties panel; Ctrl-click
  multi-select; Esc clears. Hover must stay at 60 fps on 1 M voxels.
* **Properties panel** (Tandem style): Identity (id, class, system, confidence), Geometry (size, length,
  diameter), Location (space, elevations BOP/TOS, grid position), Relationships (connects to, serves, on top of,
  blocks), Source (scan, points, method). Copy as JSON.
* **Model browser** (left): Architecture, Structure, Storage, Equipment, MEP systems → runs → elements; search;
  eye toggle, isolate, X-ray others, colour swatches.
* **Section box** (Revizto): six draggable face handles, plus single section planes; section fill colour where
  cut; toggle on/off; fit box to selection.
* **Measure**: point-to-point, vertical clearance, area; snaps to voxel faces; ft-in labels.
* **Colour modes** (Lixel CyberColor): realistic (scan RGB), by class, by system (Revizto palette: fire red,
  HVAC supply blue, return green, electrical orange, lighting yellow, plumbing purple), elevation ramp,
  intensity, confidence.
* **Render modes**: VoxelForge voxels (default), points/splats (Lixel: colourised points from a thinned
  `points.bin`), X-ray, orthographic plan. Crop/clean tools for points (Lixel Studio): box crop, delete selection,
  export cleaned PLY/E57.
* **Issues** (Revizto): pin to an object or point, title, status, priority, assignee, saved viewpoint; stored by
  the API; list + filters; open an issue flies to its viewpoint; clashes create issues in one click.
* **Viewpoints**: saved cameras, plan/3D toggle, compass, fit-to-selection, keyboard shortcuts (H hide, I
  isolate, X x-ray, S section box, M measure, F fit).
* **Ask panel**: keep; add MEP and clash tools; answers highlight what they reference.
* **Performance**: meshing in a Web Worker per chunk (32³), instanced or merged chunk meshes, LOD by distance,
  progressive load; target < 3 s to first frame for 1 M voxels.

### 4. Omniverse-style graphics and simulation
* Look: PBR materials per class (metal racks, galvanised duct, painted pipe, concrete), image-based lighting
  (HDRI), SSAO + baked voxel AO, soft shadows, bloom only for selection glow, tone mapping, optional
  path-traced still export.
* Simulation (deterministic, from the scene graph): forklift route playback along `plan_route` with clearance
  envelope; sprinkler coverage discs (area per head) and gaps; egress walk paths and distances; light-level
  estimate from fixtures (inverse-square, no occlusion first); change detection between two scans of the same
  site (voxel diff: added/removed/moved), timeline scrubber.

## Stage 2: port to the React product
* Libraries: three (latest), @react-three/fiber + drei (Bvh, Outlines/Selection + EffectComposer Outline for
  glow, TransformControls for the section box), postprocessing (SSAO, bloom), zustand for state, react-window
  for large trees.
* Components: `StudioViewer`, `VoxelLayer` (worker meshing), `PointLayer`, `SelectionGlow`, `SectionBox`,
  `MeasureTool`, `ModelBrowser`, `PropertiesPanel`, `IssuesPanel`, `AskPanel`, `Timeline`.
* API contract: `GET /jobs/{id}/scene.json|voxels.json|points.bin`, `POST/GET /issues`, `POST /ask`, plus the
  stage 1 tools as REST endpoints. Same JSON as the VoxelMind page.
* Tests: pytest (engine, with Open3D), vitest (stores, tools), Playwright (hover glow, select, section box,
  measure, issue pin) with screenshots; `npm run build` clean; Vercel preview per PR.

## Order of work
1. Environment: Python 3.11 + `pip install -e ".[dev,formats]"` (Open3D included); `npm ci` in `web/`;
   run both test suites and `npm run build` to get a green baseline.
2. MEP sample data + detection + systems + tests.
3. Clash/clearance + tools + issues API.
4. VoxelMind: GPU picking with hover glow, properties panel, model browser, section box, measure, colour and
   render modes, issues, viewpoints.
5. Graphics pass (PBR, IBL, SSAO, worker meshing) and simulations.
6. Port to React (stage 2), Playwright tests, Vercel preview.
7. Each step: its own PR, screenshots in the PR, owner reviews and merges.

## Acceptance checks
* Sample warehouse: every MEP system found with correct type; pipe diameters within ½ in; duct sizes within 2 in.
* Hover a sprinkler branch: it glows within one frame; click: stays highlighted, panel shows diameter, length,
  elevation, system, connected heads.
* Section box cuts voxels and points; dragging a face updates live.
* Clash list flags the planted sprinkler-to-storage clearance violations and nothing else.
* Same scene opens identically in the VoxelMind page and the React app.

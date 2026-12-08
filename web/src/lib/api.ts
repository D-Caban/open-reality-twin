/**
 * The API: VITE_API_URL when set; the Vite dev / preview servers talk to a local API on :8787; a build
 * served by the API itself (one app) uses its own origin.
 */
import type { VoxelPayload } from '../viewer/VoxelModel'
import { decodeVxm, vxmSupported } from './vxm'

const devPorts = ['5173', '4173']
const API_BASE: string = import.meta.env.VITE_API_URL ??
  (typeof window !== 'undefined' && !devPorts.includes(window.location.port) && window.location.protocol.startsWith('http')
    ? window.location.origin
    : 'http://127.0.0.1:8787')

/**
 * fetch for one job's URLs. When the API runs on several instances without shared job storage, a request can
 * reach an instance that has never seen the job (404): retry a few times, since the next request may reach the
 * one that has it, then let the caller report the API's explanation.
 */
async function jobFetch(url: string, init?: RequestInit): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, init)
    if (res.status !== 404 || attempt >= 5) return res
    const text = await res.clone().text()
    if (!text.includes('Unknown job_id')) return res
    await new Promise((r) => setTimeout(r, 600 * (attempt + 1)))
  }
}

export type SegObject = {
  id: string
  kind: string
  label: string
  shape?: string
  aabb: { min: number[]; max: number[] }
  centroid: number[]
  point_count: number
  path: string
}

export type SceneSummary = {
  counts: Record<string, number>
  doors: number
  aisles: number
  envelope: { floor_z: number; ceiling_z: number; clear_height: number; footprint: number[]; walls: number }
  pipeline?: string
}

export type SegmentResult = {
  job_id: string
  status: string
  is_gaussian?: boolean
  working_points?: number
  object_count?: number
  structure_count?: number
  selectable_count?: number
  up_axis?: { up: number[]; source: string } | null
  objects: SegObject[]
  overview?: string | null
  /** VoxelMind scene graph summary (null if it could not be built) */
  scene?: SceneSummary | null
  scene_error?: string | null
}

type JobMeta = {
  job_id: string
  status: 'uploaded' | 'queued' | 'running' | 'segmented' | 'failed'
  stage?: string | null
  error?: string | null
  result?: SegmentResult
}

export type Box = { min: number[]; max: number[]; id?: string }

/** Highlights are in the scan's original coordinates (orient them like SegObjects). */
export type AskHighlight = {
  space_ids?: string[]
  door_ids?: string[]
  object_ids: string[]
  part_ids: string[]
  boxes: Box[]
  markers: number[][]
  areas: Box[]
}

export type AskResult = {
  answer: string
  mode: 'claude' | 'rules'
  model?: string
  tools: string[]
  fallback_reason?: string
  highlight: AskHighlight
  trace?: { tool: string; args?: Record<string, unknown>; ok: boolean }[]
}

export type ChatTurn = { role: 'user' | 'assistant'; content: string }

async function okJson<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let msg = await res.text()
    try { msg = JSON.parse(msg).detail ?? msg } catch { /* plain text */ }
    throw new Error(msg)
  }
  return res.json()
}

/** One request carries up to this much; bigger scans go up in pieces (hosts such as Vercel cap a request at 4.5 MB). */
const CHUNK = 4_000_000

export async function uploadPly(
  file: File,
  onProgress?: (sent: number, total: number) => void,
  kind: 'scan' | 'model' = 'scan',
): Promise<{ job_id: string; filename: string; bytes: number }> {
  if (file.size <= CHUNK && kind === 'scan') {
    const body = new FormData()
    body.append('file', file)
    const meta = await okJson<{ job_id: string; filename: string; bytes: number }>(await fetch(`${API_BASE}/jobs`, { method: 'POST', body }))
    onProgress?.(file.size, file.size)
    return meta
  }
  const start = await okJson<{ job_id: string }>(await fetch(`${API_BASE}/jobs/upload`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ filename: file.name, bytes: file.size, kind }),
  }))
  for (let offset = 0; offset < file.size; offset += CHUNK) {
    const piece = file.slice(offset, Math.min(offset + CHUNK, file.size))
    for (let attempt = 0; ; attempt++) {
      const res = await jobFetch(`${API_BASE}/jobs/${start.job_id}/chunk?offset=${offset}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: piece,
      })
      if (res.ok) break
      if (attempt >= 2 || res.status < 500) await okJson(res)
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)))
    }
    onProgress?.(Math.min(offset + CHUNK, file.size), file.size)
  }
  return okJson(await jobFetch(`${API_BASE}/jobs/${start.job_id}/upload/finish`, { method: 'POST' }))
}

/** Upload as a point PLY the viewer can draw (the API converts E57, LAS/LAZ, meshes and splats). */
export async function fetchPreviewPly(jobId: string): Promise<ArrayBuffer> {
  const res = await jobFetch(`${API_BASE}/jobs/${jobId}/preview.ply`)
  if (!res.ok) {
    let msg = await res.text()
    try { msg = JSON.parse(msg).detail ?? msg } catch { /* plain text */ }
    throw new Error(msg)
  }
  return res.arrayBuffer()
}

/** Formats the upload accepts (point clouds, meshes, Gaussian splats). */
export const UPLOAD_ACCEPT = '.e57,.las,.laz,.ply,.pcd,.xyz,.pts,.txt,.csv,.obj,.stl,.glb,.gltf,.splat,.spz,.ksplat,.sog'

export async function segmentJob(
  jobId: string,
  opts?: Partial<{
    max_planes: number
    plane_dist: number
    min_object_points: number
    max_objects: number
    method: string
    up_axis: string
  }>,
  onStage?: (stage: string) => void,
): Promise<SegmentResult> {
  // `wait=true` keeps this request open until the job ends: on hosts that pause an instance once it has no
  // open request (Vercel), that is what keeps the work running. Progress comes from polling alongside it.
  let failed: string | null = null
  const run = jobFetch(`${API_BASE}/jobs/${jobId}/segment?wait=true`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ job_id: jobId, ...opts }),
  }).then(async (res) => {
    if (!res.ok && res.status < 500) failed = await res.text() // refused (bad job, engine missing)
  }).catch(() => { /* a dropped long request is fine: the status poll decides */ })
  void run
  for (;;) {
    if (failed) throw new Error(failed)
    await new Promise((r) => setTimeout(r, 1500))
    const poll = await jobFetch(`${API_BASE}/jobs/${jobId}`)
    if (!poll.ok) await okJson(poll)
    const meta: JobMeta = await poll.json()
    if (meta.status === 'failed') throw new Error(meta.error ?? 'Segmentation failed')
    if (meta.status === 'segmented' && meta.result) return meta.result
    onStage?.(meta.stage ? `${meta.stage.charAt(0).toUpperCase()}${meta.stage.slice(1)}…` : 'Working…')
  }
}

export async function askScene(jobId: string, question: string, history: ChatTurn[] = []): Promise<AskResult> {
  const res = await jobFetch(`${API_BASE}/jobs/${jobId}/ask`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question, history: history.slice(-8), units: 'imperial' }),
  })
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}

export type DocumentName = 'floorplan.svg' | 'floorplan.dxf' | 'report.html' | 'scene.usda' | 'scene.usdc' | 'scene.graphml' | 'objects.zip' | 'splat.spz' | 'voxel-graph.npz'

export function deliverableUrl(jobId: string, name: DocumentName): string {
  return `${API_BASE}/jobs/${jobId}/deliverables/${name}`
}

/** What a job can hand over: documents (feet) and every scene-graph object as a PLY in the scan's own coordinates. */
export type Deliverables = {
  documents: DocumentName[]
  objects: Record<string, { file: string; points: number; class: string }>
  units: string
}

export async function listDeliverables(jobId: string): Promise<Deliverables> {
  const res = await jobFetch(`${API_BASE}/jobs/${jobId}/deliverables`)
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}

export function objectDownloadUrl(jobId: string, relPath: string): string {
  return `${API_BASE}/jobs/${jobId}/files/${relPath}`
}

/** What the engine computes on (seg3d.accel): an NVIDIA GPU through CuPy (CUDA-X), or the CPU and why. */
export type GpuInfo = {
  backend: 'cuda' | 'cpu' | 'checking'
  device?: string | null
  memory_gb?: number | null
  library?: string | null
  nvidia_gpu?: { name: string; memory_gb: number; driver: string } | null
  reason?: string | null
  note?: string
}

export async function health(): Promise<{ ok: boolean; seg3d: boolean; voxelmind?: boolean; claude?: boolean; gpu?: GpuInfo }> {
  const res = await fetch(`${API_BASE}/health`, { signal: AbortSignal.timeout(5000) })
  if (!res.ok) throw new Error('API unreachable')
  return res.json()
}

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let msg = await res.text()
    try { msg = JSON.parse(msg).detail ?? msg } catch { /* plain text */ }
    throw new Error(msg)
  }
  return res.json() as Promise<T>
}

/** Full VoxelMind scene graph (metric, Z-up scene frame) of a segmented job. */
export async function fetchScene<T>(jobId: string, units: 'm' | 'ft' = 'm'): Promise<T> {
  return json<T>(await jobFetch(`${API_BASE}/jobs/${jobId}/scene${units === 'ft' ? '?units=ft' : ''}`))
}

/** Voxel model built with the scene graph: the compact VXM file, or voxels.json from an API without it. */
export async function fetchVoxels(jobId: string): Promise<VoxelPayload> {
  return loadVoxels(`${API_BASE}/jobs/${jobId}`, jobFetch)
}

/** dir/voxels.vxm, falling back to dir/voxels.json (an older API or sample, or a browser without
 *  DecompressionStream). */
export async function loadVoxels(dir: string, get: (url: string) => Promise<Response> = fetch): Promise<VoxelPayload> {
  if (vxmSupported()) {
    const res = await get(`${dir}/voxels.vxm`)
    if (res.ok) return decodeVxm(await res.arrayBuffer())
    if (res.status !== 404) await json(res) // throws the API's message (e.g. 409: not segmented yet)
  }
  return json<VoxelPayload>(await get(`${dir}/voxels.json`))
}

/** The voxel model as a graph for GNN training (PyTorch Geometric layout, .npz). */
export function voxelGraphUrl(jobId: string, connectivity: 6 | 18 | 26 = 6, levels = 0): string {
  return `${API_BASE}/jobs/${jobId}/voxel-graph.npz?connectivity=${connectivity}&levels=${levels}`
}

/** KPIs of a simulated day (seg3d.scene.ops) */
export type OpsKpis = {
  strategy: 'optimized' | 'baseline'; forklifts: number; dock_doors: number; trucks: number
  pallets_planned: number; pallets_moved: number; pallets_missed: number
  missed_late: number; missed_no_stock: number; missed_no_space: number; trucks_fully_served: number
  travel_km_empty: number; travel_km_loaded: number; travel_m_per_pallet: number; mean_task_min: number
  utilization: number; unreachable_racks: string[]
}
export type OpsBottlenecks = {
  aisle_meetings_s: { where: string; seconds: number }[]
  busiest_aisles_s: { aisle: string; seconds: number }[]
  doors_with_missed_pallets: { door: string; pallets_missed: number; trailers: number; kinds: string[] }[]
  narrow_aisles: { aisle: string; effective_width_m: number; obstructions: string[] }[]
  unreachable_racks: string[]
  note: string
}
type Key = { t: number; x: number; y: number; h: number; z: number; load: boolean }
/** The engine's day of dock operations: times in ms from local midnight, doors by scene id. */
export type EngineOpsDay = {
  trucks: { door_id: string; arrive: number; kind: 'inbound' | 'outbound'; pallets: number; colour: number; missed: number }[]
  tasks: { forklift: number; kind: 'putaway' | 'pick'; slot: number; door_id: string; t0: number; t1: number; keys: Key[] }[]
  filled: { slot: number; from: number; to: number | null }[]
  kpis: OpsKpis
  compare: OpsKpis
  bottlenecks: OpsBottlenecks
}

/** A simulated day of dock operations planned by the engine on the scanned floor (routes around what the scan
 *  found, optimized dispatch and slotting), with the simple rules' KPIs to compare. */
export async function fetchOpsPlan(jobId: string, forklifts?: number): Promise<EngineOpsDay> {
  const q = forklifts ? `?forklifts=${forklifts}` : ''
  return json(await jobFetch(`${API_BASE}/jobs/${jobId}/ops/plan${q}`, { signal: AbortSignal.timeout(120_000) }))
}

/** Start a job from a scene graph the viewer already has (Q&A and deliverables without a scan upload). */
export async function importScene(scene: unknown, name: string): Promise<{ job_id: string }> {
  return json(await fetch(`${API_BASE}/jobs/from-scene`, {
    method: 'POST',
    signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scene, name }),
  }))
}

/** The job's knowledge graph (knowledge.json), or null when the server has none. */
export async function fetchKnowledge<T>(jobId: string): Promise<T | null> {
  try {
    const r = await jobFetch(`${API_BASE}/jobs/${jobId}/knowledge.json`)
    return r.ok ? ((await r.json()) as T) : null
  } catch {
    return null
  }
}

// ------------------------------------------------------------------ appended models (BIM / CAD / meshes)
/** Model files the API reads: open formats natively; Revit, Navisworks, DWG & co. through Autodesk when set up. */
export const MODEL_ACCEPT = [
  '.ifc', '.ifczip', '.dxf', '.step', '.stp', '.iges', '.igs', '.3dm', '.fbx', '.dae', '.3ds', '.blend', '.obj', '.stl',
  '.glb', '.gltf', '.3mf', '.x3d', '.off', '.ply',
  '.rvt', '.rfa', '.nwd', '.nwc', '.dwg', '.dgn', '.skp', '.ipt', '.iam', '.f3d', '.sldprt', '.sldasm', '.catpart', '.catproduct',
].join(',')
/** extensions that are only ever models (a drop of one of these appends it to the open scan) */
export const MODEL_ONLY = MODEL_ACCEPT.split(',').filter((e) => !['.obj', '.stl', '.glb', '.gltf', '.ply'].includes(e))

export type ModelFormats = { native: string[]; autodesk: string[]; autodesk_enabled: boolean; names: Record<string, string>; units: string[]; generate_enabled?: boolean; generate_provider?: 'fal' | 'huggingface' | null }

export async function modelFormats(): Promise<ModelFormats> {
  return okJson(await fetch(`${API_BASE}/models/formats`, { signal: AbortSignal.timeout(8000) }))
}

type ModelMeta = { job_id: string; status: string; stage?: string | null; error?: string | null }

/** Upload a model and convert it on the API (glTF + element data); returns the model's job id. */
export async function convertModel(
  file: File,
  opts: { unit?: string | null; onStage?: (stage: string) => void } = {},
): Promise<string> {
  const meta = await uploadPly(file, (sent, total) => opts.onStage?.(`Uploading ${file.name}: ${(sent / 1048576).toFixed(1)} of ${(total / 1048576).toFixed(1)} MB…`), 'model')
  await runConvert(meta.job_id, opts.unit ?? null, opts.onStage)
  return meta.job_id
}

export async function runConvert(jobId: string, unit: string | null, onStage?: (stage: string) => void): Promise<void> {
  let failed: string | null = null
  // the open request keeps the instance working (see segmentJob); progress comes from polling
  void jobFetch(`${API_BASE}/jobs/${jobId}/convert?wait=true`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ unit }),
  }).then(async (res) => { if (!res.ok && res.status < 500) failed = await res.text() }).catch(() => { /* the poll decides */ })
  for (;;) {
    if (failed) {
      let msg: string = failed
      try { msg = JSON.parse(msg).detail ?? msg } catch { /* plain text */ }
      throw new Error(msg)
    }
    await new Promise((r) => setTimeout(r, 1200))
    const poll = await jobFetch(`${API_BASE}/jobs/${jobId}`)
    if (!poll.ok) await okJson(poll)
    const meta: ModelMeta = await poll.json()
    if (meta.status === 'failed') throw new Error(meta.error ?? 'Could not read the model')
    if (meta.status === 'converted') return
    onStage?.(meta.stage ? `${meta.stage.charAt(0).toUpperCase()}${meta.stage.slice(1)}…` : 'Reading the model…')
  }
}

export async function fetchModel<T>(jobId: string): Promise<{ glb: ArrayBuffer; info: T }> {
  const [g, j] = await Promise.all([jobFetch(`${API_BASE}/jobs/${jobId}/model.glb`), jobFetch(`${API_BASE}/jobs/${jobId}/model.json`)])
  if (!g.ok) throw new Error(await g.text())
  return { glb: await g.arrayBuffer(), info: await okJson<T>(j) }
}

export type AttachedModel = { job_id: string; name: string; placement: Record<string, unknown> }

export async function getAttached(jobId: string): Promise<AttachedModel[]> {
  const r = await jobFetch(`${API_BASE}/jobs/${jobId}/models`)
  if (!r.ok) return []
  return ((await r.json()) as { models: AttachedModel[] }).models ?? []
}

export async function putAttached(jobId: string, models: AttachedModel[]): Promise<void> {
  await jobFetch(`${API_BASE}/jobs/${jobId}/models`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ models }),
  })
}

/** a text prompt or a photo becomes a textured 3-D model (fal on the API); returns the model's job id */
export async function generateModel(
  body: { prompt?: string; image?: string; quality: 'fast' | 'detail'; height_ft?: number; name?: string },
  onStage?: (stage: string) => void,
): Promise<string> {
  const jobId = [...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, '0')).join('')
  let failed: string | null = null
  // ?wait=true keeps the instance doing the work alive; progress comes from polling the job
  void fetch(`${API_BASE}/models/generate?wait=true`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, job_id: jobId }),
  }).then(async (res) => {
    if (!res.ok && res.status < 500) { const t = await res.text(); try { failed = JSON.parse(t).detail ?? t } catch { failed = t } }
  }).catch(() => { /* the poll decides */ })
  for (let i = 0; ; i++) {
    await new Promise((r) => setTimeout(r, i < 3 ? 1000 : 2500))
    if (failed) throw new Error(failed)
    const poll = await fetch(`${API_BASE}/jobs/${jobId}`)
    if (poll.status === 404 && i < 20) continue // the job is being created
    if (!poll.ok) await okJson(poll)
    const meta: { status: string; stage?: string | null; error?: string | null } = await poll.json()
    if (meta.status === 'failed') throw new Error(meta.error ?? 'Generation failed')
    if (meta.status === 'converted') return jobId
    onStage?.(meta.stage ? `${meta.stage.charAt(0).toUpperCase()}${meta.stage.slice(1)}…` : 'Generating…')
  }
}

/** a photo as a JPEG data URL, longest side at most `max` px (fits the API's request limit) */
export async function photoDataUrl(file: File, max = 1280): Promise<string> {
  const bmp = await createImageBitmap(file)
  const k = Math.min(1, max / Math.max(bmp.width, bmp.height))
  const c = document.createElement('canvas')
  c.width = Math.round(bmp.width * k)
  c.height = Math.round(bmp.height * k)
  c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height)
  return c.toDataURL('image/jpeg', 0.9)
}

export type SiemensDatasheet = { article: string; title: string; url: string; pdf?: string | null; rows: string[][]; source: string }

/** a Siemens article's technical datasheet, through the API (Siemens MCP Server) */
export async function siemensDatasheet(article: string): Promise<SiemensDatasheet> {
  return okJson(await fetch(`${API_BASE}/siemens/datasheet/${encodeURIComponent(article)}`, { signal: AbortSignal.timeout(60000) }))
}

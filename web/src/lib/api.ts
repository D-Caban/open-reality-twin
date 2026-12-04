/**
 * The API: VITE_API_URL when set; the Vite dev / preview servers talk to a local API on :8787; a build
 * served by the API itself (one app) uses its own origin.
 */
const devPorts = ['5173', '4173']
const API_BASE: string = import.meta.env.VITE_API_URL ??
  (typeof window !== 'undefined' && !devPorts.includes(window.location.port) && window.location.protocol.startsWith('http')
    ? window.location.origin
    : 'http://127.0.0.1:8787')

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
): Promise<{ job_id: string; filename: string; bytes: number }> {
  if (file.size <= CHUNK) {
    const body = new FormData()
    body.append('file', file)
    const meta = await okJson<{ job_id: string; filename: string; bytes: number }>(await fetch(`${API_BASE}/jobs`, { method: 'POST', body }))
    onProgress?.(file.size, file.size)
    return meta
  }
  const start = await okJson<{ job_id: string }>(await fetch(`${API_BASE}/jobs/upload`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ filename: file.name, bytes: file.size }),
  }))
  for (let offset = 0; offset < file.size; offset += CHUNK) {
    const piece = file.slice(offset, Math.min(offset + CHUNK, file.size))
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`${API_BASE}/jobs/${start.job_id}/chunk?offset=${offset}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: piece,
      })
      if (res.ok) break
      if (attempt >= 2 || res.status < 500) await okJson(res)
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)))
    }
    onProgress?.(Math.min(offset + CHUNK, file.size), file.size)
  }
  return okJson(await fetch(`${API_BASE}/jobs/${start.job_id}/upload/finish`, { method: 'POST' }))
}

/** Upload as a point PLY the viewer can draw (the API converts E57, LAS/LAZ, meshes and splats). */
export async function fetchPreviewPly(jobId: string): Promise<ArrayBuffer> {
  const res = await fetch(`${API_BASE}/jobs/${jobId}/preview.ply`)
  if (!res.ok) {
    let msg = await res.text()
    try { msg = JSON.parse(msg).detail ?? msg } catch { /* plain text */ }
    throw new Error(msg)
  }
  return res.arrayBuffer()
}

/** Formats the upload accepts (point clouds, meshes, Gaussian splats). */
export const UPLOAD_ACCEPT = '.e57,.las,.laz,.ply,.pcd,.xyz,.pts,.txt,.csv,.obj,.stl,.glb,.gltf,.splat,.spz'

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
  const run = fetch(`${API_BASE}/jobs/${jobId}/segment?wait=true`, {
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
    const poll = await fetch(`${API_BASE}/jobs/${jobId}`)
    if (!poll.ok) throw new Error(await poll.text())
    const meta: JobMeta = await poll.json()
    if (meta.status === 'failed') throw new Error(meta.error ?? 'Segmentation failed')
    if (meta.status === 'segmented' && meta.result) return meta.result
    onStage?.(meta.stage ? `${meta.stage.charAt(0).toUpperCase()}${meta.stage.slice(1)}…` : 'Working…')
  }
}

export async function askScene(jobId: string, question: string, history: ChatTurn[] = []): Promise<AskResult> {
  const res = await fetch(`${API_BASE}/jobs/${jobId}/ask`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question, history: history.slice(-8), units: 'imperial' }),
  })
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}

export type DocumentName = 'floorplan.svg' | 'floorplan.dxf' | 'report.html' | 'scene.usda' | 'scene.graphml' | 'objects.zip'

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
  const res = await fetch(`${API_BASE}/jobs/${jobId}/deliverables`)
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}

export function objectDownloadUrl(jobId: string, relPath: string): string {
  return `${API_BASE}/jobs/${jobId}/files/${relPath}`
}

export async function health(): Promise<{ ok: boolean; seg3d: boolean; voxelmind?: boolean; claude?: boolean }> {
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
  return json<T>(await fetch(`${API_BASE}/jobs/${jobId}/scene${units === 'ft' ? '?units=ft' : ''}`))
}

/** Voxel model built with the scene graph. */
export async function fetchVoxels<T>(jobId: string): Promise<T> {
  return json<T>(await fetch(`${API_BASE}/jobs/${jobId}/voxels.json`))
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
    const r = await fetch(`${API_BASE}/jobs/${jobId}/knowledge.json`)
    return r.ok ? ((await r.json()) as T) : null
  } catch {
    return null
  }
}

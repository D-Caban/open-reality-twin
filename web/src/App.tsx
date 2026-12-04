import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import * as THREE from 'three'
import { SceneViewer, type Pick } from './components/SceneViewer'
import {
  askScene,
  deliverableUrl,
  fetchPreviewPly,
  fetchScene,
  fetchVoxels,
  health,
  importScene,
  objectDownloadUrl,
  segmentJob,
  uploadPly,
  UPLOAD_ACCEPT,
  type AskResult,
  type ChatTurn,
  type SegObject,
  type SegmentResult,
} from './lib/api'
import { orientSegObject, remapName } from './lib/orient'
import { buildPointObjectIndex } from './lib/pick'
import { loadPly, type PlyCloud } from './lib/ply'
import { feet, ftIn, M_PER_FT, sqft } from './lib/units'
import {
  CLASS_COLOURS,
  remapMatrix,
  sceneObjectBoxes,
  sceneToWorld,
  VoxelModel,
  type ColourMode,
  type RenderMode,
  type SceneDoc,
  type VoxelPayload,
} from './viewer/VoxelModel'

type Mode = 'landing' | 'app'

const ASK_SUGGESTIONS = [
  'What is in this scan?',
  'What is the lowest thing hanging over the aisles?',
  'How much sprinkler pipe is there, by size?',
  'How full are the racks, level by level?',
  'Can a 5 ft wide reach truck use every aisle right now?',
  'Which ducts run over rack R2?',
  'Find open floor for a 13 x 10 ft staging area',
  'Are all doors wide enough for a wheelchair?',
]

// relative to the app's base, so a build served from a sub-path (or as static files) finds its samples
const BASE = import.meta.env.BASE_URL
const SAMPLE = `${BASE}samples/warehouse`

const boxOf = (o: SegObject) => new THREE.Box3(new THREE.Vector3(...o.aabb.min), new THREE.Vector3(...o.aabb.max))

export default function App() {
  const [mode, setMode] = useState<Mode>('landing')
  const [cloud, setCloud] = useState<PlyCloud | null>(null)
  const [fileName, setFileName] = useState<string | null>(null)
  const [jobId, setJobId] = useState<string | null>(null)
  const [result, setResult] = useState<SegmentResult | null>(null)
  const [selected, setSelected] = useState<SegObject | null>(null)
  const [sceneDoc, setSceneDoc] = useState<SceneDoc | null>(null)
  const [voxPayload, setVoxPayload] = useState<VoxelPayload | null>(null)
  const [selectedScene, setSelectedScene] = useState<number[]>([])
  const [classFilter, setClassFilter] = useState<string>('all')
  const [busy, setBusy] = useState<string | null>(null)
  const [segProgress, setSegProgress] = useState<{ active: boolean; stage: string; percent: number | null }>({ active: false, stage: '', percent: null })
  const [error, setError] = useState<string | null>(null)
  const [apiOk, setApiOk] = useState<boolean | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const [showPoints, setShowPoints] = useState(true)
  const [showModel, setShowModel] = useState(true)
  const [colourMode, setColourMode] = useState<ColourMode>('materials')
  const [edges, setEdges] = useState(true)
  const [sky, setSky] = useState(true)
  const [renderMode, setRenderMode] = useState<RenderMode>(() => (new URLSearchParams(window.location.search).get('render') === 'raymarch' ? 'raymarch' : 'raster'))
  const [shadows, setShadows] = useState(() => new URLSearchParams(window.location.search).get('quality') !== 'low')
  const [section, setSection] = useState<{ on: boolean; min: number; max: number }>({ on: false, min: 0, max: 1 })
  const [question, setQuestion] = useState('')
  const [asking, setAsking] = useState(false)
  const [askLog, setAskLog] = useState<{ q: string; res: AskResult }[]>([])
  const [highlight, setHighlight] = useState<AskResult['highlight'] | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const objectListRef = useRef<HTMLUListElement>(null)

  useEffect(() => {
    health().then((h) => setApiOk(h.ok && h.seg3d)).catch(() => setApiOk(false))
  }, [])

  // ------------------------------------------------------------------ frames
  // scene frame (Z-up metres) -> scan frame -> viewer world (Y-up)
  const sceneMatrix = useMemo(
    () => sceneToWorld(cloud?.orient ?? null, voxPayload?.frame?.rotation_to_zup ?? sceneDoc?.frame?.rotation_to_zup),
    [cloud, voxPayload, sceneDoc],
  )
  const scanMatrix = useMemo(() => remapMatrix(cloud?.orient ?? null), [cloud])

  // ?voxels=faces draws the old way (one quad per voxel face), for comparison
  const forceFaces = useMemo(() => new URLSearchParams(window.location.search).get('voxels') === 'faces', [])
  const voxels = useMemo(() => (voxPayload ? new VoxelModel(voxPayload, sceneMatrix, { forceFaces }) : null), [voxPayload, sceneMatrix, forceFaces])
  useEffect(() => () => voxels?.dispose(), [voxels])

  const sceneBoxes = useMemo(() => (sceneDoc ? sceneObjectBoxes(sceneDoc, sceneMatrix) : []), [sceneDoc, sceneMatrix])
  const sceneUnit = sceneDoc?.meta?.units === 'ft' ? M_PER_FT : 1
  const floorY = useMemo(() => {
    if (voxels) return voxels.bounds().min.y
    if (cloud) return cloud.bbox.min[1]
    return 0
  }, [voxels, cloud])
  const topY = useMemo(() => {
    let t = floorY + 1
    if (voxels) t = Math.max(t, voxels.bounds().max.y)
    if (cloud) t = Math.max(t, cloud.bbox.max[1])
    return t
  }, [voxels, cloud, floorY])
  useEffect(() => { setSection((s) => ({ ...s, min: floorY, max: topY })) }, [floorY, topY])

  const objects = useMemo(() => {
    const raw = result?.objects ?? []
    if (!cloud?.orient || !raw.length) return raw
    return raw.map((o) => orientSegObject(o, cloud.orient))
  }, [result, cloud])

  const pointObjectIndex = useMemo(() => (cloud && objects.length ? buildPointObjectIndex(cloud, objects) : null), [cloud, objects])

  // Answer highlights arrive in the scan's frame
  const orientedHighlight = useMemo(() => {
    if (!highlight) return { boxes: [] as THREE.Box3[], markers: [] as THREE.Vector3[] }
    return {
      boxes: [...highlight.boxes, ...highlight.areas].map((b) =>
        new THREE.Box3(new THREE.Vector3(...b.min), new THREE.Vector3(...b.max)).applyMatrix4(scanMatrix)),
      markers: highlight.markers.map((p) => new THREE.Vector3(p[0], p[1], p[2]).applyMatrix4(scanMatrix)),
    }
  }, [highlight, scanMatrix])

  const sceneIndex = useMemo(() => new Map((sceneDoc?.objects ?? []).map((o, k) => [o.id, k])), [sceneDoc])
  const systemColours = useMemo(() => new Map((sceneDoc?.systems ?? []).map((s) => [s.id, s.colour])), [sceneDoc])
  const systemColour = useCallback(
    (obj: number) => {
      const sys = sceneDoc?.objects[obj]?.mep?.system
      return sys ? systemColours.get(sys) ?? null : null
    },
    [sceneDoc, systemColours],
  )

  const selectedSegIndex = useMemo(() => (selected ? objects.findIndex((o) => o.id === selected.id) : -1), [selected, objects])
  const selectionBoxes = useMemo(() => {
    const out: THREE.Box3[] = []
    if (selected) out.push(boxOf(selected))
    if (selectedScene.length <= 12) {
      for (const k of selectedScene) if (sceneBoxes[k]) out.push(sceneBoxes[k])
    } else {
      // a whole system: one box around it
      const b = new THREE.Box3()
      for (const k of selectedScene) if (sceneBoxes[k]) b.union(sceneBoxes[k])
      if (!b.isEmpty()) out.push(b)
    }
    return out
  }, [selected, selectedScene, sceneBoxes])

  const objectBounds = useCallback(
    (pick: Pick) => {
      if (!pick) return null
      if (pick.kind === 'seg') return objects[pick.index] ? boxOf(objects[pick.index]) : null
      return sceneBoxes[pick.index]?.clone() ?? null
    },
    [objects, sceneBoxes],
  )

  const onPick = useCallback(
    (pick: Pick, mods: { shift: boolean; ctrl: boolean }) => {
      if (!pick) {
        if (!mods.shift) { setSelected(null); setSelectedScene([]) }
        return
      }
      if (pick.kind === 'seg') {
        setSelectedScene([])
        setSelected(objects[pick.index] ?? null)
      } else {
        setSelected(null)
        setSelectedScene((cur) => (mods.shift ? (cur.includes(pick.index) ? cur.filter((k) => k !== pick.index) : [...cur, pick.index]) : [pick.index]))
      }
    },
    [objects],
  )

  // ------------------------------------------------------------------ Q&A
  const ask = useCallback(
    async (q: string) => {
      const text = q.trim()
      if (!jobId || !text || asking) return
      setAsking(true)
      setError(null)
      const history: ChatTurn[] = askLog.slice(-4).flatMap((t) => [
        { role: 'user' as const, content: t.q },
        { role: 'assistant' as const, content: t.res.answer },
      ])
      try {
        const res = await askScene(jobId, text, history)
        setAskLog((log) => [...log, { q: text, res }])
        setHighlight(res.highlight)
        const ids = [...(res.highlight.object_ids ?? []), ...(res.highlight.part_ids ?? [])]
        const hits = ids.map((id) => sceneIndex.get(id)).filter((k): k is number => k !== undefined)
        if (hits.length) setSelectedScene(hits)
        setQuestion('')
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setAsking(false)
      }
    },
    [jobId, asking, askLog, sceneIndex],
  )

  useEffect(() => {
    if (!selected) return
    objectListRef.current?.querySelector<HTMLElement>(`[data-object-id="${selected.id}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [selected])
  useEffect(() => {
    if (selectedScene.length !== 1 || !sceneDoc) return
    const id = sceneDoc.objects[selectedScene[0]]?.id
    objectListRef.current?.querySelector<HTMLElement>(`[data-object-id="${id}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [selectedScene, sceneDoc])

  const resetScene = () => {
    setError(null)
    setResult(null)
    setSelected(null)
    setSelectedScene([])
    setJobId(null)
    setAskLog([])
    setHighlight(null)
    setSceneDoc(null)
    setVoxPayload(null)
    setClassFilter('all')
  }

  // ------------------------------------------------------------------ loading
  const ingestFile = useCallback(async (file: File) => {
    resetScene()
    const isPly = file.name.toLowerCase().endsWith('.ply')
    try {
      if (!isPly) {
        // E57, LAS/LAZ, PCD, meshes, .splat/.spz: the API converts, then the viewer draws its PLY preview
        setBusy(`Uploading ${file.name}…`)
        const meta = await uploadPly(file)
        setJobId(meta.job_id)
        setApiOk(true)
        setBusy(`Converting ${file.name.split('.').pop()?.toUpperCase()} to points…`)
        const ply = await loadPly(await fetchPreviewPly(meta.job_id))
        setCloud(ply)
        setFileName(file.name)
        setShowPoints(true)
        setMode('app')
        return
      }
      setBusy('Parsing PLY…')
      const ply = await loadPly(await file.arrayBuffer())
      setCloud(ply)
      setFileName(file.name)
      setShowPoints(true)
      setMode('app')
      setBusy('Uploading to API…')
      try {
        const meta = await uploadPly(file)
        setJobId(meta.job_id)
        setApiOk(true)
      } catch {
        setJobId(null)
        setApiOk(false)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }, [])

  const onDrop = useCallback(
    (e: DragEvent) => {
      e.preventDefault()
      setDragOver(false)
      const file = e.dataTransfer.files?.[0]
      if (file) void ingestFile(file)
    },
    [ingestFile],
  )

  const runSegment = useCallback(async () => {
    if (!jobId) {
      setError('Upload to API first (start the Python API, then re-drop the file).')
      return
    }
    const first = 'Queuing segmentation job…'
    setBusy(first)
    setSegProgress({ active: true, stage: first, percent: null })
    setError(null)
    setAskLog([])
    setHighlight(null)
    try {
      const res = await segmentJob(
        jobId,
        { max_planes: 6, plane_dist: 0.05, min_object_points: 40, max_objects: 30, method: 'graph' },
        (stage) => {
          setBusy(stage)
          setSegProgress({ active: true, stage, percent: null })
        },
      )
      setSegProgress({ active: true, stage: 'Loading the scene graph and voxel model…', percent: 100 })
      setResult(res)
      setSelected(res.objects[0] ?? null)
      if (res.scene) {
        const [doc, vox] = await Promise.all([
          fetchScene<SceneDoc>(jobId).catch(() => null),
          fetchVoxels<VoxelPayload>(jobId).catch(() => null),
        ])
        setSceneDoc(doc)
        setVoxPayload(vox)
        if (vox) { setShowModel(true); setShowPoints(false) }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
      setSegProgress({ active: false, stage: '', percent: null })
    }
  }, [jobId])

  /** The bundled warehouse: seg3d's synthetic scan, its voxel model and scene graph (MEP included). */
  const loadWarehouse = useCallback(async () => {
    resetScene()
    setMode('app')
    setBusy('Loading the sample warehouse…')
    try {
      const get = async (name: string) => {
        const r = await fetch(`${SAMPLE}/${name}`)
        if (!r.ok) throw new Error(`Sample file missing: ${SAMPLE}/${name} (run scripts/make_warehouse_sample.py)`)
        return r
      }
      // the scan itself is optional (a static host that cannot serve .ply still shows the voxel model)
      const plyR = fetch(`${SAMPLE}/warehouse.ply`).then((r) => (r.ok ? r.arrayBuffer().then(loadPly) : null)).catch(() => null)
      const [docR, voxR] = await Promise.all([get('scene.json'), get('voxels.json')])
      setBusy('Meshing the voxel model…')
      const [doc, vox, ply] = await Promise.all([docR.json() as Promise<SceneDoc>, voxR.json() as Promise<VoxelPayload>, plyR])
      setCloud(ply)
      setSceneDoc(doc)
      setVoxPayload(vox)
      setFileName('Sample warehouse (synthetic scan)')
      setShowModel(true)
      setShowPoints(false)
      setBusy(null)
      // with the API running, the same scene graph answers questions and makes deliverables
      try {
        const job = await importScene(doc, 'warehouse-scene.json')
        setJobId(job.job_id)
        setApiOk(true)
      } catch {
        setJobId(null)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }, [])

  const loadDemo = useCallback(async () => {
    setBusy('Loading sample…')
    try {
      const res = await fetch(`${BASE}samples/demo-room.ply`)
      if (!res.ok) throw new Error('Sample missing — copy samples/demo-room.ply into web/public/samples/')
      await ingestFile(new File([await res.blob()], 'demo-room.ply', { type: 'application/octet-stream' }))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setBusy(null)
    }
  }, [ingestFile])

  const loadNamedSample = useCallback(
    async (name: string) => {
      const safe = name.replace(/[^a-zA-Z0-9._-]/g, '')
      if (!UPLOAD_ACCEPT.split(',').some((ext) => safe.toLowerCase().endsWith(ext))) {
        setError(`Sample file must be one of ${UPLOAD_ACCEPT}`)
        return
      }
      setBusy(`Loading ${safe}…`)
      try {
        const res = await fetch(`${BASE}samples/${safe}`)
        if (!res.ok) throw new Error(`Sample missing: /samples/${safe}`)
        await ingestFile(new File([await res.blob()], safe, { type: 'application/octet-stream' }))
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
        setBusy(null)
      }
    },
    [ingestFile],
  )

  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const named = params.get('file')
    if (named) {
      setMode('app')
      void loadNamedSample(named)
    } else if (params.get('sample') === 'warehouse' || import.meta.env.VITE_DEFAULT_SAMPLE === 'warehouse') {
      void loadWarehouse()
    } else if (params.get('demo') === '1' || params.get('pickdemo') === '1') {
      setMode('app')
      void loadDemo()
    }
    // One-shot boot from the URL
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    if (params.get('pickdemo') !== '1' || !jobId || result || busy) return
    void runSegment()
  }, [jobId, result, busy, runSegment])

  // ------------------------------------------------------------------ panels
  const sceneClasses = useMemo(() => {
    const m = new Map<string, number>()
    for (const o of sceneDoc?.objects ?? []) m.set(o.class, (m.get(o.class) ?? 0) + 1)
    return [...m.entries()].sort((a, b) => b[1] - a[1])
  }, [sceneDoc])
  const listedScene = useMemo(
    () => (sceneDoc?.objects ?? []).map((o, k) => ({ o, k })).filter(({ o }) => classFilter === 'all' || o.class === classFilter),
    [sceneDoc, classFilter],
  )
  const selectSystem = (ids: string[]) => {
    setSelected(null)
    setSelectedScene(ids.map((id) => sceneIndex.get(id)).filter((k): k is number => k !== undefined))
  }
  const one = selectedScene.length === 1 && sceneDoc ? sceneDoc.objects[selectedScene[0]] : null
  const env = sceneDoc?.envelope as { floor_z?: number; clear_height?: number; floor_area?: number; footprint?: number[] } | undefined
  const sceneReady = Boolean(sceneDoc || result?.scene)
  const hasModel = Boolean(cloud || voxels)

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <strong>Open Reality Twin</strong>
          <span>scan · voxel model · scene graph · ask</span>
        </div>
        <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
          <span className={`api-pill ${apiOk ? 'ok' : apiOk === false ? 'off' : ''}`} title="seg3d / VoxelMind API">
            {apiOk === null ? 'API …' : apiOk ? 'seg3d API online' : 'API offline'}
          </span>
          {mode === 'app' ? (
            <button type="button" className="ghost" onClick={() => setMode('landing')}>Home</button>
          ) : null}
          <button type="button" className="secondary" onClick={() => setMode('app')}>Open app</button>
        </div>
      </header>

      {mode === 'landing' ? (
        <main className="landing">
          <div className="hero">
            <h1>See the capture. Walk the model. Ask the building.</h1>
            <p>
              Open-source browser workspace for point clouds, meshes and Gaussian splats: segment structure,
              racks and MEP with seg3d / Open3D, explore the voxel model with Navisworks-style navigation
              (orbit, walk with collision, fly, ViewCube), and ask questions of the scene graph.
            </p>
            <div className="hero-actions">
              <button type="button" onClick={() => void loadWarehouse()}>Open sample warehouse</button>
              <button type="button" className="secondary" onClick={() => setMode('app')}>Enter workspace</button>
              <button type="button" className="secondary" onClick={() => void loadDemo()}>Load sample room</button>
            </div>
            <p className="disclaimer">
              Navigation reproduces the behaviour of common BIM viewers; it is not affiliated with Autodesk.
              Inspired by capabilities documented publicly for Prevu3D RealityPlatform / RealityTwin; not affiliated
              with or derived from Prevu3D software. MIT-licensed.
            </p>
          </div>
        </main>
      ) : (
        <div className="workspace">
          <aside className="side">
            <div
              className={`dropzone${dragOver ? ' active' : ''}`}
              onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
              onDragLeave={() => setDragOver(false)}
              onDrop={onDrop}
            >
              <strong>Drop a scan here</strong>
              <p>E57 · LAS/LAZ · PLY · PCD · PTS/XYZ · OBJ/STL/GLB meshes · Gaussian splats (.ply, .splat, .spz). Non-PLY files are converted by the API.</p>
              <div style={{ marginTop: '0.75rem', display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept={UPLOAD_ACCEPT}
                  hidden
                  onChange={(e) => { const f = e.target.files?.[0]; if (f) void ingestFile(f) }}
                />
                <button type="button" className="secondary" onClick={() => fileInputRef.current?.click()}>Browse…</button>
                <button type="button" className="secondary" onClick={() => void loadWarehouse()}>Sample warehouse</button>
              </div>
            </div>

            <div className="panel">
              <h2>Scene</h2>
              <div className="meta-row"><span>File</span><span>{fileName ?? '—'}</span></div>
              <div className="meta-row"><span>Points</span><span>{cloud ? cloud.count.toLocaleString() : '—'}</span></div>
              {voxels ? (
                <div className="meta-row"><span>Voxel model</span><span>{voxels.count.toLocaleString()} × {ftIn(voxels.voxelSize).replace("0′ ", '')}</span></div>
              ) : null}
              {env?.footprint ? (
                <div className="meta-row"><span>Footprint</span><span>{feet(env.footprint[0] * sceneUnit)} × {feet(env.footprint[1] * sceneUnit)}</span></div>
              ) : null}
              {env?.clear_height ? (
                <div className="meta-row"><span>Clear height</span><span>{ftIn(env.clear_height * sceneUnit)}</span></div>
              ) : null}
              {env?.floor_area ? (
                <div className="meta-row"><span>Floor area</span><span>{sqft(env.floor_area * sceneUnit * sceneUnit)}</span></div>
              ) : null}
              <div className="meta-row"><span>Frame</span><span>{cloud ? remapName(cloud.orient) : voxels ? 'Z-up → Y-up' : '—'}</span></div>
              {busy && !segProgress.active ? <p className="status">{busy}</p> : null}
              {segProgress.active ? (
                <div className="progress-block" aria-live="polite">
                  <div className="progress-label">
                    <span>{segProgress.stage}</span>
                    <span>{segProgress.percent == null ? '…' : `${segProgress.percent}%`}</span>
                  </div>
                  <div className={`progress-track${segProgress.percent == null ? ' indeterminate' : ''}`} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={segProgress.percent ?? undefined} aria-valuetext={segProgress.stage}>
                    <div className="progress-fill" style={segProgress.percent == null ? undefined : { width: `${Math.max(0, Math.min(100, segProgress.percent))}%` }} />
                  </div>
                </div>
              ) : null}
              {error ? <p className="status error">{error}</p> : null}
              <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.75rem', flexWrap: 'wrap' }}>
                <button type="button" disabled={!jobId || !!busy || !cloud || Boolean(sceneDoc && !result)} onClick={() => void runSegment()}>
                  Segment objects
                </button>
              </div>
            </div>

            {hasModel ? (
              <div className="panel">
                <h2>Display</h2>
                <div className="seg-row" role="group" aria-label="Layers">
                  <button type="button" className={`chip${showModel ? ' on' : ''}`} disabled={!voxels} onClick={() => setShowModel((v) => !v)}>Voxel model</button>
                  <button type="button" className={`chip${showPoints ? ' on' : ''}`} disabled={!cloud} onClick={() => setShowPoints((v) => !v)}>Point cloud</button>
                  <button type="button" className={`chip${sky ? ' on' : ''}`} onClick={() => setSky((v) => !v)}>Sky</button>
                  <button type="button" className={`chip${edges ? ' on' : ''}`} disabled={!voxels} onClick={() => setEdges((v) => !v)}>Voxel edges</button>
                  <button type="button" className={`chip${shadows ? ' on' : ''}`} onClick={() => setShadows((v) => !v)}>Shadows</button>
                  <button type="button" className={`chip${renderMode === 'raymarch' ? ' on' : ''}`} disabled={!voxels?.canRaymarch}
                    title="Draw the voxel model by ray marching through the voxel grid (one box, no model triangles) instead of merged triangles. Compare the fps readout while moving."
                    onClick={() => setRenderMode((m) => (m === 'raymarch' ? 'raster' : 'raymarch'))}>Ray-marched</button>
                </div>
                {voxels ? (
                  <div className="seg-row" role="radiogroup" aria-label="Colour">
                    {(['materials', 'class', 'system'] as ColourMode[]).map((m) => (
                      <button key={m} type="button" role="radio" aria-checked={colourMode === m} className={`chip${colourMode === m ? ' on' : ''}`} onClick={() => setColourMode(m)}>
                        {m === 'materials' ? 'Materials' : m === 'class' ? 'By class' : 'MEP systems'}
                      </button>
                    ))}
                  </div>
                ) : null}
                <label className="check-row">
                  <input type="checkbox" checked={section.on} onChange={(e) => setSection((s) => ({ ...s, on: e.target.checked }))} />
                  Section by height
                </label>
                <div className="slider-row">
                  <label>
                    Bottom {ftIn(section.min - floorY)}
                    <input type="range" min={floorY} max={topY} step={(topY - floorY) / 300 || 0.01} value={section.min} disabled={!section.on}
                      onChange={(e) => { const v = Number(e.target.value); setSection((s) => ({ ...s, min: v, max: Math.max(v, s.max) })) }} />
                  </label>
                  <label>
                    Top {ftIn(section.max - floorY)}
                    <input type="range" min={floorY} max={topY} step={(topY - floorY) / 300 || 0.01} value={section.max} disabled={!section.on}
                      onChange={(e) => { const v = Number(e.target.value); setSection((s) => ({ ...s, max: v, min: Math.min(v, s.min) })) }} />
                  </label>
                </div>
              </div>
            ) : null}

            {sceneDoc?.systems?.length ? (
              <div className="panel">
                <h2>MEP systems</h2>
                <ul className="system-list">
                  {sceneDoc.systems.map((s) => (
                    <li key={s.id}>
                      <button type="button" onClick={() => { selectSystem(s.elements); setColourMode('system') }}>
                        <i style={{ background: s.colour }} />
                        <span>{s.label} <small>{s.id}</small></span>
                        <small>
                          {s.elements.length} elements
                          {s.length_m ?? s.length_ft ? ` · ${feet(s.length_m ?? (s.length_ft ?? 0) * M_PER_FT)} run` : ''}
                          {s.lowest_elev_m ?? s.lowest_elev_ft ? ` · lowest ${ftIn(s.lowest_elev_m ?? (s.lowest_elev_ft ?? 0) * M_PER_FT)}` : ''}
                        </small>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {one ? (
              <div className="panel">
                <h2>Selected · {one.id}</h2>
                <div className="meta-row"><span>Class</span><span>{one.class.replace('_', ' ')}</span></div>
                {one.dims ? Object.entries(one.dims).map(([k, v]) => (
                  <div className="meta-row" key={k}><span>{k}</span><span>{ftIn(v * sceneUnit)}</span></div>
                )) : null}
                <div className="meta-row"><span>Bottom elevation</span><span>{ftIn((one.bbox_min[2] - (env?.floor_z ?? 0)) * sceneUnit)}</span></div>
                {one.mep ? (
                  <>
                    <div className="meta-row"><span>System</span><span>{sceneDoc?.systems?.find((s) => s.id === one.mep?.system)?.label ?? one.mep.system ?? '—'}</span></div>
                    {one.mep.size ? <div className="meta-row"><span>Size</span><span>{String(one.mep.size)}</span></div> : null}
                    {typeof one.mep.length_m === 'number' ? <div className="meta-row"><span>Run length</span><span>{feet(one.mep.length_m)}</span></div> : null}
                  </>
                ) : null}
                <button type="button" className="ghost" onClick={() => setSelectedScene([])}>Clear selection</button>
              </div>
            ) : selectedScene.length > 1 ? (
              <div className="panel">
                <h2>Selected · {selectedScene.length} objects</h2>
                <button type="button" className="ghost" onClick={() => setSelectedScene([])}>Clear selection</button>
              </div>
            ) : null}

            <div className="panel">
              <h2>Objects {sceneDoc ? `(${sceneDoc.objects.length})` : result ? `(${result.object_count ?? 0})` : ''}</h2>
              {sceneDoc ? (
                <>
                  <div className="class-chips">
                    <button type="button" className={`chip${classFilter === 'all' ? ' on' : ''}`} onClick={() => setClassFilter('all')}>All</button>
                    {sceneClasses.map(([c, n]) => (
                      <button key={c} type="button" className={`chip${classFilter === c ? ' on' : ''}`} onClick={() => setClassFilter(c)}>
                        <i style={{ background: CLASS_COLOURS[c] ?? '#888' }} />{c.replace('_', ' ')} {n}
                      </button>
                    ))}
                  </div>
                  <ul className="object-list" ref={objectListRef}>
                    {listedScene.slice(0, 400).map(({ o, k }) => (
                      <li key={o.id}>
                        <button type="button" data-object-id={o.id} className={selectedScene.includes(k) ? 'selected' : ''}
                          onClick={(e) => { setSelected(null); setSelectedScene((cur) => (e.shiftKey ? [...cur, k] : [k])) }}>
                          <span>{o.class.replace('_', ' ')} · {o.id}</span>
                          <small>{o.mep?.size ? `${o.mep.size} · ` : ''}{o.dims ? Object.values(o.dims).slice(0, 3).map((v) => feet(v * sceneUnit)).join(' × ') : ''}</small>
                        </button>
                      </li>
                    ))}
                  </ul>
                </>
              ) : !result ? (
                <p className="muted-note">Run segmentation to list structure planes and residual objects.</p>
              ) : (
                <ul className="object-list" ref={objectListRef}>
                  {objects.map((obj) => (
                    <li key={obj.id}>
                      <button type="button" data-object-id={obj.id} className={selected?.id === obj.id ? 'selected' : ''} onClick={() => { setSelectedScene([]); setSelected(obj) }}>
                        <span>{obj.label} · {obj.id}</span>
                        <small>{obj.kind} · {obj.shape ?? '—'} · {obj.point_count.toLocaleString()} pts</small>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {selected && jobId ? (
                <div style={{ marginTop: '0.75rem' }}>
                  <a href={objectDownloadUrl(jobId, selected.path)} download>Download object PLY</a>
                </div>
              ) : null}
            </div>

            <div className="panel ask-panel">
              <h2>Ask the scan</h2>
              {!sceneReady ? (
                <p className="muted-note">Run segmentation (or open the sample warehouse), then ask about objects, racks, aisles, doors, MEP or open floor.</p>
              ) : !jobId ? (
                <p className="muted-note">Questions are answered by the seg3d API. Start it (api/run.sh) and reload to ask about this scene.</p>
              ) : result && !result.scene ? (
                <p className="muted-note">{result.scene_error ?? 'No scene graph for this job.'}</p>
              ) : (
                <>
                  <form className="ask-form" onSubmit={(e) => { e.preventDefault(); void ask(question) }}>
                    <input id="ask-input" type="text" value={question} placeholder="e.g. What hangs lowest over aisle A2?" onChange={(e) => setQuestion(e.target.value)} disabled={asking} aria-label="Question about the scan" />
                    <button type="submit" disabled={asking || !question.trim()}>{asking ? '…' : 'Ask'}</button>
                  </form>
                  {!askLog.length ? (
                    <div className="ask-suggest">
                      {ASK_SUGGESTIONS.map((s) => (
                        <button key={s} type="button" className="secondary" onClick={() => void ask(s)}>{s}</button>
                      ))}
                    </div>
                  ) : null}
                  <ol className="ask-log">
                    {[...askLog].reverse().map((t, k) => (
                      <li key={askLog.length - k}>
                        <strong>{t.q}</strong>
                        <p>{t.res.answer}</p>
                        <small title={(t.res.trace ?? []).map((s) => `${s.tool}(${JSON.stringify(s.args ?? {})})`).join('\n')}>
                          {t.res.mode === 'claude' ? 'Claude' : 'Rules'} · {t.res.tools.join(' → ') || 'no tools'}
                          {t.res.fallback_reason ? ' · Claude unavailable' : ''}
                        </small>
                      </li>
                    ))}
                  </ol>
                  {highlight ? <button type="button" className="ghost" onClick={() => setHighlight(null)}>Clear highlight</button> : null}
                  <div className="deliverables">
                    <span>Deliverables</span>
                    <a href={deliverableUrl(jobId, 'floorplan.svg')} target="_blank" rel="noreferrer">Floor plan (SVG)</a>
                    <a href={deliverableUrl(jobId, 'floorplan.dxf')} download>DXF</a>
                    <a href={deliverableUrl(jobId, 'report.html')} target="_blank" rel="noreferrer">Audit report</a>
                  </div>
                </>
              )}
            </div>
          </aside>

          <div className="viewer-wrap">
            <SceneViewer
              cloud={cloud}
              pointObjectIndex={pointObjectIndex}
              voxels={voxels}
              showPoints={showPoints}
              showModel={showModel}
              colourMode={colourMode}
              edges={edges}
              sky={sky}
              section={section}
              shadows={shadows}
              renderMode={renderMode}
              selectedSeg={selectedSegIndex >= 0 ? selectedSegIndex : null}
              selectedScene={selectedScene}
              systemColour={systemColour}
              selectionBoxes={selectionBoxes}
              highlightBoxes={orientedHighlight.boxes}
              highlightMarkers={orientedHighlight.markers}
              objectBounds={objectBounds}
              onPick={onPick}
            />
            {!hasModel ? (
              <div className="viewer-empty">
                <p>Drop a scan, or</p>
                <button type="button" onClick={() => void loadWarehouse()}>Open the sample warehouse</button>
              </div>
            ) : null}
            {busy ? <div className="viewer-busy">{busy}</div> : null}
          </div>
        </div>
      )}
    </div>
  )
}

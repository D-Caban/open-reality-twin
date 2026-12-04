import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react'
import * as THREE from 'three'
import { SceneViewer, type Pick } from './components/SceneViewer'
import { SceneBrain, type Answer, type Mark } from './ask/engine'
import { searchScene, type Hit } from './ask/search'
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
type Panel = 'scan' | 'display' | 'systems' | 'objects' | 'info'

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
  /** the conversation in the prompt bar: q, the answer (null while it is written), live text, tools used */
  const [thread, setThread] = useState<{ q: string; a: Answer | null; live: string; tools: string[] }[]>([])
  const [threadOpen, setThreadOpen] = useState(true)
  const [askFocus, setAskFocus] = useState(false)
  const [hitIndex, setHitIndex] = useState(-1)
  const [highlight, setHighlight] = useState<AskResult['highlight'] | null>(null)
  const [pageMarks, setPageMarks] = useState<Mark[]>([])
  const [sceneFt, setSceneFt] = useState<unknown>(null)
  const [panel, setPanel] = useState<Panel | null>(null)
  const [flyTo, setFlyTo] = useState<{ box: THREE.Box3; n: number } | null>(null)
  const askCtl = useRef<AbortController | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const objectListRef = useRef<HTMLUListElement>(null)
  const askInputRef = useRef<HTMLInputElement>(null)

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
    const boxes: THREE.Box3[] = []
    const markers: THREE.Vector3[] = []
    if (highlight) {
      boxes.push(...[...highlight.boxes, ...highlight.areas].map((b) =>
        new THREE.Box3(new THREE.Vector3(...b.min), new THREE.Vector3(...b.max)).applyMatrix4(scanMatrix)))
      markers.push(...highlight.markers.map((p) => new THREE.Vector3(p[0], p[1], p[2]).applyMatrix4(scanMatrix)))
    }
    // in-page answers: feet in the scene frame, heights from the floor
    const fz = Number((sceneDoc?.envelope as { floor_z?: number } | undefined)?.floor_z ?? 0)
    const w = (x: number, y: number, z: number) => new THREE.Vector3(x * M_PER_FT, y * M_PER_FT, z * M_PER_FT + fz).applyMatrix4(sceneMatrix)
    for (const m of pageMarks) {
      if (m.area) boxes.push(new THREE.Box3().setFromPoints([w(m.area[0], m.area[1], 0), w(m.area[2], m.area[3], 0.4)]))
      else if (m.p) markers.push(w(m.p[0], m.p[1], m.p[2]))
    }
    return { boxes, markers }
  }, [highlight, scanMatrix, pageMarks, sceneDoc, sceneMatrix])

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

  // ------------------------------------------------------------------ Q&A: the prompt bar
  const brain = useMemo(() => (sceneFt ? new SceneBrain(sceneFt) : null), [sceneFt])
  const hits = useMemo<Hit[]>(() => (askFocus && !asking ? searchScene(sceneDoc, question) : []), [sceneDoc, question, askFocus, asking])
  useEffect(() => setHitIndex(-1), [question])

  const unionOf = useCallback((idx: number[]) => {
    const b = new THREE.Box3()
    for (const k of idx) if (sceneBoxes[k]) b.union(sceneBoxes[k])
    return b
  }, [sceneBoxes])

  const showHit = useCallback((h: Hit) => {
    setSelected(null)
    setSelectedScene(h.indices)
    setHighlight(null)
    setPageMarks([])
    setFlyTo((f) => ({ box: unionOf(h.indices), n: (f?.n ?? 0) + 1 }))
    setQuestion('')
    askInputRef.current?.blur()
  }, [unionOf])

  const ask = useCallback(
    async (q: string) => {
      const text = q.trim()
      if (!text || asking || (!brain && !(jobId && apiOk))) return
      setAsking(true)
      setThreadOpen(true)
      setQuestion('')
      setThread((t) => [...t, { q: text, a: null, live: '', tools: [] }])
      const history = thread.slice(-3).filter((t) => t.a).flatMap((t) => [
        { role: 'user' as const, content: t.q },
        { role: 'assistant' as const, content: t.a!.text },
      ])
      const ctl = new AbortController()
      askCtl.current = ctl
      const patch = (f: (x: (typeof thread)[number]) => (typeof thread)[number]) =>
        setThread((t) => t.map((x, k) => (k === t.length - 1 ? f(x) : x)))
      try {
        let a: Answer
        if (brain) {
          a = await brain.ask(text, history, {
            jobId, apiOk, signal: ctl.signal,
            onText: (live) => patch((x) => ({ ...x, live })),
            onTool: (name) => patch((x) => ({ ...x, tools: [...x.tools, name] })),
          })
        } else {
          const r = await askScene(jobId!, text, history)
          a = { text: r.answer, mode: 'server', tools: r.tools, ids: [...r.highlight.object_ids, ...r.highlight.part_ids], marks: [], server: r.highlight }
        }
        patch((x) => ({ ...x, a }))
        setHighlight(a.server ?? null)
        setPageMarks(a.marks)
        const idx = a.ids.map((id) => sceneIndex.get(id)).filter((k): k is number => k !== undefined)
        setSelected(null)
        setSelectedScene(idx)
        if (idx.length) setFlyTo((f) => ({ box: unionOf(idx), n: (f?.n ?? 0) + 1 }))
      } catch (err) {
        const code = (err as { code?: string })?.code
        patch((x) => ({ ...x, a: { text: code === 'cancelled' ? (x.live || 'Stopped.') : `Could not answer: ${err instanceof Error ? err.message : String(err)}`, mode: 'rules', tools: x.tools, ids: [], marks: [] } }))
      } finally {
        setAsking(false)
        askCtl.current = null
      }
    },
    [asking, brain, jobId, apiOk, thread, sceneIndex, unionOf],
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
    setThread([])
    setHighlight(null)
    setPageMarks([])
    setSceneDoc(null)
    setSceneFt(null)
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
    setThread([])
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
        const [doc, docFt, vox] = await Promise.all([
          fetchScene<SceneDoc>(jobId).catch(() => null),
          fetchScene<unknown>(jobId, 'ft').catch(() => null),
          fetchVoxels<VoxelPayload>(jobId).catch(() => null),
        ])
        setSceneDoc(doc)
        setSceneFt(docFt)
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
      const [docR, ftR, voxR] = await Promise.all([get('scene.json'), get('scene_ft.json'), get('voxels.json')])
      setBusy('Meshing the voxel model…')
      const [doc, docFt, vox, ply] = await Promise.all([docR.json() as Promise<SceneDoc>, ftR.json() as Promise<unknown>, voxR.json() as Promise<VoxelPayload>, plyR])
      setCloud(ply)
      setSceneDoc(doc)
      setSceneFt(docFt)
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

  const KEYS: { id: Panel; label: string; show: boolean; icon: ReactNode; badge?: string }[] = [
    { id: 'scan', label: 'Scan & files', show: true, icon: <path d="M4 8V5h3M17 5h3v3M20 16v3h-3M7 19H4v-3M8 9.5 12 7.5l4 2v5l-4 2-4-2zM8 9.5l4 2 4-2M12 11.5v5" /> },
    { id: 'display', label: 'Display', show: hasModel, icon: <path d="m12 4 8 4-8 4-8-4zM4 12l8 4 8-4M4 16l8 4 8-4" /> },
    { id: 'systems', label: 'MEP systems', show: Boolean(sceneDoc?.systems?.length), icon: <path d="M3 8h8a3 3 0 0 1 3 3v8M3 13h5a2 2 0 0 1 2 2v4M14 5h7M17.5 5v6M21 11h-7" />, badge: sceneDoc?.systems?.length ? String(sceneDoc.systems.length) : undefined },
    { id: 'objects', label: 'Objects', show: Boolean(sceneDoc || result), icon: <path d="M5 6h14M5 12h14M5 18h9" />, badge: sceneDoc ? String(sceneDoc.objects.length) : result ? String(result.object_count ?? 0) : undefined },
    { id: 'info', label: 'Selection', show: Boolean(one || selected || selectedScene.length > 1), icon: <><circle cx="12" cy="12" r="8.5" /><path d="M12 11v5M12 8v.01" /></> },
  ]
  const canAsk = Boolean(brain || (jobId && apiOk))
  const selLabel = one ? `${one.id} · ${one.class.replace('_', ' ')}` : selected ? `${selected.id} · ${selected.label}` : selectedScene.length > 1 ? `${selectedScene.length} objects` : null

  if (mode === 'landing') {
    return (
      <div className="app-shell">
        <header className="topbar">
          <div className="brand">
            <strong>Open Reality Twin</strong>
            <span>scan · voxel model · scene graph · ask</span>
          </div>
          <button type="button" className="secondary" onClick={() => setMode('app')}>Open app</button>
        </header>
        <main className="landing">
          <div className="hero">
            <h1>See the capture. Walk the model. Ask the building.</h1>
            <p>
              Open-source browser workspace for point clouds, meshes and Gaussian splats: segment structure,
              racks and MEP with seg3d / Open3D, explore the voxel model with Navisworks- or Revizto-style
              navigation, and ask the model questions in plain language.
            </p>
            <div className="hero-actions">
              <button type="button" onClick={() => void loadWarehouse()}>Open sample warehouse</button>
              <button type="button" className="secondary" onClick={() => setMode('app')}>Enter workspace</button>
              <button type="button" className="secondary" onClick={() => void loadDemo()}>Load sample room</button>
            </div>
            <p className="disclaimer">
              Navigation reproduces the behaviour of common BIM viewers; it is not affiliated with Autodesk or Revizto.
              Inspired by capabilities documented publicly for Prevu3D RealityPlatform / RealityTwin; not affiliated
              with or derived from Prevu3D software. MIT-licensed.
            </p>
          </div>
        </main>
      </div>
    )
  }

  return (
    <div
      className={`stage${dragOver ? ' dragging' : ''}`}
      onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
      onDragLeave={(e) => { if (e.currentTarget === e.target) setDragOver(false) }}
      onDrop={onDrop}
    >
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
        flyTo={flyTo}
        selectedSeg={selectedSegIndex >= 0 ? selectedSegIndex : null}
        selectedScene={selectedScene}
        systemColour={systemColour}
        selectionBoxes={selectionBoxes}
        highlightBoxes={orientedHighlight.boxes}
        highlightMarkers={orientedHighlight.markers}
        objectBounds={objectBounds}
        onPick={onPick}
      />

      {/* ---------------------------------------------------------------- identity */}
      <div className="glass brand-pill">
        <button type="button" className="brand-home" onClick={() => setMode('landing')} title="Home">Open Reality Twin</button>
        <span className="brand-file">{fileName ?? 'No scan open'}</span>
        <i className={`api-dot ${apiOk ? 'ok' : apiOk === false ? 'off' : ''}`} title={apiOk ? 'seg3d API online' : 'seg3d API offline: questions are answered in the page'} />
      </div>

      {/* ---------------------------------------------------------------- keys */}
      <nav className="keys" aria-label="Panels">
        {KEYS.filter((k) => k.show).map((k) => (
          <button key={k.id} type="button" data-key={k.id} className={`glass key${panel === k.id ? ' on' : ''}`} aria-pressed={panel === k.id}
            aria-label={k.label} onClick={() => setPanel((p) => (p === k.id ? null : k.id))}>
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">{k.icon}</svg>
            <span className="key-label">{k.label}</span>
            {k.badge ? <span className="key-badge">{k.badge}</span> : null}
          </button>
        ))}
      </nav>

      {panel ? (
        <section className={`glass pop pop-${panel}`} aria-label={KEYS.find((k) => k.id === panel)?.label}>
          <header className="pop-head">
            <strong>{KEYS.find((k) => k.id === panel)?.label}</strong>
            <button type="button" className="pop-close" aria-label="Close" onClick={() => setPanel(null)}>×</button>
          </header>

          {panel === 'scan' ? (
            <>
              <div className="drop-hint">
                <strong>Drop a scan anywhere</strong>
                <span>E57 · LAS/LAZ · PLY · PCD · PTS/XYZ · OBJ/STL/GLB · Gaussian splats</span>
              </div>
              <input ref={fileInputRef} type="file" accept={UPLOAD_ACCEPT} hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void ingestFile(f) }} />
              <div className="row">
                <button type="button" className="secondary small" onClick={() => fileInputRef.current?.click()}>Browse…</button>
                <button type="button" className="secondary small" onClick={() => void loadWarehouse()}>Sample warehouse</button>
                <button type="button" className="small" disabled={!jobId || !!busy || !cloud || Boolean(sceneDoc && !result)} onClick={() => void runSegment()}>Segment</button>
              </div>
              <dl className="facts">
                <div><dt>Points</dt><dd>{cloud ? cloud.count.toLocaleString() : '—'}</dd></div>
                {voxels ? <div><dt>Voxels</dt><dd>{voxels.count.toLocaleString()} × {ftIn(voxels.voxelSize).replace("0′ ", '')}</dd></div> : null}
                {env?.footprint ? <div><dt>Footprint</dt><dd>{feet(env.footprint[0] * sceneUnit)} × {feet(env.footprint[1] * sceneUnit)}</dd></div> : null}
                {env?.clear_height ? <div><dt>Clear height</dt><dd>{ftIn(env.clear_height * sceneUnit)}</dd></div> : null}
                {env?.floor_area ? <div><dt>Floor area</dt><dd>{sqft(env.floor_area * sceneUnit * sceneUnit)}</dd></div> : null}
                <div><dt>Frame</dt><dd>{cloud ? remapName(cloud.orient) : voxels ? 'Z-up → Y-up' : '—'}</dd></div>
                <div><dt>Engine</dt><dd>{apiOk ? 'seg3d API online' : 'in the page (API offline)'}</dd></div>
              </dl>
              {segProgress.active ? (
                <div className="progress-block" aria-live="polite">
                  <div className="progress-label"><span>{segProgress.stage}</span><span>{segProgress.percent == null ? '…' : `${segProgress.percent}%`}</span></div>
                  <div className={`progress-track${segProgress.percent == null ? ' indeterminate' : ''}`} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={segProgress.percent ?? undefined}>
                    <div className="progress-fill" style={segProgress.percent == null ? undefined : { width: `${segProgress.percent}%` }} />
                  </div>
                </div>
              ) : null}
              {error ? <p className="status error">{error}</p> : null}
              {jobId && apiOk && sceneReady ? (
                <div className="deliverables">
                  <span>Deliverables</span>
                  <a href={deliverableUrl(jobId, 'floorplan.svg')} target="_blank" rel="noreferrer">Floor plan (SVG)</a>
                  <a href={deliverableUrl(jobId, 'floorplan.dxf')} download>DXF</a>
                  <a href={deliverableUrl(jobId, 'report.html')} target="_blank" rel="noreferrer">Audit report</a>
                </div>
              ) : null}
            </>
          ) : null}

          {panel === 'display' ? (
            <>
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
                <input type="checkbox" checked={section.on} onChange={(e) => setSection((v) => ({ ...v, on: e.target.checked }))} />
                Section by height
              </label>
              <div className="slider-row">
                <label>
                  Bottom {ftIn(section.min - floorY)}
                  <input type="range" min={floorY} max={topY} step={(topY - floorY) / 300 || 0.01} value={section.min} disabled={!section.on}
                    onChange={(e) => { const v = Number(e.target.value); setSection((x) => ({ ...x, min: v, max: Math.max(v, x.max) })) }} />
                </label>
                <label>
                  Top {ftIn(section.max - floorY)}
                  <input type="range" min={floorY} max={topY} step={(topY - floorY) / 300 || 0.01} value={section.max} disabled={!section.on}
                    onChange={(e) => { const v = Number(e.target.value); setSection((x) => ({ ...x, max: v, min: Math.min(v, x.min) })) }} />
                </label>
              </div>
            </>
          ) : null}

          {panel === 'systems' && sceneDoc?.systems ? (
            <ul className="system-list">
              {sceneDoc.systems.map((sy) => (
                <li key={sy.id}>
                  <button type="button" onClick={() => {
                    selectSystem(sy.elements)
                    setColourMode('system')
                    const idx = sy.elements.map((id) => sceneIndex.get(id)).filter((k): k is number => k !== undefined)
                    setFlyTo((f) => ({ box: unionOf(idx), n: (f?.n ?? 0) + 1 }))
                  }}>
                    <i style={{ background: sy.colour }} />
                    <span>{sy.label} <small>{sy.id}</small></span>
                    <small>
                      {sy.elements.length} elements
                      {sy.length_m ?? sy.length_ft ? ` · ${feet(sy.length_m ?? (sy.length_ft ?? 0) * M_PER_FT)} run` : ''}
                      {sy.lowest_elev_m ?? sy.lowest_elev_ft ? ` · lowest ${ftIn(sy.lowest_elev_m ?? (sy.lowest_elev_ft ?? 0) * M_PER_FT)}` : ''}
                    </small>
                  </button>
                </li>
              ))}
            </ul>
          ) : null}

          {panel === 'objects' ? (
            sceneDoc ? (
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
                        onClick={(e) => { setSelected(null); setSelectedScene((cur) => (e.shiftKey ? [...cur, k] : [k])) }}
                        onDoubleClick={() => setFlyTo((f) => ({ box: unionOf([k]), n: (f?.n ?? 0) + 1 }))}>
                        <span>{o.class.replace('_', ' ')} · {o.id}</span>
                        <small>{o.mep?.size ? `${o.mep.size} · ` : ''}{o.dims ? Object.values(o.dims).slice(0, 3).map((v) => feet(v * sceneUnit)).join(' × ') : ''}</small>
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            ) : result ? (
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
            ) : <p className="muted-note">Segment the scan to list objects.</p>
          ) : null}

          {panel === 'info' ? (
            one ? (
              <dl className="facts">
                <div><dt>Object</dt><dd>{one.id}</dd></div>
                <div><dt>Class</dt><dd>{one.class.replace('_', ' ')}</dd></div>
                {one.dims ? Object.entries(one.dims).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{ftIn(v * sceneUnit)}</dd></div>) : null}
                <div><dt>Bottom elevation</dt><dd>{ftIn((one.bbox_min[2] - (env?.floor_z ?? 0)) * sceneUnit)}</dd></div>
                {one.mep ? <div><dt>System</dt><dd>{sceneDoc?.systems?.find((x) => x.id === one.mep?.system)?.label ?? one.mep.system ?? '—'}</dd></div> : null}
                {one.mep?.size ? <div><dt>Size</dt><dd>{String(one.mep.size)}</dd></div> : null}
                {typeof one.mep?.length_m === 'number' ? <div><dt>Run length</dt><dd>{feet(one.mep.length_m)}</dd></div> : null}
              </dl>
            ) : selected ? (
              <dl className="facts">
                <div><dt>Object</dt><dd>{selected.id}</dd></div>
                <div><dt>Kind</dt><dd>{selected.kind} · {selected.label}</dd></div>
                <div><dt>Points</dt><dd>{selected.point_count.toLocaleString()}</dd></div>
                {jobId ? <div><dt>Export</dt><dd><a href={objectDownloadUrl(jobId, selected.path)} download>Object PLY</a></dd></div> : null}
              </dl>
            ) : <p className="muted-note">{selectedScene.length} objects selected.</p>
          ) : null}
        </section>
      ) : null}

      {/* ---------------------------------------------------------------- ask / search */}
      <div className={`askdock${askFocus ? ' focused' : ''}`}>
        {thread.length && threadOpen ? (
          <ol className="glass thread" aria-live="polite" ref={(el) => { if (el) el.scrollTop = el.scrollHeight }}>
            {thread.map((t, k) => (
              <li key={k}>
                <p className="t-q">{t.q}</p>
                <div className="t-a">
                  {t.a ? <p>{t.a.text}</p> : <p className="t-live">{t.live || (t.tools.length ? `Measuring… ${t.tools[t.tools.length - 1].replace(/_/g, ' ')}` : 'Thinking…')}</p>}
                  {t.a ? (
                    <small>
                      {t.a.mode === 'claude' ? 'Claude' : t.a.mode === 'server' ? 'seg3d server' : 'Built-in rules'}
                      {t.a.tools.length ? ` · ${[...new Set(t.a.tools)].join(' → ').replace(/_/g, ' ')}` : ''}
                      {t.a.ids.length ? ` · ${t.a.ids.length} highlighted` : ''}
                      {t.a.note ? ` · ${t.a.note}` : ''}
                    </small>
                  ) : null}
                </div>
              </li>
            ))}
          </ol>
        ) : null}

        {hits.length ? (
          <ul className="glass hits" role="listbox" aria-label="Search results">
            {hits.map((h, k) => (
              <li key={h.key} role="option" aria-selected={k === hitIndex}>
                <button type="button" className={k === hitIndex ? 'on' : ''} onMouseDown={(e) => { e.preventDefault(); showHit(h) }}>
                  {h.colour ? <i style={{ background: h.colour }} /> : <i className="hit-dot" />}
                  <span>{h.label}</span>
                  <small>{h.sub}</small>
                </button>
              </li>
            ))}
            <li className="hits-foot">Enter asks · ↑↓ picks a result</li>
          </ul>
        ) : askFocus && !question && !thread.length && canAsk ? (
          <div className="suggest" aria-label="Suggestions">
            {ASK_SUGGESTIONS.map((q) => (
              <button key={q} type="button" className="glass" onMouseDown={(e) => { e.preventDefault(); void ask(q) }}>{q}</button>
            ))}
          </div>
        ) : null}

        <div className="askrow">
          {selLabel ? (
            <div className="glass sel-chip">
              <button type="button" onClick={() => setPanel('info')} title="Show details">{selLabel}</button>
              <button type="button" aria-label="Clear selection" onClick={() => { setSelected(null); setSelectedScene([]); setHighlight(null); setPageMarks([]) }}>×</button>
            </div>
          ) : null}
          <form className="glass askbar" onSubmit={(e) => {
            e.preventDefault()
            if (hitIndex >= 0 && hits[hitIndex]) showHit(hits[hitIndex])
            else void ask(question)
          }}>
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M12 3.5 13.8 9 19.5 10.5 13.8 12 12 17.5 10.2 12 4.5 10.5 10.2 9z" /><path d="M18.5 16.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z" /></svg>
            <input
              id="ask-input"
              ref={askInputRef}
              type="text"
              value={question}
              autoComplete="off"
              placeholder={canAsk ? 'Ask the model, or search R2, sprinklers, FP1…' : hasModel ? 'Segment the scan to ask about it' : 'Open a scan to ask about it'}
              aria-label="Ask the model or search it"
              disabled={!canAsk && !sceneDoc}
              onFocus={() => setAskFocus(true)}
              onBlur={() => setAskFocus(false)}
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown' && hits.length) { e.preventDefault(); setHitIndex((k) => Math.min(k + 1, hits.length - 1)) }
                else if (e.key === 'ArrowUp' && hits.length) { e.preventDefault(); setHitIndex((k) => Math.max(k - 1, -1)) }
                else if (e.key === 'Escape') { setQuestion(''); askInputRef.current?.blur() }
              }}
            />
            {thread.length ? (
              <button type="button" className="ask-icon" aria-label={threadOpen ? 'Hide answers' : 'Show answers'} title={threadOpen ? 'Hide answers' : 'Show answers'} onClick={() => setThreadOpen((v) => !v)}>
                <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d={threadOpen ? 'm6 9 6 6 6-6' : 'm6 15 6-6 6 6'} /></svg>
              </button>
            ) : null}
            {asking ? (
              <button type="button" className="ask-send" aria-label="Stop" onClick={() => askCtl.current?.abort()}>
                <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" /></svg>
              </button>
            ) : (
              <button type="submit" className="ask-send" aria-label="Ask" disabled={!question.trim() || (!canAsk && hitIndex < 0)}>
                <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 19V5M5.5 11.5 12 5l6.5 6.5" /></svg>
              </button>
            )}
          </form>
        </div>
      </div>

      {!hasModel && !busy ? (
        <div className="viewer-empty">
          <p>Drop a scan anywhere, or</p>
          <button type="button" onClick={() => void loadWarehouse()}>Open the sample warehouse</button>
        </div>
      ) : null}
      {busy ? <div className="glass toast">{busy}</div> : null}
      {error && panel !== 'scan' ? <button type="button" className="glass toast error" onClick={() => setError(null)}>{error} ×</button> : null}
      {dragOver ? <div className="drop-veil">Drop to open</div> : null}
    </div>
  )

}

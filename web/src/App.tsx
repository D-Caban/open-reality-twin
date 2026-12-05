import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react'
import * as THREE from 'three'
import { SceneViewer, SCENE_BASE, type Pick, type ViewerApi } from './components/SceneViewer'
import { SceneBrain, pageIntent, type Answer, type Mark, type PageTool } from './ask/engine'
import { searchScene, type Hit } from './ask/search'
import { checkLine } from './ask/verify'
import { brief, refsIn, segments } from './ask/brief'
import type { RayHit } from './nav/SpatialIndex'
import { checkFit, findRoute, viewObjects, whereOnScreen, WALKER, WHEELCHAIR } from './spatial/analysis'
import { MATERIALS, physicalOf, toMJCF, type Attrs } from './spatial/physics'
import { saveFile } from './lib/save'
import { TripleStore, toTurtle, type KnowledgeJson, type Term } from './kg/store'
import { plain, runSparql, type SparqlResult } from './kg/sparql'
import { kgPrompt, kgTools } from './kg/tools'
import { DEFAULT_TESTS, brief as clashBrief, clashSummary, fmtIn, runClashTests, toCSV, type Box as BoxFt, type Clash, type ClashTest, type RunResult, type SceneFt, type Status } from './spatial/clash'
import {
  askScene,
  deliverableUrl,
  fetchPreviewPly,
  fetchScene,
  fetchVoxels,
  fetchKnowledge,
  health,
  importScene,
  listDeliverables,
  objectDownloadUrl,
  segmentJob,
  uploadPly,
  UPLOAD_ACCEPT,
  MODEL_ACCEPT,
  MODEL_ONLY,
  convertModel,
  fetchModel,
  getAttached,
  putAttached,
  modelFormats,
  runConvert,
  generateModel,
  photoDataUrl,
  type ModelFormats,
  type AskResult,
  type Deliverables,
  type DocumentName,
  type SegObject,
  type SegmentResult,
} from './lib/api'
import { orientSegObject, remapName } from './lib/orient'
import { buildPointObjectIndex } from './lib/pick'
import { loadPly, type PlyCloud } from './lib/ply'
import { feet, ftIn, M_PER_FT, sqft } from './lib/units'
import { isSplatFile, SplatLayer, type SplatQuality } from './viewer/SplatLayer'
import TwinView from './components/TwinView'
import { dayOf, opsStats, planOps, TRUCK } from './viewer/OpsSim'
import type { SimClock } from './viewer/OpsLayer'
import { buildTwin, STATUS_COLOUR, type Status as TwinStatus, type TwinAsset } from './lib/twin'
import { deviation as measureDeviation, registerModel, type Deviation, type FitResult } from './viewer/ScanFit'
import { DesignModel, LOCAL_MODEL_EXT, MODEL_BASE, MODEL_SPAN, parseGlb, parseLocalModel, UNIT_NAMES, type ModelInfo, type Placement } from './viewer/DesignModel'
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
type Panel = 'scan' | 'twin' | 'models' | 'display' | 'systems' | 'objects' | 'layout' | 'clash' | 'kg' | 'views' | 'points' | 'info'
type SavedView = { name: string; pos: number[]; quat: number[]; up: number[] }
type FitInfo = {
  box: THREE.Box3; ok: boolean; clashes: { label: string; k?: number; cells: number }[]
  headroom: number | null; overhead: string | null; centre: THREE.Vector3; dims: { w: number; d: number; h: number }
}
type RouteInfo = { points: THREE.Vector3[]; length: number; label: string; wheelchair: boolean }
/** a pinned point: world position, scene feet (z from the floor), voxel cell */
type Pin = { name: string; p: THREE.Vector3; ft: { x: number; y: number; z: number }; cell: number[] | null; what: string }
type Stored = { views?: SavedView[]; corrections?: Record<string, { from: string; to: string }>; confirmed?: string[]; attrs?: Record<string, Attrs>; pins?: { name: string; ft: { x: number; y: number; z: number } }[]; clashTests?: { id: string; on: boolean; value: number }[]; clashes?: Clash[] }

const CONDITIONS = ['good', 'fair', 'poor', 'damaged']
const SPARQL_EXAMPLES = [
  { name: 'Loads (crates) per rack and level', q: 'SELECT ?rack ?level (COUNT(?load) AS ?loads)\nWHERE { ?load a ort:Load ; ort:storedIn ?rack ; ort:level ?level }\nGROUP BY ?rack ?level\nORDER BY ?rack ?level' },
  { name: 'Empty slots on level 3 of R2', q: 'SELECT ?slot ?bay ?side\nWHERE {\n  ?slot ort:slotOf site:R2 ; ort:level 3 ; ort:bay ?bay ; ort:side ?side .\n  FILTER NOT EXISTS { ?load ort:inSlot ?slot }\n}\nORDER BY ?bay ?side' },
  { name: 'Loads farthest from a door', q: 'SELECT ?load ?feet ?door\nWHERE { ?load a ort:Load ; ort:travelFt ?feet ; ort:nearestDoor ?door }\nORDER BY DESC(?feet)\nLIMIT 10' },
  { name: 'Everything a crate is (inferred classes)', q: 'SELECT ?class\nWHERE { site:L1 a ?class }' },
  { name: 'Synonyms the ontology knows', q: 'SELECT ?class ?word\nWHERE { ?class skos:altLabel ?word }\nORDER BY ?class' },
  { name: 'Floor loads and their pallets', q: 'SELECT ?load ?pallet ?height\nWHERE { ?load a ort:FloorLoad ; ort:on ?pallet ; ort:heightFt ?height }' },
  { name: 'Clearance from sprinklers down to loads', q: 'SELECT ?head ?load ((?bottom - ?top) * 12 AS ?inches)\nWHERE {\n  ?head a ort:SprinklerHead ; ort:over ?load ; ort:bottomFt ?bottom .\n  ?load a ort:Load ; ort:topFt ?top .\n}\nORDER BY ?inches\nLIMIT 10' },
  { name: 'What hangs over each aisle', q: 'SELECT ?aisle (COUNT(?m) AS ?elements) (MIN(?z) AS ?lowestFt)\nWHERE { ?m ort:over ?aisle ; ort:bottomFt ?z . ?aisle a ort:Aisle }\nGROUP BY ?aisle' },
  { name: 'Rule findings', q: 'SELECT ?severity ?message\nWHERE { ?f a ort:Finding ; ort:severity ?severity ; ort:message ?message }' },
]
const nice = (c: string) => c.replace(/_/g, ' ')
const r1 = (v: number) => Math.round(v * 10) / 10
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const fmtDur = (s: number) => (s < 60 ? `${s} s` : `${Math.round(s / 60)} min`)
const listOf = (xs: string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`)

/** the same scene graph with some objects' classes corrected (unchanged object when nothing changes) */
function relabelDoc<T>(doc: T, map: Record<string, string>): T {
  const d = doc as unknown as { objects?: { id: string; class: string }[] }
  if (!d?.objects || !d.objects.some((o) => map[o.id] && map[o.id] !== o.class)) return doc
  return { ...d, objects: d.objects.map((o) => (map[o.id] && map[o.id] !== o.class ? { ...o, class: map[o.id] } : o)) } as unknown as T
}

const ASK_SUGGESTIONS = [
  'What is in this scan?',
  'What am I looking at?',
  'What is the lowest thing hanging over the aisles?',
  'How much sprinkler pipe is there, by size?',
  'How full are the racks, level by level?',
  'Take me to the nearest exit',
  'Will a 10 x 8 x 12 ft crate fit on open floor?',
  'Can a 5 ft wide reach truck use every aisle right now?',
  'Which ducts run over rack R2?',
]

// relative to the app's base, so a build served from a sub-path (or as static files) finds its samples
const BASE = import.meta.env.BASE_URL
const SAMPLE = `${BASE}samples/warehouse`

const boxOf = (o: SegObject) => new THREE.Box3(new THREE.Vector3(...o.aabb.min), new THREE.Vector3(...o.aabb.max))

const mbOf = (n: number) => (n / 1048576).toFixed(n < 10485760 ? 1 : 0)

/** Hand-over files the API makes (feet and inches; DXF in feet). */
const DOCS: Record<DocumentName, { label: string; title: string; open?: boolean }> = {
  'floorplan.svg': { label: 'Floor plan (SVG)', title: 'Opens in the browser; scale bar in feet', open: true },
  'floorplan.dxf': { label: 'DXF', title: 'Layered floor plan for CAD, units feet' },
  'report.html': { label: 'Audit report', title: 'Accessibility, spaces, racks, aisles, doors and walls in feet and inches', open: true },
  'scene.usda': { label: 'OpenUSD', title: 'Omniverse / Isaac stage: one prim per object and MEP element' },
  'scene.graphml': { label: 'Scene graph', title: 'GraphML for Gephi, yEd or NetworkX' },
  'objects.zip': { label: 'All objects (PLY, ZIP)', title: "Every object's own scan points, in the scan's coordinates" },
  'splat.spz': { label: 'Splats (SPZ)', title: 'The Gaussian splat capture compressed to SPZ (about a tenth of a 3DGS .ply), for SuperSplat, Spark and other splat viewers' },
}

export default function App() {
  const [mode, setMode] = useState<Mode>('landing')
  const [cloud, setCloud] = useState<PlyCloud | null>(null)
  // Gaussian splats drawn as splats; `cloud` then holds their centres (collision, picking, segmentation boxes)
  const [splat, setSplat] = useState<SplatLayer | null>(null)
  const [showSplats, setShowSplats] = useState(true)
  const [splatQuality, setSplatQuality] = useState<SplatQuality>(() => (new URLSearchParams(window.location.search).get('quality') === 'low' ? 'performance' : 'balanced'))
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
  const [thread, setThread] = useState<{ q: string; a: Answer | null; live: string; tools: string[]; focus?: string[] }[]>([])
  // the objects the latest answer points at, numbered in the model; which answer shows its details
  const [callouts, setCallouts] = useState<string[]>([])
  const [calloutOn, setCalloutOn] = useState<string | null>(null)
  const [moreOpen, setMoreOpen] = useState<number | null>(null)
  const [threadOpen, setThreadOpen] = useState(true)
  const [askFocus, setAskFocus] = useState(false)
  const [hitIndex, setHitIndex] = useState(-1)
  const [highlight, setHighlight] = useState<AskResult['highlight'] | null>(null)
  const [pageMarks, setPageMarks] = useState<Mark[]>([])
  const [sceneFt, setSceneFt] = useState<unknown>(null)
  const [panel, setPanel] = useState<Panel | null>(null)
  // navigation tools live behind the gear key at the foot of the left rail
  const [toolsOpen, setToolsOpen] = useState(false)
  const [flyTo, setFlyTo] = useState<{ box: THREE.Box3; n: number } | null>(null)
  // the viewer's handle (controller, index, capture) for the page's spatial tools
  const [api, setApi] = useState<ViewerApi | null>(null)
  const apiRef = useRef<ViewerApi | null>(null)
  const onApi = useCallback((a: ViewerApi | null) => { apiRef.current = a; setApi(a) }, [])
  const [crop, setCrop] = useState<THREE.Box3 | null>(null)
  const [dims, setDims] = useState({ w: 10, d: 8, h: 12 })
  const [fit, setFit] = useState<FitInfo | null>(null)
  const [fitMsg, setFitMsg] = useState<string | null>(null)
  const [placing, setPlacing] = useState(false)
  const [route, setRoute] = useState<RouteInfo | null>(null)
  const [wheelchair, setWheelchair] = useState(false)
  const [views, setViews] = useState<SavedView[]>([])
  const [touring, setTouring] = useState(false)
  const tourToken = useRef(0)
  const [corrections, setCorrections] = useState<Record<string, { from: string; to: string }>>({})
  const [confirmed, setConfirmed] = useState<string[]>([])
  const [attrs, setAttrs] = useState<Record<string, Attrs>>({})
  // automated clash tests: settings and the last run, kept per file so statuses carry over
  const [clashTests, setClashTests] = useState<ClashTest[]>(DEFAULT_TESTS)
  const [clashRun, setClashRun] = useState<RunResult | null>(null)
  const [clashPick, setClashPick] = useState<string | null>(null)
  const [clashShow, setClashShow] = useState<'open' | 'new' | 'all'>('open')
  const clashPrev = useRef<Clash[]>([])
  // the knowledge graph (RDF triples, asserted and inferred) and the SPARQL console
  const [kg, setKg] = useState<TripleStore | null>(null)
  const kgRef = useRef<TripleStore | null>(null)
  kgRef.current = kg
  const [sparqlText, setSparqlText] = useState(SPARQL_EXAMPLES[0].q)
  const [sparqlOut, setSparqlOut] = useState<{ r?: SparqlResult; error?: string; ms?: number } | null>(null)
  const [review, setReview] = useState(false)
  const [includeView, setIncludeView] = useState(false)
  const [pins, setPins] = useState<Pin[]>([])
  // appended design models (BIM / CAD / meshes)
  const [designModels, setDesignModels] = useState<DesignModel[]>([])
  const [modelsRev, setModelsRev] = useState(0)
  const [selModel, setSelModel] = useState<{ index: number; el: number } | null>(null)
  const [modelBusy, setModelBusy] = useState<string | null>(null)
  const [modelErr, setModelErr] = useState<string | null>(null)
  const [modelFmts, setModelFmts] = useState<ModelFormats | null>(null)
  const modelInputRef = useRef<HTMLInputElement>(null)
  const attachedFor = useRef<string | null>(null)
  // generative 3-D (fal) and scan-to-model fitting
  const [genPrompt, setGenPrompt] = useState('')
  const [genPhoto, setGenPhoto] = useState<File | null>(null)
  const [genHeight, setGenHeight] = useState(3)
  const [genQuality, setGenQuality] = useState<'fast' | 'detail'>('fast')
  const genPhotoRef = useRef<HTMLInputElement>(null)
  const [fits, setFits] = useState<Record<string, FitResult>>({})
  const [dev, setDev] = useState<(Deviation & { model: string; name: string }) | null>(null)
  // the live operations twin (KPIs, timeline, equipment, Siemens product data)
  const [twinOn, setTwinOn] = useState(false)
  const [twinStatus, setTwinStatus] = useState<Record<string, TwinStatus>>({})
  const [twinSel, setTwinSel] = useState<string | null>(null)
  const [opsOn, setOpsOn] = useState(true)
  const [opsRoutes, setOpsRoutes] = useState(true)
  const twinClock = useRef<SimClock>({ t: Date.now(), wall: performance.now(), rate: 1 })
  const onTwinClock = useCallback((t: number, rate: number) => { twinClock.current = { t, wall: performance.now(), rate } }, [])
  const [pinInput, setPinInput] = useState({ x: '', y: '', z: '' })
  const probeSink = useRef<((h: RayHit | null) => void) | null>(null)
  const onHover = useCallback((h: RayHit | null) => probeSink.current?.(h), [])
  const askCtl = useRef<AbortController | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const objectListRef = useRef<HTMLUListElement>(null)
  const askInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    health().then((h) => setApiOk(h.ok && h.seg3d)).catch(() => setApiOk(false))
  }, [])

  // ------------------------------------------------------------------ frames
  // scene frame (Z-up metres) -> scan frame -> viewer world (Y-up)
  // (relabelling replaces the scene graph but keeps its frame: depend on the frame only)
  const sceneRot = sceneDoc?.frame?.rotation_to_zup
  const sceneMatrix = useMemo(
    () => sceneToWorld(cloud?.orient ?? null, voxPayload?.frame?.rotation_to_zup ?? sceneRot),
    [cloud, voxPayload, sceneRot],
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

  // the scene frame in feet with heights from the floor, as Claude's tools and the panels use it
  const fzM = Number((sceneDoc?.envelope as { floor_z?: number } | undefined)?.floor_z ?? 0) * sceneUnit
  const sceneInv = useMemo(() => sceneMatrix.clone().invert(), [sceneMatrix])
  const fromFt = useCallback((x: number, y: number, z: number) => new THREE.Vector3(x * M_PER_FT, y * M_PER_FT, z * M_PER_FT + fzM).applyMatrix4(sceneMatrix), [fzM, sceneMatrix])
  const toFt = useCallback((p: THREE.Vector3) => {
    const v = p.clone().applyMatrix4(sceneInv)
    return { x: v.x / M_PER_FT, y: v.y / M_PER_FT, z: (v.z - fzM) / M_PER_FT }
  }, [fzM, sceneInv])
  const floorWorld = useMemo(() => (sceneDoc ? fromFt(0, 0, 0).y : floorY), [sceneDoc, fromFt, floorY])
  /** voxel grid cell (i, j, k) of a world point: k is the layer, from the bottom */
  const voxInv = useMemo(() => (voxels ? voxels.matrix.clone().invert() : null), [voxels])
  const cellOf = useCallback((p: THREE.Vector3) => {
    if (!voxInv || !voxels) return null
    const g = p.clone().applyMatrix4(voxInv)
    const c = [Math.floor(g.x), Math.floor(g.y), Math.floor(g.z)]
    return c.every((v, k) => v >= 0 && v < voxels.dims[k]) ? c : null
  }, [voxInv, voxels])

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
    const w = fromFt
    for (const m of pageMarks) {
      if (m.area) boxes.push(new THREE.Box3().setFromPoints([w(m.area[0], m.area[1], 0), w(m.area[2], m.area[3], 0.4)]))
      else if (m.p) markers.push(w(m.p[0], m.p[1], m.p[2]))
    }
    return { boxes, markers }
  }, [highlight, scanMatrix, pageMarks, fromFt])

  const sceneIndex = useMemo(() => new Map((sceneDoc?.objects ?? []).map((o, k) => [o.id, k])), [sceneDoc])
  const systemColours = useMemo(() => new Map((sceneDoc?.systems ?? []).map((s) => [s.id, s.colour])), [sceneDoc])
  const twinAssets = useMemo<TwinAsset[]>(() => (sceneDoc ? buildTwin(sceneDoc) : []), [sceneDoc])
  /** scene object id -> status colour of the equipment it belongs to (while the live twin is on) */
  const twinObjColour = useMemo(() => {
    const m = new Map<string, string>()
    if (!twinOn) return m
    // equipment that needs attention, and the selected one, light up; healthy equipment keeps its look
    for (const a of twinAssets) {
      const st = twinStatus[a.id] ?? 'ok'
      if (st === 'ok' && a.id !== twinSel) continue
      for (const id of a.objects) m.set(id, a.id === twinSel && st === 'ok' ? '#4aa3ff' : STATUS_COLOUR[st])
    }
    return m
  }, [twinOn, twinAssets, twinStatus, twinSel])
  const systemColour = useCallback(
    (obj: number) => {
      if (twinOn) return twinObjColour.get(sceneDoc?.objects[obj]?.id ?? '') ?? null
      const sys = sceneDoc?.objects[obj]?.mep?.system
      return sys ? systemColours.get(sys) ?? null : null
    },
    [sceneDoc, systemColours, twinOn, twinObjColour],
  )

  // ------------------------------------------------------------------ per-file memory: views, labels, attributes, pins
  const storeKey = fileName ? `ort:${fileName}` : null
  const justLoaded = useRef(false)
  const storedPins = useRef<Stored['pins']>([])
  useEffect(() => {
    let st: Stored = {}
    try { if (storeKey) st = JSON.parse(window.localStorage.getItem(storeKey) ?? '{}') as Stored } catch { st = {} }
    setViews(st.views ?? [])
    setCorrections(st.corrections ?? {})
    setConfirmed(st.confirmed ?? [])
    setAttrs(st.attrs ?? {})
    storedPins.current = st.pins ?? []
    setPins([])
    setClashTests(DEFAULT_TESTS.map((t) => { const k = st.clashTests?.find((x) => x.id === t.id); return k ? { ...t, on: k.on, value: k.value } : t }))
    clashPrev.current = st.clashes ?? []
    setClashRun(null)
    setClashPick(null)
    justLoaded.current = true
  }, [storeKey])
  useEffect(() => {
    if (!storeKey) return
    if (justLoaded.current) { justLoaded.current = false; return }
    const pinsFt = pins.length || !storedPins.current?.length ? pins.map((x) => ({ name: x.name, ft: x.ft })) : storedPins.current
    const clashes = clashRun ? clashRun.clashes : clashPrev.current
    try { window.localStorage.setItem(storeKey, JSON.stringify({ views, corrections, confirmed, attrs, pins: pinsFt, clashTests: clashTests.map((t) => ({ id: t.id, on: t.on, value: t.value })), clashes })) } catch { /* private window */ }
  }, [storeKey, views, corrections, confirmed, attrs, pins, clashTests, clashRun])

  // human-in-the-loop corrections, onto the scene graph (and Claude's copy) and the voxel classes
  const correctionMap = useMemo(() => Object.fromEntries(Object.entries(corrections).map(([id, c]) => [id, c.to])), [corrections])
  useEffect(() => {
    if (!Object.keys(correctionMap).length) return
    setSceneDoc((d) => (d ? relabelDoc(d, correctionMap) : d))
    setSceneFt((d: unknown) => (d ? relabelDoc(d, correctionMap) : d))
  }, [correctionMap, sceneDoc, sceneFt])
  useMemo(() => {
    // idempotent; runs during render so the viewer repaints with the new classes
    if (voxels) for (const [id, to] of Object.entries(correctionMap)) { const k = sceneIndex.get(id); if (k !== undefined) voxels.relabel(k, to) }
  }, [voxels, correctionMap, sceneIndex])

  const relabel = (k: number, to: string) => {
    const o = sceneDoc?.objects[k]
    if (!o || to === o.class) return
    const from = corrections[o.id]?.from ?? o.class
    setCorrections((c) => { const n = { ...c }; if (to === from) delete n[o.id]; else n[o.id] = { from, to }; return n })
    if (to === from) {
      voxels?.relabel(k, to)
      setSceneDoc((d) => (d ? relabelDoc(d, { [o.id]: to }) : d))
      setSceneFt((d: unknown) => (d ? relabelDoc(d, { [o.id]: to }) : d))
    }
    setConfirmed((c) => (c.includes(o.id) ? c : [...c, o.id]))
  }
  const toggleConfirm = (id: string) => setConfirmed((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]))
  const setAttr = (id: string, patch: Attrs) => setAttrs((a) => ({ ...a, [id]: { ...a[id], ...patch } }))

  const labelRecords = () => (sceneDoc?.objects ?? []).map((o) => {
    const ph = physicalOf(o, sceneUnit, attrs[o.id])
    return {
      id: o.id, class: o.class,
      label_source: corrections[o.id] ? 'corrected' : confirmed.includes(o.id) ? 'confirmed' : 'segmentation',
      ...(corrections[o.id] ? { corrected_from: corrections[o.id].from } : {}),
      segmentation_confidence: typeof o.confidence === 'number' ? o.confidence : null,
      material: ph.material, condition: attrs[o.id]?.condition ?? null, notes: attrs[o.id]?.notes ?? null,
      mass_kg_estimate: Math.round(ph.mass * 10) / 10, friction: ph.friction,
      bbox_min: o.bbox_min, bbox_max: o.bbox_max,
    }
  })
  const exportLabels = (kind: 'json' | 'md') => {
    if (!sceneDoc) return
    const rows = labelRecords()
    const base = (fileName ?? 'scene').replace(/\.[a-z0-9]+$/i, '').replace(/[^\w -]+/g, '').trim() || 'scene'
    if (kind === 'json') {
      void saveFile(`${base} labels.json`, JSON.stringify({ source: fileName, units: sceneDoc.meta?.units ?? 'm', exported: new Date().toISOString(), objects: rows }, null, 2), 'application/json')
      return
    }
    const md = [`# Labels: ${fileName ?? 'scene'}`, '', `${Object.keys(corrections).length} corrected, ${confirmed.length} reviewed, ${rows.length} objects. Mass is an estimate.`, '',
      '| id | class | source | confidence | material | condition | mass (lb) | notes |', '|---|---|---|---|---|---|---|---|',
      ...rows.map((r) => `| ${r.id} | ${nice(r.class)} | ${r.label_source}${r.corrected_from ? ` (was ${nice(r.corrected_from)})` : ''} | ${r.segmentation_confidence === null ? '' : `${Math.round(r.segmentation_confidence * 100)}%`} | ${r.material} | ${r.condition ?? ''} | ${Math.round(r.mass_kg_estimate * 2.20462)} | ${(r.notes ?? '').replace(/\|/g, '/').replace(/\n/g, ' ')} |`)].join('\n')
    void saveFile(`${base} labels.md`, md + '\n', 'text/markdown')
  }
  const exportMJCF = () => {
    if (!sceneDoc) return
    const base = (fileName ?? 'scene').replace(/\.[a-z0-9]+$/i, '').replace(/[^\w -]+/g, '').trim() || 'scene'
    void saveFile(`${base} mujoco.xml`, toMJCF(sceneDoc, sceneUnit, (id) => attrs[id], base), 'application/xml')
  }

  const selectedSegIndex = useMemo(() => (selected ? objects.findIndex((o) => o.id === selected.id) : -1), [selected, objects])
  const selectionBoxes = useMemo(() => {
    const out: THREE.Box3[] = []
    if (selected) out.push(boxOf(selected))
    if (selModel) {
      const b = designModels[selModel.index]?.elementBox(selModel.el)
      if (b) out.push(b)
    }
    if (selectedScene.length <= 12) {
      for (const k of selectedScene) if (sceneBoxes[k]) out.push(sceneBoxes[k])
    } else {
      // a whole system: one box around it
      const b = new THREE.Box3()
      for (const k of selectedScene) if (sceneBoxes[k]) b.union(sceneBoxes[k])
      if (!b.isEmpty()) out.push(b)
    }
    return out
    // modelsRev: the element box moves with its model
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, selectedScene, sceneBoxes, selModel, designModels, modelsRev])

  const objectBounds = useCallback(
    (pick: Pick) => {
      if (!pick) return null
      if (pick.kind === 'seg') return objects[pick.index] ? boxOf(objects[pick.index]) : null
      if (pick.kind === 'model') return designModels[pick.index]?.elementBox(pick.el) ?? null
      return sceneBoxes[pick.index]?.clone() ?? null
    },
    [objects, sceneBoxes, designModels],
  )

  const onPick = useCallback(
    (pick: Pick, mods: { shift: boolean; ctrl: boolean }) => {
      if (!pick) {
        if (!mods.shift) { setSelected(null); setSelectedScene([]); setSelModel(null) }
        return
      }
      if (pick.kind === 'model') {
        setSelected(null)
        setSelectedScene([])
        setSelModel({ index: pick.index, el: pick.el })
        return
      }
      setSelModel(null)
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
  const brain = useMemo(() => (sceneFt ? new SceneBrain(sceneFt, kg) : null), [sceneFt, kg])
  const knowledgePrompt = useMemo(() => (kg ? kgPrompt(kg) : ''), [kg])
  const hits = useMemo<Hit[]>(() => (askFocus && !asking
    ? searchScene(sceneDoc, question, 7, { unit: sceneUnit, attrs: (id) => ({ ...attrs[id], reviewed: confirmed.includes(id) ? 'yes' : 'no' }) })
    : []), [sceneDoc, question, askFocus, asking, sceneUnit, attrs, confirmed])
  useEffect(() => setHitIndex(-1), [question])

  const unionOf = useCallback((idx: number[]) => {
    const b = new THREE.Box3()
    for (const k of idx) if (sceneBoxes[k]) b.union(sceneBoxes[k])
    return b
  }, [sceneBoxes])

  // ------------------------------------------------------------------ the page's spatial tools
  const payloadInfo = useCallback((p: number): { label: string; id?: string; cls?: string; k?: number } => {
    if (p < 0) return { label: 'building shell (walls, floor, roof)', cls: 'building' }
    if (p >= MODEL_BASE) {
      const m = designModels[Math.floor((p - MODEL_BASE) / MODEL_SPAN)]
      const e = m?.element((p - MODEL_BASE) % MODEL_SPAN)
      return e ? { label: `${e.name}${e.category ? ` (${e.category})` : ''} · ${m!.name}`, cls: e.category || 'model element' } : { label: 'model element' }
    }
    if (p >= SCENE_BASE) {
      const k = p - SCENE_BASE, o = sceneDoc?.objects[k]
      return o ? { label: `${o.id} ${nice(o.class)}`, id: o.id, cls: o.class, k } : { label: 'object' }
    }
    const sg = objects[p]
    return sg ? { label: `${sg.id} ${sg.label}`, id: sg.id, cls: sg.label } : { label: 'object' }
  }, [sceneDoc, objects, designModels])

  /** What the view shows (Pts3D-LLM: rays through image patches -> 3-D points -> objects). */
  const viewReport = useCallback(() => {
    const a = apiRef.current
    if (!a) return { error: 'The 3-D view is not ready' }
    const { hits, sky } = viewObjects(a.ctl, 32, 20)
    const f = toFt(a.ctl.camera.position)
    const d = a.ctl.forward().clone().transformDirection(sceneInv)
    const heading = Math.round(((Math.atan2(d.x, d.y) * 180) / Math.PI + 360) % 360)
    const pitch = Math.round((Math.asin(Math.max(-1, Math.min(1, d.z))) * 180) / Math.PI)
    const visible = hits.map((h) => {
      const i = payloadInfo(h.payload)
      return { object: i.label, class: i.cls ?? 'object', where: whereOnScreen(h.sx, h.sy), share_pct: Math.round(h.share * 1000) / 10, distance_ft: r1(h.dist / M_PER_FT) }
    }).sort((x, y) => y.share_pct - x.share_pct)
    return { camera: { x_ft: r1(f.x), y_ft: r1(f.y), eye_above_floor_ft: r1(f.z), heading_deg: heading, pitch_deg: pitch }, visible, nothing_pct: Math.round(sky * 100) }
  }, [toFt, sceneInv, payloadInfo])

  const viewContext = useCallback(() => {
    const r = viewReport()
    if ('error' in r) return ''
    const c = r.camera
    const items = [...r.visible].sort((x, y) => x.share_pct - y.share_pct).slice(-40)
    const pinLines = pins.map((x) => `- ${x.name}: x ${r1(x.ft.x)} ft, y ${r1(x.ft.y)} ft, z ${r1(x.ft.z)} ft above the floor, on ${x.what}`)
    return `Current view: camera at x ${c.x_ft} ft, y ${c.y_ft} ft, eye ${ftIn(c.eye_above_floor_ft * M_PER_FT)} above the floor, heading ${c.heading_deg}° (0° = +y of the plan, 90° = +x), pitched ${Math.abs(c.pitch_deg)}° ${c.pitch_deg < 0 ? 'down' : 'up'}.
Objects in view, smallest first (where on screen, share of the view, nearest distance):
${items.map((v) => `- ${v.object}: ${v.where}, ${v.share_pct}%, ${ftIn(v.distance_ft * M_PER_FT)}`).join('\n')}${r.nothing_pct ? `\nNothing (sky, outside the model): ${r.nothing_pct}% of the view.` : ''}${pinLines.length ? `\nPinned points (the user can refer to them by name; use point_info for what is there):\n${pinLines.join('\n')}` : ''}`
  }, [viewReport, pins])

  const viewAnswer = useCallback((): Answer => {
    const r = viewReport()
    if ('error' in r) return { text: `${r.error}.`, mode: 'rules', tools: ['whats_in_view'], ids: [], marks: [], stay: true }
    const objs = r.visible.filter((v) => v.class !== 'building')
    const shell = r.visible.find((v) => v.class === 'building')
    const top = objs.slice(0, 6)
    const ids = top.map((v) => v.object.split(' ')[0]).filter((id) => sceneIndex.has(id))
    const text = !objs.length
      ? `Only the building shell is in view${shell ? ` (${shell.share_pct}% of the picture)` : ''}.`
      : `In view, largest first: ${top.map((v) => `${v.object} (${v.where}, ${v.share_pct}% of the view, ${ftIn(v.distance_ft * M_PER_FT)} away)`).join('; ')}${objs.length > top.length ? `; and ${objs.length - top.length} smaller objects` : ''}.${shell ? ` The building shell fills ${shell.share_pct}%.` : ''}`
    const lead = !objs.length ? text : `You're looking at ${ids.length ? listOf(ids.slice(0, 4)) : top[0].object}${objs.length > 4 ? ` and ${objs.length - Math.min(4, ids.length || 1)} more` : ''}.`
    return { text: lead === text ? text : `${lead}\n${text}`, lead, mode: 'rules', tools: ['whats_in_view'], ids, focus: ids, marks: [], stay: true }
  }, [viewReport, sceneIndex])

  const routeReport = useCallback((target: string, chair: boolean) => {
    const a = apiRef.current, index = a?.index()
    if (!a || !index || !sceneDoc) return { error: 'The model is not ready for routing' }
    const cam = a.ctl.camera.position
    type Goal = { box: THREE.Box3; label: string; k?: number }
    const nearest = (c: Goal[]) => c.filter((g) => !g.box.isEmpty()).sort((x, y) => x.box.distanceToPoint(cam) - y.box.distanceToPoint(cam))[0]
    const objGoal = (k: number): Goal => ({ box: sceneBoxes[k], label: `${sceneDoc.objects[k].id} ${nice(sceneDoc.objects[k].class)}`, k })
    const q = target.trim().replace(/[?.!]+$/, '').replace(/^(the|a|an)\s+/i, '').replace(/^(nearest|closest)\s+/i, '')
    let goal: Goal | undefined
    const pin = pins.find((x) => x.name.toLowerCase() === q.toLowerCase())
    if (pin) goal = { box: new THREE.Box3(pin.p.clone(), pin.p.clone()).expandByScalar(0.05), label: pin.name }
    else if (/\b(exit|door|doors|way out|outside|dock)\b/i.test(q)) {
      const env = (sceneDoc.envelope ?? {}) as { footprint?: number[] }
      const fy = Number(env.footprint?.[1] ?? 0) * sceneUnit / M_PER_FT
      const doors = ((brain?.tools.T.get_doors() as { doors?: { id: string; center: number[]; width: number; height?: number }[] } | undefined)?.doors ?? [])
      goal = nearest(doors.map((dr) => {
        const [cx, cy] = dr.center, hw = dr.width / 2
        const alongX = Math.abs(cy) < 3 || Math.abs(cy - fy) < 3
        return { box: new THREE.Box3().setFromPoints([fromFt(cx - (alongX ? hw : 1), cy - (alongX ? 1 : hw), 0), fromFt(cx + (alongX ? hw : 1), cy + (alongX ? 1 : hw), dr.height ?? 7)]), label: `door ${dr.id}` }
      }))
    } else if (/^(it|this|that|here|selection|the selection|selected)$/i.test(q) && selectedScene.length) {
      goal = nearest(selectedScene.map(objGoal))
    } else {
      const idTok = q.split(/\s+/).map((w) => w.toUpperCase()).find((w) => sceneIndex.has(w))
      if (idTok) goal = objGoal(sceneIndex.get(idTok)!)
      else {
        const STOP = new Set(['the', 'and', 'for', 'with', 'from', 'near', 'over', 'nearest', 'closest', 'one', 'please'])
        const words = q.split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w.toLowerCase())).reverse()
        const hit = searchScene(sceneDoc, q, 12)[0] ?? words.map((w) => searchScene(sceneDoc, w, 12)[0]).find(Boolean)
        if (hit) goal = nearest(hit.indices.map(objGoal))
      }
    }
    if (!goal) return { error: `Could not find "${target.trim()}" in the model` }
    const r = findRoute(index, cam, goal.box, floorWorld, chair ? WHEELCHAIR : WALKER)
    if (!r) return { error: `No ${chair ? 'wheelchair-accessible' : 'walkable'} route to ${goal.label} from here` }
    setRoute({ points: r.points, length: r.length, label: goal.label, wheelchair: chair })
    if (goal.k !== undefined) { setSelected(null); setSelectedScene([goal.k]) }
    // from outside or above the building, frame the route; standing inside, stay put and follow it
    const standing = index.bounds.containsPoint(cam) && cam.y - floorWorld < 3
    if (a.ctl.tool !== 'walk' && !standing) {
      const b = new THREE.Box3().setFromPoints(r.points)
      b.max.y += 2.5
      setFlyTo((f) => ({ box: b.expandByScalar(1.5), n: (f?.n ?? 0) + 1 }))
    }
    return { target: goal.label, length_ft: r1(r.length / M_PER_FT), walk_time_s: Math.round(r.length / (chair ? 0.9 : 1.2)), turns: Math.max(0, r.points.length - 2), wheelchair: chair }
  }, [sceneDoc, sceneBoxes, sceneIndex, sceneUnit, selectedScene, brain, fromFt, floorWorld, pins])

  const routeAnswer = useCallback((q: string): Answer => {
    const m = /\b(?:to|towards?)\s+(.+)$/i.exec(q)
    const chair = wheelchair || /wheelchair|accessible|\bada\b/i.test(q)
    const target = (m?.[1] ?? q).replace(/\b(by|in|with|using)\s+(a\s+)?wheelchair\b|\bwheelchair[- ]accessible\b|\baccessible\b|\bplease\b/gi, '').trim()
    const r = routeReport(target, chair)
    if ('error' in r) return { text: `${r.error}.`, mode: 'rules', tools: ['route_to'], ids: [], marks: [], stay: true }
    const id = r.target.split(' ')[0]
    const lead = `${r.wheelchair ? 'Wheelchair route' : 'Route'} to ${r.target}: ${ftIn(r.length_ft * M_PER_FT)}, about ${fmtDur(r.walk_time_s)}.`
    return {
      text: `${lead}\nIt is drawn on the floor${r.turns ? ` with ${r.turns} turn${r.turns === 1 ? '' : 's'}` : ''}. Press Walk it to follow it in first person.`,
      lead, mode: 'rules', tools: ['route_to'], ids: sceneIndex.has(id) ? [id] : [], focus: sceneIndex.has(id) ? [id] : [], marks: [], stay: true,
    }
  }, [routeReport, wheelchair, sceneIndex])

  /** The what-if box: placed at `centre` (world), or on the first open floor area that fits. */
  const runFit = useCallback((centre: THREE.Vector3 | null, d: { w: number; d: number; h: number }): FitInfo | { error: string } => {
    const index = apiRef.current?.index()
    if (!index) return { error: 'The model is not ready' }
    let c = centre, w = d.w, dd = d.d
    if (!c) {
      const r = brain?.tools.T.find_free_floor({ width: d.w, depth: d.d, limit: 12 }) as { areas?: { x_min: number; y_min: number; x_max: number; y_max: number }[] } | undefined
      // of the open areas that fit, the one nearest to where the camera looks
      const a = apiRef.current
      let near = a ? a.ctl.camera.position.clone() : null
      if (a) {
        const rr = a.ctl.dom.getBoundingClientRect()
        near = a.ctl.pick(rr.left + rr.width / 2, rr.top + rr.height / 2)?.point ?? near
      }
      const mid = (x: { x_min: number; y_min: number; x_max: number; y_max: number }) => fromFt((x.x_min + x.x_max) / 2, (x.y_min + x.y_max) / 2, 0)
      const ar = near ? [...(r?.areas ?? [])].sort((p1, p2) => mid(p1).distanceTo(near!) - mid(p2).distanceTo(near!))[0] : r?.areas?.[0]
      if (!ar) return { error: `No open floor area of ${feet(d.w * M_PER_FT)} × ${feet(d.d * M_PER_FT)}` }
      c = fromFt((ar.x_min + ar.x_max) / 2, (ar.y_min + ar.y_max) / 2, 0)
      if (Math.abs(ar.x_max - ar.x_min - d.w) > Math.abs(ar.x_max - ar.x_min - d.d)) [w, dd] = [d.d, d.w]
    }
    // scene x runs along world x and scene y along world z (Z-up to Y-up): the box is axis-aligned
    const f = checkFit(index, c, w * M_PER_FT, dd * M_PER_FT, d.h * M_PER_FT, floorWorld)
    const clashes = [...f.clashes.entries()].map(([p, n]) => ({ ...payloadInfo(p), cells: n }))
      .filter((x) => x.cls !== 'floor').sort((x, y) => y.cells - x.cells).map((x) => ({ label: x.label, k: x.k, cells: x.cells }))
    const info: FitInfo = {
      box: f.box, ok: clashes.length === 0, clashes, headroom: f.headroom,
      overhead: f.overhead !== null && f.overhead >= 0 ? payloadInfo(f.overhead).label : f.overhead === -1 ? 'the roof structure' : null,
      centre: c.clone(), dims: { w, d: dd, h: d.h },
    }
    setFit(info)
    setFitMsg(null)
    return info
  }, [brain, fromFt, floorWorld, payloadInfo])

  const fitReport = useCallback((i: Record<string, unknown>) => {
    const d = { w: Number(i.width_ft), d: Number(i.depth_ft), h: Number(i.height_ft) }
    if (![d.w, d.d, d.h].every((v) => Number.isFinite(v) && v > 0)) return { error: 'width_ft, depth_ft and height_ft are required' }
    setDims(d)
    const c = typeof i.x_ft === 'number' && typeof i.y_ft === 'number' ? fromFt(i.x_ft, i.y_ft, 0) : null
    const r = runFit(c, d)
    if ('error' in r) return r
    setFlyTo((f) => ({ box: r.box.clone().expandByScalar(2), n: (f?.n ?? 0) + 1 }))
    const cf = toFt(r.centre)
    return {
      fits: r.ok, box_ft: { width: r.dims.w, depth: r.dims.d, height: r.dims.h }, centre_ft: { x: r1(cf.x), y: r1(cf.y) },
      clashes: r.clashes.slice(0, 12).map((x) => x.label), headroom_above_ft: r.headroom === null ? null : r1(r.headroom / M_PER_FT), overhead: r.overhead,
    }
  }, [fromFt, toFt, runFit])

  const fitAnswer = useCallback((q: string): Answer | null => {
    const n = [...q.matchAll(/(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]))
    if (n.length < 2) return null
    const d = { w: n[0], d: n[1], h: n[2] ?? dims.h }
    let centre: THREE.Vector3 | null = null
    const a = apiRef.current
    if (a && /\b(here|there|in view|in front)\b/i.test(q)) {
      const r = a.ctl.dom.getBoundingClientRect()
      centre = a.ctl.pick(r.left + r.width / 2, r.top + r.height / 2)?.point ?? null
    }
    setDims(d)
    const r = runFit(centre, d)
    if ('error' in r) return { text: `${r.error}.`, mode: 'rules', tools: ['find_free_floor', 'check_fit'], ids: [], marks: [], stay: true }
    setFlyTo((f) => ({ box: r.box.clone().expandByScalar(2), n: (f?.n ?? 0) + 1 }))
    const cf = toFt(r.centre)
    const size = `${feet(r.dims.w * M_PER_FT)} × ${feet(r.dims.d * M_PER_FT)} × ${feet(r.dims.h * M_PER_FT)}`
    const head = r.headroom === null ? 'nothing above it in the scan' : `${ftIn(r.headroom)} of headroom above it${r.overhead ? ` (to ${r.overhead})` : ''}`
    const clashIds = r.clashes.map((x) => x.label.split(' ')[0]).filter((x) => sceneIndex.has(x))
    const lead = r.ok
      ? `Yes, a ${size} box fits ${centre ? 'there' : `at x ${r1(cf.x)} ft, y ${r1(cf.y)} ft`}.`
      : `No, it would hit ${r.clashes.slice(0, 3).map((x) => x.label.split(' ')[0]).join(', ')}${r.clashes.length > 3 ? ` and ${r.clashes.length - 3} more` : ''}.`
    const text = r.ok
      ? `A ${size} box fits ${centre ? 'there' : 'on open floor'} at x ${r1(cf.x)} ft, y ${r1(cf.y)} ft: nothing in the scan is in the way, with ${head}. It is shown green; open Layout check to move or turn it.`
      : `A ${size} box ${centre ? 'there' : 'at'} x ${r1(cf.x)} ft, y ${r1(cf.y)} ft would clash with ${r.clashes.slice(0, 5).map((x) => x.label).join(', ')}${r.clashes.length > 5 ? ` and ${r.clashes.length - 5} more` : ''}. It is shown red; ${head}.`
    return { text: `${lead}\n${text}`, lead, mode: 'rules', tools: centre ? ['check_fit'] : ['find_free_floor', 'check_fit'], ids: clashIds.slice(0, 8), focus: clashIds.slice(0, 8), marks: [], stay: true }
  }, [dims.h, runFit, toFt, sceneIndex])

  /** Bambu-style exact point query: the voxel at (x, y, z) ft, the floor below, the clearance above, what is near. */
  const pointInfo = useCallback((x: number, y: number, z: number) => {
    const index = apiRef.current?.index()
    if (!index) return { error: 'The model is not ready' }
    const w = fromFt(x, y, z)
    const half = index.cell * 0.5
    const at = index.payloadsInBox(w.clone().subScalar(half * 0.99), w.clone().addScalar(half * 0.99))
    const atLabel = [...at.keys()].map((pp) => payloadInfo(pp).label)
    const floor = index.floorBelow(w.x, w.y, w.z, 200, 0)
    let above: number | null = null, aboveWhat: string | null = null
    for (let yy = w.y + index.cell; yy < index.bounds.max.y + index.cell; yy += index.cell) {
      const f = index.payloadsInBox(new THREE.Vector3(w.x - half, yy, w.z - half), new THREE.Vector3(w.x + half, yy + index.cell * 0.99, w.z + half))
      if (f.size) { above = yy - w.y; aboveWhat = payloadInfo([...f.keys()][0]).label; break }
    }
    const near = index.payloadsInBox(w.clone().subScalar(1.5), w.clone().addScalar(1.5))
    const cell = cellOf(w)
    return {
      point_ft: { x: r1(x), y: r1(y), z: r1(z) }, voxel_cell: cell ? { i: cell[0], j: cell[1], layer: cell[2] } : null,
      occupied: at.size > 0, at: atLabel,
      floor_below_ft: floor === null ? null : r1((w.y - floor) / M_PER_FT),
      clear_above_ft: above === null ? null : r1(above / M_PER_FT), above: aboveWhat,
      within_5_ft: [...near.entries()].sort((p1, p2) => p2[1] - p1[1]).slice(0, 8).map(([pp]) => payloadInfo(pp).label),
    }
  }, [fromFt, payloadInfo, cellOf])

  const addPin = useCallback((world: THREE.Vector3, ftPos?: { x: number; y: number; z: number }) => {
    const ft = ftPos ?? toFt(world)
    const info = pointInfo(ft.x, ft.y, ft.z)
    const what = 'error' in info ? 'the model' : info.at[0] ?? (info.within_5_ft[0] ? `open space near ${info.within_5_ft[0]}` : 'open space')
    setPins((ps) => {
      let n = ps.length + 1
      while (ps.some((x) => x.name === `P${n}`)) n++
      return [...ps, { name: `P${n}`, p: world.clone(), ft: { x: r1(ft.x), y: r1(ft.y), z: r1(ft.z) }, cell: cellOf(world), what }]
    })
  }, [toFt, pointInfo, cellOf])
  const onPoint = useCallback((hit: RayHit) => {
    // the voxel itself: half a cell into the surface that was clicked, snapped to the cell centre
    const index = apiRef.current?.index()
    const inside = hit.point.clone().addScaledVector(hit.normal, -(index?.cell ?? 0.1) * 0.5)
    const c = cellOf(inside)
    const centre = c && voxels ? new THREE.Vector3(c[0] + 0.5, c[1] + 0.5, c[2] + 0.5).applyMatrix4(voxels.matrix) : hit.point
    addPin(centre)
  }, [addPin, cellOf, voxels])
  // pins saved for this file come back once the model is ready
  useEffect(() => {
    if (!api || !voxels || !storedPins.current?.length) return
    const saved = storedPins.current
    storedPins.current = []
    setPins(saved.map((x) => {
      const p = fromFt(x.ft.x, x.ft.y, x.ft.z)
      return { name: x.name, p, ft: x.ft, cell: cellOf(p), what: '' }
    }))
  }, [api, voxels, fromFt, cellOf])

  const pointAnswer = useCallback((q: string): Answer | null => {
    const pin = pins.find((x) => new RegExp(`\\b${x.name}\\b`, 'i').test(q))
    let ft = pin?.ft
    if (!ft) {
      const m = /(-?\d+(?:\.\d+)?)\s*(?:ft|')?\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*(?:ft|')?\s*[, ]\s*(-?\d+(?:\.\d+)?)/.exec(q)
      if (!m || !/\b(at|point|coordinate|xyz|x\s*=)/i.test(q)) return null
      ft = { x: Number(m[1]), y: Number(m[2]), z: Number(m[3]) }
    }
    const r = pointInfo(ft.x, ft.y, ft.z)
    if ('error' in r) return { text: `${r.error}.`, mode: 'rules', tools: ['point_info'], ids: [], marks: [], stay: true }
    const name = pin ? `${pin.name} (x ${r.point_ft.x}, y ${r.point_ft.y}, z ${r.point_ft.z} ft)` : `x ${r.point_ft.x}, y ${r.point_ft.y}, z ${r.point_ft.z} ft`
    const cell = r.voxel_cell ? ` Voxel cell ${r.voxel_cell.i}, ${r.voxel_cell.j}, layer ${r.voxel_cell.layer}.` : ' It is outside the voxel grid.'
    const text = `${name}: ${r.occupied ? `inside ${r.at.join(', ')}` : 'open space'}.${cell}${r.floor_below_ft !== null ? ` ${ftIn(r.floor_below_ft * M_PER_FT)} above the surface below it.` : ''}${r.clear_above_ft !== null ? ` ${ftIn(r.clear_above_ft * M_PER_FT)} clear above it, to ${r.above}.` : ' Nothing above it.'}${r.within_5_ft.length ? ` Within 5 ft: ${r.within_5_ft.join(', ')}.` : ''}`
    if (!pin) addPin(fromFt(ft.x, ft.y, ft.z), ft)
    const ids = r.within_5_ft.map((l) => l.split(' ')[0]).filter((id) => sceneIndex.has(id)).slice(0, 4)
    const lead = `${pin ? pin.name : 'That point'} is ${r.occupied ? `inside ${r.at[0]}` : 'open space'}${r.clear_above_ft !== null ? `, ${ftIn(r.clear_above_ft * M_PER_FT)} clear above` : ''}.`
    const atIds = r.at.map((l) => l.split(' ')[0]).filter((id) => sceneIndex.has(id))
    return { text: `${lead}\n${text}`, lead, mode: 'rules', tools: ['point_info'], ids, focus: [...new Set([...atIds, ...ids])], marks: [], stay: true }
  }, [pins, pointInfo, addPin, fromFt, sceneIndex])

  // ------------------------------------------------------------------ automated clash tests
  /** a box in scene feet (z above the floor) as a world box */
  const worldBoxOf = useCallback((b: BoxFt) => {
    const pts: THREE.Vector3[] = []
    for (const x of [b.min[0], b.max[0]]) for (const y of [b.min[1], b.max[1]]) for (const z of [b.min[2], b.max[2]]) pts.push(fromFt(x, y, z))
    return new THREE.Box3().setFromPoints(pts)
  }, [fromFt])
  /** voxel check: cells of a and of b inside the shared region (grown by a cell, so touching counts) */
  const confirmClash = useCallback((a: string, b: string, box: BoxFt) => {
    const index = apiRef.current?.index()
    const ka = sceneIndex.get(a), kb = sceneIndex.get(b)
    if (!index || ka === undefined || kb === undefined || !voxels) return null
    const w = worldBoxOf(box).expandByScalar(index.cell)
    const m = index.payloadsInBox(w.min, w.max)
    return Math.min(m.get(SCENE_BASE + ka) ?? 0, m.get(SCENE_BASE + kb) ?? 0)
  }, [sceneIndex, voxels, worldBoxOf])
  const runClash = useCallback((tests?: ClashTest[]) => {
    if (!sceneFt) return null
    const r = runClashTests(sceneFt as SceneFt, { tests: tests ?? clashTests, confirm: confirmClash, previous: clashRun?.clashes ?? clashPrev.current })
    setClashRun(r)
    return r
  }, [sceneFt, clashTests, confirmClash, clashRun])
  // automatic: whenever the model, its labels or the test settings change (a few ms on a typical scan)
  const runClashRef = useRef(runClash)
  runClashRef.current = runClash
  useEffect(() => {
    if (!sceneFt) return
    const t = window.setTimeout(() => runClashRef.current(), 250)
    return () => window.clearTimeout(t)
  }, [sceneFt, clashTests, api])
  const clashOpen = useMemo(() => (clashRun?.clashes ?? []).filter((c) => c.status !== 'resolved' && c.status !== 'approved'), [clashRun])
  const pickedClash = useMemo(() => clashRun?.clashes.find((c) => c.id === clashPick) ?? null, [clashRun, clashPick])
  const clashBoxDrawn = useMemo(() => (pickedClash ? worldBoxOf(pickedClash.box).expandByScalar(0.05) : null), [pickedClash, worldBoxOf])
  const showClash = useCallback((c: Clash) => {
    setClashPick(c.id)
    const ids = [c.a, c.b].filter((x) => sceneIndex.has(x))
    const idx = ids.map((x) => sceneIndex.get(x)!)
    setSelected(null)
    setSelectedScene(idx)
    setCallouts(ids)
    setCalloutOn(null)
    setFlyTo((f) => ({ box: worldBoxOf(c.box).expandByScalar(3), n: (f?.n ?? 0) + 1 }))
  }, [sceneIndex, worldBoxOf])
  const setClashStatus = useCallback((id: string, status: Status, note?: string) => {
    setClashRun((r) => (r ? { ...r, clashes: r.clashes.map((c) => (c.id === id ? { ...c, status, ...(note !== undefined ? { note } : {}) } : c)) } : r))
  }, [])
  const exportClashes = () => {
    if (!clashRun) return
    const base = (fileName ?? 'scene').replace(/\.[a-z0-9]+$/i, '').replace(/[^\w -]+/g, '').trim() || 'scene'
    void saveFile(`${base} clashes.csv`, toCSV(clashRun.clashes, clashTests), 'text/csv')
  }
  const clashReport = useCallback((i: Record<string, unknown>) => {
    let tests = clashTests
    const want = Array.isArray(i.tests) ? (i.tests as unknown[]).map(String) : null
    const set = (i.settings && typeof i.settings === 'object' ? i.settings : {}) as Record<string, unknown>
    if (want?.length || Object.keys(set).length) {
      tests = clashTests.map((t) => ({ ...t, on: want?.length ? want.includes(t.id) : t.on, value: Number.isFinite(Number(set[t.id])) ? Number(set[t.id]) : t.value }))
      setClashTests(tests)
    }
    const r = runClash(tests)
    if (!r) return { error: 'No scene graph to test' }
    return clashSummary(r, tests)
  }, [clashTests, runClash])
  const clashAnswer = useCallback((): Answer => {
    const r = runClash()
    if (!r) return { text: 'There is no scene graph to test yet.', mode: 'rules', tools: ['run_clash_tests'], ids: [], marks: [], stay: true }
    const open = r.clashes.filter((c) => c.status !== 'resolved' && c.status !== 'approved')
    const on = clashTests.filter((t) => t.on)
    if (!open.length) {
      const tight = on.map((t) => ({ t, c: r.perTest[t.id]?.closest })).filter((x) => x.c).sort((p, q) => p.c!.margin_in - q.c!.margin_in)[0]
      const lead = `No clashes in ${on.length} tests${tight ? `; the closest call is ${tight.c!.text} (${tight.t.name.toLowerCase()})` : ''}.`
      const rest = on.map((t) => `${t.name}: passes${r.perTest[t.id]?.closest ? `, closest ${r.perTest[t.id]!.closest!.text}` : ''}`).join('.\n')
      return { text: `${lead}\n${rest}.\nChecked ${r.pairsChecked} pairs in ${Math.max(1, Math.round(r.ms))} ms.`, lead, mode: 'rules', tools: ['run_clash_tests'], ids: tight ? [tight.c!.a, tight.c!.b].filter((x) => sceneIndex.has(x)) : [], focus: tight ? [tight.c!.a, tight.c!.b].filter((x) => sceneIndex.has(x)) : [], marks: [], stay: true }
    }
    const fresh = open.filter((c) => c.status === 'new').length
    const w = open[0]
    showClash(w)
    const lead = `${open.length} open clash${open.length === 1 ? '' : 'es'}${fresh ? ` (${fresh} new)` : ''}; the worst is ${w.id}: ${w.why}`
    const rest = open.slice(0, 8).map((c) => `${c.id} ${c.label}: ${c.why}`).join('\n')
    return { text: `${lead}\n${rest}`, lead, mode: 'rules', tools: ['run_clash_tests'], ids: [...new Set(open.flatMap((c) => [c.a, c.b]))].filter((x) => sceneIndex.has(x)), focus: [w.a, w.b].filter((x) => sceneIndex.has(x)), marks: [], stay: true }
  }, [runClash, clashTests, sceneIndex, showClash])

  // Claude's page tools call the latest versions of these
  const pageFns = useRef({ viewReport, routeReport, fitReport, pointInfo, wheelchair, clashReport, clashRun, showClash, setClashStatus })
  useEffect(() => { pageFns.current = { viewReport, routeReport, fitReport, pointInfo, wheelchair, clashReport, clashRun, showClash, setClashStatus } })
  const pageTools = useMemo<PageTool[]>(() => [
    { name: 'whats_in_view', description: "What the user's current view shows: camera position (scene feet, heading, pitch) and the objects in view with screen position, share of the view and nearest distance (ft), largest first.", inputSchema: { type: 'object', properties: {} }, execute: () => pageFns.current.viewReport() },
    { name: 'route_to', description: 'Draw a walkable route on the floor from the camera to a target (an object id like R2 or M14, a class like "nearest column", "nearest exit", a system id, or a pin like P1) and report its length (ft) and walking time. wheelchair: plan for a wheelchair (wider path, no steps). The user can then walk it.', inputSchema: { type: 'object', properties: { target: { type: 'string' }, wheelchair: { type: 'boolean' } }, required: ['target'] }, execute: (i) => pageFns.current.routeReport(String(i.target ?? ''), typeof i.wheelchair === 'boolean' ? i.wheelchair : pageFns.current.wheelchair) },
    { name: 'check_fit', description: 'Place a box of width x depth x height (feet) standing on the floor and check it against the scan: objects it would clash with and the headroom above it. x_ft / y_ft: box centre on the plan (scene feet); omit them to use the first open floor area that fits. Shows the box in the model.', inputSchema: { type: 'object', properties: { width_ft: { type: 'number' }, depth_ft: { type: 'number' }, height_ft: { type: 'number' }, x_ft: { type: 'number' }, y_ft: { type: 'number' } }, required: ['width_ft', 'depth_ft', 'height_ft'] }, execute: (i) => pageFns.current.fitReport(i) },
    { name: 'run_clash_tests', description: `Run the automated clash tests (a few ms): counts per test, each test's closest call, and the worst open clashes (id, objects, penetration or gap in inches, location ft, status). Tests: ${DEFAULT_TESTS.map((t) => `${t.id} (${t.value} ${t.unit})`).join(', ')}. Optional: tests (ids to run); settings ({test id: value} in that test's unit; a negative hard-test value requires that much clearance).`, inputSchema: { type: 'object', properties: { tests: { type: 'array', items: { type: 'string' } }, settings: { type: 'object' } } }, execute: (i) => pageFns.current.clashReport(i) },
    { name: 'list_clashes', description: 'Clashes from the last run, worst first, optionally filtered by test id, status (new, active, reviewed, approved, resolved) or an object id they involve.', inputSchema: { type: 'object', properties: { test: { type: 'string' }, status: { type: 'string' }, object: { type: 'string' }, limit: { type: 'number' } } }, execute: (i) => {
      const r = pageFns.current.clashRun
      if (!r) return { error: 'Run run_clash_tests first' }
      const o = i.object ? String(i.object).toUpperCase() : null
      const hits = r.clashes.filter((c) => (!i.test || c.test === i.test) && (!i.status || c.status === i.status) && (!o || c.a === o || c.b === o))
      return { count: hits.length, clashes: hits.slice(0, Math.min(40, Number(i.limit) || 15)).map(clashBrief) }
    } },
    { name: 'show_clash', description: 'Show one clash in the 3-D view: frames it, highlights and numbers its two objects, and outlines where they meet.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }, execute: (i) => {
      const c = pageFns.current.clashRun?.clashes.find((x) => x.id === String(i.id).toUpperCase())
      if (!c) throw new Error(`No clash ${String(i.id)}`)
      pageFns.current.showClash(c)
      return { shown: c.id, objects: [c.a, c.b] }
    } },
    { name: 'set_clash_status', description: 'Mark a clash reviewed or approved (accepted as is), or back to active, with an optional note. Only when the user asks.', inputSchema: { type: 'object', properties: { id: { type: 'string' }, status: { type: 'string', enum: ['active', 'reviewed', 'approved'] }, note: { type: 'string' } }, required: ['id', 'status'] }, execute: (i) => {
      const st = String(i.status)
      if (!['active', 'reviewed', 'approved'].includes(st)) throw new Error('status must be active, reviewed or approved')
      pageFns.current.setClashStatus(String(i.id).toUpperCase(), st as Status, i.note ? String(i.note) : undefined)
      return { id: String(i.id).toUpperCase(), status: st }
    } },
    { name: 'point_info', description: 'The exact voxel at a point (x, y in scene feet, z in feet above the floor): whether it is occupied and by what, its voxel cell and layer, the height above the surface below, the clear height above and what is there, and objects within 5 ft.', inputSchema: { type: 'object', properties: { x_ft: { type: 'number' }, y_ft: { type: 'number' }, z_ft: { type: 'number' } }, required: ['x_ft', 'y_ft', 'z_ft'] }, execute: (i) => pageFns.current.pointInfo(Number(i.x_ft), Number(i.y_ft), Number(i.z_ft)) },
  ], [])
  const kgToolList = useMemo(() => kgTools(() => kgRef.current), [])

  // ------------------------------------------------------------------ saved views and flythrough
  const saveView = () => {
    const c = apiRef.current?.ctl.camera
    if (!c) return
    setViews((v) => [...v, { name: `View ${v.length + 1}`, pos: c.position.toArray(), quat: c.quaternion.toArray(), up: c.up.toArray() }])
  }
  const goView = (v: SavedView, ms?: number, done?: () => void) => {
    const ctl = apiRef.current?.ctl
    if (!ctl) return
    if (ctl.following) ctl.stopPath()
    if (ctl.tool === 'walk' || ctl.tool === 'fly') ctl.setTool('orbit')
    ctl.animateTo(new THREE.Vector3(...v.pos), new THREE.Quaternion(...v.quat), new THREE.Vector3(...v.up), done, ms)
  }
  const playTour = async () => {
    if (views.length < 2) return
    const token = ++tourToken.current
    setTouring(true)
    for (let i = 0; i < views.length && tourToken.current === token; i++) {
      await new Promise<void>((res) => { goView(views[i], i === 0 ? 900 : 2800, res); setTimeout(res, 3600) })
      if (tourToken.current === token) await sleep(1100)
    }
    if (tourToken.current === token) setTouring(false)
  }
  const stopTour = () => { tourToken.current++; setTouring(false) }

  const showHit = useCallback((h: Hit) => {
    setSelected(null)
    setSelectedScene(h.indices)
    setHighlight(null)
    setPageMarks([])
    setFlyTo((f) => ({ box: unionOf(h.indices), n: (f?.n ?? 0) + 1 }))
    setQuestion('')
    askInputRef.current?.blur()
  }, [unionOf])

  // numbered callouts over the objects an answer names; a chip in the answer flies to its object
  const calloutsDrawn = useMemo(() => (threadOpen ? callouts : []).flatMap((id, n) => {
    const k = sceneIndex.get(id)
    const b = k === undefined ? null : sceneBoxes[k]
    if (!b || b.isEmpty()) return []
    const c = b.getCenter(new THREE.Vector3())
    return [{ n: n + 1, id, p: new THREE.Vector3(c.x, b.max.y, c.z), on: calloutOn === id, box: b }]
  }), [threadOpen, callouts, calloutOn, sceneIndex, sceneBoxes])
  const focusRef = useCallback((id: string) => {
    const k = sceneIndex.get(id)
    if (k === undefined || !sceneBoxes[k]) return
    setCalloutOn(id)
    setFlyTo((f) => ({ box: sceneBoxes[k].clone().expandByScalar(1.2), n: (f?.n ?? 0) + 1 }))
  }, [sceneIndex, sceneBoxes])
  const showFocus = useCallback((ids: string[]) => {
    const idx = ids.map((id) => sceneIndex.get(id)).filter((k): k is number => k !== undefined)
    if (!idx.length) return
    setCallouts(ids)
    setCalloutOn(null)
    setThreadOpen(true)
    setSelected(null)
    setSelectedScene(idx)
    setFlyTo((f) => ({ box: unionOf(idx).clone().expandByScalar(1), n: (f?.n ?? 0) + 1 }))
  }, [sceneIndex, unionOf])

  const runQuery = () => {
    if (!kg) return
    const t0 = performance.now()
    try {
      const r = runSparql(kg, sparqlText, { maxRows: 500 })
      setSparqlOut({ r, ms: Math.max(1, Math.round(performance.now() - t0)) })
      // the objects a query returns light up in the model
      const ids = [...new Set(r.rows.flatMap((row) => Object.values(row)).filter((t): t is string => typeof t === 'string' && t.startsWith('site:')).map((t) => t.slice(5)))].filter((x) => sceneIndex.has(x))
      if (ids.length) { setSelected(null); setSelectedScene(ids.map((x) => sceneIndex.get(x)!)); setCallouts(ids.length <= 9 ? ids : []) }
    } catch (err) {
      setSparqlOut({ error: err instanceof Error ? err.message : String(err) })
    }
  }
  const kgCell = (t: Term | null) => {
    const v = plain(t)
    if (v === null) return <span className="muted">–</span>
    if (typeof v === 'string' && v.startsWith('site:') && sceneIndex.has(v.slice(5))) {
      const id = v.slice(5)
      return <button type="button" className="kg-link" onClick={() => focusRef(id)}>{id}</button>
    }
    return typeof v === 'number' ? (Number.isInteger(v) ? v : Math.round(v * 100) / 100) : String(v)
  }

  const ask = useCallback(
    async (q: string) => {
      const text = q.trim()
      if (!text || asking || (!brain && !(jobId && apiOk))) return
      setAsking(true)
      setThreadOpen(true)
      setQuestion('')
      setThread((t) => [...t, { q: text, a: null, live: '', tools: [] }])
      setCallouts([])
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
        const intent = pageIntent(text)
        const pointQ = brain && apiRef.current ? pointAnswer(text) : null
        if (intent === 'route' && brain && apiRef.current) a = routeAnswer(text)
        else if (pointQ && !includeView) a = pointQ
        else if (brain) {
          const view = !!apiRef.current
          a = await brain.ask(text, history, {
            jobId, apiOk, signal: ctl.signal,
            onText: (live) => patch((x) => ({ ...x, live })),
            onTool: (name) => patch((x) => ({ ...x, tools: [...x.tools, name] })),
            context: view ? viewContext : undefined,
            image: view && (includeView || intent === 'view') ? () => apiRef.current?.capture(768) ?? Promise.resolve(null) : undefined,
            pageTools: view ? (kg ? [...pageTools, ...kgToolList] : pageTools) : kg ? kgToolList : undefined,
            knowledge: knowledgePrompt || undefined,
            pageOnly: view && (intent !== null || includeView),
            local: (qq) => (intent === 'view' ? viewAnswer() : intent === 'fit' ? fitAnswer(qq) : intent === 'clash' ? clashAnswer() : null),
          })
        } else {
          const r = await askScene(jobId!, text, history)
          a = { text: r.answer, mode: 'server', tools: r.tools, ids: [...r.highlight.object_ids, ...r.highlight.part_ids], marks: [], server: r.highlight }
        }
        // the objects to point at: the answer's own list, else the ids it names, else a short list of what the tools touched
        const named = refsIn(a.text, (id) => sceneIndex.has(id))
        const shown = a.ids.filter((id) => sceneIndex.has(id))
        const focus = (a.focus?.length ? a.focus : named.length ? named : shown.length <= 9 ? shown : []).filter((id) => sceneIndex.has(id)).slice(0, 9)
        patch((x) => ({ ...x, a, focus }))
        setMoreOpen(null)
        setCallouts(focus)
        setCalloutOn(null)
        setHighlight(a.server ?? null)
        setPageMarks(a.marks)
        let idx = [...new Set([...a.ids, ...focus])].map((id) => sceneIndex.get(id)).filter((k): k is number => k !== undefined)
        // an answer about the view: highlight the objects Claude names, without moving the camera
        if (a.mode === 'claude' && a.stay && !idx.length) idx = named.map((id) => sceneIndex.get(id)!)
        if (!(a.stay && !idx.length)) { setSelected(null); setSelectedScene(idx) }
        if (idx.length && !a.stay) setFlyTo((f) => ({ box: unionOf(idx), n: (f?.n ?? 0) + 1 }))
      } catch (err) {
        const code = (err as { code?: string })?.code
        patch((x) => ({ ...x, a: { text: code === 'cancelled' ? (x.live || 'Stopped.') : `Could not answer: ${err instanceof Error ? err.message : String(err)}`, mode: 'rules', tools: x.tools, ids: [], marks: [] } }))
      } finally {
        setAsking(false)
        askCtl.current = null
      }
    },
    [asking, brain, jobId, apiOk, thread, sceneIndex, unionOf, includeView, viewContext, pageTools, viewAnswer, fitAnswer, routeAnswer, pointAnswer, clashAnswer, kg, kgToolList, knowledgePrompt],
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
    setKg(null)
    setSparqlOut(null)
    setClassFilter('all')
    setCrop(null)
    setFit(null)
    setRoute(null)
    setPins([])
    setSelModel(null)
    setSplat((cur) => { cur?.dispose(); return null })
    setDesignModels((cur) => { cur.forEach((m) => m.dispose()); return [] })
    attachedFor.current = null
  }

  // ------------------------------------------------------------------ loading
  const ingestFile = useCallback(async (file: File) => {
    resetScene()
    const isPly = file.name.toLowerCase().endsWith('.ply')
    try {
      const head = await file.slice(0, 16384).arrayBuffer()
      if (isSplatFile(file.name, head)) {
        // Gaussian splats: drawn as splats in the page (level of detail, sorting), their centres become the
        // collision / picking cloud; the API still gets the file for segmentation
        setBusy(`Reading ${file.name}: ${mbOf(file.size)} MB…`)
        const layer = await SplatLayer.load(await file.arrayBuffer(), file.name, (st) => setBusy(st))
        layer.place(remapMatrix(layer.orient))
        setSplat(layer)
        setCloud(layer.cloud)
        setFileName(file.name)
        setShowSplats(true)
        setShowPoints(false)
        setMode('app')
        setBusy('Uploading to API…')
        try {
          const meta = await uploadPly(file, (sent, total) => setBusy(`Uploading to API: ${mbOf(sent)} of ${mbOf(total)} MB…`))
          setJobId(meta.job_id)
          setApiOk(true)
        } catch {
          setJobId(null)
        }
        return
      }
      if (!isPly) {
        // E57, LAS/LAZ, PCD, meshes, .splat/.spz: the API converts, then the viewer draws its PLY preview
        setBusy(`Uploading ${file.name}…`)
        const meta = await uploadPly(file, (sent, total) => setBusy(`Uploading ${file.name}: ${mbOf(sent)} of ${mbOf(total)} MB…`))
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
        const meta = await uploadPly(file, (sent, total) => setBusy(`Uploading to API: ${mbOf(sent)} of ${mbOf(total)} MB…`))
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
      const files = [...(e.dataTransfer.files ?? [])]
      if (!files.length) return
      const ext = (f: File) => f.name.slice(f.name.lastIndexOf('.')).toLowerCase()
      // BIM / CAD files are appended to whatever is open; scans replace it
      const models = files.filter((f) => MODEL_ONLY.includes(ext(f)) || (mode === 'app' && (cloud || voxPayload || designModels.length) && ['.glb', '.gltf'].includes(ext(f))))
      for (const f of models) void appendModelRef.current?.(f)
      const scan = files.find((f) => !models.includes(f))
      if (scan) void ingestFile(scan)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ingestFile, mode, cloud, voxPayload, designModels.length],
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
        const [doc, docFt, vox, know] = await Promise.all([
          fetchScene<SceneDoc>(jobId).catch(() => null),
          fetchScene<unknown>(jobId, 'ft').catch(() => null),
          fetchVoxels<VoxelPayload>(jobId).catch(() => null),
          fetchKnowledge<KnowledgeJson>(jobId),
        ])
        setSceneDoc(doc)
        setSceneFt(docFt)
        setVoxPayload(vox)
        setKg(know ? new TripleStore(know) : null)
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
      // the knowledge graph is optional: the model works without it
      const knowR = fetch(`${SAMPLE}/knowledge.json`).then((r) => (r.ok ? (r.json() as Promise<KnowledgeJson>) : null)).catch(() => null)
      setBusy('Meshing the voxel model…')
      const [doc, docFt, vox, ply, know] = await Promise.all([docR.json() as Promise<SceneDoc>, ftR.json() as Promise<unknown>, voxR.json() as Promise<VoxelPayload>, plyR, knowR])
      setKg(know ? new TripleStore(know) : null)
      setCloud(ply)
      setSceneDoc(doc)
      setSceneFt(docFt)
      setVoxPayload(vox)
      setFileName('Sample warehouse (synthetic scan)')
      setShowModel(true)
      setShowPoints(false)
      setBusy(null)
      // the demo opens as an operating twin: live readings, alarms and the equipment's product data
      if (new URLSearchParams(window.location.search).get('twin') !== '0') { setTwinOn(true); setPanel('twin') }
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

  // ------------------------------------------------------------------ appended design models (BIM / CAD)
  /** the open scan's middle and floor: where a new model goes */
  const baseBox = useCallback((): THREE.Box3 | null => {
    if (voxels) return voxels.bounds()
    if (cloud) return new THREE.Box3(new THREE.Vector3(...cloud.bbox.min), new THREE.Vector3(...cloud.bbox.max))
    return null
  }, [voxels, cloud])
  const bumpModels = () => setModelsRev((n) => n + 1)
  const addModel = useCallback((m: DesignModel, placement?: Partial<Placement>) => {
    if (placement) m.setPlacement(placement)
    else {
      const b = baseBox()
      if (b && !b.isEmpty()) m.alignTo(b.getCenter(new THREE.Vector3()), voxels ? floorWorld : b.min.y)
    }
    setDesignModels((cur) => [...cur, m])
    setMode('app')
  }, [baseBox, voxels, floorWorld])

  const appendModel = useCallback(async (file: File, unit?: string | null) => {
    const ext = file.name.slice(file.name.lastIndexOf('.')).toLowerCase()
    setModelErr(null)
    setPanel('models')
    const local = async () => {
      setModelBusy(`Reading ${file.name} in the browser…`)
      const { root, info } = await parseLocalModel(file)
      addModel(new DesignModel(`local-${Date.now().toString(36)}`, file.name, root, info))
    }
    try {
      if (apiOk === false && LOCAL_MODEL_EXT.includes(ext)) return await local()
      let id: string
      try {
        id = await convertModel(file, { unit, onStage: (st) => setModelBusy(st) })
      } catch (err) {
        // API unreachable: the browser reads glTF, OBJ, STL, FBX, Collada and 3MF itself
        if (err instanceof TypeError && LOCAL_MODEL_EXT.includes(ext)) return await local()
        throw err
      }
      setModelBusy(`Loading ${file.name}…`)
      const { glb, info } = await fetchModel<ModelInfo>(id)
      addModel(new DesignModel(id, file.name, await parseGlb(glb), info))
    } catch (err) {
      setModelErr(err instanceof Error ? err.message : String(err))
    } finally {
      setModelBusy(null)
    }
  }, [apiOk, addModel])
  const appendModelRef = useRef(appendModel)
  appendModelRef.current = appendModel

  /** a wrong unit guess: read the file again with the right unit is not needed, the scale changes */
  const placeModel = (k: number, p: Partial<Placement>) => {
    designModels[k]?.setPlacement(p)
    bumpModels()
  }
  const generate = async () => {
    setModelErr(null)
    const name = genPhoto ? genPhoto.name.replace(/\.[^.]+$/, '') : genPrompt.trim().slice(0, 60)
    setModelBusy('Sending to fal…')
    try {
      const image = genPhoto ? await photoDataUrl(genPhoto) : undefined
      const id = await generateModel({ prompt: genPhoto ? undefined : genPrompt.trim(), image, quality: genQuality, height_ft: genHeight, name }, (st) => setModelBusy(st))
      setModelBusy('Loading the generated model…')
      const { glb, info } = await fetchModel<ModelInfo>(id)
      addModel(new DesignModel(id, `${name} (generated)`, await parseGlb(glb), info))
      setGenPrompt('')
      setGenPhoto(null)
    } catch (err) {
      setModelErr(err instanceof Error ? err.message : String(err))
    } finally {
      setModelBusy(null)
    }
  }
  const fitModel = async (k: number) => {
    const m = designModels[k]
    if (!m || !cloud) return
    setModelErr(null)
    setModelBusy(`Registering ${m.name} to the scan…`)
    try {
      const r = await registerModel(m, cloud, (st) => setModelBusy(st))
      setFits((f) => ({ ...f, [m.id]: r }))
      bumpModels()
    } catch (err) {
      setModelErr(err instanceof Error ? err.message : String(err))
      bumpModels()
    } finally {
      setModelBusy(null)
    }
  }
  const deviationOf = async (k: number) => {
    const m = designModels[k]
    if (!m || !cloud) return
    setModelBusy(`Measuring ${m.name} against the scan…`)
    try {
      const d = await measureDeviation(m, cloud, (st) => setModelBusy(st))
      setDev({ ...d, model: m.id, name: m.name })
      setShowPoints(true)
      setShowSplats(false)
    } catch (err) {
      setModelErr(err instanceof Error ? err.message : String(err))
    } finally {
      setModelBusy(null)
    }
  }
  /** the cloud as drawn: deviation colours replace the scan's own while a heat map is on */
  const shownCloud = useMemo(() => (cloud && dev && dev.colors.length === cloud.count * 3 ? { ...cloud, colors: dev.colors } : cloud), [cloud, dev])
  useEffect(() => { setDev(null) }, [cloud])
  const removeModel = (k: number) => {
    const m = designModels[k]
    if (!m) return
    setSelModel(null)
    setDesignModels((cur) => cur.filter((x) => x !== m))
    m.dispose()
  }
  const reconvertModel = async (k: number, unit: string) => {
    const m = designModels[k]
    if (!m || m.id.startsWith('local-')) return
    setModelBusy(`Reading ${m.name} again in ${UNIT_NAMES[unit] ?? unit}…`)
    try {
      await runConvert(m.id, unit, (st) => setModelBusy(st))
      const { glb, info } = await fetchModel<ModelInfo>(m.id)
      const next = new DesignModel(m.id, m.name, await parseGlb(glb), info)
      next.setPlacement({ ...m.placement, unit: info.units })
      setDesignModels((cur) => cur.map((x) => (x === m ? next : x)))
      m.dispose()
    } catch (err) {
      setModelErr(err instanceof Error ? err.message : String(err))
    } finally {
      setModelBusy(null)
    }
  }

  // formats the API reads (Autodesk ones only when it has APS credentials)
  useEffect(() => {
    if (panel !== 'models' || modelFmts || !apiOk) return
    modelFormats().then(setModelFmts).catch(() => { /* offline: the browser readers still work */ })
  }, [panel, modelFmts, apiOk])
  // models saved with this scan come back with it
  useEffect(() => {
    if (!jobId || !apiOk || attachedFor.current === jobId) return
    let live = true
    const forJob = jobId
    getAttached(forJob).then(async (list) => {
      for (const a of list) {
        if (!live) return
        try {
          const { glb, info } = await fetchModel<ModelInfo>(a.job_id)
          if (!live) return
          addModel(new DesignModel(a.job_id, a.name, await parseGlb(glb), info), a.placement as Partial<Placement>)
        } catch { /* that model has expired on the server */ }
      }
    }).finally(() => { if (live) attachedFor.current = forJob })
    return () => { live = false }
  }, [jobId, apiOk, addModel])
  // ... and are saved with it (placement included)
  useEffect(() => {
    if (!jobId || !apiOk || attachedFor.current !== jobId) return
    const t = window.setTimeout(() => {
      void putAttached(jobId, designModels.filter((m) => !m.id.startsWith('local-'))
        .map((m) => ({ job_id: m.id, name: m.name, placement: { ...m.placement } }))).catch(() => { /* not saved */ })
    }, 800)
    return () => window.clearTimeout(t)
  }, [jobId, apiOk, designModels, modelsRev])
  const selEl = selModel ? designModels[selModel.index]?.element(selModel.el) ?? null : null
  const selElModel = selModel ? designModels[selModel.index] ?? null : null

  // ------------------------------------------------------------------ live twin
  const opsPlan = useMemo(() => (sceneDoc ? planOps(sceneDoc) : null), [sceneDoc])
  const opsKey = fileName ?? 'scene'
  const opsProps = useMemo(() => (opsPlan ? {
    stats: (t: number) => opsStats(opsPlan, dayOf(opsPlan, t, opsKey), t),
    on: opsOn, setOn: setOpsOn, routes: opsRoutes, setRoutes: setOpsRoutes,
    schedule: (t: number) => {
      const day = dayOf(opsPlan, t, opsKey)
      const hm = (x: number) => new Date(x).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      const rows = [['truck', 'door', 'type', 'arrives', 'at dock', 'leaves dock', 'pallets', 'pallets moved']]
      day.trucks.forEach((tr, i) => {
        const inAt = tr.arrive + (TRUCK.road + TRUCK.pivot + TRUCK.back) * 60_000
        const outAt = inAt + TRUCK.dockOut * 60_000
        const moved = day.tasks.filter((k) => k.door === tr.door && k.t0 >= inAt && k.t0 < outAt).length
        rows.push([`T${String(i + 1).padStart(2, '0')}`, opsPlan.doors[tr.door].id, tr.kind, hm(tr.arrive), hm(inAt), hm(outAt), String(tr.pallets), String(moved)])
      })
      return rows.map((r) => r.join(',')).join('\n')
    },
  } : null), [opsPlan, opsKey, opsOn, opsRoutes])
  useEffect(() => { if (panel === 'twin') setTwinOn(true) }, [panel])
  useEffect(() => { if (!twinAssets.length) { setTwinOn(false); setTwinSel(null) } }, [twinAssets])
  const twinWorld = useCallback((a: TwinAsset) => new THREE.Vector3(...a.pos).applyMatrix4(sceneMatrix), [sceneMatrix])
  const twinMarkers = useMemo(() => (twinOn
    ? twinAssets.filter((a) => (a.kind !== 'storage' && a.id !== 'ZONE-1') || twinSel === a.id).map((a) => ({
      id: a.id, pos: twinWorld(a), label: a.name.split(' (')[0], colour: STATUS_COLOUR[twinStatus[a.id] ?? 'ok'], selected: a.id === twinSel,
    }))
    : []), [twinOn, twinAssets, twinStatus, twinSel, twinWorld])
  const focusTwin = useCallback((a: TwinAsset) => {
    const box = new THREE.Box3()
    for (const id of a.objects.slice(0, 400)) {
      const k = sceneIndex.get(id)
      if (k !== undefined && sceneBoxes[k]) box.union(sceneBoxes[k])
    }
    const p = twinWorld(a)
    if (box.isEmpty() || box.getSize(new THREE.Vector3()).length() > 60) box.setFromCenterAndSize(p, new THREE.Vector3(8, 6, 8))
    else box.expandByPoint(p)
    setFlyTo((f) => ({ box: box.expandByScalar(1.5), n: (f?.n ?? 0) + 1 }))
  }, [sceneIndex, sceneBoxes, twinWorld])

  // ------------------------------------------------------------------ panels
  const sceneClasses = useMemo(() => {
    const m = new Map<string, number>()
    for (const o of sceneDoc?.objects ?? []) m.set(o.class, (m.get(o.class) ?? 0) + 1)
    return [...m.entries()].sort((a, b) => b[1] - a[1])
  }, [sceneDoc])
  const listedScene = useMemo(() => {
    const l = (sceneDoc?.objects ?? []).map((o, k) => ({ o, k })).filter(({ o }) => classFilter === 'all' || o.class === classFilter)
    // review: least confident first, unreviewed before reviewed
    if (review) l.sort((a, b) => Number(confirmed.includes(a.o.id)) - Number(confirmed.includes(b.o.id)) || Number(a.o.confidence ?? 1) - Number(b.o.confidence ?? 1))
    return l
  }, [sceneDoc, classFilter, review, confirmed])
  const classOptions = useMemo(() => [...new Set([...sceneClasses.map(([c]) => c), ...Object.keys(CLASS_COLOURS)])], [sceneClasses])
  const layoutBox = useMemo(() => (fit ? { box: fit.box, ok: fit.ok } : null), [fit])
  const pinsDrawn = useMemo(() => pins.map((x) => ({ name: x.name, p: x.p })), [pins])
  const onPlace = useCallback((hit: RayHit | null) => {
    setPlacing(false)
    if (!hit) return
    const r = runFit(hit.point, dims)
    if ('error' in r) setFitMsg(r.error)
  }, [runFit, dims])
  const cropToSelection = () => {
    const b = new THREE.Box3()
    for (const x of selectionBoxes) b.union(x)
    if (!b.isEmpty()) setCrop(b.expandByScalar(0.6))
  }
  const routeToSelection = () => {
    const r = routeReport('selection', wheelchair)
    if ('error' in r) setError(r.error ?? null)
  }
  const layerCount = voxels ? Math.max(1, Math.round((topY - floorY) / voxels.voxelSize)) : 0
  const selectSystem = (ids: string[]) => {
    setSelected(null)
    setSelectedScene(ids.map((id) => sceneIndex.get(id)).filter((k): k is number => k !== undefined))
  }
  const one = selectedScene.length === 1 && sceneDoc ? sceneDoc.objects[selectedScene[0]] : null
  const env = sceneDoc?.envelope as { floor_z?: number; clear_height?: number; floor_area?: number; footprint?: number[] } | undefined
  const sceneReady = Boolean(sceneDoc || result?.scene)
  // documents + per-object PLYs the API can hand over for this job
  const [delivs, setDelivs] = useState<Deliverables | null>(null)
  useEffect(() => {
    setDelivs(null)
    if (!jobId || !apiOk || !sceneReady) return
    let live = true
    listDeliverables(jobId).then((d) => { if (live) setDelivs(d) }).catch(() => { if (live) setDelivs(null) })
    return () => { live = false }
  }, [jobId, apiOk, sceneReady, result])
  const hasModel = Boolean(cloud || voxels || designModels.length)
  const loadSplatSample = async () => {
    setBusy('Loading the sample splat room…')
    try {
      const res = await fetch(`${BASE}samples/splat-room.spz`)
      if (!res.ok) throw new Error('Sample missing: samples/splat-room.spz')
      await ingestFile(new File([await res.blob()], 'splat-room.spz'))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setBusy(null)
    }
  }

  const KEYS: { id: Panel; label: string; show: boolean; icon: ReactNode; badge?: string }[] = [
    { id: 'scan', label: 'Scan & files', show: true, icon: <path d="M4 8V5h3M17 5h3v3M20 16v3h-3M7 19H4v-3M8 9.5 12 7.5l4 2v5l-4 2-4-2zM8 9.5l4 2 4-2M12 11.5v5" /> },
    { id: 'twin', label: 'Live twin (operations)', show: twinAssets.length > 0, icon: <><path d="M3 12h4l3-8 4 16 3-8h4" /></>, badge: twinOn ? String(Object.values(twinStatus).filter((x) => x !== 'ok').length || '') || undefined : undefined },
    { id: 'models', label: 'Models (BIM / CAD)', show: true, icon: <><path d="M4 20V9l8-5 8 5v11" /><path d="M9 20v-6h6v6M4 20h16" /><path d="M17 3v4M15 5h4" /></>, badge: designModels.length ? String(designModels.length) : undefined },
    { id: 'display', label: 'Display', show: hasModel, icon: <path d="m12 4 8 4-8 4-8-4zM4 12l8 4 8-4M4 16l8 4 8-4" /> },
    { id: 'systems', label: 'MEP systems', show: Boolean(sceneDoc?.systems?.length), icon: <path d="M3 8h8a3 3 0 0 1 3 3v8M3 13h5a2 2 0 0 1 2 2v4M14 5h7M17.5 5v6M21 11h-7" />, badge: sceneDoc?.systems?.length ? String(sceneDoc.systems.length) : undefined },
    { id: 'objects', label: 'Objects', show: Boolean(sceneDoc || result), icon: <path d="M5 6h14M5 12h14M5 18h9" />, badge: sceneDoc ? String(sceneDoc.objects.length) : result ? String(result.object_count ?? 0) : undefined },
    { id: 'layout', label: 'Layout check', show: Boolean(voxels && api), icon: <path d="M4 9l8-4 8 4v7l-8 4-8-4zM4 9l8 4 8-4M12 13v7" /> },
    { id: 'clash', label: 'Clash tests', show: Boolean(sceneFt), icon: <><path d="M5 5l6 6M13 13l6 6M19 5l-6 6M11 13l-6 6" /><circle cx="12" cy="12" r="2" /></>, badge: clashOpen.length ? String(clashOpen.length) : undefined },
    { id: 'kg', label: 'Knowledge graph', show: Boolean(kg), icon: <><circle cx="6" cy="7" r="2.2" /><circle cx="18" cy="6" r="2.2" /><circle cx="12" cy="17" r="2.2" /><path d="M8 7.5l7.9-1.1M7.2 8.9l3.7 6.3M16.9 8l-3.8 7" /></>, badge: kg?.k.findings.length ? String(kg.k.findings.length) : undefined },
    { id: 'views', label: 'Saved views', show: Boolean(api && hasModel), icon: <><path d="M4 8h3l1.5-2h7L17 8h3v11H4z" /><circle cx="12" cy="13" r="3.5" /></>, badge: views.length ? String(views.length) : undefined },
    { id: 'points', label: 'Points (X, Y, Z)', show: Boolean(api && voxels), icon: <path d="M12 21s-6.5-6-6.5-11a6.5 6.5 0 0 1 13 0c0 5-6.5 11-6.5 11zM12 7.5v5M9.5 10h5" />, badge: pins.length ? String(pins.length) : undefined },
    { id: 'info', label: 'Selection', show: Boolean(one || selected || selectedScene.length > 1 || selEl), icon: <><circle cx="12" cy="12" r="8.5" /><path d="M12 11v5M12 8v.01" /></> },
  ]
  const canAsk = Boolean(brain || (jobId && apiOk))
  const selLabel = one ? `${one.id} · ${one.class.replace('_', ' ')}` : selected ? `${selected.id} · ${selected.label}` : selectedScene.length > 1 ? `${selectedScene.length} objects`
    : selEl ? `${selEl.name}${selEl.category ? ` · ${selEl.category}` : ''}` : null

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
      className={`stage${dragOver ? ' dragging' : ''}${panel ? ' pop-open' : ''}`}
      onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
      onDragLeave={(e) => { if (e.currentTarget === e.target) setDragOver(false) }}
      onDrop={onDrop}
    >
      <SceneViewer
        toolsOpen={toolsOpen}
        cloud={shownCloud}
        splat={splat}
        showSplats={showSplats}
        splatQuality={splatQuality}
        models={designModels}
        modelsRev={modelsRev}
        selectedModel={selModel}
        pointObjectIndex={pointObjectIndex}
        voxels={voxels}
        showPoints={showPoints}
        showModel={showModel}
        colourMode={twinOn ? 'system' : colourMode}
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
        twinMarkers={twinMarkers}
        ops={twinOn && opsOn && opsPlan ? { plan: opsPlan, key: opsKey, clock: twinClock, toWorld: sceneMatrix, routes: opsRoutes } : null}
        onTwinMarker={(id) => { setTwinOn(true); setTwinSel(id); setPanel('twin') }}
        crop={crop}
        layoutBox={layoutBox}
        clashBox={clashBoxDrawn}
        route={route?.points ?? null}
        onPlace={placing ? onPlace : null}
        onApi={onApi}
        pins={pinsDrawn}
        callouts={calloutsDrawn}
        onCallout={focusRef}
        onPoint={onPoint}
        onClearPins={() => setPins([])}
        onHover={onHover}
      />
      {voxels && api ? (
        <>
          <ProbeHud sink={probeSink} describe={(h) => {
            const inside = h.point.clone().addScaledVector(h.normal, -voxels.voxelSize * 0.5)
            const c = cellOf(inside), f = toFt(h.point)
            return { xyz: `X ${ftIn(f.x * M_PER_FT)}  Y ${ftIn(f.y * M_PER_FT)}  Z ${ftIn(f.z * M_PER_FT)}`, cell: c ? `voxel ${c[0]}, ${c[1]} · layer ${c[2]}` : '', what: payloadInfo(h.payload).label }
          }} />
          <LayerSlider layers={layerCount} cell={voxels.voxelSize} base={floorY} floor={floorWorld} section={section}
            onChange={(lo, hi) => setSection({ on: lo > 0 || hi < layerCount, min: floorY + lo * voxels.voxelSize, max: floorY + hi * voxels.voxelSize })} />
        </>
      ) : null}

      {splat && !voxels && api ? (() => {
        // the height section for a splat capture: 4 in. layers from its floor to its top
        const cell = 0.1016, base = splat.cloud.bbox.min[1]
        const layers = Math.max(1, Math.ceil((splat.cloud.bbox.max[1] - base) / cell))
        return <LayerSlider layers={layers} cell={cell} base={base} floor={base} section={section}
          onChange={(lo, hi) => setSection({ on: lo > 0 || hi < layers, min: base + lo * cell, max: base + hi * cell })} />
      })() : null}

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
            aria-label={k.label} onClick={() => { setToolsOpen(false); setPanel((p) => (p === k.id ? null : k.id)) }}>
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">{k.icon}</svg>
            <span className="key-label">{k.label}</span>
            {k.badge ? <span className="key-badge">{k.badge}</span> : null}
          </button>
        ))}
        {hasModel ? (
          <button type="button" data-key="controls" className={`glass key key-gear${toolsOpen ? ' on' : ''}`} aria-pressed={toolsOpen}
            aria-label="Controls" onClick={() => { setPanel(null); setToolsOpen((v) => !v) }}>
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
            </svg>
            <span className="key-label">Controls</span>
          </button>
        ) : null}
      </nav>

      {twinOn || panel === 'twin' ? (
        <TwinView assets={twinAssets} open={panel === 'twin'} onClose={() => setPanel(null)}
          onExit={() => { setTwinOn(false); setTwinSel(null); if (panel === 'twin') setPanel(null) }}
          onFocus={focusTwin} onStatus={setTwinStatus} selected={twinSel} onSelect={setTwinSel}
          onClock={onTwinClock} ops={opsProps} />
      ) : null}

      {panel && panel !== 'twin' ? (
        <section className={`glass pop pop-${panel}`} aria-label={KEYS.find((k) => k.id === panel)?.label}>
          <header className="pop-head">
            <strong>{KEYS.find((k) => k.id === panel)?.label}</strong>
            <button type="button" className="pop-close" aria-label="Close" onClick={() => setPanel(null)}>×</button>
          </header>

          {panel === 'scan' ? (
            <>
              <div className="drop-hint">
                <strong>Drop a scan anywhere</strong>
                <span>E57 · LAS/LAZ · PLY · PCD · PTS/XYZ · OBJ/STL/GLB · Gaussian splats (PLY · SPZ · SOG · SPLAT · KSPLAT)</span>
              </div>
              <input ref={fileInputRef} type="file" accept={UPLOAD_ACCEPT} hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void ingestFile(f) }} />
              <div className="row">
                <button type="button" className="secondary small" onClick={() => fileInputRef.current?.click()}>Browse…</button>
                <button type="button" className="secondary small" onClick={() => void loadWarehouse()}>Sample warehouse</button>
                <button type="button" className="secondary small" onClick={() => void loadSplatSample()}>Sample splats</button>
                <button type="button" className="small" disabled={!jobId || !!busy || !cloud || Boolean(sceneDoc && !result)} onClick={() => void runSegment()}>Segment</button>
              </div>
              <dl className="facts">
                {splat ? (
                  <>
                    <div><dt>Gaussian splats</dt><dd>{splat.stats.splats.toLocaleString()}</dd></div>
                    <div><dt>Collision points</dt><dd title="Opaque, surface-sized splat centres: walk, pick and measure use these">{splat.stats.kept.toLocaleString()} · {splat.stats.floaters.toLocaleString()} floaters left out</dd></div>
                  </>
                ) : <div><dt>Points</dt><dd>{cloud ? cloud.count.toLocaleString() : '—'}</dd></div>}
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
              {jobId && apiOk && splat && !sceneReady ? (
                <div className="deliverables">
                  <span>Deliverables</span>
                  <a href={deliverableUrl(jobId, 'splat.spz')} download title={DOCS['splat.spz'].title}>{DOCS['splat.spz'].label}</a>
                </div>
              ) : null}
              {jobId && apiOk && sceneReady ? (
                <div className="deliverables">
                  <span>Deliverables</span>
                  {(delivs?.documents ?? (['floorplan.svg', 'floorplan.dxf', 'report.html'] as DocumentName[])).map((name) => {
                    const doc = DOCS[name]
                    return (
                      <a key={name} href={deliverableUrl(jobId, name)} title={doc.title}
                        {...(doc.open ? { target: '_blank', rel: 'noreferrer' } : { download: true })}>
                        {name === 'objects.zip' && delivs ? `All ${Object.keys(delivs.objects).length} objects (PLY, ZIP)` : doc.label}
                      </a>
                    )
                  })}
                </div>
              ) : null}
            </>
          ) : null}

          {panel === 'models' ? (
            <>
              <div className="drop-hint">
                <strong>Append a design model</strong>
                <span>IFC · Revit · Navisworks · DWG / DXF · STEP / IGES · Rhino · FBX · SketchUp* · OBJ / STL / glTF</span>
              </div>
              <input ref={modelInputRef} type="file" accept={MODEL_ACCEPT} multiple hidden
                onChange={(e) => { for (const f of [...(e.target.files ?? [])]) void appendModel(f); e.target.value = '' }} />
              <div className="row">
                <button type="button" className="small" disabled={!!modelBusy} onClick={() => modelInputRef.current?.click()}>Append model…</button>
              </div>
              <details className="gen-box" open={!designModels.length}>
                <summary>Generate a 3-D model (photo or text)</summary>
                <input ref={genPhotoRef} type="file" accept="image/jpeg,image/png,image/webp" hidden
                  onChange={(e) => { setGenPhoto(e.target.files?.[0] ?? null); e.target.value = '' }} />
                <textarea rows={2} placeholder="e.g. a steel pallet rack, 3 bays" value={genPrompt} disabled={!!genPhoto}
                  onChange={(e) => setGenPrompt(e.target.value)} />
                <div className="row">
                  <button type="button" className="secondary small" onClick={() => genPhotoRef.current?.click()}>{genPhoto ? `Photo: ${genPhoto.name}` : 'Use a photo…'}</button>
                  {genPhoto ? <button type="button" className="secondary small" onClick={() => setGenPhoto(null)}>Clear photo</button> : null}
                </div>
                <div className="model-grid">
                  <label>Height (ft)
                    <NumField step={0.5} value={genHeight} onCommit={(v) => setGenHeight(Math.max(0.1, v))} />
                  </label>
                  <label>Detail
                    <select value={genQuality} onChange={(e) => setGenQuality(e.target.value as 'fast' | 'detail')}>
                      <option value="fast">Fast (60k triangles)</option>
                      <option value="detail">Detail (250k triangles)</option>
                    </select>
                  </label>
                </div>
                <button type="button" className="small" disabled={!!modelBusy || (!genPhoto && !genPrompt.trim()) || modelFmts?.generate_enabled === false}
                  onClick={() => void generate()}>Generate</button>
                <p className="muted-note small-print">
                  {modelFmts?.generate_enabled === false
                    ? 'Generation is not available on this server.'
                    : modelFmts?.generate_provider === 'fal'
                      ? 'Hunyuan 3D on fal (paid, fast): a textured model, stood on the floor at the height you give.'
                      : 'Free: TRELLIS (Microsoft) on Hugging Face (shared GPU, a daily quota, may queue). A text prompt is drawn as a picture first. Stood on the floor at the height you give.'}
                </p>
              </details>
              {modelBusy ? (
                <div className="progress-block" aria-live="polite">
                  <div className="progress-label"><span>{modelBusy}</span><span>…</span></div>
                  <div className="progress-track indeterminate" role="progressbar"><div className="progress-fill" /></div>
                </div>
              ) : null}
              {modelErr ? <p className="status error">{modelErr}</p> : null}
              {designModels.map((m, k) => {
                const sz = m.worldBox().getSize(new THREE.Vector3())
                const pl = m.placement
                const ft = (v: number) => Math.round((v / M_PER_FT) * 100) / 100
                return (
                  <div key={m.id} className="model-card">
                    <div className="model-head">
                      <label className="model-vis" title="Show / hide">
                        <input type="checkbox" checked={pl.visible} onChange={(e) => placeModel(k, { visible: e.target.checked })} />
                        <strong>{m.name}</strong>
                      </label>
                      <button type="button" className="pop-close" aria-label={`Remove ${m.name}`} onClick={() => removeModel(k)}>×</button>
                    </div>
                    <p className="muted-note">
                      {m.info.format} · {m.info.counts.elements.toLocaleString()} elements · {m.triangles.toLocaleString()} triangles · {feet(sz.x)} × {feet(sz.z)} × {feet(sz.y)} high
                    </p>
                    {m.info.warnings.map((w) => <p key={w} className="muted-note warn">{w}</p>)}
                    <div className="model-grid">
                      <label>File units
                        <select value={pl.unit} onChange={(e) => placeModel(k, { unit: e.target.value })}
                          title={m.info.assumed_unit ? 'The file does not say its unit: this is a guess' : 'From the file'}>
                          {Object.entries(UNIT_NAMES).map(([u, n]) => <option key={u} value={u}>{n}{u === m.info.units && m.info.assumed_unit ? ' (guess)' : ''}</option>)}
                        </select>
                      </label>
                      <label>Opacity
                        <input type="range" min={0.15} max={1} step={0.05} value={pl.opacity} onChange={(e) => placeModel(k, { opacity: Number(e.target.value) })} />
                      </label>
                      {(['x', 'y', 'z'] as const).map((a) => (
                        <label key={a}>{a === 'x' ? 'Move X (ft)' : a === 'y' ? 'Raise (ft)' : 'Move Z (ft)'}
                          <NumField step={0.5} value={ft(pl[a])} onCommit={(v) => placeModel(k, { [a]: v * M_PER_FT })} />
                        </label>
                      ))}
                      <label>Turn (°)
                        <NumField step={1} value={Math.round(pl.rot * 10) / 10} onCommit={(v) => placeModel(k, { rot: v })} />
                      </label>
                    </div>
                    <div className="row">
                      <button type="button" className="secondary small" disabled={!baseBox()} title="Centre it on the scan, standing on its floor"
                        onClick={() => { const b = baseBox(); if (b) { m.alignTo(b.getCenter(new THREE.Vector3()), voxels ? floorWorld : b.min.y); bumpModels() } }}>Align to scan</button>
                      <button type="button" className="secondary small" title="The model's own coordinates (georeferenced files that share the scan's frame)"
                        onClick={() => placeModel(k, { x: 0, y: 0, z: 0, rot: 0 })}>File coordinates</button>
                      <button type="button" className="secondary small" onClick={() => setFlyTo({ box: m.worldBox(), n: Date.now() })}>Zoom to</button>
                      <button type="button" className="secondary small" disabled={!cloud || !!modelBusy} title="Scan-to-model registration: heading search, then iterative closest point (ICP), kept level"
                        onClick={() => void fitModel(k)}>Fit to scan (ICP)</button>
                      <button type="button" className="secondary small" disabled={!cloud || !!modelBusy} title="As-built vs design: every scan point's distance to the model, as a heat map"
                        onClick={() => void deviationOf(k)}>Deviation</button>
                      {m.info.assumed_unit && !m.id.startsWith('local-') && pl.unit !== m.info.units ? (
                        <button type="button" className="secondary small" title="Read the file again in this unit (keeps the scale exact)" onClick={() => void reconvertModel(k, pl.unit)}>Re-read in {pl.unit}</button>
                      ) : null}
                    </div>
                    {fits[m.id] ? (
                      <p className="muted-note">
                        Fitted: {fits[m.id].rms < 0.0254 * 12 ? `${(fits[m.id].rms / 0.0254).toFixed(2)}″` : feet(fits[m.id].rms)} RMS ·{' '}
                        {Math.round(fits[m.id].inliers * 100)}% of scan samples on the model · turned {Math.round(fits[m.id].rot)}°
                      </p>
                    ) : null}
                    {dev && dev.model === m.id ? (
                      <div className="dev-legend">
                        <div className="dev-head"><strong>Deviation from {m.name}</strong>
                          <button type="button" className="pop-close" aria-label="Clear deviation" onClick={() => setDev(null)}>×</button></div>
                        {dev.bands.map((b) => (
                          <div key={b.label} className="dev-row">
                            <span className="dev-swatch" style={{ background: b.color }} />
                            <span>{b.label}</span>
                            <b>{dev.evaluated ? Math.round((b.count / dev.evaluated) * 1000) / 10 : 0}%</b>
                          </div>
                        ))}
                      </div>
                    ) : null}
                    <details className="props">
                      <summary>Categories</summary>
                      <ul className="model-cats">
                        {m.categories().slice(0, 40).map(([c, n]) => <li key={c}><span>{c}</span><b>{n.toLocaleString()}</b></li>)}
                      </ul>
                    </details>
                  </div>
                )
              })}
              {!designModels.length && !modelBusy ? (
                <p className="muted-note">
                  Models are placed on the open scan (centred, standing on its floor) and are picked, measured, sectioned and
                  clash-checked with it. Click an element for its properties.
                </p>
              ) : null}
              <p className="muted-note small-print">
                {modelFmts
                  ? modelFmts.autodesk_enabled
                    ? 'Revit, Navisworks, DWG, SketchUp, Inventor and other Autodesk-read formats are translated by Autodesk Platform Services.'
                    : '* Revit (RVT), Navisworks (NWD/NWC), DWG, SketchUp and other closed formats need Autodesk Platform Services keys on the server (APS_CLIENT_ID / APS_CLIENT_SECRET). Without them, export IFC from Revit, FBX from Navisworks, DXF from AutoCAD or DAE from SketchUp.'
                  : apiOk === false ? 'API offline: glTF, OBJ, STL, FBX, Collada and 3MF are read in the browser.' : null}
              </p>
            </>
          ) : null}

          {panel === 'display' ? (
            <>
              <div className="seg-row" role="group" aria-label="Layers">
                <button type="button" className={`chip${showModel ? ' on' : ''}`} disabled={!voxels} onClick={() => setShowModel((v) => !v)}>Voxel model</button>
                {splat ? <button type="button" className={`chip${showSplats ? ' on' : ''}`} onClick={() => setShowSplats((v) => !v)}>Splats</button> : null}
                <button type="button" className={`chip${showPoints ? ' on' : ''}`} disabled={!cloud} onClick={() => setShowPoints((v) => !v)}>{splat ? 'Splat centres' : 'Point cloud'}</button>
                <button type="button" className={`chip${sky ? ' on' : ''}`} onClick={() => setSky((v) => !v)}>Sky</button>
                <button type="button" className={`chip${edges ? ' on' : ''}`} disabled={!voxels} onClick={() => setEdges((v) => !v)}>Voxel edges</button>
                <button type="button" className={`chip${shadows ? ' on' : ''}`} onClick={() => setShadows((v) => !v)}>Shadows</button>
                <button type="button" className={`chip${renderMode === 'raymarch' ? ' on' : ''}`} disabled={!voxels?.canRaymarch}
                  title="Draw the voxel model by ray marching through the voxel grid (one box, no model triangles) instead of merged triangles. Compare the fps readout while moving."
                  onClick={() => setRenderMode((m) => (m === 'raymarch' ? 'raster' : 'raymarch'))}>Ray-marched</button>
              </div>
              {splat ? (
                <div className="seg-row" role="radiogroup" aria-label="Splat detail">
                  {(['performance', 'balanced', 'quality'] as SplatQuality[]).map((q) => (
                    <button key={q} type="button" role="radio" aria-checked={splatQuality === q} className={`chip${splatQuality === q ? ' on' : ''}`}
                      title={`Level of detail: at most ${q === 'performance' ? '0.6' : q === 'balanced' ? '1.5' : '3.5'} million splats drawn at once; distant splats merge`}
                      onClick={() => setSplatQuality(q)}>{q === 'performance' ? 'Fast' : q === 'balanced' ? 'Balanced' : 'Detail'}</button>
                  ))}
                </div>
              ) : null}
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
              {crop ? (
                <div className="row crop-row">
                  <span>Section box on the selection</span>
                  <button type="button" className="secondary small" onClick={() => setCrop(null)}>Clear section box</button>
                </div>
              ) : <p className="muted-note">Select objects, then Crop to selection (in Selection) for a section box around them.</p>}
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
                  <button type="button" className={`chip review-chip${review ? ' on' : ''}`} aria-pressed={review} onClick={() => setReview((v) => !v)}
                    title="Check labels: least confident first, then fix a class or confirm it in Selection">Review labels</button>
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
                        <span>{nice(o.class)} · {o.id}{corrections[o.id] ? <em className="lbl-fixed"> corrected</em> : confirmed.includes(o.id) ? <em className="lbl-ok"> ✓</em> : null}</span>
                        <small>{review && typeof o.confidence === 'number' ? `${Math.round(o.confidence * 100)}% · ` : ''}{o.mep?.size ? `${o.mep.size} · ` : ''}{o.dims ? Object.values(o.dims).slice(0, 3).map((v) => feet(v * sceneUnit)).join(' × ') : ''}</small>
                      </button>
                    </li>
                  ))}
                </ul>
                <div className="label-foot">
                  <span>{Object.keys(corrections).length} corrected · {confirmed.length} reviewed</span>
                  <button type="button" className="linkish" onClick={() => exportLabels('json')}>Labels JSON</button>
                  <button type="button" className="linkish" onClick={() => exportLabels('md')}>Markdown</button>
                  <button type="button" className="linkish" onClick={exportMJCF} title="A sim-ready MuJoCo scene (MJCF): every object as a box with its material, friction and estimated mass; pallets, loads and forklifts as free bodies">MuJoCo scene</button>
                </div>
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
                {typeof one.confidence === 'number' ? <div><dt>Confidence</dt><dd>{Math.round(one.confidence * 100)}%{corrections[one.id] ? ` · was ${nice(corrections[one.id].from)}` : confirmed.includes(one.id) ? ' · reviewed' : ''}</dd></div> : null}
                {(() => { const ph = physicalOf(one, sceneUnit, attrs[one.id]); return <div><dt>Mass (est.)</dt><dd>{Math.round(ph.mass * 2.20462).toLocaleString()} lb · friction {ph.friction}</dd></div> })()}
                {jobId && delivs?.objects[one.id] ? (
                  <div><dt>Export</dt><dd><a href={objectDownloadUrl(jobId, delivs.objects[one.id].file)} download={`${one.id}.ply`}
                    title="This object's own scan points, in the scan's coordinates">Object PLY</a> · {delivs.objects[one.id].points.toLocaleString()} pts</dd></div>
                ) : null}
              </dl>
            ) : selected ? (
              <dl className="facts">
                <div><dt>Object</dt><dd>{selected.id}</dd></div>
                <div><dt>Kind</dt><dd>{selected.kind} · {selected.label}</dd></div>
                <div><dt>Points</dt><dd>{selected.point_count.toLocaleString()}</dd></div>
                {jobId ? <div><dt>Export</dt><dd><a href={objectDownloadUrl(jobId, selected.path)} download>Object PLY</a></dd></div> : null}
              </dl>
            ) : selEl && selElModel ? (
              <>
                <dl className="facts">
                  <div><dt>Element</dt><dd>{selEl.name}</dd></div>
                  {selEl.category ? <div><dt>Category</dt><dd>{selEl.category}</dd></div> : null}
                  {selEl.type ? <div><dt>Type</dt><dd>{String(selEl.type)}</dd></div> : null}
                  {selEl.level ? <div><dt>Level</dt><dd>{String(selEl.level)}</dd></div> : null}
                  {(() => {
                    const b = selElModel.elementBox(selModel!.el)
                    if (!b) return null
                    const sz = b.getSize(new THREE.Vector3())
                    return <div><dt>Size</dt><dd>{ftIn(sz.x)} × {ftIn(sz.z)} × {ftIn(sz.y)} high</dd></div>
                  })()}
                  {selEl.guid ? <div><dt>GlobalId</dt><dd className="mono">{String(selEl.guid)}</dd></div> : null}
                  <div><dt>Model</dt><dd>{selElModel.name}</dd></div>
                </dl>
                {selEl.props && Object.keys(selEl.props).length ? (
                  <details className="props" open>
                    <summary>Properties ({Object.keys(selEl.props).length})</summary>
                    <dl className="facts props-list">
                      {Object.entries(selEl.props).map(([k, v]) => <div key={k}><dt title={k}>{k.replace(/^[^.]*\./, '')}</dt><dd>{typeof v === 'boolean' ? (v ? 'Yes' : 'No') : String(v)}</dd></div>)}
                    </dl>
                  </details>
                ) : null}
              </>
            ) : <p className="muted-note">{selectedScene.length} objects selected.</p>
          ) : null}
          {panel === 'info' && one ? (
            <div className="label-edit">
              <label>Class
                <select value={one.class} onChange={(e) => relabel(selectedScene[0], e.target.value)}>
                  {classOptions.map((c) => <option key={c} value={c}>{nice(c)}</option>)}
                </select>
              </label>
              <button type="button" className={`secondary small${confirmed.includes(one.id) ? ' on' : ''}`} aria-pressed={confirmed.includes(one.id)} onClick={() => toggleConfirm(one.id)}>
                {confirmed.includes(one.id) ? 'Reviewed ✓' : 'Confirm label'}
              </button>
              <label>Material
                <select value={physicalOf(one, sceneUnit, attrs[one.id]).material} onChange={(e) => setAttr(one.id, { material: e.target.value })}>
                  {Object.keys(MATERIALS).map((m) => <option key={m} value={m}>{m}</option>)}
                </select>
              </label>
              <label>Condition
                <select value={attrs[one.id]?.condition ?? ''} onChange={(e) => setAttr(one.id, { condition: e.target.value || undefined })}>
                  <option value="">not set</option>
                  {CONDITIONS.map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
              </label>
              <textarea rows={2} placeholder="Notes" aria-label="Notes" value={attrs[one.id]?.notes ?? ''} onChange={(e) => setAttr(one.id, { notes: e.target.value })} />
            </div>
          ) : null}
          {panel === 'info' && (one || selected || selectedScene.length > 1 || selEl) ? (
            <div className="row">
              <button type="button" className="secondary small" onClick={cropToSelection}>{crop ? 'Re-crop to selection' : 'Crop to selection'}</button>
              {crop ? <button type="button" className="secondary small" onClick={() => setCrop(null)}>Clear crop</button> : null}
              {sceneDoc && selectedScene.length ? <button type="button" className="secondary small" onClick={routeToSelection}>Route here</button> : null}
            </div>
          ) : null}

          {panel === 'layout' ? (
            <>
              <p className="muted-note">A what-if box standing on the floor, checked against the scan: anything it would hit, and the headroom above it.</p>
              <div className="dims-row">
                {(['w', 'd', 'h'] as const).map((k) => (
                  <label key={k}>{k === 'w' ? 'Width' : k === 'd' ? 'Depth' : 'Height'}
                    <span><input type="number" min={0.5} step={0.5} value={dims[k]} aria-label={`${k === 'w' ? 'Width' : k === 'd' ? 'Depth' : 'Height'} in feet`}
                      onChange={(e) => { const v = Math.max(0.5, Number(e.target.value) || 0.5); const nd = { ...dims, [k]: v }; setDims(nd); if (fit) runFit(fit.centre, nd) }} /> ft</span>
                  </label>
                ))}
              </div>
              <div className="row">
                <button type="button" className={`small${placing ? ' on' : ''}`} aria-pressed={placing} onClick={() => setPlacing((v) => !v)}>{placing ? 'Click the floor…' : 'Place on floor'}</button>
                <button type="button" className="secondary small" onClick={() => { const r = runFit(null, dims); if ('error' in r) setFitMsg(r.error); else setFlyTo((f) => ({ box: r.box.clone().expandByScalar(2), n: (f?.n ?? 0) + 1 })) }}>Find space</button>
                <button type="button" className="secondary small" disabled={!fit} onClick={() => { const nd = { ...dims, w: dims.d, d: dims.w }; setDims(nd); if (fit) runFit(fit.centre, nd) }}>Rotate 90°</button>
                <button type="button" className="secondary small" disabled={!fit} onClick={() => setFit(null)}>Clear</button>
              </div>
              {fitMsg ? <p className="status error">{fitMsg}</p> : null}
              {fit ? (
                <div className={`fit-result ${fit.ok ? 'ok' : 'bad'}`} role="status">
                  <strong>{fit.ok ? 'Fits: nothing in the way' : `${fit.clashes.length} clash${fit.clashes.length === 1 ? '' : 'es'}`}</strong>
                  <span>{feet(fit.dims.w * M_PER_FT)} × {feet(fit.dims.d * M_PER_FT)} × {feet(fit.dims.h * M_PER_FT)} at x {r1(toFt(fit.centre).x)} ft, y {r1(toFt(fit.centre).y)} ft</span>
                  <span>Headroom above: {fit.headroom === null ? 'open' : ftIn(fit.headroom)}{fit.overhead ? ` (to ${fit.overhead})` : ''}</span>
                  {fit.clashes.length ? (
                    <ul>
                      {fit.clashes.slice(0, 8).map((c, i) => (
                        <li key={i}><button type="button" disabled={c.k === undefined} onClick={() => { if (c.k !== undefined) { setSelected(null); setSelectedScene([c.k]) } }}>{c.label}</button></li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : null}

          {panel === 'views' ? (
            <>
              <div className="row">
                <button type="button" className="small" onClick={saveView}>Save this view</button>
                {touring
                  ? <button type="button" className="secondary small" onClick={stopTour}>Stop tour</button>
                  : <button type="button" className="secondary small" disabled={views.length < 2} onClick={() => void playTour()}>Play tour</button>}
              </div>
              {views.length ? (
                <ul className="views-list">
                  {views.map((v, i) => (
                    <li key={i}>
                      <button type="button" className="view-go" aria-label={`Go to ${v.name}`} onClick={() => goView(v)}>{i + 1}</button>
                      <input value={v.name} aria-label="View name" onChange={(e) => setViews((vs) => vs.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
                      <button type="button" className="view-del" aria-label={`Delete ${v.name}`} onClick={() => setViews((vs) => vs.filter((_, j) => j !== i))}>×</button>
                    </li>
                  ))}
                </ul>
              ) : <p className="muted-note">Save viewpoints to come back to, or play them as a flythrough.</p>}
            </>
          ) : null}

          {panel === 'clash' ? (
            <>
              {clashRun ? <p className="clash-sum">{clashRun.pairsChecked} pairs checked in {Math.max(1, Math.round(clashRun.ms))} ms · {clashOpen.length} open</p> : null}
              {clashRun?.clashes.length ? (
                <>
                  <div className="chips" role="radiogroup" aria-label="Which clashes">
                    {(['open', 'new', 'all'] as const).map((k) => (
                      <button key={k} type="button" role="radio" aria-checked={clashShow === k} className={`chip${clashShow === k ? ' on' : ''}`} onClick={() => setClashShow(k)}>{k === 'open' ? 'Open' : k === 'new' ? 'New' : 'All'}</button>
                    ))}
                  </div>
                  <ul className="clash-list">
                    {clashRun.clashes.filter((c) => (clashShow === 'all' ? true : clashShow === 'new' ? c.status === 'new' : c.status !== 'resolved' && c.status !== 'approved')).slice(0, 60).map((c) => (
                      <li key={c.id} className={c.id === clashPick ? 'on' : ''}>
                        <button type="button" onClick={() => showClash(c)} title={c.why}>
                          <b className={`sev ${c.severity >= 70 ? 'hi' : c.severity >= 45 ? 'mid' : 'lo'}`}>{c.id}</b>
                          <span>{c.label}</span>
                          <small>{c.kind === 'hard' ? (c.amount_in > 0 ? `${fmtIn(c.amount_in)} into` : `${fmtIn(-c.amount_in)} apart`) : c.test === 'aisle-egress' ? 'in the way' : `${fmtIn(c.amount_in)} gap`} · {c.verified === 'voxels' ? 'scan-checked' : 'box'}</small>
                        </button>
                        <select value={c.status} aria-label={`Status of ${c.id}`} onChange={(e) => setClashStatus(c.id, e.target.value as Status)}>
                          {(['new', 'active', 'reviewed', 'approved', 'resolved'] as const).map((st) => <option key={st} value={st} disabled={st === 'resolved' || (st === 'new' && c.status !== 'new')}>{st}</option>)}
                        </select>
                      </li>
                    ))}
                  </ul>
                </>
              ) : clashRun ? <p className="fit-result ok"><strong>No clashes</strong><span>Every test passes. Each test above shows its closest call.</span></p> : null}
              <div className="row">
                <button type="button" className="small" onClick={() => runClash()}>Run now</button>
                <button type="button" className="secondary small" disabled={!canAsk} onClick={() => void ask('Review the clash test results: which clashes or near misses to deal with first, the likely cause of each, and a practical fix.')}>Review with Claude</button>
                <button type="button" className="secondary small" disabled={!clashRun?.clashes.length} onClick={exportClashes}>Export CSV</button>
              </div>
              <details className="clash-setup" open={!clashOpen.length}>
                <summary>Tests and limits</summary>
                <p className="muted-note">Tests run on their own whenever the model, its labels or a setting changes. Overlaps are checked against the scan's voxels, and expected contacts (hangers, heads on their pipes, connected runs) are left out.</p>
              <ul className="clash-tests">
                {clashTests.map((t) => {
                  const pt = clashRun?.perTest[t.id]
                  const n = pt?.found ?? 0
                  return (
                    <li key={t.id} className={t.on ? '' : 'off'}>
                      <label className="ct-name">
                        <input type="checkbox" checked={t.on} onChange={(e) => setClashTests((ts) => ts.map((x) => (x.id === t.id ? { ...x, on: e.target.checked } : x)))} />
                        <span>{t.name}</span>
                      </label>
                      <span className="ct-val" title={t.kind === 'hard' ? 'Penetration allowed (negative: clearance required)' : 'Required'}>
                        <input type="number" step={t.unit === 'in' ? 0.5 : 1} value={t.value} aria-label={`${t.name} setting in ${t.unit === 'in' ? 'inches' : 'feet'}`}
                          onChange={(e) => { const v = Number(e.target.value); if (Number.isFinite(v)) setClashTests((ts) => ts.map((x) => (x.id === t.id ? { ...x, value: v } : x))) }} />
                        {t.unit}
                      </span>
                      <b className={`ct-count ${!t.on ? '' : n ? 'bad' : 'ok'}`}>{t.on ? (n ? n : '✓') : '–'}</b>
                      <small>{t.on && pt?.closest && !n ? `Closest: ${pt.closest.text}` : t.about}</small>
                    </li>
                  )
                })}
              </ul>
              </details>
            </>
          ) : null}

          {panel === 'kg' && kg ? (
            <>
              <p className="kg-sum">
                <strong>{kg.size.toLocaleString()}</strong> triples · {(kg.size - kg.asserted).toLocaleString()} inferred ({kg.k.reasoner}) · rules: {kg.k.rule_engine === 'clips' ? 'CLIPS' : 'rules.clp in Python'}
              </p>
              {kg.k.findings.length ? (
                <>
                  <h3 className="kg-h">Rule findings</h3>
                  <ul className="kg-findings">
                    {kg.k.findings.map((f, i) => (
                      <li key={i} className={`sev-${f.severity}`}>
                        <button type="button" onClick={() => { const ids = [f.about, f.other].filter((x): x is string => !!x && sceneIndex.has(x)); if (ids.length) showFocus(ids) }}>
                          <b>{f.severity}</b><span>{f.message}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </>
              ) : null}
              <h3 className="kg-h">SPARQL</h3>
              <select className="kg-examples" aria-label="Example queries" value="" onChange={(e) => { const ex = SPARQL_EXAMPLES[Number(e.target.value)]; if (ex) { setSparqlText(ex.q); setSparqlOut(null) } }}>
                <option value="">Examples…</option>
                {SPARQL_EXAMPLES.map((ex, i) => <option key={i} value={i}>{ex.name}</option>)}
              </select>
              <textarea className="kg-query" spellCheck={false} aria-label="SPARQL query" value={sparqlText} rows={6}
                onChange={(e) => setSparqlText(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); runQuery() } }} />
              <div className="row">
                <button type="button" className="small" onClick={runQuery}>Run</button>
                <button type="button" className="secondary small" onClick={() => void saveFile('knowledge.ttl', toTurtle(kg), 'text/turtle')}>Download Turtle</button>
                <button type="button" className="secondary small" onClick={() => void fetch(`${SAMPLE}/ontology.ttl`).then((r) => r.text()).then((t) => saveFile('ontology.ttl', t, 'text/turtle')).catch(() => null)}>Ontology (OWL)</button>
              </div>
              {sparqlOut?.error ? <p className="status error">{sparqlOut.error}</p> : null}
              {sparqlOut?.r ? (
                sparqlOut.r.boolean !== undefined ? <p className="kg-sum"><strong>{sparqlOut.r.boolean ? 'Yes (true)' : 'No (false)'}</strong> · {sparqlOut.ms} ms</p> : (
                  <>
                    <p className="kg-sum">{sparqlOut.r.rows.length} row{sparqlOut.r.rows.length === 1 ? '' : 's'}{sparqlOut.r.truncated ? ' (first 500)' : ''} · {sparqlOut.ms} ms</p>
                    <div className="kg-table-wrap">
                      <table className="kg-table">
                        <thead><tr>{sparqlOut.r.vars.map((v) => <th key={v}>?{v}</th>)}</tr></thead>
                        <tbody>
                          {sparqlOut.r.rows.slice(0, 200).map((row, i) => (
                            <tr key={i}>{sparqlOut.r!.vars.map((v) => <td key={v}>{kgCell(row[v])}</td>)}</tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </>
                )
              ) : null}
            </>
          ) : null}

          {panel === 'points' ? (
            <>
              <p className="muted-note">Exact points in the voxel model, in feet (Z from the floor). Pick with the Point tool (P), or type coordinates. Ask about a pin by name: “what is above P1?”</p>
              <form className="dims-row" onSubmit={(e) => {
                e.preventDefault()
                const [x, y, z] = [pinInput.x, pinInput.y, pinInput.z].map(Number)
                if (![x, y, z].every(Number.isFinite) || [pinInput.x, pinInput.y, pinInput.z].some((v) => v.trim() === '')) return
                const w = fromFt(x, y, z)
                addPin(w, { x, y, z })
                setFlyTo((f) => ({ box: new THREE.Box3(w.clone(), w.clone()).expandByScalar(3), n: (f?.n ?? 0) + 1 }))
              }}>
                {(['x', 'y', 'z'] as const).map((k) => (
                  <label key={k}>{k.toUpperCase()}
                    <span><input type="number" step={0.1} value={pinInput[k]} aria-label={`${k.toUpperCase()} in feet`} onChange={(e) => setPinInput((v) => ({ ...v, [k]: e.target.value }))} /> ft</span>
                  </label>
                ))}
                <button type="submit" className="small">Pin</button>
              </form>
              {pins.length ? (
                <ul className="views-list pins-list">
                  {pins.map((x) => (
                    <li key={x.name}>
                      <button type="button" className="view-go" aria-label={`Show ${x.name}`} onClick={() => setFlyTo((f) => ({ box: new THREE.Box3(x.p.clone(), x.p.clone()).expandByScalar(3), n: (f?.n ?? 0) + 1 }))}>{x.name}</button>
                      <span className="pin-xyz">{r1(x.ft.x)}, {r1(x.ft.y)}, {r1(x.ft.z)} ft<small>{x.cell ? `voxel ${x.cell[0]}, ${x.cell[1]} · layer ${x.cell[2]}` : 'outside the grid'}{x.what ? ` · ${x.what}` : ''}</small></span>
                      <button type="button" className="view-ask" onClick={() => void ask(`What is at ${x.name}?`)}>Ask</button>
                      <button type="button" className="view-del" aria-label={`Delete ${x.name}`} onClick={() => setPins((ps) => ps.filter((y) => y.name !== x.name))}>×</button>
                    </li>
                  ))}
                </ul>
              ) : null}
            </>
          ) : null}
        </section>
      ) : null}

      {/* ---------------------------------------------------------------- ask / search */}
      <div className={`askdock${askFocus ? ' focused' : ''}`}>
        {thread.length && threadOpen ? (
          <ol className="glass thread" aria-live="polite" ref={(el) => { if (el) el.scrollTop = el.scrollHeight }}>
            {thread.map((t, k) => {
              const a = t.a
              if (!a) return (
                <li key={k}>
                  <p className="t-q">{t.q}</p>
                  <div className="t-a"><p className="t-live">{t.live ? brief(t.live).lead : t.tools.length ? `Measuring… ${t.tools[t.tools.length - 1].replace(/_/g, ' ')}` : 'Thinking…'}</p></div>
                </li>
              )
              const { lead, more } = brief(a.text, a.lead)
              const focus = t.focus ?? []
              const nums = new Map(focus.map((id, n) => [id, n + 1]))
              const latest = k === thread.length - 1
              const c = checkLine(a.check)
              const open = moreOpen === k
              const rich = (txt: string) => segments(txt, latest ? nums : new Map()).map((g, j) =>
                g.t === 'ref' ? (
                  <button key={j} type="button" className={`ref${calloutOn === g.s ? ' on' : ''}`} title={`Show ${g.s} in the model`} onClick={() => focusRef(g.s)}><b>{g.n}</b>{g.s}</button>
                ) : g.t === 'fig' ? <strong key={j}>{g.s}</strong> : <span key={j}>{g.s}</span>)
              const meta = `${a.mode === 'claude' ? 'Claude' : a.mode === 'server' ? 'seg3d server' : 'Built-in tools'}${a.tools.length ? ` · ${[...new Set(a.tools)].join(' → ').replace(/_/g, ' ')}` : ''}${a.note ? ` · ${a.note}` : ''}`
              return (
                <li key={k} className={latest ? 'latest' : 'past'}>
                  <p className="t-q">{t.q}</p>
                  <div className="t-a">
                    <p className="t-lead">
                      {rich(lead)}
                      {c ? <span className={`t-mark ${c.ok ? 'ok' : 'warn'}`} title={c.text} aria-label={c.text}>{c.ok ? '✓' : '⚠'}</span> : null}
                    </p>
                    {open ? (
                      <div className="t-more">
                        {more ? <p>{rich(more)}</p> : null}
                        {c ? <small className={`t-check ${c.ok ? 'ok' : 'warn'}`}>{c.ok ? '✓ ' : '⚠ '}{c.text}</small> : null}
                        <small>{meta}</small>
                      </div>
                    ) : null}
                    <div className="t-actions">
                      {focus.length && !latest ? <button type="button" className="t-btn" onClick={() => showFocus(focus)}>Show in model</button> : null}
                      {focus.length > 1 && latest ? <button type="button" className="t-btn" onClick={() => showFocus(focus)}>Frame all {focus.length}</button> : null}
                      <button type="button" className="t-btn" aria-expanded={open} onClick={() => setMoreOpen(open ? null : k)}>{open ? 'Less' : more ? 'More' : 'How'}</button>
                    </div>
                  </div>
                </li>
              )
            })}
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
              <button type="button" aria-label="Clear selection" onClick={() => { setSelected(null); setSelectedScene([]); setSelModel(null); setHighlight(null); setPageMarks([]) }}>×</button>
            </div>
          ) : null}
          {route ? (
            <div className="glass route-chip" role="status">
              <span>{route.wheelchair ? 'Wheelchair route' : 'Route'} to {route.label} · {ftIn(route.length)}</span>
              <button type="button" onClick={(e) => { (e.currentTarget as HTMLElement).blur(); apiRef.current?.ctl.followPath(route.points) }}>Walk it</button>
              <button type="button" aria-label="Clear route" onClick={() => { apiRef.current?.ctl.stopPath(); setRoute(null) }}>×</button>
            </div>
          ) : null}
          <form className="glass askbar" onSubmit={(e) => {
            e.preventDefault()
            if (hitIndex >= 0 && hits[hitIndex]) showHit(hits[hitIndex])
            else if (hits[0]?.key.startsWith('filter:')) showHit(hits[0])
            else void ask(question)
          }}>
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M12 3.5 13.8 9 19.5 10.5 13.8 12 12 17.5 10.2 12 4.5 10.5 10.2 9z" /><path d="M18.5 16.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z" /></svg>
            <input
              id="ask-input"
              ref={askInputRef}
              type="text"
              value={question}
              autoComplete="off"
              placeholder={canAsk ? 'Ask the model, or search R2, class:duct AND conf<80…' : hasModel ? 'Segment the scan to ask about it' : 'Open a scan to ask about it'}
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
            {api && canAsk ? (
              <button type="button" className={`ask-icon view-toggle${includeView ? ' on' : ''}`} aria-pressed={includeView}
                aria-label="Include the 3-D view" title={includeView ? 'Claude sees a picture of your view with each question (click to stop)' : 'Include the 3-D view: Claude also sees a picture of what you see'}
                onClick={() => setIncludeView((v) => !v)}>
                <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" /><circle cx="12" cy="12" r="3" /></svg>
              </button>
            ) : null}
            {route || wheelchair ? (
              <button type="button" className={`ask-icon${wheelchair ? ' on' : ''}`} aria-pressed={wheelchair} aria-label="Wheelchair routes"
                title={wheelchair ? 'Routes are planned for a wheelchair (wider, no steps)' : 'Plan routes for a wheelchair'} onClick={() => setWheelchair((v) => !v)}>
                <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="4.5" r="1.6" /><path d="M11 7.5v6h5l2.5 5M11 10h4.5" /><path d="M8.5 11a5 5 0 1 0 6.8 6.2" /></svg>
              </button>
            ) : null}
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

/** Exact coordinates of the voxel under the cursor (a slicer's coordinate readout). */
/** a number box that lets you type freely ("1.", "-") and commits each valid number */
function NumField({ value, step, onCommit }: { value: number; step: number; onCommit: (v: number) => void }) {
  const [text, setText] = useState(String(value))
  const focused = useRef(false)
  useEffect(() => { if (!focused.current) setText(String(value)) }, [value])
  return (
    <input type="number" step={step} value={text}
      onFocus={() => { focused.current = true }}
      onBlur={() => { focused.current = false; setText(String(value)) }}
      onChange={(e) => { setText(e.target.value); const v = Number(e.target.value); if (e.target.value.trim() !== '' && Number.isFinite(v)) onCommit(v) }} />
  )
}

function ProbeHud({ sink, describe }: { sink: React.MutableRefObject<((h: RayHit | null) => void) | null>; describe: (h: RayHit) => { xyz: string; cell: string; what: string } }) {
  const [h, setH] = useState<RayHit | null>(null)
  useEffect(() => {
    sink.current = setH
    return () => { sink.current = null }
  }, [sink])
  if (!h) return null
  const d = describe(h)
  return (
    <div className="glass probe-hud" aria-live="off" data-testid="probe">
      <strong>{d.xyz}</strong>
      <span>{d.cell}{d.cell && d.what ? ' · ' : ''}{d.what}</span>
    </div>
  )
}

/**
 * A slicer-style layer slider (as in Bambu Studio's preview): two handles step through the voxel layers,
 * showing the layer number and its height above the floor. Arrow keys move a handle one layer.
 */
function LayerSlider({ layers, cell, base, floor, section, onChange }: {
  layers: number; cell: number; base: number; floor: number; section: { on: boolean; min: number; max: number }
  onChange: (lo: number, hi: number) => void
}) {
  const track = useRef<HTMLDivElement>(null)
  const lo = section.on ? Math.max(0, Math.round((section.min - base) / cell)) : 0
  const hi = section.on ? Math.min(layers, Math.round((section.max - base) / cell)) : layers
  const drag = useRef<'lo' | 'hi' | null>(null)
  const layerAt = (clientY: number) => {
    const r = track.current!.getBoundingClientRect()
    return Math.round(Math.min(1, Math.max(0, (r.bottom - clientY) / r.height)) * layers)
  }
  const set = (which: 'lo' | 'hi', v: number) => {
    if (which === 'lo') onChange(Math.min(v, hi), hi)
    else onChange(lo, Math.max(v, lo))
  }
  const label = (k: number) => `${k}`
  const height = (k: number) => ftIn(Math.max(0, base + k * cell - floor))
  const handle = (which: 'lo' | 'hi') => {
    const k = which === 'lo' ? lo : hi
    return (
      <div role="slider" tabIndex={0} className={`layer-handle ${which}`} style={{ bottom: `${(k / layers) * 100}%` }}
        aria-label={which === 'lo' ? 'Bottom layer' : 'Top layer'} aria-valuemin={0} aria-valuemax={layers} aria-valuenow={k}
        aria-valuetext={`layer ${k}, ${height(k)}`}
        onPointerDown={(e) => { e.stopPropagation(); drag.current = which; (e.target as HTMLElement).setPointerCapture(e.pointerId) }}
        onPointerMove={(e) => { if (drag.current === which) set(which, layerAt(e.clientY)) }}
        onPointerUp={() => { drag.current = null }}
        onKeyDown={(e) => {
          const step = e.shiftKey ? 10 : 1
          if (e.key === 'ArrowUp' || e.key === 'ArrowRight') { e.preventDefault(); e.stopPropagation(); set(which, Math.min(layers, k + step)) }
          else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') { e.preventDefault(); e.stopPropagation(); set(which, Math.max(0, k - step)) }
          else if (e.key === 'Home') { e.preventDefault(); set(which, 0) }
          else if (e.key === 'End') { e.preventDefault(); set(which, layers) }
        }}>
        <span className="layer-tag"><b>{label(k)}</b>{height(k)}</span>
      </div>
    )
  }
  return (
    <div className="glass layer-slider" aria-label="Voxel layers">
      <button type="button" className="layer-all" title="Show every layer" disabled={!section.on} onClick={() => onChange(0, layers)}>All</button>
      <div className="layer-track" ref={track}
        onPointerDown={(e) => { const v = layerAt(e.clientY); set(Math.abs(v - lo) < Math.abs(v - hi) ? 'lo' : 'hi', v) }}>
        <div className="layer-fill" style={{ bottom: `${(lo / layers) * 100}%`, top: `${100 - (hi / layers) * 100}%` }} />
        {handle('hi')}
        {handle('lo')}
      </div>
    </div>
  )
}

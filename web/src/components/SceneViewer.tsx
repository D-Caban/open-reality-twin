/**
 * 3-D viewer: voxel model and / or point cloud, lit like an outdoor model (sky, sun shadows, ambient
 * occlusion, filmic tone mapping), with Navisworks-style navigation (toolbar, ViewCube, walk / fly HUD).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react'
import { Canvas, useFrame, useThree } from '@react-three/fiber'
import { Html } from '@react-three/drei'
import * as THREE from 'three'
import type { PlyCloud } from '../lib/ply'
import { NavigationController, type NavSettings, type Tool } from '../nav/NavigationController'
import { SpatialIndex, type RayHit } from '../nav/SpatialIndex'
import { NavHud, NavSettingsPanel, NavToolbar } from '../nav/NavToolbar'
import { ViewCube } from '../nav/ViewCube'
import { PointLayer } from '../viewer/PointLayer'
import type { ColourMode, Lighting, RenderMode, VoxelModel } from '../viewer/VoxelModel'
import { ftIn } from '../lib/units'
import { MODEL_BASE, MODEL_SPAN, modelPayload, type DesignModel } from '../viewer/DesignModel'
import { OpsLayer, type SimClock } from '../viewer/OpsLayer'
import type { OpsPlan } from '../viewer/OpsSim'
import { SPLAT_BUDGET, spark, type SplatLayer, type SplatQuality } from '../viewer/SplatLayer'

/** What the App can ask of the viewer (analysis, capture, guided walks). */
export type ViewerApi = {
  ctl: NavigationController
  index: () => SpatialIndex | null
  /** the current view as an image (JPEG), at most maxW pixels wide */
  capture: (maxW?: number) => Promise<Blob | null>
  /** floor height under the camera (or the lowest floor of the model) */
  floorY: () => number
}

export type Measure = { a: THREE.Vector3; b: THREE.Vector3 }

/** Index payloads: segmented objects (point cloud) as is, scene-graph objects (voxel model) offset, elements of
 * appended design models (BIM / CAD) above MODEL_BASE. */
export const SCENE_BASE = 1 << 24
export type Pick = { kind: 'seg' | 'scene'; index: number; el?: undefined } | { kind: 'model'; index: number; el: number } | null
export const decodePayload = (p: number): Pick =>
  p < 0 ? null
    : p >= MODEL_BASE ? { kind: 'model', index: Math.floor((p - MODEL_BASE) / MODEL_SPAN), el: (p - MODEL_BASE) % MODEL_SPAN }
      : p >= SCENE_BASE ? { kind: 'scene', index: p - SCENE_BASE } : { kind: 'seg', index: p }

/** ?quality=low: one device pixel per CSS pixel (software rendering, tests, weak GPUs) */
const LOW = typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('quality') === 'low'
/** pixel ratio at rest, and while the camera moves (fewer pixels to shade, restored when it stops) */
const BASE_DPR = LOW ? 1 : Math.min(typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1, 1.75)
const MOVING_DPR = BASE_DPR > 1.2 ? 1 : Math.max(0.6, BASE_DPR * 0.75)
const IDLE_MS = 250
// v3: only the settings the panel still shows are kept (older saved schemes would override the defaults)
const PREFS_KEY = 'ort.navigation.v3'
const PREF_KEYS = ['walkSpeed', 'eyeHeight', 'collision', 'invertOrbit', 'invertWheel', 'fov'] as const

export type ViewerProps = {
  /** navigation toolbar shown (opened from the gear key on the left rail); default shown */
  toolsOpen?: boolean
  cloud: PlyCloud | null
  /** Gaussian splats drawn as splats (its centres are `cloud`, for collision and picking) */
  splat?: SplatLayer | null
  showSplats?: boolean
  /** level-of-detail budget for splats */
  splatQuality?: SplatQuality
  /** appended design models (BIM / CAD / meshes), drawn with the scan */
  models?: DesignModel[]
  /** changes whenever a model's placement, visibility or opacity changes */
  modelsRev?: number
  /** the model element selected: model index and element index */
  selectedModel?: { index: number; el: number } | null
  pointObjectIndex: Int32Array | null
  voxels: VoxelModel | null
  showPoints: boolean
  showModel: boolean
  colourMode: ColourMode
  edges: boolean
  sky: boolean
  section: { on: boolean; min: number; max: number }
  /** sun shadows (off for weak GPUs / very large models) */
  shadows: boolean
  /** voxel model: rasterised greedy chunks, or ray-marched through the 3-D texture */
  renderMode: RenderMode
  /** frame this box (search results, answers); `n` changes for each request */
  flyTo?: { box: THREE.Box3; n: number } | null
  /** section box (crop to selection), world space; combined with the height section */
  crop?: THREE.Box3 | null
  /** what-if layout box: green when it fits, red when it clashes */
  layoutBox?: { box: THREE.Box3; ok: boolean } | null
  /** a guided route on the floor */
  route?: THREE.Vector3[] | null
  /** a left click on the model while placing something (consumes the click) */
  onPlace?: ((hit: RayHit | null) => void) | null
  onApi?: (api: ViewerApi | null) => void
  /** Point tool pins (exact voxels), drawn with their names */
  pins?: { name: string; p: THREE.Vector3 }[]
  /** numbered callouts over the objects an answer names (top centre of each), and the chip pressed */
  callouts?: { n: number; id: string; p: THREE.Vector3; on: boolean; box: THREE.Box3 }[]
  /** the clash being looked at: where the two objects meet */
  clashBox?: THREE.Box3 | null
  onCallout?: (id: string) => void
  onPoint?: (hit: RayHit) => void
  onClearPins?: () => void
  /** the model under the cursor (not while dragging), for the coordinate readout */
  onHover?: (hit: RayHit | null) => void
  /** selected segmented object (point cloud) */
  selectedSeg: number | null
  /** selected scene objects (voxel model) */
  selectedScene: number[]
  /** MEP system colour of a scene object, or null */
  systemColour: (obj: number) => string | null
  selectionBoxes: THREE.Box3[]
  highlightBoxes: THREE.Box3[]
  highlightMarkers: THREE.Vector3[]
  objectBounds: (pick: Pick) => THREE.Box3 | null
  onPick: (pick: Pick, mods: { shift: boolean; ctrl: boolean }) => void
  /** live-twin equipment pins (world positions) */
  twinMarkers?: { id: string; pos: THREE.Vector3; label: string; colour: string; selected?: boolean }[]
  onTwinMarker?: (id: string) => void
  /** the warehouse operations simulation (trucks, forklifts, pallets), driven by the twin's clock */
  ops?: { plan: OpsPlan; key: string; clock: MutableRefObject<SimClock>; toWorld: THREE.Matrix4; routes: boolean } | null
}

type Built = { index: SpatialIndex | null; ms: number }

function buildIndex(cloud: PlyCloud | null, showPoints: boolean, pointObjectIndex: Int32Array | null, voxels: VoxelModel | null, showModel: boolean,
  models: DesignModel[] = []): Built {
  const t0 = performance.now()
  const useVox = voxels && showModel
  const useCloud = cloud && showPoints
  const shown = models.map((m, k) => ({ m, k })).filter(({ m }) => m.placement.visible && (m.parts.length || m.lines))
  if (!useVox && !useCloud && !shown.length) return { index: null, ms: 0 }
  let index: SpatialIndex
  if (shown.length) {
    // design models join whatever else is shown: one index covering everything
    const b = new THREE.Box3()
    for (const { m } of shown) b.union(m.worldBox())
    let cell = Math.min(0.5, Math.max(0.05, b.getSize(new THREE.Vector3()).length() / 600))
    if (useVox) { b.union(voxels.bounds()); cell = Math.max(voxels.voxelSize, 0.05) }
    if (useCloud) {
      const cb = new THREE.Box3(new THREE.Vector3(...cloud.bbox.min), new THREE.Vector3(...cloud.bbox.max))
      b.union(cb)
      if (!useVox) cell = SpatialIndex.autoCell(cb, cloud.count)
    }
    index = new SpatialIndex(cell, b.min.clone().subScalar(cell * 4))
    if (useVox) {
      const pay = new Int32Array(voxels.count)
      for (let v = 0; v < voxels.count; v++) pay[v] = voxels.obj[v] >= 0 ? SCENE_BASE + voxels.obj[v] : -1
      index.addCubes(voxels.centres(), voxels.count, voxels.voxelSize, pay)
    }
    if (useCloud) index.addPositions(cloud.positions, cloud.count, pointObjectIndex ?? new Int32Array(cloud.count).fill(-1))
    for (const { m, k } of shown) {
      const { pos, el } = m.samples(cell * 0.7)
      const pay = new Int32Array(el.length)
      for (let i = 0; i < el.length; i++) pay[i] = modelPayload(k, el[i])
      index.addPositions(pos, el.length, pay)
    }
  } else if (useVox) {
    const b = voxels.bounds()
    if (useCloud) b.expandByPoint(new THREE.Vector3(...cloud.bbox.min)).expandByPoint(new THREE.Vector3(...cloud.bbox.max))
    const cell = Math.max(voxels.voxelSize, 0.05)
    index = new SpatialIndex(cell, b.min.clone().subScalar(cell * 4))
    const pay = new Int32Array(voxels.count)
    for (let v = 0; v < voxels.count; v++) pay[v] = voxels.obj[v] >= 0 ? SCENE_BASE + voxels.obj[v] : -1
    index.addCubes(voxels.centres(), voxels.count, voxels.voxelSize, pay)
    if (useCloud) index.addPositions(cloud.positions, cloud.count, pointObjectIndex ?? new Int32Array(cloud.count).fill(-1))
  } else {
    const bbox = new THREE.Box3(new THREE.Vector3(...cloud!.bbox.min), new THREE.Vector3(...cloud!.bbox.max))
    index = SpatialIndex.fromPositions(cloud!.positions, cloud!.count, {
      bbox, payload: pointObjectIndex ?? new Int32Array(cloud!.count).fill(-1),
    })
  }
  return { index, ms: performance.now() - t0 }
}

function skyTexture(): THREE.Texture {
  const c = document.createElement('canvas')
  c.width = 2
  c.height = 256
  const g = c.getContext('2d')!
  const gr = g.createLinearGradient(0, 0, 0, 256)
  gr.addColorStop(0, '#6f9cc9')
  gr.addColorStop(0.5, '#c4d6e6')
  gr.addColorStop(1, '#e8e3d8')
  g.fillStyle = gr
  g.fillRect(0, 0, 2, 256)
  const t = new THREE.CanvasTexture(c)
  t.colorSpace = THREE.SRGBColorSpace
  return t
}

type WorldProps = ViewerProps & {
  built: Built
  onController: (ctl: NavigationController | null) => void
  ctlRef: React.RefObject<NavigationController | null>
  readout: React.RefObject<HTMLDivElement | null>
  labels: React.RefObject<HTMLDivElement | null>
}

/** The orbit pivot: a small see-through voxel drawn over the model, the same size on screen at any distance. */
function makePivotVoxel() {
  const g = new THREE.Group()
  g.name = 'pivot-voxel'
  g.visible = false
  g.renderOrder = 999
  const box = new THREE.BoxGeometry(1, 1, 1)
  const fill = new THREE.Mesh(box, new THREE.MeshBasicMaterial({ color: 0x5fd3ff, transparent: true, opacity: 0.28, depthTest: false, depthWrite: false }))
  const edges = new THREE.LineSegments(new THREE.EdgesGeometry(box), new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.95, depthTest: false }))
  fill.renderOrder = 999
  edges.renderOrder = 1000
  g.add(fill, edges)
  return g
}
/** the pivot voxel's edge on screen, px */
const PIVOT_PX = 14

function World(props: WorldProps) {
  const { camera, gl, scene, invalidate, setDpr } = useThree()
  const pivotVoxel = useMemo(makePivotVoxel, [])
  useEffect(() => {
    scene.add(pivotVoxel)
    return () => {
      scene.remove(pivotVoxel)
      pivotVoxel.traverse((o) => { if (o instanceof THREE.Mesh || o instanceof THREE.LineSegments) { o.geometry.dispose(); (o.material as THREE.Material).dispose() } })
    }
  }, [scene, pivotVoxel])
  const { cloud, voxels, built, section, sky } = props
  const models = props.models
  const live = useRef(props)
  live.current = props
  const lastMove = useRef(0)
  const homeKey = useRef('')
  // Rendering is on demand: a frame is drawn only when something changed. The sun's shadow map is
  // drawn only when geometry, visibility or the section changes, not every frame.
  const refresh = useCallback((shadows = false) => {
    if (shadows) gl.shadowMap.needsUpdate = true
    invalidate()
  }, [gl, invalidate])
  const idleTimer = useRef<number>(0)
  const lighting = useRef<Lighting | null>(null)
  const sectionRange = useRef<{ y: [number, number] | null; box: THREE.Box3 | null }>({ y: null, box: null })

  // ------------------------------------------------------------ controller
  useEffect(() => {
    const ctl = new NavigationController(camera as THREE.PerspectiveCamera, gl.domElement, {
      onSelect: (hit, mods) => live.current.onPick(hit ? decodePayload(hit.payload) : null, mods),
      objectBounds: (payload) => live.current.objectBounds(decodePayload(payload)),
      selectionBounds: () => {
        const b = new THREE.Box3()
        live.current.selectionBoxes.forEach((x) => b.union(x))
        return b.isEmpty() ? null : b
      },
      onChange: () => {
        lastMove.current = performance.now()
        invalidate()
        // one more frame once the camera has stopped: full resolution and every point again
        window.clearTimeout(idleTimer.current)
        idleTimer.current = window.setTimeout(() => invalidate(), IDLE_MS + 30)
      },
    })
    ctl.hooks.onClickPoint = (hit) => {
      const place = live.current.onPlace
      if (!place) return false
      place(hit)
      return true
    }
    props.ctlRef.current = ctl
    props.onController(ctl)
    props.onApi?.({
      ctl,
      index: () => ctl.index,
      floorY: () => {
        const p = camera.position
        return ctl.index?.floorBelow(p.x, p.y, p.z, 500, 0.15) ?? ctl.bounds.min.y
      },
      capture: (maxW = 768) => {
        // draw now and copy at once: the WebGL buffer is not kept after the frame is shown
        gl.render(scene, camera)
        const src = gl.domElement
        const k = Math.min(1, maxW / src.width)
        const c = document.createElement('canvas')
        c.width = Math.round(src.width * k)
        c.height = Math.round(src.height * k)
        c.getContext('2d')!.drawImage(src, 0, 0, c.width, c.height)
        return new Promise((res) => c.toBlob((b) => res(b), 'image/jpeg', 0.82))
      },
    })
    const w = window as unknown as Record<string, unknown>
    w.__nav = {
      ctl,
      scene,
      state: () => ctl.getState(),
      index: () => {
        const ix = ctl.index
        return ix ? { cell: ix.cell, cells: ix.size, bounds: [ix.bounds.min.toArray(), ix.bounds.max.toArray()], buildMs: live.current.built.ms } : null
      },
      /** render n frames synchronously (glFinish) and report the cost of one: performance tests */
      bench: (n = 5) => {
        const ctx = gl.getContext()
        const px = new Uint8Array(4)
        // readPixels waits for the GPU (finish() alone may return early)
        const sync = () => ctx.readPixels(0, 0, 1, 1, ctx.RGBA, ctx.UNSIGNED_BYTE, px)
        gl.render(scene, camera)
        sync()
        const t0 = performance.now()
        for (let i = 0; i < n; i++) {
          if (gl.shadowMap.autoUpdate === false) gl.shadowMap.needsUpdate = false
          gl.render(scene, camera)
          sync()
        }
        const ms = (performance.now() - t0) / n
        return { ms, triangles: gl.info.render.triangles, calls: gl.info.render.calls, pixels: gl.domElement.width * gl.domElement.height, geometryMB: gl.info.memory }
      },
      /** render now and read one canvas pixel (CSS px from the canvas' top left): rendering tests */
      pixel: (x: number, y: number) => {
        gl.render(scene, camera)
        const ctx = gl.getContext()
        const px = new Uint8Array(4)
        const k = gl.getPixelRatio()
        ctx.readPixels(Math.round(x * k), Math.round(gl.domElement.height - y * k), 1, 1, ctx.RGBA, ctx.UNSIGNED_BYTE, px)
        return Array.from(px)
      },
      /** hide / show drawn geometry without touching navigation (software-WebGL tests) */
      setDrawn: (on: boolean) => {
        const objs = [...['voxel-model', 'point-cloud', 'gaussian-splats'].map((n) => scene.getObjectByName(n)), ...scene.children.filter((c) => c.name.startsWith('design-model:'))]
        for (const o of objs) {
          if (!o) continue
          if (!on) { o.userData.wasVisible = o.visible; o.visible = false } else if (o.userData.wasVisible !== undefined) o.visible = o.userData.wasVisible
        }
      },
      project: (p: number[]) => {
        const v = new THREE.Vector3(...p).project(camera)
        const r = gl.domElement.getBoundingClientRect()
        return [r.left + ((v.x + 1) / 2) * r.width, r.top + ((1 - v.y) / 2) * r.height, v.z]
      },
    }
    return () => {
      ctl.dispose()
      props.ctlRef.current = null
      props.onController(null)
      props.onApi?.(null)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [camera, gl])

  // ------------------------------------------------------------ index, bounds, home view
  useEffect(() => {
    const ctl = props.ctlRef.current
    if (!ctl) return
    ctl.setIndex(built.index)
    const b = built.index?.bounds ?? (voxels ? voxels.bounds() : cloud ? new THREE.Box3(new THREE.Vector3(...cloud.bbox.min), new THREE.Vector3(...cloud.bbox.max)) : null)
    if (!b || b.isEmpty()) return
    ctl.bounds.copy(b)
    const cam = camera as THREE.PerspectiveCamera
    const diag = b.getSize(new THREE.Vector3()).length()
    cam.near = Math.min(0.05, Math.max(0.01, diag / 20000))
    cam.far = Math.max(diag * 25, 500)
    cam.updateProjectionMatrix()
    // a new model: frame it from the south-east, above, and make that Home. Moving an appended design model
    // does not re-frame (only a new scan, or the first model when nothing else is open)
    const base = voxels ? voxels.bounds() : cloud ? new THREE.Box3(new THREE.Vector3(...cloud.bbox.min), new THREE.Vector3(...cloud.bbox.max)) : null
    const boxKey = (x: THREE.Box3) => `${x.min.toArray().map((v) => v.toFixed(1))}|${x.max.toArray().map((v) => v.toFixed(1))}`
    const key = base ? boxKey(base) : homeKey.current.startsWith('m:') ? homeKey.current : `m:${boxKey(b)}`
    if (key !== homeKey.current) {
      homeKey.current = key
      const ms = ctl.settings.transitionMs
      ctl.settings.transitionMs = 0
      ctl.setTool('pointer')
      ctl.viewFrom(new THREE.Vector3(0.55, 0.62, 1))
      ctl.settings.transitionMs = ms
      ctl.setHomeFromCurrent()
      ctl.setPivot(b.getCenter(new THREE.Vector3()))
    }
  }, [built, voxels, cloud, camera])
  useEffect(() => { if (!models?.length && homeKey.current.startsWith('m:')) homeKey.current = '' }, [models])

  // ------------------------------------------------------------ fly to a search result / answer
  useEffect(() => {
    const ctl = props.ctlRef.current
    if (!ctl || !props.flyTo || props.flyTo.box.isEmpty()) return
    if (ctl.tool === 'walk' || ctl.tool === 'fly' || ctl.tool === 'lookAround') ctl.setTool('pointer')
    ctl.frameBox(props.flyTo.box.clone().expandByScalar(0.3))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.flyTo])

  // ------------------------------------------------------------ section planes
  const planes = useMemo(() => [
    new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), new THREE.Plane(new THREE.Vector3(0, -1, 0), 0),
    new THREE.Plane(new THREE.Vector3(1, 0, 0), 0), new THREE.Plane(new THREE.Vector3(-1, 0, 0), 0),
    new THREE.Plane(new THREE.Vector3(0, 0, 1), 0), new THREE.Plane(new THREE.Vector3(0, 0, -1), 0),
  ], [])
  const crop = props.crop ?? null
  useEffect(() => {
    // the height section and the section box combine into one clip box
    const yMin = Math.max(section.on ? section.min : -1e9, crop ? crop.min.y : -1e9)
    const yMax = Math.min(section.on ? section.max : 1e9, crop ? crop.max.y : 1e9)
    planes[0].constant = -yMin
    planes[1].constant = yMax
    planes[2].constant = crop ? -crop.min.x : 1e9
    planes[3].constant = crop ? crop.max.x : 1e9
    planes[4].constant = crop ? -crop.min.z : 1e9
    planes[5].constant = crop ? crop.max.z : 1e9
    const yOn = section.on || !!crop
    if (built.index) {
      built.index.clipY = yOn ? [yMin, yMax] : null
      built.index.clipBox = crop
    }
    sectionRange.current = { y: yOn ? [yMin, yMax] : null, box: crop }
    if (voxels && lighting.current) voxels.setLighting(lighting.current, sectionRange.current)
    refresh(true)
  }, [section.on, section.min, section.max, crop, planes, built, refresh, voxels])

  // ------------------------------------------------------------ point layer
  const layer = useMemo(() => {
    if (!cloud) return null
    const b = new THREE.Box3(new THREE.Vector3(...cloud.bbox.min), new THREE.Vector3(...cloud.bbox.max))
    const size = Math.min(Math.max(SpatialIndex.autoCell(b, cloud.count, 0.004, 0.2) * 0.75, 0.008), 0.12)
    return new PointLayer(cloud, size)
  }, [cloud])
  useEffect(() => {
    if (!layer) return
    layer.material.clippingPlanes = planes
    scene.add(layer.points)
    refresh(true)
    return () => {
      scene.remove(layer.points)
      layer.dispose()
    }
  }, [layer, scene, planes, refresh])
  useEffect(() => { if (layer) { layer.points.visible = props.showPoints; refresh(true) } }, [layer, props.showPoints, refresh])
  useEffect(() => {
    if (!layer) return
    const sel = props.selectedSeg
    const poi = props.pointObjectIndex
    const hb = props.highlightBoxes
    if (hb.length) {
      const v = new THREE.Vector3()
      const pos = cloud!.positions
      layer.paint((i) => { v.set(pos[3 * i], pos[3 * i + 1], pos[3 * i + 2]); return hb.some((b) => b.containsPoint(v)) }, [242, 173, 76])
    } else if (sel !== null && poi) layer.paint((i) => poi[i] === sel, [90, 215, 255])
    else layer.paint(null)
    refresh()
  }, [layer, cloud, props.selectedSeg, props.pointObjectIndex, props.highlightBoxes, refresh])

  // ------------------------------------------------------------ voxel model
  useEffect(() => {
    if (!voxels) return
    voxels.material.clippingPlanes = planes
    voxels.material.clipShadows = true
    scene.add(voxels.mesh)
    refresh(true)
    ;(window as unknown as { __voxelStats?: unknown }).__voxelStats = { ...voxels.stats, volumetric: voxels.volumetric, voxels: voxels.count }
    return () => { scene.remove(voxels.mesh) }
  }, [voxels, scene, planes, refresh])
  useEffect(() => { if (voxels) { voxels.mesh.visible = props.showModel; refresh(true) } }, [voxels, props.showModel, refresh])
  useEffect(() => { if (voxels) { voxels.edges = props.edges; refresh() } }, [voxels, props.edges, refresh])
  useEffect(() => { if (voxels) { voxels.setMode(props.renderMode); refresh(true) } }, [voxels, props.renderMode, refresh])
  useEffect(() => {
    if (!voxels) return
    const hb = props.highlightBoxes
    let hl: ((v: number) => boolean) | null = null
    if (hb.length) {
      const c = voxels.centres()
      const p = new THREE.Vector3()
      hl = (v) => { p.set(c[3 * v], c[3 * v + 1], c[3 * v + 2]); return hb.some((b) => b.containsPoint(p)) }
    }
    voxels.paint(props.colourMode, props.systemColour, new Set(props.selectedScene), hl)
    refresh()
  }, [voxels, props.colourMode, props.systemColour, props.selectedScene, props.highlightBoxes, refresh])

  // ------------------------------------------------------------ Gaussian splats (Spark)
  const splat = props.splat ?? null
  const sparkRef = useRef<import('@sparkjsdev/spark').SparkRenderer | null>(null)
  useEffect(() => {
    if (!splat) return
    let live = true
    void spark().then(({ SparkRenderer }) => {
      if (!live) return
      if (!sparkRef.current) {
        // on-demand rendering: Spark re-sorts in a worker and asks for a frame when it is done
        sparkRef.current = new SparkRenderer({ renderer: gl, onDirty: () => invalidate(), enableLod: true,
          lodSplatCount: SPLAT_BUDGET[props.splatQuality ?? 'balanced'] })
        sparkRef.current.name = 'spark-renderer'
        scene.add(sparkRef.current)
      }
      splat.mesh.name = 'gaussian-splats'
      scene.add(splat.mesh)
      refresh()
    })
    return () => {
      live = false
      scene.remove(splat.mesh)
      void splat.clip(null, scene)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [splat, scene, gl, invalidate, refresh])
  useEffect(() => () => { if (sparkRef.current) { scene.remove(sparkRef.current); sparkRef.current.dispose?.(); sparkRef.current = null } }, [scene])
  useEffect(() => {
    if (!splat) return
    splat.mesh.visible = props.showSplats !== false
    refresh()
  }, [splat, props.showSplats, refresh])
  useEffect(() => {
    if (sparkRef.current) { sparkRef.current.lodSplatCount = SPLAT_BUDGET[props.splatQuality ?? 'balanced']; refresh() }
  }, [props.splatQuality, refresh])
  useEffect(() => {
    // the height section and section box cut the splats too (a box SDF edit hides what is outside)
    if (!splat) return
    const on = section.on || !!crop
    if (!on) { void splat.clip(null, scene).then(() => refresh()); return }
    const big = 1e5
    const box = new THREE.Box3(
      new THREE.Vector3(crop ? crop.min.x : -big, Math.max(section.on ? section.min : -big, crop ? crop.min.y : -big), crop ? crop.min.z : -big),
      new THREE.Vector3(crop ? crop.max.x : big, Math.min(section.on ? section.max : big, crop ? crop.max.y : big), crop ? crop.max.z : big))
    void splat.clip(box, scene).then(() => refresh())
  }, [splat, section.on, section.min, section.max, crop, scene, refresh])

  // ------------------------------------------------------------ appended design models
  useEffect(() => {
    if (!models?.length) return
    for (const m of models) {
      m.setClipping(planes)
      scene.add(m.group)
    }
    refresh(true)
    return () => { for (const m of models) scene.remove(m.group) }
  }, [models, scene, planes, refresh])
  useEffect(() => {
    if (!models?.length) return
    for (const m of models) m.applyPlacement()
    refresh(true)
  }, [models, props.modelsRev, refresh])
  const selModel = props.selectedModel ?? null
  useEffect(() => {
    if (!models?.length) return
    models.forEach((m, k) => m.highlight(selModel && selModel.index === k ? selModel.el : null))
    refresh()
  }, [models, selModel, refresh])

  // ------------------------------------------------------------ environment: sky, sun, ground
  const bounds = built.index?.bounds ?? null
  useEffect(() => {
    const b = bounds && !bounds.isEmpty() ? bounds : new THREE.Box3(new THREE.Vector3(-10, 0, -10), new THREE.Vector3(10, 4, 10))
    const c = b.getCenter(new THREE.Vector3())
    const R = Math.max(b.getSize(new THREE.Vector3()).length() / 2, 6)
    const group = new THREE.Group()
    group.name = 'environment'
    const tex = sky ? skyTexture() : null
    scene.background = tex ?? new THREE.Color('#0b1118')
    scene.fog = sky ? new THREE.Fog(0xd5dee7, R * 3, R * 10) : new THREE.Fog(0x0b1118, R * 3, R * 10)
    group.add(new THREE.HemisphereLight(sky ? 0xe3edf7 : 0xb8c8da, sky ? 0x8c8273 : 0x2a2f36, sky ? 0.95 : 0.8))
    const sun = new THREE.DirectionalLight(0xfff0d8, sky ? 2.2 : 1.6)
    sun.position.copy(c).add(new THREE.Vector3(0.42, 1, 0.55).normalize().multiplyScalar(R * 2.2))
    sun.target.position.copy(c)
    sun.castShadow = props.shadows
    gl.shadowMap.enabled = props.shadows
    sun.shadow.mapSize.set(4096, 4096)
    const sc = sun.shadow.camera
    sc.left = -R; sc.right = R; sc.top = R; sc.bottom = -R
    sc.near = R * 0.2; sc.far = R * 5
    sun.shadow.bias = -0.0004
    sun.shadow.normalBias = Math.max(0.02, (voxels?.voxelSize ?? 0.05) * 0.6)
    sun.shadow.radius = 3
    sun.shadow.camera.layers.enable(1) // ray-marched mode: the hidden chunk meshes still cast onto the ground
    group.add(sun, sun.target)
    const hemi = group.children[0] as THREE.HemisphereLight
    lighting.current = {
      sunDir: sun.position.clone().sub(sun.target.position).normalize(),
      sunColor: sun.color.clone().multiplyScalar(sun.intensity),
      sky: hemi.color.clone().multiplyScalar(hemi.intensity),
      ground: hemi.groundColor.clone().multiplyScalar(hemi.intensity),
      shadows: props.shadows,
    }
    if (voxels) voxels.setLighting(lighting.current, sectionRange.current)
    const ground = new THREE.Mesh(
      new THREE.CircleGeometry(R * 12, 64),
      new THREE.MeshStandardMaterial({ color: sky ? 0x8f8b80 : 0x1a2129, roughness: 0.96 }),
    )
    ground.rotation.x = -Math.PI / 2
    ground.position.set(c.x, b.min.y - 0.02, c.z)
    ground.receiveShadow = true
    ground.name = 'ground'
    group.add(ground)
    scene.add(group)
    refresh(true)
    return () => {
      scene.remove(group)
      tex?.dispose()
      ground.geometry.dispose()
      ;(ground.material as THREE.Material).dispose()
      sun.shadow.map?.dispose()
    }
  }, [bounds, sky, scene, voxels, props.shadows, gl, refresh])
  useEffect(() => {
    // shadow receivers compile differently with shadows on / off
    if (voxels) voxels.material.needsUpdate = true
    scene.traverse((o) => { const m = (o as THREE.Mesh).material as THREE.Material | undefined; if (m && 'needsUpdate' in m) m.needsUpdate = true })
    refresh(true)
  }, [props.shadows, voxels, scene, refresh])

  // ------------------------------------------------------------ per frame
  const tmp = useMemo(() => new THREE.Vector3(), [])
  const acc = useRef(0)
  const lastFrame = useRef(0)
  const fps = useRef(0)
  useFrame((_, frameDt) => {
    const ctl = props.ctlRef.current
    if (!ctl) return
    // after an idle pause the clock's delta is the whole pause: treat the first frame as one frame
    const now = performance.now()
    const dt = now - lastFrame.current > 200 ? 1 / 60 : frameDt
    lastFrame.current = now
    ctl.update(dt)
    // measurement labels follow their lines on screen
    const lab = props.labels.current
    if (lab) {
      const r = gl.domElement.getBoundingClientRect()
      const host = lab.getBoundingClientRect()
      lab.querySelectorAll<HTMLElement>('[data-mx]').forEach((el) => {
        let v = new THREE.Vector3(Number(el.dataset.mx), Number(el.dataset.my), Number(el.dataset.mz)).project(camera)
        // a callout whose usual spot (above the object) is out of view moves to the part of the object in view:
        // of the box points nearest the line of sight at a few distances, the one nearest the middle of the screen,
        // kept clear of the toolbars at the edges
        const off = (u: THREE.Vector3) => u.z > 1 || Math.abs(u.x) > 0.8 || Math.abs(u.y) > 0.8
        if (el.dataset.box && off(v)) {
          const b = el.dataset.box.split(',').map(Number)
          const box = new THREE.Box3(new THREE.Vector3(b[0], b[1], b[2]), new THREE.Vector3(b[3], b[4], b[5]))
          const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion)
          let best: THREE.Vector3 | null = null, score = Infinity
          for (const d of [1, 2, 4, 8, 16, 32, 64]) {
            const u = box.clampPoint(camera.position.clone().addScaledVector(fwd, d), new THREE.Vector3()).project(camera)
            const sc = Math.max(Math.abs(u.x), Math.abs(u.y))
            if (u.z < 1 && sc < score) { best = u; score = sc }
          }
          if (best) {
            v = best.set(Math.max(-0.8, Math.min(0.8, best.x)), Math.max(-0.75, Math.min(0.75, best.y)), best.z)
            el.classList.add('edge')
          }
        } else el.classList.remove('edge')
        el.style.display = v.z > 1 || Math.abs(v.x) > 1.1 || Math.abs(v.y) > 1.1 ? 'none' : 'block'
        el.style.transform = `translate(${r.left - host.left + ((v.x + 1) / 2) * r.width}px, ${r.top - host.top + ((1 - v.y) / 2) * r.height}px) translate(-50%, -50%)`
      })
    }
    // the pivot voxel (orbit drags, a freshly set pivot): sized to a constant few pixels, aligned with the world grid
    const show = ctl.pivotVisible()
    pivotVoxel.visible = show
    if (show) {
      const cam = camera as THREE.PerspectiveCamera
      const depth = Math.max(ctl.pivot.clone().sub(cam.position).dot(new THREE.Vector3(0, 0, -1).applyQuaternion(cam.quaternion)), 0.05)
      const perPx = (2 * depth * Math.tan(THREE.MathUtils.degToRad(cam.fov) / 2)) / Math.max(gl.domElement.clientHeight, 1)
      pivotVoxel.position.copy(ctl.pivot)
      pivotVoxel.scale.setScalar(perPx * PIVOT_PX)
      if (now < ctl.pivotFlashUntil) window.setTimeout(() => invalidate(), ctl.pivotFlashUntil - now + 20)
    }
    const moving = now - lastMove.current < IDLE_MS
    layer?.setLod(moving)
    const want = moving ? MOVING_DPR : BASE_DPR
    if (Math.abs(gl.getPixelRatio() - want) > 0.01) {
      setDpr(want)
      invalidate()
    }
    if (moving) fps.current = fps.current ? fps.current * 0.9 + (1 / Math.max(dt, 1e-3)) * 0.1 : 1 / Math.max(dt, 1e-3)
    acc.current += dt
    const el = props.readout.current
    if (el && (acc.current > 0.15 || !moving)) {
      acc.current = 0
      const p = camera.position
      const floor = ctl.index?.floorBelow(p.x, p.y, p.z, 300, 0) ?? null
      tmp.set(0, 0, -1).applyQuaternion(camera.quaternion)
      const heading = (Math.round((Math.atan2(tmp.x, -tmp.z) * 180) / Math.PI) + 360) % 360
      // only inside the space (over a floor): eye height and heading; nothing while orbiting from outside
      el.style.display = floor !== null ? '' : 'none'
      el.textContent = floor !== null ? `${ftIn(p.y - floor)} above floor · heading ${heading}°` : ''
    }
  })
  return null
}

const CALLOUT_RISE = 0.9

let disc: THREE.Texture | null = null
/** a round sprite with a dark rim, shared by every overlay dot (material.dispose() leaves it alone) */
function discTexture(): THREE.Texture {
  if (disc) return disc
  const c = document.createElement('canvas')
  c.width = c.height = 64
  const g = c.getContext('2d')!
  g.fillStyle = 'rgba(10,16,23,0.9)'
  g.beginPath(); g.arc(32, 32, 31, 0, Math.PI * 2); g.fill()
  g.fillStyle = '#fff'
  g.beginPath(); g.arc(32, 32, 24, 0, Math.PI * 2); g.fill()
  disc = new THREE.CanvasTexture(c)
  return disc
}

/** Measurements, the what-if layout box, the guided route and the section box outline. */
function WorkOverlay({ measures, pending, layoutBox, route, crop, pins, callouts, clashBox }: {
  measures: Measure[]; pending: THREE.Vector3 | null; layoutBox?: { box: THREE.Box3; ok: boolean } | null
  route?: THREE.Vector3[] | null; crop?: THREE.Box3 | null; pins?: { name: string; p: THREE.Vector3 }[]
  callouts?: { n: number; p: THREE.Vector3; on: boolean }[]
  clashBox?: THREE.Box3 | null
}) {
  const { scene, invalidate } = useThree()
  useEffect(() => {
    const g = new THREE.Group()
    g.name = 'work-overlays'
    const line = (pts: THREE.Vector3[], color: number, dashed = false) => {
      const geo = new THREE.BufferGeometry().setFromPoints(pts)
      const mat = dashed ? new THREE.LineDashedMaterial({ color, dashSize: 0.25, gapSize: 0.15 }) : new THREE.LineBasicMaterial({ color })
      const l = new THREE.Line(geo, mat)
      if (dashed) l.computeLineDistances()
      return l
    }
    // dots keep a constant size on screen (a point sprite), however near the camera they are
    const dot = (p: THREE.Vector3, color: number, r = 0.07) => {
      const geo = new THREE.BufferGeometry().setFromPoints([p])
      return new THREE.Points(geo, new THREE.PointsMaterial({ color, size: Math.round(r * 140), sizeAttenuation: false, map: discTexture(), alphaTest: 0.5 }))
    }
    for (const m of measures) {
      g.add(line([m.a, m.b], 0xffe27a), dot(m.a, 0xffe27a), dot(m.b, 0xffe27a))
      // the horizontal and vertical parts, dashed
      const corner = new THREE.Vector3(m.b.x, m.a.y, m.b.z)
      if (Math.abs(m.b.y - m.a.y) > 0.05 && m.a.distanceTo(corner) > 0.05) g.add(line([m.a, corner, m.b], 0xb9c7d6, true))
    }
    if (pending) g.add(dot(pending, 0xffe27a, 0.09))
    if (layoutBox) {
      const color = layoutBox.ok ? 0x46c37b : 0xe0524a
      const size = layoutBox.box.getSize(new THREE.Vector3())
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(size.x, size.y, size.z), new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.22, depthWrite: false }))
      mesh.position.copy(layoutBox.box.getCenter(new THREE.Vector3()))
      g.add(mesh, new THREE.Box3Helper(layoutBox.box, color))
    }
    if (route && route.length > 1) {
      // a ribbon on the floor, ending in a marker
      const pts = route.map((p) => p.clone().setY(p.y + 0.02))
      g.add(line(pts, 0x5fd3ff))
      const ribbon = new THREE.Mesh(
        new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts, false, 'catmullrom', 0.05), Math.max(8, pts.length * 12), 0.06, 6, false),
        new THREE.MeshBasicMaterial({ color: 0x5fd3ff, transparent: true, opacity: 0.85 }),
      )
      g.add(ribbon, dot(pts[pts.length - 1], 0x5fd3ff, 0.16))
    }
    if (crop) g.add(new THREE.Box3Helper(crop, 0xb9c7d6))
    if (clashBox && !clashBox.isEmpty()) {
      // the clash: a red volume where the two meet, and a dot at its centre
      const size = clashBox.getSize(new THREE.Vector3()).max(new THREE.Vector3(0.06, 0.06, 0.06))
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(size.x, size.y, size.z), new THREE.MeshBasicMaterial({ color: 0xff3b30, transparent: true, opacity: 0.35, depthWrite: false }))
      mesh.position.copy(clashBox.getCenter(new THREE.Vector3()))
      g.add(mesh, new THREE.Box3Helper(clashBox, 0xff3b30), dot(clashBox.getCenter(new THREE.Vector3()), 0xff3b30, 0.09))
    }
    // pins: a dot and a short stem, so the exact point reads against the voxels
    for (const pin of pins ?? []) g.add(dot(pin.p, 0xff7ad9, 0.06), line([pin.p, pin.p.clone().add(new THREE.Vector3(0, 0.6, 0))], 0xff7ad9))
    // answer callouts: a leader from the top of the object up to its numbered badge
    for (const c of callouts ?? []) g.add(dot(c.p, 0xf2ad4c, c.on ? 0.08 : 0.055), line([c.p, c.p.clone().add(new THREE.Vector3(0, CALLOUT_RISE, 0))], 0xf2ad4c))
    g.traverse((o) => { o.renderOrder = 6; const m = (o as THREE.Mesh).material as THREE.Material | undefined; if (m) { m.depthTest = false; m.transparent = true } })
    scene.add(g)
    invalidate()
    return () => {
      scene.remove(g)
      g.traverse((o) => { const m = o as THREE.Mesh; m.geometry?.dispose(); (m.material as THREE.Material | undefined)?.dispose() })
    }
  }, [measures, pending, layoutBox, route, crop, pins, callouts, clashBox, scene, invalidate])
  return null
}

function SelectionOverlay({ boxes, highlight, markers }: { boxes: THREE.Box3[]; highlight: THREE.Box3[]; markers: THREE.Vector3[] }) {
  const { scene, invalidate } = useThree()
  useEffect(() => {
    const g = new THREE.Group()
    g.name = 'overlays'
    for (const b of boxes) g.add(new THREE.Box3Helper(b, 0x5fd3ff))
    for (const b of highlight) g.add(new THREE.Box3Helper(b, 0xf2ad4c))
    for (const m of markers) {
      const s = new THREE.Mesh(new THREE.SphereGeometry(0.18, 12, 8), new THREE.MeshBasicMaterial({ color: 0xf2ad4c }))
      s.position.copy(m)
      g.add(s)
    }
    g.traverse((o) => { o.renderOrder = 5; const m = (o as THREE.Mesh).material as THREE.Material | undefined; if (m) { m.depthTest = false; m.transparent = true } })
    scene.add(g)
    invalidate()
    return () => {
      scene.remove(g)
      g.traverse((o) => { const m = o as THREE.Mesh; m.geometry?.dispose(); (m.material as THREE.Material | undefined)?.dispose() })
    }
  }, [boxes, highlight, markers, scene, invalidate])
  return null
}

export function SceneViewer(props: ViewerProps) {
  const ctlRef = useRef<NavigationController | null>(null)
  const readout = useRef<HTMLDivElement>(null)
  const labels = useRef<HTMLDivElement>(null)
  const [measures, setMeasures] = useState<Measure[]>([])
  const [pending, setPending] = useState<THREE.Vector3 | null>(null)
  const pendingRef = useRef<THREE.Vector3 | null>(null)
  const [following, setFollowing] = useState(false)
  const [ctl, setCtl] = useState<NavigationController | null>(null)
  const [tool, setTool] = useState<Tool>('pointer')
  const [settings, setSettings] = useState<NavSettings | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const liveProps = useRef(props)
  liveProps.current = props
  const hoverFrame = useRef(0)

  const built = useMemo(
    // splat centres stand in for the points when the splats are shown (collision, picking, measuring)
    () => buildIndex(props.cloud, props.showPoints || (!!props.splat && props.showSplats !== false), props.pointObjectIndex, props.voxels, props.showModel, props.models),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [props.cloud, props.showPoints, props.splat, props.showSplats, props.pointObjectIndex, props.voxels, props.showModel, props.models, props.modelsRev],
  )

  const onController = useCallback((c: NavigationController | null) => {
    setCtl(c)
    if (!c) return
    // this browser's saved navigation preferences (mouse scheme, speeds, eye height …)
    try {
      const saved = JSON.parse(window.localStorage.getItem(PREFS_KEY) ?? 'null')
      if (saved && typeof saved === 'object') c.setSettings(Object.fromEntries(PREF_KEYS.filter((k) => k in saved).map((k) => [k, saved[k]])))
    } catch { /* storage unavailable: defaults */ }
    setTool(c.tool)
    setSettings(c.settings)
    const prevTool = c.hooks.onToolChange
    const prevChange = c.hooks.onChange
    let last = c.settings
    c.hooks.onToolChange = (t) => {
      prevTool?.(t)
      setTool(t)
      if (t !== 'measure') { pendingRef.current = null; setPending(null) }
    }
    // Measure: the first click starts a dimension, the second finishes it
    c.hooks.onMeasure = (hit) => {
      const p = pendingRef.current
      if (!p) { pendingRef.current = hit.point.clone(); setPending(pendingRef.current); return }
      setMeasures((ms) => [...ms, { a: p, b: hit.point.clone() }])
      pendingRef.current = null
      setPending(null)
    }
    c.hooks.onPoint = (hit) => liveProps.current.onPoint?.(hit)
    c.hooks.onChange = () => {
      prevChange?.()
      setFollowing(c.following)
      if (c.settings !== last) {
        last = c.settings
        setSettings(c.settings)
        // preferences only: gravity / free movement are situational and start fresh each visit
        const prefs = Object.fromEntries(PREF_KEYS.map((k) => [k, c.settings[k]]))
        try { window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)) } catch { /* not saved */ }
      }
    }
  }, [])

  const empty = !props.cloud && !props.voxels && !props.models?.length
  return (
    <div className={`viewer tool-${tool} scheme-${settings?.mouseScheme ?? 'navisworks'}`}
      onPointerMove={(e) => {
        if (!liveProps.current.onHover || e.buttons) return
        const x = e.clientX, y = e.clientY
        cancelAnimationFrame(hoverFrame.current)
        hoverFrame.current = requestAnimationFrame(() => {
          const c = ctlRef.current
          if (c && (e.target as HTMLElement).tagName === 'CANVAS') liveProps.current.onHover?.(c.pick(x, y))
        })
      }}
      onPointerLeave={() => { cancelAnimationFrame(hoverFrame.current); liveProps.current.onHover?.(null) }}>
      <Canvas
        shadows
        frameloop="demand"
        camera={{ fov: 55, position: [12, 9, 14], near: 0.03, far: 5000 }}
        dpr={BASE_DPR}
        gl={{ antialias: true, powerPreference: 'high-performance' }}
        onCreated={({ gl }) => {
          gl.localClippingEnabled = true
          gl.toneMapping = THREE.ACESFilmicToneMapping
          gl.toneMappingExposure = 1.05
          gl.shadowMap.type = THREE.PCFShadowMap
          gl.shadowMap.autoUpdate = false // redrawn on scene changes only (see refresh)
        }}
      >
        <World {...props} built={built} onController={onController} ctlRef={ctlRef} readout={readout} labels={labels} />
        <SelectionOverlay boxes={props.selectionBoxes} highlight={props.highlightBoxes} markers={props.highlightMarkers} />
        {props.ops ? <OpsLayer plan={props.ops.plan} planKey={props.ops.key} clock={props.ops.clock} toWorld={props.ops.toWorld} routes={props.ops.routes} /> : null}
        {(props.twinMarkers ?? []).map((m) => (
          <Html key={m.id} position={m.pos} center zIndexRange={[4, 0]} style={{ pointerEvents: 'none' }}>
            <button type="button" className={`twin-pin${m.selected ? ' sel' : ''}`} style={{ ['--pin' as string]: m.colour, pointerEvents: 'auto' }}
              onClick={() => props.onTwinMarker?.(m.id)} title={m.label}>
              <i /><span>{m.label}</span>
            </button>
          </Html>
        ))}
        <WorkOverlay measures={measures} pending={pending} layoutBox={props.layoutBox} route={props.route} crop={props.crop} pins={props.pins} callouts={props.callouts} clashBox={props.clashBox} />
      </Canvas>
      {empty ? null : (
        <>
          <ViewCube ctl={ctl} />
          {props.toolsOpen !== false ? <NavToolbar ctl={ctl} tool={tool} settingsOpen={settingsOpen} onOpenSettings={() => setSettingsOpen((v) => !v)} /> : null}
          {props.toolsOpen !== false && settingsOpen && settings ? <NavSettingsPanel ctl={ctl} settings={settings} onClose={() => setSettingsOpen(false)} /> : null}
          {settings ? (
            <NavHud ctl={ctl} tool={tool} settings={settings} following={following}
              points={{ count: props.pins?.length ?? 0, onClear: () => props.onClearPins?.() }}
              measure={{ count: measures.length, pending: !!pending, onClear: () => { setMeasures([]); pendingRef.current = null; setPending(null) } }} />
          ) : null}
          <div className="measure-labels" ref={labels}>
            {(props.callouts ?? []).map((c) => (
              <button key={c.id} type="button" className={`callout${c.on ? ' on' : ''}`} data-mx={c.p.x} data-my={c.p.y + CALLOUT_RISE} data-mz={c.p.z}
                data-box={[...c.box.min.toArray(), ...c.box.max.toArray()].map((x) => x.toFixed(3)).join(',')}
                title={`${c.id}: fly to it`} onClick={() => props.onCallout?.(c.id)}>
                <b>{c.n}</b><span>{c.id}</span>
              </button>
            ))}
            {(props.pins ?? []).map((pin) => (
              <div key={pin.name} className="measure-label pin-label" data-mx={pin.p.x} data-my={pin.p.y + 0.7} data-mz={pin.p.z}><strong>{pin.name}</strong></div>
            ))}
            {measures.map((m, k) => {
              const mid = m.a.clone().add(m.b).multiplyScalar(0.5)
              const dy = Math.abs(m.b.y - m.a.y)
              const dh = Math.hypot(m.b.x - m.a.x, m.b.z - m.a.z)
              return (
                <div key={k} className="measure-label" data-mx={mid.x} data-my={mid.y} data-mz={mid.z}>
                  <strong>{ftIn(m.a.distanceTo(m.b))}</strong>
                  {dy > 0.05 && dh > 0.05 ? <small>↔ {ftIn(dh)} · ↕ {ftIn(dy)}</small> : null}
                </div>
              )
            })}
          </div>
          <div className="viewer-readout" ref={readout} />
        </>
      )}
    </div>
  )
}

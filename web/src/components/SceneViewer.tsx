/**
 * 3-D viewer: voxel model and / or point cloud, lit like an outdoor model (sky, sun shadows, ambient
 * occlusion, filmic tone mapping), with Navisworks-style navigation (toolbar, ViewCube, walk / fly HUD).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Canvas, useFrame, useThree } from '@react-three/fiber'
import * as THREE from 'three'
import type { PlyCloud } from '../lib/ply'
import { NavigationController, type NavSettings, type Tool } from '../nav/NavigationController'
import { SpatialIndex } from '../nav/SpatialIndex'
import { NavHud, NavSettingsPanel, NavToolbar } from '../nav/NavToolbar'
import { ViewCube } from '../nav/ViewCube'
import { PointLayer } from '../viewer/PointLayer'
import type { ColourMode, Lighting, RenderMode, VoxelModel } from '../viewer/VoxelModel'
import { ftIn } from '../lib/units'

/** Index payloads: segmented objects (point cloud) as is, scene-graph objects (voxel model) offset. */
export const SCENE_BASE = 1 << 24
export type Pick = { kind: 'seg' | 'scene'; index: number } | null
export const decodePayload = (p: number): Pick =>
  p < 0 ? null : p >= SCENE_BASE ? { kind: 'scene', index: p - SCENE_BASE } : { kind: 'seg', index: p }

/** ?quality=low: one device pixel per CSS pixel (software rendering, tests, weak GPUs) */
const LOW = typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('quality') === 'low'
/** pixel ratio at rest, and while the camera moves (fewer pixels to shade, restored when it stops) */
const BASE_DPR = LOW ? 1 : Math.min(typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1, 1.75)
const MOVING_DPR = BASE_DPR > 1.2 ? 1 : Math.max(0.6, BASE_DPR * 0.75)
const IDLE_MS = 250
const PREFS_KEY = 'ort.navigation.v1'

export type ViewerProps = {
  cloud: PlyCloud | null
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
}

type Built = { index: SpatialIndex | null; ms: number }

function buildIndex(cloud: PlyCloud | null, showPoints: boolean, pointObjectIndex: Int32Array | null, voxels: VoxelModel | null, showModel: boolean): Built {
  const t0 = performance.now()
  const useVox = voxels && showModel
  const useCloud = cloud && showPoints
  if (!useVox && !useCloud) return { index: null, ms: 0 }
  let index: SpatialIndex
  if (useVox) {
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
  pivotDot: React.RefObject<HTMLDivElement | null>
}

function World(props: WorldProps) {
  const { camera, gl, scene, invalidate, setDpr } = useThree()
  const { cloud, voxels, built, section, sky } = props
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
  const sectionRange = useRef<[number, number] | null>(null)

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
    props.ctlRef.current = ctl
    props.onController(ctl)
    const w = window as unknown as Record<string, unknown>
    w.__nav = {
      ctl,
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
        for (const name of ['voxel-model', 'point-cloud']) {
          const o = scene.getObjectByName(name)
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
    // a new model: frame it from the south-east, above, and make that Home
    const key = `${b.min.toArray().map((v) => v.toFixed(1))}|${b.max.toArray().map((v) => v.toFixed(1))}`
    if (key !== homeKey.current) {
      homeKey.current = key
      const ms = ctl.settings.transitionMs
      ctl.settings.transitionMs = 0
      ctl.setTool('orbit')
      ctl.viewFrom(new THREE.Vector3(0.55, 0.62, 1))
      ctl.settings.transitionMs = ms
      ctl.setHomeFromCurrent()
      ctl.setPivot(b.getCenter(new THREE.Vector3()))
    }
  }, [built, voxels, cloud, camera])

  // ------------------------------------------------------------ fly to a search result / answer
  useEffect(() => {
    const ctl = props.ctlRef.current
    if (!ctl || !props.flyTo || props.flyTo.box.isEmpty()) return
    if (ctl.tool === 'walk' || ctl.tool === 'fly' || ctl.tool === 'lookAround') ctl.setTool('orbit')
    ctl.frameBox(props.flyTo.box.clone().expandByScalar(0.3))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.flyTo])

  // ------------------------------------------------------------ section planes
  const planes = useMemo(() => [new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), new THREE.Plane(new THREE.Vector3(0, -1, 0), 0)], [])
  useEffect(() => {
    planes[0].constant = section.on ? -section.min : 1e9
    planes[1].constant = section.on ? section.max : 1e9
    if (built.index) built.index.clipY = section.on ? [section.min, section.max] : null
    sectionRange.current = section.on ? [section.min, section.max] : null
    if (voxels && lighting.current) voxels.setLighting(lighting.current, sectionRange.current)
    refresh(true)
  }, [section.on, section.min, section.max, planes, built, refresh, voxels])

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
    // the white pivot dot (orbit drags, a freshly set pivot)
    const dot = props.pivotDot.current
    if (dot) {
      const show = ctl.pivotVisible()
      if (show) {
        const v = ctl.pivot.clone().project(camera)
        const r = gl.domElement.getBoundingClientRect()
        const host = dot.parentElement!.getBoundingClientRect()
        dot.style.transform = `translate(${r.left - host.left + ((v.x + 1) / 2) * r.width}px, ${r.top - host.top + ((1 - v.y) / 2) * r.height}px)`
        if (v.z > 1) dot.style.display = 'none'
        else dot.style.display = 'block'
        if (now < ctl.pivotFlashUntil) window.setTimeout(() => invalidate(), ctl.pivotFlashUntil - now + 20)
      } else dot.style.display = 'none'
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
      el.textContent = `${floor !== null ? `${ftIn(p.y - floor)} above floor · ` : ''}heading ${heading}°${moving && fps.current ? ` · ${Math.round(fps.current)} fps` : ''}${layer && moving && layer.count > layer.points.geometry.drawRange.count ? ' · LOD' : ''}`
    }
  })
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
  const pivotDot = useRef<HTMLDivElement>(null)
  const [ctl, setCtl] = useState<NavigationController | null>(null)
  const [tool, setTool] = useState<Tool>('orbit')
  const [settings, setSettings] = useState<NavSettings | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)

  const built = useMemo(
    () => buildIndex(props.cloud, props.showPoints, props.pointObjectIndex, props.voxels, props.showModel),
    [props.cloud, props.showPoints, props.pointObjectIndex, props.voxels, props.showModel],
  )

  const onController = useCallback((c: NavigationController | null) => {
    setCtl(c)
    if (!c) return
    // this browser's saved navigation preferences (mouse scheme, speeds, eye height …)
    try {
      const saved = JSON.parse(window.localStorage.getItem(PREFS_KEY) ?? 'null')
      if (saved && typeof saved === 'object') c.setSettings(saved)
    } catch { /* storage unavailable: defaults */ }
    setTool(c.tool)
    setSettings(c.settings)
    const prevTool = c.hooks.onToolChange
    const prevChange = c.hooks.onChange
    let last = c.settings
    c.hooks.onToolChange = (t) => { prevTool?.(t); setTool(t) }
    c.hooks.onChange = () => {
      prevChange?.()
      if (c.settings !== last) {
        last = c.settings
        setSettings(c.settings)
        // preferences only: gravity / free movement are situational and start fresh each visit
        const { gravity: _g, freeMove: _f, ...prefs } = c.settings
        void _g; void _f
        try { window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)) } catch { /* not saved */ }
      }
    }
  }, [])

  const empty = !props.cloud && !props.voxels
  return (
    <div className={`viewer tool-${tool} scheme-${settings?.mouseScheme ?? 'navisworks'}`}>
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
        <World {...props} built={built} onController={onController} ctlRef={ctlRef} readout={readout} pivotDot={pivotDot} />
        <SelectionOverlay boxes={props.selectionBoxes} highlight={props.highlightBoxes} markers={props.highlightMarkers} />
      </Canvas>
      {empty ? null : (
        <>
          <ViewCube ctl={ctl} />
          <NavToolbar ctl={ctl} tool={tool} settingsOpen={settingsOpen} onOpenSettings={() => setSettingsOpen((v) => !v)} />
          {settingsOpen && settings ? <NavSettingsPanel ctl={ctl} settings={settings} onClose={() => setSettingsOpen(false)} /> : null}
          {settings ? <NavHud ctl={ctl} tool={tool} settings={settings} /> : null}
          <div className="viewer-readout" ref={readout} />
          <div className="pivot-dot" ref={pivotDot} aria-hidden="true" />
        </>
      )}
    </div>
  )
}

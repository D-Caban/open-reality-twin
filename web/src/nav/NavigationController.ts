/**
 * Navisworks-style navigation for construction models (behaviour, not Autodesk's artwork).
 *
 * One controller owns the camera; tools are mutually exclusive and only change how input moves it,
 * so switching tools never resets the view. Geometry queries (picking, zoom-to-cursor, zoom window,
 * walk collision and floor detection) go through a SpatialIndex, not three.js' per-point raycast.
 *
 * World: metres, +Y up. The controller is framework-free; the React viewer calls update() per frame.
 */
import * as THREE from 'three'
import type { RayHit, SpatialIndex } from './SpatialIndex'

export type Tool =
  | 'pointer' | 'select' | 'orbit' | 'freeOrbit' | 'pan' | 'zoom' | 'zoomWindow'
  | 'walk' | 'fly' | 'lookAround' | 'lookAt' | 'measure' | 'point'

export const FIRST_PERSON: Tool[] = ['walk', 'fly', 'lookAround']

/**
 * Mouse schemes.
 * navisworks (as Navisworks' Select and Walk tools): with the Pointer a left click selects (Ctrl adds or
 *   removes) and a left drag pans (Shift: orbits); middle drag pans, Shift + middle orbits around the pivot, Shift + Ctrl + middle sets the pivot
 *   where it is released; the wheel zooms toward the cursor. Right drag orbits too (there is no context menu).
 *   In Walk the left button drives: push the mouse forward to walk (further = faster), sideways to turn; middle
 *   drag (or Ctrl + left drag) glides sideways and up / down, Shift faster; the wheel tilts the view.
 * revizto: click selects; left drag orbits around the point under the cursor (a white dot marks it);
 *   right or middle drag pans; wheel zooms. In Walk: WASD with drag to look, the wheel steps.
 */
export type MouseScheme = 'navisworks' | 'revizto'
export type WalkMouse = 'drive' | 'look'
export type WalkWheel = 'tilt' | 'speed' | 'step'

export const SCHEME_DEFAULTS: Record<MouseScheme, { walkMouse: WalkMouse; walkWheel: WalkWheel }> = {
  navisworks: { walkMouse: 'drive', walkWheel: 'tilt' },
  revizto: { walkMouse: 'look', walkWheel: 'step' },
}

export type NavSettings = {
  /** radians per pixel for look (walk, fly, look around) */
  lookSensitivity: number
  /** radians per pixel for orbit */
  orbitSensitivity: number
  /** wheel zoom: fraction of the distance per wheel notch */
  zoomStep: number
  /** walk speed, m/s */
  walkSpeed: number
  /** fly speed, m/s (0 = from model size) */
  flySpeed: number
  /** Shift multiplier */
  boost: number
  /** eye height above the floor in walk, m (1.7 m = 5 ft 7 in) */
  eyeHeight: number
  /** walk: keep feet on the floor and fall off edges */
  gravity: boolean
  /** walk: stop at walls, columns and other geometry */
  collision: boolean
  /** fly: collide too (off by default: flying is unrestricted) */
  flyCollision: boolean
  /** walk without gravity: Space / C move up / down */
  freeMove: boolean
  /** largest step walk climbs (stairs, curbs), m */
  stepHeight: number
  /** body radius for collision, m */
  bodyRadius: number
  /** orbit pivot follows the selection */
  orbitSelection: boolean
  /** animated transitions, ms (0 = instant) */
  transitionMs: number
  /** which mouse buttons do what (see MouseScheme) */
  mouseScheme: MouseScheme
  /** walk / fly, left button: drive (push to move, sideways to turn) or look */
  walkMouse: WalkMouse
  /** walk / fly, wheel: tilt the view, change speed, or step forward / back */
  walkWheel: WalkWheel
  /** first person (drive, look, arrow keys): mouse or key to the right turns left instead */
  invertTurn: boolean
  /** orbit: dragging right swings the camera right (the model turns away) instead of turning the model with the hand */
  invertOrbit: boolean
  /** walk / look, wheel tilt: wheel up looks down instead of up */
  invertWheel: boolean
  /** vertical field of view, degrees */
  fov: number
}

/** field of view limits, degrees */
export const FOV_MIN = 20
export const FOV_MAX = 120

export const DEFAULT_SETTINGS: NavSettings = {
  lookSensitivity: 0.0028,
  orbitSensitivity: 0.006,
  zoomStep: 0.12,
  walkSpeed: 1.6,
  flySpeed: 0,
  boost: 3,
  eyeHeight: 1.7,
  gravity: true,
  collision: true,
  flyCollision: false,
  freeMove: false,
  stepHeight: 0.45,
  bodyRadius: 0.3,
  orbitSelection: false,
  transitionMs: 450,
  mouseScheme: 'navisworks',
  ...SCHEME_DEFAULTS.navisworks,
  invertTurn: false,
  invertOrbit: false,
  invertWheel: false,
  fov: 55,
}

/** Tool shortcuts (digits are free in every mode: WASD / QE / arrows drive walk and fly). */
export const TOOL_KEYS: Record<Tool, string> = {
  pointer: 'v', select: '1', orbit: '2', freeOrbit: '3', pan: '4', zoom: '5', zoomWindow: '6',
  walk: '7', fly: '8', lookAround: '9', lookAt: '0', measure: 'm', point: 'p',
}

export type NavHooks = {
  /** select (hit null = clicked empty space) */
  onSelect?: (hit: RayHit | null, e: { shift: boolean; ctrl: boolean }) => void
  /** bounds of the object a hit belongs to (double-click zoom, look at) */
  objectBounds?: (payload: number) => THREE.Box3 | null
  /** current selection bounds (fit, orbit around selection) */
  selectionBounds?: () => THREE.Box3 | null
  onToolChange?: (tool: Tool) => void
  /** camera, pivot or tool changed (for HUD / ViewCube) */
  onChange?: () => void
  /** Measure tool: a point was clicked on the model */
  onMeasure?: (hit: RayHit) => void
  /** Point tool: pin the exact voxel under the click */
  onPoint?: (hit: RayHit) => void
  /** any plain left click, before the tool sees it; return true to consume it (placing things) */
  onClickPoint?: (hit: RayHit | null, mods: { shift: boolean; ctrl: boolean }) => boolean
}

type Drag = {
  button: number
  x: number
  y: number
  lastX: number
  lastY: number
  moved: boolean
  /** camera state at drag start (Escape restores it) */
  pos: THREE.Vector3
  quat: THREE.Quaternion
  up: THREE.Vector3
  pivot: THREE.Vector3
  /** world point grabbed at drag start (pan / zoom drag) */
  grab: THREE.Vector3 | null
  depth: number
  mode: 'orbit' | 'freeOrbit' | 'pan' | 'zoom' | 'look' | 'window' | 'drive' | 'rise' | 'glide' | 'pivot' | 'none'
  /** Shift held when the drag began (glide faster) */
  fast?: boolean
  /** revizto: the left drag orbits, a click (no drag) selects */
  clickSelects?: boolean
}

type Anim = {
  t0: number
  ms: number
  fromPos: THREE.Vector3
  toPos: THREE.Vector3
  fromQuat: THREE.Quaternion
  toQuat: THREE.Quaternion
  fromUp: THREE.Vector3
  toUp: THREE.Vector3
  done?: () => void
}

const Y = new THREE.Vector3(0, 1, 0)
const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2)
const isTyping = (t: EventTarget | null) =>
  t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement ||
  (t instanceof HTMLElement && t.isContentEditable)

export class NavigationController {
  readonly camera: THREE.PerspectiveCamera
  readonly dom: HTMLElement
  index: SpatialIndex | null = null
  settings: NavSettings = { ...DEFAULT_SETTINGS }
  hooks: NavHooks
  tool: Tool = 'pointer'
  readonly pivot = new THREE.Vector3()
  /** home view (ViewCube home, H key) */
  home: { pos: THREE.Vector3; quat: THREE.Quaternion } | null = null
  /** look around: orientation to go back to */
  savedLook: THREE.Quaternion | null = null
  /** model bounds when no index (or to override) */
  bounds = new THREE.Box3(new THREE.Vector3(-5, 0, -5), new THREE.Vector3(5, 3, 5))

  private keys = new Set<string>()
  private drag: Drag | null = null
  private anim: Anim | null = null
  private zoomQueue: { amount: number; toward: THREE.Vector3; limit: number } | null = null
  private vy = 0 // walk vertical speed
  /** Walk, glide: height still to rise (+) or sink (-), eased in over the next frames */
  private lift = 0
  private windowEl: HTMLDivElement
  private cleanup: (() => void)[] = []
  private lastPointer = new THREE.Vector2()
  /** the pivot dot shows while orbiting and briefly after the pivot is set */
  pivotFlashUntil = 0

  constructor(camera: THREE.PerspectiveCamera, dom: HTMLElement, hooks: NavHooks = {}) {
    this.camera = camera
    this.dom = dom
    this.hooks = hooks
    this.windowEl = document.createElement('div')
    Object.assign(this.windowEl.style, {
      position: 'absolute', pointerEvents: 'none', display: 'none', zIndex: '5',
      border: '1.5px dashed rgba(255, 214, 120, 0.95)', background: 'rgba(255, 196, 80, 0.10)',
    })
    this.attach()
  }

  // ------------------------------------------------------------------ setup
  private attach() {
    const el = this.dom
    el.style.touchAction = 'none'
    if (!el.hasAttribute('tabindex')) el.tabIndex = 0
    const host = el.parentElement
    if (host) {
      if (getComputedStyle(host).position === 'static') host.style.position = 'relative'
      host.appendChild(this.windowEl)
    }
    const on = <K extends keyof HTMLElementEventMap>(t: EventTarget, type: K | string, fn: (e: never) => void, opt?: AddEventListenerOptions) => {
      t.addEventListener(type, fn as EventListener, opt)
      this.cleanup.push(() => t.removeEventListener(type, fn as EventListener, opt))
    }
    on(el, 'pointerdown', (e: PointerEvent) => this.onPointerDown(e))
    on(el, 'pointermove', (e: PointerEvent) => this.onPointerMove(e))
    on(el, 'pointerup', (e: PointerEvent) => this.onPointerUp(e))
    on(el, 'pointercancel', (e: PointerEvent) => this.onPointerUp(e))
    on(el, 'wheel', (e: WheelEvent) => this.onWheel(e), { passive: false })
    on(el, 'dblclick', (e: MouseEvent) => this.onDoubleClick(e))
    on(el, 'contextmenu', (e: Event) => e.preventDefault())
    on(window, 'keydown', (e: KeyboardEvent) => this.onKeyDown(e))
    on(window, 'keyup', (e: KeyboardEvent) => this.keys.delete(e.code))
    on(window, 'blur', () => this.keys.clear())
  }

  dispose() {
    this.cleanup.forEach((f) => f())
    this.windowEl.remove()
    if (document.pointerLockElement === this.dom) document.exitPointerLock()
  }

  setIndex(index: SpatialIndex | null) {
    this.index = index
    if (index && !index.bounds.isEmpty()) this.bounds.copy(index.bounds)
  }

  setSettings(s: Partial<NavSettings>) {
    this.settings = { ...this.settings, ...s }
    const fov = THREE.MathUtils.clamp(Number(this.settings.fov) || DEFAULT_SETTINGS.fov, FOV_MIN, FOV_MAX)
    this.settings.fov = fov
    if (this.camera.fov !== fov) {
      this.camera.fov = fov
      this.camera.updateProjectionMatrix()
    }
    this.changed()
  }

  private changed() {
    this.hooks.onChange?.()
  }

  // ------------------------------------------------------------------ queries
  /** Camera ray through a canvas pixel. */
  rayAt(clientX: number, clientY: number): THREE.Ray {
    const r = this.dom.getBoundingClientRect()
    const ndc = new THREE.Vector2(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1)
    const rc = new THREE.Raycaster()
    rc.setFromCamera(ndc, this.camera)
    return rc.ray
  }

  pick(clientX: number, clientY: number): RayHit | null {
    if (!this.index) return null
    const ray = this.rayAt(clientX, clientY)
    return this.index.raycast(ray.origin, ray.direction, this.camera.far)
  }

  forward(out = new THREE.Vector3()) {
    return out.set(0, 0, -1).applyQuaternion(this.camera.quaternion)
  }

  /** Distance used to scale pan / zoom: the geometry in front of the camera, else the pivot. */
  focusDistance(): number {
    const f = this.forward()
    const hit = this.index?.raycast(this.camera.position, f, this.camera.far)
    if (hit) return Math.max(hit.distance, 0.5)
    const d = this.pivot.clone().sub(this.camera.position).dot(f)
    return Math.max(d > 0 ? d : this.bounds.getSize(new THREE.Vector3()).length() * 0.5, 0.5)
  }

  modelSpeed(): number {
    if (this.settings.flySpeed > 0) return this.settings.flySpeed
    const d = this.bounds.getSize(new THREE.Vector3()).length()
    return Math.min(Math.max(d / 12, 2), 60)
  }

  // ------------------------------------------------------------------ follow a route (guided walk)
  private path: { pts: THREE.Vector3[]; seg: number; along: number } | null = null

  get following() {
    return !!this.path
  }

  /** Walk a floor route (points on the floor): stand at its start, then follow it at walk pace. */
  followPath(pts: THREE.Vector3[]) {
    if (pts.length < 2) return
    this.cancelDrag(false)
    if (this.tool !== 'walk') {
      if (document.pointerLockElement === this.dom) document.exitPointerLock()
      this.tool = 'walk'
      this.hooks.onToolChange?.('walk')
    }
    const eye = this.settings.eyeHeight - 0.06
    const start = pts[0].clone().setY(pts[0].y + eye)
    const ahead = pts[1].clone().setY(start.y)
    const m = new THREE.Matrix4().lookAt(start, ahead, Y)
    this.animateTo(start, new THREE.Quaternion().setFromRotationMatrix(m), Y)
    this.path = { pts: pts.map((p) => p.clone()), seg: 0, along: 0 }
    this.changed()
  }

  stopPath() {
    this.path = null
    this.changed()
  }

  private stepPath(dt: number): boolean {
    const P = this.path!
    const c = this.camera
    let left = this.settings.walkSpeed * 1.4 * dt
    while (left > 0 && P.seg < P.pts.length - 1) {
      const a = P.pts[P.seg], b = P.pts[P.seg + 1]
      const len = a.distanceTo(b)
      const take = Math.min(left, len - P.along)
      P.along += take
      left -= take
      if (P.along >= len - 1e-6) { P.seg++; P.along = 0 }
    }
    if (P.seg >= P.pts.length - 1) {
      this.path = null
      return true
    }
    const a = P.pts[P.seg], b = P.pts[P.seg + 1]
    const p = a.clone().lerp(b, P.along / a.distanceTo(b))
    c.position.set(p.x, p.y + this.settings.eyeHeight - 0.06, p.z)
    // look along the route, a little ahead, turning smoothly
    const dir = b.clone().sub(a).setY(0).normalize()
    const m = new THREE.Matrix4().lookAt(c.position, c.position.clone().add(dir), Y)
    c.quaternion.slerp(new THREE.Quaternion().setFromRotationMatrix(m), Math.min(1, dt * 5))
    c.up.copy(Y)
    return true
  }

  getState() {
    const c = this.camera
    return {
      tool: this.tool,
      position: c.position.toArray(),
      quaternion: c.quaternion.toArray(),
      forward: this.forward().toArray(),
      up: c.up.toArray(),
      pivot: this.pivot.toArray(),
      animating: !!this.anim,
      following: !!this.path,
      settings: { ...this.settings },
    }
  }

  /** Show the pivot marker now (orbit drags, a freshly set pivot). */
  pivotVisible(): boolean {
    const m = this.drag?.mode
    return (m === 'orbit' || m === 'freeOrbit') && !!this.drag?.moved || performance.now() < this.pivotFlashUntil
  }

  /** Switch mouse scheme, taking its walk defaults. */
  setScheme(scheme: MouseScheme) {
    this.setSettings({ mouseScheme: scheme, ...SCHEME_DEFAULTS[scheme] })
  }

  // ------------------------------------------------------------------ tools
  setTool(tool: Tool) {
    if (tool === this.tool) return
    const prev = this.tool
    this.cancelDrag(false)
    if (document.pointerLockElement === this.dom) document.exitPointerLock()
    this.tool = tool
    this.vy = 0
    if (tool === 'lookAround') this.savedLook = this.camera.quaternion.clone()
    if (prev === 'freeOrbit' && tool !== 'freeOrbit') this.levelHorizon()
    if (tool === 'walk') this.enterWalk()
    this.hooks.onToolChange?.(tool)
    this.changed()
  }

  /** Back to Orbit without moving the camera (exit button, Escape). */
  exitToOrbit() {
    this.setTool('pointer')
  }

  /** Free orbit can roll the camera: bring the horizon back level (animated). */
  levelHorizon() {
    const c = this.camera
    const f = this.forward()
    if (Math.abs(f.y) > 0.999) f.set(0, 0, -1)
    const m = new THREE.Matrix4().lookAt(c.position, c.position.clone().add(f), Y)
    this.animateTo(c.position.clone(), new THREE.Quaternion().setFromRotationMatrix(m), Y)
  }

  /** Floor under (x, z) looking down from `from`; the model's lowest level when nothing is below. */
  floorAt(x: number, from: number, z: number, radius = 0.15): number {
    const f = this.index?.floorBelow(x, from, z, from - this.bounds.min.y + 1, radius)
    return f ?? this.bounds.min.y
  }

  private enterWalk() {
    // Walk keeps the heading and stands the camera on the floor at eye height: below the camera when
    // it is inside the model, else where the view centre lands (entering from an overview).
    const c = this.camera
    const st = this.settings
    const q = this.levelQuat(c.quaternion)
    if (!st.gravity) return this.animateTo(c.position.clone(), q, Y)
    let pos = c.position.clone()
    const b = this.bounds
    const inside = pos.x > b.min.x && pos.x < b.max.x && pos.z > b.min.z && pos.z < b.max.z && pos.y < b.max.y - 0.3
    if (!inside) {
      q.copy(this.levelQuat(c.quaternion, 0)) // arriving from an overview: look straight ahead
      const hit = this.index?.raycast(c.position, this.forward(), c.far)
      const p = hit ? hit.point : this.pivot.clone()
      p.x = THREE.MathUtils.clamp(p.x, b.min.x, b.max.x)
      p.z = THREE.MathUtils.clamp(p.z, b.min.z, b.max.z)
      pos = new THREE.Vector3(p.x, p.y + 0.6, p.z)
      // the view centre may be on a rack or roof: look down from just above it, then from head height
    }
    let floor = this.floorAt(pos.x, pos.y, pos.z)
    pos.y = floor + st.eyeHeight
    if (!inside) {
      // from an overview, stand on the ground floor (as Navisworks does), not on top of a rack or roof,
      // when there is room there; else nearby, where the body fits
      const ground = (x: number, z: number) => new THREE.Vector3(x, this.floorAt(x, b.min.y + st.stepHeight, z) + st.eyeHeight, z)
      let best: THREE.Vector3 | null = null
      for (let r = 0; r <= 6 && !best; r += 0.75) {
        for (let k = 0; k < (r ? 12 : 1) && !best; k++) {
          const a = (k / 12) * Math.PI * 2
          const g = ground(pos.x + Math.cos(a) * r, pos.z + Math.sin(a) * r)
          if (g.y - st.eyeHeight < pos.y - st.eyeHeight - 0.5 && this.bodyFree(g)) best = g
        }
      }
      if (best) { pos = best; floor = pos.y - st.eyeHeight }
    }
    if (!this.bodyFree(pos)) {
      // standing on top of something: try the lowest floor here instead
      floor = this.floorAt(pos.x, b.min.y + st.stepHeight, pos.z)
      pos.y = floor + st.eyeHeight
    }
    this.vy = 0
    this.animateTo(pos, q, Y)
  }

  /** Same heading, no roll, pitch kept within ±80°. */
  private levelQuat(q: THREE.Quaternion, maxPitch = 1.4) {
    const e = new THREE.Euler().setFromQuaternion(q, 'YXZ')
    e.z = 0
    e.x = Math.max(-maxPitch, Math.min(maxPitch, e.x))
    return new THREE.Quaternion().setFromEuler(e)
  }

  // ------------------------------------------------------------------ framing and transitions
  animateTo(pos: THREE.Vector3, quat: THREE.Quaternion, up: THREE.Vector3 = Y, done?: () => void, msOverride?: number) {
    const ms = msOverride ?? this.settings.transitionMs
    if (ms <= 0) {
      this.camera.position.copy(pos)
      this.camera.quaternion.copy(quat)
      this.camera.up.copy(up)
      done?.()
      this.changed()
      return
    }
    this.changed() // wake the render loop (rendering is on demand)
    this.anim = {
      t0: performance.now(), ms, fromPos: this.camera.position.clone(), toPos: pos.clone(),
      fromQuat: this.camera.quaternion.clone(), toQuat: quat.clone(),
      fromUp: this.camera.up.clone(), toUp: up.clone(), done,
    }
  }

  /** Frame a box from a view direction (default: the current one), keeping the horizon level. */
  frameBox(box: THREE.Box3, dir?: THREE.Vector3, up: THREE.Vector3 = Y) {
    if (box.isEmpty()) return
    const c = this.camera
    const sphere = box.getBoundingSphere(new THREE.Sphere())
    const r = Math.max(sphere.radius, 0.3)
    const fovV = THREE.MathUtils.degToRad(c.fov) / 2
    const fovH = Math.atan(Math.tan(fovV) * c.aspect)
    const dist = (r / Math.sin(Math.min(fovV, fovH))) * 1.05
    const d = (dir ?? this.forward()).clone().normalize()
    const pos = sphere.center.clone().addScaledVector(d, -dist)
    const m = new THREE.Matrix4().lookAt(pos, sphere.center, Math.abs(d.dot(up)) > 0.999 ? new THREE.Vector3(0, 0, -1) : up)
    this.pivot.copy(sphere.center)
    this.animateTo(pos, new THREE.Quaternion().setFromRotationMatrix(m), Math.abs(d.dot(up)) > 0.999 ? new THREE.Vector3(0, 0, -1) : up)
  }

  /** Fit to view: the selection when there is one, else the whole model. */
  fit() {
    const sel = this.hooks.selectionBounds?.()
    this.frameBox(sel && !sel.isEmpty() ? sel : this.bounds)
  }

  /** ViewCube: look from a direction (a face, edge or corner normal, pointing from the model to the eye). */
  viewFrom(fromDir: THREE.Vector3) {
    const d = fromDir.clone().normalize().negate()
    // top / bottom keep north (-Z) up on screen
    const up = Math.abs(d.y) > 0.999 ? new THREE.Vector3(0, 0, d.y > 0 ? 1 : -1) : Y
    const sel = this.hooks.selectionBounds?.()
    this.frameBox(sel && !sel.isEmpty() ? sel : this.bounds, d, up)
  }

  goHome() {
    if (this.home) this.animateTo(this.home.pos, this.home.quat, Y)
    else this.viewFrom(new THREE.Vector3(1, 0.8, 1))
    this.pivot.copy(this.bounds.getCenter(new THREE.Vector3()))
  }

  setHomeFromCurrent() {
    this.home = { pos: this.camera.position.clone(), quat: this.camera.quaternion.clone() }
  }

  /** Look At: turn to face a point (camera stays put); it becomes the pivot. */
  lookAtPoint(p: THREE.Vector3) {
    const c = this.camera
    const m = new THREE.Matrix4().lookAt(c.position, p, Y)
    this.pivot.copy(p)
    this.animateTo(c.position.clone(), new THREE.Quaternion().setFromRotationMatrix(m), Y)
  }

  /** Zoom to an object (double-click): its bounds when known, else the point. */
  zoomToHit(hit: RayHit) {
    const b = this.hooks.objectBounds?.(hit.payload)
    if (b && !b.isEmpty()) return this.frameBox(b)
    const box = new THREE.Box3().setFromCenterAndSize(hit.point, new THREE.Vector3(2, 2, 2))
    this.frameBox(box)
  }

  setPivot(p: THREE.Vector3) {
    this.pivot.copy(p)
    this.pivotFlashUntil = performance.now() + 700
    this.changed()
  }

  /** Orbit around the selection (the app calls this when the selection changes). */
  selectionChanged() {
    if (!this.settings.orbitSelection) return
    const b = this.hooks.selectionBounds?.()
    if (b && !b.isEmpty()) this.setPivot(b.getCenter(new THREE.Vector3()))
  }

  restoreLook() {
    if (this.savedLook) this.animateTo(this.camera.position.clone(), this.savedLook.clone(), Y)
  }

  // ------------------------------------------------------------------ camera moves
  /** Orbit around the pivot; horizontal = about world up, vertical = about the camera's right axis.
   *  The horizon stays level and the view never flips over the pole. */
  orbit(dx: number, dy: number) {
    const c = this.camera
    const s = this.settings.orbitSensitivity
    const p = this.pivot
    const qYaw = new THREE.Quaternion().setFromAxisAngle(Y, -dx * s * (this.settings.invertOrbit ? -1 : 1))
    const f = this.forward()
    const elev = Math.asin(THREE.MathUtils.clamp(f.y, -1, 1))
    const lim = THREE.MathUtils.degToRad(88)
    const newElev = THREE.MathUtils.clamp(elev + dy * s, -lim, lim)
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(c.quaternion)
    right.y = 0
    if (right.lengthSq() < 1e-8) right.set(1, 0, 0)
    right.normalize()
    const qPitch = new THREE.Quaternion().setFromAxisAngle(right, newElev - elev)
    const q = qYaw.multiply(qPitch)
    c.position.sub(p).applyQuaternion(q).add(p)
    f.applyQuaternion(q)
    const m = new THREE.Matrix4().lookAt(c.position, c.position.clone().add(f), Y)
    c.quaternion.setFromRotationMatrix(m)
    c.up.copy(Y)
  }

  /** Free orbit: trackball rotation about the camera's own axes (roll allowed). */
  freeOrbit(dx: number, dy: number) {
    const c = this.camera
    const s = this.settings.orbitSensitivity
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(c.quaternion)
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(c.quaternion)
    const q = new THREE.Quaternion().setFromAxisAngle(up, -dx * s * (this.settings.invertOrbit ? -1 : 1)).multiply(new THREE.Quaternion().setFromAxisAngle(right, -dy * s))
    c.position.sub(this.pivot).applyQuaternion(q).add(this.pivot)
    c.quaternion.premultiply(q)
    c.up.copy(new THREE.Vector3(0, 1, 0).applyQuaternion(c.quaternion))
  }

  /** Pan parallel to the view plane; the grabbed point stays under the cursor (speed scales with depth). */
  pan(dx: number, dy: number, depth: number) {
    const c = this.camera
    const h = Math.max(this.dom.clientHeight, 1)
    const perPx = (2 * depth * Math.tan(THREE.MathUtils.degToRad(c.fov) / 2)) / h
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(c.quaternion)
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(c.quaternion)
    c.position.addScaledVector(right, -dx * perPx).addScaledVector(up, dy * perPx)
  }

  /** Look: yaw about world up, pitch about the camera's right; position fixed. */
  look(dx: number, dy: number) {
    const c = this.camera
    const e = new THREE.Euler().setFromQuaternion(c.quaternion, 'YXZ')
    const s = this.settings.lookSensitivity
    // mouse right = turn right (yaw about +Y turns left, hence the minus)
    e.y -= dx * s * (this.settings.invertTurn ? -1 : 1)
    e.x = THREE.MathUtils.clamp(e.x - dy * s, -1.53, 1.53)
    e.z = 0
    c.quaternion.setFromEuler(e)
    c.up.copy(Y)
  }

  /**
   * Dolly toward a point by a fraction of the distance to it (wheel: the point under the cursor).
   * Never closer than `limit` to the geometry there, so zoom cannot enter walls or objects.
   */
  dollyToward(point: THREE.Vector3, fraction: number, limit: number) {
    const c = this.camera
    const to = point.clone().sub(c.position)
    const dist = to.length()
    if (dist < 1e-6) return
    let step = dist * fraction
    if (fraction > 0) step = Math.min(step, Math.max(dist - limit, 0))
    c.position.addScaledVector(to.normalize(), step)
  }

  // ------------------------------------------------------------------ input
  private onPointerDown(e: PointerEvent) {
    if (e.button === 1) e.preventDefault() // no browser auto-scroll: the middle button navigates
    this.dom.focus({ preventScroll: true })
    if (this.anim) this.anim = null
    if (this.path) this.path = null // grabbing the mouse takes over from a guided walk
    const hit = this.pick(e.clientX, e.clientY)
    const depth = hit ? hit.distance : this.focusDistance()
    let mode: Drag['mode'] = 'none'
    const t = this.tool
    const st = this.settings
    const revizto = st.mouseScheme === 'revizto'
    const firstPerson = FIRST_PERSON.includes(t)
    const drives = (t === 'walk' || t === 'fly') && st.walkMouse === 'drive'
    let clickSelects = false
    if (e.button === 1) {
      // middle: pan (Navisworks: Shift orbits); walk / fly driving: rise and strafe
      if (firstPerson) mode = drives ? 'rise' : 'look'
      else mode = !revizto && e.shiftKey ? 'orbit' : 'pan'
    } else if (e.button === 2) {
      // right: look in first person; Revizto pans, Navisworks orbits
      mode = firstPerson ? 'look' : revizto ? 'pan' : 'orbit'
    } else if (e.button === 0) {
      mode = ({ pointer: 'orbit', select: 'none', orbit: 'orbit', freeOrbit: 'freeOrbit', pan: 'pan', zoom: 'zoom', zoomWindow: 'window',
        walk: 'look', fly: 'look', lookAround: 'look', lookAt: 'none', measure: 'none', point: 'none' } as const)[t]
      if (drives) mode = 'drive'
      if (revizto && (t === 'select' || t === 'orbit')) {
        // Revizto: drag orbits around the point under the cursor, a click selects
        mode = 'orbit'
        clickSelects = true
      }
    }
    if (t === 'pointer' && revizto) {
      // Revizto pointer: a drag on the model orbits the point you last zoomed to (or clicked); a drag on empty
      // space, Shift-drag, or a right / middle drag pans. A click selects.
      mode = e.button === 0 && hit && !e.shiftKey ? 'orbit' : e.button === 0 || e.button === 1 || e.button === 2 ? 'pan' : 'none'
      clickSelects = e.button === 0
    } else if (t === 'pointer') {
      // Select: a left click selects, a left drag pans (Shift: orbits); middle drag pans, Shift + middle orbits
      // (Navisworks); right drag orbits
      mode = e.button === 0 || e.button === 1 ? (e.shiftKey ? 'orbit' : 'pan') : e.button === 2 ? 'orbit' : 'none'
      clickSelects = e.button === 0
    }
    if (!revizto && !firstPerson && e.button === 1 && e.shiftKey && (e.ctrlKey || e.metaKey)) {
      // Shift + Ctrl + middle: drag to a point on the model; it becomes the pivot where the button is released
      mode = 'pivot'
    }
    if (t === 'walk' && (e.button === 1 || (e.button === 0 && (e.ctrlKey || e.metaKey)))) {
      // Walk, middle drag (or Ctrl + left drag): glide sideways and up / down; Shift glides faster
      mode = 'glide'
    }
    const pivotBefore = this.pivot.clone()
    if (mode === 'orbit' && e.button === 0 && revizto && hit) {
      this.pivot.copy(hit.point)
      this.pivotFlashUntil = 0
    }
    if (mode === 'orbit' && e.button === 2 && st.orbitSelection) this.selectionChanged()
    this.drag = {
      button: e.button, x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY, moved: false,
      pos: this.camera.position.clone(), quat: this.camera.quaternion.clone(), up: this.camera.up.clone(),
      pivot: pivotBefore, grab: hit ? hit.point.clone() : null, depth, mode, clickSelects, fast: e.shiftKey,
    }
    if (mode === 'drive') this.changed() // driving runs per frame while the button is held
    try { this.dom.setPointerCapture(e.pointerId) } catch { /* ignore */ }
  }

  private onPointerMove(e: PointerEvent) {
    this.lastPointer.set(e.clientX, e.clientY)
    const locked = document.pointerLockElement === this.dom
    if (locked && FIRST_PERSON.includes(this.tool)) {
      this.look(e.movementX, e.movementY)
      this.changed()
      return
    }
    const d = this.drag
    if (!d) return
    const st = this.settings
    const dx = e.clientX - d.lastX, dy = e.clientY - d.lastY
    d.lastX = e.clientX
    d.lastY = e.clientY
    if (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 4) return
    d.moved = true
    switch (d.mode) {
      case 'orbit': this.orbit(dx, dy); break
      case 'freeOrbit': this.freeOrbit(dx, dy); break
      case 'pan': this.pan(dx, dy, d.depth); break
      case 'look': this.look(dx, dy); break
      case 'drive': break // rate control: update() reads the offset from where the button went down
      case 'rise': this.rise(dx, dy); break
      case 'glide': this.glide(dx, dy, d.fast ? st.boost : 1); break
      case 'pivot': this.pivotFlashUntil = 0; break
      case 'zoom': {
        // drag up = in, toward the point grabbed at drag start
        const toward = d.grab ?? this.camera.position.clone().addScaledVector(this.forward(), d.depth)
        this.dollyToward(toward, THREE.MathUtils.clamp(-dy * 0.006, -0.5, 0.5), this.nearLimit())
        break
      }
      case 'window': {
        const host = this.windowEl.parentElement ?? this.dom
        const r = host.getBoundingClientRect()
        const x0 = Math.min(d.x, e.clientX) - r.left, y0 = Math.min(d.y, e.clientY) - r.top
        Object.assign(this.windowEl.style, {
          display: 'block', left: `${x0}px`, top: `${y0}px`,
          width: `${Math.abs(e.clientX - d.x)}px`, height: `${Math.abs(e.clientY - d.y)}px`,
        })
        break
      }
    }
    if (d.mode !== 'window' && d.mode !== 'none') this.changed()
  }

  /** Walk / fly, middle drag: push the mouse forward to rise, pull back to sink, sideways to strafe. */
  rise(dx: number, dy: number) {
    const c = this.camera
    const st = this.settings
    const k = 0.012 * Math.max(st.walkSpeed / 1.6, 0.4) * (this.tool === 'fly' ? Math.max(this.modelSpeed() / 4, 1) : 1)
    if (this.tool === 'walk' && st.gravity && Math.abs(dy) > Math.abs(dx)) {
      // rising means leaving the floor: gravity goes off (the HUD shows it; turn it back on to land)
      this.setSettings({ gravity: false, freeMove: true })
    }
    const fw = this.forward().setY(0)
    if (fw.lengthSq() < 1e-8) fw.set(0, 0, -1)
    fw.normalize()
    const right = new THREE.Vector3().crossVectors(fw, Y).normalize()
    const next = c.position.clone().addScaledVector(Y, -dy * k).addScaledVector(right, dx * k)
    const blocked = this.tool === 'walk' ? st.collision && !this.bodyFree(next) && this.bodyFree(c.position)
      : st.flyCollision && !this.flyFree(next)
    if (!blocked) c.position.copy(next)
  }

  /**
   * Walk, glide: the camera slides sideways with the mouse and rises / sinks as it moves up / down
   * (eased, so the eye glides). Rising leaves the floor: gravity goes off until it is turned back on.
   */
  glide(dx: number, dy: number, fast: number) {
    const c = this.camera
    const st = this.settings
    const k = 0.012 * Math.max(st.walkSpeed / 1.6, 0.4) * fast
    if (Math.abs(dy) > 0.5 && st.gravity && Math.abs(dy) >= Math.abs(dx)) this.setSettings({ gravity: false, freeMove: true })
    if (!st.gravity) this.lift += -dy * k * 2
    const fw = this.forward().setY(0)
    if (fw.lengthSq() < 1e-8) fw.set(0, 0, -1)
    const right = new THREE.Vector3().crossVectors(fw.normalize(), Y).normalize()
    const next = c.position.clone().addScaledVector(right, dx * k)
    if (!st.collision || this.bodyFree(next) || !this.bodyFree(c.position)) c.position.copy(next)
  }

  private onPointerUp(e: PointerEvent) {
    const d = this.drag
    this.drag = null
    try { this.dom.releasePointerCapture(e.pointerId) } catch { /* ignore */ }
    if (!d) return
    if (d.mode === 'pivot') {
      const hit = this.pick(e.clientX, e.clientY)
      if (hit) this.setPivot(hit.point)
      return
    }
    if (d.mode === 'window') {
      this.windowEl.style.display = 'none'
      if (d.moved) this.zoomWindow(d.x, d.y, e.clientX, e.clientY)
      return
    }
    if (d.moved || d.button !== 0) return
    // a click (no drag)
    const hit = this.pick(e.clientX, e.clientY)
    const mods = { shift: e.shiftKey, ctrl: e.ctrlKey || e.metaKey }
    if (this.hooks.onClickPoint?.(hit, mods)) return
    // Ctrl + click sets the pivot, except where clicking selects (there Ctrl adds or removes, as in Navisworks)
    if (mods.ctrl && hit && !d.clickSelects && this.tool !== 'select' && !FIRST_PERSON.includes(this.tool)) return this.setPivot(hit.point)
    if (d.clickSelects) {
      this.hooks.onSelect?.(hit, mods)
      if (hit && !mods.ctrl && !mods.shift) this.setPivot(hit.point) // the next orbit turns around what was clicked
      if (this.settings.orbitSelection) this.selectionChanged()
      return
    }
    switch (this.tool) {
      case 'select':
        this.hooks.onSelect?.(hit, mods)
        if (this.settings.orbitSelection) this.selectionChanged()
        break
      case 'orbit':
      case 'freeOrbit':
        if (hit) this.setPivot(hit.point)
        break
      case 'lookAt':
        if (hit) this.lookAtPoint(hit.point)
        break
      case 'measure':
        if (hit) this.hooks.onMeasure?.(hit)
        break
      case 'point':
        if (hit) this.hooks.onPoint?.(hit)
        break
      case 'walk':
      case 'fly':
      case 'lookAround':
        this.hooks.onSelect?.(hit, mods)
        break
    }
  }

  private nearLimit() {
    return Math.max(0.35, (this.index?.cell ?? 0.1) * 2, this.camera.near * 4)
  }

  private onWheel(e: WheelEvent) {
    if (isTyping(e.target)) return
    e.preventDefault()
    const notches = THREE.MathUtils.clamp(-e.deltaY / (e.deltaMode === 1 ? 3 : 100), -4, 4)
    if (FIRST_PERSON.includes(this.tool)) {
      const wheel = e.ctrlKey || e.metaKey ? 'speed' : this.tool === 'lookAround' ? 'tilt' : this.settings.walkWheel
      if (wheel === 'speed') {
        const k = Math.pow(1.15, notches)
        if (this.tool === 'walk') this.setSettings({ walkSpeed: THREE.MathUtils.clamp(this.settings.walkSpeed * k, 0.2, 30) })
        else if (this.tool === 'fly') this.setSettings({ flySpeed: THREE.MathUtils.clamp(this.modelSpeed() * k, 0.2, 400) })
      } else if (wheel === 'tilt') {
        // wheel up looks up (or down, reversed), 3 degrees a notch
        this.look(0, -(notches * (this.settings.invertWheel ? -1 : 1) * THREE.MathUtils.degToRad(3)) / this.settings.lookSensitivity)
        this.changed()
      } else {
        this.stepBy(notches * Math.max(this.settings.walkSpeed * 0.35, 0.3))
      }
      return
    }
    // zoom toward the geometry under the cursor (or a point at the focus distance along the cursor ray)
    const hit = this.pick(e.clientX, e.clientY)
    const ray = this.rayAt(e.clientX, e.clientY)
    const toward = hit ? hit.point : ray.at(this.focusDistance(), new THREE.Vector3())
    if (this.tool === 'pointer' && hit) {
      // the point you zoom to is what the next drag orbits around
      this.pivot.copy(hit.point)
      this.pivotFlashUntil = performance.now() + 700
    }
    const fraction = notches > 0 ? 1 - Math.pow(1 - this.settings.zoomStep, notches) : -(Math.pow(1 + this.settings.zoomStep, -notches) - 1)
    const q = this.zoomQueue
    this.zoomQueue = { amount: (q?.amount ?? 0) + fraction, toward, limit: hit ? this.nearLimit() : 0 }
    this.changed() // wake the render loop
  }

  private onDoubleClick(e: MouseEvent) {
    if (FIRST_PERSON.includes(this.tool)) return
    const hit = this.pick(e.clientX, e.clientY)
    if (hit) {
      this.hooks.onSelect?.(hit, { shift: false, ctrl: false })
      this.zoomToHit(hit)
    }
  }

  /** Zoom Window: frame the geometry seen inside a screen rectangle. */
  zoomWindow(x0: number, y0: number, x1: number, y1: number) {
    const xa = Math.min(x0, x1), xb = Math.max(x0, x1), ya = Math.min(y0, y1), yb = Math.max(y0, y1)
    if (xb - xa < 6 || yb - ya < 6) return
    const box = new THREE.Box3()
    const N = 14
    const hits: THREE.Vector3[] = []
    for (let a = 0; a <= N; a++) for (let b = 0; b <= N; b++) {
      const hit = this.pick(xa + ((xb - xa) * a) / N, ya + ((yb - ya) * b) / N)
      if (hit) {
        box.expandByPoint(hit.point)
        hits.push(hit.point)
      }
    }
    const c = this.camera
    if (box.isEmpty()) {
      // nothing under the window: dolly toward its centre by the window's share of the view
      const r = this.dom.getBoundingClientRect()
      const share = Math.max((xb - xa) / r.width, (yb - ya) / r.height)
      const toward = this.rayAt((xa + xb) / 2, (ya + yb) / 2).at(this.focusDistance(), new THREE.Vector3())
      const pos = c.position.clone().lerp(toward, 1 - share)
      this.animateTo(pos, c.quaternion.clone(), c.up.clone())
      return
    }
    // Keep the orientation; move the camera so every surface seen through the window fits the view as
    // tightly as possible: centre the hits sideways, then back off until the nearest-limited one fits.
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(c.quaternion)
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(c.quaternion)
    const fwd = this.forward()
    const tanV = Math.tan(THREE.MathUtils.degToRad(c.fov) / 2) * 0.96
    const tanH = tanV * c.aspect
    // In camera axes a point (x, y, z) is in view from (a, b, t) when |x - a| <= tanH (z - t) and
    // |y - b| <= tanV (z - t). For each axis the deepest t is where the two sides meet, at the centre of
    // the angular extent: a = tanH (minB - minA) / 2, t = (minA + minB) / 2, A = z - x / tanH, B = z + x / tanH.
    const pts = hits.map((p) => [p.dot(right), p.dot(up), p.dot(fwd)])
    let ah = Infinity, bh = Infinity, av = Infinity, bv = Infinity, fNear = Infinity
    for (const [x, y, z] of pts) {
      ah = Math.min(ah, z - x / tanH); bh = Math.min(bh, z + x / tanH)
      av = Math.min(av, z - y / tanV); bv = Math.min(bv, z + y / tanV)
      fNear = Math.min(fNear, z)
    }
    const cx = (tanH * (bh - ah)) / 2, cy = (tanV * (bv - av)) / 2
    const f = Math.min((ah + bh) / 2, (av + bv) / 2, fNear - this.nearLimit())
    const pos = new THREE.Vector3().addScaledVector(right, cx).addScaledVector(up, cy).addScaledVector(fwd, f)
    this.pivot.copy(box.getCenter(new THREE.Vector3()))
    this.animateTo(pos, c.quaternion.clone(), c.up.clone())
  }

  private onKeyDown(e: KeyboardEvent) {
    if (isTyping(e.target)) return
    // Escape stops a guided walk wherever the focus is (e.g. still on the Walk it button)
    if (e.code === 'Escape' && this.path) { this.path = null; this.changed(); return }
    const inViewer = document.activeElement === this.dom || this.dom.contains(document.activeElement) ||
      document.activeElement === document.body || document.pointerLockElement === this.dom
    if (!inViewer) return
    if (e.code === 'Escape') {
      if (this.drag) return this.cancelDrag(true)
      if (this.path) { this.path = null; this.changed(); return }
      if (this.anim) { this.anim = null; return }
      if (this.tool !== 'pointer' && this.tool !== 'orbit' && this.tool !== 'select') return this.exitToOrbit()
      // Pointer / Select: Escape clears the selection (Navisworks)
      this.hooks.onSelect?.(null, { shift: false, ctrl: false })
      return
    }
    if (!e.ctrlKey && !e.metaKey && !e.altKey) {
      const tool = (Object.keys(TOOL_KEYS) as Tool[]).find((t) => TOOL_KEYS[t] === e.key)
      if (tool) { e.preventDefault(); return this.setTool(tool) }
      if (e.key === 'f' || e.key === 'F') {
        if (!FIRST_PERSON.includes(this.tool) || e.shiftKey) { e.preventDefault(); return this.fit() }
      }
      if (e.code === 'Home') { e.preventDefault(); return this.goHome() }
      if (e.code === 'Backspace' && this.tool === 'lookAround') { e.preventDefault(); return this.restoreLook() }
      if (e.code === 'KeyL' && FIRST_PERSON.includes(this.tool)) {
        if (document.pointerLockElement === this.dom) document.exitPointerLock()
        else void this.dom.requestPointerLock?.()
        return
      }
      if ((e.key === '+' || e.key === '=') && FIRST_PERSON.includes(this.tool)) return this.speed(1.25)
      if ((e.key === '-' || e.key === '_') && FIRST_PERSON.includes(this.tool)) return this.speed(0.8)
    }
    if (['walk', 'fly'].includes(this.tool) && /^(Key[WASDQEC]|Arrow|Space|Shift)/.test(e.code)) {
      if (e.code === 'Space' || e.code.startsWith('Arrow')) e.preventDefault()
      if (this.path && e.code !== 'ShiftLeft' && e.code !== 'ShiftRight') this.path = null // taking over
      this.keys.add(e.code)
      this.changed() // wake the render loop
    }
  }

  private speed(k: number) {
    if (this.tool === 'walk') this.setSettings({ walkSpeed: THREE.MathUtils.clamp(this.settings.walkSpeed * k, 0.2, 30) })
    else this.setSettings({ flySpeed: THREE.MathUtils.clamp(this.modelSpeed() * k, 0.2, 400) })
  }

  /** Escape during a drag: put the camera back where the drag started. */
  cancelDrag(restore: boolean) {
    const d = this.drag
    if (!d) return
    this.drag = null
    this.windowEl.style.display = 'none'
    if (restore) {
      this.camera.position.copy(d.pos)
      this.camera.quaternion.copy(d.quat)
      this.camera.up.copy(d.up)
      this.pivot.copy(d.pivot)
      this.changed()
    }
  }

  // ------------------------------------------------------------------ walk / fly physics
  /** Body (a box around a standing person) clear of geometry at eye position p. */
  bodyFree(p: THREE.Vector3): boolean {
    if (!this.index) return true
    const r = this.settings.bodyRadius
    const feet = p.y - this.settings.eyeHeight
    return !this.index.boxOccupied(
      new THREE.Vector3(p.x - r, feet + this.settings.stepHeight, p.z - r),
      new THREE.Vector3(p.x + r, p.y + 0.1, p.z + r),
    )
  }

  private flyFree(p: THREE.Vector3): boolean {
    if (!this.index) return true
    const r = 0.25
    return !this.index.boxOccupied(new THREE.Vector3(p.x - r, p.y - r, p.z - r), new THREE.Vector3(p.x + r, p.y + r, p.z + r))
  }

  /** Per frame: animations, smooth zoom, walk / fly movement. */
  update(frameDt: number) {
    // camera tweens and zoom use a clamped step; walk / fly integrate the real elapsed time (up to 0.25 s)
    // in small sub-steps, so slow frames do not slow walking down and fast walking cannot tunnel walls
    const dt = Math.min(frameDt, 0.05)
    const c = this.camera
    let moved = false
    if (this.anim) {
      const a = this.anim
      const t = Math.min((performance.now() - a.t0) / a.ms, 1)
      const k = ease(t)
      c.position.lerpVectors(a.fromPos, a.toPos, k)
      c.quaternion.slerpQuaternions(a.fromQuat, a.toQuat, k)
      c.up.lerpVectors(a.fromUp, a.toUp, k).normalize()
      moved = true
      if (t >= 1) {
        this.anim = null
        a.done?.()
      }
    }
    if (this.zoomQueue) {
      const z = this.zoomQueue
      const part = Math.abs(z.amount) < 0.002 ? z.amount : z.amount * Math.min(1, dt * 14)
      this.dollyToward(z.toward, part, z.limit)
      z.amount -= part
      if (Math.abs(z.amount) < 1e-4) this.zoomQueue = null
      moved = true
    }
    if (!this.anim && this.path) {
      moved = this.stepPath(Math.min(frameDt, 0.25)) || moved
      if (moved) this.changed()
      return
    }
    // walk / fly move only once a transition has landed (both write the camera position)
    if (!this.anim && this.drag?.mode === 'drive') moved = this.turnByDrive(Math.min(frameDt, 0.25)) || moved
    if (!this.anim && (this.tool === 'walk' || this.tool === 'fly')) moved = this.turnByKeys(Math.min(frameDt, 0.25)) || moved
    if (!this.anim && this.tool === 'walk' && Math.abs(this.lift) > 1e-4) {
      const step = Math.abs(this.lift) < 0.002 ? this.lift : this.lift * Math.min(1, Math.min(frameDt, 0.25) * 7)
      const c = this.camera
      const next = c.position.clone().setY(c.position.y + step)
      if (!this.settings.collision || this.bodyFree(next) || !this.bodyFree(c.position)) { c.position.copy(next); this.lift -= step }
      else this.lift = 0
      this.vy = 0
      moved = true
    }
    if (!this.anim && (this.tool === 'walk' || this.tool === 'fly')) {
      let left = Math.min(frameDt, 0.25)
      while (left > 1e-6) {
        const h = Math.min(left, 0.03)
        moved = (this.tool === 'walk' ? this.stepWalk(h) : this.stepFly(h)) || moved
        left -= h
      }
    }
    if (moved) this.changed()
  }

  /**
   * Drive (Navisworks walk): how far the mouse is from where the button went down sets the rates.
   * Up / down = forward / back (0 to 2x walk speed), left / right = turn (up to 90 degrees a second).
   * A small dead zone lets you hold still.
   */
  private driveRates(): { f: number; turn: number } {
    const d = this.drag
    if (!d || d.mode !== 'drive') return { f: 0, turn: 0 }
    const dead = 6
    const ramp = (px: number, full: number) => Math.sign(px) * Math.min(Math.max(Math.abs(px) - dead, 0) / full, 2)
    return { f: ramp(d.y - d.lastY, 150), turn: ramp(d.lastX - d.x, 220) } // turn > 0: mouse right of the start = turn right
  }

  /** Turn in place by `rate` (1 = 90 degrees a second; positive = to the right) for `dt` seconds. */
  private yawBy(rate: number, dt: number) {
    const c = this.camera
    const e = new THREE.Euler().setFromQuaternion(c.quaternion, 'YXZ')
    // a positive yaw about +Y turns the view to the left
    e.y -= rate * (this.settings.invertTurn ? -1 : 1) * (Math.PI / 2) * dt
    e.z = 0
    c.quaternion.setFromEuler(e)
  }

  private turnByDrive(dt: number): boolean {
    const { turn, f } = this.driveRates()
    if (!turn) return f !== 0
    this.yawBy(turn, dt)
    return true
  }

  /** Walk / fly: the left and right arrow keys turn (Navisworks); A / D step sideways. */
  private turnByKeys(dt: number): boolean {
    const turn = (this.keys.has('ArrowRight') ? 1 : 0) - (this.keys.has('ArrowLeft') ? 1 : 0)
    if (!turn) return false
    this.yawBy(turn * 0.75, dt)
    return true
  }

  /** Wheel step: move along the view (walk: level) by `dist` metres, with collision. */
  stepBy(dist: number) {
    const c = this.camera
    const fw = this.forward()
    if (this.tool === 'walk') { fw.y = 0; fw.normalize() }
    const next = c.position.clone().addScaledVector(fw, dist)
    const free = this.tool === 'walk' ? !this.settings.collision || this.bodyFree(next) : !this.settings.flyCollision || this.flyFree(next)
    if (free) c.position.copy(next)
    this.changed()
  }

  private moveInput(): { f: number; s: number } {
    const k = this.keys
    const drive = this.driveRates()
    const f = (k.has('KeyW') || k.has('ArrowUp') ? 1 : 0) - (k.has('KeyS') || k.has('ArrowDown') ? 1 : 0) + drive.f
    const s = (k.has('KeyD') ? 1 : 0) - (k.has('KeyA') ? 1 : 0)
    return { f, s }
  }

  private stepWalk(dt: number): boolean {
    const c = this.camera
    const st = this.settings
    const { f, s } = this.moveInput()
    const boost = this.keys.has('ShiftLeft') || this.keys.has('ShiftRight') ? st.boost : 1
    const fw = this.forward()
    fw.y = 0
    if (fw.lengthSq() < 1e-8) fw.set(0, 0, -1).applyQuaternion(c.quaternion).setY(0)
    fw.normalize()
    const right = new THREE.Vector3().crossVectors(fw, Y).normalize()
    const step = new THREE.Vector3().addScaledVector(fw, f).addScaledVector(right, s)
    let moved = false
    if (step.lengthSq() > 0) {
      // keys give unit input; driving with the mouse gives 0..2
      const mag = this.drag?.mode === 'drive' ? Math.min(Math.hypot(f, s), 2) : 1
      step.normalize().multiplyScalar(st.walkSpeed * boost * dt * mag)
      const next = c.position.clone().add(step)
      // collision off, a free step, or already stuck inside geometry (let the walker out)
      if (!st.collision || this.bodyFree(next) || !this.bodyFree(c.position)) c.position.copy(next)
      else {
        // slide along the obstacle: try each axis alone
        const nx = c.position.clone().setX(next.x)
        const nz = c.position.clone().setZ(next.z)
        if (this.bodyFree(nx)) c.position.copy(nx)
        else if (this.bodyFree(nz)) c.position.copy(nz)
      }
      moved = true
    }
    if (st.gravity && this.index) {
      // floor under the feet; climb steps up to stepHeight, fall otherwise
      const feet = c.position.y - st.eyeHeight
      const floor = this.floorAt(c.position.x, feet + st.stepHeight, c.position.z, st.bodyRadius * 0.5)
      if (floor >= feet - 0.02) {
        // step up (stairs, curbs) only where the body fits; never ride up through a column or rack
        const target = floor + st.eyeHeight
        if (target <= c.position.y + 1e-4 || this.bodyFree(new THREE.Vector3(c.position.x, target, c.position.z))) c.position.y = target
        this.vy = 0
      } else {
        this.vy -= 9.81 * dt
        let ny = c.position.y + this.vy * dt
        if (ny - st.eyeHeight < floor) {
          ny = floor + st.eyeHeight
          this.vy = 0
        }
        if (Math.abs(ny - c.position.y) > 1e-5) moved = true
        c.position.y = ny
      }
    } else if (st.freeMove) {
      const v = (this.keys.has('Space') ? 1 : 0) - (this.keys.has('KeyC') ? 1 : 0)
      if (v) {
        const next = c.position.clone()
        next.y += v * st.walkSpeed * boost * dt
        if (!st.collision || this.bodyFree(next)) c.position.copy(next)
        moved = true
      }
    }
    return moved
  }

  private stepFly(dt: number): boolean {
    const c = this.camera
    const st = this.settings
    const { f, s } = this.moveInput()
    const v = (this.keys.has('KeyE') ? 1 : 0) - (this.keys.has('KeyQ') ? 1 : 0)
    if (!f && !s && !v) return false
    const boost = this.keys.has('ShiftLeft') || this.keys.has('ShiftRight') ? st.boost : 1
    const fw = this.forward()
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(c.quaternion)
    const step = new THREE.Vector3().addScaledVector(fw, f).addScaledVector(right, s).addScaledVector(Y, v)
    const mag = this.drag?.mode === 'drive' ? Math.min(step.length(), 2) : 1
    step.normalize().multiplyScalar(this.modelSpeed() * boost * dt * mag)
    const next = c.position.clone().add(step)
    if (!st.flyCollision || this.flyFree(next)) c.position.copy(next)
    return true
  }
}

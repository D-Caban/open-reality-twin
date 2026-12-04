/**
 * Spatial analysis on the navigation index, shared by the panels, the prompt bar and Claude's tools.
 *
 * - viewObjects: what the current view shows. A grid of rays through the image ("patches") is traced
 *   to the 3-D cells behind them and from there to scene objects: the patch -> 3-D point -> object
 *   fusion Pts3D-LLM (arXiv 2506.05689) uses to ground language in the scene.
 * - findRoute: a walkable route on the floor (A* over body-sized cells, then shortened by line of
 *   sight): the guided route to equipment of Prevu3D-style operations twins.
 * - checkFit: a what-if box placed on the floor, checked against the as-built geometry (clashes and
 *   headroom): layout planning against the scan.
 */
import * as THREE from 'three'
import type { NavigationController } from '../nav/NavigationController'
import type { SpatialIndex } from '../nav/SpatialIndex'

export type ViewHit = { payload: number; share: number; sx: number; sy: number; dist: number }

/** Objects in view: share of the image, mean screen position (0..1, origin top left), nearest distance. */
export function viewObjects(ctl: NavigationController, cols = 32, rows = 20): { hits: ViewHit[]; sky: number } {
  const r = ctl.dom.getBoundingClientRect()
  const acc = new Map<number, { n: number; sx: number; sy: number; dist: number }>()
  let sky = 0
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
    const u = (i + 0.5) / cols, v = (j + 0.5) / rows
    const hit = ctl.pick(r.left + u * r.width, r.top + v * r.height)
    if (!hit) { sky++; continue }
    const a = acc.get(hit.payload) ?? { n: 0, sx: 0, sy: 0, dist: Infinity }
    a.n++; a.sx += u; a.sy += v; a.dist = Math.min(a.dist, hit.distance)
    acc.set(hit.payload, a)
  }
  const total = cols * rows
  const hits = [...acc.entries()].map(([payload, a]) => ({ payload, share: a.n / total, sx: a.sx / a.n, sy: a.sy / a.n, dist: a.dist }))
  return { hits, sky: sky / total }
}

/** "left", "upper right", "centre" ... for a screen position. */
export function whereOnScreen(sx: number, sy: number): string {
  const h = sx < 0.36 ? 'left' : sx > 0.64 ? 'right' : ''
  const v = sy < 0.36 ? 'upper' : sy > 0.64 ? 'lower' : ''
  return [v, h].filter(Boolean).join(' ') || 'centre'
}

export type Body = { radius: number; step: number; top: number }

/** A walkable route from `from` (eye or floor position) to beside `target`, on the floor at `floorY`. */
/** a person walking; a wheelchair user needs a wider path (ADA: 36 in clear width) */
export const WALKER: Body = { radius: 0.3, step: 0.45, top: 1.8 }
export const WHEELCHAIR: Body = { radius: 0.46, step: 0.05, top: 1.5 }

export function findRoute(index: SpatialIndex, from: THREE.Vector3, target: THREE.Box3, floorY: number, body: Body = WALKER):
  { points: THREE.Vector3[]; length: number; cells: number } | null {
  const g = Math.max(0.25, index.cell * 2)
  const b = index.bounds
  const x0 = b.min.x - 1, z0 = b.min.z - 1
  const nx = Math.ceil((b.max.x - b.min.x + 2) / g), nz = Math.ceil((b.max.z - b.min.z + 2) / g)
  if (nx * nz > 2_000_000) return null
  const walk = new Int8Array(nx * nz).fill(-1) // -1 unknown, 0 blocked, 1 walkable
  const lo = new THREE.Vector3(), hi = new THREE.Vector3()
  const ok = (i: number, k: number): boolean => {
    if (i < 0 || k < 0 || i >= nx || k >= nz) return false
    const c = k * nx + i
    if (walk[c] < 0) {
      const x = x0 + (i + 0.5) * g, z = z0 + (k + 0.5) * g
      lo.set(x - body.radius, floorY + Math.max(body.step, index.cell * 1.05), z - body.radius)
      hi.set(x + body.radius, floorY + body.top, z + body.radius)
      walk[c] = index.boxOccupied(lo, hi) ? 0 : 1
    }
    return walk[c] === 1
  }
  const cellOf = (p: THREE.Vector3) => [Math.floor((p.x - x0) / g), Math.floor((p.z - z0) / g)]
  // start: the nearest walkable cell (from outside the building: the nearest point inside it)
  const inside = new THREE.Vector3(
    Math.min(Math.max(from.x, b.min.x + 0.5), b.max.x - 0.5), from.y, Math.min(Math.max(from.z, b.min.z + 0.5), b.max.z - 0.5))
  let [si, sk] = cellOf(inside)
  if (!ok(si, sk)) {
    let best: [number, number] | null = null
    for (let r = 1; r < 40 && !best; r++) for (let dk = -r; dk <= r && !best; dk++) for (let di = -r; di <= r; di++) {
      if (Math.max(Math.abs(di), Math.abs(dk)) === r && ok(si + di, sk + dk)) { best = [si + di, sk + dk]; break }
    }
    if (!best) return null
    ;[si, sk] = best
  }
  // goal: walkable cells within reach of the target's footprint
  const reach = body.radius + 0.75
  const rect = { x0: target.min.x, x1: target.max.x, z0: target.min.z, z1: target.max.z }
  const dRect = (x: number, z: number) => Math.hypot(Math.max(rect.x0 - x, 0, x - rect.x1), Math.max(rect.z0 - z, 0, z - rect.z1))
  const isGoal = (i: number, k: number) => dRect(x0 + (i + 0.5) * g, z0 + (k + 0.5) * g) <= reach
  // A* (8-connected, no corner cutting)
  const N = nx * nz
  const gs = new Float32Array(N).fill(Infinity)
  const came = new Int32Array(N).fill(-1)
  const open: number[] = []
  const fsc = new Float32Array(N).fill(Infinity)
  const push = (c: number) => {
    open.push(c)
    let n = open.length - 1
    while (n > 0) { const p = (n - 1) >> 1; if (fsc[open[p]] <= fsc[open[n]]) break; [open[p], open[n]] = [open[n], open[p]]; n = p }
  }
  const pop = () => {
    const top = open[0], last = open.pop()!
    if (open.length) {
      open[0] = last
      let n = 0
      for (;;) {
        const l = 2 * n + 1, r = l + 1
        let m = n
        if (l < open.length && fsc[open[l]] < fsc[open[m]]) m = l
        if (r < open.length && fsc[open[r]] < fsc[open[m]]) m = r
        if (m === n) break
        ;[open[m], open[n]] = [open[n], open[m]]; n = m
      }
    }
    return top
  }
  const h = (i: number, k: number) => dRect(x0 + (i + 0.5) * g, z0 + (k + 0.5) * g)
  const s0 = sk * nx + si
  gs[s0] = 0; fsc[s0] = h(si, sk); push(s0)
  let goal = -1, expanded = 0
  const closed = new Uint8Array(N)
  while (open.length && expanded < 400_000) {
    const c = pop()
    if (closed[c]) continue
    closed[c] = 1
    expanded++
    const i = c % nx, k = (c - i) / nx
    if (isGoal(i, k)) { goal = c; break }
    for (let dk = -1; dk <= 1; dk++) for (let di = -1; di <= 1; di++) {
      if (!di && !dk) continue
      const ni = i + di, nk = k + dk
      if (!ok(ni, nk)) continue
      if (di && dk && (!ok(i + di, k) || !ok(i, k + dk))) continue
      const n = nk * nx + ni
      const cost = gs[c] + (di && dk ? Math.SQRT2 : 1) * g
      if (cost < gs[n]) { gs[n] = cost; came[n] = c; fsc[n] = cost + h(ni, nk); push(n) }
    }
  }
  if (goal < 0) return null
  const cells: number[] = []
  for (let c = goal; c >= 0; c = came[c]) cells.push(c)
  cells.reverse()
  const y = floorY + 0.06
  const pt = (c: number) => new THREE.Vector3(x0 + ((c % nx) + 0.5) * g, y, z0 + (Math.floor(c / nx) + 0.5) * g)
  // shorten: keep a cell only when the straight line past it would leave walkable ground
  const clear = (a: THREE.Vector3, b2: THREE.Vector3) => {
    const d = a.distanceTo(b2), n = Math.ceil(d / (g * 0.5))
    for (let s = 1; s < n; s++) {
      const p = a.clone().lerp(b2, s / n)
      const [i, k] = cellOf(p)
      if (!ok(i, k)) return false
    }
    return true
  }
  const pts = [pt(cells[0])]
  let anchor = 0
  for (let n = 2; n < cells.length; n++) {
    if (!clear(pt(cells[anchor]), pt(cells[n]))) { anchor = n - 1; pts.push(pt(cells[anchor])) }
  }
  if (cells.length > 1) pts.push(pt(cells[cells.length - 1]))
  let length = 0
  for (let n = 1; n < pts.length; n++) length += pts[n].distanceTo(pts[n - 1])
  return { points: pts, length, cells: cells.length }
}

export type Fit = {
  box: THREE.Box3
  /** payload -> cells inside the box (-1: building geometry such as walls) */
  clashes: Map<number, number>
  /** free height above the box top to the nearest thing overhead, metres (null: open to the sky) */
  headroom: number | null
  /** what is overhead (payload), if anything */
  overhead: number | null
}

/** A box of width (x) x depth (z) x height (m) standing on the floor at `centre` (x, z). */
export function checkFit(index: SpatialIndex, centre: THREE.Vector3, w: number, d: number, h: number, floorY: number): Fit {
  const box = new THREE.Box3(
    new THREE.Vector3(centre.x - w / 2, floorY, centre.z - d / 2),
    new THREE.Vector3(centre.x + w / 2, floorY + h, centre.z + d / 2),
  )
  // objects from one cell above the floor surface; the building shell from a little higher, so the
  // floor slab and its scan noise (a cell or two of roughness) are not taken for clashes
  const lift = index.cell * 1.05
  const q = (y0: number) => index.payloadsInBox(new THREE.Vector3(box.min.x + 0.01, floorY + y0, box.min.z + 0.01), new THREE.Vector3(box.max.x - 0.01, box.max.y, box.max.z - 0.01))
  const clashes = q(lift)
  if (clashes.has(-1)) {
    const shell = q(Math.max(lift, 0.3)).get(-1)
    if (shell) clashes.set(-1, shell)
    else clashes.delete(-1)
  }
  // headroom: lowest occupied cell above the box, over its footprint
  let headroom: number | null = null
  let overhead: number | null = null
  const step = index.cell
  for (let y = box.max.y; y < index.bounds.max.y + step && headroom === null; y += step) {
    const found = index.payloadsInBox(new THREE.Vector3(box.min.x, y, box.min.z), new THREE.Vector3(box.max.x, y + step * 0.99, box.max.z))
    if (found.size) {
      headroom = Math.max(0, Math.floor((y - box.max.y) / step) * step)
      overhead = [...found.entries()].sort((a, b) => b[1] - a[1]).map(([p]) => p).find((p) => p >= 0) ?? -1
    }
  }
  return { box, clashes, headroom, overhead }
}

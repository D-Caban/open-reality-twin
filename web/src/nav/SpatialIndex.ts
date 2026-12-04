/**
 * Sparse voxel occupancy index for navigation: raycasting, picking, collision and floor detection.
 *
 * A three.js `Raycaster` on `Points` tests every point (O(n) per ray: a 2 M point scan stalls each
 * click and is useless for per-frame collision). Here every point (or seg3d voxel) marks one cell of
 * a hashed grid; a ray walks the grid cell by cell (Amanatides & Woo 3-D DDA), so its cost depends on
 * how far it travels, not on how many points there are. Several models (federated point clouds,
 * meshes sampled to points, voxel models) can be added to one index.
 *
 * World space is the viewer's: metres, +Y up.
 */
import * as THREE from 'three'

export type RayHit = { point: THREE.Vector3; distance: number; payload: number; normal: THREE.Vector3 }

/** Cells are keyed by packing (i, j, k) relative to a fixed origin into one safe integer. */
const SPAN = 1 << 20 // up to ~1 M cells per axis

export class SpatialIndex {
  readonly cell: number
  readonly origin: THREE.Vector3
  readonly bounds = new THREE.Box3()
  /** cell key -> payload (object index, point index ... ; -1 = none) */
  private cells = new Map<number, number>()
  /** a coarse level (8 x 8 x 8 cells) lets long rays skip empty space */
  private coarse = new Set<number>()
  private static readonly COARSE = 8
  /** Section: rays (picking, zoom) ignore cells outside this height range / box; collision does not. */
  clipY: [number, number] | null = null
  clipBox: THREE.Box3 | null = null

  constructor(cell: number, origin: THREE.Vector3) {
    this.cell = cell
    this.origin = origin.clone()
  }

  get size(): number {
    return this.cells.size
  }

  /** Cell size from point density: big enough that a scanned wall has no holes a body slips through. */
  static autoCell(bbox: THREE.Box3, count: number, min = 0.1, max = 0.5): number {
    const e = bbox.getSize(new THREE.Vector3())
    const area = 2 * (e.x * e.y + e.x * e.z + e.y * e.z) || 1
    const spacing = Math.sqrt(area / Math.max(count, 1))
    return Math.min(max, Math.max(min, 2.5 * spacing))
  }

  static fromPositions(positions: Float32Array, count: number, opts: { cell?: number; payload?: Int32Array | null; bbox?: THREE.Box3 } = {}): SpatialIndex {
    const bbox = opts.bbox ?? new THREE.Box3().setFromArray(positions.subarray(0, count * 3))
    const cell = opts.cell ?? SpatialIndex.autoCell(bbox, count)
    const idx = new SpatialIndex(cell, bbox.min.clone().subScalar(cell * 4))
    idx.addPositions(positions, count, opts.payload ?? null)
    return idx
  }

  private key(i: number, j: number, k: number): number {
    return (k * SPAN + j) * SPAN + i
  }

  private coarseKey(i: number, j: number, k: number): number {
    const c = SpatialIndex.COARSE
    return this.key(Math.floor(i / c), Math.floor(j / c), Math.floor(k / c))
  }

  /** Add points. payload[i] (object index) is kept when given, else the point index itself. */
  addPositions(positions: Float32Array, count: number, payload: Int32Array | null = null): void {
    const { cell } = this
    const ox = this.origin.x, oy = this.origin.y, oz = this.origin.z
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity
    for (let p = 0; p < count; p++) {
      const x = positions[p * 3], y = positions[p * 3 + 1], z = positions[p * 3 + 2]
      if (!Number.isFinite(x + y + z)) continue
      const i = Math.floor((x - ox) / cell), j = Math.floor((y - oy) / cell), k = Math.floor((z - oz) / cell)
      if (i < 0 || j < 0 || k < 0) continue
      const key = this.key(i, j, k)
      const prev = this.cells.get(key)
      const pay = payload ? payload[p] : p
      if (prev === undefined || (prev < 0 && pay >= 0)) {
        this.cells.set(key, pay)
        if (prev === undefined) this.coarse.add(this.coarseKey(i, j, k))
      }
      if (x < x0) x0 = x
      if (y < y0) y0 = y
      if (z < z0) z0 = z
      if (x > x1) x1 = x
      if (y > y1) y1 = y
      if (z > z1) z1 = z
    }
    if (x0 <= x1) {
      this.bounds.expandByPoint(new THREE.Vector3(x0, y0, z0))
      this.bounds.expandByPoint(new THREE.Vector3(x1, y1, z1))
    }
  }

  /** Add axis-aligned cubes (a voxel model) given by their centres. */
  addCubes(centres: Float32Array, count: number, size: number, payload: Int32Array | null = null): void {
    if (size <= this.cell * 1.01) {
      this.addPositions(centres, count, payload)
      return
    }
    // a big voxel covers several index cells: mark each
    const n = Math.ceil(size / this.cell)
    const pts = new Float32Array(n * n * n * 3)
    const pay = new Int32Array(n * n * n)
    for (let v = 0; v < count; v++) {
      let w = 0
      for (let a = 0; a < n; a++) for (let b = 0; b < n; b++) for (let c = 0; c < n; c++) {
        pts[w * 3] = centres[v * 3] - size / 2 + (a + 0.5) * (size / n)
        pts[w * 3 + 1] = centres[v * 3 + 1] - size / 2 + (b + 0.5) * (size / n)
        pts[w * 3 + 2] = centres[v * 3 + 2] - size / 2 + (c + 0.5) * (size / n)
        pay[w++] = payload ? payload[v] : v
      }
      this.addPositions(pts, w, pay)
    }
  }

  cellOf(p: THREE.Vector3): [number, number, number] {
    return [
      Math.floor((p.x - this.origin.x) / this.cell),
      Math.floor((p.y - this.origin.y) / this.cell),
      Math.floor((p.z - this.origin.z) / this.cell),
    ]
  }

  occupiedCell(i: number, j: number, k: number): boolean {
    return i >= 0 && j >= 0 && k >= 0 && this.cells.has(this.key(i, j, k))
  }

  occupied(p: THREE.Vector3): boolean {
    const [i, j, k] = this.cellOf(p)
    return this.occupiedCell(i, j, k)
  }

  /** True when any cell overlapping the box is occupied (body collision). */
  boxOccupied(min: THREE.Vector3, max: THREE.Vector3): boolean {
    const [i0, j0, k0] = this.cellOf(min)
    const [i1, j1, k1] = this.cellOf(max)
    for (let k = k0; k <= k1; k++) for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      if (this.occupiedCell(i, j, k)) return true
    }
    return false
  }

  /** What occupies a box: payload -> number of cells (-1 = geometry without an object: walls, floor). */
  payloadsInBox(min: THREE.Vector3, max: THREE.Vector3): Map<number, number> {
    const out = new Map<number, number>()
    const [i0, j0, k0] = this.cellOf(min)
    const [i1, j1, k1] = this.cellOf(max)
    for (let k = k0; k <= k1; k++) for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      if (i < 0 || j < 0 || k < 0) continue
      const p = this.cells.get(this.key(i, j, k))
      if (p !== undefined) out.set(p, (out.get(p) ?? 0) + 1)
    }
    return out
  }

  /** Height of the highest occupied cell top at or below `from` (looking down `maxDrop` m), or null. */
  floorBelow(x: number, from: number, z: number, maxDrop: number, radius = 0): number | null {
    const c = this.cell
    const r = Math.ceil(radius / c)
    const i0 = Math.floor((x - this.origin.x) / c)
    const k0 = Math.floor((z - this.origin.z) / c)
    const jTop = Math.floor((from - this.origin.y) / c)
    const jBot = Math.floor((from - maxDrop - this.origin.y) / c)
    for (let j = jTop; j >= jBot; j--) {
      for (let dk = -r; dk <= r; dk++) for (let di = -r; di <= r; di++) {
        if (this.occupiedCell(i0 + di, j, k0 + dk)) return this.origin.y + (j + 1) * c
      }
    }
    return null
  }

  /**
   * First occupied cell along a ray (3-D DDA). Cells the ray starts inside are skipped, so a camera
   * that is already inside geometry can still see out.
   */
  raycast(origin: THREE.Vector3, dir: THREE.Vector3, maxDist = Infinity): RayHit | null {
    const d = dir.clone().normalize()
    // clip the ray to the index bounds (padded by a cell)
    const box = this.bounds.clone().expandByScalar(this.cell)
    const ray = new THREE.Ray(origin, d)
    let t0 = 0
    if (!box.containsPoint(origin)) {
      const hit = ray.intersectBox(box, new THREE.Vector3())
      if (!hit) return null
      t0 = hit.distanceTo(origin)
    }
    const tEnd = Math.min(maxDist, t0 + box.getSize(new THREE.Vector3()).length() + this.cell)
    if (t0 > tEnd) return null
    const c = this.cell
    const p = origin.clone().addScaledVector(d, t0 + 1e-6)
    let i = Math.floor((p.x - this.origin.x) / c), j = Math.floor((p.y - this.origin.y) / c), k = Math.floor((p.z - this.origin.z) / c)
    const si = d.x > 0 ? 1 : -1, sj = d.y > 0 ? 1 : -1, sk = d.z > 0 ? 1 : -1
    const next = (q: number, o: number, s: number, dd: number) =>
      dd === 0 ? Infinity : (((s > 0 ? Math.floor((q - o) / c) + 1 : Math.floor((q - o) / c)) * c + o - q) / dd)
    let tx = t0 + next(p.x, this.origin.x, si, d.x)
    let ty = t0 + next(p.y, this.origin.y, sj, d.y)
    let tz = t0 + next(p.z, this.origin.z, sk, d.z)
    const dx = d.x === 0 ? Infinity : c / Math.abs(d.x)
    const dy = d.y === 0 ? Infinity : c / Math.abs(d.y)
    const dz = d.z === 0 ? Infinity : c / Math.abs(d.z)
    let t = t0
    const clip = this.clipY
    let jLo = clip ? Math.floor((clip[0] - this.origin.y) / c) : -Infinity
    let jHi = clip ? Math.floor((clip[1] - this.origin.y) / c) : Infinity
    let iLo = -Infinity, iHi = Infinity, kLo = -Infinity, kHi = Infinity
    const cb = this.clipBox
    if (cb) {
      iLo = Math.floor((cb.min.x - this.origin.x) / c); iHi = Math.floor((cb.max.x - this.origin.x) / c)
      kLo = Math.floor((cb.min.z - this.origin.z) / c); kHi = Math.floor((cb.max.z - this.origin.z) / c)
      jLo = Math.max(jLo, Math.floor((cb.min.y - this.origin.y) / c)); jHi = Math.min(jHi, Math.floor((cb.max.y - this.origin.y) / c))
    }
    const hitCell = (i: number, j: number, k: number) =>
      j >= jLo && j <= jHi && i >= iLo && i <= iHi && k >= kLo && k <= kHi && this.occupiedCell(i, j, k)
    let inside = hitCell(i, j, k) && t0 === 0
    const normal = new THREE.Vector3()
    const C = SpatialIndex.COARSE
    for (let guard = 0; guard < 1_000_000 && t <= tEnd; guard++) {
      if (hitCell(i, j, k)) {
        if (!inside) {
          return { point: origin.clone().addScaledVector(d, t), distance: t, payload: this.cells.get(this.key(i, j, k)) ?? -1, normal: normal.clone() }
        }
      } else {
        inside = false
        // empty coarse block: jump to its exit
        if (!this.coarse.has(this.coarseKey(i, j, k))) {
          const bi = Math.floor(i / C), bj = Math.floor(j / C), bk = Math.floor(k / C)
          while (Math.floor(i / C) === bi && Math.floor(j / C) === bj && Math.floor(k / C) === bk && t <= tEnd) {
            if (tx < ty && tx < tz) { t = tx; i += si; tx += dx; normal.set(-si, 0, 0) }
            else if (ty < tz) { t = ty; j += sj; ty += dy; normal.set(0, -sj, 0) }
            else { t = tz; k += sk; tz += dz; normal.set(0, 0, -sk) }
          }
          continue
        }
      }
      if (tx < ty && tx < tz) { t = tx; i += si; tx += dx; normal.set(-si, 0, 0) }
      else if (ty < tz) { t = ty; j += sj; ty += dy; normal.set(0, -sj, 0) }
      else { t = tz; k += sk; tz += dz; normal.set(0, 0, -sk) }
    }
    return null
  }
}

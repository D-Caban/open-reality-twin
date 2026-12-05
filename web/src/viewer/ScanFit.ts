/**
 * Scan-to-model computer vision, in the browser:
 *
 *  registerModel   aligns a design model (BIM / CAD) to the scan: gravity-aligned (turn about the vertical +
 *                  move), a coarse search over headings, then trimmed iterative-closest-point (ICP) refinement
 *                  against the model's surfaces (BVH closest-point queries, three-mesh-bvh)
 *  deviation       as-built vs as-designed: every scan point's distance to the nearest model surface, coloured
 *                  as a heat map, with tolerance bands in inches
 *
 * Both work on the cloud the viewer shows (points, or the centres of Gaussian splats), so they share its frame.
 */
import * as THREE from 'three'
import { MeshBVH } from 'three-mesh-bvh'
import type { PlyCloud } from '../lib/ply'
import type { DesignModel } from './DesignModel'

const IN = 0.0254

type Target = { bvh: MeshBVH }

const cache = new WeakMap<DesignModel, Target[]>()

/** one BVH per merged mesh of the model (model coordinates) */
function targets(model: DesignModel): Target[] {
  let t = cache.get(model)
  if (!t) {
    t = model.parts.map(({ mesh }) => ({ bvh: new MeshBVH(mesh.geometry as THREE.BufferGeometry) }))
    cache.set(model, t)
  }
  return t
}

const hit = { point: new THREE.Vector3(), distance: 0, faceIndex: 0 } as { point: THREE.Vector3; distance: number; faceIndex: number }

/** nearest model surface point to `p` (model coordinates); writes it to `out`; returns the distance or Infinity */
function nearest(ts: Target[], p: THREE.Vector3, out: THREE.Vector3, maxDist: number): number {
  let best = Infinity
  for (const t of ts) {
    const r = t.bvh.closestPointToPoint(p, hit as never, 0, Math.min(best, maxDist))
    if (r && r.distance < best) { best = r.distance; out.copy(r.point) }
  }
  return best
}

function sample(cloud: PlyCloud, n: number, seed = 7): Float32Array {
  const k = Math.min(n, cloud.count)
  const out = new Float32Array(k * 3)
  let s = seed
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) | 0) >>> 0) / 4294967296
  for (let i = 0; i < k; i++) {
    const j = Math.floor(rnd() * cloud.count)
    out[i * 3] = cloud.positions[j * 3]
    out[i * 3 + 1] = cloud.positions[j * 3 + 1]
    out[i * 3 + 2] = cloud.positions[j * 3 + 2]
  }
  return out
}

export type FitResult = { rot: number; x: number; y: number; z: number; rms: number; inliers: number; iterations: number }

/**
 * Pairs scan points (world) with their nearest model points (world) for the model's current placement, keeps the
 * closest `keep` fraction (trimmed ICP: scan clutter and missing model parts do not pull the fit), and returns the
 * best gravity-aligned rigid update (yaw about Y + translation) as a 2-D Procrustes in the floor plane.
 */
function icpStep(model: DesignModel, ts: Target[], pts: Float32Array, maxDist: number, keep: number) {
  model.group.updateMatrixWorld(true)
  const toLocal = model.group.matrixWorld.clone().invert()
  const toWorld = model.group.matrixWorld
  const s = model.scale
  const p = new THREE.Vector3(), q = new THREE.Vector3()
  const pairs: { px: number; py: number; pz: number; qx: number; qy: number; qz: number; d: number }[] = []
  for (let i = 0; i < pts.length; i += 3) {
    p.set(pts[i], pts[i + 1], pts[i + 2]).applyMatrix4(toLocal)
    const d = nearest(ts, p, q, maxDist / s)
    if (!Number.isFinite(d)) continue
    q.applyMatrix4(toWorld)
    pairs.push({ px: pts[i], py: pts[i + 1], pz: pts[i + 2], qx: q.x, qy: q.y, qz: q.z, d: d * s })
  }
  if (pairs.length < 12) return null
  pairs.sort((a, b) => a.d - b.d)
  const used = pairs.slice(0, Math.max(12, Math.floor(pairs.length * keep)))
  // model points q should move onto scan points p: find R(yaw), t minimising |R q + t - p|
  let mpx = 0, mpz = 0, mqx = 0, mqz = 0, dy = 0
  for (const u of used) { mpx += u.px; mpz += u.pz; mqx += u.qx; mqz += u.qz; dy += u.py - u.qy }
  const n = used.length
  mpx /= n; mpz /= n; mqx /= n; mqz /= n; dy /= n
  let sxx = 0, sxz = 0
  for (const u of used) {
    const ax = u.qx - mqx, az = u.qz - mqz, bx = u.px - mpx, bz = u.pz - mpz
    sxx += ax * bx + az * bz
    sxz += ax * bz - az * bx
  }
  // three.js rotation about +Y maps (x, z) -> (x cos + z sin, -x sin + z cos): angle = atan2(-sxz, sxx)
  const theta = Math.atan2(-sxz, sxx)
  let rms = 0
  for (const u of used) rms += u.d * u.d
  return { theta, mq: new THREE.Vector3(mqx, 0, mqz), mp: new THREE.Vector3(mpx, 0, mpz), dy, rms: Math.sqrt(rms / n), inliers: pairs.length, total: pts.length / 3 }
}

/** apply a yaw `theta` about the pivot `mq` (world) and move `mq` to `mp`, plus `dy` up */
function applyStep(model: DesignModel, st: NonNullable<ReturnType<typeof icpStep>>): void {
  const pl = model.placement
  const c = Math.cos(st.theta), sn = Math.sin(st.theta)
  // group origin rotates about the pivot like every model point does
  const ox = pl.x - st.mq.x, oz = pl.z - st.mq.z
  const nx = ox * c + oz * sn + st.mp.x
  const nz = -ox * sn + oz * c + st.mp.z
  model.setPlacement({ x: nx, z: nz, y: pl.y + st.dy, rot: pl.rot + THREE.MathUtils.radToDeg(st.theta) })
}

/**
 * Register `model` to the scan. Starts from the current placement (Align to scan first puts it on the floor in the
 * middle), tries every 15° heading, keeps the best and refines it. Returns the fit; the model is left placed there.
 */
export async function registerModel(model: DesignModel, cloud: PlyCloud, onStage?: (s: string) => void): Promise<FitResult> {
  const ts = targets(model)
  const coarse = sample(cloud, 2500, 11)
  const fine = sample(cloud, 12000, 23)
  const diag = model.worldBox().getSize(new THREE.Vector3()).length()
  const start = { ...model.placement }
  const centre = model.worldBox().getCenter(new THREE.Vector3())
  let best: { score: number; placement: typeof start } | null = null
  for (let deg = 0; deg < 360; deg += 15) {
    onStage?.(`Trying heading ${deg}°…`)
    await new Promise((r) => setTimeout(r, 0))
    // turn about the model's middle, not its origin
    model.setPlacement(start)
    applyStep(model, { theta: THREE.MathUtils.degToRad(deg), mq: centre.clone().setY(0), mp: centre.clone().setY(0), dy: 0, rms: 0, inliers: 0, total: 0 })
    let last = null
    for (let k = 0; k < 6; k++) {
      const st = icpStep(model, ts, coarse, diag * (k < 2 ? 0.25 : 0.08), 0.6)
      if (!st) break
      applyStep(model, st)
      last = st
    }
    if (!last) continue
    // score: trimmed residual, penalised when few scan points find a surface nearby
    const score = last.rms / Math.max(0.05, last.inliers / last.total)
    if (!best || score < best.score) best = { score, placement: { ...model.placement } }
  }
  if (!best) { model.setPlacement(start); throw new Error('The model and the scan do not overlap enough to register') }
  model.setPlacement(best.placement)
  let it = 0, st = null
  let maxD = diag * 0.05
  for (; it < 40; it++) {
    if (it % 5 === 0) { onStage?.(`Refining (ICP ${it + 1})…`); await new Promise((r) => setTimeout(r, 0)) }
    st = icpStep(model, ts, fine, maxD, 0.7)
    if (!st) break
    applyStep(model, st)
    maxD = Math.max(st.rms * 4, 0.02)
    if (Math.abs(st.theta) < 1e-5 && Math.hypot(st.mp.x - st.mq.x, st.mp.z - st.mq.z, st.dy) < 1e-4) break
  }
  const p = model.placement
  return { rot: p.rot, x: p.x, y: p.y, z: p.z, rms: st?.rms ?? NaN, inliers: st ? st.inliers / st.total : 0, iterations: it }
}

export type Deviation = {
  /** metres per scan point; NaN where no model surface is within `maxDist` */
  dist: Float32Array
  /** heat-map colours (linear 0-1 RGB) per point */
  colors: Float32Array
  bands: { label: string; count: number; color: string }[]
  evaluated: number
}

/** tolerance bands (inches) and their colours */
export const BANDS: { max: number; label: string; color: string }[] = [
  { max: 0.25 * IN, label: '≤ ¼″', color: '#1a9850' },
  { max: 0.5 * IN, label: '¼–½″', color: '#91cf60' },
  { max: 1 * IN, label: '½–1″', color: '#fee08b' },
  { max: 2 * IN, label: '1–2″', color: '#fc8d59' },
  { max: Infinity, label: '> 2″', color: '#d73027' },
]
const OUTSIDE = '#7a8089'

/**
 * As-built deviation: distance from every scan point to the model's nearest surface (up to `maxDist`, default
 * 1 ft). Points farther than that are "not in the model" (grey).
 */
export async function deviation(model: DesignModel, cloud: PlyCloud, onStage?: (s: string) => void, maxDist = 0.3048): Promise<Deviation> {
  const ts = targets(model)
  model.group.updateMatrixWorld(true)
  const toLocal = model.group.matrixWorld.clone().invert()
  const s = model.scale
  const n = cloud.count
  const dist = new Float32Array(n)
  const colors = new Float32Array(n * 3)
  const bandCol = BANDS.map((b) => new THREE.Color(b.color))
  const out = new THREE.Color(OUTSIDE)
  const counts = new Array(BANDS.length + 1).fill(0)
  const p = new THREE.Vector3(), q = new THREE.Vector3()
  const chunk = 50_000
  for (let i0 = 0; i0 < n; i0 += chunk) {
    onStage?.(`Measuring deviation: ${Math.round((i0 / n) * 100)}%`)
    await new Promise((r) => setTimeout(r, 0))
    const i1 = Math.min(n, i0 + chunk)
    for (let i = i0; i < i1; i++) {
      p.set(cloud.positions[i * 3], cloud.positions[i * 3 + 1], cloud.positions[i * 3 + 2]).applyMatrix4(toLocal)
      const d = nearest(ts, p, q, maxDist / s) * s
      let c = out
      if (Number.isFinite(d)) {
        dist[i] = d
        let b = 0
        while (d > BANDS[b].max) b++
        counts[b]++
        c = bandCol[b]
      } else {
        dist[i] = NaN
        counts[BANDS.length]++
      }
      colors[i * 3] = c.r; colors[i * 3 + 1] = c.g; colors[i * 3 + 2] = c.b
    }
  }
  return {
    dist, colors, evaluated: n,
    bands: [...BANDS.map((b, k) => ({ label: b.label, count: counts[k], color: b.color })),
      { label: `> ${Math.round(maxDist / IN)}″ (not in model)`, count: counts[BANDS.length], color: OUTSIDE }],
  }
}

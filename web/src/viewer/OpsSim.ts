/**
 * Distribution-warehouse operations, simulated on the scanned building (a 4-D, SYNCHRO / FlexSim-style
 * schedule): trucks arrive on the yard road, back onto the dock doors the scan found, are unloaded (mornings,
 * inbound) or loaded (afternoons, outbound); forklifts carry pallets between the dock and the real empty / filled
 * rack positions, along the real aisles, lifting to the real beam levels.
 *
 * Deterministic: the whole day is planned once from the scene, so the twin's timeline can replay any minute and
 * show the same trucks, forklifts and pallets. Scene frame: metres, Z up (the dock wall is the wall with the doors).
 */
import type { EngineOpsDay } from '../lib/api'
import type { SceneDoc } from './VoxelModel'

type Door = { id: string; x: number; y: number; width: number; height: number; out: number }
type Slot = { id: string; rack: string; x: number; y: number; z: number; aisleY: number; face: number; occupied: boolean }
type Aisle = { id: string; y: number; x0: number; x1: number }

export type OpsPlan = {
  doors: Door[]
  slots: Slot[]
  aisles: Aisle[]
  /** staging lane just inside the dock wall */
  laneY: number
  /** cross aisles at both rack ends */
  crossX: [number, number]
  forklifts: number
  /** start positions for the simulated fleet */
  homes: [number, number][]
  /** the engine's plan for the day (seg3d.scene.ops), played instead of the in-browser rules when present */
  engine?: EngineOpsDay
}

export type TruckTrip = { door: number; arrive: number; kind: 'inbound' | 'outbound'; pallets: number; colour: number }
export type Leg = { t0: number; t1: number; from: [number, number]; to: [number, number] }
export type Task = {
  forklift: number
  kind: 'putaway' | 'pick'
  slot: number
  door: number
  t0: number
  t1: number
  /** keyframes: time, x, y, heading (rad), fork height (m), carrying */
  keys: { t: number; x: number; y: number; h: number; z: number; load: boolean }[]
}
export type DayPlan = { day0: number; trucks: TruckTrip[]; tasks: Task[]; filled: { slot: number; from: number; to: number }[] }

const MIN = 60_000
const SPEED = 2.2 // m/s, about 5 mph
const LIFT = 0.45 // m/s
const HANDLE = 12_000 // ms to pick or set down a pallet
// a truck's visit, minutes from arrival
export const TRUCK = { road: 2, pivot: 0.6, back: 2.4, dockOut: 38, pull: 2, pivot2: 0.6, leave: 2.5 }
const TRUCK_TOTAL = TRUCK.road + TRUCK.pivot + TRUCK.back + TRUCK.dockOut + TRUCK.pull + TRUCK.pivot2 + TRUCK.leave
export const TRAILER = { length: 16.15, width: 2.6, height: 4.1, cab: 6.2 }
export const ROAD_Y = -32

function hash(n: number): number {
  let x = Math.imul(n | 0, 0x9e3779b1) ^ 0x7f4a7c15
  x = Math.imul(x ^ (x >>> 15), 0x2c1b3c6d)
  x = Math.imul(x ^ (x >>> 12), 0x297a2d39)
  return ((x ^ (x >>> 15)) >>> 0) / 4294967296
}

/** openings narrower than this are personnel doors, not dock doors (as the engine's planner) */
export const DOCK_MIN_W = 2.4

/** What the scene offers for operations: dock doors on one wall, racks with slot positions, aisles. */
export function planOps(doc: SceneDoc): OpsPlan | null {
  const allDoors = (doc.doors as { id: string; center: [number, number]; width: number; height: number }[] | undefined) ?? []
  const wide = allDoors.filter((d) => d.width >= DOCK_MIN_W)
  const rawDoors = wide.length ? wide : allDoors
  const racks = doc.objects.filter((o) => o.class === 'rack' && (o.rack as { slots?: unknown[] } | undefined)?.slots?.length)
  const rawAisles = (doc.aisles as { id: string; x_range: [number, number]; y_range: [number, number] }[] | undefined) ?? []
  if (!rawDoors.length || !racks.length || !rawAisles.length) return null
  const env = (doc.envelope ?? {}) as { footprint?: [number, number] }
  const [, fy] = env.footprint ?? [0, 0]
  // doors on the y = 0 wall open towards -y; on the far wall towards +y
  const doors: Door[] = rawDoors.map((d) => ({ id: d.id, x: d.center[0], y: d.center[1], width: d.width, height: d.height, out: d.center[1] > fy / 2 ? 1 : -1 }))
  const aisles: Aisle[] = rawAisles.map((a) => ({ id: a.id, y: (a.y_range[0] + a.y_range[1]) / 2, x0: a.x_range[0], x1: a.x_range[1] }))
  const slots: Slot[] = []
  for (const r of racks) {
    const info = r.rack as { slots: { bay: number; level: number; side: string; center: [number, number, number]; occupied: boolean }[] }
    for (const s of info.slots) {
      // the aisle this slot is served from: the nearest aisle centre line
      const a = aisles.reduce((best, x) => (Math.abs(x.y - s.center[1]) < Math.abs(best.y - s.center[1]) ? x : best), aisles[0])
      slots.push({ id: `${r.id}-${s.bay}-${s.level}-${s.side}`, rack: r.id, x: s.center[0], y: s.center[1], z: s.center[2], aisleY: a.y, face: Math.sign(s.center[1] - a.y) || 1, occupied: s.occupied })
    }
  }
  const x0 = Math.min(...aisles.map((a) => a.x0)), x1 = Math.max(...aisles.map((a) => a.x1))
  const out = doors[0].out
  const laneY = doors[0].y - out * 2.2
  const n = Math.max(2, Math.min(4, doors.length + 1))
  const homes: [number, number][] = Array.from({ length: n }, (_, k) => [x0 - 1.6, laneY - out * (1.6 * (k + 1))])
  return { doors, slots, aisles, laneY, crossX: [x0 - 1.4, x1 + 1.4], forklifts: n, homes }
}

/**
 * A floor route from a to b (each either on the dock lane / open floor, or in an aisle at aisleY): along the aisle to
 * the nearer rack end, the cross aisle, the dock lane, and back in. Manhattan legs around the racks.
 */
function route(p: OpsPlan, a: [number, number], aY: number | null, b: [number, number], bY: number | null): [number, number][] {
  const near = (x: number) => (Math.abs(x - p.crossX[0]) < Math.abs(x - p.crossX[1]) ? p.crossX[0] : p.crossX[1])
  const pts: [number, number][] = [a]
  if (aY !== null && bY !== null && Math.abs(aY - bY) < 0.05) { pts.push(b); return pts }
  if (aY !== null) { const cx = near(a[0]); pts.push([cx, aY], [cx, p.laneY]) } else pts.push([a[0], p.laneY])
  if (bY !== null) { const cx = near(b[0]); pts.push([cx, p.laneY], [cx, bY], [b[0], bY]) } else pts.push([b[0], p.laneY])
  pts.push(b)
  return pts
}

function legKeys(pts: [number, number][], t: number, z: number, load: boolean, keys: Task['keys']): number {
  for (let i = 1; i < pts.length; i++) {
    const [ax, ay] = pts[i - 1], [bx, by] = pts[i]
    const d = Math.hypot(bx - ax, by - ay)
    if (d < 1e-3) continue
    const h = Math.atan2(by - ay, bx - ax)
    keys.push({ t, x: ax, y: ay, h, z, load })
    t += (d / SPEED) * 1000 + 1500 // a little time to turn
    keys.push({ t, x: bx, y: by, h, z, load })
  }
  return t
}

/** Plan a whole day (6 am to 8 pm) of trucks and forklift tasks. */
export function planDay(p: OpsPlan, day0: number): DayPlan {
  const trucks: TruckTrip[] = []
  p.doors.forEach((_, d) => {
    for (let a = 6 * 60 + d * 17; a < 19 * 60; a += 50 + Math.floor(hash(d * 97 + a) * 14)) {
      const kind = a < 13 * 60 ? 'inbound' : 'outbound'
      trucks.push({ door: d, arrive: day0 + a * MIN, kind, pallets: 6 + Math.floor(hash(a + d) * 8), colour: Math.floor(hash(a * 3 + d) * 6) })
    }
  })
  const docked = (tr: TruckTrip) => [tr.arrive + (TRUCK.road + TRUCK.pivot + TRUCK.back) * MIN, tr.arrive + (TRUCK_TOTAL - TRUCK.pull - TRUCK.pivot2 - TRUCK.leave) * MIN] as const
  const empty = p.slots.map((s, i) => ({ s, i })).filter((x) => !x.s.occupied).sort((a, b) => hash(a.i) - hash(b.i)).map((x) => x.i)
  const filledToday: number[] = []
  const filled: DayPlan['filled'] = []
  const tasks: Task[] = []
  const cursors = p.homes.map((_, f) => day0 + 6 * MIN * 60 + f * 75_000)
  const pos = p.homes.map((h) => [...h] as [number, number])
  const posAisle: (number | null)[] = p.homes.map(() => null)
  const end = day0 + 20 * 60 * MIN
  const served = new Map<TruckTrip, number>()
  let guard = 0
  while (guard++ < 5000) {
    // the forklift free soonest takes the next job
    let f = 0
    for (let k = 1; k < cursors.length; k++) if (cursors[k] < cursors[f]) f = k
    const t = cursors[f]
    if (t >= end) break
    const at = trucks.filter((tr) => { const [a, b] = docked(tr); return t >= a && t < b - 4 * MIN && (served.get(tr) ?? 0) < tr.pallets })
    if (!at.length) { cursors[f] = t + 60_000; continue }
    const tr = at[Math.floor(hash(t / 1000 + f) * at.length)]
    const door = p.doors[tr.door]
    const dockPt: [number, number] = [door.x + (hash(t) - 0.5) * 1.6, door.y - door.out * 1.3]
    let slot: number | undefined
    if (tr.kind === 'inbound') slot = empty.shift()
    else slot = filledToday.length ? filledToday.splice(Math.floor(hash(t + 7) * filledToday.length), 1)[0] : undefined
    if (slot === undefined) { served.set(tr, tr.pallets); continue }
    served.set(tr, (served.get(tr) ?? 0) + 1)
    const s = p.slots[slot]
    const face: [number, number] = [s.x, s.aisleY + s.face * 0.2]
    const keys: Task['keys'] = []
    const facing = Math.atan2(s.face, 0)
    let tt = t
    const inbound = tr.kind === 'inbound'
    // drive to the first pick-up point
    const first: [number, number] = inbound ? dockPt : face
    tt = legKeys(route(p, pos[f], posAisle[f], first, inbound ? null : s.aisleY), tt, 0.1, false, keys)
    const lift = (z: number) => (Math.max(0, z) / LIFT) * 1000
    if (inbound) {
      // take the pallet off the trailer, carry it to its slot, raise it and set it down
      keys.push({ t: tt, x: dockPt[0], y: dockPt[1], h: -door.out * Math.PI / 2, z: 0.1, load: false })
      tt += HANDLE
      keys.push({ t: tt, x: dockPt[0], y: dockPt[1], h: -door.out * Math.PI / 2, z: 0.1, load: true })
      tt = legKeys(route(p, dockPt, null, face, s.aisleY), tt, 0.25, true, keys)
      keys.push({ t: tt, x: face[0], y: face[1], h: facing, z: 0.25, load: true })
      tt += lift(s.z - 0.55)
      keys.push({ t: tt, x: face[0], y: face[1], h: facing, z: s.z - 0.45, load: true })
      tt += HANDLE
      keys.push({ t: tt, x: face[0], y: face[1], h: facing, z: s.z - 0.45, load: false })
      filled.push({ slot, from: tt, to: Infinity })
      filledToday.push(slot)
      tt += lift(s.z - 0.55)
      keys.push({ t: tt, x: face[0], y: face[1], h: facing, z: 0.1, load: false })
      pos[f] = face
      posAisle[f] = s.aisleY
    } else {
      // take the pallet down from its slot and load it onto the trailer
      keys.push({ t: tt, x: face[0], y: face[1], h: facing, z: 0.1, load: false })
      tt += lift(s.z - 0.55)
      keys.push({ t: tt, x: face[0], y: face[1], h: facing, z: s.z - 0.45, load: false })
      tt += HANDLE
      keys.push({ t: tt, x: face[0], y: face[1], h: facing, z: s.z - 0.45, load: true })
      const f0 = filled.find((x) => x.slot === slot && x.to === Infinity)
      if (f0) f0.to = tt
      tt += lift(s.z - 0.55)
      keys.push({ t: tt, x: face[0], y: face[1], h: facing, z: 0.25, load: true })
      tt = legKeys(route(p, face, s.aisleY, dockPt, null), tt, 0.25, true, keys)
      keys.push({ t: tt, x: dockPt[0], y: dockPt[1], h: -door.out * Math.PI / 2, z: 0.25, load: true })
      tt += HANDLE
      keys.push({ t: tt, x: dockPt[0], y: dockPt[1], h: -door.out * Math.PI / 2, z: 0.1, load: false })
      pos[f] = dockPt
      posAisle[f] = null
    }
    tasks.push({ forklift: f, kind: inbound ? 'putaway' : 'pick', slot, door: tr.door, t0: t, t1: tt, keys })
    cursors[f] = tt + 8_000
  }
  return { day0, trucks, tasks, filled }
}

export type TruckPose = { visible: boolean; x: number; y: number; h: number; docked: boolean; colour: number; kind: TruckTrip['kind']; loadFrac: number }

/** Where a truck is: x, y = the rear of the trailer; h = the direction the cab faces. */
export function truckPose(p: OpsPlan, tr: TruckTrip, t: number): TruckPose {
  const door = p.doors[tr.door]
  const m = (t - tr.arrive) / MIN
  const out = door.out // -1: the yard is at -y
  const dockY = door.y + out * 0.35
  const roadY = door.y + out * Math.abs(ROAD_Y)
  const away = out * Math.PI / 2 // cab faces away from the building when docked
  const base = { visible: true, docked: false, colour: tr.colour, kind: tr.kind, loadFrac: tr.kind === 'inbound' ? 1 : 0 }
  if (m < 0 || m > TRUCK_TOTAL) return { ...base, visible: false, x: 0, y: 0, h: 0 }
  let s = m
  const lerp = (a: number, b: number, u: number) => a + (b - a) * Math.min(1, Math.max(0, u))
  const ease = (u: number) => u * u * (3 - 2 * u)
  if (s < TRUCK.road) return { ...base, x: lerp(door.x - 90, door.x - 4, ease(s / TRUCK.road)), y: roadY, h: 0 }
  s -= TRUCK.road
  if (s < TRUCK.pivot) return { ...base, x: lerp(door.x - 4, door.x, s / TRUCK.pivot), y: roadY, h: lerp(0, away, ease(s / TRUCK.pivot)) }
  s -= TRUCK.pivot
  if (s < TRUCK.back) return { ...base, x: door.x, y: lerp(roadY, dockY, ease(s / TRUCK.back)), h: away }
  s -= TRUCK.back
  if (s < TRUCK.dockOut) {
    const u = s / TRUCK.dockOut
    return { ...base, x: door.x, y: dockY, h: away, docked: true, loadFrac: tr.kind === 'inbound' ? 1 - u : u }
  }
  s -= TRUCK.dockOut
  if (s < TRUCK.pull) return { ...base, x: door.x, y: lerp(dockY, roadY, ease(s / TRUCK.pull)), h: away, loadFrac: tr.kind === 'inbound' ? 0 : 1 }
  s -= TRUCK.pull
  if (s < TRUCK.pivot2) return { ...base, x: lerp(door.x, door.x + 4, s / TRUCK.pivot2), y: roadY, h: lerp(away, 0, ease(s / TRUCK.pivot2)) }
  s -= TRUCK.pivot2
  return { ...base, x: lerp(door.x + 4, door.x + 110, ease(s / TRUCK.leave)), y: roadY, h: 0, loadFrac: tr.kind === 'inbound' ? 0 : 1 }
}

export type ForkliftPose = { x: number; y: number; h: number; z: number; load: boolean; task: Task | null }

export function forkliftPose(p: OpsPlan, day: DayPlan, f: number, t: number): ForkliftPose {
  const mine = day.tasks.filter((k) => k.forklift === f)
  let last: Task | null = null
  for (const k of mine) {
    if (t < k.t0) break
    last = k
    if (t <= k.t1) {
      const ks = k.keys
      if (t <= ks[0].t) return { x: ks[0].x, y: ks[0].y, h: ks[0].h, z: ks[0].z, load: ks[0].load, task: k }
      for (let i = 1; i < ks.length; i++) {
        if (t <= ks[i].t) {
          const a = ks[i - 1], b = ks[i]
          const u = (t - a.t) / Math.max(1, b.t - a.t)
          let dh = b.h - a.h
          while (dh > Math.PI) dh -= 2 * Math.PI
          while (dh < -Math.PI) dh += 2 * Math.PI
          return { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u, h: a.h + dh * Math.min(1, u * 3), z: a.z + (b.z - a.z) * u, load: a.load, task: k }
        }
      }
    }
  }
  if (last) { const e = last.keys[last.keys.length - 1]; return { x: e.x, y: e.y, h: e.h, z: 0.1, load: false, task: null } }
  const [x, y] = p.homes[f]
  return { x, y, h: 0, z: 0.1, load: false, task: null }
}

/** slots holding a pallet the simulation put there (on top of what the scan saw) */
export function simFilled(day: DayPlan, t: number): number[] {
  return day.filled.filter((f) => f.from <= t && t < f.to).map((f) => f.slot)
}

export type OpsStats = { trucksDocked: number; trucksToday: number; palletsMoved: number; putaways: number; picks: number; doorsBusy: number; nextArrival: number | null }

export function opsStats(p: OpsPlan, day: DayPlan, t: number): OpsStats {
  const done = day.tasks.filter((k) => k.t1 <= t)
  const docked = day.trucks.filter((tr) => truckPose(p, tr, t).docked)
  const next = day.trucks.filter((tr) => tr.arrive > t).sort((a, b) => a.arrive - b.arrive)[0]
  return {
    trucksDocked: docked.length, trucksToday: day.trucks.filter((tr) => tr.arrive <= t).length, palletsMoved: done.length,
    putaways: done.filter((k) => k.kind === 'putaway').length, picks: done.filter((k) => k.kind === 'pick').length,
    doorsBusy: new Set(docked.map((d) => d.door)).size, nextArrival: next ? next.arrive : null,
  }
}

/** The plan with the engine's day: its fleet, each forklift starting where its first task does. */
export function withEngine(p: OpsPlan, eng: EngineOpsDay): OpsPlan {
  const n = eng.kpis.forklifts
  const homes = Array.from({ length: n }, (_, f) => {
    const k = eng.tasks.find((x) => x.forklift === f)?.keys[0]
    return (k ? [k.x, k.y] : p.homes[f % p.homes.length]) as [number, number]
  })
  return { ...p, forklifts: n, homes, engine: eng }
}

/** The engine's day (ms from midnight, doors by id) on the local day starting at day0. */
export function engineDay(p: OpsPlan, eng: EngineOpsDay, day0: number): DayPlan {
  const door = new Map(p.doors.map((d, i) => [d.id, i]))
  return {
    day0,
    trucks: eng.trucks.filter((tr) => door.has(tr.door_id)).map((tr) => ({
      door: door.get(tr.door_id)!, arrive: day0 + tr.arrive, kind: tr.kind, pallets: tr.pallets, colour: tr.colour })),
    tasks: eng.tasks.map((x) => ({
      forklift: x.forklift, kind: x.kind, slot: x.slot, door: door.get(x.door_id) ?? -1, t0: day0 + x.t0, t1: day0 + x.t1,
      keys: x.keys.map((k) => ({ ...k, t: day0 + k.t })) })),
    filled: eng.filled.map((f) => ({ slot: f.slot, from: day0 + f.from, to: f.to === null ? Infinity : day0 + f.to })),
  }
}

const dayCache = new Map<string, DayPlan>()
const engineCache = new WeakMap<EngineOpsDay, Map<number, DayPlan>>()
/** the plan for the local day containing t (cached): the engine's when the plan has one */
export function dayOf(p: OpsPlan, t: number, key: string): DayPlan {
  const d = new Date(t)
  d.setHours(0, 0, 0, 0)
  const day0 = d.getTime()
  if (p.engine) {
    let m = engineCache.get(p.engine)
    if (!m) engineCache.set(p.engine, (m = new Map()))
    let plan = m.get(day0)
    if (!plan) {
      if (m.size > 3) m.clear()
      plan = engineDay(p, p.engine, day0)
      m.set(day0, plan)
    }
    return plan
  }
  const k = `${key}|${day0}`
  let plan = dayCache.get(k)
  if (!plan) {
    if (dayCache.size > 6) dayCache.clear()
    plan = planDay(p, day0)
    dayCache.set(k, plan)
  }
  return plan
}

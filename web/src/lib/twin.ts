/**
 * The operating digital twin: equipment and systems found in (or placed on) the scan, each with live readings,
 * status, a 24-hour history and alarms, plus the building KPIs. Inspired by NVIDIA Omniverse operations twins:
 * live data on the 3-D model, a timeline to replay the day, and the asset's real product data (Siemens, from the
 * Siemens MCP Server).
 *
 * Readings come from a deterministic simulator (repeatable, so replaying a time shows the same values) until a
 * live feed is connected: `TelemetryFeed` takes values pushed from a BMS / SCADA / MQTT bridge and they override
 * the simulated ones sensor by sensor.
 *
 * Positions are in the scene frame (metres, Z up); units shown are imperial.
 */
import type { SceneDoc, SceneObject } from '../viewer/VoxelModel'

export type Status = 'ok' | 'warn' | 'alarm'

export type Sensor = {
  key: string
  label: string
  unit: string
  digits: number
  /** [low, high] outside which the status is warn / alarm */
  warn?: [number, number]
  alarm?: [number, number]
  /** simulated value at time t (ms since epoch) */
  gen: (t: number) => number
}

export type TwinAsset = {
  id: string
  name: string
  kind: 'electrical' | 'hvac' | 'fire' | 'lighting' | 'automation' | 'storage' | 'fleet' | 'plumbing'
  /** a vendor product the asset is (or would be): its article number links to the datasheet */
  vendor?: string
  product?: string
  article?: string
  /** scene objects that belong to this asset (coloured by its status) */
  objects: string[]
  /** scene frame (metres, Z up) */
  pos: [number, number, number]
  /** placed by the twin (not seen in the scan) */
  virtual?: boolean
  sensors: Sensor[]
  note?: string
}

export type Reading = { value: number; status: Status }
export type AssetState = { status: Status; readings: Record<string, Reading> }
export type TwinEvent = { t: number; asset: string; sensor: string; status: Status; value: number; text: string }

const HOUR = 3600_000
const DAY = 24 * HOUR

/** 0..1 repeatable noise */
function hash(n: number): number {
  let x = Math.imul(n | 0, 0x9e3779b1) ^ 0x85ebca6b
  x = Math.imul(x ^ (x >>> 15), 0x2c1b3c6d)
  x = Math.imul(x ^ (x >>> 12), 0x297a2d39)
  return ((x ^ (x >>> 15)) >>> 0) / 4294967296
}
/** smooth noise in -1..1 over minutes */
function wobble(t: number, seed: number, periodMin = 7): number {
  const u = t / (periodMin * 60_000)
  const i = Math.floor(u), f = u - i
  const a = hash(i * 131 + seed) * 2 - 1, b = hash((i + 1) * 131 + seed) * 2 - 1
  const s = f * f * (3 - 2 * f)
  return a + (b - a) * s
}
/** hour of the day (local time), fractional */
const hourOf = (t: number) => { const d = new Date(t); return d.getHours() + d.getMinutes() / 60 + d.getSeconds() / 3600 }
/** 0 at night, 1 in working hours (6 am - 6 pm) with ramps */
function shift(t: number): number {
  const h = hourOf(t)
  return Math.max(0, Math.min(1, (h - 5.5) / 1, (18.5 - h) / 1))
}
/** a bump between hours a and b of every day (0..1) */
function window(t: number, a: number, b: number): number {
  const h = hourOf(t)
  if (h < a || h > b) return 0
  const m = (a + b) / 2, w = (b - a) / 2
  return Math.max(0, 1 - Math.abs(h - m) / w)
}

function statusOf(s: Sensor, v: number): Status {
  if (s.alarm && (v < s.alarm[0] || v > s.alarm[1])) return 'alarm'
  if (s.warn && (v < s.warn[0] || v > s.warn[1])) return 'warn'
  return 'ok'
}
const worst = (a: Status, b: Status): Status => (a === 'alarm' || b === 'alarm' ? 'alarm' : a === 'warn' || b === 'warn' ? 'warn' : 'ok')

const centroid = (objs: SceneObject[]): [number, number, number] => {
  if (!objs.length) return [0, 0, 0]
  const c = [0, 0, 0]
  for (const o of objs) for (let k = 0; k < 3; k++) c[k] += (o.centroid?.[k] ?? 0) / objs.length
  return c as [number, number, number]
}

/**
 * Build the twin's assets from a scene graph: the systems and equipment the scan found, plus the equipment that
 * runs them (switchboard, controllers, fire panel), placed near the entrance when the scan does not show it.
 */
export function buildTwin(doc: SceneDoc): TwinAsset[] {
  const objs = doc.objects
  const byClass = (c: string) => objs.filter((o) => o.class === c)
  const env = (doc.envelope ?? {}) as { footprint?: [number, number]; ceiling_z?: number; floor_z?: number; floor_area?: number }
  const [fx, fy] = env.footprint ?? [20, 20]
  const floorZ = env.floor_z ?? 0
  const ceil = env.ceiling_z ?? floorZ + 4
  const systems = doc.systems ?? []
  const sysOf = (type: string) => systems.filter((s) => s.type === type)
  const ids = (list: { elements: string[] }[]) => list.flatMap((s) => s.elements)
  const doors = (doc.doors as { center: [number, number] }[] | undefined) ?? []
  const entry = doors[0]?.center ?? [fx * 0.2, 0.3]
  const area = env.floor_area ?? fx * fy
  const assets: TwinAsset[] = []

  // --- electrical service: main switchboard with a power meter and a 250 A main
  const elec = ids(sysOf('electrical'))
  const lights = byClass('light')
  const lightKw = Math.max(1.5, lights.length * 0.25)
  const baseKw = 6 + area * 0.004
  const loadKw = (t: number) => baseKw + lightKw * shift(t) + 6.5 * shift(t) * (0.75 + 0.25 * wobble(t, 11)) + 1.2 * wobble(t, 12, 3)
  assets.push({
    id: 'MSB-1', name: 'Main switchboard MSB-1', kind: 'electrical', vendor: 'Siemens',
    product: 'SENTRON PAC3220 power monitoring device (meter)', article: '7KM3220-0BA01-1DA0',
    objects: elec, pos: [Math.max(0.6, entry[0] - 4), 0.5, floorZ + 1.6], virtual: true,
    note: 'Main disconnect: SENTRON 3VA5 250 A molded case switch (3VA5225-0BB31-0AA0)',
    sensors: [
      { key: 'kw', label: 'Demand', unit: 'kW', digits: 1, warn: [0, baseKw + lightKw + 9], alarm: [0, baseKw + lightKw + 12], gen: loadKw },
      { key: 'amps', label: 'Current (avg phase)', unit: 'A', digits: 0, warn: [0, 200], alarm: [0, 225], gen: (t) => (loadKw(t) * 1000) / (Math.sqrt(3) * 480 * 0.93) },
      { key: 'volts', label: 'Voltage L-L', unit: 'V', digits: 0, warn: [456, 504], alarm: [440, 520], gen: (t) => 480 + 4 * wobble(t, 13, 11) - 3 * shift(t) },
      { key: 'pf', label: 'Power factor', unit: '', digits: 2, warn: [0.85, 1], alarm: [0.8, 1], gen: (t) => 0.94 - 0.03 * shift(t) + 0.01 * wobble(t, 14) },
    ],
  })

  // --- HVAC: air handler with a variable-speed fan drive, feeding the supply / return ducts found in the scan
  const supply = ids(sysOf('hvac_supply')), ret = ids(sysOf('hvac_return'))
  const diffusers = byClass('diffuser')
  if (supply.length || ret.length || diffusers.length || byClass('duct').length) {
    const ductObjs = objs.filter((o) => supply.includes(o.id))
    const ahuPos = ductObjs.length ? centroid(ductObjs.slice(0, 1)) : [fx - 2, fy - 2, ceil - 0.6] as [number, number, number]
    const hz = (t: number) => 30 + 24 * shift(t) + 2 * wobble(t, 21)
    assets.push({
      id: 'AHU-1', name: 'Air handler AHU-1 (supply fan)', kind: 'hvac', vendor: 'Siemens',
      product: 'SINAMICS G120X 7.5 kW (10 hp) variable-speed drive', article: '6SL3200-0AE74-0AA0',
      objects: [...supply, ...ret, ...diffusers.map((d) => d.id)], pos: ahuPos,
      note: 'Fan bearing vibration rises every afternoon (about 2 to 3 pm): a predictive-maintenance flag.',
      sensors: [
        { key: 'hz', label: 'Fan speed', unit: 'Hz', digits: 1, warn: [20, 58], alarm: [10, 60], gen: hz },
        { key: 'cfm', label: 'Supply airflow', unit: 'CFM', digits: 0, warn: [2500, 12000], gen: (t) => hz(t) * 160 },
        { key: 'sat', label: 'Supply air temp', unit: '°F', digits: 1, warn: [52, 62], alarm: [48, 68], gen: (t) => 55 + 1.5 * wobble(t, 22, 13) + 2 * window(t, 13, 16) },
        { key: 'vib', label: 'Fan vibration', unit: 'in/s', digits: 2, warn: [0, 0.18], alarm: [0, 0.28], gen: (t) => 0.07 + 0.015 * wobble(t, 23, 2) + 0.25 * window(t, 13.8, 15.4) },
        { key: 'kw', label: 'Drive power', unit: 'kW', digits: 1, gen: (t) => 7.5 * Math.pow(hz(t) / 60, 3) },
      ],
    })
  }

  // --- zone climate
  if (area > 0) {
    assets.push({
      id: 'ZONE-1', name: 'Warehouse zone climate', kind: 'hvac', objects: [], pos: [fx / 2, fy / 2, floorZ + 1.8],
      sensors: [
        { key: 'temp', label: 'Zone temperature', unit: '°F', digits: 1, warn: [62, 80], alarm: [55, 86], gen: (t) => 68 + 4 * shift(t) + 1.2 * wobble(t, 31, 17) + 3.5 * window(t, 13, 16) },
        { key: 'rh', label: 'Humidity', unit: '% RH', digits: 0, warn: [25, 60], alarm: [15, 70], gen: (t) => 45 + 6 * wobble(t, 32, 23) },
        { key: 'co2', label: 'CO₂', unit: 'ppm', digits: 0, warn: [0, 1000], alarm: [0, 1400], gen: (t) => 480 + 380 * shift(t) + 60 * wobble(t, 33, 9) },
      ],
    })
  }

  // --- lighting, scheduled by the building controller
  if (lights.length) {
    const lt = sysOf('lighting')
    assets.push({
      id: 'BAS-1', name: 'Building controller BAS-1 (lighting + HVAC schedules)', kind: 'lighting', vendor: 'Siemens',
      product: 'Desigo PXC7.E400L automation station (BACnet/IP, BACnet/SC)', article: 'S55375-C105',
      objects: ids(lt).length ? ids(lt) : lights.map((l) => l.id), pos: [Math.max(0.6, entry[0] - 6), 0.5, floorZ + 1.6], virtual: true,
      sensors: [
        { key: 'lux', label: 'Light level (floor)', unit: 'fc', digits: 0, gen: (t) => 5 + 40 * shift(t) + 2 * wobble(t, 41) },
        { key: 'kw', label: 'Lighting power', unit: 'kW', digits: 1, gen: (t) => 0.3 + lightKw * shift(t) },
        { key: 'on', label: 'Fixtures on', unit: `of ${lights.length}`, digits: 0, gen: (t) => Math.round(lights.length * (0.1 + 0.9 * shift(t))) },
      ],
    })
  }

  // --- fire protection: the sprinkler system found in the scan and its fire alarm panel
  const fp = sysOf('fire_protection')
  if (fp.length || byClass('sprinkler').length) {
    const heads = byClass('sprinkler').length
    assets.push({
      id: 'FACP-1', name: 'Fire alarm panel + sprinkler riser', kind: 'fire', vendor: 'Siemens',
      product: 'Cerberus PRO FC724 fire control panel (4-loop, cloud gateway)', article: 'S54400-C38-A1',
      objects: ids(fp).length ? ids(fp) : byClass('sprinkler').map((s) => s.id),
      pos: [(doors[1]?.center ?? entry)[0] + 2.2, 0.5, floorZ + 1.6], virtual: true,
      note: heads ? `${heads} sprinkler heads found in the scan.` : undefined,
      sensors: [
        { key: 'psi', label: 'Riser pressure', unit: 'psi', digits: 0, warn: [55, 175], alarm: [40, 175], gen: (t) => 92 + 3 * wobble(t, 51, 29) - 42 * window(t, 3.0, 3.4) },
        { key: 'faults', label: 'Panel troubles', unit: '', digits: 0, warn: [0, 0.5], gen: (t) => (window(t, 3.0, 3.4) > 0 ? 1 : 0) },
      ],
    })
  }

  // --- storage: real rack utilisation from the scan's slot detection
  for (const r of byClass('rack')) {
    const info = (r as SceneObject & { rack?: { slots_total?: number; slots_occupied?: number; utilization?: number; bays?: number; levels?: number } }).rack
    if (!info) continue
    const util = (info.utilization ?? 0) * 100
    const loads = objs.filter((o) => (o as SceneObject & { storage?: { host?: string } }).storage?.host === r.id).map((o) => o.id)
    assets.push({
      id: `${r.id}-STOR`, name: `Rack ${r.id}: ${info.bays ?? '?'} bays × ${info.levels ?? '?'} levels`, kind: 'storage',
      objects: [r.id, ...loads], pos: centroid([r]),
      note: `${info.slots_occupied ?? '?'} of ${info.slots_total ?? '?'} pallet positions occupied (from the scan).`,
      sensors: [
        { key: 'util', label: 'Utilization', unit: '%', digits: 0, warn: [0, 85], alarm: [0, 95], gen: () => util },
        { key: 'free', label: 'Free positions', unit: '', digits: 0, gen: () => (info.slots_total ?? 0) - (info.slots_occupied ?? 0) },
      ],
    })
  }

  // --- material handling: forklifts found in the scan
  byClass('forklift').forEach((f, k) => {
    assets.push({
      id: `${f.id}-FLEET`, name: `Forklift ${f.id}`, kind: 'fleet', objects: [f.id], pos: centroid([f]),
      sensors: [
        {
          key: 'batt', label: 'Battery', unit: '%', digits: 0, warn: [25, 100], alarm: [12, 100],
          // drains through the shift, charges overnight; the second truck runs low late in the day
          gen: (t) => { const h = hourOf(t); const used = Math.max(0, Math.min(1, (h - 6) / 12)) * (k === 1 ? 95 : 55); return h >= 6 && h <= 19 ? 100 - used : Math.min(100, 40 + (h < 6 ? h + 5 : h - 19) * 12) },
        },
        { key: 'mph', label: 'Speed', unit: 'mph', digits: 1, warn: [0, 6], alarm: [0, 8], gen: (t) => Math.max(0, shift(t) * (3 + 3 * wobble(t, 61 + k, 1))) },
      ],
    })
  })

  // --- automation: dock doors and conveyor PLC
  if (doors.length) {
    assets.push({
      id: 'PLC-1', name: `Dock automation PLC-1 (${doors.length} dock doors)`, kind: 'automation', vendor: 'Siemens',
      product: 'SIMATIC S7-1500 CPU 1513-1 PN', article: '6ES7513-1AM03-0AB0',
      objects: [], pos: [(doors[doors.length - 1].center)[0] + 2.2, 0.5, floorZ + 1.6], virtual: true,
      sensors: [
        { key: 'cycle', label: 'Scan cycle', unit: 'ms', digits: 1, warn: [0, 12], alarm: [0, 20], gen: (t) => 4 + 1.5 * shift(t) + 0.6 * wobble(t, 71, 1) },
        { key: 'cpu', label: 'CPU load', unit: '%', digits: 0, warn: [0, 80], alarm: [0, 92], gen: (t) => 22 + 18 * shift(t) + 5 * wobble(t, 72, 2) },
        { key: 'open', label: 'Dock doors open', unit: `of ${doors.length}`, digits: 0, gen: (t) => Math.round(doors.length * shift(t) * (0.5 + 0.5 * Math.max(0, wobble(t, 73, 20)))) },
      ],
    })
  }
  return assets
}

/** values pushed from a live source (BMS, SCADA, MQTT bridge): `${asset}.${sensor}` -> latest value */
export class TelemetryFeed {
  readonly values = new Map<string, { t: number; v: number }>()
  push(asset: string, sensor: string, value: number, t = Date.now()): void { this.values.set(`${asset}.${sensor}`, { t, v: value }) }
  /** a live value fresher than 5 minutes, else null */
  get(asset: string, sensor: string, t: number): number | null {
    const x = this.values.get(`${asset}.${sensor}`)
    return x && Math.abs(t - x.t) < 5 * 60_000 ? x.v : null
  }
}

export function readAsset(a: TwinAsset, t: number, feed?: TelemetryFeed): AssetState {
  let status: Status = 'ok'
  const readings: Record<string, Reading> = {}
  for (const s of a.sensors) {
    const v = feed?.get(a.id, s.key, t) ?? s.gen(t)
    const st = statusOf(s, v)
    readings[s.key] = { value: v, status: st }
    status = worst(status, st)
  }
  return { status, readings }
}

export function history(s: Sensor, t1: number, span = DAY, n = 96): number[] {
  const out: number[] = []
  for (let i = 0; i < n; i++) out.push(s.gen(t1 - span + (span * i) / (n - 1)))
  return out
}

/** status changes of every sensor over [t0, t1], sampled every 5 minutes */
export function events(assets: TwinAsset[], t0: number, t1: number): TwinEvent[] {
  const out: TwinEvent[] = []
  const step = 5 * 60_000
  for (const a of assets) {
    for (const s of a.sensors) {
      if (!s.warn && !s.alarm) continue
      let prev: Status = 'ok'
      for (let t = t0 - (t0 % step); t <= t1; t += step) {
        const v = s.gen(t)
        const st = statusOf(s, v)
        if (st !== prev && st !== 'ok') {
          out.push({ t, asset: a.id, sensor: s.key, status: st, value: v, text: `${a.name}: ${s.label} ${fmt(v, s)}` })
        }
        prev = st
      }
    }
  }
  return out.sort((x, y) => y.t - x.t)
}

export function fmt(v: number, s: Pick<Sensor, 'digits' | 'unit'>): string {
  const n = v.toLocaleString(undefined, { minimumFractionDigits: s.digits, maximumFractionDigits: s.digits })
  if (!s.unit) return n
  return s.unit === '%' || s.unit === '°F' ? `${n}${s.unit}` : `${n} ${s.unit}`
}

export type Kpis = { kw: number; kwhToday: number; tempF: number; alarms: number; warnings: number; storage: number; cfm: number }

export function kpis(assets: TwinAsset[], states: Record<string, AssetState>, t: number): Kpis {
  const msb = assets.find((a) => a.id === 'MSB-1')
  const day0 = new Date(t)
  day0.setHours(0, 0, 0, 0)
  let kwh = 0
  if (msb) {
    const s = msb.sensors[0]
    const step = 15 * 60_000
    for (let x = day0.getTime(); x < t; x += step) kwh += (s.gen(x) * Math.min(step, t - x)) / HOUR
  }
  const racks = assets.filter((a) => a.kind === 'storage')
  const vals = Object.values(states)
  return {
    kw: msb ? states[msb.id]?.readings.kw?.value ?? 0 : 0,
    kwhToday: kwh,
    tempF: states['ZONE-1']?.readings.temp?.value ?? NaN,
    alarms: vals.filter((s) => s.status === 'alarm').length,
    warnings: vals.filter((s) => s.status === 'warn').length,
    storage: racks.length ? racks.reduce((sum, r) => sum + (states[r.id]?.readings.util?.value ?? 0), 0) / racks.length : NaN,
    cfm: states['AHU-1']?.readings.cfm?.value ?? NaN,
  }
}

export const STATUS_COLOUR: Record<Status, string> = { ok: '#2fbf71', warn: '#f2ad4c', alarm: '#e5484d' }
export const KIND_LABEL: Record<TwinAsset['kind'], string> = {
  electrical: 'Electrical', hvac: 'HVAC', fire: 'Fire & life safety', lighting: 'Lighting', automation: 'Automation',
  storage: 'Storage', fleet: 'Material handling', plumbing: 'Plumbing',
}
export { DAY, HOUR }

/**
 * Automated clash detection on the scene graph (imperial: x, y on the plan in feet, z in feet above the
 * floor), after Navisworks Clash Detective: named tests between two selections, hard clashes (penetration
 * beyond a tolerance) and clearance clashes (closer than a required gap), each clash keeping its status
 * across runs (new, active, reviewed, approved, resolved).
 *
 * Fast enough to run on every change: a sweep-and-prune broad phase on x over the bounding boxes, the
 * exact box-box gap or penetration as the narrow phase, and an optional voxel check (`confirm`) that the
 * two objects really meet in the scan, so a bounding box that only wraps empty space is not reported.
 * Expected contacts are left out: a hanger and what it holds, a head and its pipe, connected runs of one
 * system, a pallet in its rack.
 */

export type Box = { min: number[]; max: number[] }
export type ObjFt = {
  id: string; class: string; bbox_min: number[]; bbox_max: number[]
  mep?: { system?: string; system_type?: string; connects_to?: string[]; holds?: string[]; supported_by?: string[]; bottom_elev_ft?: number; deflector_elev_ft?: number; size?: string }
  /** a load's holder: a rack slot or a floor pallet */
  storage?: { kind: string; host: string }
}
export type SceneFt = {
  objects: ObjFt[]
  aisles?: { id: string; x_range: number[]; y_range: number[]; width: number }[]
  doors?: { id: string; center: number[]; width: number; height?: number }[]
  relations?: { s: string; p: string; o: string }[]
  envelope?: { footprint?: number[] }
}

export type TestKind = 'hard' | 'clearance'
export type ClashTest = {
  id: string
  name: string
  kind: TestKind
  /** what it looks for, in one line (shown in the panel, given to Claude) */
  about: string
  on: boolean
  /** hard: penetration allowed before it counts (in); clearance: the required gap (in) or height (ft) */
  value: number
  unit: 'in' | 'ft'
}

export type Status = 'new' | 'active' | 'reviewed' | 'approved' | 'resolved'
export type Clash = {
  id: string
  test: string
  a: string
  b: string
  kind: TestKind
  /** hard: penetration depth (in, positive); clearance: the gap there is (in) */
  amount_in: number
  /** where to look (ft) */
  at: number[]
  /** the region the two share or the gap between them (ft) */
  box: Box
  status: Status
  /** found by the voxels too ('voxels'), or by the boxes only ('boxes') */
  verified: 'voxels' | 'boxes'
  severity: number
  note?: string
  /** short words for the list: "M140 duct ↔ R2 rack" */
  label: string
  /** what it means, in one sentence */
  why: string
}

export const DEFAULT_TESTS: ClashTest[] = [
  { id: 'mep-structure', name: 'MEP vs structure and racks', kind: 'hard', on: true, value: 0.5, unit: 'in',
    about: 'Pipes, ducts, trays, conduit, lights and heads passing through columns, walls or racks.' },
  { id: 'mep-mep', name: 'MEP vs MEP between systems', kind: 'hard', on: true, value: 0.5, unit: 'in',
    about: 'Elements of different systems occupying the same space (connected runs of one system are expected).' },
  { id: 'sprinkler-storage', name: 'Sprinkler clearance to storage', kind: 'clearance', on: true, value: 18, unit: 'in',
    about: 'Storage under a sprinkler head closer than the required clearance below its deflector (NFPA 13: 18 in for standard spray heads).' },
  { id: 'over-racks', name: 'Clearance over rack tops', kind: 'clearance', on: true, value: 12, unit: 'in',
    about: 'MEP directly over a rack closer than this to its top: no room to lift the top pallet off.' },
  { id: 'aisle-headroom', name: 'Aisle headroom for lift trucks', kind: 'clearance', on: true, value: 22, unit: 'ft',
    about: 'MEP hanging over an aisle lower than the lift-truck mast and load need.' },
  { id: 'aisle-egress', name: 'Aisles and doors kept clear', kind: 'clearance', on: true, value: 4, unit: 'ft',
    about: 'Pallets, loads or equipment standing in an aisle, or within this distance in front of a door.' },
]

const MEP = new Set(['pipe', 'duct', 'cable_tray', 'conduit', 'light', 'sprinkler', 'diffuser', 'mep', 'fitting'])
const STRUCT = new Set(['column', 'wall', 'partition', 'rack'])
const STORAGE = new Set(['rack', 'pallet', 'load'])
const LOOSE = new Set(['pallet', 'load', 'equipment', 'object', 'furniture', 'unclassified'])
const nice = (c: string) => c.replace(/_/g, ' ')

/** Gap between two boxes per axis (negative = overlap on that axis). */
function axisGaps(a: Box, b: Box): number[] {
  return [0, 1, 2].map((k) => Math.max(a.min[k] - b.max[k], b.min[k] - a.max[k]))
}
function intersect(a: Box, b: Box): Box {
  return { min: [0, 1, 2].map((k) => Math.max(a.min[k], b.min[k])), max: [0, 1, 2].map((k) => Math.min(a.max[k], b.max[k])) }
}
/** the space between two boxes that do not touch (each axis: the overlap, or the gap) */
function gapBox(a: Box, b: Box): Box {
  const lo: number[] = [], hi: number[] = []
  for (let k = 0; k < 3; k++) {
    const l = Math.max(a.min[k], b.min[k]), h = Math.min(a.max[k], b.max[k])
    lo.push(Math.min(l, h)); hi.push(Math.max(l, h))
  }
  return { min: lo, max: hi }
}
const centre = (b: Box) => [0, 1, 2].map((k) => (b.min[k] + b.max[k]) / 2)
const boxOf = (o: ObjFt): Box => ({ min: o.bbox_min, max: o.bbox_max })

/**
 * Pairs whose boxes come within `margin` ft of each other: sort by min x, sweep, keep the ones still open.
 * O(n log n + k) instead of O(n²).
 */
export function broadPhase(A: ObjFt[], B: ObjFt[], margin: number, same: boolean, zMargin = margin): [ObjFt, ObjFt][] {
  type E = { o: ObjFt; side: 0 | 1 }
  const ev: E[] = [...A.map((o) => ({ o, side: 0 as const })), ...(same ? [] : B.map((o) => ({ o, side: 1 as const })))]
  ev.sort((p, q) => p.o.bbox_min[0] - q.o.bbox_min[0])
  const open: E[] = []
  const out: [ObjFt, ObjFt][] = []
  for (const e of ev) {
    const x = e.o.bbox_min[0] - margin
    for (let i = open.length - 1; i >= 0; i--) if (open[i].o.bbox_max[0] < x) open.splice(i, 1)
    for (const f of open) {
      if (!same && f.side === e.side) continue
      const g = axisGaps(boxOf(e.o), boxOf(f.o))
      if (g[1] <= margin && g[2] <= zMargin) out.push(same || f.side === 0 ? [f.o, e.o] : [e.o, f.o])
    }
    open.push(e)
  }
  return out
}

export type RunOpts = {
  tests: ClashTest[]
  /** voxel check: how many cells of the scan where a and b meet inside `box` (ft); null when not available */
  confirm?: (a: string, b: string, box: Box) => number | null
  /** the previous run, for status (new / active / resolved) and kept notes */
  previous?: Clash[]
}

/** the nearest the model comes to failing a test, even when it passes: "closest: M228 is 1′ 4″ from R2" */
export type Closest = { a: string; b: string; text: string; margin_in: number }
export type RunResult = { clashes: Clash[]; ms: number; pairsChecked: number; perTest: Record<string, { found: number; new: number; resolved: number; closest?: Closest }> }

export function runClashTests(S: SceneFt, opts: RunOpts): RunResult {
  const t0 = performance.now()
  const objs = S.objects
  const byId = new Map(objs.map((o) => [o.id, o]))
  // expected contacts: hangers and what they hold, heads on their pipes, connected runs, stated relations
  const linked = new Set<string>()
  const link = (a: string, b: string) => { linked.add(`${a}|${b}`); linked.add(`${b}|${a}`) }
  for (const o of objs) for (const k of ['connects_to', 'holds', 'supported_by'] as const) for (const x of o.mep?.[k] ?? []) link(o.id, x)
  for (const r of S.relations ?? []) if (['connects_to', 'holds', 'supported_by', 'on', 'in'].includes(r.p)) link(r.s, r.o)
  const sys = (o: ObjFt) => o.mep?.system ?? null
  const cls = (pred: (o: ObjFt) => boolean) => objs.filter(pred)

  const found: Omit<Clash, 'id' | 'status' | 'severity'>[] = []
  let pairs = 0
  const lbl = (o: ObjFt) => `${o.id} ${nice(o.class)}`
  const closest: Record<string, Closest> = {}
  /** margin_in: how far from failing (positive = passes by that much) */
  const near = (test: string, a: string, b: string, margin_in: number, text: string) => {
    if (!closest[test] || margin_in < closest[test].margin_in) closest[test] = { a, b, margin_in, text }
  }

  for (const t of opts.tests) {
    if (!t.on) continue
    const tolFt = t.unit === 'in' ? t.value / 12 : t.value
    if (t.id === 'mep-structure' || t.id === 'mep-mep') {
      const A = cls((o) => MEP.has(o.class))
      const same = t.id === 'mep-mep'
      const B = same ? A : cls((o) => STRUCT.has(o.class))
      // a negative setting asks for a gap: catch pairs that come that close
      for (const [a, b] of broadPhase(A, B, Math.max(3, -tolFt), same)) {
        pairs++
        if (linked.has(`${a.id}|${b.id}`)) continue
        if (same && sys(a) && sys(a) === sys(b)) continue
        const g = axisGaps(boxOf(a), boxOf(b))
        const pen = -Math.max(...g) // all axes overlap: the smallest overlap is how far one is in the other
        near(t.id, a.id, b.id, (tolFt - pen) * 12, pen > 0 ? `${a.id} runs ${fmtIn(pen * 12)} into ${b.id}` : `${a.id} is ${fmtIn(-pen * 12)} from ${b.id}`)
        if (pen <= tolFt) continue
        const box = pen > 0 ? intersect(boxOf(a), boxOf(b)) : gapBox(boxOf(a), boxOf(b))
        const cells = opts.confirm?.(a.id, b.id, box) ?? null
        if (cells === 0 && pen > 0) continue // the boxes overlap but the scan does not: no clash
        found.push({ test: t.id, a: a.id, b: b.id, kind: 'hard', amount_in: pen * 12, at: centre(box), box, verified: cells ? 'voxels' : 'boxes',
          label: `${lbl(a)} ↔ ${lbl(b)}`, why: pen > 0 ? `${a.id} runs ${fmtIn(pen * 12)} into ${b.id}.` : `${a.id} is ${fmtIn(-pen * 12)} from ${b.id}; ${fmtIn(-t.value)} clearance required.` })
      }
    } else if (t.id === 'sprinkler-storage' || t.id === 'over-racks') {
      const heads = t.id === 'sprinkler-storage'
      const A = cls((o) => (heads ? o.class === 'sprinkler' : MEP.has(o.class) && o.class !== 'sprinkler'))
      const B = cls((o) => (heads ? STORAGE.has(o.class) : o.class === 'rack'))
      // over it in plan, at any height
      for (const [a, b] of broadPhase(A, B, 0, false, Infinity)) {
        pairs++
        const g = axisGaps(boxOf(a), boxOf(b))
        if (g[0] > 0 || g[1] > 0) continue // not over it in plan
        const under = heads ? a.mep?.deflector_elev_ft ?? a.bbox_min[2] : a.mep?.bottom_elev_ft ?? a.bbox_min[2]
        const gap = under - b.bbox_max[2]
        if (gap >= -0.01) near(t.id, a.id, b.id, (gap - tolFt) * 12, `${fmtIn(gap * 12)} from ${a.id} down to the top of ${b.id}`)
        if (gap < -0.01 || gap >= tolFt) continue // below the top is a hard clash, not this test
        const box = { min: [Math.max(a.bbox_min[0], b.bbox_min[0]), Math.max(a.bbox_min[1], b.bbox_min[1]), b.bbox_max[2]], max: [Math.min(a.bbox_max[0], b.bbox_max[0]), Math.min(a.bbox_max[1], b.bbox_max[1]), under] }
        found.push({ test: t.id, a: a.id, b: b.id, kind: 'clearance', amount_in: Math.max(0, gap * 12), at: centre(box), box, verified: 'boxes',
          label: `${lbl(a)} ↔ ${lbl(b)}`, why: `${fmtIn(gap * 12)} between ${a.id} and the top of ${b.id}; ${fmtIn(t.value)} required.` })
      }
    } else if (t.id === 'aisle-headroom') {
      const A = cls((o) => MEP.has(o.class))
      for (const ai of S.aisles ?? []) {
        const box: Box = { min: [ai.x_range[0], ai.y_range[0], 0], max: [ai.x_range[1], ai.y_range[1], tolFt] }
        for (const a of A) {
          pairs++
          const g = axisGaps(boxOf(a), box)
          if (g[0] > 0 || g[1] > 0) continue
          const low = a.mep?.bottom_elev_ft ?? a.bbox_min[2]
          near(t.id, a.id, ai.id, (low - tolFt) * 12, `${a.id} hangs ${fmtFtIn(low)} above aisle ${ai.id}`)
          if (low >= tolFt) continue
          const r = intersect(boxOf(a), { min: box.min, max: [box.max[0], box.max[1], 1e9] })
          found.push({ test: t.id, a: a.id, b: ai.id, kind: 'clearance', amount_in: low * 12, at: [ (r.min[0] + r.max[0]) / 2, (r.min[1] + r.max[1]) / 2, low ], box: r, verified: 'boxes',
            label: `${lbl(a)} over aisle ${ai.id}`, why: `${a.id} hangs ${fmtFtIn(low)} above the floor of aisle ${ai.id}; ${fmtFtIn(tolFt)} needed.` })
        }
      }
    } else if (t.id === 'aisle-egress') {
      const A = cls((o) => LOOSE.has(o.class))
      const zones: { id: string; box: Box; what: string }[] = (S.aisles ?? []).map((ai) => ({ id: ai.id, what: `aisle ${ai.id}`, box: { min: [ai.x_range[0], ai.y_range[0], 0], max: [ai.x_range[1], ai.y_range[1], 1e9] } }))
      const fp = S.envelope?.footprint ?? [0, 0]
      for (const d of S.doors ?? []) {
        // the strip of floor inside the door, `value` ft deep
        const [cx, cy] = d.center, hw = d.width / 2
        const onX = Math.abs(cy) < 3 || Math.abs(cy - fp[1]) < 3
        const inward = onX ? (cy < fp[1] / 2 ? 1 : -1) : (cx < fp[0] / 2 ? 1 : -1)
        const box: Box = onX
          ? { min: [cx - hw, Math.min(cy, cy + inward * tolFt), 0], max: [cx + hw, Math.max(cy, cy + inward * tolFt), 1e9] }
          : { min: [Math.min(cx, cx + inward * tolFt), cy - hw, 0], max: [Math.max(cx, cx + inward * tolFt), cy + hw, 1e9] }
        zones.push({ id: d.id, what: `door ${d.id}`, box })
      }
      for (const z of zones) for (const a of A) {
        pairs++
        const g = axisGaps(boxOf(a), z.box)
        // how far it reaches in: a load stored in a rack counts only when it overhangs the beam by 6 in
        const reach = Math.min(-g[0], -g[1])
        if (reach <= (a.storage?.kind === 'rack' ? 0.5 : 0.1)) continue
        const r = intersect(boxOf(a), z.box)
        found.push({ test: t.id, a: a.id, b: z.id, kind: 'clearance', amount_in: 0, at: centre(r), box: r, verified: 'boxes',
          label: `${lbl(a)} in ${z.what}`, why: a.storage?.kind === 'rack' ? `${a.id} overhangs ${fmtIn(reach * 12)} from ${a.storage.host} into ${z.what}.` : `${a.id} stands in ${z.what}${z.id.startsWith('D') ? ` (within ${fmtFtIn(tolFt)} of the opening)` : ''}.` })
      }
    }
  }

  // status across runs: same test and pair = the same clash
  const key = (c: { test: string; a: string; b: string }) => `${c.test}|${c.a}|${c.b}`
  const prev = new Map((opts.previous ?? []).filter((c) => c.status !== 'resolved').map((c) => [key(c), c]))
  const seen = new Set<string>()
  const clashes: Clash[] = found.map((c) => {
    const p = prev.get(key(c))
    seen.add(key(c))
    const status: Status = p ? (p.status === 'new' ? 'active' : p.status) : 'new'
    return { ...c, id: '', status, note: p?.note, severity: severityOf(c, byId) }
  })
  for (const [k, p] of prev) if (!seen.has(k)) clashes.push({ ...p, status: 'resolved' })
  clashes.sort((p, q) => Number(p.status === 'resolved') - Number(q.status === 'resolved') || q.severity - p.severity)
  // stable ids: keep a clash's id from the last run, number the new ones after the highest
  let n = Math.max(0, ...(opts.previous ?? []).map((c) => Number(c.id.slice(2)) || 0))
  for (const c of clashes) c.id = prev.get(key(c))?.id ?? (c.id || `CL${++n}`)
  const perTest: RunResult['perTest'] = {}
  for (const t of opts.tests) if (t.on) perTest[t.id] = { found: 0, new: 0, resolved: 0, closest: closest[t.id] }
  for (const c of clashes) {
    const pt = perTest[c.test]
    if (!pt) continue
    if (c.status === 'resolved') pt.resolved++
    else { pt.found++; if (c.status === 'new') pt.new++ }
  }
  return { clashes, ms: performance.now() - t0, pairsChecked: pairs, perTest }
}

/** 0-100: hard before clearance, deeper first, fire protection and egress weigh more. */
function severityOf(c: Omit<Clash, 'id' | 'status' | 'severity'>, byId: Map<string, ObjFt>): number {
  const a = byId.get(c.a)
  let s = c.kind === 'hard' ? 55 + Math.min(30, c.amount_in * 2) : 25
  if (c.test === 'sprinkler-storage' || a?.mep?.system_type === 'fire_protection') s += 12
  if (c.test === 'aisle-egress' && c.b.startsWith('D')) s += 15
  if (c.test === 'aisle-headroom') s += 10
  if (c.verified === 'voxels') s += 3
  return Math.round(Math.min(100, s))
}

export function fmtIn(inches: number): string {
  const v = Math.abs(inches)
  return v >= 12 ? fmtFtIn(v / 12) : `${Math.round(v * 2) / 2}″`
}
export function fmtFtIn(ft: number): string {
  let f = Math.floor(ft)
  let i = Math.round((ft - f) * 12)
  if (i === 12) { f++; i = 0 }
  return `${f}′ ${i}″`
}

/** A compact form for Claude: counts per test and the worst few, small enough for a tool result. */
export function clashSummary(r: RunResult, tests: ClashTest[], limit = 12) {
  const open = r.clashes.filter((c) => c.status !== 'resolved')
  return {
    ran_in_ms: Math.round(r.ms),
    pairs_checked: r.pairsChecked,
    tests: tests.filter((t) => t.on).map((t) => ({ id: t.id, name: t.name, kind: t.kind, setting: `${t.value} ${t.unit}`, open: r.perTest[t.id]?.found ?? 0, new: r.perTest[t.id]?.new ?? 0, resolved: r.perTest[t.id]?.resolved ?? 0, ...(r.perTest[t.id]?.closest ? { closest: r.perTest[t.id]!.closest!.text, margin_in: Math.round(r.perTest[t.id]!.closest!.margin_in) } : {}) })),
    open: open.length,
    worst: open.slice(0, limit).map(brief),
  }
}

export function brief(c: Clash) {
  return { id: c.id, test: c.test, a: c.a, b: c.b, status: c.status, severity: c.severity, [c.kind === 'hard' ? 'penetration_in' : 'gap_in']: Math.round(c.amount_in * 10) / 10, at_ft: c.at.map((v) => Math.round(v * 10) / 10), what: c.why, ...(c.note ? { note: c.note } : {}) }
}

export function toCSV(clashes: Clash[], tests: ClashTest[]): string {
  const name = new Map(tests.map((t) => [t.id, t.name]))
  const q = (s: string) => `"${String(s).replace(/"/g, '""')}"`
  const rows = [['Clash', 'Test', 'Status', 'Severity', 'Kind', 'Object A', 'Object B', 'Amount (in)', 'X (ft)', 'Y (ft)', 'Z (ft)', 'Checked by', 'Description', 'Note']]
  for (const c of clashes) rows.push([c.id, name.get(c.test) ?? c.test, c.status, String(c.severity), c.kind, c.a, c.b, (Math.round(c.amount_in * 10) / 10).toString(), ...c.at.map((v) => (Math.round(v * 10) / 10).toString()), c.verified, c.why, c.note ?? ''])
  return rows.map((r) => r.map(q).join(',')).join('\n') + '\n'
}

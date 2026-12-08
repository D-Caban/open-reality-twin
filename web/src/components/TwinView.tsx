/**
 * The live digital-twin overlay: building KPIs across the top, a 24-hour timeline to replay the day along the
 * bottom, and a drawer of systems and equipment with their readings, history, alarms and real product data
 * (Siemens datasheets from the Siemens MCP Server). Owns its clock, so the rest of the app does not re-render every
 * second; it reports status changes (for colouring the 3-D model) through `onStatus`.
 */
import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { siemensDatasheet, type OpsBottlenecks, type OpsKpis, type SiemensDatasheet } from '../lib/api'
import { feet, ftIn } from '../lib/units'
import type { OpsStats } from '../viewer/OpsSim'
import {
  DAY, events, fmt, history, kpis, KIND_LABEL, readAsset, STATUS_COLOUR,
  type AssetState, type Sensor, type Status, type TwinAsset, type TwinEvent,
} from '../lib/twin'

type Props = {
  assets: TwinAsset[]
  open: boolean
  onClose: () => void
  /** turn the live twin off */
  onExit: () => void
  onFocus: (a: TwinAsset) => void
  onStatus: (s: Record<string, Status>) => void
  selected: string | null
  onSelect: (id: string | null) => void
  /** the twin's clock, for animations: time, wall-clock reference and rate (0 paused, 1 live, 60 / 600 replay) */
  onClock?: (t: number, rate: number) => void
  /** where the drawer goes (the workspace's left dock); floating over the model without one */
  drawerHost?: HTMLElement | null
  /** warehouse operations simulation */
  ops?: {
    stats: (t: number) => OpsStats
    on: boolean
    setOn: (v: boolean) => void
    routes: boolean
    setRoutes: (v: boolean) => void
    schedule: (t: number) => string
    /** the engine's plan: optimized KPIs, the simple rules' KPIs, bottlenecks (null: the in-browser rules) */
    engine: { kpis: OpsKpis; compare: OpsKpis; bottlenecks: OpsBottlenecks } | null
    engineState: 'ready' | 'loading' | 'error' | 'off'
    engineError: string | null
    fleet: number
    setFleet: (n: number) => void
  } | null
}

const FLEETS = [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20]

/** The engine's simulated day: optimized against the simple rules, and where the day loses time. */
function OpsPlanner({ ops }: { ops: NonNullable<Props['ops']> }) {
  const e = ops.engine
  const fleets = FLEETS.includes(ops.fleet) ? FLEETS : [...FLEETS, ops.fleet].sort((a, b) => a - b)
  const pct = (x: number) => `${Math.round(x * 100)}%`
  return (
    <div className="ops-planner">
      <div className="row ops-planner-head">
        <span className="muted-note">
          {ops.engineState === 'ready' ? 'Planned by the engine: routes on the scanned floor, most urgent trailer first, nearest open slot.'
            : ops.engineState === 'loading' ? 'Planning the day on the scanned floor…'
            : ops.engineState === 'error' ? `In-browser rules (the engine could not plan: ${ops.engineError ?? 'error'}).`
            : 'In-browser rules. Start the engine for routes on the scanned floor and optimized dispatch.'}
        </span>
        {ops.engineState !== 'off' ? (
          <label className="ops-fleet">Forklifts{' '}
            <select value={ops.fleet} aria-label="Forklifts" onChange={(ev) => ops.setFleet(Number(ev.target.value))}>
              {fleets.map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
        ) : null}
      </div>
      {e ? (
        <>
          <table className="kg-table ops-compare">
            <thead><tr><th /><th>Optimized</th><th>Simple rules</th></tr></thead>
            <tbody>
              <tr><td>Pallets moved</td><td>{e.kpis.pallets_moved} / {e.kpis.pallets_planned}</td><td>{e.compare.pallets_moved}</td></tr>
              <tr><td title="trailers that left before these were moved">Late pallets</td><td>{e.kpis.missed_late}</td><td>{e.compare.missed_late}</td></tr>
              {e.kpis.missed_no_stock || e.compare.missed_no_stock ? (
                <tr><td title="outbound trailers ship what was put away that day">No stock to ship</td><td>{e.kpis.missed_no_stock}</td><td>{e.compare.missed_no_stock}</td></tr>
              ) : null}
              {e.kpis.missed_no_space || e.compare.missed_no_space ? (
                <tr><td title="inbound pallets with no empty rack slot left">No open slot</td><td>{e.kpis.missed_no_space}</td><td>{e.compare.missed_no_space}</td></tr>
              ) : null}
              <tr><td>Travel per pallet</td><td>{feet(e.kpis.travel_m_per_pallet)}</td><td>{feet(e.compare.travel_m_per_pallet)}</td></tr>
              <tr><td>Mean task</td><td>{e.kpis.mean_task_min} min</td><td>{e.compare.mean_task_min} min</td></tr>
              <tr><td>Fleet utilization</td><td>{pct(e.kpis.utilization)}</td><td>{pct(e.compare.utilization)}</td></tr>
            </tbody>
          </table>
          <dl className="facts ops-bottlenecks">
            {e.bottlenecks.aisle_meetings_s.length ? (
              <div><dt>Forklifts meet</dt><dd>{e.bottlenecks.aisle_meetings_s.slice(0, 3).map((x) => `${x.where} ${Math.round(x.seconds / 60)} min`).join(' · ')}</dd></div>
            ) : null}
            {e.bottlenecks.busiest_aisles_s.length ? (
              <div><dt>Busiest aisles</dt><dd>{e.bottlenecks.busiest_aisles_s.slice(0, 3).map((x) => `${x.aisle} ${(x.seconds / 3600).toFixed(1)} h`).join(' · ')}</dd></div>
            ) : null}
            {e.bottlenecks.doors_with_missed_pallets.length ? (
              <div><dt>Trailers leaving short</dt><dd>{e.bottlenecks.doors_with_missed_pallets.slice(0, 3).map((d) => `${d.door} (${d.pallets_missed})`).join(' · ')}</dd></div>
            ) : null}
            {e.bottlenecks.narrow_aisles.length ? (
              <div><dt>Narrow aisles</dt><dd>{e.bottlenecks.narrow_aisles.slice(0, 4).map((a) => `${a.aisle} ${ftIn(a.effective_width_m)}`).join(' · ')}</dd></div>
            ) : null}
            {e.bottlenecks.unreachable_racks.length ? (
              <div><dt>Racks out of reach</dt><dd>{e.bottlenecks.unreachable_racks.slice(0, 6).join(', ')}</dd></div>
            ) : null}
          </dl>
        </>
      ) : null}
    </div>
  )
}

const SPEEDS = [1, 60, 600]

function Spark({ s, t, w = 120, h = 28 }: { s: Sensor; t: number; w?: number; h?: number }) {
  const vals = useMemo(() => history(s, t, DAY, 72), [s, Math.floor(t / 300_000)]) // eslint-disable-line react-hooks/exhaustive-deps
  let lo = Math.min(...vals), hi = Math.max(...vals)
  if (s.warn) { lo = Math.min(lo, s.warn[0]); hi = Math.max(hi, s.warn[1] < 1e6 ? Math.min(s.warn[1], hi * 1.6 + 1) : hi) }
  if (hi - lo < 1e-9) { hi += 1; lo -= 1 }
  const y = (v: number) => h - 2 - ((v - lo) / (hi - lo)) * (h - 4)
  const d = vals.map((v, i) => `${i ? 'L' : 'M'}${((i / (vals.length - 1)) * w).toFixed(1)},${y(v).toFixed(1)}`).join('')
  const warnY = s.warn && s.warn[1] <= hi ? y(s.warn[1]) : null
  return (
    <svg className="twin-spark" width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
      {warnY !== null ? <line x1={0} x2={w} y1={warnY} y2={warnY} className="twin-spark-warn" /> : null}
      <path d={d} />
    </svg>
  )
}

function Datasheet({ article }: { article: string }) {
  const [ds, setDs] = useState<SiemensDatasheet | null>(null)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    setDs(null); setErr(null)
    siemensDatasheet(article).then((d) => live && setDs(d)).catch((e) => live && setErr(e instanceof Error ? e.message : String(e)))
    return () => { live = false }
  }, [article])
  const key = useMemo(() => {
    if (!ds) return []
    // the ratings people ask for first
    const want = /(rated|supply voltage|voltage|current|power|frequency|degree of protection|width|height|depth|weight|ambient|temperature|interface|protocol|data points|loops)/i
    const rows = ds.rows.filter((r) => want.test(r[1]) && r[2] && r[2].length < 80)
    return (rows.length ? rows : ds.rows).slice(0, 12)
  }, [ds])
  if (err) return <p className="muted-note small-print">Siemens data unavailable right now ({err.slice(0, 120)}).</p>
  if (!ds) return <p className="muted-note small-print">Loading the Siemens datasheet…</p>
  return (
    <div className="twin-ds">
      <p className="twin-ds-title">{ds.title || ds.article}</p>
      {key.length ? (
        <dl className="facts props-list">
          {key.map((r, i) => <div key={i}><dt title={r[0]}>{r[1]}</dt><dd>{r[2]}</dd></div>)}
        </dl>
      ) : <p className="muted-note small-print">No structured data published for this article.</p>}
      <p className="muted-note small-print">
        <a href={ds.url} target="_blank" rel="noreferrer">Product page (SiePortal)</a>
        {ds.pdf ? <> · <a href={ds.pdf} target="_blank" rel="noreferrer">Datasheet PDF</a></> : null}
        {' · '}{ds.rows.length} properties · {ds.source}
      </p>
    </div>
  )
}

export default function TwinView({ assets, open, onClose, onExit, onFocus, onStatus, selected, onSelect, onClock, ops, drawerHost }: Props) {
  const [live, setLive] = useState(true)
  const [t, setT] = useState(() => Date.now())
  const [playing, setPlaying] = useState(false)
  const [speed, setSpeed] = useState(60)
  const [filter, setFilter] = useState<'all' | 'issues'>('all')
  const last = useRef(performance.now())

  // the clock: live follows now; playback runs the day forward at 60x / 600x
  useEffect(() => {
    const id = window.setInterval(() => {
      const now = performance.now()
      const dt = now - last.current
      last.current = now
      if (live) setT(Date.now())
      else if (playing) setT((x) => { const n = x + dt * speed; if (n >= Date.now()) { setLive(true); setPlaying(false); return Date.now() } return n })
    }, 1000)
    return () => window.clearInterval(id)
  }, [live, playing, speed])

  useEffect(() => { onClock?.(t, live ? 1 : playing ? speed : 0) }, [t, live, playing, speed, onClock])
  const os = ops ? ops.stats(t) : null
  const states = useMemo(() => Object.fromEntries(assets.map((a) => [a.id, readAsset(a, t)])) as Record<string, AssetState>, [assets, t])
  const statusSig = assets.map((a) => states[a.id]?.status ?? 'ok').join(',')
  useEffect(() => {
    onStatus(Object.fromEntries(assets.map((a) => [a.id, states[a.id]?.status ?? 'ok'])))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statusSig])
  const k = useMemo(() => kpis(assets, states, t), [assets, states, t])
  const now = Date.now()
  const evs: TwinEvent[] = useMemo(() => events(assets, now - DAY, now), [assets, Math.floor(now / 300_000)]) // eslint-disable-line react-hooks/exhaustive-deps
  const shown = evs.filter((e) => e.t <= t).slice(0, 8)
  const sel = assets.find((a) => a.id === selected) ?? null
  const groups = useMemo(() => {
    const m = new Map<string, TwinAsset[]>()
    for (const a of assets) {
      if (filter === 'issues' && states[a.id]?.status === 'ok') continue
      m.set(a.kind, [...(m.get(a.kind) ?? []), a])
    }
    return [...m.entries()]
  }, [assets, states, filter])

  const wrap = (el: ReactElement) => (drawerHost ? createPortal(el, drawerHost) : el)
  const timeLabel = new Date(t).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })
  const kpi = (label: string, value: string, status?: Status) => (
    <div className={`twin-kpi${status && status !== 'ok' ? ` ${status}` : ''}`}><span>{label}</span><b>{value}</b></div>
  )

  return (
    <>
      <div className="twin-kpis glass" role="status" aria-label="Building KPIs">
        <div className={`twin-live${live ? ' on' : ''}`}><i />{live ? 'Live' : 'Replay'} · {timeLabel}</div>
        {kpi('Demand', `${k.kw.toFixed(1)} kW`)}
        {kpi('Energy today', `${Math.round(k.kwhToday).toLocaleString()} kWh`)}
        {Number.isFinite(k.tempF) ? kpi('Zone temp', `${k.tempF.toFixed(1)}°F`, k.tempF > 80 ? 'warn' : 'ok') : null}
        {Number.isFinite(k.cfm) ? kpi('Supply air', `${Math.round(k.cfm).toLocaleString()} CFM`) : null}
        {Number.isFinite(k.storage) ? kpi('Rack fill', `${Math.round(k.storage)}%`) : null}
        {os ? kpi('Trucks at dock', String(os.trucksDocked)) : null}
        {os ? kpi('Pallets moved', os.palletsMoved.toLocaleString()) : null}
        {kpi('Alarms', String(k.alarms), k.alarms ? 'alarm' : 'ok')}
        {kpi('Warnings', String(k.warnings), k.warnings ? 'warn' : 'ok')}
        <button type="button" className="pop-close" aria-label="Turn the live twin off" title="Turn the live twin off" onClick={onExit}>×</button>
      </div>

      <div className="twin-timeline glass" aria-label="Timeline">
        <button type="button" className="twin-play" aria-label={playing ? 'Pause' : 'Play the day'} onClick={() => {
          if (live) { setLive(false); setT(Date.now() - DAY) }
          setPlaying((p) => !p)
        }}>{playing ? '❚❚' : '▶'}</button>
        <div className="twin-track">
          <input type="range" min={now - DAY} max={now} step={60_000} value={Math.min(t, now)} aria-label="Time"
            onChange={(e) => { setLive(false); setPlaying(false); setT(Number(e.target.value)) }} />
          {evs.map((e, i) => (
            <span key={i} className={`twin-tick ${e.status}`} style={{ left: `${((e.t - (now - DAY)) / DAY) * 100}%` }} title={`${new Date(e.t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}: ${e.text}`} />
          ))}
          <div className="twin-hours">{[0, 6, 12, 18, 24].map((h) => <span key={h}>{new Date(now - DAY + h * 3600_000).toLocaleTimeString([], { hour: 'numeric' })}</span>)}</div>
        </div>
        <select value={speed} aria-label="Replay speed" onChange={(e) => setSpeed(Number(e.target.value))}>
          {SPEEDS.map((s) => <option key={s} value={s}>{s === 1 ? '1×' : `${s}×`}</option>)}
        </select>
        <button type="button" className={`chip${live ? ' on' : ''}`} onClick={() => { setLive(true); setPlaying(false); setT(Date.now()) }}>Live</button>
      </div>

      {open ? wrap(
        <section className={drawerHost ? 'twin-drawer docked' : 'glass pop pop-twin twin-drawer'} aria-label="Live twin">
          {drawerHost ? null : (
            <header className="pop-head">
              <strong>Live twin</strong>
              <button type="button" className="pop-close" aria-label="Close" onClick={onClose}>×</button>
            </header>
          )}
          {sel ? (
            <div className="twin-detail">
              <button type="button" className="secondary small" onClick={() => onSelect(null)}>← All equipment</button>
              <div className="twin-detail-head">
                <i style={{ background: STATUS_COLOUR[states[sel.id]?.status ?? 'ok'] }} />
                <strong>{sel.name}</strong>
              </div>
              <p className="muted-note">{KIND_LABEL[sel.kind]}{sel.virtual ? ' · placed by the twin (not in the scan)' : ''}{sel.objects.length ? ` · ${sel.objects.length} scanned elements` : ''}</p>
              {sel.note ? <p className="muted-note">{sel.note}</p> : null}
              <div className="twin-sensors">
                {sel.sensors.map((s) => {
                  const r = states[sel.id]?.readings[s.key]
                  return (
                    <div key={s.key} className={`twin-sensor ${r?.status ?? 'ok'}`}>
                      <span>{s.label}</span>
                      <b>{r ? fmt(r.value, s) : '—'}</b>
                      <Spark s={s} t={t} w={150} />
                    </div>
                  )
                })}
              </div>
              <div className="row">
                <button type="button" className="secondary small" onClick={() => onFocus(sel)}>Fly to</button>
              </div>
              {sel.article ? (
                <details className="props" open>
                  <summary>{sel.vendor}: {sel.product} · {sel.article}</summary>
                  <Datasheet article={sel.article} />
                </details>
              ) : null}
            </div>
          ) : (
            <>
              <div className="seg-row" role="radiogroup" aria-label="Show">
                {(['all', 'issues'] as const).map((f) => (
                  <button key={f} type="button" role="radio" aria-checked={filter === f} className={`chip${filter === f ? ' on' : ''}`} onClick={() => setFilter(f)}>
                    {f === 'all' ? `All (${assets.length})` : `Needs attention (${k.alarms + k.warnings})`}
                  </button>
                ))}
              </div>
              {ops && os ? (
                <div className="twin-group">
                  <span className="twin-group-label">Operations (simulated)</span>
                  <dl className="facts">
                    <div><dt>Trucks at the dock</dt><dd>{os.trucksDocked}</dd></div>
                    <div><dt>Trucks today</dt><dd>{os.trucksToday}</dd></div>
                    <div><dt>Pallets put away / picked</dt><dd>{os.putaways} / {os.picks}</dd></div>
                    <div><dt>Next truck</dt><dd>{os.nextArrival ? new Date(os.nextArrival).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : 'none today'}</dd></div>
                  </dl>
                  <OpsPlanner ops={ops} />
                  <div className="row">
                    <label className="twin-check"><input type="checkbox" checked={ops.on} onChange={(e) => ops.setOn(e.target.checked)} /> Animate trucks and forklifts</label>
                    <label className="twin-check"><input type="checkbox" checked={ops.routes} disabled={!ops.on} onChange={(e) => ops.setRoutes(e.target.checked)} /> Forklift routes</label>
                  </div>
                  <button type="button" className="secondary small" onClick={() => {
                    const blob = new Blob([ops.schedule(t)], { type: 'text/csv' })
                    const a = document.createElement('a')
                    a.href = URL.createObjectURL(blob)
                    a.download = 'dock-schedule.csv'
                    a.click()
                    setTimeout(() => URL.revokeObjectURL(a.href), 2000)
                  }}>Download today's dock schedule (CSV)</button>
                </div>
              ) : null}
              {groups.map(([kind, list]) => (
                <div key={kind} className="twin-group">
                  <span className="twin-group-label">{KIND_LABEL[kind as TwinAsset['kind']]}</span>
                  {list.map((a) => {
                    const st = states[a.id]
                    const s0 = a.sensors[0]
                    return (
                      <button key={a.id} type="button" className={`twin-asset ${st?.status ?? 'ok'}`} onClick={() => { onSelect(a.id); onFocus(a) }}>
                        <i style={{ background: STATUS_COLOUR[st?.status ?? 'ok'] }} />
                        <span className="twin-asset-name">{a.name}{a.vendor ? <small>{a.vendor} {a.article}</small> : null}</span>
                        <b>{st && s0 ? fmt(st.readings[s0.key].value, s0) : ''}</b>
                      </button>
                    )
                  })}
                </div>
              ))}
              <div className="twin-group">
                <span className="twin-group-label">Alarms and warnings (last 24 h)</span>
                {shown.length ? shown.map((e, i) => (
                  <button key={i} type="button" className={`twin-event ${e.status}`} onClick={() => { setLive(false); setPlaying(false); setT(e.t); onSelect(e.asset); const a = assets.find((x) => x.id === e.asset); if (a) onFocus(a) }}>
                    <time>{new Date(e.t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</time>
                    <span>{e.text}</span>
                  </button>
                )) : <p className="muted-note small-print">None.</p>}
              </div>
              <p className="muted-note small-print">
                Readings are simulated (repeatable) until a live feed is connected (BMS, SCADA or MQTT). Product data:
                Siemens MCP Server.
              </p>
            </>
          )}
        </section>,
      ) : null}
    </>
  )
}

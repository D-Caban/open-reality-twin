/** Vertical navigation toolbar (right edge), the walk / fly HUD and the navigation settings panel. */
import { useEffect, useState, type ReactNode } from 'react'
import { DEFAULT_SETTINGS, FOV_MAX, FOV_MIN, TOOL_KEYS, type NavSettings, type NavigationController, type Tool } from './NavigationController'
import { ftIn, ftPerS, M_PER_FT } from '../lib/units'

const S = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' } as const

export const ICONS: Record<Tool | 'fit' | 'settings', ReactNode> = {
  pointer: <g {...S}><path d="M5 3.5 16.5 12l-5 1 3 6-2.3 1.1-3-6-3.7 3.2z" /><path d="M18.5 3.5a3 3 0 0 1 2 2.6M17.5 6.5a1 1 0 0 1 .6.6" /></g>,
  select: <path {...S} d="M6 3.5 18 13l-5.2.9 3 5.6-2.2 1.1-3-5.6L6.6 18.3z" />,
  orbit: (
    <g {...S}>
      <ellipse cx="12" cy="12" rx="8.5" ry="3.6" />
      <path d="M17.6 6.3a8.5 8.5 0 0 0-11.9 1.2M6.4 17.7a8.5 8.5 0 0 0 11.9-1.2" />
      <path d="m16.8 3.9.9 2.5-2.6.6M7.2 20.1l-.9-2.5 2.6-.6" />
      <circle cx="12" cy="12" r="1.3" fill="currentColor" />
    </g>
  ),
  freeOrbit: (
    <g {...S}>
      <circle cx="12" cy="12" r="8" />
      <ellipse cx="12" cy="12" rx="3.4" ry="8" />
      <path d="M4.2 10h15.6M4.6 14.8h14.8" />
    </g>
  ),
  pan: (
    <g {...S}>
      <path d="M12 3v18M3 12h18" />
      <path d="m9.3 5.6 2.7-2.6 2.7 2.6M9.3 18.4l2.7 2.6 2.7-2.6M5.6 9.3 3 12l2.6 2.7M18.4 9.3 21 12l-2.6 2.7" />
    </g>
  ),
  zoom: (
    <g {...S}>
      <circle cx="10.5" cy="10.5" r="6.2" />
      <path d="m15.2 15.2 5.3 5.3M8 10.5h5M10.5 8v5" />
    </g>
  ),
  zoomWindow: (
    <g {...S}>
      <rect x="3" y="3" width="11" height="9" strokeDasharray="2.2 1.8" />
      <circle cx="14.5" cy="14.5" r="4.2" />
      <path d="m17.6 17.6 3.4 3.4" />
    </g>
  ),
  fit: (
    <g {...S}>
      <path d="M3.5 8V3.5H8M16 3.5h4.5V8M20.5 16v4.5H16M8 20.5H3.5V16" />
      <path d="M8 9.5 12 7.5l4 2v5l-4 2-4-2zM8 9.5l4 2 4-2M12 11.5v5" />
    </g>
  ),
  walk: (
    <g {...S}>
      <circle cx="13" cy="4.3" r="1.8" />
      <path d="m9.5 21 2.3-6.2 2.6 2.3V21M7.4 11.2l3-3.3h3.5l1.6 3.4 2.8 1M11.8 14.8l1-6.6" />
    </g>
  ),
  fly: <path {...S} d="M3 11.2 21 4l-4.6 16-5-6.4-6.8 1.6 3.4-3.8zm8.4 2.4L21 4" />,
  lookAround: (
    <g {...S}>
      <path d="M2.5 12S6 6 12 6s9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6z" />
      <circle cx="12" cy="12" r="2.6" />
      <path d="M5.5 3.5 4 5l1.5 1.5M18.5 3.5 20 5l-1.5 1.5" />
    </g>
  ),
  lookAt: (
    <g {...S}>
      <circle cx="12" cy="12" r="6.5" />
      <circle cx="12" cy="12" r="2" fill="currentColor" />
      <path d="M12 2.5v4M12 17.5v4M2.5 12h4M17.5 12h4" />
    </g>
  ),
  measure: (
    <g {...S}>
      <path d="m3.5 15.5 12-12 5 5-12 12z" />
      <path d="m7.5 11.5 2 2M10.5 8.5l1.5 1.5M13.5 5.5l2 2" />
    </g>
  ),
  point: (
    <g {...S}>
      <path d="M12 21s-6.5-6-6.5-11a6.5 6.5 0 0 1 13 0c0 5-6.5 11-6.5 11z" />
      <path d="M12 7.5v5M9.5 10h5" />
    </g>
  ),
  settings: (
    <g {...S}>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 2.8v2.4M12 18.8v2.4M2.8 12h2.4M18.8 12h2.4M5.5 5.5l1.7 1.7M16.8 16.8l1.7 1.7M5.5 18.5l1.7-1.7M16.8 7.2l1.7-1.7" />
    </g>
  ),
}

type ToolInfo = { tool: Tool | 'fit'; name: string; key: string; help: string }

/** the two ways to move: Pointer (zoom, orbit, pan) and Walk. The other tools keep their keys. */
export const TOOLS: ToolInfo[] = [
  { tool: 'pointer', name: 'Select', key: 'V', help: 'Click selects, Ctrl + click adds or removes, Esc clears · drag or middle drag pans · Shift + drag or right drag orbits · wheel zooms toward the cursor · Shift + Ctrl + middle drag sets the orbit point · double-click zooms to an object' },
  { tool: 'walk', name: 'Walk', key: TOOL_KEYS.walk, help: 'Left drag: push forward to walk, sideways to turn · middle drag (or Ctrl + left drag) glides sideways and up / down · wheel looks up and down · ↑ ↓ walk, ← → turn · Shift runs · Esc goes back to Select' },
]
/** every tool, for settings and shortcuts */
export const ALL_TOOLS: ToolInfo[] = [
  { tool: 'select', name: 'Select', key: TOOL_KEYS.select, help: 'Click an object to select it · Shift adds · double-click zooms to it' },
  { tool: 'orbit', name: 'Orbit', key: TOOL_KEYS.orbit, help: 'Drag to orbit the pivot, horizon stays level · click sets the pivot' },
  { tool: 'freeOrbit', name: 'Free Orbit', key: TOOL_KEYS.freeOrbit, help: 'Drag to rotate freely about the pivot (roll allowed) · leaving it levels the horizon' },
  { tool: 'pan', name: 'Pan', key: TOOL_KEYS.pan, help: 'Drag to slide the view; the point you grab stays under the cursor' },
  { tool: 'zoom', name: 'Zoom', key: TOOL_KEYS.zoom, help: 'Drag up / down to zoom toward the point you grab · wheel zooms in every tool' },
  { tool: 'zoomWindow', name: 'Zoom Window', key: TOOL_KEYS.zoomWindow, help: 'Drag a rectangle; the view frames what is inside it' },
  { tool: 'fit', name: 'Fit to View', key: 'F', help: 'Frame the selection, or the whole model' },
  { tool: 'walk', name: 'Walk', key: TOOL_KEYS.walk, help: 'Eye height above the floor · left drag forward to walk, sideways to turn · ↑ ↓ / W S move, ← → turn, A / D step sideways · middle drag glides · walls and columns stop you' },
  { tool: 'fly', name: 'Fly', key: TOOL_KEYS.fly, help: 'W / S move, ← / → turn, A / D sideways · Q / E down / up · drag to look · Shift boosts' },
  { tool: 'lookAround', name: 'Look Around', key: TOOL_KEYS.lookAround, help: 'Turn your head without moving · Backspace returns to the starting view' },
  { tool: 'lookAt', name: 'Look At', key: TOOL_KEYS.lookAt, help: 'Click a point to turn toward it; it becomes the orbit pivot' },
  { tool: 'measure', name: 'Measure', key: 'M', help: 'Click two points for the distance in feet and inches, with its horizontal and vertical parts' },
  { tool: 'point', name: 'Point', key: 'P', help: 'Pin the exact voxel under a click (X, Y, Z in feet, its grid cell and object), or type coordinates in Points; ask about pins by name (P1)' },
]

type BarProps = { ctl: NavigationController | null; tool: Tool; onOpenSettings: () => void; settingsOpen: boolean }

export function NavToolbar({ ctl, tool, onOpenSettings, settingsOpen }: BarProps) {
  const [tip, setTip] = useState<{ info: ToolInfo; y: number } | null>(null)
  return (
    <div className="nav-toolbar" role="toolbar" aria-label="Navigation tools" aria-orientation="vertical">
      {TOOLS.map((t) => {
        const active = t.tool === tool
        return (
          <button
            key={t.tool}
            type="button"
            data-tool={t.tool}
            className={`nav-tool${active ? ' active' : ''}`}
            aria-label={`${t.name} (${t.key})`}
            aria-pressed={t.tool === 'fit' ? undefined : active}
            onClick={() => (t.tool === 'fit' ? ctl?.fit() : ctl?.setTool(t.tool))}
            onMouseEnter={(e) => setTip({ info: t, y: (e.currentTarget as HTMLElement).offsetTop })}
            onMouseLeave={() => setTip(null)}
            onFocus={(e) => setTip({ info: t, y: (e.currentTarget as HTMLElement).offsetTop })}
            onBlur={() => setTip(null)}
          >
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">{ICONS[t.tool]}</svg>
          </button>
        )
      })}
      <button
        type="button"
        data-tool="settings"
        className={`nav-tool sep${settingsOpen ? ' active' : ''}`}
        aria-label="Navigation settings"
        aria-expanded={settingsOpen}
        onClick={onOpenSettings}
        onMouseEnter={(e) => setTip({ info: { tool: 'fit', name: 'Settings', key: '', help: 'Speeds, sensitivity, eye height, gravity, collision' }, y: (e.currentTarget as HTMLElement).offsetTop })}
        onMouseLeave={() => setTip(null)}
      >
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">{ICONS.settings}</svg>
      </button>
      {tip && !(settingsOpen && tip.info.name === 'Settings') ? (
        <div className="nav-tip" role="tooltip" style={{ top: tip.y }}>
          <div className="nav-tip-head">
            <strong>{tip.info.name}</strong>
            {tip.info.key ? <kbd>{tip.info.key}</kbd> : null}
          </div>
          <span>{tip.info.help}</span>
        </div>
      ) : null}
    </div>
  )
}

type SettingsProps = { ctl: NavigationController | null; settings: NavSettings; onClose: () => void }

function Slider({ label, value, min, max, step, show, onChange }: {
  label: string; value: number; min: number; max: number; step: number; show: string; onChange: (v: number) => void
}) {
  return (
    <label className="nav-slider">
      <span>{label}</span>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} />
      <output>{show}</output>
    </label>
  )
}

/** Slider with a number box: drag, or type an exact value. */
function NumberSlider({ label, value, min, max, step, unit, onChange }: {
  label: string; value: number; min: number; max: number; step: number; unit: string; onChange: (v: number) => void
}) {
  const [text, setText] = useState(String(value))
  useEffect(() => setText(String(value)), [value])
  const commit = () => {
    const v = Number(text)
    if (Number.isFinite(v) && text.trim() !== '') onChange(Math.min(max, Math.max(min, v)))
    else setText(String(value))
  }
  return (
    <label className="nav-slider">
      <span>{label}</span>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} />
      <span className="nav-num">
        <input type="number" min={min} max={max} step={step} value={text} aria-label={`${label} (${unit})`}
          onChange={(e) => setText(e.target.value)} onBlur={commit}
          onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') { commit(); (e.target as HTMLInputElement).blur() } }} />
        {unit}
      </span>
    </label>
  )
}

function Toggle({ label, checked, onChange, hint }: { label: string; checked: boolean; onChange: (v: boolean) => void; hint?: string }) {
  return (
    <label className="nav-toggle" title={hint}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>{label}</span>
    </label>
  )
}

/** What the mouse does (shown in settings). */
export const CONTROLS_HELP: [string, string][] = [
  ['Select', 'click selects (Ctrl adds) · drag pans · Shift + drag or right drag orbits · wheel zooms'],
  ['Middle drag', 'pan · Shift: orbit · Shift + Ctrl: set the orbit point'],
  ['Walk', 'drag to walk and turn · middle drag glides · wheel looks up and down · Shift runs'],
]

export function NavSettingsPanel({ ctl, settings: s, onClose }: SettingsProps) {
  const set = (p: Partial<NavSettings>) => ctl?.setSettings(p)
  return (
    <div className="nav-settings" role="dialog" aria-label="Navigation settings">
      <div className="nav-settings-head">
        <strong>Navigation</strong>
        <button type="button" className="ghost" onClick={onClose} aria-label="Close settings">×</button>
      </div>
      <dl className="nav-scheme-help">
        {CONTROLS_HELP.map(([k, v]) => (
          <div key={k}><dt>{k}</dt><dd>{v}</dd></div>
        ))}
      </dl>
      <div className="nav-toggles">
        <Toggle label="Reverse orbit" checked={s.invertOrbit} onChange={(v) => set({ invertOrbit: v })} hint="Off: drag right and the model turns right, as if you held it" />
        <Toggle label="Reverse scroll in Walk" checked={s.invertWheel} onChange={(v) => set({ invertWheel: v })} hint="Off: scroll up to look up" />
      </div>
      <Slider label="Walk speed" value={s.walkSpeed / M_PER_FT} min={1} max={30} step={0.5} show={ftPerS(s.walkSpeed)} onChange={(v) => set({ walkSpeed: v * M_PER_FT })} />
      <Slider label="Eye height" value={s.eyeHeight / M_PER_FT} min={2} max={8} step={1 / 12} show={ftIn(s.eyeHeight)} onChange={(v) => set({ eyeHeight: v * M_PER_FT })} />
      <NumberSlider label="Field of view" value={s.fov} min={FOV_MIN} max={FOV_MAX} step={1} unit="°" onChange={(v) => set({ fov: v })} />
      <button type="button" className="secondary small" onClick={() => set({ ...DEFAULT_SETTINGS })}>Reset to defaults</button>
    </div>
  )
}

type HudProps = {
  ctl: NavigationController | null
  tool: Tool
  settings: NavSettings
  measure?: { count: number; pending: boolean; onClear: () => void }
  points?: { count: number; onClear: () => void }
  following?: boolean
}

/** First-person HUD: what the mode does, live speed / eye height, and a visible way out to Orbit. */
export function NavHud({ ctl, tool, settings: s, measure, following, points }: HudProps) {
  if (tool === 'point') {
    return (
      <div className="nav-hud" role="status">
        <span className="nav-hud-mode">
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">{ICONS.point}</svg>
          Point
        </span>
        <span className="nav-hud-keys">Click the model to pin the exact voxel</span>
        {points?.count ? <button type="button" className="chip" onClick={points.onClear}>Clear {points.count}</button> : null}
        <button type="button" className="nav-hud-exit" onClick={() => ctl?.exitToOrbit()}>Done <kbd>Esc</kbd></button>
      </div>
    )
  }
  if (tool === 'measure') {
    return (
      <div className="nav-hud" role="status">
        <span className="nav-hud-mode">
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">{ICONS.measure}</svg>
          Measure
        </span>
        <span className="nav-hud-keys">{measure?.pending ? 'Click the second point' : 'Click a point on the model, then a second'}</span>
        {measure?.count ? <button type="button" className="chip" onClick={measure.onClear}>Clear {measure.count}</button> : null}
        <button type="button" className="nav-hud-exit" onClick={() => ctl?.exitToOrbit()}>Done <kbd>Esc</kbd></button>
      </div>
    )
  }
  if (tool !== 'walk' && tool !== 'fly' && tool !== 'lookAround') return null
  if (following) {
    return (
      <div className="nav-hud" role="status">
        <span className="nav-hud-mode">
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">{ICONS.walk}</svg>
          Following the route
        </span>
        <span className="nav-hud-keys">Any key or click takes over</span>
        <button type="button" className="nav-hud-exit" onClick={() => ctl?.stopPath()}>Stop <kbd>Esc</kbd></button>
      </div>
    )
  }
  const speed = tool === 'walk' ? s.walkSpeed : s.flySpeed > 0 ? s.flySpeed : ctl?.modelSpeed() ?? 0
  return (
    <div className="nav-hud" role="status">
      <span className="nav-hud-mode">
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">{ICONS[tool]}</svg>
        {tool === 'walk' ? 'Walk' : tool === 'fly' ? 'Fly' : 'Look Around'}
      </span>
      {tool === 'walk' ? (
        <>
          <span>Eye {ftIn(s.eyeHeight)}</span>
          <span>{ftPerS(speed)}</span>
          <button type="button" className={`chip${s.gravity ? ' on' : ''}`} onClick={() => ctl?.setSettings({ gravity: !s.gravity, freeMove: s.gravity ? s.freeMove : false })}>Gravity</button>
          <button type="button" className={`chip${s.collision ? ' on' : ''}`} onClick={() => ctl?.setSettings({ collision: !s.collision })}>Collision</button>
          <span className="nav-hud-keys">
            Drag to walk and turn · middle drag glides · scroll looks {s.invertWheel ? 'down / up' : 'up / down'} · Shift runs{!s.gravity && s.freeMove ? ' · Space up · C down' : ''}
          </span>
        </>
      ) : tool === 'fly' ? (
        <>
          <span>{ftPerS(speed)}</span>
          <button type="button" className={`chip${s.flyCollision ? ' on' : ''}`} onClick={() => ctl?.setSettings({ flyCollision: !s.flyCollision })}>Collision</button>
          <span className="nav-hud-keys">
            {s.walkMouse === 'drive' ? 'Left drag: push to fly, sideways to turn · middle drag: rise · ' : 'drag to look · '}WASD · Q / E down / up · Shift boost
          </span>
        </>
      ) : (
        <>
          <span className="nav-hud-keys">Drag to look · position stays fixed</span>
          <button type="button" className="chip" onClick={() => ctl?.restoreLook()}>Return to start view</button>
        </>
      )}
      <button type="button" className="nav-hud-exit" onClick={() => ctl?.exitToOrbit()}>Exit to Select <kbd>Esc</kbd></button>
    </div>
  )
}

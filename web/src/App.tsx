import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { SceneViewer, type NavMode } from './components/SceneViewer'
import {
  askScene,
  deliverableUrl,
  health,
  objectDownloadUrl,
  segmentJob,
  uploadPly,
  fetchPreviewPly,
  UPLOAD_ACCEPT,
  type AskResult,
  type Box,
  type ChatTurn,
  type SegObject,
  type SegmentResult,
} from './lib/api'
import { orientSegObject, remapName } from './lib/orient'
import { buildPointObjectIndex } from './lib/pick'
import { loadPly, type PlyCloud } from './lib/ply'

type Mode = 'landing' | 'app'

// Grouped the way people ask: understand · measure · plan
const ASK_SUGGESTIONS = [
  'What is in this scan?',
  'Which rooms are the most cluttered?',
  'Are all doors wide enough for a wheelchair?',
  'What is the best route from D1 to S3 for a wheelchair?',
  'How much paint do I need for the walls of S1?',
  'How full are the racks, level by level?',
  'Can a 1.5 m wide reach truck use every aisle right now?',
  'Find open floor for a 4 x 3 m staging area',
]

export default function App() {
  const [mode, setMode] = useState<Mode>('landing')
  const [cloud, setCloud] = useState<PlyCloud | null>(null)
  const [fileName, setFileName] = useState<string | null>(null)
  const [jobId, setJobId] = useState<string | null>(null)
  const [result, setResult] = useState<SegmentResult | null>(null)
  const [selected, setSelected] = useState<SegObject | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [segProgress, setSegProgress] = useState<{
    active: boolean
    stage: string
    /** 0–100 when known; null = indeterminate */
    percent: number | null
  }>({ active: false, stage: '', percent: null })
  const [error, setError] = useState<string | null>(null)
  const [apiOk, setApiOk] = useState<boolean | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const [heightFilterOn, setHeightFilterOn] = useState(false)
  const [heightRange, setHeightRange] = useState<[number, number]>([0, 1])
  const [navMode, setNavMode] = useState<NavMode>('examine')
  const [question, setQuestion] = useState('')
  const [asking, setAsking] = useState(false)
  const [askLog, setAskLog] = useState<{ q: string; res: AskResult }[]>([])
  const [highlight, setHighlight] = useState<AskResult['highlight'] | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const objectListRef = useRef<HTMLUListElement>(null)

  useEffect(() => {
    health()
      .then((h) => setApiOk(h.ok && h.seg3d))
      .catch(() => setApiOk(false))
  }, [])

  const yExtent = useMemo(() => {
    if (!cloud) return [0, 1] as [number, number]
    return [cloud.bbox.min[1], cloud.bbox.max[1]] as [number, number]
  }, [cloud])

  const objects = useMemo(() => {
    const raw = result?.objects ?? []
    if (!cloud?.orient || !raw.length) return raw
    return raw.map((o) => orientSegObject(o, cloud.orient))
  }, [result, cloud])

  // Answer highlights arrive in the scan's original frame; orient them like objects.
  const orientedHighlight = useMemo(() => {
    if (!highlight) return { boxes: [] as Box[], markers: [] as number[][] }
    const orientBox = (b: Box): Box => {
      if (!cloud?.orient) return b
      const fake: SegObject = { id: '', kind: '', label: '', aabb: { min: b.min, max: b.max }, centroid: b.min, point_count: 0, path: '' }
      return { ...orientSegObject(fake, cloud.orient).aabb, id: b.id }
    }
    const orientPoint = (p: number[]) => (cloud?.orient ? orientBox({ min: p, max: p }).min : p)
    return {
      boxes: [...highlight.boxes, ...highlight.areas].map(orientBox),
      markers: highlight.markers.map(orientPoint),
    }
  }, [highlight, cloud])

  const ask = useCallback(
    async (q: string) => {
      const text = q.trim()
      if (!jobId || !text || asking) return
      setAsking(true)
      setError(null)
      const history: ChatTurn[] = askLog
        .slice(-4)
        .flatMap((t) => [
          { role: 'user' as const, content: t.q },
          { role: 'assistant' as const, content: t.res.answer },
        ])
      try {
        const res = await askScene(jobId, text, history)
        setAskLog((log) => [...log, { q: text, res }])
        setHighlight(res.highlight)
        setQuestion('')
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setAsking(false)
      }
    },
    [jobId, asking, askLog],
  )

  const pointObjectIndex = useMemo(() => {
    if (!cloud || !objects.length) return null
    return buildPointObjectIndex(cloud, objects)
  }, [cloud, objects])

  const selectObject = useCallback((obj: SegObject | null) => {
    setSelected(obj)
  }, [])

  // Keep panel selection in oriented object space when remap changes
  useEffect(() => {
    if (!selected) return
    const match = objects.find((o) => o.id === selected.id)
    if (match && match !== selected) setSelected(match)
  }, [objects, selected])

  useEffect(() => {
    if (!selected) return
    const el = objectListRef.current?.querySelector<HTMLElement>(`[data-object-id="${selected.id}"]`)
    el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [selected])

  const ingestFile = useCallback(async (file: File) => {
    setError(null)
    setResult(null)
    setSelected(null)
    setJobId(null)
    setAskLog([])
    setHighlight(null)
    const isPly = file.name.toLowerCase().endsWith('.ply')
    try {
      if (!isPly) {
        // E57, LAS/LAZ, PCD, meshes, .splat/.spz: the API converts, then the viewer draws its PLY preview
        setBusy(`Uploading ${file.name}…`)
        const meta = await uploadPly(file)
        setJobId(meta.job_id)
        setApiOk(true)
        setBusy(`Converting ${file.name.split('.').pop()?.toUpperCase()} to points…`)
        const ply = await loadPly(await fetchPreviewPly(meta.job_id))
        setCloud(ply)
        setFileName(file.name)
        setHeightRange([ply.bbox.min[1], ply.bbox.max[1]])
        setMode('app')
        return
      }
      setBusy('Parsing PLY…')
      const buf = await file.arrayBuffer()
      const ply = await loadPly(buf)
      setCloud(ply)
      setFileName(file.name)
      setHeightRange([ply.bbox.min[1], ply.bbox.max[1]])
      setMode('app')

      setBusy('Uploading to API…')
      try {
        const meta = await uploadPly(file)
        setJobId(meta.job_id)
        setApiOk(true)
      } catch {
        setJobId(null)
        setApiOk(false)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }, [])

  const onDrop = useCallback(
    (e: DragEvent) => {
      e.preventDefault()
      setDragOver(false)
      const file = e.dataTransfer.files?.[0]
      if (file) void ingestFile(file)
    },
    [ingestFile],
  )

  const runSegment = useCallback(async () => {
    if (!jobId) {
      setError('Upload to API first (start the Python API, then re-drop the file).')
      return
    }
    const first = 'Queuing segmentation job…'
    setBusy(first)
    setSegProgress({ active: true, stage: first, percent: null })
    setError(null)
    setAskLog([])
    setHighlight(null)
    try {
      // Stages come from the API (segmenting → building scene graph)
      const res = await segmentJob(
        jobId,
        {
          max_planes: 6,
          plane_dist: 0.05,
          min_object_points: 40,
          max_objects: 30,
          method: 'graph',
        },
        (stage) => {
          setBusy(stage)
          setSegProgress({ active: true, stage, percent: null })
        },
      )
      setSegProgress({ active: true, stage: 'Finalizing…', percent: 100 })
      setResult(res)
      setSelected(res.objects[0] ?? null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
      setSegProgress({ active: false, stage: '', percent: null })
    }
  }, [jobId])

  const loadDemo = useCallback(async () => {
    setBusy('Loading sample…')
    try {
      const res = await fetch('/samples/demo-room.ply')
      if (!res.ok) throw new Error('Sample missing — copy samples/demo-room.ply into web/public/samples/')
      const blob = await res.blob()
      const file = new File([blob], 'demo-room.ply', { type: 'application/octet-stream' })
      await ingestFile(file)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setBusy(null)
    }
  }, [ingestFile])

  const loadNamedSample = useCallback(
    async (name: string) => {
      const safe = name.replace(/[^a-zA-Z0-9._-]/g, '')
      if (!UPLOAD_ACCEPT.split(',').some((ext) => safe.toLowerCase().endsWith(ext))) {
        setError(`Sample file must be one of ${UPLOAD_ACCEPT}`)
        return
      }
      setBusy(`Loading ${safe}…`)
      try {
        const res = await fetch(`/samples/${safe}`)
        if (!res.ok) throw new Error(`Sample missing: /samples/${safe}`)
        const blob = await res.blob()
        const file = new File([blob], safe, { type: 'application/octet-stream' })
        await ingestFile(file)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
        setBusy(null)
      }
    },
    [ingestFile],
  )

  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const named = params.get('file')
    if (named) {
      setMode('app')
      void loadNamedSample(named)
      return
    }
    if (params.get('demo') === '1' || params.get('pickdemo') === '1') {
      setMode('app')
      void loadDemo()
    }
    // One-shot boot from ?file= / ?demo=1 / ?pickdemo=1
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Auto-segment for pick demos once a job exists
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    if (params.get('pickdemo') !== '1') return
    if (!jobId || result || busy) return
    void runSegment()
  }, [jobId, result, busy, runSegment])

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <strong>Open Reality Twin</strong>
          <span>point cloud · splat · selectables</span>
        </div>
        <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
          {mode === 'app' ? (
            <button type="button" className="ghost" onClick={() => setMode('landing')}>
              Home
            </button>
          ) : null}
          <button type="button" className="secondary" onClick={() => setMode('app')}>
            Open app
          </button>
        </div>
      </header>

      {mode === 'landing' ? (
        <main className="landing">
          <div className="hero">
            <h1>See the capture. Select the asset.</h1>
            <p>
              Open-source browser workspace for point clouds and Gaussian splat PLYs:
              orbit the scene, segment structure and objects, highlight selectables, and
              export per-object PLY — inspired by digital-twin workflows, built to stay free.
            </p>
            <div className="hero-actions">
              <button type="button" onClick={() => setMode('app')}>
                Enter workspace
              </button>
              <button type="button" className="secondary" onClick={() => void loadDemo()}>
                Load sample room
              </button>
            </div>
            <p className="disclaimer">
              Inspired by capabilities documented publicly for Prevu3D RealityPlatform /
              RealityTwin. Not affiliated with, endorsed by, or derived from Prevu3D
              proprietary software. MIT-licensed.
            </p>
          </div>
        </main>
      ) : (
        <div className="workspace">
          <aside className="side">
            <div
              className={`dropzone${dragOver ? ' active' : ''}`}
              onDragOver={(e) => {
                e.preventDefault()
                setDragOver(true)
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={onDrop}
            >
              <strong>Drop a scan here</strong>
              <p>E57 · LAS/LAZ · PLY · PCD · PTS/XYZ · OBJ/STL/GLB meshes · Gaussian splats (.ply, .splat, .spz). Non-PLY files are converted by the API.</p>
              <div style={{ marginTop: '0.75rem' }}>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept={UPLOAD_ACCEPT}
                  hidden
                  onChange={(e) => {
                    const f = e.target.files?.[0]
                    if (f) void ingestFile(f)
                  }}
                />
                <button type="button" className="secondary" onClick={() => fileInputRef.current?.click()}>
                  Browse…
                </button>
              </div>
            </div>

            <div className="panel">
              <h2>Scene</h2>
              <div className="meta-row">
                <span>File</span>
                <span>{fileName ?? '—'}</span>
              </div>
              <div className="meta-row">
                <span>Points</span>
                <span>{cloud ? cloud.count.toLocaleString() : '—'}</span>
              </div>
              <div className="meta-row">
                <span>Kind</span>
                <span>{cloud ? (cloud.isGaussian ? 'Gaussian PLY' : 'Point cloud') : '—'}</span>
              </div>
              <div className="meta-row">
                <span>API</span>
                <span>{apiOk === null ? '…' : apiOk ? 'seg3d ready' : 'offline / no seg3d'}</span>
              </div>
              {busy && !segProgress.active ? <p className="status">{busy}</p> : null}
              {segProgress.active ? (
                <div className="progress-block" aria-live="polite">
                  <div className="progress-label">
                    <span>{segProgress.stage}</span>
                    <span>{segProgress.percent == null ? '…' : `${segProgress.percent}%`}</span>
                  </div>
                  <div
                    className={`progress-track${segProgress.percent == null ? ' indeterminate' : ''}`}
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={segProgress.percent ?? undefined}
                    aria-valuetext={segProgress.stage}
                  >
                    <div
                      className="progress-fill"
                      style={
                        segProgress.percent == null
                          ? undefined
                          : { width: `${Math.max(0, Math.min(100, segProgress.percent))}%` }
                      }
                    />
                  </div>
                </div>
              ) : null}
              {error ? <p className="status error">{error}</p> : null}
              <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.75rem', flexWrap: 'wrap' }}>
                <button type="button" disabled={!jobId || !!busy} onClick={() => void runSegment()}>
                  Segment objects
                </button>
                <button type="button" className="secondary" onClick={() => void loadDemo()}>
                  Sample
                </button>
              </div>
            </div>

            <div className="panel">
              <h2>Height filter</h2>
              <label style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', color: 'var(--muted)' }}>
                <input
                  type="checkbox"
                  checked={heightFilterOn}
                  onChange={(e) => setHeightFilterOn(e.target.checked)}
                />
                Clip by Y
              </label>
              <div className="slider-row">
                <label>
                  Min {heightRange[0].toFixed(2)}
                  <input
                    type="range"
                    min={yExtent[0]}
                    max={yExtent[1]}
                    step={(yExtent[1] - yExtent[0]) / 200 || 0.01}
                    value={heightRange[0]}
                    disabled={!heightFilterOn}
                    onChange={(e) =>
                      setHeightRange([Number(e.target.value), Math.max(Number(e.target.value), heightRange[1])])
                    }
                  />
                </label>
                <label>
                  Max {heightRange[1].toFixed(2)}
                  <input
                    type="range"
                    min={yExtent[0]}
                    max={yExtent[1]}
                    step={(yExtent[1] - yExtent[0]) / 200 || 0.01}
                    value={heightRange[1]}
                    disabled={!heightFilterOn}
                    onChange={(e) =>
                      setHeightRange([Math.min(heightRange[0], Number(e.target.value)), Number(e.target.value)])
                    }
                  />
                </label>
              </div>
            </div>

            <div className="panel">
              <h2>Objects {result ? `(${result.object_count ?? 0})` : ''}</h2>
              {!result ? (
                <p style={{ margin: 0, color: 'var(--muted)', fontSize: '0.9rem' }}>
                  Run segmentation to list structure planes and residual objects.
                </p>
              ) : (
                <ul className="object-list" ref={objectListRef}>
                  {objects.map((obj) => (
                    <li key={obj.id}>
                      <button
                        type="button"
                        data-object-id={obj.id}
                        className={selected?.id === obj.id ? 'selected' : ''}
                        onClick={() => selectObject(obj)}
                      >
                        <span>
                          {obj.label} · {obj.id}
                        </span>
                        <small>
                          {obj.kind} · {obj.shape ?? '—'} · {obj.point_count.toLocaleString()} pts
                        </small>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {selected && jobId ? (
                <div style={{ marginTop: '0.75rem' }}>
                  <a href={objectDownloadUrl(jobId, selected.path)} download>
                    Download object PLY
                  </a>
                </div>
              ) : null}
            </div>

            <div className="panel ask-panel">
              <h2>Ask the scan</h2>
              {!result ? (
                <p className="muted-note">Run segmentation, then ask about objects, racks, aisles, doors or open floor.</p>
              ) : !result.scene ? (
                <p className="muted-note">{result.scene_error ?? 'No scene graph for this job. Update seg3d to 0.3 and re-run.'}</p>
              ) : (
                <>
                  <form
                    className="ask-form"
                    onSubmit={(e) => {
                      e.preventDefault()
                      void ask(question)
                    }}
                  >
                    <input
                      id="ask-input"
                      type="text"
                      value={question}
                      placeholder="e.g. Where are the empty slots in R2?"
                      onChange={(e) => setQuestion(e.target.value)}
                      disabled={asking}
                      aria-label="Question about the scan"
                    />
                    <button type="submit" disabled={asking || !question.trim()}>
                      {asking ? '…' : 'Ask'}
                    </button>
                  </form>
                  {!askLog.length ? (
                    <div className="ask-suggest">
                      {ASK_SUGGESTIONS.map((s) => (
                        <button key={s} type="button" className="secondary" onClick={() => void ask(s)}>
                          {s}
                        </button>
                      ))}
                    </div>
                  ) : null}
                  <ol className="ask-log">
                    {[...askLog].reverse().map((t, k) => (
                      <li key={askLog.length - k}>
                        <strong>{t.q}</strong>
                        <p>{t.res.answer}</p>
                        <small title={(t.res.trace ?? []).map((s) => `${s.tool}(${JSON.stringify(s.args ?? {})})`).join('\n')}>
                          {t.res.mode === 'claude' ? 'Claude' : 'Rules'} · {t.res.tools.join(' → ') || 'no tools'}
                          {t.res.fallback_reason ? ' · Claude unavailable' : ''}
                        </small>
                      </li>
                    ))}
                  </ol>
                  {highlight ? (
                    <button type="button" className="ghost" onClick={() => setHighlight(null)}>
                      Clear highlight
                    </button>
                  ) : null}
                  {jobId ? (
                    <div className="deliverables">
                      <span>Deliverables</span>
                      <a href={deliverableUrl(jobId, 'floorplan.svg')} target="_blank" rel="noreferrer">
                        Floor plan (SVG)
                      </a>
                      <a href={deliverableUrl(jobId, 'floorplan.dxf')} download>
                        DXF
                      </a>
                      <a href={deliverableUrl(jobId, 'report.html')} target="_blank" rel="noreferrer">
                        Audit report
                      </a>
                    </div>
                  ) : null}
                </>
              )}
            </div>
          </aside>

          <div className="viewer-wrap">
            <div className="nav-mode-bar" role="group" aria-label="Navigation mode">
              <button
                type="button"
                className={navMode === 'examine' ? 'active' : ''}
                onClick={() => setNavMode('examine')}
              >
                Examine
              </button>
              <button
                type="button"
                className={navMode === 'walk' ? 'active' : ''}
                onClick={() => setNavMode('walk')}
              >
                Walk
              </button>
            </div>
            <SceneViewer
              cloud={cloud}
              objects={objects}
              selected={selected}
              pointObjectIndex={pointObjectIndex}
              heightMin={heightRange[0]}
              heightMax={heightRange[1]}
              heightFilterOn={heightFilterOn}
              navMode={navMode}
              onSelectObject={selectObject}
              highlightBoxes={orientedHighlight.boxes}
              highlightMarkers={orientedHighlight.markers}
            />
            <div className="overlay-hint">
              {navMode === 'examine'
                ? 'Examine: LMB pan · RMB orbit · wheel zoom · click or Alt+click select'
                : 'Walk: drag look · WASD · wheel dolly · Space/E up · Shift/Q down · F fly · L lock · click select'}
              {cloud ? ` · ${remapName(cloud.orient)}` : ''}
              {selected ? ` · selected ${selected.id}` : objects.length ? ' · segment ready' : ''}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

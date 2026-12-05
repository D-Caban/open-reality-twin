/**
 * The empty workspace: what the app does, shown rather than told. A small building massing is drawn as
 * a triangle mesh, rebuilt layer by layer as voxels, then answered about: the pipeline the app runs
 * on every model, scan and twin (triangles or points -> voxels -> scene graph -> spatial answers).
 */
import { useMemo } from 'react'

type Box = [number, number, number, number, number, number] // x0 y0 z0 x1 y1 z1
const MASSING: Box[] = [
  [0, 0, 0, 7, 4, 1],
  [0, 0, 1, 7, 2, 2],
  [0, 0, 2, 3, 2, 4],
]
const S = 34
const iso = (x: number, y: number, z: number): [number, number] => [(x - y) * S * 0.866, (x + y) * S * 0.5 - z * S]
const pt = (p: [number, number]) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`

function useIllustration() {
  return useMemo(() => {
    // voxels: every unit cell of the massing, drawn back to front
    const cells = new Set<string>()
    for (const [x0, y0, z0, x1, y1, z1] of MASSING) for (let x = x0; x < x1; x++) for (let y = y0; y < y1; y++) for (let z = z0; z < z1; z++) cells.add(`${x},${y},${z}`)
    const has = (x: number, y: number, z: number) => cells.has(`${x},${y},${z}`)
    const cubes = [...cells].map((c) => c.split(',').map(Number)).sort((a, b) => a[0] + a[1] + a[2] - (b[0] + b[1] + b[2]) || a[2] - b[2])
    const voxels = cubes.map(([x, y, z]) => ({
      z,
      top: has(x, y, z + 1) ? null : [iso(x, y, z + 1), iso(x + 1, y, z + 1), iso(x + 1, y + 1, z + 1), iso(x, y + 1, z + 1)].map(pt).join(' '),
      right: has(x + 1, y, z) ? null : [iso(x + 1, y, z), iso(x + 1, y + 1, z), iso(x + 1, y + 1, z + 1), iso(x + 1, y, z + 1)].map(pt).join(' '),
      left: has(x, y + 1, z) ? null : [iso(x, y + 1, z), iso(x + 1, y + 1, z), iso(x + 1, y + 1, z + 1), iso(x, y + 1, z + 1)].map(pt).join(' '),
    }))
    // the same massing as a coarse triangle mesh: each visible face of each block, split along a diagonal
    const tris: string[] = []
    for (const [x0, y0, z0, x1, y1, z1] of MASSING) {
      const faces: [number, number, number][][] = [
        [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]],
        [[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]],
        [[x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]],
      ]
      for (const f of faces) {
        const p = f.map((v) => iso(v[0], v[1], v[2]))
        tris.push(`M${pt(p[0])}L${pt(p[1])}L${pt(p[2])}Z`, `M${pt(p[0])}L${pt(p[2])}L${pt(p[3])}Z`)
      }
    }
    // the answer: the tower's top, outlined, with its numbered callout
    const ans = [iso(0, 0, 4), iso(3, 0, 4), iso(3, 2, 4), iso(0, 2, 4)].map(pt).join(' ')
    const pin = iso(1.5, 1, 4)
    const xs = cubes.flatMap(([x, y]) => [iso(x, y + 1, 0)[0], iso(x + 1, y, 0)[0]])
    return { voxels, tris, ans, pin, minX: Math.min(...xs) - 12, maxX: Math.max(...xs) + 12 }
  }, [])
}

export default function Welcome({ onOpen, onWarehouse, onSplats, onRoom, apiOk }: {
  onOpen: () => void; onWarehouse: () => void; onSplats: () => void; onRoom: () => void; apiOk: boolean | null
}) {
  const ill = useIllustration()
  const top = -4 * S - 96
  return (
    <div className="welcome">
      <figure className="welcome-art" aria-label="A triangle mesh rebuilt as voxels, then answered about">
        <svg viewBox={`${ill.minX} ${top} ${ill.maxX - ill.minX} ${6.2 * S + 8 - top}`} role="img">
          <g className="w-tris">{ill.tris.map((d, i) => <path key={i} d={d} />)}</g>
          <g className="w-vox">
            {ill.voxels.map((v, i) => (
              <g key={i} style={{ animationDelay: `${0.9 + v.z * 0.42 + (i % 7) * 0.015}s` }}>
                {v.left ? <polygon className="f-l" points={v.left} /> : null}
                {v.right ? <polygon className="f-r" points={v.right} /> : null}
                {v.top ? <polygon className="f-t" points={v.top} /> : null}
              </g>
            ))}
          </g>
          <g className="w-ans">
            <polygon points={ill.ans} />
            <line x1={ill.pin[0]} y1={ill.pin[1]} x2={ill.pin[0]} y2={ill.pin[1] - 56} />
            <g transform={`translate(${ill.pin[0]} ${ill.pin[1] - 70})`}>
              <rect x={-14} y={-14} width={178} height={28} rx={14} />
              <circle cx={0} cy={0} r={10} />
              <text x={0} y={4.4} textAnchor="middle" className="n">1</text>
              <text x={18} y={5} className="t">14′ 2″ clear above</text>
            </g>
          </g>
        </svg>
        <figcaption>
          <span className="w-step s1">Triangles and points</span>
          <span className="w-step s2">Voxels</span>
          <span className="w-step s3">Answers</span>
        </figcaption>
      </figure>

      <div className="welcome-copy">
        <h1>Ask any 3D model, point cloud or digital twin.</h1>
        <p>
          Open Reality Twin turns triangles and points into voxels, builds an OpenUSD scene graph from them,
          and answers spatial questions: what fits, what is in the way, how much clearance, how to get there.
        </p>
        <div className="welcome-actions">
          <button type="button" className="btn primary" onClick={onOpen}>Open a file</button>
          <button type="button" className="btn" onClick={onWarehouse}>Try the warehouse twin</button>
        </div>
        <dl className="welcome-kinds">
          <div><dt>3D models</dt><dd>IFC, Revit, DWG, STEP, glTF, OBJ, FBX</dd></div>
          <div><dt>Point clouds</dt><dd>E57, LAS / LAZ, PLY, PCD, PTS</dd></div>
          <div><dt>Digital twins</dt><dd>Gaussian splats, live operations</dd></div>
        </dl>
        <p className="welcome-more">
          Or open a <button type="button" className="link" onClick={onSplats}>splat capture</button> or
          a <button type="button" className="link" onClick={onRoom}>room scan</button>. Drop files anywhere.
          {apiOk === false ? ' The spatial engine is offline: models are read and voxelized in the browser.' : ''}
        </p>
      </div>
    </div>
  )
}

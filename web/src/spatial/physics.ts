/**
 * Sim-ready twin: a material, friction and mass for every object, and a MuJoCo scene (MJCF) of the
 * model, after the "physics for robots" workflow (scan -> classes -> materials -> simulator) shown in
 * NEURONES 3D's demos. Masses are estimates: box volume x solid fraction x density, marked as such.
 */
import type { SceneDoc, SceneObject } from '../viewer/VoxelModel'

export type Material = { density: number; friction: number; rgba: string }

/** density kg/m³, sliding friction (Coulomb, against concrete-like surfaces) */
export const MATERIALS: Record<string, Material> = {
  steel: { density: 7850, friction: 0.6, rgba: '0.55 0.58 0.62 1' },
  'galvanised steel': { density: 7850, friction: 0.55, rgba: '0.7 0.72 0.75 1' },
  aluminium: { density: 2700, friction: 0.45, rgba: '0.8 0.8 0.82 1' },
  brass: { density: 8500, friction: 0.5, rgba: '0.8 0.65 0.3 1' },
  concrete: { density: 2400, friction: 0.7, rgba: '0.62 0.61 0.58 1' },
  wood: { density: 550, friction: 0.5, rgba: '0.62 0.46 0.3 1' },
  cardboard: { density: 250, friction: 0.45, rgba: '0.75 0.62 0.42 1' },
  plastic: { density: 950, friction: 0.35, rgba: '0.35 0.45 0.65 1' },
  gypsum: { density: 800, friction: 0.5, rgba: '0.85 0.84 0.8 1' },
  glass: { density: 2500, friction: 0.4, rgba: '0.7 0.85 0.9 0.4' },
  rubber: { density: 1100, friction: 0.9, rgba: '0.15 0.15 0.15 1' },
  mixed: { density: 1000, friction: 0.5, rgba: '0.5 0.5 0.5 1' },
}

/** material and the solid share of the bounding box, per class (set so typical items weigh about right:
 * an 89 ft run of 24 ft pallet rack ~4 t, a 4 in water-filled steel pipe ~24 kg/m, a pallet ~22 kg) */
const CLASS_DEFAULT: Record<string, [material: string, fill: number, movable: boolean]> = {
  column: ['steel', 0.06, false], rack: ['steel', 0.0012, false], load: ['cardboard', 0.6, true],
  forklift: ['steel', 0.065, true], pallet: ['wood', 0.22, true], furniture: ['wood', 0.15, true],
  chair: ['plastic', 0.05, true], table: ['wood', 0.06, true], partition: ['gypsum', 0.9, false],
  pipe: ['steel', 0.2, false], sprinkler: ['brass', 0.3, false], hanger: ['steel', 0.2, false],
  duct: ['galvanised steel', 0.006, false], diffuser: ['aluminium', 0.05, false], conduit: ['steel', 0.15, false],
  cable_tray: ['steel', 0.04, false], light: ['aluminium', 0.08, false], equipment: ['steel', 0.15, false],
  mep: ['steel', 0.1, false], wall: ['concrete', 1, false], floor: ['concrete', 1, false], ceiling: ['gypsum', 1, false],
  object: ['mixed', 0.3, true], unclassified: ['mixed', 0.3, false],
}

export type Attrs = { material?: string; condition?: string; notes?: string; reviewed?: string }

export function defaultMaterial(cls: string): string {
  return (CLASS_DEFAULT[cls] ?? CLASS_DEFAULT.unclassified)[0]
}

export type Physical = { material: string; friction: number; density: number; volume: number; mass: number; movable: boolean }

/** Material, friction and estimated mass (kg) of an object; `unit`: metres per scene unit. */
export function physicalOf(o: SceneObject, unit: number, attrs?: Attrs): Physical {
  const [defMat, fill, movable] = CLASS_DEFAULT[o.class] ?? CLASS_DEFAULT.unclassified
  const material = attrs?.material && MATERIALS[attrs.material] ? attrs.material : defMat
  const m = MATERIALS[material]
  const size = [0, 1, 2].map((k) => Math.max(0.01, (o.bbox_max[k] - o.bbox_min[k]) * unit))
  const volume = size[0] * size[1] * size[2]
  return { material, friction: m.friction, density: m.density, volume, mass: volume * fill * m.density, movable }
}

const f3 = (v: number) => (Math.round(v * 1000) / 1000).toString()
const esc = (s: string) => s.replace(/[^A-Za-z0-9_.-]/g, '_')

/**
 * A MuJoCo scene: the floor and walls from the envelope, fixed structure and MEP as static boxes, movable
 * things (pallets, loads, forklifts) as free bodies with their mass and friction. Z-up metres, floor at 0.
 */
export function toMJCF(doc: SceneDoc, unit: number, attrs: (id: string) => Attrs | undefined, name = 'open reality twin'): string {
  const env = (doc.envelope ?? {}) as { floor_z?: number; clear_height?: number; footprint?: number[] }
  const fz = Number(env.floor_z ?? 0)
  const lines: string[] = []
  const used = new Set<string>()
  const body: string[] = []
  let xmin = Infinity, ymin = Infinity, xmax = -Infinity, ymax = -Infinity
  for (const o of doc.objects) {
    const p = physicalOf(o, unit, attrs(o.id))
    used.add(p.material)
    const c = [0, 1, 2].map((k) => ((o.bbox_min[k] + o.bbox_max[k]) / 2 - (k === 2 ? fz : 0)) * unit)
    const h = [0, 1, 2].map((k) => Math.max(0.005, ((o.bbox_max[k] - o.bbox_min[k]) / 2) * unit))
    xmin = Math.min(xmin, o.bbox_min[0] * unit); ymin = Math.min(ymin, o.bbox_min[1] * unit)
    xmax = Math.max(xmax, o.bbox_max[0] * unit); ymax = Math.max(ymax, o.bbox_max[1] * unit)
    const geom = `type="box" size="${h.map(f3).join(' ')}" friction="${p.friction} 0.005 0.0001" material="${esc(p.material)}"`
    const note = `<!-- ${o.class}${o.mep?.size ? ` ${String(o.mep.size).replace(/--/g, '-')}` : ''}, ${p.material}, ~${Math.round(p.mass)} kg (estimate) -->`
    if (p.movable) {
      body.push(`    <body name="${esc(o.id)}" pos="${c.map(f3).join(' ')}"> ${note}`)
      body.push(`      <freejoint/>`)
      body.push(`      <geom ${geom} mass="${f3(Math.max(0.1, p.mass))}"/>`)
      body.push(`    </body>`)
    } else {
      body.push(`    <geom name="${esc(o.id)}" pos="${c.map(f3).join(' ')}" ${geom} contype="1" conaffinity="1"/> ${note}`)
    }
  }
  const fp = env.footprint
  const L = fp ? fp[0] * unit : Math.max(1, xmax - xmin), W = fp ? fp[1] * unit : Math.max(1, ymax - ymin)
  const ox = Number.isFinite(xmin) ? xmin : 0, oy = Number.isFinite(ymin) ? ymin : 0
  const H = Number(env.clear_height ?? 4) * unit
  used.add('concrete')
  lines.push(`<mujoco model="${esc(name)}">`)
  lines.push(`  <!-- Exported by Open Reality Twin. Masses are estimates (box volume x solid share x density); check before use. -->`)
  lines.push(`  <compiler angle="degree"/>`)
  lines.push(`  <option gravity="0 0 -9.81" timestep="0.002"/>`)
  lines.push(`  <visual><headlight ambient="0.4 0.4 0.4"/></visual>`)
  lines.push(`  <asset>`)
  for (const m of [...used].sort()) lines.push(`    <material name="${esc(m)}" rgba="${MATERIALS[m]?.rgba ?? '0.5 0.5 0.5 1'}"/>`)
  lines.push(`  </asset>`)
  lines.push(`  <worldbody>`)
  lines.push(`    <light pos="${f3(ox + L / 2)} ${f3(oy + W / 2)} ${f3(H + 5)}" dir="0 0 -1" diffuse="0.8 0.8 0.8"/>`)
  lines.push(`    <geom name="floor" type="plane" pos="${f3(ox + L / 2)} ${f3(oy + W / 2)} 0" size="${f3(L / 2 + 2)} ${f3(W / 2 + 2)} 0.1" friction="0.7 0.005 0.0001" material="concrete"/>`)
  const t = 0.1
  const walls: [string, number, number, number, number][] = [
    ['wall_south', ox + L / 2, oy - t, L / 2 + t, t], ['wall_north', ox + L / 2, oy + W + t, L / 2 + t, t],
    ['wall_west', ox - t, oy + W / 2, t, W / 2], ['wall_east', ox + L + t, oy + W / 2, t, W / 2],
  ]
  for (const [n, x, y, hx, hy] of walls) lines.push(`    <geom name="${n}" type="box" pos="${f3(x)} ${f3(y)} ${f3(H / 2)}" size="${f3(hx)} ${f3(hy)} ${f3(H / 2)}" material="concrete" rgba="0.8 0.8 0.78 0.25"/>`)
  lines.push(...body)
  lines.push(`  </worldbody>`)
  lines.push(`</mujoco>`)
  return lines.join('\n') + '\n'
}

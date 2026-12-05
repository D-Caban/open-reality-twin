/**
 * The scene graph as an OpenUSD stage: one prim per object under /World, grouped the way a SimReady
 * asset library groups them (architecture, storage, equipment, MEP by system, furniture). The Stage
 * panel, the Properties panel and the .usda export all use these paths, so a prim path means the same
 * thing everywhere.
 */
import type { SceneDoc, SceneObject } from '../viewer/VoxelModel'

export type StageGroup = { id: string; label: string; classes: string[] }

export const STAGE_GROUPS: StageGroup[] = [
  { id: 'Architecture', label: 'Architecture', classes: ['floor', 'wall', 'ceiling', 'column', 'partition'] },
  { id: 'Storage', label: 'Storage', classes: ['rack', 'load', 'pallet'] },
  { id: 'Equipment', label: 'Equipment', classes: ['forklift', 'equipment'] },
  { id: 'MEP', label: 'MEP systems', classes: ['pipe', 'sprinkler', 'hanger', 'duct', 'diffuser', 'conduit', 'cable_tray', 'light', 'mep'] },
  { id: 'Furniture', label: 'Furniture', classes: ['furniture', 'chair', 'table'] },
  { id: 'Objects', label: 'Other objects', classes: [] },
]

const BY_CLASS = new Map(STAGE_GROUPS.flatMap((g) => g.classes.map((c) => [c, g.id] as const)))

/** a valid USD prim name */
export const primName = (s: string) => {
  const n = s.replace(/[^A-Za-z0-9_]/g, '_')
  return /^[0-9]/.test(n) ? `_${n}` : n || '_'
}

export const groupOf = (o: SceneObject) => BY_CLASS.get(o.class) ?? (o.mep ? 'MEP' : 'Objects')

/** /World/<Group>/<class or MEP system>/<id> */
export function primPath(o: SceneObject): string {
  const g = groupOf(o)
  const sub = g === 'MEP' ? o.mep?.system ?? o.class : o.class
  return `/World/${g}/${primName(sub)}/${primName(o.id)}`
}

export type StageBranch = { key: string; label: string; colour?: string; items: number[] }
export type StageNode = { group: StageGroup; branches: StageBranch[]; count: number }

/** objects (scene indices) by group, then by class (MEP: by system) */
export function stageTree(doc: SceneDoc | null): StageNode[] {
  if (!doc) return []
  const sys = new Map((doc.systems ?? []).map((s) => [s.id, s]))
  const nodes = new Map<string, Map<string, StageBranch>>()
  doc.objects.forEach((o, k) => {
    const g = groupOf(o)
    const bkey = g === 'MEP' ? o.mep?.system ?? o.class : o.class
    let br = nodes.get(g)
    if (!br) nodes.set(g, (br = new Map()))
    let b = br.get(bkey)
    if (!b) {
      const s = g === 'MEP' ? sys.get(bkey) : undefined
      b = { key: bkey, label: s ? s.label : bkey.replace(/_/g, ' '), colour: s?.colour, items: [] }
      br.set(bkey, b)
    }
    b.items.push(k)
  })
  return STAGE_GROUPS.filter((g) => nodes.has(g.id)).map((group) => {
    const branches = [...nodes.get(group.id)!.values()].sort((a, b) => b.items.length - a.items.length)
    return { group, branches, count: branches.reduce((s, b) => s + b.items.length, 0) }
  })
}

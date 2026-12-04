/** Instant search over the scene graph for the prompt bar: ids, classes, MEP systems and sizes. */
import type { SceneDoc } from '../viewer/VoxelModel'

export type Hit = { key: string; label: string; sub: string; indices: number[]; colour?: string }

const nice = (c: string) => c.replace(/_/g, ' ')

export function searchScene(doc: SceneDoc | null, query: string, limit = 7): Hit[] {
  const q = query.trim().toLowerCase()
  if (!doc || q.length < 1 || q.split(/\s+/).length > 4) return []
  const out: Hit[] = []
  const objs = doc.objects
  // systems: "fp1", "sprinkler", "hvac", "supply air"
  for (const s of doc.systems ?? []) {
    const hay = `${s.id} ${s.type} ${s.label}`.toLowerCase()
    if (hay.includes(q)) {
      const idx = s.elements.map((id) => objs.findIndex((o) => o.id === id)).filter((k) => k >= 0)
      out.push({ key: `sys:${s.id}`, label: `${s.label}`, sub: `${s.id} · ${s.elements.length} elements`, indices: idx, colour: s.colour })
    }
  }
  // a class: "rack", "column", "duct", "light"
  const classes = new Map<string, number[]>()
  objs.forEach((o, k) => {
    const c = o.class.toLowerCase()
    if (nice(c).includes(q) || (q.length > 3 && q.endsWith('s') && nice(c).includes(q.slice(0, -1)))) classes.set(c, [...(classes.get(c) ?? []), k])
  })
  for (const [c, idx] of classes) out.push({ key: `cls:${c}`, label: `All ${nice(c)}s`, sub: `${idx.length} in the model`, indices: idx })
  // ids and sizes: "r2", "m14", '4"', "24 x 16"
  objs.forEach((o, k) => {
    const id = o.id.toLowerCase()
    const size = String(o.mep?.size ?? '').toLowerCase()
    if (id === q || (id.startsWith(q) && /\d/.test(q)) || (size && q.length > 1 && size.includes(q))) {
      out.push({ key: `obj:${o.id}`, label: `${o.id} · ${nice(o.class)}`, sub: o.mep?.size ? `${o.mep.size}${o.mep.system ? ` · ${o.mep.system}` : ''}` : 'object', indices: [k] })
    }
  })
  // exact id first, then systems / classes, then the rest
  out.sort((a, b) => Number(b.key === `obj:${q.toUpperCase()}`) - Number(a.key === `obj:${q.toUpperCase()}`))
  return out.slice(0, limit)
}

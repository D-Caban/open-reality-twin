/** Instant search over the scene graph for the prompt bar: ids, classes, MEP systems and sizes. */
import { classOfWord } from '../kg/words'
import type { SceneDoc } from '../viewer/VoxelModel'

export type Hit = { key: string; label: string; sub: string; indices: number[]; colour?: string }

const nice = (c: string) => c.replace(/_/g, ' ')

type FilterOpts = { unit?: number; attrs?: (id: string) => Record<string, string | undefined> | undefined }

const FILTER_TERM = /^([a-z_]+)\s*(:|<=|>=|<|>|=|!=)\s*(.+)$/

/**
 * Structured filters, as in point-cloud query bars: `class:rack AND conf<80`, `system:FP1 OR class:duct`,
 * `material:steel`, `height>10` (ft), `reviewed:no`. Terms join with AND (or a space) and OR.
 */
export function filterScene(doc: SceneDoc | null, query: string, opts: FilterOpts = {}): Hit | null {
  if (!doc || !/[a-z_]\s*(:|<|>|=)/i.test(query)) return null
  const ors = query.split(/\s+OR\s+|\s*\|\|\s*/i).map((g) => g.split(/\s+AND\s+|\s*&&\s*|\s+(?=[a-z_]+\s*(?::|<|>|=))/i).map((t) => t.trim()).filter(Boolean))
  const terms = ors.map((g) => g.map((t) => FILTER_TERM.exec(t.toLowerCase())))
  if (terms.some((g) => !g.length || g.some((m) => !m))) return null
  const unit = opts.unit ?? 1
  const val = (o: SceneDoc['objects'][number], key: string): string | number | undefined => {
    const a = opts.attrs?.(o.id)
    switch (key) {
      case 'class': case 'category': return a?.category ?? o.class
      case 'id': return o.id
      case 'system': case 'sys': return o.mep?.system
      case 'size': return o.mep?.size
      case 'kind': return o.mep?.kind
      case 'conf': case 'confidence': return typeof o.confidence === 'number' ? Math.round(o.confidence * 100) : undefined
      case 'material': return a?.material
      case 'condition': return a?.condition
      case 'reviewed': return a?.reviewed ?? 'no'
      case 'height': case 'h': return o.dims?.height !== undefined ? (o.dims.height * unit) / 0.3048 : undefined
      case 'bottom': case 'elev': return ((o.bbox_min[2] - Number((doc.envelope as { floor_z?: number } | undefined)?.floor_z ?? 0)) * unit) / 0.3048
      default: return (o as Record<string, unknown>)[key] as string | number | undefined
    }
  }
  const test = (o: SceneDoc['objects'][number], m: RegExpExecArray) => {
    const [, key, op, raw] = m
    const v = val(o, key)
    if (v === undefined || v === null) return op === '!=' || (key === 'reviewed' && raw === 'no')
    if (op === ':' || op === '=' || op === '!=') {
      const s = String(v).toLowerCase().replace(/_/g, ' ')
      const want = raw.replace(/_/g, ' ').replace(/s$/, '')
      const hit = s === raw.replace(/_/g, ' ') || s.startsWith(want) || (op === ':' && s.includes(want))
      return op === '!=' ? !hit : hit
    }
    const n = Number(v), r = Number(raw.replace(/%|ft|'|′/g, ''))
    if (!Number.isFinite(n) || !Number.isFinite(r)) return false
    return op === '<' ? n < r : op === '>' ? n > r : op === '<=' ? n <= r : n >= r
  }
  const indices: number[] = []
  doc.objects.forEach((o, k) => { if (terms.some((g) => g.every((m) => test(o, m!)))) indices.push(k) })
  return { key: `filter:${query}`, label: `${indices.length} match${indices.length === 1 ? '' : 'es'}`, sub: query.trim(), indices }
}

export function searchScene(doc: SceneDoc | null, query: string, limit = 7, opts: FilterOpts = {}): Hit[] {
  const f = filterScene(doc, query, opts)
  if (f) return [f]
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
  const named = q.length > 2 ? classOfWord(q) : null // "crates", "boxes", "luminaires": the ontology's synonyms
  objs.forEach((o, k) => {
    const c = o.class.toLowerCase()
    if (nice(c).includes(q) || (q.length > 3 && q.endsWith('s') && nice(c).includes(q.slice(0, -1))) || named === c) classes.set(c, [...(classes.get(c) ?? []), k])
  })
  for (const [c, idx] of classes) out.push({ key: `cls:${c}`, label: named === c && !nice(c).includes(q.replace(/e?s$/, '')) ? `All ${nice(c)}s (${q})` : `All ${nice(c)}s`, sub: `${idx.length} in the model`, indices: idx })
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

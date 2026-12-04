/**
 * The scan's knowledge graph in the page: a dictionary-encoded triple table (knowledge.json, built by
 * `python -m app.knowledge build`: the networkx graph as RDF, the OWL ontology, and everything the
 * reasoner inferred), indexed three ways for SPARQL.
 */
export type Term = string | number | boolean | { s: string }

export type Vocab = {
  classes: Record<string, { label: string | null; alt: string[]; parents: string[] }>
  properties: Record<string, { label: string | null; kind: string; comment: string | null; inverse?: string }>
}

export type Finding = { rule: string; about: string; other?: string; severity: string; message: string }

export type KnowledgeJson = {
  version: number
  scene: string
  prefixes: Record<string, string>
  terms: Term[]
  triples: number[]
  asserted: number
  vocab: Vocab
  findings: Finding[]
  rule_engine: string
  reasoner: string
  stats: Record<string, unknown>
}

export const keyOf = (t: Term): string =>
  typeof t === 'string' ? `i:${t}` : typeof t === 'number' ? `n:${t}` : typeof t === 'boolean' ? `b:${t}` : `s:${t.s}`

type Index = Map<number, Map<number, number[]>>

function add(ix: Index, a: number, b: number, c: number) {
  let m = ix.get(a)
  if (!m) ix.set(a, (m = new Map()))
  const l = m.get(b)
  if (l) l.push(c)
  else m.set(b, [c])
}

export class TripleStore {
  readonly terms: Term[]
  readonly ids = new Map<string, number>()
  readonly spo: Index = new Map()
  readonly pos: Index = new Map()
  readonly osp: Index = new Map()
  readonly size: number
  readonly asserted: number
  readonly k: KnowledgeJson

  constructor(k: KnowledgeJson) {
    this.k = k
    this.terms = k.terms
    // the same value can arrive twice (4 and 4.0): one id per value
    const canon: number[] = k.terms.map((t, i) => {
      const key = keyOf(t)
      const have = this.ids.get(key)
      if (have !== undefined) return have
      this.ids.set(key, i)
      return i
    })
    const seen = new Set<string>()
    let n = 0
    const t = k.triples
    for (let i = 0; i < t.length; i += 3) {
      const s = canon[t[i]], p = canon[t[i + 1]], o = canon[t[i + 2]]
      const key = `${s} ${p} ${o}`
      if (seen.has(key)) continue
      seen.add(key)
      add(this.spo, s, p, o)
      add(this.pos, p, o, s)
      add(this.osp, o, s, p)
      n++
    }
    this.size = n
    this.asserted = k.asserted
  }

  id(t: Term): number | undefined {
    return this.ids.get(keyOf(t))
  }

  /** every triple matching the bound positions */
  *match(s?: number, p?: number, o?: number): Generator<[number, number, number]> {
    if (s !== undefined) {
      const m = this.spo.get(s)
      if (!m) return
      if (p !== undefined) {
        for (const x of m.get(p) ?? []) if (o === undefined || x === o) yield [s, p, x]
      } else for (const [pp, os] of m) for (const x of os) if (o === undefined || x === o) yield [s, pp, x]
      return
    }
    if (p !== undefined) {
      const m = this.pos.get(p)
      if (!m) return
      if (o !== undefined) for (const x of m.get(o) ?? []) yield [x, p, o]
      else for (const [oo, ss] of m) for (const x of ss) yield [x, p, oo]
      return
    }
    if (o !== undefined) {
      const m = this.osp.get(o)
      if (!m) return
      for (const [ss, ps] of m) for (const x of ps) yield [ss, x, o]
      return
    }
    for (const [ss, m] of this.spo) for (const [pp, os] of m) for (const x of os) yield [ss, pp, x]
  }

  /** a rough count for join ordering */
  estimate(s?: number, p?: number, o?: number): number {
    if (s !== undefined && p !== undefined) return this.spo.get(s)?.get(p)?.length ?? 0
    if (p !== undefined && o !== undefined) return this.pos.get(p)?.get(o)?.length ?? 0
    if (s !== undefined) { let n = 0; for (const l of this.spo.get(s)?.values() ?? []) n += l.length; return n }
    if (o !== undefined) { let n = 0; for (const l of this.osp.get(o)?.values() ?? []) n += l.length; return n }
    if (p !== undefined) { let n = 0; for (const l of this.pos.get(p)?.values() ?? []) n += l.length; return n }
    return this.size
  }

  /** the class a word names: its label or a synonym (skos:altLabel), singular or plural */
  classFor(word: string): string | null {
    const w = word.toLowerCase().trim()
    const forms = new Set([w, w.replace(/ies$/, 'y'), w.replace(/es$/, ''), w.replace(/s$/, '')])
    for (const [iri, c] of Object.entries(this.k.vocab.classes)) {
      for (const l of [c.label, ...c.alt]) if (l && forms.has(l.toLowerCase())) return iri
    }
    return null
  }
}

/** Turtle of the asserted triples (instance data and ontology), for download. */
export function toTurtle(st: TripleStore): string {
  const lines = Object.entries(st.k.prefixes).map(([p, ns]) => `@prefix ${p}: <${ns}> .`)
  lines.push('', `# ${st.k.scene}: ${st.asserted} asserted triples (load ontology.ttl and run an OWL 2 RL reasoner for the inferred ones)`, '')
  const fmt = (t: Term) => (typeof t === 'string' ? t : typeof t === 'object' ? JSON.stringify(t.s) : String(t))
  const t = st.k.triples
  for (let i = 0; i < st.asserted * 3; i += 3) lines.push(`${fmt(st.terms[t[i]])} ${st.terms[t[i + 1]] === 'rdf:type' ? 'a' : fmt(st.terms[t[i + 1]])} ${fmt(st.terms[t[i + 2]])} .`)
  return lines.join('\n') + '\n'
}

/** Claude's tools over the knowledge graph, and the few lines of the prompt that describe it. */
import type { PageTool } from '../ask/engine'
import { plain, runSparql } from './sparql'
import type { Term, TripleStore } from './store'

const KEY_PROPS = ['ort:storedIn', 'ort:inSlot', 'ort:slotOf', 'ort:on', 'ort:supports', 'ort:level', 'ort:bay', 'ort:side', 'ort:position', 'ort:occupied',
  'ort:partOf', 'ort:connectsTo', 'ort:hangsFrom', 'ort:locatedIn', 'ort:inAisle', 'ort:accessedFrom', 'ort:over', 'ort:adjacentTo', 'ort:between',
  'ort:nearestDoor', 'ort:travelFt', 'ort:bottomFt', 'ort:topFt', 'ort:heightFt', 'ort:lengthFt', 'ort:widthFt', 'ort:volumeCuFt', 'ort:xFt', 'ort:yFt',
  'ort:nominalSize', 'ort:runLengthFt', 'ort:utilization', 'ort:slotsTotal', 'ort:slotsOccupied', 'ort:confidence', 'ort:className', 'rdfs:label']

export function kgPrompt(st: TripleStore): string {
  const cls = Object.entries(st.k.vocab.classes)
    .filter(([iri]) => iri.startsWith('ort:') && iri !== 'ort:PhysicalObject')
    .map(([iri, c]) => `${iri}${c.alt.length ? ` (${c.alt.slice(0, 4).join(', ')})` : ''}`)
  return `

Knowledge graph: ${st.size.toLocaleString()} RDF triples about this scan (${(st.size - st.asserted).toLocaleString()} inferred by OWL 2 RL reasoning: subclasses, inverses, transitive locatedIn / partOf, defined classes), plus rule findings. Query it with sparql_query (SPARQL SELECT / ASK, prefixes ort: and site: are predefined) whenever a question counts, filters or relates things; describe_entity shows one thing's facts. Instances are site:<id> (site:R2, site:L12; rack slots site:R2-B3-L2-A1). Every load (a crate / box on a pallet or in a rack slot) is an ort:Load with ort:storedIn its rack, ort:inSlot its slot, ort:level, ort:bay, ort:side, ort:position, or ort:on its floor pallet. Classes: ${cls.join('; ')}. Inferred classes: ort:RackedLoad, ort:FloorLoad, ort:LoadedPallet, ort:OccupiedSlot, ort:FireProtectionElement; superclasses ort:Goods, ort:MEPElement, ort:StorageEquipment, ort:PhysicalObject. Properties: ${KEY_PROPS.join(', ')}; ort:Finding has ort:rule, ort:severity, ort:message, ort:about. Lengths in feet; heights above the floor. Example: SELECT ?rack (COUNT(?l) AS ?n) WHERE { ?l a ort:Load ; ort:storedIn ?rack } GROUP BY ?rack`
}

const idOf = (t: Term | null) => (typeof t === 'string' && t.startsWith('site:') ? t.slice(5) : null)

export function kgTools(store: () => TripleStore | null): PageTool[] {
  return [
    {
      name: 'sparql_query',
      description: 'Run a SPARQL SELECT or ASK query on the scan\'s knowledge graph (asserted and inferred triples). Prefixes ort: (vocabulary), site: (instances), rdf:, rdfs:, owl:, xsd:, skos: are predefined. Supports FILTER, OPTIONAL, UNION, BIND, VALUES, [NOT] EXISTS, property paths (/ ^ * + ?), GROUP BY, COUNT / SUM / AVG / MIN / MAX, ORDER BY, LIMIT. Returns up to 200 rows; IRIs as prefixed names.',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      execute: (i) => {
        const st = store()
        if (!st) throw new Error('No knowledge graph is loaded for this scan')
        const r = runSparql(st, String(i.query ?? ''), { maxRows: 200 })
        if (r.boolean !== undefined) return { boolean: r.boolean }
        const ids = [...new Set(r.rows.flatMap((row) => Object.values(row).map(idOf).filter((x): x is string => !!x)))].slice(0, 60)
        return {
          vars: r.vars, count: r.rows.length, truncated: !!r.truncated,
          rows: r.rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, plain(v)]))),
          // for highlighting in the 3-D view
          objects: ids.map((id) => ({ id })),
        }
      },
    },
    {
      name: 'describe_entity',
      description: 'Everything the knowledge graph says about one thing (an id like R2, L12, M14, FP1, A2, a slot like R2-B3-L2-A1, or a class like ort:Load): its classes (inferred too), values, and relations in and out (first 20 per relation, with counts).',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      execute: (i) => {
        const st = store()
        if (!st) throw new Error('No knowledge graph is loaded for this scan')
        let raw = String(i.id ?? '').trim()
        if (!raw.includes(':')) raw = `site:${raw.toUpperCase().startsWith('R') && raw.includes('-') ? raw.toUpperCase() : raw.toUpperCase()}`
        const id = st.id(raw)
        if (id === undefined) throw new Error(`Nothing called ${raw} in the knowledge graph`)
        const out: Record<string, (string | number | boolean | null)[] | { count: number; first: (string | number | boolean | null)[] }> = {}
        const inn: Record<string, { count: number; first: (string | number | boolean | null)[] }> = {}
        const add = (o: Record<string, unknown>, k: string, v: string | number | boolean | null) => {
          const cur = (o[k] ??= { count: 0, first: [] }) as { count: number; first: unknown[] }
          cur.count++
          if (cur.first.length < 20) cur.first.push(v)
        }
        for (const [, p, o] of st.match(id)) add(out, String(st.terms[p]), plain(st.terms[o]))
        for (const [s, p] of st.match(undefined, undefined, id)) add(inn, String(st.terms[p]), plain(st.terms[s]))
        const flat = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).map(([k, v]) => {
          const x = v as { count: number; first: unknown[] }
          return [k, x.count === x.first.length ? x.first : { count: x.count, first: x.first }]
        }))
        return { id: raw, facts: flat(out), referenced_by: flat(inn), objects: idOf(raw) ? [{ id: idOf(raw) }] : [] }
      },
    },
  ]
}

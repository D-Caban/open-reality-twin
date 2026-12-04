/**
 * SPARQL in the page, over the knowledge graph's triples (asserted and inferred).
 *
 * Supported: PREFIX; SELECT [DISTINCT] (*, variables, (expression AS ?v)); ASK; WHERE groups with triple
 * patterns (`a`, `;`, `,`), FILTER, OPTIONAL, UNION, BIND, VALUES, nested groups; property paths (iri, ^iri,
 * p/q, p|q, p*, p+, p?); GROUP BY, HAVING, COUNT / SUM / AVG / MIN / MAX / SAMPLE / GROUP_CONCAT
 * (DISTINCT too); ORDER BY ASC / DESC; LIMIT / OFFSET; functions STR, LCASE, UCASE, STRLEN, CONTAINS,
 * STRSTARTS, STRENDS, REGEX, REPLACE, CONCAT, ABS, ROUND, CEIL, FLOOR, IF, COALESCE, BOUND, isIRI,
 * isLiteral, isNumeric, xsd:integer / xsd:decimal casts. Not supported: named graphs, SERVICE, MINUS,
 * sub-queries, updates.
 */
import { keyOf, type Term, type TripleStore } from './store'

// ---------------------------------------------------------------------------------------------- lexer
type Tok = { t: 'iri' | 'pname' | 'var' | 'str' | 'num' | 'word' | 'p' | 'lang'; v: string }

function lex(q: string): Tok[] {
  const out: Tok[] = []
  const re = /\s+|#[^\n]*|<([^<>"{}|^`\\\s]*)>|([?$][A-Za-z_][\w]*)|"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(\d+\.\d*(?:[eE][+-]?\d+)?|\.\d+|\d+(?:[eE][+-]?\d+)?)|(@[a-zA-Z]+(?:-[a-zA-Z0-9]+)*)|([A-Za-z][\w-]*)?:((?:[\w-]|\.(?=[\w-]))*)|([A-Za-z_][\w]*)|(\^\^|&&|\|\||!=|<=|>=|[{}().;,*=<>!+\-/^|?\[\]])/y
  let i = 0
  while (i < q.length) {
    re.lastIndex = i
    const m = re.exec(q)
    if (!m) throw new Error(`SPARQL: cannot read "${q.slice(i, i + 20)}"`)
    i = re.lastIndex
    if (m[1] !== undefined) out.push({ t: 'iri', v: m[1] })
    else if (m[2]) out.push({ t: 'var', v: m[2].slice(1) })
    else if (m[3] !== undefined) out.push({ t: 'str', v: unesc(m[3]) })
    else if (m[4] !== undefined) out.push({ t: 'str', v: unesc(m[4]) })
    else if (m[5]) out.push({ t: 'num', v: m[5] })
    else if (m[6]) out.push({ t: 'lang', v: m[6] })
    else if (m[8] !== undefined) out.push({ t: 'pname', v: `${m[7] ?? ''}:${m[8]}` })
    else if (m[9]) out.push({ t: 'word', v: m[9] })
    else if (m[10]) out.push({ t: 'p', v: m[10] })
  }
  return out
}
const unesc = (s: string) => s.replace(/\\(.)/g, (_, c: string) => ({ n: '\n', t: '\t', r: '\r' } as Record<string, string>)[c] ?? c)

// ---------------------------------------------------------------------------------------------- AST
type Node = { var: string } | { term: Term }
type Path = { iri: string } | { var: string } | { inv: Path } | { seq: Path[] } | { alt: Path[] } | { mod: '*' | '+' | '?'; path: Path }
type TP = { s: Node; p: Path; o: Node }
type Expr =
  | { k: 'var'; v: string } | { k: 'const'; v: Term } | { k: 'op'; op: string; a: Expr; b: Expr } | { k: 'not'; a: Expr } | { k: 'neg'; a: Expr }
  | { k: 'call'; f: string; args: Expr[] } | { k: 'agg'; f: string; distinct: boolean; arg: Expr | null; sep?: string } | { k: 'in'; a: Expr; list: Expr[]; not: boolean }
  | { k: 'exists'; g: Pat[]; not: boolean }
type Pat = { k: 'tp'; tp: TP } | { k: 'filter'; e: Expr } | { k: 'optional'; g: Pat[] } | { k: 'union'; gs: Pat[][] } | { k: 'bind'; e: Expr; v: string } | { k: 'group'; g: Pat[] } | { k: 'values'; vars: string[]; rows: (Term | null)[][] }
type Query = {
  type: 'select' | 'ask'; distinct: boolean; star: boolean; proj: { v: string; e?: Expr }[]; where: Pat[]
  groupBy: Expr[]; having: Expr[]; order: { e: Expr; desc: boolean }[]; limit: number | null; offset: number
}

const AGG = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'SAMPLE', 'GROUP_CONCAT'])

function parse(src: string, prefixes: Record<string, string>): Query {
  const tk = lex(src)
  let i = 0
  const pfx: Record<string, string> = { ...prefixes }
  const peek = (o = 0) => tk[i + o]
  const isP = (v: string, o = 0) => peek(o)?.t === 'p' && peek(o)?.v === v
  const isW = (v: string, o = 0) => peek(o)?.t === 'word' && peek(o)?.v.toUpperCase() === v
  const want = (v: string) => { if (!isP(v)) throw new Error(`SPARQL: expected "${v}" near "${peek()?.v ?? 'end'}"`); i++ }
  const wantW = (v: string) => { if (!isW(v)) throw new Error(`SPARQL: expected ${v} near "${peek()?.v ?? 'end'}"`); i++ }

  // IRIs are kept in the store's prefixed form ("ort:Load"); a full IRI in a known namespace is shortened
  const canonical = (full: string) => {
    for (const [p, ns] of Object.entries(prefixes)) if (full.startsWith(ns) && /^[\w.-]*$/.test(full.slice(ns.length))) return `${p}:${full.slice(ns.length)}`
    return `<${full}>`
  }
  const iriOf = (t: Tok): string => {
    if (t.t === 'iri') return canonical(t.v)
    const [p, local] = [t.v.slice(0, t.v.indexOf(':')), t.v.slice(t.v.indexOf(':') + 1)]
    const ns = pfx[p]
    if (ns === undefined) throw new Error(`SPARQL: unknown prefix "${p}:" (known: ${Object.keys(pfx).join(', ')})`)
    return canonical(ns + local)
  }

  while (isW('PREFIX') || isW('BASE')) {
    if (isW('BASE')) { i += 2; continue }
    i++
    const name = peek().v.replace(/:$/, '')
    i++
    pfx[name] = peek().v
    i++
  }
  const q: Query = { type: 'select', distinct: false, star: false, proj: [], where: [], groupBy: [], having: [], order: [], limit: null, offset: 0 }
  if (isW('ASK')) { q.type = 'ask'; i++ }
  else {
    wantW('SELECT')
    if (isW('DISTINCT') || isW('REDUCED')) { q.distinct = isW('DISTINCT'); i++ }
    if (isP('*')) { q.star = true; i++ }
    else {
      while (peek() && (peek().t === 'var' || isP('('))) {
        if (peek().t === 'var') q.proj.push({ v: tk[i++].v })
        else { i++; const e = expr(); wantW('AS'); const v = tk[i++].v; want(')'); q.proj.push({ v, e }) }
      }
      if (!q.proj.length) throw new Error('SPARQL: SELECT needs variables or *')
    }
  }
  if (isW('WHERE')) i++
  q.where = group()
  for (;;) {
    if (isW('GROUP')) { i++; wantW('BY'); while (peek() && (peek().t === 'var' || isP('('))) q.groupBy.push(peek().t === 'var' ? { k: 'var', v: tk[i++].v } : (i++, ((e) => (want(')'), e))(expr()))) }
    else if (isW('HAVING')) { i++; while (isP('(')) { i++; q.having.push(expr()); want(')') } }
    else if (isW('ORDER')) {
      i++; wantW('BY')
      while (peek() && (peek().t === 'var' || isW('ASC') || isW('DESC') || isP('('))) {
        if (isW('ASC') || isW('DESC')) { const desc = isW('DESC'); i++; want('('); q.order.push({ e: expr(), desc }); want(')') }
        else if (peek().t === 'var') q.order.push({ e: { k: 'var', v: tk[i++].v }, desc: false })
        else { i++; q.order.push({ e: expr(), desc: false }); want(')') }
      }
    } else if (isW('LIMIT')) { i++; q.limit = Number(tk[i++].v) }
    else if (isW('OFFSET')) { i++; q.offset = Number(tk[i++].v) }
    else break
  }
  if (i < tk.length) throw new Error(`SPARQL: unexpected "${peek().v}"`)
  return q

  function group(): Pat[] {
    want('{')
    const out: Pat[] = []
    while (!isP('}')) {
      if (!peek()) throw new Error('SPARQL: missing }')
      if (isW('FILTER')) { i++; out.push({ k: 'filter', e: bracketed() }) }
      else if (isW('OPTIONAL')) { i++; out.push({ k: 'optional', g: group() }) }
      else if (isW('BIND')) { i++; want('('); const e = expr(); wantW('AS'); const v = tk[i++].v; want(')'); out.push({ k: 'bind', e, v }) }
      else if (isW('VALUES')) { i++; out.push(values()) }
      else if (isW('MINUS') || isW('SERVICE') || isW('GRAPH')) throw new Error(`SPARQL: ${peek().v.toUpperCase()} is not supported in the page`)
      else if (isP('{')) {
        const gs = [group()]
        while (isW('UNION')) { i++; gs.push(group()) }
        out.push(gs.length > 1 ? { k: 'union', gs } : { k: 'group', g: gs[0] })
      } else triples(out)
      if (isP('.')) i++
    }
    i++
    return out
  }
  function values(): Pat {
    const vars: string[] = []
    if (peek().t === 'var') vars.push(tk[i++].v)
    else { want('('); while (peek().t === 'var') vars.push(tk[i++].v); want(')') }
    want('{')
    const rows: (Term | null)[][] = []
    while (!isP('}')) {
      if (vars.length === 1 && !isP('(')) rows.push([constTerm()])
      else { want('('); const r: (Term | null)[] = []; while (!isP(')')) r.push(constTerm()); i++; rows.push(r) }
    }
    i++
    return { k: 'values', vars, rows }
  }
  function constTerm(): Term | null {
    if (isW('UNDEF')) { i++; return null }
    const n = node()
    if ('var' in n) throw new Error('SPARQL: VALUES takes constants')
    return n.term
  }
  function bracketed(): Expr {
    if (isP('(')) { i++; const e = expr(); want(')'); return e }
    return primary() // FILTER regex(...), FILTER bound(?x)
  }
  function triples(out: Pat[]) {
    const s = node()
    for (;;) {
      const p = path()
      for (;;) {
        out.push({ k: 'tp', tp: { s, p, o: node() } })
        if (isP(',')) { i++; continue }
        break
      }
      if (isP(';')) { i++; while (isP(';')) i++; if (isP('.') || isP('}')) return; continue }
      return
    }
  }
  function node(): Node {
    const t = peek()
    if (!t) throw new Error('SPARQL: unexpected end')
    if (t.t === 'var') { i++; return { var: t.v } }
    if (t.t === 'iri' || t.t === 'pname') { i++; return { term: iriOf(t) } }
    if (t.t === 'str') {
      i++
      if (peek()?.t === 'lang') i++ // the graph keeps plain strings
      if (isP('^^')) { i++; const dt = iriOf(tk[i++]); return { term: /integer|decimal|double|float|int|long/.test(dt) ? Number(t.v) : dt.endsWith('boolean') ? t.v === 'true' : { s: t.v } } }
      return { term: { s: t.v } }
    }
    if (t.t === 'num') { i++; return { term: Number(t.v) } }
    if (isP('-') && peek(1)?.t === 'num') { i += 2; return { term: -Number(tk[i - 1].v) } }
    if (t.t === 'word' && /^(true|false)$/i.test(t.v)) { i++; return { term: t.v.toLowerCase() === 'true' } }
    if (t.t === 'word' && t.v === 'a') { i++; return { term: 'rdf:type' } }
    throw new Error(`SPARQL: expected a term near "${t.v}"`)
  }
  function path(): Path {
    const alts = [pathSeq()]
    while (isP('|')) { i++; alts.push(pathSeq()) }
    return alts.length > 1 ? { alt: alts } : alts[0]
  }
  function pathSeq(): Path {
    const s = [pathElt()]
    while (isP('/')) { i++; s.push(pathElt()) }
    return s.length > 1 ? { seq: s } : s[0]
  }
  function pathElt(): Path {
    let inv = false
    if (isP('^')) { inv = true; i++ }
    let p: Path
    const t = peek()
    if (isP('(')) { i++; p = path(); want(')') }
    else if (t.t === 'var') { i++; p = { var: t.v } }
    else if (t.t === 'word' && t.v === 'a') { i++; p = { iri: 'rdf:type' } }
    else if (t.t === 'iri' || t.t === 'pname') { i++; p = { iri: iriOf(t) } }
    else throw new Error(`SPARQL: expected a predicate near "${t.v}"`)
    if ((isP('*') || isP('+') || isP('?')) && !('var' in p)) p = { mod: tk[i++].v as '*' | '+' | '?', path: p }
    return inv ? { inv: p } : p
  }
  // expressions, lowest precedence first
  function expr(): Expr { let a = and(); while (isP('||')) { i++; a = { k: 'op', op: '||', a, b: and() } } return a }
  function and(): Expr { let a = rel(); while (isP('&&')) { i++; a = { k: 'op', op: '&&', a, b: rel() } } return a }
  function rel(): Expr {
    const a = add()
    for (const op of ['=', '!=', '<=', '>=', '<', '>']) if (isP(op)) { i++; return { k: 'op', op, a, b: add() } }
    if (isW('IN') || (isW('NOT') && isW('IN', 1))) {
      const not = isW('NOT'); i += not ? 2 : 1; want('(')
      const list: Expr[] = []
      while (!isP(')')) { list.push(expr()); if (isP(',')) i++ }
      i++
      return { k: 'in', a, list, not }
    }
    return a
  }
  function add(): Expr { let a = mul(); while (isP('+') || isP('-')) { const op = tk[i++].v; a = { k: 'op', op, a, b: mul() } } return a }
  function mul(): Expr { let a = unary(); while (isP('*') || isP('/')) { const op = tk[i++].v; a = { k: 'op', op, a, b: unary() } } return a }
  function unary(): Expr {
    if (isP('!')) { i++; return { k: 'not', a: unary() } }
    if (isP('-')) { i++; return { k: 'neg', a: unary() } }
    if (isP('+')) { i++; return unary() }
    return primary()
  }
  function primary(): Expr {
    const t = peek()
    if (!t) throw new Error('SPARQL: unexpected end of expression')
    if (isP('(')) { i++; const e = expr(); want(')'); return e }
    if (isW('EXISTS') || (isW('NOT') && isW('EXISTS', 1))) { const not = isW('NOT'); i += not ? 2 : 1; return { k: 'exists', g: group(), not } }
    if (t.t === 'var') { i++; return { k: 'var', v: t.v } }
    if (t.t === 'word' && isP('(', 1)) {
      const f = t.v.toUpperCase()
      i += 2
      if (AGG.has(f)) {
        let distinct = false
        if (isW('DISTINCT')) { distinct = true; i++ }
        let arg: Expr | null = null
        if (isP('*')) i++
        else arg = expr()
        let sep: string | undefined
        if (isP(';')) { i++; wantW('SEPARATOR'); want('='); sep = tk[i++].v }
        want(')')
        return { k: 'agg', f, distinct, arg, sep }
      }
      const args: Expr[] = []
      while (!isP(')')) { args.push(expr()); if (isP(',')) i++ }
      i++
      return { k: 'call', f, args }
    }
    if ((t.t === 'pname' || t.t === 'iri') && isP('(', 1)) { // xsd:integer(?x)
      const f = iriOf(t); i += 2
      const args: Expr[] = []
      while (!isP(')')) { args.push(expr()); if (isP(',')) i++ }
      i++
      return { k: 'call', f, args }
    }
    const n = node()
    if ('var' in n) return { k: 'var', v: n.var }
    return { k: 'const', v: n.term }
  }
}

// ---------------------------------------------------------------------------------------------- evaluation
type Sol = Map<string, Term>
const same = (a: Term | undefined, b: Term | undefined) => a !== undefined && b !== undefined && keyOf(a) === keyOf(b)

export type SparqlResult = { vars: string[]; rows: Record<string, Term | null>[]; boolean?: boolean; truncated?: boolean }

export function runSparql(st: TripleStore, src: string, opts: { maxRows?: number; budget?: number } = {}): SparqlResult {
  const q = parse(src, st.k.prefixes)
  let work = 0
  const budget = opts.budget ?? 3_000_000
  const tick = () => { if (++work > budget) throw new Error('SPARQL: the query is too broad for the page; add patterns or a LIMIT') }
  const T = (id: number) => st.terms[id]

  function nodeIds(n: Node, sol: Sol): number | null | undefined {
    if ('term' in n) { const id = st.id(n.term); return id === undefined ? null : id }
    const b = sol.get(n.var)
    if (b === undefined) return undefined
    const id = st.id(b)
    return id === undefined ? null : id
  }

  // pairs (s, o) that a path connects, given what is bound
  function pathPairs(p: Path, s?: number, o?: number): [number, number][] {
    if ('iri' in p) {
      const pid = st.id(p.iri)
      if (pid === undefined) return []
      const out: [number, number][] = []
      for (const [a, , b] of st.match(s, pid, o)) { tick(); out.push([a, b]) }
      return out
    }
    if ('inv' in p) return pathPairs(p.inv, o, s).map(([a, b]) => [b, a])
    if ('alt' in p) return p.alt.flatMap((x) => pathPairs(x, s, o))
    if ('seq' in p) {
      let cur: [number, number][] = pathPairs(p.seq[0], s, undefined)
      for (let k = 1; k < p.seq.length; k++) {
        const last = k === p.seq.length - 1
        const next: [number, number][] = []
        const memo = new Map<number, [number, number][]>()
        for (const [a, mid] of cur) {
          let m = memo.get(mid)
          if (!m) memo.set(mid, (m = pathPairs(p.seq[k], mid, last ? o : undefined)))
          for (const [, b] of m) next.push([a, b])
        }
        cur = next
      }
      return cur
    }
    if ('mod' in p) {
      const out: [number, number][] = []
      const reach = (start: number, fwd: boolean) => {
        const seen = new Set<number>()
        const stack = [start]
        if (p.mod !== '+') seen.add(start)
        let first = true
        while (stack.length) {
          const x = stack.pop()!
          if (p.mod === '?' && !first) break
          for (const [a, b] of fwd ? pathPairs(p.path, x, undefined) : pathPairs(p.path, undefined, x)) {
            const y = fwd ? b : a
            tick()
            if (!seen.has(y)) { seen.add(y); stack.push(y) }
          }
          first = false
        }
        return seen
      }
      if (s !== undefined) for (const y of reach(s, true)) { if (o === undefined || o === y) out.push([s, y]) }
      else if (o !== undefined) for (const y of reach(o, false)) out.push([y, o])
      else {
        const starts = new Set(pathPairs(p.path).map(([a]) => a))
        for (const a of starts) for (const y of reach(a, true)) out.push([a, y])
      }
      return out
    }
    throw new Error('SPARQL: a variable predicate cannot take a path modifier')
  }

  function evalTP(tp: TP, sols: Sol[]): Sol[] {
    const out: Sol[] = []
    for (const sol of sols) {
      const s = nodeIds(tp.s, sol), o = nodeIds(tp.o, sol)
      if (s === null || o === null) continue
      if ('var' in tp.p) {
        const pv = tp.p.var
        const pb = sol.get(pv)
        const pid = pb === undefined ? undefined : st.id(pb)
        if (pb !== undefined && pid === undefined) continue
        for (const [a, pp, b] of st.match(s, pid, o)) {
          tick()
          const n = new Map(sol)
          if (!bindTo(n, tp.s, T(a)) || !bindTo(n, tp.o, T(b))) continue
          n.set(pv, T(pp))
          out.push(n)
        }
        continue
      }
      for (const [a, b] of pathPairs(tp.p, s, o)) {
        const n = new Map(sol)
        if (!bindTo(n, tp.s, T(a)) || !bindTo(n, tp.o, T(b))) continue
        out.push(n)
      }
    }
    return out
  }
  const bindTo = (sol: Sol, n: Node, v: Term) => {
    if ('term' in n) return true
    const have = sol.get(n.var)
    if (have !== undefined) return same(have, v)
    sol.set(n.var, v)
    return true
  }

  // how many rows a pattern would produce now (for join order)
  const cost = (tp: TP, bound: Set<string>) => {
    const b = (n: Node) => 'term' in n || bound.has(n.var)
    const id = (n: Node) => ('term' in n ? st.id(n.term) : undefined)
    if (!('iri' in tp.p)) return b(tp.s) || b(tp.o) ? 1e3 : 1e6
    const pid = st.id(tp.p.iri)
    if (pid === undefined) return 0
    if (b(tp.s) && b(tp.o)) return 1
    if (b(tp.s)) return 'term' in tp.s ? st.estimate(id(tp.s), pid) : 10
    if (b(tp.o)) return 'term' in tp.o ? st.estimate(undefined, pid, id(tp.o)) : 50
    return st.estimate(undefined, pid)
  }

  function evalGroup(g: Pat[], input: Sol[]): Sol[] {
    let sols = input
    const filters: Expr[] = []
    let k = 0
    while (k < g.length) {
      // a run of triple patterns: join them, cheapest first
      if (g[k].k === 'tp') {
        const run: TP[] = []
        while (k < g.length && g[k].k === 'tp') run.push((g[k++] as { k: 'tp'; tp: TP }).tp)
        const bound = new Set(sols.flatMap((x) => [...x.keys()]))
        while (run.length) {
          let best = 0, bc = Infinity
          run.forEach((tp, j) => { const c = cost(tp, bound); if (c < bc) { bc = c; best = j } })
          const tp = run.splice(best, 1)[0]
          sols = evalTP(tp, sols)
          for (const n of [tp.s, tp.o]) if ('var' in n) bound.add(n.var)
          if ('var' in tp.p) bound.add(tp.p.var)
          if (!sols.length) return []
        }
        continue
      }
      const pat = g[k++]
      if (pat.k === 'filter') filters.push(pat.e)
      else if (pat.k === 'optional') {
        const out: Sol[] = []
        for (const s of sols) { const ext = evalGroup(pat.g, [s]); out.push(...(ext.length ? ext : [s])) }
        sols = out
      } else if (pat.k === 'union') sols = pat.gs.flatMap((gg) => evalGroup(gg, sols))
      else if (pat.k === 'group') sols = evalGroup(pat.g, sols)
      else if (pat.k === 'bind') sols = sols.map((s) => { const v = tryEval(pat.e, s); const n = new Map(s); if (v !== undefined) n.set(pat.v, v); return n })
      else if (pat.k === 'values') {
        const out: Sol[] = []
        for (const s of sols) for (const r of pat.rows) {
          const n = new Map(s)
          let ok = true
          pat.vars.forEach((v, j) => { const t = r[j]; if (t === null) return; const h = n.get(v); if (h !== undefined && !same(h, t)) ok = false; else n.set(v, t) })
          if (ok) out.push(n)
        }
        sols = out
      }
    }
    return filters.length ? sols.filter((s) => filters.every((f) => truthy(tryEval(f, s)))) : sols
  }

  // ------------------------------------------------ expressions
  const num = (v: Term | undefined): number => {
    if (typeof v === 'number') return v
    if (typeof v === 'boolean') return v ? 1 : 0
    if (v && typeof v === 'object' && v.s.trim() !== '' && !Number.isNaN(Number(v.s))) return Number(v.s)
    throw new Error('not a number')
  }
  const str = (v: Term | undefined): string => (v === undefined ? '' : typeof v === 'object' ? v.s : String(v))
  const truthy = (v: Term | undefined) => (v === undefined ? false : typeof v === 'boolean' ? v : typeof v === 'number' ? v !== 0 : typeof v === 'object' ? v.s.length > 0 : true)
  function tryEval(e: Expr, s: Sol, groupRows?: Sol[]): Term | undefined {
    try { return ev(e, s, groupRows) } catch { return undefined }
  }
  function cmp(a: Term | undefined, b: Term | undefined): number {
    if (a === undefined || b === undefined) throw new Error('unbound')
    if ((typeof a === 'number' || typeof b === 'number') && !Number.isNaN(Number(typeof a === 'object' ? a.s : a)) && !Number.isNaN(Number(typeof b === 'object' ? b.s : b))) return num(a) - num(b)
    return str(a) < str(b) ? -1 : str(a) > str(b) ? 1 : 0
  }
  function ev(e: Expr, s: Sol, rows?: Sol[]): Term {
    switch (e.k) {
      case 'var': { const v = s.get(e.v); if (v === undefined) throw new Error('unbound'); return v }
      case 'const': return e.v
      case 'not': return !truthy(ev(e.a, s, rows))
      case 'neg': return -num(ev(e.a, s, rows))
      case 'exists': { const hit = evalGroup(e.g, [s]).length > 0; return e.not ? !hit : hit }
      case 'in': { const a = ev(e.a, s, rows); const hit = e.list.some((x) => same(a, tryEval(x, s, rows))); return e.not ? !hit : hit }
      case 'op': {
        if (e.op === '||') return truthy(tryEval(e.a, s, rows)) || truthy(tryEval(e.b, s, rows))
        if (e.op === '&&') return truthy(ev(e.a, s, rows)) && truthy(ev(e.b, s, rows))
        const a = ev(e.a, s, rows), b = ev(e.b, s, rows)
        switch (e.op) {
          case '=': return typeof a === 'number' || typeof b === 'number' ? cmp(a, b) === 0 : same(a, b) || str(a) === str(b) && typeof a === typeof b
          case '!=': return !(typeof a === 'number' || typeof b === 'number' ? cmp(a, b) === 0 : same(a, b))
          case '<': return cmp(a, b) < 0
          case '>': return cmp(a, b) > 0
          case '<=': return cmp(a, b) <= 0
          case '>=': return cmp(a, b) >= 0
          case '+': return num(a) + num(b)
          case '-': return num(a) - num(b)
          case '*': return num(a) * num(b)
          case '/': return num(a) / num(b)
        }
        throw new Error(e.op)
      }
      case 'agg': {
        if (!rows) throw new Error('SPARQL: aggregates need GROUP BY or an aggregate-only SELECT')
        let vals = e.arg ? rows.map((r) => tryEval(e.arg!, r)).filter((v): v is Term => v !== undefined) : rows.map(() => true as Term)
        if (e.distinct) { const seen = new Set<string>(); vals = vals.filter((v) => (seen.has(keyOf(v)) ? false : (seen.add(keyOf(v)), true))) }
        switch (e.f) {
          case 'COUNT': return vals.length
          case 'SUM': return vals.reduce<number>((t, v) => t + num(v), 0)
          case 'AVG': return vals.length ? vals.reduce<number>((t, v) => t + num(v), 0) / vals.length : 0
          case 'MIN': return vals.reduce((m, v) => (cmp(v, m) < 0 ? v : m), vals[0])
          case 'MAX': return vals.reduce((m, v) => (cmp(v, m) > 0 ? v : m), vals[0])
          case 'SAMPLE': return vals[0]
          case 'GROUP_CONCAT': return { s: vals.map(str).join(e.sep ?? ' ') }
        }
        throw new Error(e.f)
      }
      case 'call': {
        const f = e.f.toUpperCase()
        if (f === 'BOUND') return e.args[0].k === 'var' && s.has(e.args[0].v)
        if (f === 'IF') return truthy(ev(e.args[0], s, rows)) ? ev(e.args[1], s, rows) : ev(e.args[2], s, rows)
        if (f === 'COALESCE') { for (const a of e.args) { const v = tryEval(a, s, rows); if (v !== undefined) return v } throw new Error('unbound') }
        const a = e.args.map((x) => ev(x, s, rows))
        switch (f) {
          case 'STR': return { s: str(a[0]) }
          case 'LCASE': return { s: str(a[0]).toLowerCase() }
          case 'UCASE': return { s: str(a[0]).toUpperCase() }
          case 'STRLEN': return str(a[0]).length
          case 'CONTAINS': return str(a[0]).includes(str(a[1]))
          case 'STRSTARTS': return str(a[0]).startsWith(str(a[1]))
          case 'STRENDS': return str(a[0]).endsWith(str(a[1]))
          case 'CONCAT': return { s: a.map(str).join('') }
          case 'REGEX': return new RegExp(str(a[1]), str(a[2] ?? '').replace(/[^imsu]/g, '')).test(str(a[0]))
          case 'REPLACE': return { s: str(a[0]).replace(new RegExp(str(a[1]), 'g' + str(a[3] ?? '').replace(/[^imsu]/g, '')), str(a[2])) }
          case 'ABS': return Math.abs(num(a[0]))
          case 'ROUND': return Math.round(num(a[0]))
          case 'CEIL': return Math.ceil(num(a[0]))
          case 'FLOOR': return Math.floor(num(a[0]))
          case 'ISIRI': case 'ISURI': return typeof a[0] === 'string'
          case 'ISLITERAL': return typeof a[0] !== 'string'
          case 'ISNUMERIC': return typeof a[0] === 'number'
          case 'XSD:INTEGER': case 'XSD:INT': return Math.trunc(num(a[0]))
          case 'XSD:DECIMAL': case 'XSD:DOUBLE': case 'XSD:FLOAT': return num(a[0])
          case 'XSD:STRING': return { s: str(a[0]) }
        }
        throw new Error(`SPARQL: unknown function ${e.f}`)
      }
    }
  }

  // ------------------------------------------------ the query
  let sols = evalGroup(q.where, [new Map()])
  if (q.type === 'ask') return { vars: [], rows: [], boolean: sols.length > 0 }
  const hasAgg = (e?: Expr): boolean => !!e && (e.k === 'agg' || (e.k === 'op' && (hasAgg(e.a) || hasAgg(e.b))) || (e.k === 'call' && e.args.some(hasAgg)) || ((e.k === 'not' || e.k === 'neg') && hasAgg(e.a)))
  let rows: Sol[]
  let vars: string[]
  if (q.groupBy.length || q.proj.some((p) => hasAgg(p.e)) || q.having.length) {
    const groups = new Map<string, Sol[]>()
    for (const s of sols) {
      const key = q.groupBy.map((g) => { const v = tryEval(g, s); return v === undefined ? '' : keyOf(v) }).join('\u0001')
      const l = groups.get(key)
      if (l) l.push(s)
      else groups.set(key, [s])
    }
    if (!q.groupBy.length && !groups.size) groups.set('', [])
    rows = []
    for (const g of groups.values()) {
      if (!q.having.every((h) => truthy(tryEval(h, g[0] ?? new Map(), g)))) continue
      const r: Sol = new Map()
      for (const gb of q.groupBy) if (gb.k === 'var' && g[0]?.has(gb.v)) r.set(gb.v, g[0].get(gb.v)!)
      for (const p of q.proj) {
        const v = p.e ? tryEval(p.e, g[0] ?? new Map(), g) : g[0]?.get(p.v)
        if (v !== undefined) r.set(p.v, v)
      }
      ;(r as Sol & { _g?: Sol[] })._g = g
      rows.push(r)
    }
    vars = q.star ? q.groupBy.filter((g) => g.k === 'var').map((g) => (g as { v: string }).v) : q.proj.map((p) => p.v)
  } else {
    rows = q.proj.some((p) => p.e) ? sols.map((s) => { const n = new Map(s); for (const p of q.proj) if (p.e) { const v = tryEval(p.e, s); if (v !== undefined) n.set(p.v, v) } return n }) : sols
    vars = q.star ? [...new Set(sols.flatMap((s) => [...s.keys()]))] : q.proj.map((p) => p.v)
  }
  if (q.order.length) {
    rows = [...rows].sort((x, y) => {
      for (const o of q.order) {
        const gx = (x as Sol & { _g?: Sol[] })._g, gy = (y as Sol & { _g?: Sol[] })._g
        const a = o.e.k === 'var' && x.has(o.e.v) ? x.get(o.e.v) : tryEval(o.e, x, gx)
        const b = o.e.k === 'var' && y.has(o.e.v) ? y.get(o.e.v) : tryEval(o.e, y, gy)
        if (a === undefined && b === undefined) continue
        if (a === undefined) return 1
        if (b === undefined) return -1
        const c = cmp(a, b)
        if (c) return o.desc ? -c : c
      }
      return 0
    })
  }
  let out = rows.map((r) => Object.fromEntries(vars.map((v) => [v, r.get(v) ?? null])))
  if (q.distinct) {
    const seen = new Set<string>()
    out = out.filter((r) => { const k = vars.map((v) => (r[v] === null ? '' : keyOf(r[v]!))).join('\u0001'); return seen.has(k) ? false : (seen.add(k), true) })
  }
  out = out.slice(q.offset, q.limit === null ? undefined : q.offset + q.limit)
  const max = opts.maxRows ?? Infinity
  return { vars, rows: out.slice(0, max), truncated: out.length > max }
}

/** A result value for display or for Claude: IRIs as prefixed names, literals as values. */
export const plain = (t: Term | null): string | number | boolean | null => (t === null ? null : typeof t === 'object' ? t.s : t)

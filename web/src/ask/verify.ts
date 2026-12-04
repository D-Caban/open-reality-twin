/**
 * The verify step of an Intent -> Plan -> Execute -> Verify agent loop (the 3D spatial-AI agent pattern
 * taught by Florent Poux, learngeodata.eu): every measured figure in Claude's answer must trace back to
 * a tool result or to the question. Figures that do not are shown to the user as "check" items instead
 * of passing silently; object ids that are not in the model are flagged.
 */
export type Check = {
  /** measured figures found in the answer (lengths, areas, percentages) */
  figures: number
  traced: number
  /** figures not found in any tool result (may be derived by Claude: sums, differences) */
  untraced: string[]
  /** ids named in the answer that are not in the model */
  unknownIds: string[]
}

type Cand = [value: number, tol: number]

/** Figures in a text, as candidate values in the units the tools use (feet, inches, sq ft, %). */
export function figuresIn(text: string): { raw: string; cands: Cand[] }[] {
  let t = text.replace(/[’‘]/g, "'").replace(/[“”]/g, '"')
  const out: { raw: string; cands: Cand[] }[] = []
  const take = (re: RegExp, f: (m: RegExpExecArray) => Cand[]) => {
    t = t.replace(re, (...args) => {
      const m = args.slice(0, -2) as unknown as RegExpExecArray
      out.push({ raw: String(args[0]).trim(), cands: f(m) })
      return ' '.repeat(String(args[0]).length)
    })
  }
  const num = (s: string) => Number(s.replace(/,/g, ''))
  // 24′ 11″ · 24' 11" · 24 ft 11 in
  take(/(?<![\w.])(\d+)\s*(?:′|'|ft|feet)\s*(\d{1,2}(?:\.\d+)?)\s*(?:″|"|''|in\b|inches\b)/g, (m) => [[num(m[1]) + num(m[2]) / 12, 0.05]])
  // 1,234 sq ft · ft² · square feet
  take(/(?<![\w.])(\d[\d,]*(?:\.\d+)?)\s*(?:sq\.?\s*ft|ft²|square\s+feet)/g, (m) => [[num(m[1]), 1]])
  // 24.9 ft · 25′ · 25 feet
  take(/(?<![\w.])(\d[\d,]*(?:\.\d+)?)\s*(?:′|'(?![a-z\d])|ft\b|feet\b|foot\b)/gi, (m) => [[num(m[1]), 0.05]])
  // 4″ · 4-inch · 4 in.
  take(/(?<![\w.])(\d+(?:\.\d+)?)\s*(?:″|"|-?inch(?:es)?\b|in\.(?!\w))/gi, (m) => [[num(m[1]), 0.5], [num(m[1]) / 12, 0.05]])
  // 37 %
  take(/(?<![\w.])(\d+(?:\.\d+)?)\s*%/g, (m) => [[num(m[1]), 0.6], [num(m[1]) / 100, 0.006]])
  return out
}

/** Every number in a tool result (strings like 4" or 24 x 16 included) and the length of every list. */
function numbersOf(v: unknown, out: number[], depth = 0) {
  if (depth > 12) return
  if (typeof v === 'number' && Number.isFinite(v)) out.push(v)
  else if (typeof v === 'string') for (const m of v.matchAll(/-?\d+(?:\.\d+)?/g)) out.push(Number(m[0]))
  else if (Array.isArray(v)) { out.push(v.length); v.forEach((x) => numbersOf(x, out, depth + 1)) }
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => numbersOf(x, out, depth + 1))
}

export function verify(answer: string, results: unknown[], question: string, knownIds: Set<string>): Check {
  const hay: number[] = []
  numbersOf(results, hay)
  numbersOf(question, hay)
  const figs = figuresIn(answer)
  const untraced: string[] = []
  let traced = 0
  // a margin worked out from the question ("3.9 ft over the 21 ft mast"): a measured value minus a figure the user gave
  const asked: number[] = []
  numbersOf(question, asked)
  const near = (c: number, tol: number, h: number) => Math.abs(c - h) <= Math.max(tol, 0.015 * Math.abs(h))
  for (const f of figs) {
    const ok = f.cands.some(([c, tol]) => hay.some((h) => near(c, tol, h)) || asked.some((a) => hay.some((h) => near(c, tol + 0.05, Math.abs(h - a)))))
    if (ok) traced++
    else if (!untraced.includes(f.raw)) untraced.push(f.raw)
  }
  // ids that look like the model's (same prefixes) but are not in it
  const prefixes = new Set([...knownIds].map((id) => id.replace(/\d+.*$/, '')).filter((p) => p.length > 0 && p.length <= 3))
  const unknownIds: string[] = []
  for (const m of answer.matchAll(/\b([A-Z]{1,3})(\d{1,4})\b/g)) {
    if (prefixes.has(m[1]) && !knownIds.has(m[0]) && !unknownIds.includes(m[0])) unknownIds.push(m[0])
  }
  return { figures: figs.length, traced, untraced, unknownIds }
}

/** One line for the answer's footer. */
export function checkLine(c: Check | undefined): { text: string; ok: boolean } | null {
  if (!c || (!c.figures && !c.unknownIds.length)) return null
  const parts: string[] = []
  if (c.figures) {
    parts.push(c.untraced.length
      ? `${c.traced} of ${c.figures} figures trace to tool results · check ${c.untraced.slice(0, 3).join(', ')}${c.untraced.length > 3 ? '…' : ''}`
      : `Verified: ${c.figures === 1 ? 'the figure traces' : `all ${c.figures} figures trace`} to tool results`)
  }
  if (c.unknownIds.length) parts.push(`not in the model: ${c.unknownIds.join(', ')}`)
  return { text: parts.join(' · '), ok: !c.untraced.length && !c.unknownIds.length }
}

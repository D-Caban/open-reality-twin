/**
 * Short answers: a one-sentence lead the user reads first, with the rest one tap away, and the objects the
 * answer names pulled out in order so the model can point at them (numbered callouts).
 */

/** Split an answer into its lead (first line, else first sentence) and the rest. */
export function brief(text: string, lead?: string): { lead: string; more: string } {
  const t = text.trim()
  if (lead) {
    const rest = t.startsWith(lead) ? t.slice(lead.length).trim() : t === lead ? '' : t
    return { lead, more: rest }
  }
  const nl = t.indexOf('\n')
  let head: string, rest: string
  if (nl > 0) {
    head = t.slice(0, nl).trim()
    rest = t.slice(nl + 1).trim()
  } else {
    // a sentence ends at . ! ? followed by a space and a capital, digit or bracket (not inside 4.5 or 11′ 4″)
    const m = /[.!?](?=\s+[A-Z0-9(“"])/.exec(t)
    head = m ? t.slice(0, m.index + 1) : t
    rest = m ? t.slice(m.index + 1).trim() : ''
  }
  // a long list sentence ("6 systems: FP1 …; HS1 …"): keep what comes before the colon
  if (head.length > 150) {
    const c = head.indexOf(': ')
    if (c > 12 && c < 110) {
      rest = `${head.slice(c + 2)}${rest ? ` ${rest}` : ''}`
      head = `${head.slice(0, c)}.`
    }
  }
  return { lead: head, more: rest }
}

const ID_RE = /\b([A-Z]{1,3}\d{1,4})\b/g

/** Object ids named in the text, in order of first mention, that exist in the scene. */
export function refsIn(text: string, known: (id: string) => boolean): string[] {
  const out: string[] = []
  for (const m of text.matchAll(ID_RE)) if (known(m[1]) && !out.includes(m[1])) out.push(m[1])
  return out
}

export type Seg = { t: 'text' | 'fig'; s: string } | { t: 'ref'; s: string; n: number }

// a measured figure: 11′ 4″, 4.5 ft, 1,200 sq ft, 85%, 40 s, 9,500 lb
const FIG = String.raw`\d[\d,]*(?:\.\d+)?(?:\s?′(?:\s?\d+(?:\.\d+)?″)?|″|\s?(?:sq ft|ft²|ft|feet|in|%|lb|kg|s|sec|min)\b)`

/** The text cut into plain runs, figures (shown bold) and numbered object references (shown as chips). */
export function segments(text: string, numbers: Map<string, number>): Seg[] {
  const re = new RegExp(`${ID_RE.source}|(${FIG})`, 'g')
  const out: Seg[] = []
  let at = 0
  for (const m of text.matchAll(re)) {
    const i = m.index ?? 0
    const n = m[1] ? numbers.get(m[1]) : undefined
    if (m[1] && n === undefined) continue
    if (i > at) out.push({ t: 'text', s: text.slice(at, i) })
    out.push(m[1] ? { t: 'ref', s: m[1], n: n! } : { t: 'fig', s: m[0] })
    at = i + m[0].length
  }
  if (at < text.length) out.push({ t: 'text', s: text.slice(at) })
  return out
}

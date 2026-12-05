/**
 * The "ask the model" engine behind the prompt bar.
 *
 * 1. The seg3d API, when it is running and holds this scene (Claude on the server if it has a key,
 *    else its rule router). Highlights come back in the scan's frame.
 * 2. Otherwise Claude in the page (the artifact runtime's `sample` capability) with the VoxelMind
 *    geometry tools running here: Claude never measures, it calls the tools and explains.
 * 3. Otherwise the same tools behind a rule router (offline, instant).
 *
 * Paths 2 and 3 read the scene graph in feet (heights from the floor) and report the object ids and
 * marks the tools touched, for highlighting.
 *
 * Claude in the page also gets the page's own tools (what is in view, route, fit check) and is grounded
 * in the current view: the objects the view shows, found by tracing a grid of rays through the image into
 * the voxel model (Pts3D-LLM's patch -> 3-D point -> object fusion), plus the image itself when the
 * question is about the view. Its answer is then verified: every figure must trace to a tool result.
 */
import { makeTools } from './tools.js'
import { makeVoxelMind, type Mark } from './voxelmind.js'
import { askScene, type AskHighlight, type AskResult, type ChatTurn } from '../lib/api'
import { verify, type Check } from './verify'
import { brief } from './brief'
import { makeLocalMind } from './localmind'

export type { Mark }

/** Why the engine fell back from Claude to its rules, in words a person can act on. */
export function fallbackNote(reason?: string): string | undefined {
  if (!reason) return undefined
  if (/credit balance/i.test(reason)) return 'Claude is off: the Anthropic account behind the engine is out of credits (add them at console.anthropic.com, Plans & Billing)'
  if (/\b401\b|authentication|x-api-key|invalid api key/i.test(reason)) return "Claude is off: the engine's Anthropic API key was refused"
  if (/\b(429|529)\b|overloaded|rate.?limit/i.test(reason)) return 'Claude is busy right now'
  if (/model/i.test(reason) && /not.?found|\b404\b/i.test(reason)) return "Claude is off: the engine's model name was not found (set VOXELMIND_MODEL)"
  return `Claude could not be reached (${reason.slice(0, 120)})`
}

/** An engine answer as the page shows it. */
export function fromServer(r: AskResult): Answer {
  const why = r.mode === 'rules' ? fallbackNote(r.fallback_reason) : undefined
  // a question that asked two things comes back as one paragraph each: lead with the first sentence of each
  const paras = r.answer.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean)
  const parts = paras.length > 1 ? paras.map((p) => brief(p)) : null
  const lead = parts ? parts.map((p) => p.lead).join(' ') : undefined
  const text = parts ? [lead, parts.map((p) => p.more).filter(Boolean).join(' ')].filter(Boolean).join('\n') : r.answer
  return {
    text, lead, mode: 'server', engine: r.mode, tools: r.tools, ids: [...r.highlight.object_ids, ...r.highlight.part_ids], marks: [], server: r.highlight,
    note: why ? `${why}; the engine's built-in rules answered` : undefined,
  }
}

export type Answer = {
  text: string
  /** who answered */
  mode: 'claude' | 'rules' | 'server'
  tools: string[]
  /** scene object ids to highlight (in-page paths) */
  ids: string[]
  /** points / floor areas in the imperial scene frame (in-page paths) */
  marks: Mark[]
  /** highlights from the server (scan frame) */
  server?: AskHighlight
  /** a server answer: Claude on the engine, or the engine's rules */
  engine?: 'claude' | 'rules'
  note?: string
  /** the verify step (Claude's answers) */
  check?: Check
  /** keep the camera where it is (answers about the current view, routes) */
  stay?: boolean
  /** the one-sentence answer, when the text's first sentence is not it */
  lead?: string
  /** objects to point at in the model, in order (default: the ids the text names) */
  focus?: string[]
}

/** A tool that runs in the page (needs the viewer): Claude calls it like the geometry tools. */
export type PageTool = { name: string; description: string; inputSchema: Record<string, unknown>; execute: (input: Record<string, unknown>) => unknown }

export type AskOpts = {
  jobId?: string | null
  apiOk?: boolean | null
  signal?: AbortSignal
  onText?: (t: string) => void
  onTool?: (name: string) => void
  /** the current view, as text (camera and the objects it shows) */
  context?: () => string
  /** a picture of the current view, sent when the question is about it */
  image?: () => Promise<Blob | null>
  pageTools?: PageTool[]
  /** the question needs the page (the view, a fit check): skip the server */
  pageOnly?: boolean
  /** answer here when Claude is not available (page-only questions) */
  local?: (q: string) => Answer | null
  /** what the knowledge graph holds, for the prompt */
  knowledge?: string
}

type SampleFn = ((input: unknown, opts?: Record<string, unknown>) => Promise<{ text: string; truncated?: boolean }>) & { limits?: () => Promise<{ images?: unknown; tools?: { maxCount: number } } | null> }
type Sample = SampleFn | null

const PAGE_PROMPT = `

The page also shows the model in 3-D. Its own tools: whats_in_view (what the user's current view shows: objects with screen position, share of the view and distance, the camera position and heading), route_to (draw a walkable route on the floor to an object and report its length), check_fit (place a box of width x depth x height feet on the floor and check it against the scan: clashing objects and headroom; without x/y it uses the first open floor area that fits), run_clash_tests / list_clashes / show_clash (automated clash detection: hard clashes and clearance checks, each clash with an id like CL3, its two objects, penetration or gap in inches, location and status; use show_clash to point at one). When the user says this, here, in front of me or what am I looking at, ground the answer in the current view below (and the picture of it, when there is one) and call whats_in_view if the view may have changed. Give figures exactly as the tools report them: every figure in your answer is checked against the tool results.`

const SHORT_PROMPT = `

Answer format: the first line is the direct answer in one plain sentence of at most 25 words (yes/no first when the question is yes/no); when the question asks several things, that line answers each of them ("337 crates in all; R2 holds 104"), and one query can often get them all. Then, only if it helps, up to three short lines of supporting detail. Name each object by its id (R2, C14, M7) the first time it matters: the page numbers those ids and points at them in the 3-D model, so do not describe where they are on screen.`

/** "what am I looking at", "take me to R2", "will a 10 x 8 x 12 box fit": questions only the page can answer. */
export function pageIntent(q: string): 'view' | 'route' | 'fit' | 'clash' | null {
  const s = q.toLowerCase()
  if (/\b(clash(es|ing)?|interferences?|conflicts?|collisions?|clearance (check|test)s?|clash detect)/.test(s)) return 'clash'
  if (/\b(take|walk|guide|lead|bring|navigate|route)\s+(me\s+)?(to|over to)\b|\b(how do i|how can i|way to)\s+(get|go)\s+to\b|\bgo to\b|\broute to\b|\bdirections to\b/.test(s)) return 'route'
  if (/\b(in view|in front of me|looking at|on (the )?screen|can i see|do i see|i see|this view|current view|visible|what is this|what's this|here\?)/.test(s)) return 'view'
  if (/\b(fit|room for|space for|clearance for)\b/.test(s) && /\d/.test(s) && /\b(box|crate|skid|machine|equipment|unit|tank|container|area|footprint|x)\b/.test(s)) return 'fit'
  return null
}
type ClaudeRuntime = { use: (name: string) => Promise<unknown> }

let samplePromise: Promise<Sample> | null = null
/** The page's Claude, or null where this view has none (a local dev server, another host). */
export function pageClaude(): Promise<Sample> {
  if (!samplePromise) {
    const rt = (window as unknown as { claude?: ClaudeRuntime }).claude
    samplePromise = rt?.use ? rt.use('sample').then((s) => (s as Sample) ?? null).catch(() => null) : Promise.resolve(null)
  }
  return samplePromise
}

/**
 * Keep a tool result small: the platform takes at most 32 KB per result, and every round re-reads them all.
 * Long lists are cut to their first items with a count of the rest, until the JSON fits `budget` chars.
 */
export function compact(v: unknown, budget = 9000): unknown {
  if (JSON.stringify(v ?? null).length <= budget) return v
  let keep = 40
  const cut = (x: unknown): unknown => {
    if (Array.isArray(x)) {
      const head = x.slice(0, keep).map(cut)
      return x.length > keep ? [...head, `… ${x.length - keep} more not shown: ask for one id or a narrower filter`] : head
    }
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, cut(y)]))
    return x
  }
  let out = cut(v)
  while (JSON.stringify(out).length > budget && keep > 2) { keep = Math.floor(keep / 2); out = cut(v) }
  const s = JSON.stringify(out)
  return s.length > budget ? { truncated: true, part: s.slice(0, budget - 200) } : out
}

/** The page's own tools first, then the geometry tools most questions need. */
const TOOL_ORDER = ['sparql_query', 'describe_entity', 'whats_in_view', 'run_clash_tests', 'list_clashes', 'show_clash', 'route_to', 'check_fit', 'point_info', 'get_scene_summary', 'list_objects', 'get_object', 'list_systems', 'get_system', 'lowest_overhead', 'clearance_at', 'objects_near', 'distance_between', 'get_aisles', 'rack_utilization', 'find_empty_slots', 'find_free_floor', 'get_doors', 'check_vehicle_routes', 'list_spaces', 'set_clash_status']

/** Claude declined for this view (consent refused, disabled): stop asking it. */
let claudeOff: string | null = null
/** the last failure, shown in the answer's details */
export let lastError: { code: string; message: string } | null = null
/** Whether Claude is answering on this page: 'ready', 'off' (declined or unavailable) or 'none' (no runtime here). */
export async function claudeStatus(): Promise<'ready' | 'off' | 'none'> {
  if (claudeOff) return 'off'
  return (await pageClaude()) ? 'ready' : 'none'
}

export class SceneBrain {
  readonly tools: ReturnType<typeof makeTools>
  readonly vm: ReturnType<typeof makeVoxelMind>
  readonly ids: Set<string>
  readonly local: ReturnType<typeof makeLocalMind>

  constructor(sceneFt: unknown, kg?: import('../kg/store').TripleStore | null) {
    this.tools = makeTools(sceneFt)
    this.vm = makeVoxelMind(sceneFt, this.tools)
    this.local = makeLocalMind(sceneFt as Parameters<typeof makeLocalMind>[0], kg)
    this.ids = new Set(((sceneFt as { objects?: { id: string }[] })?.objects ?? []).map((o) => o.id))
    for (const s of (sceneFt as { systems?: { id: string }[] })?.systems ?? []) this.ids.add(s.id)
  }

  async ask(q: string, history: ChatTurn[], opts: AskOpts): Promise<Answer> {
    // 1. the API (it cannot see the page's view)
    if (opts.jobId && opts.apiOk && !opts.pageOnly) {
      try {
        return fromServer(await askScene(opts.jobId, q, history))
      } catch {
        /* fall through to the page */
      }
    }
    const ids = new Set<string>()
    const marks: Mark[] = []
    const used: string[] = []
    const results: unknown[] = []
    // 2. Claude in the page, with the geometry tools and the page's own tools
    const sample = claudeOff ? null : await pageClaude()
    if (sample) {
      const run = (name: string, f: (input: Record<string, unknown>) => unknown) => (input: Record<string, unknown>) => {
        used.push(name)
        opts.onTool?.(name)
        let res: unknown
        try { res = f(input ?? {}) } catch (err) { throw new Error(err instanceof Error ? err.message : String(err)) }
        results.push(res)
        this.vm.collect(res, ids, marks)
        return compact(res)
      }
      const tools = [
        ...this.tools.DEFS.map(([name, description, inputSchema]) => ({ name, description, inputSchema, execute: run(name, (i) => this.tools.T[name](i)) })),
        ...(opts.pageTools ?? []).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, execute: run(t.name, t.execute) })),
      ]
      // the platform's limits per tool: a description of at most 1 KB and a schema of at most 4 KB
      const enc = new TextEncoder()
      for (const t of tools) {
        while (enc.encode(t.description).length > 1000) t.description = `${t.description.slice(0, Math.floor(t.description.length * 0.9)).replace(/\s+\S*$/, '')}…`
        if (JSON.stringify(t.inputSchema ?? {}).length > 4000) t.inputSchema = { type: 'object', properties: {} } as typeof t.inputSchema
      }
      // as many tools as this view takes, most useful first
      let max = 64
      try { max = (await sample.limits?.())?.tools?.maxCount ?? max } catch { /* the default */ }
      const rank = (n: string) => { const i = TOOL_ORDER.indexOf(n); return i < 0 ? 99 : i }
      tools.sort((a, b) => rank(a.name) - rank(b.name))
      tools.splice(max)
      const ctx = opts.context?.() ?? ''
      const intent = pageIntent(q)
      const turns = [{ role: 'user', content: this.vm.PROMPT() + (opts.pageTools?.length ? PAGE_PROMPT : '') + (opts.knowledge ?? '') + SHORT_PROMPT + (ctx ? `\n\n${ctx}` : '') }, ...history.slice(-6), { role: 'user', content: q }]
      // the picture of the view, for questions about it (Pts3D-LLM: image + 3-D grounding)
      let images: Blob[] | undefined
      if (opts.image) {
        try {
          if ((await sample.limits?.())?.images) { const b = await opts.image(); if (b) images = [b] }
        } catch { /* no images here */ }
      }
      try {
        const { text } = await sample(turns, { tools, signal: opts.signal, onText: ({ text }: { text: string }) => opts.onText?.(text), ...(images ? { images } : {}) })
        return { text, mode: 'claude', tools: used, ids: [...ids], marks, check: verify(text, results, q, this.ids), stay: intent === 'view' || intent === 'route', note: images ? 'saw the view' : undefined }
      } catch (e) {
        const err = e as { code?: string; message?: string; text?: string }
        const code = err?.code
        if (code === 'cancelled') throw e
        console.warn('[Open Reality Twin] Claude did not answer:', code, err?.message)
        lastError = { code: code ?? 'error', message: err?.message ?? String(e) }
        if (code && ['not_granted', 'sampling_disabled', 'not_declared', 'capability_disabled', 'capability_removed'].includes(code)) claudeOff = code
        // without page tools Claude can still answer from the view and the scene summary
        if (code === 'tools_unavailable' || code === 'prompt_too_large' || code === 'invalid_request') {
          try {
            const { text } = await sample(turns, { signal: opts.signal, cache: false, onText: ({ text }: { text: string }) => opts.onText?.(text) })
            return { text, mode: 'claude', tools: [], ids: [...ids], marks, check: verify(text, results, q, this.ids), note: `answered without tools (${code}: ${(err?.message ?? '').slice(0, 160)})` }
          } catch { /* fall through to the built-in answer */ }
        }
        const why = ({ rate_limited: 'Claude is busy or your usage limit is reached', not_granted: 'Claude was not allowed on this page', sampling_disabled: 'Claude is off for this account', session_expired: 'sign in again to use Claude', upstream_error: 'Claude could not be reached', refused: 'Claude declined this question' } as Record<string, string>)[code ?? ''] ?? `Claude could not answer (${code ?? 'error'}${err?.message ? `: ${err.message.slice(0, 160)}` : ''})`
        return { ...(opts.local?.(q) ?? this.rules(q)), note: `${why}; answered by the built-in model.` }
      }
    }
    // 3. rules (page questions first)
    return opts.local?.(q) ?? this.rules(q)
  }

  /** The built-in model first (scene-graph intents), then the rule router. */
  rules(q: string): Answer {
    const l = this.local.answer(q)
    if (l) return { text: l.text, lead: l.lead, mode: 'rules', tools: l.tools, ids: l.ids, focus: l.focus, marks: [] }
    const r = this.vm.route(q)
    const ids = new Set<string>()
    const marks: Mark[] = []
    r.results.forEach((x) => this.vm.collect(x, ids, marks))
    return { text: r.text, mode: 'rules', tools: r.tools, ids: [...ids], marks }
  }
}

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
import { askScene, type AskHighlight, type ChatTurn } from '../lib/api'
import { verify, type Check } from './verify'

export type { Mark }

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
}

type SampleFn = ((input: unknown, opts?: Record<string, unknown>) => Promise<{ text: string }>) & { limits?: () => Promise<{ images?: boolean } | null> }
type Sample = SampleFn | null

const PAGE_PROMPT = `

The page also shows the model in 3-D. Its own tools: whats_in_view (what the user's current view shows: objects with screen position, share of the view and distance, the camera position and heading), route_to (draw a walkable route on the floor to an object and report its length), check_fit (place a box of width x depth x height feet on the floor and check it against the scan: clashing objects and headroom; without x/y it uses the first open floor area that fits). When the user says this, here, in front of me or what am I looking at, ground the answer in the current view below (and the picture of it, when there is one) and call whats_in_view if the view may have changed. Give figures exactly as the tools report them: every figure in your answer is checked against the tool results.`

const SHORT_PROMPT = `

Answer format: the first line is the direct answer in one plain sentence of at most 25 words (yes/no first when the question is yes/no). Then, only if it helps, up to three short lines of supporting detail. Name each object by its id (R2, C14, M7) the first time it matters: the page numbers those ids and points at them in the 3-D model, so do not describe where they are on screen.`

/** "what am I looking at", "take me to R2", "will a 10 x 8 x 12 box fit": questions only the page can answer. */
export function pageIntent(q: string): 'view' | 'route' | 'fit' | null {
  const s = q.toLowerCase()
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

/** Claude declined for this view (consent refused, disabled): stop asking it. */
let claudeOff: string | null = null

export class SceneBrain {
  readonly tools: ReturnType<typeof makeTools>
  readonly vm: ReturnType<typeof makeVoxelMind>
  readonly ids: Set<string>

  constructor(sceneFt: unknown) {
    this.tools = makeTools(sceneFt)
    this.vm = makeVoxelMind(sceneFt, this.tools)
    this.ids = new Set(((sceneFt as { objects?: { id: string }[] })?.objects ?? []).map((o) => o.id))
    for (const s of (sceneFt as { systems?: { id: string }[] })?.systems ?? []) this.ids.add(s.id)
  }

  async ask(q: string, history: ChatTurn[], opts: AskOpts): Promise<Answer> {
    // 1. the API (it cannot see the page's view)
    if (opts.jobId && opts.apiOk && !opts.pageOnly) {
      try {
        const r = await askScene(opts.jobId, q, history)
        return { text: r.answer, mode: 'server', tools: r.tools, ids: [...r.highlight.object_ids, ...r.highlight.part_ids], marks: [], server: r.highlight }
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
        const res = f(input ?? {})
        results.push(res)
        this.vm.collect(res, ids, marks)
        return res
      }
      const tools = [
        ...this.tools.DEFS.map(([name, description, inputSchema]) => ({ name, description, inputSchema, execute: run(name, (i) => this.tools.T[name](i)) })),
        ...(opts.pageTools ?? []).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, execute: run(t.name, t.execute) })),
      ]
      const ctx = opts.context?.() ?? ''
      const intent = pageIntent(q)
      const turns = [{ role: 'user', content: this.vm.PROMPT() + (opts.pageTools?.length ? PAGE_PROMPT : '') + SHORT_PROMPT + (ctx ? `\n\n${ctx}` : '') }, ...history.slice(-6), { role: 'user', content: q }]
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
        const code = (e as { code?: string })?.code
        if (code === 'cancelled') throw e
        if (code && ['not_granted', 'sampling_disabled', 'not_declared', 'capability_disabled', 'capability_removed', 'tools_unavailable'].includes(code)) claudeOff = code
        const note = code === 'rate_limited' ? 'Claude is busy; answered by the built-in rules.' : code === 'not_granted' ? 'Claude was not allowed here; answered by the built-in rules.' : 'Claude could not answer; answered by the built-in rules.'
        return { ...(opts.local?.(q) ?? this.rules(q)), note }
      }
    }
    // 3. rules (page questions first)
    return opts.local?.(q) ?? this.rules(q)
  }

  rules(q: string): Answer {
    const r = this.vm.route(q)
    const ids = new Set<string>()
    const marks: Mark[] = []
    r.results.forEach((x) => this.vm.collect(x, ids, marks))
    return { text: r.text, mode: 'rules', tools: r.tools, ids: [...ids], marks }
  }
}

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
 */
import { makeTools } from './tools.js'
import { makeVoxelMind, type Mark } from './voxelmind.js'
import { askScene, type AskHighlight, type ChatTurn } from '../lib/api'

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
}

type Sample = ((input: unknown, opts?: Record<string, unknown>) => Promise<{ text: string }>) | null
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

  constructor(sceneFt: unknown) {
    this.tools = makeTools(sceneFt)
    this.vm = makeVoxelMind(sceneFt, this.tools)
  }

  async ask(
    q: string,
    history: ChatTurn[],
    opts: { jobId?: string | null; apiOk?: boolean | null; signal?: AbortSignal; onText?: (t: string) => void; onTool?: (name: string) => void },
  ): Promise<Answer> {
    // 1. the API
    if (opts.jobId && opts.apiOk) {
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
    // 2. Claude in the page, with the geometry tools
    const sample = claudeOff ? null : await pageClaude()
    if (sample) {
      const tools = this.tools.DEFS.map(([name, description, inputSchema]) => ({
        name, description, inputSchema,
        execute: (input: Record<string, unknown>) => {
          used.push(name)
          opts.onTool?.(name)
          const res = this.tools.T[name](input ?? {})
          this.vm.collect(res, ids, marks)
          return res
        },
      }))
      const turns = [{ role: 'user', content: this.vm.PROMPT() }, ...history.slice(-6), { role: 'user', content: q }]
      try {
        const { text } = await sample(turns, { tools, signal: opts.signal, onText: ({ text }: { text: string }) => opts.onText?.(text) })
        return { text, mode: 'claude', tools: used, ids: [...ids], marks }
      } catch (e) {
        const code = (e as { code?: string })?.code
        if (code === 'cancelled') throw e
        if (code && ['not_granted', 'sampling_disabled', 'not_declared', 'capability_disabled', 'capability_removed', 'tools_unavailable'].includes(code)) claudeOff = code
        const note = code === 'rate_limited' ? 'Claude is busy; answered by the built-in rules.' : code === 'not_granted' ? 'Claude was not allowed here; answered by the built-in rules.' : 'Claude could not answer; answered by the built-in rules.'
        return { ...this.rules(q), note }
      }
    }
    // 3. rules
    return this.rules(q)
  }

  rules(q: string): Answer {
    const r = this.vm.route(q)
    const ids = new Set<string>()
    const marks: Mark[] = []
    r.results.forEach((x) => this.vm.collect(x, ids, marks))
    return { text: r.text, mode: 'rules', tools: r.tools, ids: [...ids], marks }
  }
}

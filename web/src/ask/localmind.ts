/**
 * The built-in model: answers common questions straight from the scene graph, in the page, instantly and
 * with no account — when Claude is not available, or for questions this simple. It reads the question
 * for an intent (show / where, how many, the highest / lowest / longest, systems) and the things it names
 * (a system by its words — "fire protection", "sprinklers", "supply air" — a class with its synonyms, or
 * an id), runs the scene-graph query, and returns a short lead, the ids to light up and the ones to number.
 * Anything it does not recognise goes on to the rule router (voxelmind) and then to Claude.
 */
import { ftIn } from './tools.js'
import { classInText } from '../kg/words'
import type { TripleStore } from '../kg/store'

type Obj = {
  id: string; class: string; bbox_min: number[]; bbox_max: number[]; dims?: { length: number; depth: number; height: number }
  mep?: { system?: string; bottom_elev_ft?: number; top_elev_ft?: number; size?: string; length_ft?: number }
  storage?: { kind: 'rack' | 'pallet'; host: string; bay?: number; level?: number; side?: string; pos?: number }
}
type Sys = { id: string; type: string; label: string; elements: string[] }
type Scene = { objects: Obj[]; systems?: Sys[]; aisles?: { id: string }[]; doors?: { id: string; width: number; height?: number }[] }

export type LocalAnswer = { text: string; lead: string; ids: string[]; focus: string[]; tools: string[] }

const SYSTEM_WORDS: [RegExp, string][] = [
  [/\b(fire[- ]?protection|sprinklers?|fire sprinklers?|fp)\b/, 'fire_protection'],
  [/\b(supply air|hvac supply|supply ducts?|hs)\b/, 'hvac_supply'],
  [/\b(return air|hvac return|return ducts?|hr)\b/, 'hvac_return'],
  [/\b(electrical|cable trays?|conduits?|el)\b/, 'electrical'],
  [/\b(lighting|light fixtures?|lights|luminaires?|lt)\b/, 'lighting'],
  [/\b(plumbing|process pipe|water pipe|pl)\b/, 'plumbing'],
  [/\b(hvac|ductwork|air system|mechanical)\b/, 'hvac'],
]

const CLASS_WORDS: [RegExp, string][] = [
  // goods first: "pallet loads" are loads, "how many crates / boxes / cartons" too
  [/\b(crates?|box(es)?|cartons?|cases|totes?|packages?|parcels?|loads|load|goods|inventory|stock|items?|products?|merchandise)\b/, 'load'],
  [/\b(racks?|racking|shelving|shelves|rack rows?)\b/, 'rack'],
  [/\b(columns?|pillars?|posts?)\b/, 'column'],
  [/\b(forklifts?|lift trucks?|reach trucks?)\b/, 'forklift'],
  [/\b(pallets?|skids?)\b/, 'pallet'],
  [/\b(sprinkler heads?|heads)\b/, 'sprinkler'],
  [/\b(pipes?|piping|pipework)\b/, 'pipe'],
  [/\b(ducts?|ductwork)\b/, 'duct'],
  [/\b(diffusers?|vents?|grilles?)\b/, 'diffuser'],
  [/\b(cable trays?|trays?)\b/, 'cable_tray'],
  [/\b(conduits?)\b/, 'conduit'],
  [/\b(lights?|light fixtures?|luminaires?)\b/, 'light'],
  [/\b(hangers?|supports?)\b/, 'hanger'],
  [/\b(equipment|machines?)\b/, 'equipment'],
]

const nice = (c: string) => c.replace(/_/g, ' ')
const plural = (n: number, w: string) => `${n} ${nice(w)}${n === 1 ? '' : /s$|sh$|ch$/.test(w) ? 'es' : 's'}`
const list = (xs: string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`)

export function makeLocalMind(S: Scene, kg?: TripleStore | null) {
  const byId = new Map(S.objects.map((o) => [o.id, o]))
  const systems = S.systems ?? []
  const low = (o: Obj) => o.mep?.bottom_elev_ft ?? o.bbox_min[2]
  const high = (o: Obj) => o.mep?.top_elev_ft ?? o.bbox_max[2]

  function systemsNamed(s: string): Sys[] {
    const id = s.match(/\b(fp|hs|hr|el|lt|pl|mx)\s*-?\s*(\d+)\b/i)
    if (id) return systems.filter((x) => x.id.toLowerCase() === `${id[1]}${id[2]}`.toLowerCase())
    for (const [re, type] of SYSTEM_WORDS) {
      if (!re.test(s)) continue
      const hit = systems.filter((x) => (type === 'hvac' ? x.type.startsWith('hvac') : x.type === type))
      if (hit.length) return hit
    }
    return []
  }
  function classNamed(s: string): string | null {
    for (const [re, c] of CLASS_WORDS) if (re.test(s) && S.objects.some((o) => o.class === c)) return c
    return null
  }
  function sysFacts(x: Sys) {
    const els = x.elements.map((e) => byId.get(e)).filter((o): o is Obj => !!o)
    const counts: Record<string, number> = {}
    for (const o of els) counts[o.class] = (counts[o.class] ?? 0) + 1
    const runs = els.filter((o) => ['pipe', 'duct', 'cable_tray', 'conduit'].includes(o.class)).sort((a, b) => (b.mep?.length_ft ?? 0) - (a.mep?.length_ft ?? 0))
    const lowest = els.reduce<Obj | null>((m, o) => (!m || low(o) < low(m) ? o : m), null)
    const highest = els.reduce<Obj | null>((m, o) => (!m || high(o) > high(m) ? o : m), null)
    const length = runs.reduce((t, o) => t + (o.mep?.length_ft ?? 0), 0)
    return { els, counts, runs, lowest, highest, length }
  }

  function answer(q: string): LocalAnswer | null {
    const s = q.toLowerCase()
    const sys = systemsNamed(s)
    const cls = classNamed(s)

    // highest / lowest system ("the lowest and highest system")
    if (/\bsystems?\b/.test(s) && /\b(lowest|highest|low|high|top|bottom)\b/.test(s) && !sys.length) {
      // a system's height is where most of it runs (the median bottom), so one riser to the floor does not decide it
      const median = (v: number[]) => { const a = [...v].sort((p, q) => p - q); return a[Math.floor(a.length / 2)] }
      const f = systems.map((x) => ({ x, ...sysFacts(x) })).filter((x) => x.els.length).map((x) => ({ ...x, at: median(x.els.map(low)) }))
      if (!f.length) return null
      f.sort((a, b) => a.at - b.at)
      const lo = f[0], hi = f[f.length - 1]
      const pick = (x: (typeof f)[number]) => [...x.els].sort((a, b) => Math.abs(low(a) - x.at) - Math.abs(low(b) - x.at))[0].id
      const lead = `Lowest: ${lo.x.id} ${lo.x.label.toLowerCase()}, mostly at ${ftIn(lo.at)}. Highest: ${hi.x.id} ${hi.x.label.toLowerCase()}, mostly at ${ftIn(hi.at)}.`
      const rest = f.map((x) => `${x.x.id} mostly at ${ftIn(x.at)} (${ftIn(low(x.lowest!))} to ${ftIn(high(x.highest!))})`).join('; ')
      return { lead, text: `${lead}\nEvery system by the height of its runs above the floor, lowest first: ${rest}.`, ids: [...lo.x.elements, ...hi.x.elements], focus: [pick(lo), pick(hi)], tools: ['list_systems'] }
    }

    // a system: where / show / what is it
    if (sys.length && !/\bhow many\b/.test(s) && !/clearance|headroom|over a\d/i.test(s)) {
      // "the FP pipes": only that class of the system
      if (cls && cls !== 'sprinkler' || cls === 'sprinkler' && /\bheads?\b/.test(s)) {
        const els = sys.flatMap((x) => x.elements).map((e) => byId.get(e)).filter((o): o is Obj => !!o && o.class === cls)
        if (els.length) {
          const len = els.reduce((t, o) => t + (o.mep?.length_ft ?? 0), 0)
          const lead = `${plural(els.length, cls)} of ${sys.map((x) => x.id).join(' and ')} highlighted${len ? `, ${Math.round(len)} ft in all` : ''}.`
          const sizes: Record<string, number> = {}
          for (const o of els) if (o.mep?.size) sizes[o.mep.size] = (sizes[o.mep.size] ?? 0) + (o.mep.length_ft ?? 1)
          const by = Object.entries(sizes).sort((a, b) => b[1] - a[1]).map(([z, l]) => `${z}${len ? ` ${Math.round(l)} ft` : ''}`).join(', ')
          return { lead, text: `${lead}${by ? `\nBy size: ${by}.` : ''}`, ids: els.map((o) => o.id), focus: [...els].sort((a, b) => (b.mep?.length_ft ?? 0) - (a.mep?.length_ft ?? 0)).slice(0, 6).map((o) => o.id), tools: ['get_system'] }
        }
      }
      const parts = sys.map((x) => {
        const f = sysFacts(x)
        const what = Object.entries(f.counts).sort((a, b) => b[1] - a[1]).map(([c, n]) => plural(n, c)).join(', ')
        const main = f.runs[0]?.mep?.size ? `, mostly ${f.runs[0].mep.size}` : ''
        return { x, f, line: `${x.id} ${x.label.toLowerCase()}: ${what}${main}${f.length ? `, ${Math.round(f.length)} ft of runs` : ''}, from ${ftIn(low(f.lowest!))} to ${ftIn(high(f.highest!))} above the floor` }
      })
      const ids = parts.flatMap((p) => p.x.elements)
      const focus = parts.flatMap((p) => p.f.runs.slice(0, 3).map((o) => o.id)).slice(0, 6)
      const lead = parts.length === 1 ? `${parts[0].x.id} ${parts[0].x.label.toLowerCase()} is highlighted: ${plural(parts[0].f.els.length, 'element')}.` : `${list(parts.map((p) => p.x.id))} are highlighted.`
      return { lead, text: `${lead}\n${parts.map((p) => p.line).join('.\n')}.`, ids, focus, tools: ['get_system'] }
    }

    // how many
    if (/\bhow many\b|\bcount\b|\bnumber of\b|\btotal\b/.test(s)) {
      // loads (crates, boxes): where they are stored narrows the count
      if (cls === 'load') {
        const rack = s.match(/\b(r\d+)\b/)?.[1]?.toUpperCase()
        const pallet = s.match(/\b(p\d+)\b/)?.[1]?.toUpperCase()
        const level = Number(s.match(/\blevel\s*(\d+)/)?.[1] ?? NaN)
        const bay = Number(s.match(/\bbay\s*(\d+)/)?.[1] ?? NaN)
        const side = s.match(/\bside\s*([ab])\b/)?.[1]?.toUpperCase()
        const floor = /\b(on the floor|floor|on pallets|floor pallets?)\b/.test(s) && !rack
        const inRacks = /\b(in (the )?racks?|racked|on (the )?shel(f|ves))\b/.test(s) && !rack
        const all = S.objects.filter((o) => o.class === 'load')
        const hit = all.filter((o) => {
          const st = o.storage
          if (rack && (st?.kind !== 'rack' || st.host !== rack)) return false
          if (pallet && (st?.kind !== 'pallet' || st.host !== pallet)) return false
          if (floor && st?.kind !== 'pallet') return false
          if (inRacks && st?.kind !== 'rack') return false
          if (!Number.isNaN(level) && st?.level !== level) return false
          if (!Number.isNaN(bay) && st?.bay !== bay) return false
          if (side && st?.side !== side) return false
          return true
        })
        const where = [rack && `in ${rack}`, pallet && `on ${pallet}`, floor && 'on floor pallets', inRacks && 'in the racks', !Number.isNaN(bay) && `bay ${bay}`, !Number.isNaN(level) && `level ${level}`, side && `side ${side}`].filter(Boolean).join(', ')
        const racked = hit.filter((o) => o.storage?.kind === 'rack').length
        const lead = `There ${hit.length === 1 ? 'is' : 'are'} ${plural(hit.length, 'load')} (crates)${where ? ` ${where}` : ''}.`
        const byHost: Record<string, number> = {}
        for (const o of hit) byHost[o.storage?.host ?? '?'] = (byHost[o.storage?.host ?? '?'] ?? 0) + 1
        const split = where ? '' : `\n${racked} in rack slots, ${hit.length - racked} on floor pallets. By holder: ${Object.entries(byHost).filter(([h]) => h.startsWith('R')).map(([h, n]) => `${h} ${n}`).join(', ')}.`
        return { lead, text: `${lead}${split}`, ids: hit.map((o) => o.id), focus: hit.length <= 9 ? hit.map((o) => o.id) : [], tools: ['list_objects'] }
      }
      if (sys.length && cls) {
        const els = sys.flatMap((x) => x.elements).map((e) => byId.get(e)).filter((o): o is Obj => !!o && o.class === cls)
        const lead = `${sys.map((x) => x.id).join(' and ')} has ${plural(els.length, cls)}.`
        return { lead, text: lead, ids: els.map((o) => o.id), focus: els.slice(0, 9).map((o) => o.id), tools: ['get_system'] }
      }
      if (/\baisles?\b/.test(s) && S.aisles) return { lead: `There are ${plural(S.aisles.length, 'aisle')}: ${list(S.aisles.map((a) => a.id))}.`, text: `There are ${plural(S.aisles.length, 'aisle')}: ${list(S.aisles.map((a) => a.id))}.`, ids: [], focus: [], tools: ['get_aisles'] }
      if (/\bdoors?\b/.test(s) && S.doors) return { lead: `There are ${plural(S.doors.length, 'door')}: ${list(S.doors.map((d) => d.id))}.`, text: `There are ${plural(S.doors.length, 'door')}: ${list(S.doors.map((d) => d.id))}.`, ids: [], focus: [], tools: ['get_doors'] }
      if (cls) {
        const os = S.objects.filter((o) => o.class === cls)
        const lead = `There ${os.length === 1 ? 'is' : 'are'} ${plural(os.length, cls)}${os.length <= 9 ? `: ${list(os.map((o) => o.id))}` : ''}.`
        return { lead, text: lead, ids: os.map((o) => o.id), focus: os.slice(0, 9).map((o) => o.id), tools: ['list_objects'] }
      }
    }

    // the most of something: tallest / lowest / longest / biggest
    const sup = s.match(/\b(tallest|highest|lowest|longest|shortest|biggest|largest|smallest|widest)\b/)
    if (sup && (cls || sys.length)) {
      const pool = sys.length ? sys.flatMap((x) => x.elements).map((e) => byId.get(e)).filter((o): o is Obj => !!o && (!cls || o.class === cls)) : S.objects.filter((o) => o.class === cls)
      if (!pool.length) return null
      const size = (o: Obj) => (o.bbox_max[0] - o.bbox_min[0]) * (o.bbox_max[1] - o.bbox_min[1]) * (o.bbox_max[2] - o.bbox_min[2])
      const len = (o: Obj) => o.mep?.length_ft ?? Math.max(o.bbox_max[0] - o.bbox_min[0], o.bbox_max[1] - o.bbox_min[1])
      const [key, dir, say] = ({
        tallest: [(o: Obj) => o.bbox_max[2] - o.bbox_min[2], -1, (o: Obj) => `${ftIn(o.bbox_max[2] - o.bbox_min[2])} tall`],
        highest: [high, -1, (o: Obj) => `top at ${ftIn(high(o))} above the floor`],
        lowest: [low, 1, (o: Obj) => `bottom at ${ftIn(low(o))} above the floor`],
        longest: [len, -1, (o: Obj) => `${ftIn(len(o))} long`],
        shortest: [len, 1, (o: Obj) => `${ftIn(len(o))} long`],
        widest: [(o: Obj) => Math.min(o.bbox_max[0] - o.bbox_min[0], o.bbox_max[1] - o.bbox_min[1]), -1, (o: Obj) => `${ftIn(Math.min(o.bbox_max[0] - o.bbox_min[0], o.bbox_max[1] - o.bbox_min[1]))} wide`],
        biggest: [size, -1, (o: Obj) => `${Math.round(size(o))} cu ft of box`],
        largest: [size, -1, (o: Obj) => `${Math.round(size(o))} cu ft of box`],
        smallest: [size, 1, (o: Obj) => `${Math.round(size(o))} cu ft of box`],
      } as Record<string, [(o: Obj) => number, number, (o: Obj) => string]>)[sup[1]]
      const best = [...pool].sort((a, b) => dir * (key(a) - key(b)))[0]
      const what = cls ? nice(cls) : `${sys.map((x) => x.id).join(' / ')} element`
      const lead = `The ${sup[1]} ${what} is ${best.id}${best.mep?.size ? ` (${best.mep.size})` : ''}, ${say(best)}.`
      return { lead, text: lead, ids: [best.id], focus: [best.id], tools: ['list_objects'] }
    }

    // a word the ontology knows (a synonym, or a broader or inferred class): count its instances in the graph
    if (!cls && kg && /\bhow many\b|\bcount\b|\bnumber of\b|\b(where|show|find|highlight|list)\b/.test(s)) {
      const hitC = classInText(s, kg)
      if (hitC?.ort) {
        const cid = kg.id(hitC.ort), tid = kg.id('rdf:type')
        if (cid !== undefined && tid !== undefined) {
          const xs = [...kg.match(undefined, tid, cid)].map(([x]) => kg.terms[x]).filter((t): t is string => typeof t === 'string' && t.startsWith('site:')).map((t) => t.slice(5))
          const label = kg.k.vocab.classes[hitC.ort]?.label ?? hitC.word
          const lead = `There ${xs.length === 1 ? 'is' : 'are'} ${xs.length} ${xs.length === 1 ? label : label.endsWith('s') ? label : `${label}s`} in the knowledge graph${xs.length && xs.length <= 9 ? `: ${list(xs)}` : ''}.`
          const inScene = xs.filter((x) => byId.has(x))
          return { lead, text: `${lead}\nCounted as ${hitC.ort} after reasoning (subclasses and inferred classes included).`, ids: inScene, focus: inScene.length <= 9 ? inScene : [], tools: ['sparql_query'] }
        }
      }
    }

    // where is / show me a class
    if (cls && /\b(where|show|find|highlight|locate|see)\b/.test(s)) {
      const os = S.objects.filter((o) => o.class === cls)
      const lead = `${plural(os.length, cls)} highlighted${os.length <= 9 ? `: ${list(os.map((o) => o.id))}` : ''}.`
      return { lead, text: lead, ids: os.map((o) => o.id), focus: os.slice(0, 9).map((o) => o.id), tools: ['list_objects'] }
    }
    return null
  }

  return { answer }
}

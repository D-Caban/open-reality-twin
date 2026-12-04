/**
 * What people call things: the ontology's labels and synonyms (skos:altLabel), mapped to the
 * segmentation's class names. The knowledge graph's vocabulary is used when it is loaded; this table
 * keeps search and the built-in model working without it.
 */
import type { TripleStore } from './store'

/** segmentation class -> the words for it (the ontology's labels and altLabels) */
export const CLASS_WORDS: Record<string, string[]> = {
  load: ['load', 'crate', 'box', 'carton', 'case', 'tote', 'package', 'parcel', 'unit load', 'pallet load', 'item', 'goods', 'inventory', 'stock', 'product', 'merchandise'],
  rack: ['rack', 'racking', 'shelving', 'shelf', 'rack row', 'pallet rack'],
  pallet: ['pallet', 'skid'],
  column: ['column', 'pillar', 'post', 'stanchion'],
  forklift: ['forklift', 'lift truck', 'reach truck', 'fork truck'],
  sprinkler: ['sprinkler head', 'sprinkler', 'head', 'fire sprinkler'],
  pipe: ['pipe', 'piping', 'pipework'],
  duct: ['duct', 'ductwork', 'air duct'],
  diffuser: ['diffuser', 'vent', 'grille', 'air terminal'],
  cable_tray: ['cable tray', 'tray', 'cable ladder'],
  conduit: ['conduit'],
  light: ['light fixture', 'light', 'luminaire', 'lamp'],
  hanger: ['hanger', 'pipe hanger', 'support'],
  equipment: ['equipment', 'machine'],
  partition: ['partition', 'divider'],
}

const ORT_TO_CLASS: Record<string, string> = {
  'ort:Load': 'load', 'ort:Rack': 'rack', 'ort:Pallet': 'pallet', 'ort:Column': 'column', 'ort:Forklift': 'forklift',
  'ort:SprinklerHead': 'sprinkler', 'ort:Pipe': 'pipe', 'ort:Duct': 'duct', 'ort:Diffuser': 'diffuser', 'ort:CableTray': 'cable_tray',
  'ort:Conduit': 'conduit', 'ort:LightFixture': 'light', 'ort:Hanger': 'hanger', 'ort:Equipment': 'equipment', 'ort:Partition': 'partition',
}

const forms = (w: string) => {
  const s = w.toLowerCase().trim()
  return [s, s.replace(/ies$/, 'y'), s.replace(/(ch|sh|x|s)es$/, '$1'), s.replace(/s$/, '')]
}

/** The segmentation class a word (singular or plural) names, or null. */
export function classOfWord(word: string): string | null {
  const f = forms(word)
  for (const [c, ws] of Object.entries(CLASS_WORDS)) if (ws.some((w) => f.includes(w))) return c
  return null
}

/** The first thing a question names: two-word names before single words ("cable trays", "lift trucks"). */
export function classInText(text: string, kg?: TripleStore | null): { cls: string | null; ort: string | null; word: string } | null {
  const words = text.toLowerCase().match(/[a-z]+/g) ?? []
  const grams = [...words.slice(0, -1).map((w, i) => `${w} ${words[i + 1]}`), ...words]
  for (const g of grams) {
    const c = classOfWord(g)
    if (c) return { cls: c, ort: Object.entries(ORT_TO_CLASS).find(([, v]) => v === c)?.[0] ?? null, word: g }
  }
  if (kg) for (const g of grams) {
    if (g.length < 4) continue
    const iri = kg.classFor(g)
    if (iri) return { cls: ORT_TO_CLASS[iri] ?? null, ort: iri, word: g }
  }
  return null
}

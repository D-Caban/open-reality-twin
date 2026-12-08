/**
 * The scene graph as an OpenUSD stage (.usda), written in the page: no server needed.
 *
 * SimReady-style prims (the same layout as the engine's validated scene.usdc, seg3d.scene.omniverse): every
 * object is a Cube prim sized to its box with
 *  - appearance: a UsdPreviewSurface material per class under /World/Looks,
 *  - semantics: OpenUSD's SemanticsLabelsAPI (class label, for synthetic data and perception),
 *  - physics: a collider on everything, a rigid body with its estimated mass on movable things
 *    (pallets, loads, forklifts), and a physics material (friction, density) bound per object,
 *  - its display colour and the scan's id, confidence and label source as custom data.
 * Z-up, metres, kilograms, floor at 0, a physics scene with gravity. Masses are estimates (box volume x solid
 * share x density). Unlike the engine's stage, it carries the edits made in the page (materials, conditions).
 */
import { defaultMaterial, MATERIALS, physicalOf, type Attrs } from '../spatial/physics'
import { CLASS_COLOURS, type SceneDoc } from '../viewer/VoxelModel'
import { groupOf, primName, STAGE_GROUPS } from './stage'

const f = (v: number) => (Math.round(v * 10000) / 10000).toString()
const str = (s: string) => JSON.stringify(s)
const rgb = (hex: string) => {
  const n = parseInt(hex.replace('#', ''), 16)
  return `(${f(((n >> 16) & 255) / 255)}, ${f(((n >> 8) & 255) / 255)}, ${f((n & 255) / 255)})`
}

/** sRGB hex -> linear (UsdPreviewSurface inputs are linear) */
const linear = (hex: string) => {
  const n = parseInt(hex.replace('#', ''), 16)
  return `(${[16, 8, 0].map((sh) => {
    const c = ((n >> sh) & 255) / 255
    return f(c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
  }).join(', ')})`
}
/** UsdPreviewSurface roughness, metallic per physical material (seg3d.scene.omniverse.MATERIALS) */
const SURFACE: Record<string, [number, number]> = {
  steel: [0.45, 0.6], 'galvanised steel': [0.35, 0.7], aluminium: [0.3, 0.8], brass: [0.35, 0.9], glass: [0.05, 0],
  plastic: [0.5, 0], wood: [0.7, 0], cardboard: [0.85, 0], concrete: [0.9, 0], gypsum: [0.9, 0], rubber: [0.9, 0],
}

export type UsdOpts = {
  name?: string
  /** metres per scene unit */
  unit: number
  attrs: (id: string) => Attrs | undefined
  /** label provenance per object id */
  source?: (id: string) => string
  /** voxel size in metres, recorded on the stage */
  voxelM?: number
}

export function toUSDA(doc: SceneDoc, o: UsdOpts): string {
  const env = (doc.envelope ?? {}) as { floor_z?: number }
  const fz = Number(env.floor_z ?? 0)
  const sys = new Map((doc.systems ?? []).map((s) => [s.id, s]))
  const used = new Set<string>()
  const looks = new Map<string, string>() // class -> its default physical material
  // group -> branch (class or MEP system) -> prim text
  const tree = new Map<string, Map<string, string[]>>()
  for (const ob of doc.objects) {
    const p = physicalOf(ob, o.unit, o.attrs(ob.id))
    used.add(p.material)
    if (!looks.has(ob.class)) looks.set(ob.class, defaultMaterial(ob.class))
    const g = groupOf(ob)
    const branch = g === 'MEP' ? ob.mep?.system ?? ob.class : ob.class
    const c = [0, 1, 2].map((k) => ((ob.bbox_min[k] + ob.bbox_max[k]) / 2 - (k === 2 ? fz : 0)) * o.unit)
    const s = [0, 1, 2].map((k) => Math.max(0.005, (ob.bbox_max[k] - ob.bbox_min[k]) * o.unit))
    const colour = (ob.mep?.system && sys.get(ob.mep.system)?.colour) || CLASS_COLOURS[ob.class] || '#8a8f96'
    const schemas = ['SemanticsLabelsAPI:class', 'PhysicsCollisionAPI', 'MaterialBindingAPI', ...(p.movable ? ['PhysicsRigidBodyAPI', 'PhysicsMassAPI'] : [])]
    const custom = [
      `string sceneId = ${str(ob.id)}`,
      typeof ob.confidence === 'number' ? `double confidence = ${f(ob.confidence)}` : null,
      o.source ? `string labelSource = ${str(o.source(ob.id))}` : null,
      ob.mep?.size ? `string mepSize = ${str(String(ob.mep.size))}` : null,
      o.attrs(ob.id)?.condition ? `string condition = ${str(String(o.attrs(ob.id)!.condition))}` : null,
    ].filter(Boolean)
    const prim = [
      `def Cube ${str(primName(ob.id))} (`,
      `    prepend apiSchemas = [${schemas.map(str).join(', ')}]`,
      `    customData = {`,
      ...custom.map((l) => `        ${l}`),
      `    }`,
      `)`,
      `{`,
      `    double size = 1`,
      `    float3[] extent = [(-0.5, -0.5, -0.5), (0.5, 0.5, 0.5)]`,
      `    double3 xformOp:translate = (${c.map(f).join(', ')})`,
      `    float3 xformOp:scale = (${s.map(f).join(', ')})`,
      `    uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:scale"]`,
      `    color3f[] primvars:displayColor = [${rgb(colour)}]`,
      `    token[] semantics:labels:class = [${str(ob.class)}]`,
      `    rel material:binding = </World/Looks/${primName(ob.class)}>`,
      `    rel material:binding:physics = </World/PhysicsMaterials/${primName(p.material)}>`,
      ...(p.movable ? [`    float physics:mass = ${f(p.mass)}`, `    bool physics:rigidBodyEnabled = 1`] : []),
      `}`,
    ]
    let br = tree.get(g)
    if (!br) tree.set(g, (br = new Map()))
    const list = br.get(branch) ?? []
    list.push(prim.join('\n'))
    br.set(branch, list)
  }
  const ind = (text: string, n: number) => text.split('\n').map((l) => ' '.repeat(n) + l).join('\n')
  const out: string[] = [
    '#usda 1.0',
    '(',
    `    defaultPrim = "World"`,
    `    kilogramsPerUnit = 1`,
    `    metersPerUnit = 1`,
    `    upAxis = "Z"`,
    `    doc = ${str(`${o.name ?? 'VoxelMind'}: scan -> voxels -> scene graph. One prim per object with semantics and physics (SimReady style). Masses are estimates.`)}`,
    ')',
    '',
    'def Xform "World" (',
    '    kind = "assembly"',
    '    customData = {',
    `        string generator = "VoxelMind"`,
    ...(o.voxelM ? [`        double voxelSizeMeters = ${f(o.voxelM)}`] : []),
    `        int objectCount = ${doc.objects.length}`,
    '    }',
    ')',
    '{',
    '    def PhysicsScene "PhysicsScene"',
    '    {',
    '        vector3f physics:gravityDirection = (0, 0, -1)',
    '        float physics:gravityMagnitude = 9.81',
    '    }',
    '',
    '    def Scope "Looks"',
    '    {',
  ]
  for (const [cls, mat] of [...looks].sort()) {
    const [rough, metal] = SURFACE[mat] ?? [0.7, 0]
    out.push(ind([
      `def Material ${str(primName(cls))}`,
      `{`,
      `    token outputs:surface.connect = </World/Looks/${primName(cls)}/PreviewSurface.outputs:surface>`,
      ``,
      `    def Shader "PreviewSurface"`,
      `    {`,
      `        uniform token info:id = "UsdPreviewSurface"`,
      `        color3f inputs:diffuseColor = ${linear(CLASS_COLOURS[cls] || '#8a8f96')}`,
      `        float inputs:roughness = ${f(rough)}`,
      `        float inputs:metallic = ${f(metal)}`,
      ...(mat === 'glass' ? [`        float inputs:opacity = 0.4`] : []),
      `        token outputs:surface`,
      `    }`,
      `}`,
    ].join('\n'), 8))
  }
  out.push('    }', '', '    def Scope "PhysicsMaterials"', '    {')
  for (const m of [...used].sort()) {
    const mat = MATERIALS[m]
    out.push(ind([
      `def Material ${str(primName(m))} (`,
      `    prepend apiSchemas = ["PhysicsMaterialAPI"]`,
      `)`,
      `{`,
      `    float physics:staticFriction = ${f(mat.friction)}`,
      `    float physics:dynamicFriction = ${f(mat.friction * 0.9)}`,
      `    float physics:density = ${f(mat.density)}`,
      `}`,
    ].join('\n'), 8))
  }
  out.push('    }')
  for (const g of STAGE_GROUPS) {
    const br = tree.get(g.id)
    if (!br) continue
    out.push('', `    def Xform ${str(g.id)} (`, '        kind = "group"', '    )', '    {')
    for (const [branch, prims] of br) {
      const label = g.id === 'MEP' ? sys.get(branch)?.label : undefined
      out.push(`        def Xform ${str(primName(branch))}${label ? ` (\n            doc = ${str(label)}\n        )` : ''}`, '        {')
      out.push(...prims.map((p) => ind(p, 12)))
      out.push('        }')
    }
    out.push('    }')
  }
  out.push('}', '')
  return out.join('\n')
}

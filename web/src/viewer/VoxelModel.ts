/**
 * VoxelMind voxel model (seg3d `voxel_payload`): exposed faces only, per-corner ambient occlusion,
 * thin voxel edges, sRGB-packed colours. Colour modes (materials / class / MEP system) and selection
 * re-tint the same vertex buffer without re-meshing.
 */
import * as THREE from 'three'
import type { OrientRemap } from '../lib/orient'
import { M_PER_FT } from '../lib/units'

export type VoxelPayload = {
  voxel_size_ft: number
  origin_ft: number[]
  dims: number[]
  n: number
  ijk: string
  rgb: string
  cls: string
  obj: string
  classes: Record<string, number>
  colour_source?: string
  /** scene frame -> original scan frame (API jobs); absent = the scan was already Z-up with floor at 0 */
  frame?: { rotation_to_zup: number[][]; floor_z_m: number }
}

export type SceneDoc = {
  meta?: { name?: string; units?: string; points?: number }
  frame?: { rotation_to_zup: number[][] }
  envelope?: Record<string, unknown>
  counts?: Record<string, number>
  objects: SceneObject[]
  systems?: { id: string; type: string; label: string; colour: string; elements: string[]; length_m?: number; length_ft?: number; counts?: Record<string, number>; lowest_elev_m?: number; lowest_elev_ft?: number }[]
  [k: string]: unknown
}

export type SceneObject = {
  id: string
  class: string
  bbox_min: number[]
  bbox_max: number[]
  dims?: Record<string, number>
  centroid?: number[]
  mep?: { kind: string; system?: string; system_type?: string; size?: string; nominal?: string; bottom_elev_ft?: number; length_ft?: number; [k: string]: unknown }
  rack?: Record<string, unknown>
  [k: string]: unknown
}

export type ColourMode = 'materials' | 'class' | 'system'

/** Class palette (matches seg3d's VoxelMind viewer). */
export const CLASS_COLOURS: Record<string, string> = {
  unclassified: '#8a8f96', floor: '#9b9a94', wall: '#c9c4b8', ceiling: '#d8d6d0', column: '#7f8c99',
  rack: '#e07b39', load: '#c9a66b', forklift: '#f2c230', pallet: '#a87c4f', furniture: '#8d6e63',
  object: '#6f7f8f', partition: '#b5b0a5', chair: '#5b7aa6', table: '#9c7a5b',
  pipe: '#d7263d', sprinkler: '#ff5a5f', hanger: '#6b6f75', duct: '#1f6fd1', diffuser: '#58a6ff',
  conduit: '#f08a24', cable_tray: '#e0a030', light: '#f2e6a0', equipment: '#7b4fb8', mep: '#7b4fb8',
}

const b64 = (s: string) => {
  const bin = atob(s)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/** OrientRemap as a matrix: original scan frame -> viewer world (Y-up). */
export function remapMatrix(remap: OrientRemap | null): THREE.Matrix4 {
  const map = remap?.map ?? [{ src: 0, sign: 1 }, { src: 2, sign: 1 }, { src: 1, sign: -1 }] // Z-up default
  const m = new THREE.Matrix4()
  const e = [0, 0, 0, 0, 0, 0, 0, 0, 0]
  map.forEach((a, row) => { e[row * 3 + a.src] = a.sign })
  m.set(e[0], e[1], e[2], 0, e[3], e[4], e[5], 0, e[6], e[7], e[8], 0, 0, 0, 0, 1)
  return m
}

/** Scene frame (Z-up, metres) -> viewer world. */
export function sceneToWorld(remap: OrientRemap | null, rotationToZup?: number[][]): THREE.Matrix4 {
  const m = remapMatrix(remap)
  if (rotationToZup) {
    const R = rotationToZup
    // original = R^T * scene
    const rt = new THREE.Matrix4().set(R[0][0], R[1][0], R[2][0], 0, R[0][1], R[1][1], R[2][1], 0, R[0][2], R[1][2], R[2][2], 0, 0, 0, 0, 1)
    m.multiply(rt)
  }
  return m
}

/** World-space boxes for scene objects (units: the scene's own, ft or m). */
export function sceneObjectBoxes(doc: SceneDoc, toWorld: THREE.Matrix4): THREE.Box3[] {
  const k = doc.meta?.units === 'ft' ? M_PER_FT : 1
  const v = new THREE.Vector3()
  return doc.objects.map((o) => {
    const b = new THREE.Box3()
    for (let c = 0; c < 8; c++) {
      v.set(c & 1 ? o.bbox_max[0] : o.bbox_min[0], c & 2 ? o.bbox_max[1] : o.bbox_min[1], c & 4 ? o.bbox_max[2] : o.bbox_min[2])
      b.expandByPoint(v.multiplyScalar(k).applyMatrix4(toWorld))
    }
    return b
  })
}

const AO = [0.45, 0.64, 0.82, 1.0]
// faces: axis, sign, tangents u, w (u x w = +axis)
const FACES: [number, number, number, number][] = [[0, 1, 1, 2], [0, -1, 1, 2], [1, 1, 2, 0], [1, -1, 2, 0], [2, 1, 0, 1], [2, -1, 0, 1]]

export class VoxelModel {
  readonly payload: VoxelPayload
  readonly mesh: THREE.Mesh
  readonly count: number
  /** grid -> world */
  readonly matrix: THREE.Matrix4
  readonly voxelSize: number // metres
  readonly classNames: string[]
  /** per voxel */
  readonly cls: Uint8Array
  readonly obj: Int16Array
  readonly rgb: Uint8Array
  readonly ijk: Uint16Array
  /** per vertex */
  private vVox: Uint32Array
  private vAo: Uint8Array
  private colour: THREE.BufferAttribute
  readonly material: THREE.MeshStandardMaterial
  private edgeUniform = { value: 1 }

  constructor(payload: VoxelPayload, sceneToWorldM: THREE.Matrix4) {
    this.payload = payload
    const p = payload
    this.ijk = new Uint16Array(b64(p.ijk).buffer)
    this.rgb = b64(p.rgb)
    this.cls = b64(p.cls)
    this.obj = new Int16Array(b64(p.obj).buffer)
    this.count = p.n
    this.classNames = []
    for (const [name, code] of Object.entries(p.classes)) this.classNames[code] = name
    const vs = p.voxel_size_ft
    this.voxelSize = vs * M_PER_FT
    const fz = p.frame?.floor_z_m ?? 0
    // grid -> scene-frame feet -> metres (+ floor) -> world
    this.matrix = sceneToWorldM.clone()
      .multiply(new THREE.Matrix4().makeTranslation(0, 0, fz))
      .multiply(new THREE.Matrix4().makeScale(M_PER_FT, M_PER_FT, M_PER_FT))
      .multiply(new THREE.Matrix4().makeTranslation(p.origin_ft[0], p.origin_ft[1], p.origin_ft[2]))
      .multiply(new THREE.Matrix4().makeScale(vs, vs, vs))

    const [X, Y, Z] = p.dims
    const n = p.n
    const idx = (i: number, j: number, k: number) => (k * Y + j) * X + i
    const occ = new Uint8Array(X * Y * Z)
    const ijk = this.ijk
    for (let v = 0; v < n; v++) occ[idx(ijk[3 * v], ijk[3 * v + 1], ijk[3 * v + 2])] = 1
    const solid = (i: number, j: number, k: number) => (i >= 0 && j >= 0 && k >= 0 && i < X && j < Y && k < Z && occ[idx(i, j, k)] ? 1 : 0)

    let faces = 0
    const q = [0, 0, 0]
    for (let v = 0; v < n; v++) {
      for (const [a, s] of FACES) {
        q[0] = ijk[3 * v]; q[1] = ijk[3 * v + 1]; q[2] = ijk[3 * v + 2]
        q[a] += s
        if (!solid(q[0], q[1], q[2])) faces++
      }
    }
    const pos = new Uint16Array(faces * 12)
    const nor = new Int8Array(faces * 12)
    const index = new Uint32Array(faces * 6)
    this.vVox = new Uint32Array(faces * 4)
    this.vAo = new Uint8Array(faces * 4)
    const corners = [[0, 0], [1, 0], [1, 1], [0, 1]]
    const rev = [[0, 0], [0, 1], [1, 1], [1, 0]]
    const b = [0, 0, 0], c3 = [0, 0, 0], s1 = [0, 0, 0], s2 = [0, 0, 0], cr = [0, 0, 0]
    const ao = [0, 0, 0, 0]
    let f = 0
    for (let v = 0; v < n; v++) {
      const i = ijk[3 * v], j = ijk[3 * v + 1], k = ijk[3 * v + 2]
      for (const [a, s, u, w] of FACES) {
        b[0] = i; b[1] = j; b[2] = k
        b[a] += s
        if (solid(b[0], b[1], b[2])) continue
        const cs = s > 0 ? corners : rev
        for (let c = 0; c < 4; c++) {
          const [du, dw] = cs[c]
          c3[0] = i; c3[1] = j; c3[2] = k
          c3[a] += s > 0 ? 1 : 0
          c3[u] += du
          c3[w] += dw
          const o = 4 * f + c
          pos[3 * o] = c3[0]; pos[3 * o + 1] = c3[1]; pos[3 * o + 2] = c3[2]
          nor[3 * o + a] = s > 0 ? 127 : -127
          // AO from the three cells around this corner in the layer in front of the face
          for (let t = 0; t < 3; t++) { s1[t] = b[t]; s2[t] = b[t]; cr[t] = b[t] }
          s1[u] += du ? 1 : -1
          s2[w] += dw ? 1 : -1
          cr[u] += du ? 1 : -1
          cr[w] += dw ? 1 : -1
          const A = solid(s1[0], s1[1], s1[2]), B = solid(s2[0], s2[1], s2[2]), C = solid(cr[0], cr[1], cr[2])
          const lvl = A && B ? 0 : 3 - (A + B + C)
          ao[c] = lvl
          this.vAo[o] = lvl
          this.vVox[o] = v
        }
        const b0 = 4 * f
        // flip the quad diagonal toward the brighter pair (no AO seams)
        if (ao[0] + ao[2] > ao[1] + ao[3]) index.set([b0, b0 + 1, b0 + 2, b0, b0 + 2, b0 + 3], 6 * f)
        else index.set([b0 + 1, b0 + 2, b0 + 3, b0 + 1, b0 + 3, b0], 6 * f)
        f++
      }
    }

    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3))
    geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3, true))
    this.colour = new THREE.BufferAttribute(new Uint8Array(faces * 12), 3, true)
    geo.setAttribute('color', this.colour)
    geo.setIndex(new THREE.BufferAttribute(index, 1))
    geo.boundingBox = new THREE.Box3(new THREE.Vector3(0, 0, 0), new THREE.Vector3(X, Y, Z))
    geo.boundingSphere = geo.boundingBox.getBoundingSphere(new THREE.Sphere())

    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.82, metalness: 0.04 })
    const edge = this.edgeUniform
    mat.onBeforeCompile = (sh) => {
      sh.uniforms.uEdge = edge
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vGrid;\nvarying vec3 vGridN;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGrid = position;\nvGridN = normal;')
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vGrid;\nvarying vec3 vGridN;\nuniform float uEdge;')
        .replace(
          '#include <color_fragment>',
          `diffuseColor.rgb *= pow( vColor.rgb, vec3( 2.2 ) );
          {
            vec3 inPlane = 1.0 - abs( vGridN );
            vec3 fw = fwidth( vGrid );
            vec3 d = abs( fract( vGrid ) - 0.5 );
            float e = max( max( d.x * inPlane.x, d.y * inPlane.y ), d.z * inPlane.z );
            float px = max( max( fw.x * inPlane.x, fw.y * inPlane.y ), fw.z * inPlane.z );
            float line = smoothstep( 0.5 - max( px, 0.015 ), 0.5, e ) * ( 1.0 - smoothstep( 0.12, 0.3, px ) );
            diffuseColor.rgb *= 1.0 - 0.16 * line * uEdge;
          }`,
        )
    }
    mat.customProgramCacheKey = () => 'voxel-edges-v1'
    this.material = mat
    const mesh = new THREE.Mesh(geo, mat)
    mesh.matrixAutoUpdate = false
    mesh.matrix.copy(this.matrix)
    mesh.castShadow = true
    mesh.receiveShadow = true
    mesh.name = 'voxel-model'
    this.mesh = mesh
  }

  get faces() {
    return this.vVox.length / 4
  }

  set edges(on: boolean) {
    this.edgeUniform.value = on ? 1 : 0
  }

  /** World-space voxel centres (for the navigation index). */
  centres(): Float32Array {
    const out = new Float32Array(this.count * 3)
    const v = new THREE.Vector3()
    const e = this.matrix.elements
    for (let p = 0; p < this.count; p++) {
      v.set(this.ijk[3 * p] + 0.5, this.ijk[3 * p + 1] + 0.5, this.ijk[3 * p + 2] + 0.5)
      // inline applyMatrix4 (affine)
      out[3 * p] = e[0] * v.x + e[4] * v.y + e[8] * v.z + e[12]
      out[3 * p + 1] = e[1] * v.x + e[5] * v.y + e[9] * v.z + e[13]
      out[3 * p + 2] = e[2] * v.x + e[6] * v.y + e[10] * v.z + e[14]
    }
    return out
  }

  /** World bounds of the model. */
  bounds(): THREE.Box3 {
    return this.mesh.geometry.boundingBox!.clone().applyMatrix4(this.matrix)
  }

  /**
   * Re-tint. mode: materials (scan colour or class materials), class palette, or MEP systems
   * (systemColour[obj] for MEP elements, grey for the building). selected: object indices to keep bright.
   */
  paint(mode: ColourMode, systemColour: (obj: number) => string | null, selected: Set<number>, highlight: ((v: number) => boolean) | null = null) {
    const out = this.colour.array as Uint8Array
    const vox = this.vVox
    const lin = new Float32Array(256)
    for (let c = 0; c < 256; c++) { const s = c / 255; lin[c] = s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4) }
    const toSrgb = (x: number) => Math.round(255 * Math.pow(Math.min(Math.max(x, 0), 1), 1 / 2.2))
    // per-voxel base colour (linear)
    const n = this.count
    const base = new Float32Array(n * 3)
    const tmp = new THREE.Color()
    const classLin = this.classNames.map((name) => tmp.set(CLASS_COLOURS[name] ?? '#8a8f96').toArray() as number[])
    const sysCache = new Map<number, number[] | null>()
    for (let v = 0; v < n; v++) {
      let r: number, g: number, b: number
      if (mode === 'materials') {
        r = lin[this.rgb[3 * v]]; g = lin[this.rgb[3 * v + 1]]; b = lin[this.rgb[3 * v + 2]]
      } else if (mode === 'class') {
        const c = classLin[this.cls[v]] ?? classLin[0]
        r = c[0]; g = c[1]; b = c[2]
      } else {
        const o = this.obj[v]
        let c = sysCache.get(o)
        if (c === undefined) {
          const hex = o >= 0 ? systemColour(o) : null
          c = hex ? (tmp.set(hex).toArray() as number[]) : null
          sysCache.set(o, c)
        }
        if (c) { r = c[0]; g = c[1]; b = c[2] }
        else {
          // the building in neutral grey, keeping a little of its material shade
          const l = 0.2126 * lin[this.rgb[3 * v]] + 0.7152 * lin[this.rgb[3 * v + 1]] + 0.0722 * lin[this.rgb[3 * v + 2]]
          r = g = b = 0.25 + 0.35 * l
        }
      }
      let m = 1
      if (selected.size || highlight) {
        const hit = (selected.size && selected.has(this.obj[v])) || (highlight ? highlight(v) : false)
        m = hit ? 1.15 : this.classNames[this.cls[v]] === 'floor' ? 0.7 : 0.38
        if (hit && selected.size) { r = r * 0.6 + 0.12; g = g * 0.6 + 0.3; b = b * 0.6 + 0.42 }
      }
      base[3 * v] = r * m; base[3 * v + 1] = g * m; base[3 * v + 2] = b * m
    }
    for (let o = 0; o < vox.length; o++) {
      const v = vox[o], a = AO[this.vAo[o]]
      out[3 * o] = toSrgb(base[3 * v] * a)
      out[3 * o + 1] = toSrgb(base[3 * v + 1] * a)
      out[3 * o + 2] = toSrgb(base[3 * v + 2] * a)
    }
    this.colour.needsUpdate = true
  }

  dispose() {
    this.mesh.geometry.dispose()
    this.material.dispose()
  }
}

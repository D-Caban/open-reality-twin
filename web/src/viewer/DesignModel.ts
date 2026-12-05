/**
 * A design model appended to the scan: BIM / CAD / mesh geometry (converted by the API to glTF, metres, Y up,
 * one node per element) drawn with the scan, pickable element by element, and placed with a simple
 * transform (move, turn about the vertical, unit scale).
 *
 * Geometry is merged by material (a few draw calls however many elements), with a per-triangle element
 * index for picking, highlighting and element boxes.
 */
import * as THREE from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { M_PER_FT } from '../lib/units'
import { VoxelModel, type VoxelPayload } from './VoxelModel'

/** metres per unit */
export const UNITS: Record<string, number> = { um: 1e-6, mm: 0.001, cm: 0.01, dm: 0.1, in: 0.0254, ft: 0.3048, yd: 0.9144, m: 1, km: 1000, mi: 1609.344 }
export const UNIT_NAMES: Record<string, string> = { mm: 'millimetres', cm: 'centimetres', m: 'metres', in: 'inches', ft: 'feet', yd: 'yards' }

export type ModelElement = {
  name: string
  category: string
  guid?: string
  level?: string
  type?: string
  props?: Record<string, unknown>
  [k: string]: unknown
}

export type ModelInfo = {
  format: string
  source: string
  /** the unit the file was read in (geometry is converted to metres with it) */
  units: string
  up: string
  /** the file did not say its unit: the reader guessed */
  assumed_unit: boolean
  offset_m: number[]
  bbox_m: number[][]
  counts: { elements: number; triangles: number; line_sets: number }
  elements: Record<string, ModelElement>
  warnings: string[]
}

export type Placement = {
  /** metres, world (Y up) */
  x: number
  y: number
  z: number
  /** degrees about the vertical */
  rot: number
  /** the unit the file is in (corrects a wrong guess: scales the model) */
  unit: string
  opacity: number
  visible: boolean
}

/** where model elements live in the viewer's spatial index payloads */
export const MODEL_BASE = 1 << 28
export const MODEL_SPAN = 1 << 21 // elements per model
export const modelPayload = (model: number, el: number) => MODEL_BASE + model * MODEL_SPAN + el

const ELEMENT_KEY = /^(e\d+)(?:_\d+)?$/

type Part = { mesh: THREE.Mesh; triEl: Int32Array }

/** a triangles -> voxels conversion: what went in, what came out, how long it took */
export type VoxelStats = { triangles: number; voxels: number; quads: number; dims: number[]; sizeM: number; ms: number; resolution: number }

export class DesignModel {
  readonly id: string
  name: string
  info: ModelInfo
  /** in the world: placement transform; children are the merged meshes in model coordinates (metres) */
  readonly group = new THREE.Group()
  readonly keys: string[] = []
  readonly parts: Part[] = []
  lines: THREE.LineSegments | null = null
  lineEl: Int32Array = new Int32Array(0)
  placement: Placement
  private highlightMesh: THREE.Mesh | null = null
  private sampleCache: { spacing: number; pos: Float32Array; el: Int32Array } | null = null
  private planes: THREE.Plane[] = []
  /** the same model as voxels (triangles -> voxels), drawn instead of the triangles while `asVoxels` */
  voxel: VoxelModel | null = null
  voxelStats: VoxelStats | null = null
  asVoxels = false
  /** the file it came from (a mesh can be handed to the spatial engine as a scan) */
  file: File | null = null

  constructor(id: string, name: string, root: THREE.Object3D, info: Partial<ModelInfo>) {
    this.id = id
    this.name = name
    this.group.name = `design-model:${id}`
    root.updateMatrixWorld(true)
    const elements: Record<string, ModelElement> = { ...(info.elements ?? {}) }
    const keyIndex = new Map<string, number>()
    const elementOf = (o: THREE.Object3D): number => {
      // our converter names nodes e<N> (e<N>_<k> for extra materials); other glTF / OBJ files: the node name
      let key: string | null = null
      for (let p: THREE.Object3D | null = o; p && p !== root.parent; p = p.parent) {
        const m = ELEMENT_KEY.exec(p.name)
        if (m) { key = m[1]; break }
      }
      if (!key) {
        const named = o.name || o.parent?.name || ''
        key = `n:${named || o.uuid}`
        if (!elements[key]) elements[key] = { name: named || `Part ${this.keys.length + 1}`, category: o.parent && o.parent !== root ? o.parent.name : '' }
      }
      let k = keyIndex.get(key)
      if (k === undefined) {
        k = this.keys.length
        this.keys.push(key)
        keyIndex.set(key, k)
        if (!elements[key]) elements[key] = { name: key, category: '' }
      }
      return k
    }

    // ---- triangles, merged by material look
    const groups = new Map<string, { geos: THREE.BufferGeometry[]; els: number[]; color: THREE.Color; opacity: number; map: THREE.Texture | null }>()
    const segs: number[] = []
    const segEl: number[] = []
    root.traverse((o) => {
      if ((o as THREE.Mesh).isMesh && !(o as THREE.SkinnedMesh).isSkinnedMesh) {
        const mesh = o as THREE.Mesh
        const src = mesh.geometry as THREE.BufferGeometry
        if (!src.getAttribute('position')) return
        const el = elementOf(mesh)
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
        const ranges = src.groups.length && Array.isArray(mesh.material) ? src.groups : [{ start: 0, count: src.index ? src.index.count : src.getAttribute('position').count, materialIndex: 0 }]
        const full = new THREE.BufferGeometry()
        full.setAttribute('position', src.getAttribute('position'))
        // textured meshes (photogrammetry, AI-generated models) keep their UVs and texture
        const textured = mats.some((m) => (m as THREE.MeshStandardMaterial | undefined)?.map) && !!src.getAttribute('uv')
        if (textured) full.setAttribute('uv', src.getAttribute('uv'))
        if (src.index) full.setIndex(src.index)
        const flat = full.toNonIndexed()
        flat.applyMatrix4(mesh.matrixWorld)
        const pos = flat.getAttribute('position') as THREE.BufferAttribute
        const uv = textured ? (flat.getAttribute('uv') as THREE.BufferAttribute) : null
        for (const r of ranges) {
          const m = mats[r.materialIndex ?? 0] as THREE.MeshStandardMaterial | undefined
          const color = m && 'color' in m && m.color ? m.color.clone() : new THREE.Color(0xb8bcc4)
          const opacity = m?.transparent ? m.opacity ?? 1 : 1
          const map = uv ? m?.map ?? null : null
          const sig = `${color.getHexString()}|${opacity.toFixed(2)}|${map ? map.uuid : '-'}`
          const start = Math.max(0, r.start), end = Math.min(pos.count, r.start + r.count)
          if (end - start < 3) continue
          const g = new THREE.BufferGeometry()
          g.setAttribute('position', new THREE.BufferAttribute((pos.array as Float32Array).slice(start * 3, end * 3), 3))
          if (map && uv) g.setAttribute('uv', new THREE.BufferAttribute((uv.array as Float32Array).slice(start * 2, end * 2), 2))
          let bucket = groups.get(sig)
          if (!bucket) groups.set(sig, (bucket = { geos: [], els: [], color, opacity, map }))
          bucket.geos.push(g)
          for (let t = 0; t < (end - start) / 3; t++) bucket.els.push(el)
        }
        flat.dispose()
        full.dispose()
      } else if ((o as THREE.Line).isLine) {
        const line = o as THREE.Line
        const p = line.geometry.getAttribute('position') as THREE.BufferAttribute | undefined
        if (!p) return
        const el = elementOf(line)
        const v = new THREE.Vector3(), w = new THREE.Vector3()
        const idx = line.geometry.index
        const at = (i: number) => (idx ? idx.getX(i) : i)
        const n = idx ? idx.count : p.count
        const step = (line as THREE.LineSegments).isLineSegments ? 2 : 1
        for (let i = 0; i + 1 < n; i += step) {
          v.fromBufferAttribute(p, at(i)).applyMatrix4(line.matrixWorld)
          w.fromBufferAttribute(p, at(i + 1)).applyMatrix4(line.matrixWorld)
          segs.push(v.x, v.y, v.z, w.x, w.y, w.z)
          segEl.push(el)
        }
      }
    })
    // shadows draw every triangle a second time: skipped on very large models (millions of triangles)
    let total = 0
    for (const g of groups.values()) total += g.els.length
    const shadows = total <= 750_000
    for (const { geos, els, color, opacity, map } of groups.values()) {
      const geo = geos.length === 1 ? geos[0] : mergeGeometries(geos, false)
      if (!geo) continue
      if (geos.length > 1) geos.forEach((g) => g.dispose())
      geo.computeVertexNormals()
      geo.computeBoundingBox()
      geo.computeBoundingSphere()
      const mat = new THREE.MeshStandardMaterial({
        color, map, roughness: 0.82, metalness: 0.02, side: THREE.DoubleSide,
        transparent: opacity < 0.99, opacity, depthWrite: opacity >= 0.99,
        polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
      })
      mat.userData.baseOpacity = opacity
      const mesh = new THREE.Mesh(geo, mat)
      mesh.castShadow = shadows && opacity >= 0.99
      mesh.receiveShadow = true
      mesh.name = 'design-model-part'
      this.group.add(mesh)
      this.parts.push({ mesh, triEl: Int32Array.from(els) })
    }
    if (segs.length) {
      const g = new THREE.BufferGeometry()
      g.setAttribute('position', new THREE.Float32BufferAttribute(segs, 3))
      this.lines = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0x39424d }))
      this.lines.name = 'design-model-lines'
      this.lineEl = Int32Array.from(segEl)
      this.group.add(this.lines)
    }
    const box = this.localBox()
    this.info = {
      format: info.format ?? 'Model', source: info.source ?? name, units: info.units ?? 'm', up: info.up ?? 'y',
      assumed_unit: info.assumed_unit ?? true, offset_m: info.offset_m ?? [0, 0, 0],
      bbox_m: info.bbox_m ?? [box.min.toArray(), box.max.toArray()],
      counts: info.counts ?? { elements: this.keys.length, triangles: this.parts.reduce((s, p) => s + p.triEl.length, 0), line_sets: this.lines ? 1 : 0 },
      elements, warnings: info.warnings ?? [],
    }
    this.placement = { x: 0, y: 0, z: 0, rot: 0, unit: this.info.units, opacity: 1, visible: true }
    this.applyPlacement()
  }

  get scale(): number {
    return (UNITS[this.placement.unit] ?? 1) / (UNITS[this.info.units] ?? 1)
  }

  element(k: number): ModelElement | null {
    const key = this.keys[k]
    return key ? this.info.elements[key] ?? { name: key, category: '' } : null
  }

  get triangles(): number {
    return this.parts.reduce((s, p) => s + p.triEl.length, 0)
  }

  localBox(): THREE.Box3 {
    const b = new THREE.Box3()
    for (const p of this.parts) { p.mesh.geometry.computeBoundingBox(); b.union(p.mesh.geometry.boundingBox!) }
    if (this.lines) { this.lines.geometry.computeBoundingBox(); b.union(this.lines.geometry.boundingBox!) }
    return b
  }

  worldBox(): THREE.Box3 {
    this.group.updateMatrixWorld(true)
    return this.localBox().applyMatrix4(this.group.matrixWorld)
  }

  setPlacement(p: Partial<Placement>): void {
    this.placement = { ...this.placement, ...p }
    this.applyPlacement()
  }

  applyPlacement(): void {
    const p = this.placement
    this.group.position.set(p.x, p.y, p.z)
    this.group.rotation.set(0, THREE.MathUtils.degToRad(p.rot), 0)
    this.group.scale.setScalar(this.scale)
    this.group.visible = p.visible
    const vox = this.asVoxels && !!this.voxel
    for (const { mesh } of this.parts) mesh.visible = !vox
    if (this.lines) this.lines.visible = !vox
    if (this.voxel) {
      this.voxel.mesh.visible = vox
      const m = this.voxel.material
      m.opacity = p.opacity
      m.transparent = p.opacity < 0.99
      m.depthWrite = p.opacity >= 0.99
      m.needsUpdate = true
    }
    this.group.updateMatrixWorld(true)
    for (const { mesh } of this.parts) {
      const m = mesh.material as THREE.MeshStandardMaterial
      const o = (m.userData.baseOpacity ?? 1) * p.opacity
      m.opacity = o
      m.transparent = o < 0.99
      m.depthWrite = o >= 0.99
      mesh.castShadow = o >= 0.99
      m.needsUpdate = true
    }
  }

  /** stand the model on a floor level and centre it on a point (the scan's middle) */
  alignTo(centre: THREE.Vector3, floorY: number): void {
    const b = this.localBox()
    const s = this.scale
    const c = b.getCenter(new THREE.Vector3())
    const rot = new THREE.Matrix4().makeRotationY(THREE.MathUtils.degToRad(this.placement.rot))
    const off = new THREE.Vector3(c.x * s, b.min.y * s, c.z * s).applyMatrix4(rot)
    this.setPlacement({ x: centre.x - off.x, y: floorY - off.y, z: centre.z - off.z })
  }

  setClipping(planes: THREE.Plane[]): void {
    this.planes = planes
    for (const { mesh } of this.parts) {
      const m = mesh.material as THREE.Material
      m.clippingPlanes = planes
      m.clipShadows = true
    }
    if (this.lines) (this.lines.material as THREE.Material).clippingPlanes = planes
    if (this.voxel) { this.voxel.material.clippingPlanes = planes; this.voxel.material.clipShadows = true }
    if (this.highlightMesh) (this.highlightMesh.material as THREE.Material).clippingPlanes = planes
  }

  /** box of one element, world space */
  elementBox(el: number): THREE.Box3 | null {
    const b = new THREE.Box3()
    const v = new THREE.Vector3()
    for (const { mesh, triEl } of this.parts) {
      const pos = mesh.geometry.getAttribute('position') as THREE.BufferAttribute
      for (let t = 0; t < triEl.length; t++) {
        if (triEl[t] !== el) continue
        for (let c = 0; c < 3; c++) b.expandByPoint(v.fromBufferAttribute(pos, t * 3 + c))
      }
    }
    if (this.lines) {
      const pos = this.lines.geometry.getAttribute('position') as THREE.BufferAttribute
      for (let s = 0; s < this.lineEl.length; s++) {
        if (this.lineEl[s] !== el) continue
        b.expandByPoint(v.fromBufferAttribute(pos, s * 2)).expandByPoint(v.fromBufferAttribute(pos, s * 2 + 1))
      }
    }
    if (b.isEmpty()) return null
    this.group.updateMatrixWorld(true)
    return b.applyMatrix4(this.group.matrixWorld)
  }

  /** draw one element (or none) highlighted */
  highlight(el: number | null): void {
    if (this.highlightMesh) {
      this.group.remove(this.highlightMesh)
      this.highlightMesh.geometry.dispose()
      ;(this.highlightMesh.material as THREE.Material).dispose()
      this.highlightMesh = null
    }
    if (el === null) return
    const out: number[] = []
    for (const { mesh, triEl } of this.parts) {
      const a = (mesh.geometry.getAttribute('position') as THREE.BufferAttribute).array as Float32Array
      for (let t = 0; t < triEl.length; t++) if (triEl[t] === el) for (let i = t * 9; i < t * 9 + 9; i++) out.push(a[i])
    }
    if (!out.length) return
    const g = new THREE.BufferGeometry()
    g.setAttribute('position', new THREE.Float32BufferAttribute(out, 3))
    const m = new THREE.MeshBasicMaterial({
      color: 0x5fd3ff, transparent: true, opacity: 0.6, side: THREE.DoubleSide, depthWrite: false,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2, clippingPlanes: this.planes,
    })
    this.highlightMesh = new THREE.Mesh(g, m)
    this.highlightMesh.renderOrder = 4
    this.group.add(this.highlightMesh)
  }

  /**
   * Points on every surface and line (world space) with their element, for the viewer's spatial index
   * (picking, zoom to the cursor, walk collision). `spacing` in metres; at most `max` points.
   */
  samples(spacing: number, max = 1_500_000): { pos: Float32Array; el: Int32Array } {
    const s = this.scale
    let local = spacing / s
    // area first: a huge model gets coarser samples rather than millions of points
    let area = 0, len = 0
    const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), e1 = new THREE.Vector3(), e2 = new THREE.Vector3()
    for (const { mesh } of this.parts) {
      const p = (mesh.geometry.getAttribute('position') as THREE.BufferAttribute).array as Float32Array
      for (let i = 0; i < p.length; i += 9) {
        e1.set(p[i + 3] - p[i], p[i + 4] - p[i + 1], p[i + 5] - p[i + 2])
        e2.set(p[i + 6] - p[i], p[i + 7] - p[i + 1], p[i + 8] - p[i + 2])
        area += e1.cross(e2).length() / 2
      }
    }
    if (this.lines) {
      const p = (this.lines.geometry.getAttribute('position') as THREE.BufferAttribute).array as Float32Array
      for (let i = 0; i < p.length; i += 6) len += Math.hypot(p[i + 3] - p[i], p[i + 4] - p[i + 1], p[i + 5] - p[i + 2])
    }
    const triCount = this.triangles
    // every triangle gives its centroid, so a model with more triangles than the budget samples every
    // `stride`-th centroid only (the loop below used to grow the spacing forever: the page froze)
    const stride = Math.max(1, Math.ceil((triCount * 1.15) / max))
    const fixed = triCount / stride
    const need = (sp: number) => (2 * area) / (sp * sp) / stride + len / sp + fixed
    for (let i = 0; i < 200 && need(local) > max; i++) local *= 1.25
    const key = local + stride * 1e6
    if (!this.sampleCache || Math.abs(this.sampleCache.spacing - key) > 1e-9) {
      // typed buffers grown by doubling: millions of points without huge JS arrays
      let pos = new Float32Array(Math.min(max, triCount / stride + 1024) * 3 + 3072)
      let els = new Int32Array(pos.length / 3)
      let n3 = 0, ne = 0
      const push = (x: number, y: number, z: number, e: number) => {
        if (n3 + 3 > pos.length) {
          const p2 = new Float32Array(pos.length * 2); p2.set(pos); pos = p2
          const e2 = new Int32Array(els.length * 2); e2.set(els); els = e2
        }
        pos[n3++] = x; pos[n3++] = y; pos[n3++] = z; els[ne++] = e
      }
      // mulberry32: a repeatable sequence (the same model gives the same index)
      let seed = 0x9e3779b9
      const rnd = () => {
        seed = (seed + 0x6d2b79f5) | 0
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
      }
      const s2 = local * local
      for (const { mesh, triEl } of this.parts) {
        const p = (mesh.geometry.getAttribute('position') as THREE.BufferAttribute).array as Float32Array
        for (let t = 0; t < triEl.length; t++) {
          const i = t * 9
          a.set(p[i], p[i + 1], p[i + 2]); b.set(p[i + 3], p[i + 4], p[i + 5]); c.set(p[i + 6], p[i + 7], p[i + 8])
          const A = e1.subVectors(b, a).cross(e2.subVectors(c, a)).length() / 2
          // the centroid (small parts stay pickable; every stride-th one on huge models), then about two points per spacing²
          if (t % stride === 0) push((a.x + b.x + c.x) / 3, (a.y + b.y + c.y) / 3, (a.z + b.z + c.z) / 3, triEl[t])
          const n = Math.floor((2 * A) / s2 / stride + rnd())
          for (let k = 0; k < n; k++) {
            let u = rnd(), v = rnd()
            if (u + v > 1) { u = 1 - u; v = 1 - v }
            push(a.x + (b.x - a.x) * u + (c.x - a.x) * v, a.y + (b.y - a.y) * u + (c.y - a.y) * v, a.z + (b.z - a.z) * u + (c.z - a.z) * v, triEl[t])
          }
        }
      }
      if (this.lines) {
        const p = (this.lines.geometry.getAttribute('position') as THREE.BufferAttribute).array as Float32Array
        for (let sgi = 0; sgi < this.lineEl.length; sgi++) {
          const i = sgi * 6
          const L = Math.hypot(p[i + 3] - p[i], p[i + 4] - p[i + 1], p[i + 5] - p[i + 2])
          const n = Math.max(1, Math.ceil(L / local))
          for (let k = 0; k <= n; k++) {
            const f = k / n
            push(p[i] + (p[i + 3] - p[i]) * f, p[i + 1] + (p[i + 4] - p[i + 1]) * f, p[i + 2] + (p[i + 5] - p[i + 2]) * f, this.lineEl[sgi])
          }
        }
      }
      this.sampleCache = { spacing: key, pos: pos.slice(0, n3), el: els.slice(0, ne) }
    }
    // placement applied on every call (it changes without resampling)
    this.group.updateMatrixWorld(true)
    const m = this.group.matrixWorld.elements
    const src = this.sampleCache.pos
    const out = new Float32Array(src.length)
    for (let i = 0; i < src.length; i += 3) {
      const x = src[i], y = src[i + 1], z = src[i + 2]
      out[i] = m[0] * x + m[4] * y + m[8] * z + m[12]
      out[i + 1] = m[1] * x + m[5] * y + m[9] * z + m[13]
      out[i + 2] = m[2] * x + m[6] * y + m[10] * z + m[14]
    }
    return { pos: out, el: this.sampleCache.el }
  }

  /** element counts by category, largest first */
  categories(): [string, number][] {
    const m = new Map<string, number>()
    for (const key of this.keys) {
      const c = this.info.elements[key]?.category || 'Uncategorised'
      m.set(c, (m.get(c) ?? 0) + 1)
    }
    return [...m.entries()].sort((x, y) => y[1] - x[1])
  }

  /**
   * Triangles to voxels (surface voxelization): every triangle is rasterised into a regular grid, each voxel
   * keeping its element, category and colour. The voxel copy draws as greedy-meshed chunks (a wall of
   * thousands of triangles becomes a few quads) and gives the model the same voxel form the scans have.
   * `resolution`: voxels along the model's longest side.
   */
  voxelize(resolution = 192): VoxelStats {
    const t0 = performance.now()
    if (this.voxel) { this.group.remove(this.voxel.mesh); this.voxel.dispose(); this.voxel = null }
    const box = this.localBox()
    const size = box.getSize(new THREE.Vector3())
    const vs = Math.max(size.x, size.y, size.z, 1e-6) / Math.max(8, resolution)
    const min = box.min.clone().subScalar(vs * 0.5)
    const dims = [0, 1, 2].map((k) => Math.max(1, Math.ceil((size.getComponent(k) + vs) / vs)))
    const [X, Y, Z] = dims
    const cellOf = new Map<number, number>()
    let cap = 1 << 16
    let ijk = new Uint16Array(cap * 3), rgb = new Uint8Array(cap * 3), cls = new Uint8Array(cap), obj = new Int16Array(cap)
    let n = 0
    const classes: Record<string, number> = { unclassified: 0 }
    const classOf = (el: number) => {
      const c = (this.info.elements[this.keys[el]]?.category || 'unclassified').toLowerCase().replace(/\s+/g, '_').slice(0, 40)
      let code = classes[c]
      if (code === undefined) { code = Object.keys(classes).length; if (code > 254) return 0; classes[c] = code }
      return code
    }
    const inv = 1 / vs
    const mark = (x: number, y: number, z: number, el: number, r: number, g: number, b: number) => {
      const i = Math.min(X - 1, Math.max(0, Math.floor((x - min.x) * inv)))
      const j = Math.min(Y - 1, Math.max(0, Math.floor((y - min.y) * inv)))
      const k = Math.min(Z - 1, Math.max(0, Math.floor((z - min.z) * inv)))
      const key = (k * Y + j) * X + i
      if (cellOf.has(key)) return
      if (n === cap) {
        cap *= 2
        const a = new Uint16Array(cap * 3); a.set(ijk); ijk = a
        const c = new Uint8Array(cap * 3); c.set(rgb); rgb = c
        const d = new Uint8Array(cap); d.set(cls); cls = d
        const e = new Int16Array(cap); e.set(obj); obj = e
      }
      cellOf.set(key, n)
      ijk[3 * n] = i; ijk[3 * n + 1] = j; ijk[3 * n + 2] = k
      rgb[3 * n] = r; rgb[3 * n + 1] = g; rgb[3 * n + 2] = b
      cls[n] = classOf(el)
      obj[n] = el < 32767 ? el : -1
      n++
    }
    let triangles = 0
    const half = vs * 0.5
    for (const { mesh, triEl } of this.parts) {
      const hex = ((mesh.material as THREE.MeshStandardMaterial).color ?? new THREE.Color(0xb9c2cc)).getHex()
      const r = (hex >> 16) & 255, g = (hex >> 8) & 255, b = hex & 255
      const p = (mesh.geometry.getAttribute('position') as THREE.BufferAttribute).array as Float32Array
      triangles += triEl.length
      for (let t = 0; t < triEl.length; t++) {
        const o = t * 9, el = triEl[t]
        const ax = p[o], ay = p[o + 1], az = p[o + 2]
        const ux = p[o + 3] - ax, uy = p[o + 4] - ay, uz = p[o + 5] - az
        const wx = p[o + 6] - ax, wy = p[o + 7] - ay, wz = p[o + 8] - az
        const longest = Math.sqrt(Math.max(ux * ux + uy * uy + uz * uz, wx * wx + wy * wy + wz * wz, (ux - wx) ** 2 + (uy - wy) ** 2 + (uz - wz) ** 2))
        // samples at most half a voxel apart: no holes in the surface
        const steps = Math.max(1, Math.ceil(longest / half))
        for (let a = 0; a <= steps; a++) for (let c = 0; c <= steps - a; c++) {
          const fa = a / steps, fc = c / steps
          mark(ax + ux * fa + wx * fc, ay + uy * fa + wy * fc, az + uz * fa + wz * fc, el, r, g, b)
        }
        mark(ax + (ux + wx) / 3, ay + (uy + wy) / 3, az + (uz + wz) / 3, el, r, g, b)
      }
    }
    // line work (pipes drawn as lines, CAD edges) as a thin row of voxels
    if (this.lines) {
      const p = (this.lines.geometry.getAttribute('position') as THREE.BufferAttribute).array as Float32Array
      for (let sgi = 0; sgi < this.lineEl.length; sgi++) {
        const o = sgi * 6
        const L = Math.hypot(p[o + 3] - p[o], p[o + 4] - p[o + 1], p[o + 5] - p[o + 2])
        const steps = Math.max(1, Math.ceil(L / half))
        for (let q = 0; q <= steps; q++) {
          const f = q / steps
          mark(p[o] + (p[o + 3] - p[o]) * f, p[o + 1] + (p[o + 4] - p[o + 1]) * f, p[o + 2] + (p[o + 5] - p[o + 2]) * f, this.lineEl[sgi], 150, 160, 172)
        }
      }
    }
    const bytes = (a: ArrayBufferView, len: number) => new Uint8Array(a.buffer.slice(0, len))
    // the payload is in 'feet' only by name: the model's own units go through VoxelModel's ft scale unchanged
    const payload: VoxelPayload = {
      voxel_size_ft: vs / M_PER_FT, origin_ft: [min.x / M_PER_FT, min.y / M_PER_FT, min.z / M_PER_FT], dims, n,
      ijk: bytes(ijk, n * 6), rgb: bytes(rgb, n * 3), cls: bytes(cls, n), obj: bytes(obj, n * 2), classes,
    }
    const vm = new VoxelModel(payload, new THREE.Matrix4())
    vm.paint('materials', () => null, new Set())
    vm.material.clippingPlanes = this.planes
    this.group.add(vm.mesh)
    this.voxel = vm
    this.asVoxels = true
    const sizeM = vs * this.scale
    this.voxelStats = { triangles, voxels: n, quads: vm.stats.quads, dims, sizeM, ms: Math.round(performance.now() - t0), resolution }
    this.applyPlacement()
    return this.voxelStats
  }

  /** the model's triangles as binary glTF (metres, Y up, the file's own scale corrected), for the spatial engine */
  async toGlb(): Promise<ArrayBuffer> {
    const { GLTFExporter } = await import('three/examples/jsm/exporters/GLTFExporter.js')
    const root = new THREE.Group()
    root.scale.setScalar(this.scale)
    for (const { mesh } of this.parts) {
      const m = new THREE.Mesh(mesh.geometry, new THREE.MeshStandardMaterial({ color: (mesh.material as THREE.MeshStandardMaterial).color ?? 0xb9c2cc }))
      root.add(m)
    }
    const out = await new GLTFExporter().parseAsync(root, { binary: true })
    root.traverse((o) => { const mm = (o as THREE.Mesh).material as THREE.Material | undefined; mm?.dispose() })
    return out as ArrayBuffer
  }

  /** draw the triangles or the voxels */
  showVoxels(on: boolean): void {
    this.asVoxels = on && !!this.voxel
    this.applyPlacement()
  }

  dispose(): void {
    if (this.voxel) { this.group.remove(this.voxel.mesh); this.voxel.dispose(); this.voxel = null }
    this.highlight(null)
    for (const { mesh } of this.parts) { mesh.geometry.dispose(); (mesh.material as THREE.Material).dispose() }
    if (this.lines) { this.lines.geometry.dispose(); (this.lines.material as THREE.Material).dispose() }
  }
}

/** Model files the browser reads by itself (used when the API is offline, and for glTF straight away). */
export const LOCAL_MODEL_EXT = ['.glb', '.gltf', '.obj', '.stl', '.fbx', '.dae', '.3mf']

export async function parseLocalModel(file: File): Promise<{ root: THREE.Object3D; info: Partial<ModelInfo> }> {
  const ext = file.name.slice(file.name.lastIndexOf('.')).toLowerCase()
  const buf = await file.arrayBuffer()
  let root: THREE.Object3D
  let units = 'm'
  let up = 'y'
  if (ext === '.glb' || ext === '.gltf') {
    const { GLTFLoader } = await import('three/examples/jsm/loaders/GLTFLoader.js')
    root = (await new GLTFLoader().parseAsync(buf, '')).scene
  } else if (ext === '.obj') {
    const { OBJLoader } = await import('three/examples/jsm/loaders/OBJLoader.js')
    root = new OBJLoader().parse(new TextDecoder().decode(buf))
  } else if (ext === '.stl') {
    const { STLLoader } = await import('three/examples/jsm/loaders/STLLoader.js')
    root = new THREE.Mesh(new STLLoader().parse(buf), new THREE.MeshStandardMaterial())
    root.name = file.name
    up = 'z'
  } else if (ext === '.fbx') {
    const { FBXLoader } = await import('three/examples/jsm/loaders/FBXLoader.js')
    root = new FBXLoader().parse(buf, '')
    units = 'cm' // three's FBX loader keeps FBX's centimetres
  } else if (ext === '.dae') {
    const { ColladaLoader } = await import('three/examples/jsm/loaders/ColladaLoader.js')
    const res = new ColladaLoader().parse(new TextDecoder().decode(buf), '')
    root = res?.scene ?? new THREE.Group()
  } else if (ext === '.3mf') {
    const { ThreeMFLoader } = await import('three/examples/jsm/loaders/3MFLoader.js')
    root = new ThreeMFLoader().parse(buf)
    units = 'mm'
    up = 'z'
  } else {
    throw new Error(`${ext} models need the API (it reads IFC, Revit through Autodesk, DXF, STEP, 3DM and more)`)
  }
  if (up === 'z') {
    const wrap = new THREE.Group()
    root.rotation.x = -Math.PI / 2
    wrap.add(root)
    root = wrap
  }
  // a file that does not say its unit: building-sized numbers in the thousands are millimetres
  const box = new THREE.Box3().setFromObject(root)
  const diag = box.isEmpty() ? 0 : box.getSize(new THREE.Vector3()).length()
  if (ext === '.obj' || ext === '.stl') units = diag > 5000 ? 'mm' : 'm'
  if (units !== 'm') root.scale.multiplyScalar(UNITS[units])
  const ext3 = ext.slice(1).toUpperCase()
  return { root, info: { format: `${ext3} (read in the browser)`, source: file.name, units, up, assumed_unit: ext === '.obj' || ext === '.stl', warnings: [] } }
}

export async function parseGlb(buf: ArrayBuffer): Promise<THREE.Object3D> {
  const { GLTFLoader } = await import('three/examples/jsm/loaders/GLTFLoader.js')
  return (await new GLTFLoader().parseAsync(buf, '')).scene
}

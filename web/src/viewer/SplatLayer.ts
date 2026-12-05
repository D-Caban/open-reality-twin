/**
 * Gaussian splats drawn as splats (not points), with Spark (sparkjs.dev, MIT): view-dependent sorting, a level-of-
 * detail tree so big captures keep a fixed splat budget, and the common file formats (3DGS .ply, compressed .ply,
 * .spz, .splat, .ksplat, .sog). Splats share the three.js scene with the voxel model, point cloud and BIM models.
 *
 * The same file also yields the collision / picking cloud: splat centres that are opaque enough and not huge
 * (floaters and sky splats dropped), oriented like every other scan, so walk mode, measuring and selection work
 * inside the capture.
 */
import * as THREE from 'three'
import type { PlyCloud } from '../lib/ply'
import { detectOrientRemap, orientPositionsInPlace, type OrientRemap } from '../lib/orient'

/** splat files the viewer draws as splats */
export const SPLAT_FILE_EXT = ['.spz', '.splat', '.ksplat', '.sog']

export type SplatQuality = 'performance' | 'balanced' | 'quality'
/** how many splats the level-of-detail tree may draw at once */
export const SPLAT_BUDGET: Record<SplatQuality, number> = { performance: 600_000, balanced: 1_500_000, quality: 3_500_000 }

export type SplatStats = { splats: number; kept: number; floaters: number; lod: boolean }

type Spark = typeof import('@sparkjsdev/spark')
let sparkModule: Promise<Spark> | null = null
/** Spark is loaded on first use (it brings a WebAssembly worker) */
export function spark(): Promise<Spark> {
  sparkModule ??= import('@sparkjsdev/spark')
  return sparkModule
}

/** a 3DGS PLY (rather than a plain point cloud): has spherical-harmonic colour, opacity and scales */
export function isGaussianPly(head: ArrayBuffer): boolean {
  const text = new TextDecoder('latin1').decode(head.slice(0, Math.min(head.byteLength, 16384)))
  if (!text.startsWith('ply')) return false
  return /property \w+ (f_dc_0|packed_color)/.test(text) && /property \w+ (opacity|packed_position)/.test(text)
}

export function isSplatFile(name: string, head?: ArrayBuffer): boolean {
  const n = name.toLowerCase()
  if (SPLAT_FILE_EXT.some((e) => n.endsWith(e))) return true
  return n.endsWith('.ply') && !!head && isGaussianPly(head)
}

export class SplatLayer {
  readonly mesh: import('@sparkjsdev/spark').SplatMesh
  /** splat centres for collision, picking and measuring (oriented, Y up) */
  readonly cloud: PlyCloud
  readonly stats: SplatStats
  readonly orient: OrientRemap
  private edit: import('@sparkjsdev/spark').SplatEdit | null = null
  private clipBox: import('@sparkjsdev/spark').SplatEditSdf | null = null

  private constructor(mesh: SplatLayer['mesh'], cloud: PlyCloud, stats: SplatStats, orient: OrientRemap) {
    this.mesh = mesh
    this.cloud = cloud
    this.stats = stats
    this.orient = orient
  }

  /** Decode a splat file (bytes) into a renderable mesh with a level-of-detail tree, plus its collision cloud. */
  static async load(bytes: ArrayBuffer, fileName: string, onStage?: (s: string) => void,
    opts: { maxCollision?: number; lod?: boolean } = {}): Promise<SplatLayer> {
    const { SplatMesh } = await spark()
    onStage?.('Decoding splats…')
    const big = bytes.byteLength > 8_000_000
    const mesh = new SplatMesh({
      fileBytes: new Uint8Array(bytes), fileName,
      // the level-of-detail tree is built below, once the full-resolution splats have been read
      lod: false,
      raycastable: false,
    })
    await mesh.initialized
    onStage?.(big ? 'Building collision from the splats…' : 'Preparing…')
    const src = mesh.packedSplats ?? (mesh as unknown as { extSplats?: { forEachSplat: SplatLayer['mesh']['forEachSplat'] } }).extSplats
    if (!src) throw new Error('Spark returned no splats for this file')
    // pass 1: extent and the typical splat size (to tell floaters / sky from surfaces)
    const total = mesh.packedSplats?.numSplats ?? 0
    const lo = new THREE.Vector3(Infinity, Infinity, Infinity), hi = new THREE.Vector3(-Infinity, -Infinity, -Infinity)
    const sizes: number[] = []
    let n = 0
    src.forEachSplat((_i, c, s, _q, o) => {
      n++
      if (o < 0.25) return
      lo.min(c); hi.max(c)
      if (n % 7 === 0) sizes.push(Math.max(s.x, s.y, s.z))
    })
    sizes.sort((a, b) => a - b)
    const typical = sizes.length ? sizes[Math.floor(sizes.length * 0.5)] : 0.01
    const diag = lo.distanceTo(hi) || 1
    const maxSize = Math.max(typical * 25, diag * 0.01)
    // pass 2: the surfaces (opaque, not huge), thinned to a budget
    const budget = opts.maxCollision ?? 4_000_000
    const keepEvery = Math.max(1, Math.ceil(n / budget))
    const pos: number[] = []
    const col: number[] = []
    let floaters = 0
    let k = 0
    src.forEachSplat((_i, c, s, _q, o, rgb) => {
      if (o < 0.3 || Math.max(s.x, s.y, s.z) > maxSize) { floaters++; return }
      if (k++ % keepEvery) return
      pos.push(c.x, c.y, c.z)
      col.push(rgb.r, rgb.g, rgb.b)
    })
    const count = pos.length / 3
    if (!count) throw new Error('No opaque splats in this file')
    const positions = Float32Array.from(pos)
    let min: [number, number, number] = [Infinity, Infinity, Infinity], max: [number, number, number] = [-Infinity, -Infinity, -Infinity]
    for (let i = 0; i < count; i++) for (let a = 0; a < 3; a++) {
      const v = positions[i * 3 + a]
      if (v < min[a]) min[a] = v
      if (v > max[a]) max[a] = v
    }
    if (opts.lod ?? true) {
      // a level-of-detail tree (in a worker): far splats merge into fewer, bigger ones, so the renderer keeps a
      // fixed splat budget however big the capture is
      onStage?.('Building the level-of-detail tree…')
      await mesh.createLodSplats()
    }
    const orient = detectOrientRemap({ min, max }, positions, count)
    ;({ min, max } = orientPositionsInPlace(positions, count, orient))
    const cloud: PlyCloud = { positions, colors: Float32Array.from(col), count, isGaussian: true, bbox: { min, max }, orient }
    return new SplatLayer(mesh, cloud, { splats: total || n, kept: count, floaters, lod: opts.lod ?? true }, orient)
  }

  /** file coordinates -> the viewer's Y-up world (the same rotation the collision cloud got) */
  place(toWorld: THREE.Matrix4): void {
    this.mesh.position.set(0, 0, 0)
    this.mesh.quaternion.setFromRotationMatrix(toWorld)
    this.mesh.scale.setScalar(1)
    this.mesh.updateMatrixWorld(true)
  }

  /** hide splats outside a box (the height section and / or section box), world space; null shows all */
  async clip(box: THREE.Box3 | null, scene: THREE.Scene): Promise<void> {
    const { SplatEdit, SplatEditSdf, SplatEditSdfType, SplatEditRgbaBlendMode } = await spark()
    if (!box) {
      if (this.edit) { scene.remove(this.edit); this.edit = null; this.clipBox = null }
      return
    }
    if (!this.edit) {
      this.clipBox = new SplatEditSdf({ type: SplatEditSdfType.BOX, invert: true, opacity: 0 })
      this.edit = new SplatEdit({ rgbaBlendMode: SplatEditRgbaBlendMode.MULTIPLY, sdfs: [this.clipBox] })
      this.edit.name = 'splat-section'
      this.edit.add(this.clipBox)
      scene.add(this.edit)
    }
    const c = box.getCenter(new THREE.Vector3())
    const h = box.getSize(new THREE.Vector3()).multiplyScalar(0.5)
    this.clipBox!.position.copy(c)
    this.clipBox!.scale.set(Math.max(h.x, 1e-3), Math.max(h.y, 1e-3), Math.max(h.z, 1e-3))
    this.clipBox!.updateMatrixWorld(true)
  }

  dispose(scene?: THREE.Scene): void {
    if (this.edit && scene) scene.remove(this.edit)
    this.mesh.dispose()
  }
}

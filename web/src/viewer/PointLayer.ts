/**
 * Point cloud layer: round, softly shaded points; draw order shuffled once so any prefix is an even
 * sample of the whole cloud (level of detail: while the camera moves only a budget of points is drawn).
 */
import * as THREE from 'three'
import type { PlyCloud } from '../lib/ply'

export const LOD_BUDGET = 1_500_000

export class PointLayer {
  readonly points: THREE.Points
  readonly count: number
  /** draw order -> source point */
  readonly order: Uint32Array
  private colour: THREE.BufferAttribute
  private base: Uint8Array
  readonly material: THREE.PointsMaterial

  constructor(cloud: PlyCloud, pointSize: number) {
    const n = cloud.count
    this.count = n
    // Fisher-Yates with a fixed seed: the same cloud always draws in the same order
    const order = new Uint32Array(n)
    for (let i = 0; i < n; i++) order[i] = i
    let seed = 0x9e3779b9
    for (let i = n - 1; i > 0; i--) {
      seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0
      const j = seed % (i + 1)
      const t = order[i]; order[i] = order[j]; order[j] = t
    }
    this.order = order
    const pos = new Float32Array(n * 3)
    const col = new Uint8Array(n * 3)
    for (let k = 0; k < n; k++) {
      const i = order[k]
      pos[3 * k] = cloud.positions[3 * i]
      pos[3 * k + 1] = cloud.positions[3 * i + 1]
      pos[3 * k + 2] = cloud.positions[3 * i + 2]
      col[3 * k] = Math.round(Math.min(Math.max(cloud.colors[3 * i], 0), 1) * 255)
      col[3 * k + 1] = Math.round(Math.min(Math.max(cloud.colors[3 * i + 1], 0), 1) * 255)
      col[3 * k + 2] = Math.round(Math.min(Math.max(cloud.colors[3 * i + 2], 0), 1) * 255)
    }
    this.base = col
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3))
    this.colour = new THREE.BufferAttribute(col.slice(), 3, true)
    geo.setAttribute('color', this.colour)
    geo.computeBoundingSphere()
    const mat = new THREE.PointsMaterial({ vertexColors: true, size: pointSize, sizeAttenuation: true })
    mat.onBeforeCompile = (sh) => {
      sh.fragmentShader = sh.fragmentShader.replace(
        '#include <color_fragment>',
        `{
          vec2 c = gl_PointCoord - 0.5;
          float r2 = dot( c, c );
          if ( r2 > 0.25 ) discard;
          diffuseColor.rgb *= pow( vColor.rgb, vec3( 2.2 ) ) * ( 1.0 - 1.1 * r2 );
        }`,
      )
    }
    mat.customProgramCacheKey = () => 'round-points-v1'
    this.material = mat
    this.points = new THREE.Points(geo, mat)
    this.points.name = 'point-cloud'
    this.points.frustumCulled = false
  }

  /** Draw every point, or a budget while the camera moves. */
  setLod(moving: boolean) {
    const want = moving ? Math.min(this.count, LOD_BUDGET) : this.count
    const g = this.points.geometry
    if (g.drawRange.count !== want) g.setDrawRange(0, want)
  }

  /**
   * Tint: `keep(src)` true = full colour (selected / highlighted), false = dimmed; null = no tint.
   * `accent` replaces the colour of kept points.
   */
  paint(keep: ((src: number) => boolean) | null, accent: [number, number, number] | null = null) {
    const out = this.colour.array as Uint8Array
    const base = this.base
    if (!keep) {
      out.set(base)
    } else {
      const order = this.order
      for (let k = 0; k < this.count; k++) {
        if (keep(order[k])) {
          if (accent) { out[3 * k] = accent[0]; out[3 * k + 1] = accent[1]; out[3 * k + 2] = accent[2] }
          else { out[3 * k] = base[3 * k]; out[3 * k + 1] = base[3 * k + 1]; out[3 * k + 2] = base[3 * k + 2] }
        } else {
          out[3 * k] = base[3 * k] * 0.4; out[3 * k + 1] = base[3 * k + 1] * 0.4; out[3 * k + 2] = base[3 * k + 2] * 0.4
        }
      }
    }
    this.colour.needsUpdate = true
  }

  dispose() {
    this.points.geometry.dispose()
    this.material.dispose()
  }
}

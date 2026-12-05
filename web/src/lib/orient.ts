/** Detect source gravity axis from AABB / point mass and remap to Three.js +Y up. */

import type { SegObject } from './api'

export type Axis = 0 | 1 | 2

export type AxisMap = { src: Axis; sign: 1 | -1 }

/** How to rewrite (x,y,z) → Y-up world coordinates. */
export type OrientRemap = {
  /** For each destination axis X/Y/Z */
  map: [AxisMap, AxisMap, AxisMap]
  sourceUp: Axis
  flipped: boolean
}

const AXIS_NAME = ['X', 'Y', 'Z'] as const

export function remapName(remap: OrientRemap): string {
  const up = AXIS_NAME[remap.sourceUp]
  return remap.sourceUp === 1 && !remap.flipped
    ? 'Y-up (identity)'
    : `${up}-up → Y-up${remap.flipped ? ' (flipped)' : ''}`
}

/**
 * Largest AABB face is treated as floor/ceiling; its normal is the gravity axis.
 * Flip so the denser end of that axis becomes floor (min Y after remap).
 */
export function detectOrientRemap(
  bbox: { min: [number, number, number]; max: [number, number, number] },
  positions: Float32Array,
  count: number,
): OrientRemap {
  const ext = [
    bbox.max[0] - bbox.min[0],
    bbox.max[1] - bbox.min[1],
    bbox.max[2] - bbox.min[2],
  ]
  const faces: { area: number; up: Axis }[] = [
    { area: ext[0] * ext[1], up: 2 }, // XY face → up Z
    { area: ext[0] * ext[2], up: 1 }, // XZ face → up Y
    { area: ext[1] * ext[2], up: 0 }, // YZ face → up X
  ]
  faces.sort((a, b) => b.area - a.area)
  const sourceUp = faces[0].up

  const lo = bbox.min[sourceUp]
  const hi = bbox.max[sourceUp]
  const span = Math.max(hi - lo, 1e-9)
  const band = 0.15 * span
  let nearLo = 0
  let nearHi = 0
  const step = Math.max(1, Math.floor(count / 250_000))
  for (let i = 0; i < count; i += step) {
    const v = positions[i * 3 + sourceUp]
    if (v <= lo + band) nearLo++
    if (v >= hi - band) nearHi++
  }
  const flipped = nearHi > nearLo

  return buildRemap(sourceUp, flipped)
}

function buildRemap(sourceUp: Axis, flipped: boolean): OrientRemap {
  // Right-handed maps that send ±sourceUp → +Y
  if (sourceUp === 1) {
    if (!flipped) {
      return {
        map: [
          { src: 0, sign: 1 },
          { src: 1, sign: 1 },
          { src: 2, sign: 1 },
        ],
        sourceUp,
        flipped,
      }
    }
    // Flip gravity: rotate 180° about X → (x, -y, -z)
    return {
      map: [
        { src: 0, sign: 1 },
        { src: 1, sign: -1 },
        { src: 2, sign: -1 },
      ],
      sourceUp,
      flipped,
    }
  }

  if (sourceUp === 2) {
    // Rx(-90°): (x,y,z) → (x, z, -y). Flip: (x, -z, y)
    if (!flipped) {
      return {
        map: [
          { src: 0, sign: 1 },
          { src: 2, sign: 1 },
          { src: 1, sign: -1 },
        ],
        sourceUp,
        flipped,
      }
    }
    return {
      map: [
        { src: 0, sign: 1 },
        { src: 2, sign: -1 },
        { src: 1, sign: 1 },
      ],
      sourceUp,
      flipped,
    }
  }

  // sourceUp === 0 (X): Rz(90°)-ish (x,y,z) → (-y, x, z). Flip: (y, -x, -z) wait
  // Map +X → +Y: (x,y,z) → (-y, x, z). Flip floor: outY = -x → (y, -x, z) with det check
  if (!flipped) {
    return {
      map: [
        { src: 1, sign: -1 },
        { src: 0, sign: 1 },
        { src: 2, sign: 1 },
      ],
      sourceUp,
      flipped,
    }
  }
  // (x,y,z) → (y, -x, z): a rotation (det +1), never a mirror, so Gaussian splats keep their handedness
  return {
    map: [
      { src: 1, sign: 1 },
      { src: 0, sign: -1 },
      { src: 2, sign: 1 },
    ],
    sourceUp,
    flipped,
  }
}

export function applyRemap(
  x: number,
  y: number,
  z: number,
  remap: OrientRemap,
): [number, number, number] {
  const src = [x, y, z]
  return [
    src[remap.map[0].src] * remap.map[0].sign,
    src[remap.map[1].src] * remap.map[1].sign,
    src[remap.map[2].src] * remap.map[2].sign,
  ]
}

export function orientPositionsInPlace(
  positions: Float32Array,
  count: number,
  remap: OrientRemap,
): { min: [number, number, number]; max: [number, number, number] } {
  const min: [number, number, number] = [Infinity, Infinity, Infinity]
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity]
  const identity =
    remap.sourceUp === 1 &&
    !remap.flipped &&
    remap.map[0].src === 0 &&
    remap.map[0].sign === 1 &&
    remap.map[1].src === 1 &&
    remap.map[1].sign === 1 &&
    remap.map[2].src === 2 &&
    remap.map[2].sign === 1

  for (let i = 0; i < count; i++) {
    const o = i * 3
    let x = positions[o]
    let y = positions[o + 1]
    let z = positions[o + 2]
    if (!identity) {
      ;[x, y, z] = applyRemap(x, y, z, remap)
      positions[o] = x
      positions[o + 1] = y
      positions[o + 2] = z
    }
    min[0] = Math.min(min[0], x)
    min[1] = Math.min(min[1], y)
    min[2] = Math.min(min[2], z)
    max[0] = Math.max(max[0], x)
    max[1] = Math.max(max[1], y)
    max[2] = Math.max(max[2], z)
  }
  return { min, max }
}

export function orientSegObject(obj: SegObject, remap: OrientRemap): SegObject {
  const [c0, c1, c2] = applyRemap(obj.centroid[0], obj.centroid[1], obj.centroid[2], remap)
  const corners: [number, number, number][] = [
    [obj.aabb.min[0], obj.aabb.min[1], obj.aabb.min[2]],
    [obj.aabb.min[0], obj.aabb.min[1], obj.aabb.max[2]],
    [obj.aabb.min[0], obj.aabb.max[1], obj.aabb.min[2]],
    [obj.aabb.min[0], obj.aabb.max[1], obj.aabb.max[2]],
    [obj.aabb.max[0], obj.aabb.min[1], obj.aabb.min[2]],
    [obj.aabb.max[0], obj.aabb.min[1], obj.aabb.max[2]],
    [obj.aabb.max[0], obj.aabb.max[1], obj.aabb.min[2]],
    [obj.aabb.max[0], obj.aabb.max[1], obj.aabb.max[2]],
  ]
  const min: [number, number, number] = [Infinity, Infinity, Infinity]
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity]
  for (const c of corners) {
    const [x, y, z] = applyRemap(c[0], c[1], c[2], remap)
    min[0] = Math.min(min[0], x)
    min[1] = Math.min(min[1], y)
    min[2] = Math.min(min[2], z)
    max[0] = Math.max(max[0], x)
    max[1] = Math.max(max[1], y)
    max[2] = Math.max(max[2], z)
  }
  return {
    ...obj,
    centroid: [c0, c1, c2],
    aabb: { min, max },
  }
}

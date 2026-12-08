/**
 * VXM voxel files (seg3d.voxcore): the voxel model as a sparse octree plus deflated per-voxel data, about
 * a fifteenth of voxels.json and no JSON or base64 to parse. Decoded here into the same VoxelPayload the
 * viewer builds from voxels.json (voxels in Morton order).
 *
 *   "VXM1" | uint32 header length | header JSON | sections (each zlib-deflated)
 *   octree  one child mask per internal node, breadth first; bit b = (i&1) | (j&1)<<1 | (k&1)<<2
 *   rgb     palette8 / palette16 (palette colours, then an index per voxel) or plain rgb
 *   cls     uint8 per voxel
 *   obj     int16 per voxel, as two planes (low bytes, then high bytes)
 */
import type { VoxelPayload } from '../viewer/VoxelModel'

type Section = { name: string; offset: number; size: number; raw: number; codec: string; layout: string; palette?: number }

/** DecompressionStream is in every current browser and Electron; older ones read voxels.json instead. */
export const vxmSupported = () => typeof DecompressionStream !== 'undefined'

async function inflate(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

const POP = new Uint8Array(256).map((_, m) => { let c = 0; for (let b = m; b; b >>= 1) c += b & 1; return c })

/** Octree child masks -> voxel coordinates (i, j, k interleaved, uint16) in Morton order. */
export function octreeLeaves(masks: Uint8Array, depth: number): Uint16Array {
  let I = new Uint32Array(1), J = new Uint32Array(1), K = new Uint32Array(1)
  let pos = 0
  for (let d = 0; d < depth; d++) {
    const count = I.length
    if (pos + count > masks.length) throw new Error('Voxel file is truncated (octree)')
    let total = 0
    for (let a = 0; a < count; a++) total += POP[masks[pos + a]]
    const nI = new Uint32Array(total), nJ = new Uint32Array(total), nK = new Uint32Array(total)
    let w = 0
    for (let a = 0; a < count; a++) {
      const m = masks[pos + a]
      const i2 = I[a] << 1, j2 = J[a] << 1, k2 = K[a] << 1
      for (let b = 0; b < 8; b++) {
        if (m & (1 << b)) {
          nI[w] = i2 | (b & 1)
          nJ[w] = j2 | ((b >> 1) & 1)
          nK[w] = k2 | (b >> 2)
          w++
        }
      }
    }
    pos += count
    I = nI; J = nJ; K = nK
  }
  if (pos !== masks.length) throw new Error('Voxel file is corrupt (octree length)')
  const n = I.length
  const out = new Uint16Array(n * 3)
  for (let v = 0; v < n; v++) { out[3 * v] = I[v]; out[3 * v + 1] = J[v]; out[3 * v + 2] = K[v] }
  return out
}

/** Two byte planes (low bytes, then high bytes) -> little-endian 16-bit values as bytes. */
function unplane16(b: Uint8Array, n: number): Uint8Array {
  const out = new Uint8Array(n * 2)
  for (let v = 0; v < n; v++) { out[2 * v] = b[v]; out[2 * v + 1] = b[n + v] }
  return out
}

function colours(b: Uint8Array, s: Section, n: number): Uint8Array {
  if (s.layout === 'rgb') return b
  const P = s.palette ?? 0
  const out = new Uint8Array(n * 3)
  const idx = b.subarray(3 * P)
  for (let v = 0; v < n; v++) {
    const c = 3 * (s.layout === 'palette8' ? idx[v] : idx[v] | (idx[n + v] << 8))
    out[3 * v] = b[c]; out[3 * v + 1] = b[c + 1]; out[3 * v + 2] = b[c + 2]
  }
  return out
}

/** VXM bytes -> the viewer's voxel payload. */
export async function decodeVxm(buf: ArrayBuffer): Promise<VoxelPayload> {
  const u8 = new Uint8Array(buf)
  if (u8.length < 8 || String.fromCharCode(u8[0], u8[1], u8[2], u8[3]) !== 'VXM1') throw new Error('Not a VXM voxel file')
  const hl = new DataView(buf).getUint32(4, true)
  const header = JSON.parse(new TextDecoder().decode(u8.subarray(8, 8 + hl))) as VoxelPayload & { depth: number; sections: Section[] }
  const base = 8 + hl
  const sec: Record<string, Section> = {}
  for (const s of header.sections) sec[s.name] = s
  const raw: Record<string, Uint8Array> = {}
  await Promise.all(header.sections.map(async (s) => {
    if (s.codec !== 'deflate') throw new Error(`Unknown voxel codec: ${s.codec}`)
    raw[s.name] = await inflate(u8.subarray(base + s.offset, base + s.offset + s.size))
  }))
  const n = header.n
  const ijk = n ? octreeLeaves(raw.octree, header.depth) : new Uint16Array(0)
  if (ijk.length !== n * 3) throw new Error(`Voxel file holds ${ijk.length / 3} voxels, header says ${n}`)
  const { sections: _s, depth: _d, ...meta } = header
  return {
    ...meta,
    ijk: new Uint8Array(ijk.buffer),
    rgb: colours(raw.rgb, sec.rgb, n),
    cls: raw.cls,
    obj: unplane16(raw.obj, n),
  }
}

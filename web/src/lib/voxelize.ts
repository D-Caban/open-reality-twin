/**
 * 3-D perception in the page: a point cloud (or a splat capture's centres) binned into a regular voxel
 * grid, each voxel the average colour of its points. Drawn with the same greedy-meshed VoxelModel as the
 * engine's voxels, and indexed the same way for picking, walking and fit checks.
 *
 * The payload is in viewer world coordinates (metres, Y up) and labelled feet only by name: pass an
 * identity matrix to VoxelModel, whose feet scale then cancels out (see DesignModel.voxelize).
 */
import * as THREE from 'three'
import type { PlyCloud } from './ply'
import { M_PER_FT } from './units'
import type { VoxelPayload } from '../viewer/VoxelModel'

export type CloudVoxels = { payload: VoxelPayload; points: number; voxels: number; sizeM: number; dims: number[]; ms: number }

export function voxelizeCloud(cloud: PlyCloud, resolution = 256): CloudVoxels {
  const t0 = performance.now()
  const min = new THREE.Vector3(...cloud.bbox.min)
  const size = new THREE.Vector3(...cloud.bbox.max).sub(min)
  const longest = Math.max(size.x, size.y, size.z, 1e-6)
  // fine enough to read the space, coarse enough that a scanned wall has no holes
  const area = 2 * (size.x * size.y + size.x * size.z + size.y * size.z) || 1
  const spacing = Math.sqrt(area / Math.max(cloud.count, 1))
  const vs = Math.max(longest / resolution, 1.8 * spacing, 0.03)
  const dims = [0, 1, 2].map((k) => Math.max(1, Math.ceil(size.getComponent(k) / vs) + 1))
  const [X, Y] = dims
  const inv = 1 / vs
  const cellOf = new Map<number, number>()
  let cap = 1 << 16
  let ijk = new Uint16Array(cap * 3), sum = new Float32Array(cap * 3), cnt = new Uint32Array(cap)
  let n = 0
  const P = cloud.positions, C = cloud.colors
  for (let p = 0; p < cloud.count; p++) {
    const i = Math.floor((P[3 * p] - min.x) * inv), j = Math.floor((P[3 * p + 1] - min.y) * inv), k = Math.floor((P[3 * p + 2] - min.z) * inv)
    const key = (k * Y + j) * X + i
    let v = cellOf.get(key)
    if (v === undefined) {
      if (n === cap) {
        cap *= 2
        const a = new Uint16Array(cap * 3); a.set(ijk); ijk = a
        const b = new Float32Array(cap * 3); b.set(sum); sum = b
        const c = new Uint32Array(cap); c.set(cnt); cnt = c
      }
      v = n++
      cellOf.set(key, v)
      ijk[3 * v] = i; ijk[3 * v + 1] = j; ijk[3 * v + 2] = k
    }
    sum[3 * v] += C[3 * p]; sum[3 * v + 1] += C[3 * p + 1]; sum[3 * v + 2] += C[3 * p + 2]
    cnt[v]++
  }
  const rgb = new Uint8Array(n * 3)
  for (let v = 0; v < n; v++) for (let c = 0; c < 3; c++) rgb[3 * v + c] = Math.round(Math.min(1, Math.max(0, sum[3 * v + c] / cnt[v])) * 255)
  const payload: VoxelPayload = {
    voxel_size_ft: vs / M_PER_FT, origin_ft: [min.x / M_PER_FT, min.y / M_PER_FT, min.z / M_PER_FT], dims, n,
    ijk: new Uint8Array(ijk.buffer.slice(0, n * 6)), rgb, cls: new Uint8Array(n),
    obj: new Uint8Array(new Int16Array(n).fill(-1).buffer), classes: { unclassified: 0 },
  }
  return { payload, points: cloud.count, voxels: n, sizeM: vs, dims, ms: Math.round(performance.now() - t0) }
}

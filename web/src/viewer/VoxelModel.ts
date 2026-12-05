/**
 * VoxelMind voxel model (seg3d `voxel_payload`), drawn volumetrically:
 *
 * - geometry: greedy-meshed exposed faces (coplanar neighbours merged into one rectangle), cut into
 *   64-voxel chunks so the camera only draws chunks in view. A wall that was 40,000 voxel faces is a
 *   handful of quads.
 * - appearance: every voxel's colour and occupancy live in one 3-D texture. The fragment shader finds
 *   the voxel behind each pixel, reads its colour, and computes ambient occlusion from the eight
 *   neighbouring cells in front of the face (smooth, per pixel) and the thin voxel edges.
 * - colour modes and selection rewrite the texture only; the geometry never changes.
 *
 * Grids too large for a 3-D texture fall back to one quad per exposed face with per-vertex colour.
 */
import * as THREE from 'three'
import type { OrientRemap } from '../lib/orient'
import { M_PER_FT } from '../lib/units'

export type VoxelPayload = {
  voxel_size_ft: number
  origin_ft: number[]
  dims: number[]
  n: number
  /** base64 from the API, or the bytes themselves (voxelized in the page) */
  ijk: string | Uint8Array
  rgb: string | Uint8Array
  cls: string | Uint8Array
  obj: string | Uint8Array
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

const b64 = (s: string | Uint8Array) => {
  if (typeof s !== 'string') return s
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
/** 3-D texture budget (cells). 48 M cells = 192 MB of RGBA8; bigger grids use the per-face fallback. */
const MAX_CELLS = 48_000_000
const CHUNK = 64

// faces: axis, sign, tangents u, w (u x w = +axis)
const FACES: [number, number, number, number][] = [[0, 1, 1, 2], [0, -1, 1, 2], [1, 1, 2, 0], [1, -1, 2, 0], [2, 1, 0, 1], [2, -1, 0, 1]]

const srgbToLin = (() => {
  const t = new Float32Array(256)
  for (let c = 0; c < 256; c++) { const v = c / 255; t[c] = v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4) }
  return t
})()
const linToSrgb8 = (x: number) => Math.round(255 * Math.pow(Math.min(Math.max(x, 0), 1), 1 / 2.2))

type Quads = { pos: number[]; nor: number[]; count: number }

/**
 * Greedy meshing of one chunk: for each axis and side, sweep the chunk's slices; in each slice mark the
 * cells whose face is exposed and cover the marks with as few rectangles as possible.
 */
function greedyChunk(occ: Uint8Array, dims: number[], lo: number[], hi: number[], out: Quads) {
  const [X, Y] = dims
  const at = (i: number, j: number, k: number) => occ[(k * Y + j) * X + i]
  const inside = (c: number[]) => c[0] >= 0 && c[1] >= 0 && c[2] >= 0 && c[0] < dims[0] && c[1] < dims[1] && c[2] < dims[2]
  const c = [0, 0, 0], q = [0, 0, 0]
  for (const [a, s, u, w] of FACES) {
    const nu = hi[u] - lo[u], nw = hi[w] - lo[w]
    const mask = new Uint8Array(nu * nw)
    for (let d = lo[a]; d < hi[a]; d++) {
      let any = 0
      for (let jw = 0; jw < nw; jw++) for (let iu = 0; iu < nu; iu++) {
        c[a] = d; c[u] = lo[u] + iu; c[w] = lo[w] + jw
        let m = 0
        if (at(c[0], c[1], c[2])) {
          q[0] = c[0]; q[1] = c[1]; q[2] = c[2]; q[a] += s
          m = inside(q) && at(q[0], q[1], q[2]) ? 0 : 1
        }
        mask[jw * nu + iu] = m
        any |= m
      }
      if (!any) continue
      const plane = d + (s > 0 ? 1 : 0)
      for (let jw = 0; jw < nw; jw++) {
        for (let iu = 0; iu < nu;) {
          if (!mask[jw * nu + iu]) { iu++; continue }
          let wu = 1
          while (iu + wu < nu && mask[jw * nu + iu + wu]) wu++
          let hw = 1
          grow: while (jw + hw < nw) {
            for (let k = 0; k < wu; k++) if (!mask[(jw + hw) * nu + iu + k]) break grow
            hw++
          }
          for (let r = 0; r < hw; r++) mask.fill(0, (jw + r) * nu + iu, (jw + r) * nu + iu + wu)
          const u0 = lo[u] + iu, w0 = lo[w] + jw
          const corners = s > 0 ? [[u0, w0], [u0 + wu, w0], [u0 + wu, w0 + hw], [u0, w0 + hw]] : [[u0, w0], [u0, w0 + hw], [u0 + wu, w0 + hw], [u0 + wu, w0]]
          for (const [cu, cw] of corners) {
            const p = [0, 0, 0]
            p[a] = plane; p[u] = cu; p[w] = cw
            out.pos.push(p[0], p[1], p[2])
            const n = [0, 0, 0]
            n[a] = s > 0 ? 127 : -127
            out.nor.push(n[0], n[1], n[2])
          }
          out.count++
          iu += wu
        }
      }
    }
  }
}

/** GLSL: per-pixel voxel colour, ambient occlusion and edge lines from the 3-D texture. */
const VOLUME_FRAG = /* glsl */ `
  vec4 vxAt( ivec3 p ) {
    if ( any( lessThan( p, ivec3( 0 ) ) ) || any( greaterThanEqual( p, uDims ) ) ) return vec4( 0.0 );
    return texelFetch( uVox, p, 0 );
  }
  float vxOcc( ivec3 p ) { return step( 0.5, vxAt( p ).a ); }
`
const VOLUME_COLOR = /* glsl */ `
  {
    vec3 n = vGridN;
    ivec3 N = ivec3( round( n ) );
    ivec3 eu = abs( N.x ) == 1 ? ivec3( 0, 1, 0 ) : abs( N.y ) == 1 ? ivec3( 0, 0, 1 ) : ivec3( 1, 0, 0 );
    ivec3 ew = abs( N.x ) == 1 ? ivec3( 0, 0, 1 ) : abs( N.y ) == 1 ? ivec3( 1, 0, 0 ) : ivec3( 0, 1, 0 );
    vec3 p = vGrid - n * 0.5;
    ivec3 cell = ivec3( floor( p ) );
    vec4 vx = vxAt( cell );
    // a pixel exactly on a quad's border can round into the empty cell next to it: step back inside
    if ( vx.a < 0.5 ) { ivec3 t = cell - eu; vx = vxAt( t ); if ( vx.a > 0.5 ) cell = t; }
    if ( vx.a < 0.5 ) { ivec3 t = cell - ew; vx = vxAt( t ); if ( vx.a > 0.5 ) cell = t; }
    if ( vx.a < 0.5 ) { ivec3 t = cell - eu - ew; vx = vxAt( t ); if ( vx.a > 0.5 ) cell = t; }
    diffuseColor.rgb *= pow( vx.rgb, vec3( 2.2 ) );
    // ambient occlusion: the 3 x 3 cells in front of the face, blended across the voxel's face
    ivec3 f = cell + N;
    float su0 = vxOcc( f - eu ), su1 = vxOcc( f + eu ), sw0 = vxOcc( f - ew ), sw1 = vxOcc( f + ew );
    float c00 = vxOcc( f - eu - ew ), c10 = vxOcc( f + eu - ew ), c11 = vxOcc( f + eu + ew ), c01 = vxOcc( f - eu + ew );
    vec4 lvl = vec4(
      su0 * sw0 > 0.5 ? 0.0 : 3.0 - ( su0 + sw0 + c00 ),
      su1 * sw0 > 0.5 ? 0.0 : 3.0 - ( su1 + sw0 + c10 ),
      su1 * sw1 > 0.5 ? 0.0 : 3.0 - ( su1 + sw1 + c11 ),
      su0 * sw1 > 0.5 ? 0.0 : 3.0 - ( su0 + sw1 + c01 ) );
    vec4 ao = vec4( 0.45 ) + lvl * vec4( 0.1833 );
    ao = mix( ao, vec4( 1.0 ), step( 2.5, lvl ) );
    float tu = clamp( dot( p - vec3( cell ), vec3( eu ) ), 0.0, 1.0 );
    float tw = clamp( dot( p - vec3( cell ), vec3( ew ) ), 0.0, 1.0 );
    diffuseColor.rgb *= mix( mix( ao.x, ao.y, tu ), mix( ao.w, ao.z, tu ), tw );
  }
`
const EDGE_LINES = /* glsl */ `
  {
    vec3 inPlane = 1.0 - abs( vGridN );
    vec3 fw = fwidth( vGrid );
    vec3 d = abs( fract( vGrid ) - 0.5 );
    float e = max( max( d.x * inPlane.x, d.y * inPlane.y ), d.z * inPlane.z );
    float px = max( max( fw.x * inPlane.x, fw.y * inPlane.y ), fw.z * inPlane.z );
    float line = smoothstep( 0.5 - max( px, 0.015 ), 0.5, e ) * ( 1.0 - smoothstep( 0.12, 0.3, px ) );
    diffuseColor.rgb *= 1.0 - 0.16 * line * uEdge;
  }
`

/** Ray marching: the model is one box; each pixel walks the grid (8-cell bricks skipped when empty). */
const RAY_VERT = /* glsl */ `
  out vec3 vObj;
  void main() {
    vObj = position;
    gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
  }
`
const RAY_FRAG = /* glsl */ `
  precision highp float;
  precision highp sampler3D;
  uniform sampler3D uVox;
  uniform sampler3D uBricks;
  uniform vec3 uDimsF;
  uniform vec3 uCamObj;
  uniform vec3 uSunObj;        // towards the sun, grid space (normalised)
  uniform vec3 uSunColor;      // colour * intensity
  uniform vec3 uSkyColor;      // hemisphere sky * intensity
  uniform vec3 uGroundColor;   // hemisphere ground * intensity
  uniform float uShadows;
  uniform float uEdge;
  uniform vec4 uRowX;          // world x = dot( uRowX, vec4( p, 1 ) )
  uniform vec4 uRowY;          // world y = dot( uRowY, vec4( p, 1 ) )
  uniform vec4 uRowZ;
  uniform vec2 uSection;       // world y range kept
  uniform vec2 uClipX;         // section box, world x and z ranges kept
  uniform vec2 uClipZ;
  uniform mat3 uNormalToWorld;
  uniform vec3 fogColor;
  uniform float fogNear;
  uniform float fogFar;
  uniform mat4 projectionMatrix;
  uniform mat4 modelMatrix;
  in vec3 vObj;
  layout( location = 0 ) out highp vec4 outColor;
  #define gl_FragColor outColor
  #define B 8.0
  #define INV_PI 0.3183098861837907
  ivec3 D;
  vec4 vxAt( ivec3 p ) {
    if ( any( lessThan( p, ivec3( 0 ) ) ) || any( greaterThanEqual( p, D ) ) ) return vec4( 0.0 );
    return texelFetch( uVox, p, 0 );
  }
  bool kept( vec3 c ) {
    vec4 h = vec4( c, 1.0 );
    float x = dot( uRowX, h ), y = dot( uRowY, h ), z = dot( uRowZ, h );
    return y >= uSection.x && y <= uSection.y && x >= uClipX.x && x <= uClipX.y && z >= uClipZ.x && z <= uClipZ.y;
  }
  float vxOcc( ivec3 p ) { return vxAt( p ).a > 0.5 && kept( vec3( p ) + 0.5 ) ? 1.0 : 0.0; }
  bool brickEmpty( ivec3 b ) { return texelFetch( uBricks, b, 0 ).r < 0.5; }
  // walk the grid from t0: returns t of the first occupied cell (or -1), its cell and entry axis
  float march( vec3 ro, vec3 rd, float t0, float t1, int maxIt, out ivec3 hitCell, out int axis ) {
    vec3 inv = 1.0 / max( abs( rd ), vec3( 1e-6 ) ) * sign( rd + vec3( 1e-12 ) );
    float t = t0;
    axis = -1;
    for ( int i = 0; i < maxIt; i++ ) {
      if ( t > t1 ) break;
      vec3 p = ro + rd * ( t + 1e-4 );
      ivec3 c = ivec3( floor( p ) );
      ivec3 b = ivec3( floor( p / B ) );
      float size = 1.0;
      vec3 lo = vec3( c );
      if ( brickEmpty( b ) ) { size = B; lo = vec3( b ) * B; }
      else if ( vxOcc( c ) > 0.5 ) { hitCell = c; return t; }
      // jump to the exit of this cell (or empty brick)
      vec3 hi = lo + size;
      vec3 tx = ( mix( lo, hi, step( 0.0, rd ) ) - ro ) * inv;
      float tn = min( tx.x, min( tx.y, tx.z ) );
      axis = tn == tx.x ? 0 : tn == tx.y ? 1 : 2;
      t = max( tn, t + 1e-4 );
    }
    return -1.0;
  }
  void main() {
    D = ivec3( uDimsF );
    vec3 ro = uCamObj;
    vec3 rd = normalize( vObj - uCamObj );
    vec3 inv = 1.0 / max( abs( rd ), vec3( 1e-6 ) ) * sign( rd + vec3( 1e-12 ) );
    vec3 ta = ( vec3( 0.0 ) - ro ) * inv, tb = ( uDimsF - ro ) * inv;
    vec3 tmin = min( ta, tb ), tmax = max( ta, tb );
    float t0 = max( max( tmin.x, max( tmin.y, tmin.z ) ), 0.0 );
    float t1 = min( tmax.x, min( tmax.y, tmax.z ) );
    if ( t1 < t0 ) discard;
    ivec3 cell; int axis;
    float t = march( ro, rd, t0, t1, 768, cell, axis );
    if ( t < 0.0 ) discard;
    // the face the ray entered through
    if ( axis < 0 ) { vec3 d = abs( ro + rd * t - ( vec3( cell ) + 0.5 ) ); axis = d.x > d.y && d.x > d.z ? 0 : d.y > d.z ? 1 : 2; }
    vec3 n = vec3( 0.0 ); n[ axis ] = -sign( rd[ axis ] );
    ivec3 N = ivec3( n );
    vec3 hp = ro + rd * t;
    vec4 vx = vxAt( cell );
    vec3 albedo = pow( vx.rgb, vec3( 2.2 ) );
    // ambient occlusion (as in the raster path)
    ivec3 eu = axis == 0 ? ivec3( 0, 1, 0 ) : axis == 1 ? ivec3( 0, 0, 1 ) : ivec3( 1, 0, 0 );
    ivec3 ew = axis == 0 ? ivec3( 0, 0, 1 ) : axis == 1 ? ivec3( 1, 0, 0 ) : ivec3( 0, 1, 0 );
    ivec3 f = cell + N;
    float su0 = vxOcc( f - eu ), su1 = vxOcc( f + eu ), sw0 = vxOcc( f - ew ), sw1 = vxOcc( f + ew );
    float c00 = vxOcc( f - eu - ew ), c10 = vxOcc( f + eu - ew ), c11 = vxOcc( f + eu + ew ), c01 = vxOcc( f - eu + ew );
    vec4 lvl = vec4(
      su0 * sw0 > 0.5 ? 0.0 : 3.0 - ( su0 + sw0 + c00 ), su1 * sw0 > 0.5 ? 0.0 : 3.0 - ( su1 + sw0 + c10 ),
      su1 * sw1 > 0.5 ? 0.0 : 3.0 - ( su1 + sw1 + c11 ), su0 * sw1 > 0.5 ? 0.0 : 3.0 - ( su0 + sw1 + c01 ) );
    vec4 ao4 = vec4( 0.45 ) + lvl * 0.1833;
    vec3 lp = hp - vec3( cell );
    float tu = clamp( dot( lp, vec3( eu ) ), 0.0, 1.0 ), tw = clamp( dot( lp, vec3( ew ) ), 0.0, 1.0 );
    float ao = mix( mix( ao4.x, ao4.y, tu ), mix( ao4.w, ao4.z, tu ), tw );
    // edge lines
    {
      vec3 inPlane = 1.0 - abs( n );
      vec3 fw = fwidth( hp );
      vec3 d = abs( fract( hp ) - 0.5 );
      float e = max( max( d.x * inPlane.x, d.y * inPlane.y ), d.z * inPlane.z );
      float px = max( max( fw.x * inPlane.x, fw.y * inPlane.y ), fw.z * inPlane.z );
      float line = smoothstep( 0.5 - max( px, 0.015 ), 0.5, e ) * ( 1.0 - smoothstep( 0.12, 0.3, px ) );
      albedo *= 1.0 - 0.16 * line * uEdge;
    }
    // light: hemisphere sky + sun, the sun blocked by a second march toward it
    vec3 nw = normalize( uNormalToWorld * n );
    vec3 hemi = mix( uGroundColor, uSkyColor, nw.y * 0.5 + 0.5 );
    float ndl = max( dot( nw, normalize( uNormalToWorld * uSunObj ) ), 0.0 );
    float lit = 1.0;
    if ( uShadows > 0.5 && ndl > 0.0 ) {
      vec3 so = hp + n * 0.01;
      vec3 sinv = 1.0 / max( abs( uSunObj ), vec3( 1e-6 ) ) * sign( uSunObj + vec3( 1e-12 ) );
      vec3 sa = ( vec3( 0.0 ) - so ) * sinv, sb = ( uDimsF - so ) * sinv;
      float s1 = min( max( sa.x, sb.x ), min( max( sa.y, sb.y ), max( sa.z, sb.z ) ) );
      ivec3 sc; int sax;
      if ( march( so, uSunObj, 0.0, s1, 256, sc, sax ) >= 0.0 ) lit = 0.0;
    }
    vec3 col = albedo * INV_PI * ( hemi * ao + uSunColor * ndl * lit * mix( 0.6, 1.0, ao ) );
    // depth, so points, overlays and the ground composite correctly
    vec4 clip = projectionMatrix * viewMatrix * modelMatrix * vec4( hp, 1.0 );
    gl_FragDepth = ( clip.z / clip.w ) * 0.5 + 0.5;
    vec3 view = ( viewMatrix * modelMatrix * vec4( hp, 1.0 ) ).xyz;
    float fogF = smoothstep( fogNear, fogFar, length( view ) );
    gl_FragColor = vec4( col, 1.0 );
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    gl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor, fogF );
  }
`

export type RenderMode = 'raster' | 'raymarch'
export type Lighting = { sunDir: THREE.Vector3; sunColor: THREE.Color; sky: THREE.Color; ground: THREE.Color; shadows: boolean }

export class VoxelModel {
  readonly payload: VoxelPayload
  /** the drawn model: a group of chunk meshes (name: voxel-model) */
  readonly mesh: THREE.Group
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
  readonly material: THREE.MeshStandardMaterial
  /** true: greedy chunks + 3-D texture; false: per-face fallback */
  readonly volumetric: boolean
  readonly stats: { quads: number; chunks: number; buildMs: number; textureMB: number }
  private edgeUniform = { value: 1 }
  readonly dims: number[]
  private tex: THREE.Data3DTexture | null = null
  private bricks: THREE.Data3DTexture | null = null
  private rayMesh: THREE.Mesh | null = null
  private rayMat: THREE.ShaderMaterial | null = null
  private chunkMeshes: THREE.Mesh[] = []
  mode: RenderMode = 'raster'
  private texData: Uint8Array | null = null
  // fallback (per-face) buffers
  private vVox: Uint32Array | null = null
  private vAo: Uint8Array | null = null
  private colour: THREE.BufferAttribute | null = null

  constructor(payload: VoxelPayload, sceneToWorldM: THREE.Matrix4, opts: { forceFaces?: boolean } = {}) {
    const t0 = performance.now()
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

    const dims = p.dims
    this.dims = dims
    const [X, Y, Z] = dims
    const cells = X * Y * Z
    const occ = new Uint8Array(cells)
    const ijk = this.ijk
    for (let v = 0; v < p.n; v++) occ[(ijk[3 * v + 2] * Y + ijk[3 * v + 1]) * X + ijk[3 * v]] = 1

    this.volumetric = !opts.forceFaces && cells <= MAX_CELLS && Math.max(X, Y, Z) <= 2048
    const mat = new THREE.MeshStandardMaterial({ vertexColors: !this.volumetric, roughness: 0.82, metalness: 0.04 })
    const edge = this.edgeUniform
    const group = new THREE.Group()
    group.name = 'voxel-model'
    group.matrixAutoUpdate = false
    group.matrix.copy(this.matrix)
    let quads = 0

    if (this.volumetric) {
      this.texData = new Uint8Array(cells * 4)
      const tex = new THREE.Data3DTexture(this.texData, X, Y, Z)
      tex.format = THREE.RGBAFormat
      tex.type = THREE.UnsignedByteType
      tex.minFilter = tex.magFilter = THREE.NearestFilter
      tex.unpackAlignment = 1
      tex.generateMipmaps = false
      this.tex = tex
      const dimsU = { value: new THREE.Vector3(X, Y, Z) }
      mat.onBeforeCompile = (sh) => {
        sh.uniforms.uEdge = edge
        sh.uniforms.uVox = { value: tex }
        sh.uniforms.uDimsF = dimsU
        sh.vertexShader = sh.vertexShader
          .replace('#include <common>', '#include <common>\nvarying vec3 vGrid;\nvarying vec3 vGridN;')
          .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGrid = position;\nvGridN = normal;')
        sh.fragmentShader = sh.fragmentShader
          .replace('#include <common>', `#include <common>
            precision highp sampler3D;
            uniform sampler3D uVox;
            uniform vec3 uDimsF;
            #define uDims ivec3( uDimsF )
            varying vec3 vGrid;
            varying vec3 vGridN;
            uniform float uEdge;
            ${VOLUME_FRAG}`)
          .replace('#include <color_fragment>', VOLUME_COLOR + EDGE_LINES)
      }
      mat.customProgramCacheKey = () => 'voxel-volume-v1'
      // greedy chunks
      for (let cz = 0; cz < Z; cz += CHUNK) for (let cy = 0; cy < Y; cy += CHUNK) for (let cx = 0; cx < X; cx += CHUNK) {
        const lo = [cx, cy, cz], hi = [Math.min(cx + CHUNK, X), Math.min(cy + CHUNK, Y), Math.min(cz + CHUNK, Z)]
        const out: Quads = { pos: [], nor: [], count: 0 }
        greedyChunk(occ, dims, lo, hi, out)
        if (!out.count) continue
        quads += out.count
        const geo = new THREE.BufferGeometry()
        geo.setAttribute('position', new THREE.BufferAttribute(new Uint16Array(out.pos), 3))
        geo.setAttribute('normal', new THREE.BufferAttribute(new Int8Array(out.nor), 3, true))
        const nv = out.count * 4
        const index = nv > 65535 ? new Uint32Array(out.count * 6) : new Uint16Array(out.count * 6)
        for (let f = 0; f < out.count; f++) index.set([4 * f, 4 * f + 1, 4 * f + 2, 4 * f, 4 * f + 2, 4 * f + 3], 6 * f)
        geo.setIndex(new THREE.BufferAttribute(index, 1))
        geo.boundingBox = new THREE.Box3(new THREE.Vector3(...lo), new THREE.Vector3(...hi))
        geo.boundingSphere = geo.boundingBox.getBoundingSphere(new THREE.Sphere())
        const m = new THREE.Mesh(geo, mat)
        m.castShadow = m.receiveShadow = true
        group.add(m)
        this.chunkMeshes.push(m)
      }
      this.buildRayMarcher(occ, group, dimsU)
    } else {
      quads = this.buildFaces(occ, group, mat)
    }
    if (!this.volumetric) {
      mat.onBeforeCompile = (sh) => {
        sh.uniforms.uEdge = edge
        sh.vertexShader = sh.vertexShader
          .replace('#include <common>', '#include <common>\nvarying vec3 vGrid;\nvarying vec3 vGridN;')
          .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGrid = position;\nvGridN = normal;')
        sh.fragmentShader = sh.fragmentShader
          .replace('#include <common>', '#include <common>\nvarying vec3 vGrid;\nvarying vec3 vGridN;\nuniform float uEdge;')
          .replace('#include <color_fragment>', 'diffuseColor.rgb *= pow( vColor.rgb, vec3( 2.2 ) );' + EDGE_LINES)
      }
      mat.customProgramCacheKey = () => 'voxel-faces-v2'
    }
    this.material = mat
    this.mesh = group
    this.stats = { quads, chunks: group.children.length, buildMs: performance.now() - t0, textureMB: this.texData ? this.texData.byteLength / 1048576 : 0 }
  }

  /** One box drawn with the ray-marching shader, plus an 8-cell brick map for skipping empty space. */
  private buildRayMarcher(occ: Uint8Array, group: THREE.Group, dimsU: { value: THREE.Vector3 }) {
    const [X, Y, Z] = this.dims
    const bx = Math.ceil(X / 8), by = Math.ceil(Y / 8), bz = Math.ceil(Z / 8)
    const bd = new Uint8Array(bx * by * bz)
    for (let k = 0; k < Z; k++) for (let j = 0; j < Y; j++) for (let i = 0; i < X; i++) {
      if (occ[(k * Y + j) * X + i]) bd[((k >> 3) * by + (j >> 3)) * bx + (i >> 3)] = 255
    }
    const bricks = new THREE.Data3DTexture(bd, bx, by, bz)
    bricks.format = THREE.RedFormat
    bricks.type = THREE.UnsignedByteType
    bricks.minFilter = bricks.magFilter = THREE.NearestFilter
    bricks.unpackAlignment = 1
    bricks.needsUpdate = true
    this.bricks = bricks
    const e = this.matrix.elements
    const rowX = new THREE.Vector4(e[0], e[4], e[8], e[12])
    const rowY = new THREE.Vector4(e[1], e[5], e[9], e[13])
    const rowZ = new THREE.Vector4(e[2], e[6], e[10], e[14])
    const n3 = new THREE.Matrix3().setFromMatrix4(this.matrix).invert().transpose()
    const mat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: RAY_VERT,
      fragmentShader: RAY_FRAG,
      side: THREE.BackSide, // so the camera can be inside the model's box
      fog: true,
      uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.fog, {
        uVox: { value: this.tex }, uBricks: { value: bricks }, uDimsF: dimsU,
        uCamObj: { value: new THREE.Vector3() }, uSunObj: { value: new THREE.Vector3(0, 0, 1) },
        uSunColor: { value: new THREE.Color(2, 1.9, 1.7) }, uSkyColor: { value: new THREE.Color(0.9, 0.95, 1) },
        uGroundColor: { value: new THREE.Color(0.5, 0.48, 0.44) }, uShadows: { value: 1 }, uEdge: this.edgeUniform,
        uRowX: { value: rowX }, uRowY: { value: rowY }, uRowZ: { value: rowZ }, uSection: { value: new THREE.Vector2(-1e9, 1e9) },
        uClipX: { value: new THREE.Vector2(-1e9, 1e9) }, uClipZ: { value: new THREE.Vector2(-1e9, 1e9) }, uNormalToWorld: { value: n3 },
      }]),
    })
    // merge() clones values: keep the shared ones shared
    mat.uniforms.uVox.value = this.tex
    mat.uniforms.uBricks.value = bricks
    mat.uniforms.uDimsF = dimsU
    mat.uniforms.uEdge = this.edgeUniform
    const box = new THREE.BoxGeometry(X, Y, Z).translate(X / 2, Y / 2, Z / 2)
    const mesh = new THREE.Mesh(box, mat)
    mesh.name = 'voxel-raymarch'
    mesh.frustumCulled = false
    mesh.visible = false
    const inv = new THREE.Matrix4()
    mesh.onBeforeRender = (_r, _s, camera) => {
      inv.copy(this.matrix).invert()
      mat.uniforms.uCamObj.value.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(inv)
    }
    group.add(mesh)
    this.rayMesh = mesh
    this.rayMat = mat
  }

  /** raster: draw the greedy chunks; raymarch: draw one box, the chunks only cast the ground's shadow. */
  setMode(mode: RenderMode) {
    if (!this.rayMesh) return
    this.mode = mode
    this.rayMesh.visible = mode === 'raymarch'
    // layer 1: seen by the sun's shadow camera only (see SceneViewer)
    for (const m of this.chunkMeshes) m.layers.set(mode === 'raymarch' ? 1 : 0)
  }

  get canRaymarch() {
    return !!this.rayMesh
  }

  /** Sun, sky and section for the ray-marching shader (the raster path uses three's lights). */
  setLighting(l: Lighting, section: { y: [number, number] | null; box: THREE.Box3 | null }) {
    const u = this.rayMat?.uniforms
    if (!u) return
    const inv3 = new THREE.Matrix3().setFromMatrix4(this.matrix).invert()
    u.uSunObj.value.copy(l.sunDir).applyMatrix3(inv3).normalize()
    u.uSunColor.value.copy(l.sunColor)
    u.uSkyColor.value.copy(l.sky)
    u.uGroundColor.value.copy(l.ground)
    u.uShadows.value = l.shadows ? 1 : 0
    const y = section.y, b = section.box
    u.uSection.value.set(y ? y[0] : -1e9, y ? y[1] : 1e9)
    u.uClipX.value.set(b ? b.min.x : -1e9, b ? b.max.x : 1e9)
    u.uClipZ.value.set(b ? b.min.z : -1e9, b ? b.max.z : 1e9)
  }

  /** Fallback for grids too big for a 3-D texture: one quad per exposed face, AO per vertex. */
  private buildFaces(occ: Uint8Array, group: THREE.Group, mat: THREE.Material): number {
    const [X, Y, Z] = this.dims
    const idx = (i: number, j: number, k: number) => (k * Y + j) * X + i
    const solid = (i: number, j: number, k: number) => (i >= 0 && j >= 0 && k >= 0 && i < X && j < Y && k < Z && occ[idx(i, j, k)] ? 1 : 0)
    const ijk = this.ijk, n = this.count
    let faces = 0
    const q = [0, 0, 0]
    for (let v = 0; v < n; v++) for (const [a, s] of FACES) {
      q[0] = ijk[3 * v]; q[1] = ijk[3 * v + 1]; q[2] = ijk[3 * v + 2]; q[a] += s
      if (!solid(q[0], q[1], q[2])) faces++
    }
    const pos = new Uint16Array(faces * 12), nor = new Int8Array(faces * 12), index = new Uint32Array(faces * 6)
    this.vVox = new Uint32Array(faces * 4)
    this.vAo = new Uint8Array(faces * 4)
    const corners = [[0, 0], [1, 0], [1, 1], [0, 1]], rev = [[0, 0], [0, 1], [1, 1], [1, 0]]
    const b = [0, 0, 0], c3 = [0, 0, 0], s1 = [0, 0, 0], s2 = [0, 0, 0], cr = [0, 0, 0], ao = [0, 0, 0, 0]
    let f = 0
    for (let v = 0; v < n; v++) {
      const i = ijk[3 * v], j = ijk[3 * v + 1], k = ijk[3 * v + 2]
      for (const [a, s, u, w] of FACES) {
        b[0] = i; b[1] = j; b[2] = k; b[a] += s
        if (solid(b[0], b[1], b[2])) continue
        const cs = s > 0 ? corners : rev
        for (let c = 0; c < 4; c++) {
          const [du, dw] = cs[c]
          c3[0] = i; c3[1] = j; c3[2] = k; c3[a] += s > 0 ? 1 : 0; c3[u] += du; c3[w] += dw
          const o = 4 * f + c
          pos[3 * o] = c3[0]; pos[3 * o + 1] = c3[1]; pos[3 * o + 2] = c3[2]
          nor[3 * o + a] = s > 0 ? 127 : -127
          for (let t = 0; t < 3; t++) { s1[t] = b[t]; s2[t] = b[t]; cr[t] = b[t] }
          s1[u] += du ? 1 : -1; s2[w] += dw ? 1 : -1; cr[u] += du ? 1 : -1; cr[w] += dw ? 1 : -1
          const A = solid(s1[0], s1[1], s1[2]), B = solid(s2[0], s2[1], s2[2]), C = solid(cr[0], cr[1], cr[2])
          const lvl = A && B ? 0 : 3 - (A + B + C)
          ao[c] = lvl
          this.vAo[o] = lvl
          this.vVox[o] = v
        }
        const b0 = 4 * f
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
    const m = new THREE.Mesh(geo, mat)
    m.castShadow = m.receiveShadow = true
    group.add(m)
    return faces
  }

  get faces() {
    return this.stats.quads
  }

  set edges(on: boolean) {
    this.edgeUniform.value = on ? 1 : 0
  }

  /** World-space voxel centres (for the navigation index). */
  centres(): Float32Array {
    const out = new Float32Array(this.count * 3)
    const e = this.matrix.elements
    for (let p = 0; p < this.count; p++) {
      const x = this.ijk[3 * p] + 0.5, y = this.ijk[3 * p + 1] + 0.5, z = this.ijk[3 * p + 2] + 0.5
      out[3 * p] = e[0] * x + e[4] * y + e[8] * z + e[12]
      out[3 * p + 1] = e[1] * x + e[5] * y + e[9] * z + e[13]
      out[3 * p + 2] = e[2] * x + e[6] * y + e[10] * z + e[14]
    }
    return out
  }

  /** World bounds of the model. */
  bounds(): THREE.Box3 {
    return new THREE.Box3(new THREE.Vector3(0, 0, 0), new THREE.Vector3(...this.dims)).applyMatrix4(this.matrix)
  }

  /**
   * Re-tint. mode: materials (scan colour or class materials), class palette, or MEP systems
   * (systemColour[obj] for MEP elements, grey for the building). selected: object indices to keep bright.
   */
  paint(mode: ColourMode, systemColour: (obj: number) => string | null, selected: Set<number>, highlight: ((v: number) => boolean) | null = null) {
    const n = this.count
    const base = new Float32Array(n * 3)
    const tmp = new THREE.Color()
    const lin = srgbToLin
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
    if (this.volumetric) {
      // one texel per voxel: sRGB colour + occupancy; the shader applies AO
      const t = this.texData!
      const [X, Y] = this.dims
      const ijk = this.ijk
      for (let v = 0; v < n; v++) {
        const o = 4 * ((ijk[3 * v + 2] * Y + ijk[3 * v + 1]) * X + ijk[3 * v])
        t[o] = linToSrgb8(base[3 * v]); t[o + 1] = linToSrgb8(base[3 * v + 1]); t[o + 2] = linToSrgb8(base[3 * v + 2]); t[o + 3] = 255
      }
      this.tex!.needsUpdate = true
      return
    }
    const out = this.colour!.array as Uint8Array
    const vox = this.vVox!, aoLvl = this.vAo!
    for (let o = 0; o < vox.length; o++) {
      const v = vox[o], a = AO[aoLvl[o]]
      out[3 * o] = linToSrgb8(base[3 * v] * a)
      out[3 * o + 1] = linToSrgb8(base[3 * v + 1] * a)
      out[3 * o + 2] = linToSrgb8(base[3 * v + 2] * a)
    }
    this.colour!.needsUpdate = true
  }

  /** Human-in-the-loop correction: give every voxel of object `obj` the class `name`. Call paint() after. */
  relabel(obj: number, name: string): number {
    let code = this.classNames.indexOf(name)
    if (code < 0) { code = this.classNames.length; this.classNames.push(name) }
    let n = 0
    for (let v = 0; v < this.count; v++) if (this.obj[v] === obj) { this.cls[v] = code; n++ }
    return n
  }

  dispose() {
    this.mesh.traverse((o) => { if ((o as THREE.Mesh).isMesh) (o as THREE.Mesh).geometry.dispose() })
    this.material.dispose()
    this.rayMat?.dispose()
    this.bricks?.dispose()
    this.tex?.dispose()
  }
}

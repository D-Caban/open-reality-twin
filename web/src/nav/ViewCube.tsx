/**
 * ViewCube: 6 faces, 12 edges and 8 corners, each a pickable view direction. Drag the cube to orbit.
 * Its own small renderer follows the main camera's orientation every frame.
 * World convention: +Y up, FRONT looks from +Z (south) toward -Z (north), RIGHT is +X.
 */
import { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import type { NavigationController } from './NavigationController'

const SIZE = 128
const BAND = 0.2 // edge / corner band on each face, in cube units (cube = 1)
const FACES = ['RIGHT', 'LEFT', 'TOP', 'BOTTOM', 'FRONT', 'BACK'] // BoxGeometry material order: +X -X +Y -Y +Z -Z

function faceTexture(label: string): THREE.CanvasTexture {
  const c = document.createElement('canvas')
  c.width = c.height = 128
  const g = c.getContext('2d')!
  const grad = g.createLinearGradient(0, 0, 0, 128)
  grad.addColorStop(0, '#eef2f6')
  grad.addColorStop(1, '#c9d2dc')
  g.fillStyle = grad
  g.fillRect(0, 0, 128, 128)
  g.strokeStyle = 'rgba(40,55,70,0.35)'
  g.lineWidth = 3
  g.strokeRect(1.5, 1.5, 125, 125)
  g.fillStyle = '#2b3845'
  g.font = '600 22px "DM Sans", system-ui, sans-serif'
  g.textAlign = 'center'
  g.textBaseline = 'middle'
  g.fillText(label, 64, 66)
  const t = new THREE.CanvasTexture(c)
  t.colorSpace = THREE.SRGBColorSpace
  t.anisotropy = 4
  return t
}

function letter(text: string, color: string): THREE.Sprite {
  const c = document.createElement('canvas')
  c.width = c.height = 64
  const g = c.getContext('2d')!
  g.fillStyle = color
  g.font = '700 40px "DM Sans", system-ui, sans-serif'
  g.textAlign = 'center'
  g.textBaseline = 'middle'
  g.fillText(text, 32, 34)
  const t = new THREE.CanvasTexture(c)
  t.colorSpace = THREE.SRGBColorSpace
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: t, transparent: true }))
  s.scale.setScalar(0.36)
  return s
}

/** Region of the cube under a local hit point: each axis -1 / 0 / +1. */
export function regionOf(p: THREE.Vector3): THREE.Vector3 {
  const r = new THREE.Vector3()
  for (const a of ['x', 'y', 'z'] as const) r[a] = Math.abs(p[a]) >= 0.5 - BAND ? Math.sign(p[a]) : 0
  return r
}

export function regionName(r: THREE.Vector3): string {
  const parts: string[] = []
  if (r.y) parts.push(r.y > 0 ? 'Top' : 'Bottom')
  if (r.z) parts.push(r.z > 0 ? 'Front' : 'Back')
  if (r.x) parts.push(r.x > 0 ? 'Right' : 'Left')
  return parts.join(' ') || ''
}

type Props = { ctl: NavigationController | null }

export function ViewCube({ ctl }: Props) {
  const host = useRef<HTMLDivElement>(null)
  const [hover, setHover] = useState('')

  useEffect(() => {
    const el = host.current
    if (!el || !ctl) return
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true })
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    renderer.setSize(SIZE, SIZE)
    renderer.domElement.className = 'viewcube-canvas'
    el.appendChild(renderer.domElement)

    const scene = new THREE.Scene()
    const cam = new THREE.PerspectiveCamera(28, 1, 0.1, 20)
    const mats = FACES.map((f) => new THREE.MeshBasicMaterial({ map: faceTexture(f) }))
    const cube = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mats)
    scene.add(cube)
    const edges = new THREE.LineSegments(
      new THREE.EdgesGeometry(cube.geometry),
      new THREE.LineBasicMaterial({ color: 0x41505f, transparent: true, opacity: 0.6 }),
    )
    scene.add(edges)
    const hl = new THREE.Mesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshBasicMaterial({ color: 0x4aa3df, transparent: true, opacity: 0.55, depthTest: false }),
    )
    hl.visible = false
    hl.renderOrder = 2
    scene.add(hl)
    // compass ring with north (-Z)
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(0.78, 0.9, 48),
      new THREE.MeshBasicMaterial({ color: 0x9fb0c0, transparent: true, opacity: 0.55, side: THREE.DoubleSide }),
    )
    ring.rotation.x = -Math.PI / 2
    ring.position.y = -0.52
    scene.add(ring)
    const north = letter('N', '#d1495b')
    north.position.set(0, -0.52, -1.08)
    scene.add(north)
    for (const [t, x, z] of [['E', 1.08, 0], ['S', 0, 1.08], ['W', -1.08, 0]] as const) {
      const s = letter(t, '#c8d3de')
      s.scale.setScalar(0.24)
      s.position.set(x, -0.52, z)
      scene.add(s)
    }

    const ray = new THREE.Raycaster()
    const ndc = new THREE.Vector2()
    const lastQ = new THREE.Quaternion(2, 0, 0, 0)
    let dirty = true
    let region: THREE.Vector3 | null = null

    const pickRegion = (e: PointerEvent): THREE.Vector3 | null => {
      const r = renderer.domElement.getBoundingClientRect()
      ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1)
      ray.setFromCamera(ndc, cam)
      const hit = ray.intersectObject(cube, false)[0]
      return hit ? regionOf(hit.point) : null
    }
    const showRegion = (r: THREE.Vector3 | null) => {
      region = r
      hl.visible = !!r
      if (r) {
        const size = new THREE.Vector3(), pos = new THREE.Vector3()
        for (const a of ['x', 'y', 'z'] as const) {
          if (r[a]) {
            size[a] = BAND + 0.02
            pos[a] = r[a] * (0.5 - BAND / 2 + 0.01)
          } else {
            size[a] = 1 - 2 * BAND
            pos[a] = 0
          }
        }
        hl.scale.copy(size).multiplyScalar(1.01)
        hl.position.copy(pos)
      }
      setHover(r ? regionName(r) : '')
      dirty = true
    }

    let drag: { x: number; y: number; moved: boolean } | null = null
    const down = (e: PointerEvent) => {
      drag = { x: e.clientX, y: e.clientY, moved: false }
      renderer.domElement.setPointerCapture(e.pointerId)
    }
    const move = (e: PointerEvent) => {
      if (drag) {
        const dx = e.clientX - drag.x, dy = e.clientY - drag.y
        if (drag.moved || Math.hypot(dx, dy) > 3) {
          drag.moved = true
          ctl.orbit(dx * 1.4, dy * 1.4)
          drag.x = e.clientX
          drag.y = e.clientY
          ctl.hooks.onChange?.()
        }
        return
      }
      showRegion(pickRegion(e))
    }
    const up = (e: PointerEvent) => {
      const d = drag
      drag = null
      if (!d || d.moved) return
      const r = pickRegion(e)
      if (r && r.lengthSq() > 0) ctl.viewFrom(r)
    }
    const leave = () => { if (!drag) showRegion(null) }
    const cv = renderer.domElement
    cv.addEventListener('pointerdown', down)
    cv.addEventListener('pointermove', move)
    cv.addEventListener('pointerup', up)
    cv.addEventListener('pointerleave', leave)
    cv.addEventListener('contextmenu', (e) => e.preventDefault())

    let raf = 0
    const tick = () => {
      raf = requestAnimationFrame(tick)
      const q = ctl.camera.quaternion
      if (dirty || Math.abs(q.dot(lastQ)) < 0.999999) {
        lastQ.copy(q)
        cam.quaternion.copy(q)
        cam.position.set(0, 0, 4.7).applyQuaternion(q)
        renderer.render(scene, cam)
        dirty = false
      }
    }
    tick()
    ;(window as unknown as { __viewcube?: unknown }).__viewcube = {
      regionAt: (x: number, y: number) => {
        const r = pickRegion({ clientX: x, clientY: y } as PointerEvent)
        return r ? r.toArray() : null
      },
      canvas: cv,
      get hover() { return region?.toArray() ?? null },
    }
    return () => {
      cancelAnimationFrame(raf)
      renderer.dispose()
      mats.forEach((m) => { m.map?.dispose(); m.dispose() })
      cv.remove()
    }
  }, [ctl])

  return (
    <div className="viewcube" aria-label="ViewCube">
      <div ref={host} className="viewcube-host" title="Click a face, edge or corner to view from it · drag to orbit" />
      <button
        type="button"
        className="viewcube-home"
        title="Home view (Home key) · right-click: set the current view as Home"
        aria-label="Home view"
        onClick={() => ctl?.goHome()}
        onContextMenu={(e) => {
          e.preventDefault()
          ctl?.setHomeFromCurrent()
        }}
      >
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
          <path d="M3 11.5 12 4l9 7.5M5.5 9.5V20h4.5v-5.5h4V20h4.5V9.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
        </svg>
      </button>
      <div className="viewcube-label" aria-live="polite">{hover}</div>
    </div>
  )
}

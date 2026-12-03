import { useEffect, useMemo, useRef } from 'react'
import { Canvas, useFrame, useThree, type ThreeEvent } from '@react-three/fiber'
import * as THREE from 'three'
import type { PlyCloud } from '../lib/ply'
import type { Box, SegObject } from '../lib/api'
import { objectAtPoint } from '../lib/pick'

export type NavMode = 'examine' | 'walk'

type Props = {
  cloud: PlyCloud | null
  objects: SegObject[]
  selected: SegObject | null
  pointObjectIndex: Int32Array | null
  heightMin: number
  heightMax: number
  heightFilterOn: boolean
  navMode: NavMode
  onSelectObject: (obj: SegObject | null) => void
  /** Answer highlights (already oriented to Y-up world space) */
  highlightBoxes?: Box[]
  highlightMarkers?: number[][]
}

const CLICK_PX = 5
const LOOK_SENS = 0.002
const WORLD_UP = new THREE.Vector3(0, 1, 0)

function sceneSize(cloud: PlyCloud) {
  const { min, max } = cloud.bbox
  return {
    size: new THREE.Vector3(max[0] - min[0], max[1] - min[1], max[2] - min[2]),
    center: new THREE.Vector3(
      (min[0] + max[0]) / 2,
      (min[1] + max[1]) / 2,
      (min[2] + max[2]) / 2,
    ),
    floorY: min[1],
    radius: Math.max(
      Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) * 0.5,
      1,
    ),
  }
}

function FitCamera({ cloud, navMode }: { cloud: PlyCloud; navMode: NavMode }) {
  const { camera } = useThree()
  useEffect(() => {
    const { size, center, floorY, radius } = sceneSize(cloud)
    const cam = camera as THREE.PerspectiveCamera
    cam.up.copy(WORLD_UP)
    cam.near = Math.max(radius / 2000, 0.01)
    cam.far = Math.max(radius * 80, 500)

    if (navMode === 'walk') {
      const eye = Math.min(Math.max(size.y * 0.12, 1.5), Math.max(size.y * 0.35, 1.6))
      const back = Math.max(size.z * 0.35, radius * 0.2)
      cam.position.set(center.x, floorY + eye, center.z + back)
      cam.lookAt(center.x, floorY + eye, center.z)
    } else {
      const dist = Math.max(radius * 1.35, size.length() * 0.55)
      cam.position.set(center.x + dist * 0.55, center.y + dist * 0.4, center.z + dist * 0.75)
      cam.lookAt(center)
    }
    cam.updateProjectionMatrix()
  }, [camera, cloud, navMode])
  return null
}

function PickThreshold({ cloud }: { cloud: PlyCloud }) {
  const { raycaster } = useThree()
  useEffect(() => {
    const { radius } = sceneSize(cloud)
    raycaster.params.Points = { threshold: Math.max(radius * 0.008, 0.04) }
  }, [cloud, raycaster])
  return null
}

/**
 * Examine / orbit: left-drag pan, right-drag orbit around target, wheel zoom to target.
 * No default left-orbit (avoids awkward X-spin).
 */
function ExamineControls({ cloud }: { cloud: PlyCloud }) {
  const { camera, gl } = useThree()
  const target = useRef(new THREE.Vector3())
  const spherical = useRef(new THREE.Spherical())
  const dragging = useRef<'pan' | 'orbit' | null>(null)
  const panOffset = useRef(new THREE.Vector3())
  const right = useRef(new THREE.Vector3())
  const up = useRef(new THREE.Vector3())
  const offset = useRef(new THREE.Vector3())

  const applySpherical = () => {
    const cam = camera
    offset.current.setFromSpherical(spherical.current)
    cam.position.copy(target.current).add(offset.current)
    cam.up.copy(WORLD_UP)
    cam.lookAt(target.current)
  }

  useEffect(() => {
    const { center, radius } = sceneSize(cloud)
    target.current.copy(center)
    offset.current.copy(camera.position).sub(target.current)
    if (offset.current.lengthSq() < 1e-6) {
      offset.current.set(radius, radius * 0.45, radius)
    }
    spherical.current.setFromVector3(offset.current)
    spherical.current.makeSafe()
    applySpherical()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- init from FitCamera pose
  }, [cloud, camera])

  useEffect(() => {
    const el = gl.domElement
    el.style.touchAction = 'none'
    el.tabIndex = 0

    const isTypingTarget = (t: EventTarget | null) =>
      t instanceof HTMLInputElement ||
      t instanceof HTMLTextAreaElement ||
      t instanceof HTMLSelectElement ||
      (t instanceof HTMLElement && t.isContentEditable)

    const onPointerDown = (e: PointerEvent) => {
      if (e.button === 0) dragging.current = 'pan'
      else if (e.button === 2) dragging.current = 'orbit'
      else return
      el.focus()
      try {
        el.setPointerCapture(e.pointerId)
      } catch {
        /* ignore */
      }
    }
    const endDrag = (e: PointerEvent) => {
      if (e.button === 0 || e.button === 2 || dragging.current) {
        dragging.current = null
        try {
          el.releasePointerCapture(e.pointerId)
        } catch {
          /* ignore */
        }
      }
    }
    const onPointerMove = (e: PointerEvent) => {
      const mode = dragging.current
      if (!mode) return
      const dist = Math.max(spherical.current.radius, 0.5)

      if (mode === 'orbit') {
        spherical.current.theta -= e.movementX * 0.005
        spherical.current.phi -= e.movementY * 0.005
        spherical.current.phi = Math.max(0.08, Math.min(Math.PI - 0.08, spherical.current.phi))
        spherical.current.makeSafe()
        applySpherical()
        return
      }

      // Pan in camera plane
      const panSpeed = (dist / Math.max(el.clientHeight, 1)) * 1.35
      camera.matrix.extractBasis(right.current, up.current, offset.current)
      panOffset.current
        .set(0, 0, 0)
        .addScaledVector(right.current, -e.movementX * panSpeed)
        .addScaledVector(up.current, e.movementY * panSpeed)
      target.current.add(panOffset.current)
      camera.position.add(panOffset.current)
      // Keep spherical in sync with new target
      offset.current.copy(camera.position).sub(target.current)
      spherical.current.setFromVector3(offset.current)
    }
    const onWheel = (e: WheelEvent) => {
      if (isTypingTarget(e.target)) return
      e.preventDefault()
      const factor = Math.exp(e.deltaY * 0.0012)
      spherical.current.radius = Math.min(
        Math.max(spherical.current.radius * factor, sceneSize(cloud).radius * 0.02),
        sceneSize(cloud).radius * 40,
      )
      applySpherical()
    }
    const onContextMenu = (e: Event) => e.preventDefault()

    el.addEventListener('pointerdown', onPointerDown)
    el.addEventListener('pointerup', endDrag)
    el.addEventListener('pointercancel', endDrag)
    el.addEventListener('pointermove', onPointerMove)
    el.addEventListener('wheel', onWheel, { passive: false })
    el.addEventListener('contextmenu', onContextMenu)
    return () => {
      el.removeEventListener('pointerdown', onPointerDown)
      el.removeEventListener('pointerup', endDrag)
      el.removeEventListener('pointercancel', endDrag)
      el.removeEventListener('pointermove', onPointerMove)
      el.removeEventListener('wheel', onWheel)
      el.removeEventListener('contextmenu', onContextMenu)
    }
  }, [camera, cloud, gl])

  return null
}

/** Navisworks-style walk / feet mode. */
function WalkControls({ cloud }: { cloud: PlyCloud }) {
  const { camera, gl } = useThree()
  const keys = useRef(new Set<string>())
  const lookDrag = useRef(false)
  const fly = useRef(false)
  const euler = useRef(new THREE.Euler(0, 0, 0, 'YXZ'))
  const forward = useRef(new THREE.Vector3())
  const right = useRef(new THREE.Vector3())
  const baseSpeed = useRef(1)
  const speedScale = useRef(1)

  useEffect(() => {
    const { radius, size } = sceneSize(cloud)
    baseSpeed.current = Math.max(Math.min(radius * 0.35, size.x * 0.4, size.z * 0.4), 2)
    euler.current.setFromQuaternion(camera.quaternion, 'YXZ')
  }, [cloud, camera])

  useEffect(() => {
    const el = gl.domElement
    el.style.touchAction = 'none'
    el.tabIndex = 0
    camera.up.copy(WORLD_UP)

    const isTypingTarget = (t: EventTarget | null) =>
      t instanceof HTMLInputElement ||
      t instanceof HTMLTextAreaElement ||
      t instanceof HTMLSelectElement ||
      (t instanceof HTMLElement && t.isContentEditable)

    const syncEuler = () => {
      euler.current.setFromQuaternion(camera.quaternion, 'YXZ')
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target)) return
      keys.current.add(e.code)
      if (e.code === 'Space') e.preventDefault()
      if (e.code === 'KeyF' && !e.repeat) fly.current = !fly.current
      if (e.code === 'KeyL' && !e.repeat) {
        if (document.pointerLockElement === el) document.exitPointerLock()
        else {
          syncEuler()
          void el.requestPointerLock()
        }
      }
    }
    const onKeyUp = (e: KeyboardEvent) => {
      keys.current.delete(e.code)
    }

    const onPointerDown = (e: PointerEvent) => {
      // Walk look: right-drag or left-drag (left click without move still selects)
      if (e.button === 0 || e.button === 2) {
        lookDrag.current = true
        syncEuler()
        el.focus()
        try {
          el.setPointerCapture(e.pointerId)
        } catch {
          /* ignore */
        }
      }
    }
    const endLook = (e: PointerEvent) => {
      if (e.button === 0 || e.button === 2 || lookDrag.current) {
        lookDrag.current = false
        try {
          el.releasePointerCapture(e.pointerId)
        } catch {
          /* ignore */
        }
      }
    }
    const onPointerMove = (e: PointerEvent) => {
      const locked = document.pointerLockElement === el
      if (!lookDrag.current && !locked) return
      if (!locked && Math.abs(e.movementX) + Math.abs(e.movementY) < 0.5) return
      euler.current.y -= e.movementX * LOOK_SENS
      euler.current.x -= e.movementY * LOOK_SENS
      const lim = Math.PI / 2 - 0.05
      euler.current.x = Math.max(-lim, Math.min(lim, euler.current.x))
      euler.current.z = 0
      camera.up.copy(WORLD_UP)
      camera.quaternion.setFromEuler(euler.current)
    }
    const onContextMenu = (e: Event) => e.preventDefault()
    const look = new THREE.Vector3()
    const onWheel = (e: WheelEvent) => {
      if (isTypingTarget(e.target)) return
      e.preventDefault()
      if (e.ctrlKey || e.metaKey) {
        const next = speedScale.current * (e.deltaY < 0 ? 1.12 : 1 / 1.12)
        speedScale.current = Math.min(10, Math.max(0.12, next))
        return
      }
      camera.getWorldDirection(look)
      const distance =
        baseSpeed.current *
        speedScale.current *
        0.22 *
        Math.sign(-e.deltaY || 0) *
        Math.min(3, Math.max(0.35, Math.abs(e.deltaY) / 100))
      if (distance !== 0) camera.position.addScaledVector(look, distance)
    }
    const onLockChange = () => {
      if (document.pointerLockElement === el) syncEuler()
    }

    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    el.addEventListener('pointerdown', onPointerDown)
    el.addEventListener('pointerup', endLook)
    el.addEventListener('pointercancel', endLook)
    el.addEventListener('pointermove', onPointerMove)
    el.addEventListener('contextmenu', onContextMenu)
    el.addEventListener('wheel', onWheel, { passive: false })
    document.addEventListener('pointerlockchange', onLockChange)

    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      el.removeEventListener('pointerdown', onPointerDown)
      el.removeEventListener('pointerup', endLook)
      el.removeEventListener('pointercancel', endLook)
      el.removeEventListener('pointermove', onPointerMove)
      el.removeEventListener('contextmenu', onContextMenu)
      el.removeEventListener('wheel', onWheel)
      document.removeEventListener('pointerlockchange', onLockChange)
      if (document.pointerLockElement === el) document.exitPointerLock()
    }
  }, [camera, gl])

  useFrame((_, delta) => {
    const dt = Math.min(delta, 0.05)
    const k = keys.current
    const cam = camera
    cam.up.copy(WORLD_UP)
    const f = forward.current
    const r = right.current

    cam.getWorldDirection(f)
    const lookDir = f.clone()

    if (!fly.current) {
      f.y = 0
      if (f.lengthSq() < 1e-8) {
        f.set(0, 0, -1).applyQuaternion(cam.quaternion)
        f.y = 0
      }
    }
    if (f.lengthSq() < 1e-8) return
    f.normalize()
    r.crossVectors(f, WORLD_UP).normalize()
    if (r.lengthSq() < 1e-8) {
      r.set(1, 0, 0).applyQuaternion(cam.quaternion)
      r.y = 0
      r.normalize()
    }

    const boost = k.has('ControlLeft') || k.has('ControlRight') ? 2.5 : 1
    const step = baseSpeed.current * speedScale.current * boost * dt

    if (fly.current) {
      if (k.has('KeyW')) cam.position.addScaledVector(lookDir, step)
      if (k.has('KeyS')) cam.position.addScaledVector(lookDir, -step)
      if (k.has('KeyA')) cam.position.addScaledVector(r, -step)
      if (k.has('KeyD')) cam.position.addScaledVector(r, step)
    } else {
      if (k.has('KeyW')) cam.position.addScaledVector(f, step)
      if (k.has('KeyS')) cam.position.addScaledVector(f, -step)
      if (k.has('KeyA')) cam.position.addScaledVector(r, -step)
      if (k.has('KeyD')) cam.position.addScaledVector(r, step)
    }
    if (k.has('Space') || k.has('KeyE')) cam.position.y += step
    if (k.has('ShiftLeft') || k.has('ShiftRight') || k.has('KeyQ')) cam.position.y -= step
  })

  return null
}

function PointCloud({
  cloud,
  objects,
  selected,
  pointObjectIndex,
  heightMin,
  heightMax,
  heightFilterOn,
  navMode,
  onSelectObject,
  highlightBoxes,
}: Props & { cloud: PlyCloud }) {
  const pointer = useRef<{ x: number; y: number; button: number; alt: boolean } | null>(null)
  const indexMap = useRef<Int32Array | null>(null)

  const geom = useMemo(() => {
    const g = new THREE.BufferGeometry()
    const n = cloud.count
    const pos = new Float32Array(n * 3)
    const col = new Float32Array(n * 3)
    const srcIndex = new Int32Array(n)
    let write = 0
    const selId = selected?.id ?? null
    const useIndex = Boolean(selId && pointObjectIndex && pointObjectIndex.length === n)
    const hb = highlightBoxes ?? []

    for (let i = 0; i < n; i++) {
      const x = cloud.positions[i * 3]
      const y = cloud.positions[i * 3 + 1]
      const z = cloud.positions[i * 3 + 2]
      if (heightFilterOn && (y < heightMin || y > heightMax)) continue

      pos[write * 3] = x
      pos[write * 3 + 1] = y
      pos[write * 3 + 2] = z
      srcIndex[write] = i

      let r = cloud.colors[i * 3]
      let gch = cloud.colors[i * 3 + 1]
      let b = cloud.colors[i * 3 + 2]

      if (hb.length) {
        let hit = false
        for (const bx of hb) {
          if (x >= bx.min[0] && x <= bx.max[0] && y >= bx.min[1] && y <= bx.max[1] && z >= bx.min[2] && z <= bx.max[2]) {
            hit = true
            break
          }
        }
        if (hit) {
          r = 0.95
          gch = 0.68
          b = 0.3
        } else {
          r *= 0.3
          gch *= 0.3
          b *= 0.3
        }
      } else if (useIndex && pointObjectIndex) {
        const oi = pointObjectIndex[i]
        const obj = oi >= 0 ? objects[oi] : null
        if (obj?.id === selId) {
          r = 0.35
          gch = 0.85
          b = 1.0
        } else {
          r *= 0.35
          gch *= 0.35
          b *= 0.35
        }
      } else if (selected?.aabb) {
        const { min, max } = selected.aabb
        const inside =
          x >= min[0] &&
          x <= max[0] &&
          y >= min[1] &&
          y <= max[1] &&
          z >= min[2] &&
          z <= max[2]
        if (inside) {
          r = 0.35
          gch = 0.85
          b = 1.0
        } else {
          r *= 0.35
          gch *= 0.35
          b *= 0.35
        }
      }

      col[write * 3] = r
      col[write * 3 + 1] = gch
      col[write * 3 + 2] = b
      write++
    }

    indexMap.current = srcIndex.subarray(0, write)
    g.setAttribute('position', new THREE.BufferAttribute(pos.subarray(0, write * 3), 3))
    g.setAttribute('color', new THREE.BufferAttribute(col.subarray(0, write * 3), 3))
    g.computeBoundingSphere()
    return g
  }, [cloud, objects, selected, pointObjectIndex, heightMin, heightMax, heightFilterOn, highlightBoxes])

  const onPointerDown = (e: ThreeEvent<PointerEvent>) => {
    if (e.button !== 0) return
    if (document.pointerLockElement) return
    pointer.current = {
      x: e.clientX,
      y: e.clientY,
      button: e.button,
      alt: e.altKey,
    }
  }

  const onPointerUp = (e: ThreeEvent<PointerEvent>) => {
    const start = pointer.current
    pointer.current = null
    if (!start || start.button !== 0) return
    if (e.button !== 0) return
    if (document.pointerLockElement) return
    const dx = e.clientX - start.x
    const dy = e.clientY - start.y
    const moved = dx * dx + dy * dy > CLICK_PX * CLICK_PX
    const alt = start.alt || e.altKey
    // LMB pan/look must not steal selects: click-without-drag or Alt+click only.
    if (moved && !alt) return
    void navMode
    if (!objects.length) return

    e.stopPropagation()
    const idx = e.index
    if (idx == null || idx < 0) return
    const map = indexMap.current
    const src = map ? map[idx] : idx
    const obj = objectAtPoint(cloud, objects, src, pointObjectIndex)
    onSelectObject(obj)
  }

  return (
    <points geometry={geom} onPointerDown={onPointerDown} onPointerUp={onPointerUp}>
      <pointsMaterial vertexColors size={0.035} sizeAttenuation depthWrite={false} />
    </points>
  )
}

function SelectionBox({ selected }: { selected: SegObject | null }) {
  if (!selected?.aabb) return null
  const { min, max } = selected.aabb
  const center = [
    (min[0] + max[0]) / 2,
    (min[1] + max[1]) / 2,
    (min[2] + max[2]) / 2,
  ] as [number, number, number]
  const size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]] as [
    number,
    number,
    number,
  ]
  return (
    <mesh position={center} raycast={() => null}>
      <boxGeometry args={size} />
      <meshBasicMaterial color="#7eb8c9" wireframe transparent opacity={0.85} />
    </mesh>
  )
}

function HighlightBoxes({ boxes, markers }: { boxes?: Box[]; markers?: number[][] }) {
  if (!boxes?.length && !markers?.length) return null
  return (
    <group>
      {(boxes ?? []).map((bx, k) => (
        <mesh
          key={`b${k}`}
          raycast={() => null}
          position={[(bx.min[0] + bx.max[0]) / 2, (bx.min[1] + bx.max[1]) / 2, (bx.min[2] + bx.max[2]) / 2]}
        >
          <boxGeometry
            args={[
              Math.max(bx.max[0] - bx.min[0], 0.02),
              Math.max(bx.max[1] - bx.min[1], 0.02),
              Math.max(bx.max[2] - bx.min[2], 0.02),
            ]}
          />
          <meshBasicMaterial color="#f2ad4c" wireframe transparent opacity={0.9} />
        </mesh>
      ))}
      {(markers ?? []).map((m, k) => (
        <mesh key={`m${k}`} position={[m[0], m[1], m[2]]} raycast={() => null}>
          <sphereGeometry args={[0.18, 10, 8]} />
          <meshBasicMaterial color="#f2ad4c" />
        </mesh>
      ))}
    </group>
  )
}

export function SceneViewer(props: Props) {
  return (
    <Canvas
      camera={{ fov: 60, position: [4, 2, 8], near: 0.01, far: 5000, up: [0, 1, 0] }}
      dpr={[1, 1.75]}
      gl={{ antialias: true, alpha: true }}
      onCreated={({ camera }) => {
        camera.up.set(0, 1, 0)
      }}
    >
      <color attach="background" args={['#0a1017']} />
      <ambientLight intensity={0.6} />
      {props.cloud ? (
        <>
          <PickThreshold cloud={props.cloud} />
          <PointCloud {...props} cloud={props.cloud} />
          <SelectionBox selected={props.selected} />
          <HighlightBoxes boxes={props.highlightBoxes} markers={props.highlightMarkers} />
          <FitCamera cloud={props.cloud} navMode={props.navMode} />
          {props.navMode === 'examine' ? (
            <ExamineControls cloud={props.cloud} />
          ) : (
            <WalkControls cloud={props.cloud} />
          )}
        </>
      ) : null}
    </Canvas>
  )
}

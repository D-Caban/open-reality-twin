import { useEffect, useMemo, useRef } from 'react'
import { Canvas, useFrame, useThree, type ThreeEvent } from '@react-three/fiber'
import * as THREE from 'three'
import type { PlyCloud } from '../lib/ply'
import type { SegObject } from '../lib/api'
import { objectAtPoint } from '../lib/pick'

type Props = {
  cloud: PlyCloud | null
  objects: SegObject[]
  selected: SegObject | null
  pointObjectIndex: Int32Array | null
  heightMin: number
  heightMax: number
  heightFilterOn: boolean
  onSelectObject: (obj: SegObject | null) => void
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

/** Place camera at eye height on the floor plane, looking horizontally into the scene. */
function FitCamera({ cloud }: { cloud: PlyCloud }) {
  const { camera } = useThree()
  useEffect(() => {
    const { size, center, floorY, radius } = sceneSize(cloud)
    const cam = camera as THREE.PerspectiveCamera
    cam.up.copy(WORLD_UP)
    cam.near = Math.max(radius / 2000, 0.01)
    cam.far = Math.max(radius * 80, 500)
    const eye = Math.min(Math.max(size.y * 0.12, 1.5), Math.max(size.y * 0.35, 1.6))
    // Start near the south side of the AABB, looking toward center
    const back = Math.max(size.z * 0.35, radius * 0.2)
    cam.position.set(center.x, floorY + eye, center.z + back)
    const target = new THREE.Vector3(center.x, floorY + eye, center.z)
    cam.lookAt(target)
    cam.updateProjectionMatrix()
  }, [camera, cloud])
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
 * Navisworks / Revit-style walk:
 * - Look: left-drag or right-drag (or L pointer-lock); no orbit pivot
 * - Move: WASD on floor plane from yaw; Space/E up, Shift/Q down
 * - F toggles fly (move along look direction, collision-free)
 */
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
  }, [cloud])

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
      if (e.code === 'KeyF' && !e.repeat) {
        fly.current = !fly.current
      }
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
      // Left or right button starts look-drag (Navisworks walk); click-select uses small move threshold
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
      // Ignore tiny jitter so a click can still select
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
      // Ctrl/Meta+wheel: adjust walk speed. Plain wheel: dolly along look (Navisworks zoom).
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

    // Walk: project onto floor plane. Fly: use full look direction for WASD.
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
  onSelectObject,
}: Props & { cloud: PlyCloud }) {
  const pointer = useRef<{ x: number; y: number; button: number } | null>(null)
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

      if (useIndex && pointObjectIndex) {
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
  }, [cloud, objects, selected, pointObjectIndex, heightMin, heightMax, heightFilterOn])

  const onPointerDown = (e: ThreeEvent<PointerEvent>) => {
    if (e.button !== 0) return
    if (document.pointerLockElement) return
    pointer.current = { x: e.clientX, y: e.clientY, button: e.button }
  }

  const onPointerUp = (e: ThreeEvent<PointerEvent>) => {
    const start = pointer.current
    pointer.current = null
    if (!start || start.button !== 0) return
    if (e.button !== 0) return
    if (document.pointerLockElement) return
    const dx = e.clientX - start.x
    const dy = e.clientY - start.y
    // Only select on a true click — look-drags move more than this
    if (dx * dx + dy * dy > CLICK_PX * CLICK_PX) return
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
          <FitCamera cloud={props.cloud} />
          <WalkControls cloud={props.cloud} />
        </>
      ) : null}
    </Canvas>
  )
}

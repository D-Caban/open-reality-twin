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

const CLICK_PX = 6
const LOOK_SENS = 0.0022
const WORLD_UP = new THREE.Vector3(0, 1, 0)

function sceneRadius(cloud: PlyCloud): number {
  const { min, max } = cloud.bbox
  const size = new THREE.Vector3(max[0] - min[0], max[1] - min[1], max[2] - min[2])
  return Math.max(size.length() * 0.6, 1)
}

function FitCamera({ cloud }: { cloud: PlyCloud }) {
  const { camera } = useThree()
  useEffect(() => {
    const { min, max } = cloud.bbox
    const center = new THREE.Vector3(
      (min[0] + max[0]) / 2,
      (min[1] + max[1]) / 2,
      (min[2] + max[2]) / 2,
    )
    const radius = sceneRadius(cloud)
    const cam = camera as THREE.PerspectiveCamera
    cam.near = Math.max(radius / 1000, 0.01)
    cam.far = radius * 50
    cam.position.set(center.x + radius * 0.35, center.y + radius * 0.25, center.z + radius * 0.55)
    cam.lookAt(center)
    cam.updateProjectionMatrix()
  }, [camera, cloud])
  return null
}

function PickThreshold({ cloud }: { cloud: PlyCloud }) {
  const { raycaster } = useThree()
  useEffect(() => {
    const { min, max } = cloud.bbox
    const diag = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2])
    raycaster.params.Points = { threshold: Math.max(diag * 0.01, 0.05) }
  }, [cloud, raycaster])
  return null
}

/** WASD + mouse-look FPS nav; ground-relative forward; does not capture left-click select. */
function GameNavControls({ cloud }: { cloud: PlyCloud }) {
  const { camera, gl } = useThree()
  const keys = useRef(new Set<string>())
  const rightLook = useRef(false)
  const euler = useRef(new THREE.Euler(0, 0, 0, 'YXZ'))
  const forward = useRef(new THREE.Vector3())
  const right = useRef(new THREE.Vector3())
  const baseSpeed = useRef(sceneRadius(cloud) * 0.55)
  const speedScale = useRef(1)

  useEffect(() => {
    baseSpeed.current = sceneRadius(cloud) * 0.55
  }, [cloud])

  useEffect(() => {
    const el = gl.domElement
    el.style.touchAction = 'none'
    el.tabIndex = 0

    const isTypingTarget = (t: EventTarget | null) =>
      t instanceof HTMLInputElement ||
      t instanceof HTMLTextAreaElement ||
      t instanceof HTMLSelectElement ||
      (t instanceof HTMLElement && t.isContentEditable)

    const onKeyDown = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target)) return
      keys.current.add(e.code)
      if (e.code === 'Space') e.preventDefault()
      if (e.code === 'KeyL') {
        if (document.pointerLockElement === el) document.exitPointerLock()
        else void el.requestPointerLock()
      }
    }
    const onKeyUp = (e: KeyboardEvent) => {
      keys.current.delete(e.code)
    }

    const onPointerDown = (e: PointerEvent) => {
      if (e.button === 2) {
        rightLook.current = true
        el.focus()
        try {
          el.setPointerCapture(e.pointerId)
        } catch {
          /* ignore */
        }
      }
    }
    const endRightLook = (e: PointerEvent) => {
      if (e.button === 2 || rightLook.current) {
        rightLook.current = false
        try {
          el.releasePointerCapture(e.pointerId)
        } catch {
          /* ignore */
        }
      }
    }
    const onPointerMove = (e: PointerEvent) => {
      const locked = document.pointerLockElement === el
      if (!rightLook.current && !locked) return
      euler.current.setFromQuaternion(camera.quaternion)
      euler.current.y -= e.movementX * LOOK_SENS
      euler.current.x -= e.movementY * LOOK_SENS
      const lim = Math.PI / 2 - 0.02
      euler.current.x = Math.max(-lim, Math.min(lim, euler.current.x))
      camera.quaternion.setFromEuler(euler.current)
    }
    const onContextMenu = (e: Event) => e.preventDefault()
    const onWheel = (e: WheelEvent) => {
      if (isTypingTarget(e.target)) return
      e.preventDefault()
      const next = speedScale.current * (e.deltaY < 0 ? 1.12 : 1 / 1.12)
      speedScale.current = Math.min(8, Math.max(0.15, next))
    }

    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    el.addEventListener('pointerdown', onPointerDown)
    el.addEventListener('pointerup', endRightLook)
    el.addEventListener('pointercancel', endRightLook)
    el.addEventListener('pointermove', onPointerMove)
    el.addEventListener('contextmenu', onContextMenu)
    el.addEventListener('wheel', onWheel, { passive: false })

    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      el.removeEventListener('pointerdown', onPointerDown)
      el.removeEventListener('pointerup', endRightLook)
      el.removeEventListener('pointercancel', endRightLook)
      el.removeEventListener('pointermove', onPointerMove)
      el.removeEventListener('contextmenu', onContextMenu)
      el.removeEventListener('wheel', onWheel)
      if (document.pointerLockElement === el) document.exitPointerLock()
    }
  }, [camera, gl])

  useFrame((_, delta) => {
    const dt = Math.min(delta, 0.05)
    const k = keys.current
    const cam = camera
    const f = forward.current
    const r = right.current

    cam.getWorldDirection(f)
    f.y = 0
    if (f.lengthSq() < 1e-8) {
      // Looking straight up/down — derive yaw from camera axes
      f.set(0, 0, -1).applyQuaternion(cam.quaternion)
      f.y = 0
    }
    if (f.lengthSq() < 1e-8) return
    f.normalize()
    r.crossVectors(f, WORLD_UP).normalize()

    const boost = k.has('ControlLeft') || k.has('ControlRight') ? 2.4 : 1
    const step = baseSpeed.current * speedScale.current * boost * dt

    if (k.has('KeyW')) cam.position.addScaledVector(f, step)
    if (k.has('KeyS')) cam.position.addScaledVector(f, -step)
    if (k.has('KeyA')) cam.position.addScaledVector(r, -step)
    if (k.has('KeyD')) cam.position.addScaledVector(r, step)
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
    // Left button only — right-drag is for look; middle is unused here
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
      camera={{ fov: 55, position: [4, 3, 4], near: 0.01, far: 5000 }}
      dpr={[1, 1.75]}
      gl={{ antialias: true, alpha: true }}
    >
      <color attach="background" args={['#0a1017']} />
      <ambientLight intensity={0.6} />
      {props.cloud ? (
        <>
          <PickThreshold cloud={props.cloud} />
          <PointCloud {...props} cloud={props.cloud} />
          <SelectionBox selected={props.selected} />
          <FitCamera cloud={props.cloud} />
          <GameNavControls cloud={props.cloud} />
        </>
      ) : null}
    </Canvas>
  )
}

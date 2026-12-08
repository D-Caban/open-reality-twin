/**
 * Draws the warehouse operations simulation (OpsSim) in the 3-D view: the yard and its road, trucks with
 * trailers arriving, backing onto the dock doors and leaving, roll-up dock doors and dock lights, a forklift fleet
 * carrying pallets along the aisles and lifting them to the beam levels, pallets appearing in the racks, and each
 * forklift's route. Built in the scene frame (metres, Z up) under one group placed with `toWorld`.
 */
import { useEffect, useMemo, useRef, type MutableRefObject } from 'react'
import { useFrame, useThree } from '@react-three/fiber'
import * as THREE from 'three'
import { dayOf, forkliftPose, simFilled, TRAILER, truckPose, ROAD_Y, type OpsPlan } from './OpsSim'

export type SimClock = { t: number; wall: number; rate: number }

const CAB_COLOURS = ['#1f5fbf', '#c0392b', '#2e8b57', '#e67e22', '#5d6d7e', '#8e44ad']
const TRUCK_POOL = 8 // per 4 dock doors

function box(w: number, d: number, h: number, mat: THREE.Material, x = 0, y = 0, z = 0): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, d, h), mat)
  m.position.set(x, y, z)
  m.castShadow = true
  m.receiveShadow = true
  return m
}
function wheel(r: number, w: number, mat: THREE.Material, x: number, y: number): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.CylinderGeometry(r, r, w, 16), mat)
  m.position.set(x, y, r)
  m.castShadow = true
  return m
}

const mats = {
  trailer: new THREE.MeshStandardMaterial({ color: '#eceff1', roughness: 0.6, metalness: 0.15 }),
  stripe: new THREE.MeshStandardMaterial({ color: '#4aa3ff', roughness: 0.5 }),
  tyre: new THREE.MeshStandardMaterial({ color: '#1c1c1c', roughness: 0.9 }),
  glass: new THREE.MeshStandardMaterial({ color: '#203040', roughness: 0.15, metalness: 0.6 }),
  steel: new THREE.MeshStandardMaterial({ color: '#3a3f45', roughness: 0.5, metalness: 0.6 }),
  fork: new THREE.MeshStandardMaterial({ color: '#2b2b2b', roughness: 0.4, metalness: 0.7 }),
  forklift: new THREE.MeshStandardMaterial({ color: '#f2b705', roughness: 0.45, metalness: 0.2 }),
  counter: new THREE.MeshStandardMaterial({ color: '#2f3237', roughness: 0.6 }),
  pallet: new THREE.MeshStandardMaterial({ color: '#a07850', roughness: 0.9 }),
  load: new THREE.MeshStandardMaterial({ color: '#c9a36b', roughness: 0.85 }),
  door: new THREE.MeshStandardMaterial({ color: '#9aa4ae', roughness: 0.5, metalness: 0.4 }),
  bumper: new THREE.MeshStandardMaterial({ color: '#111', roughness: 0.9 }),
  asphalt: new THREE.MeshStandardMaterial({ color: '#55595e', roughness: 0.95 }),
  paint: new THREE.MeshBasicMaterial({ color: '#f5f5f5' }),
  yellowPaint: new THREE.MeshBasicMaterial({ color: '#f2c230' }),
}

/** truck: origin at the trailer's rear centre on the ground; +X points to the cab */
function makeTruck(): { group: THREE.Group; cab: THREE.MeshStandardMaterial } {
  const g = new THREE.Group()
  const L = TRAILER.length, W = TRAILER.width
  g.add(box(L, W, TRAILER.height - 1.2, mats.trailer, L / 2, 0, 1.2 + (TRAILER.height - 1.2) / 2))
  g.add(box(L - 0.4, 0.02, 0.35, mats.stripe, L / 2, W / 2 + 0.01, 2.2))
  g.add(box(L - 0.4, 0.02, 0.35, mats.stripe, L / 2, -W / 2 - 0.01, 2.2))
  g.add(box(L, W - 0.3, 0.25, mats.steel, L / 2, 0, 1.05))
  for (const x of [1.4, 2.7]) for (const y of [-0.85, 0.85]) g.add(wheel(0.5, 0.55, mats.tyre, x, y))
  g.add(box(0.15, 1.6, 1.0, mats.steel, L - 1.0, 0, 0.6)) // landing gear
  const cab = new THREE.MeshStandardMaterial({ color: CAB_COLOURS[0], roughness: 0.35, metalness: 0.4 })
  g.add(box(2.4, 2.45, 2.6, cab, L + 2.0, 0, 1.0 + 1.3))
  g.add(box(1.4, 2.3, 1.3, cab, L + 3.8, 0, 1.25))
  g.add(box(0.05, 2.1, 1.0, mats.glass, L + 3.23, 0, 2.85))
  g.add(box(4.6, 1.0, 0.3, mats.steel, L + 1.8, 0, 0.9)) // frame
  for (const x of [L - 0.6, L + 0.6, L + 3.6]) for (const y of [-0.9, 0.9]) g.add(wheel(0.5, 0.5, mats.tyre, x, y))
  g.visible = false
  return { group: g, cab }
}

/** forklift: origin at the centre of the body on the ground; +X points to the forks */
function makeForklift(): { group: THREE.Group; carriage: THREE.Group; load: THREE.Group } {
  const g = new THREE.Group()
  g.add(box(1.9, 1.1, 0.75, mats.forklift, 0, 0, 0.62))
  g.add(box(0.55, 1.1, 0.75, mats.counter, -0.85, 0, 0.75))
  g.add(box(0.5, 0.6, 0.5, mats.counter, -0.15, 0, 1.25)) // seat
  for (const [x, y] of [[0.55, 0.5], [0.55, -0.5], [-0.55, 0.5], [-0.55, -0.5]]) g.add(box(0.06, 0.06, 1.25, mats.steel, x, y, 1.6))
  g.add(box(1.2, 1.1, 0.05, mats.steel, 0, 0, 2.22))
  for (const [x, y, r] of [[0.6, 0.45, 0.32], [0.6, -0.45, 0.32], [-0.6, 0.45, 0.26], [-0.6, -0.45, 0.26]]) g.add(wheel(r, 0.22, mats.tyre, x, y))
  g.add(box(0.1, 0.1, 2.4, mats.steel, 1.02, 0.38, 1.3))
  g.add(box(0.1, 0.1, 2.4, mats.steel, 1.02, -0.38, 1.3))
  const carriage = new THREE.Group()
  carriage.add(box(0.08, 0.95, 0.6, mats.fork, 1.12, 0, 0.3))
  carriage.add(box(1.1, 0.12, 0.05, mats.fork, 1.68, 0.3, 0.02))
  carriage.add(box(1.1, 0.12, 0.05, mats.fork, 1.68, -0.3, 0.02))
  const load = new THREE.Group()
  load.add(box(1.2, 1.0, 0.14, mats.pallet, 1.75, 0, 0.11))
  load.add(box(1.1, 0.95, 1.0, mats.load, 1.75, 0, 0.68))
  carriage.add(load)
  g.add(carriage)
  return { group: g, carriage, load }
}

export function OpsLayer({ plan, planKey, clock, toWorld, routes }: {
  plan: OpsPlan
  planKey: string
  clock: MutableRefObject<SimClock>
  toWorld: THREE.Matrix4
  routes: boolean
}) {
  const { invalidate } = useThree()
  const root = useMemo(() => new THREE.Group(), [])
  const built = useMemo(() => {
    const g = new THREE.Group()
    g.name = 'operations-sim'
    const out = plan.doors[0].out
    const xs = plan.doors.map((d) => d.x)
    const x0 = Math.min(...xs) - 120, x1 = Math.max(...xs) + 130
    // yard: apron in front of the dock and the road the trucks use
    const yardDepth = Math.abs(ROAD_Y) + 9
    const yard = new THREE.Mesh(new THREE.PlaneGeometry(x1 - x0, yardDepth), mats.asphalt)
    yard.position.set((x0 + x1) / 2, plan.doors[0].y + out * (yardDepth / 2 + 0.2), 0.01)
    yard.receiveShadow = true
    g.add(yard)
    for (let x = x0 + 2; x < x1; x += 6) g.add(box(3, 0.15, 0.01, mats.paint, x, plan.doors[0].y + out * (Math.abs(ROAD_Y) + 3.2), 0.02))
    const doors: { panel: THREE.Mesh; light: THREE.Mesh; d: (typeof plan.doors)[number] }[] = []
    for (const d of plan.doors) {
      // dock stall lines, bumpers, roll-up door, dock light
      for (const s of [-1, 1]) g.add(box(0.15, 22, 0.01, mats.yellowPaint, d.x + s * 2.0, d.y + out * 11.5, 0.02))
      for (const s of [-1, 1]) g.add(box(0.25, 0.2, 0.45, mats.bumper, d.x + s * 0.9, d.y + out * 0.1, 1.05))
      const panel = box(d.width, 0.08, d.height, mats.door, d.x, d.y, d.height / 2)
      g.add(panel)
      const light = new THREE.Mesh(new THREE.SphereGeometry(0.18, 16, 12), new THREE.MeshBasicMaterial({ color: '#2fbf71' }))
      light.position.set(d.x + d.width / 2 + 0.5, d.y + out * 0.15, d.height + 0.3)
      g.add(light)
      doors.push({ panel, light, d })
    }
    const trucks = Array.from({ length: Math.min(48, Math.max(TRUCK_POOL, Math.ceil(plan.doors.length / 4) * TRUCK_POOL)) }, () => makeTruck())
    trucks.forEach((t) => g.add(t.group))
    const lifts = Array.from({ length: plan.forklifts }, () => makeForklift())
    lifts.forEach((l) => g.add(l.group))
    // pallets the simulation has put in the racks, and pallets waiting on the dock
    const maxPal = plan.slots.length + plan.doors.length * 4
    const palletIM = new THREE.InstancedMesh(new THREE.BoxGeometry(1.2, 1.0, 0.14), mats.pallet, maxPal)
    const loadIM = new THREE.InstancedMesh(new THREE.BoxGeometry(1.1, 0.95, 1.0), mats.load, maxPal)
    for (const im of [palletIM, loadIM]) { im.castShadow = true; im.receiveShadow = true; im.count = 0; im.frustumCulled = false; g.add(im) }
    const tint = new THREE.Color()
    for (let i = 0; i < maxPal; i++) loadIM.setColorAt(i, tint.setHSL(0.09 + ((i * 37) % 10) * 0.004, 0.42, 0.45 + ((i * 53) % 10) * 0.012))
    // forklift routes
    const routeLines = lifts.map(() => {
      const geo = new THREE.BufferGeometry()
      geo.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(3 * 64), 3))
      const line = new THREE.Line(geo, new THREE.LineDashedMaterial({ color: '#4ad8ff', dashSize: 0.6, gapSize: 0.35, transparent: true, opacity: 0.85 }))
      line.frustumCulled = false
      g.add(line)
      return line
    })
    return { g, doors, trucks, lifts, palletIM, loadIM, routeLines }
  }, [plan])

  useEffect(() => {
    root.matrixAutoUpdate = false
    root.matrix.copy(toWorld)
    root.updateMatrixWorld(true)
    root.add(built.g)
    return () => { root.remove(built.g) }
  }, [root, built, toWorld])

  const scratch = useRef({ m: new THREE.Matrix4(), q: new THREE.Quaternion(), p: new THREE.Vector3(), s: new THREE.Vector3(1, 1, 1), z: new THREE.Vector3(0, 0, 1) })

  useFrame(() => {
    const c = clock.current
    const t = c.t + (performance.now() - c.wall) * c.rate
    const day = dayOf(plan, t, planKey)
    const { m, q, p, s, z } = scratch.current
    // trucks
    const visible = day.trucks.map((tr) => ({ tr, pose: truckPose(plan, tr, t) })).filter((x) => x.pose.visible)
    const dockedDoors = new Set(visible.filter((v) => v.pose.docked).map((v) => v.tr.door))
    built.trucks.forEach((tk, i) => {
      const v = visible[i]
      tk.group.visible = !!v
      if (!v) return
      tk.group.position.set(v.pose.x, v.pose.y, 0)
      tk.group.rotation.set(0, 0, v.pose.h)
      tk.cab.color.set(CAB_COLOURS[v.pose.colour % CAB_COLOURS.length])
    })
    // dock doors open while a truck is at them; the light turns red
    for (const d of built.doors) {
      const busy = dockedDoors.has(plan.doors.indexOf(d.d))
      const target = busy ? 0.12 : 1
      const sz = d.panel.scale.z + (target - d.panel.scale.z) * 0.12
      d.panel.scale.z = sz
      d.panel.position.z = d.d.height - (d.d.height * sz) / 2
      ;(d.light.material as THREE.MeshBasicMaterial).color.set(busy ? '#e5484d' : '#2fbf71')
    }
    // forklifts
    built.lifts.forEach((lf, f) => {
      const pose = forkliftPose(plan, day, f, t)
      lf.group.position.set(pose.x, pose.y, 0)
      lf.group.rotation.set(0, 0, pose.h - 0) // +X is the fork end
      lf.carriage.position.z = Math.max(0, pose.z - 0.1)
      lf.load.visible = pose.load
      const line = built.routeLines[f]
      line.visible = routes && !!pose.task
      if (line.visible && pose.task) {
        const ks = pose.task.keys.filter((k) => k.t >= t)
        const arr = (line.geometry.getAttribute('position') as THREE.BufferAttribute).array as Float32Array
        let n = 0
        arr[n++] = pose.x; arr[n++] = pose.y; arr[n++] = 0.06
        for (const k of ks) { if (n >= arr.length) break; arr[n++] = k.x; arr[n++] = k.y; arr[n++] = 0.06 }
        line.geometry.setDrawRange(0, n / 3)
        line.geometry.getAttribute('position').needsUpdate = true
        line.computeLineDistances()
      }
    })
    // pallets: in the racks where the simulation put them, and on the dock by doors being worked
    let k = 0
    for (const si of simFilled(day, t)) {
      const sl = plan.slots[si]
      p.set(sl.x, sl.y, sl.z - 0.53); m.compose(p, q.setFromAxisAngle(z, 0), s); built.palletIM.setMatrixAt(k, m)
      p.z += 0.57; m.compose(p, q, s); built.loadIM.setMatrixAt(k, m)
      k++
    }
    for (const v of visible) {
      if (!v.pose.docked) continue
      const d = plan.doors[v.tr.door]
      const n = Math.round((v.tr.kind === 'inbound' ? v.pose.loadFrac : 1 - v.pose.loadFrac) * 4)
      for (let i = 0; i < n; i++) {
        p.set(d.x - 1.5 + (i % 2) * 3, d.y - d.out * (3.4 + Math.floor(i / 2) * 1.3), 0.08)
        m.compose(p, q.setFromAxisAngle(z, 0), s); built.palletIM.setMatrixAt(k, m)
        p.z += 0.57; m.compose(p, q, s); built.loadIM.setMatrixAt(k, m)
        k++
      }
    }
    built.palletIM.count = k
    built.loadIM.count = k
    built.palletIM.instanceMatrix.needsUpdate = true
    built.loadIM.instanceMatrix.needsUpdate = true
    if (c.rate > 0) invalidate()
  })

  return <primitive object={root} />
}

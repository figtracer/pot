// The rigid-body world for the coins and the pot shards, built on Rapier.

import RAPIER from '@dimforge/rapier3d-compat'
import * as THREE from 'three/webgpu'
import type { Body, CreatePhysics, Physics, Shard, Vessel } from './types'

/** Coin size, shared with coins.ts so the look and the collider agree. */
export const COIN_RADIUS = 0.16
export const COIN_THICKNESS = 0.03

const COIN_ROUND = 0.004
const COIN_DAMPING = 0.35
const GRAVITY = -20
const STEP = 1 / 120
const MAX_STEPS = 4
const WALL_SEGMENTS = 16
const WALL_THICKNESS = 0.3
// The walls reach above the rim, so a bouncing coin falls back into the pot.
const WALL_EXTRA = 0.5

type Vec = { x: number; y: number; z: number }
type Quat = { x: number; y: number; z: number; w: number }

/** What coins.ts needs on top of the contract. */
export interface PotPhysics extends Physics {
  /** True while the pot's walls are in the world. */
  readonly hasContainer: boolean
  /** Adds a coin body. Velocities are optional. */
  addCoin(position: Vec, quaternion: Quat, linvel?: Vec, angvel?: Vec): Body
  /** Copies a body's transform. Returns false when the body sleeps or is gone. */
  read(body: Body, position: THREE.Vector3, quaternion: THREE.Quaternion): boolean
  /** Changes a body's velocity by `dv` and its spin by `dw`, and wakes it. */
  kick(body: Body, dv: Vec, dw: Vec): void
  /** Runs the world ahead without drawing, until every body rests or `seconds` pass. */
  settle(seconds: number): void
}

type Entry = { body: RAPIER.RigidBody; mesh: THREE.Mesh | null; coin: boolean }

const worlds = new WeakSet<Physics>()

/** Narrows the contract type to the concrete world made by `createPhysics`. */
export function asPotPhysics(physics: Physics): PotPhysics {
  if (!worlds.has(physics)) throw new Error('coins need the world from createPhysics')
  return physics as PotPhysics
}

let ready: Promise<void> | null = null

export const createPhysics: CreatePhysics = async () => {
  ready ??= RAPIER.init()
  await ready

  const world = new RAPIER.World({ x: 0, y: GRAVITY, z: 0 })
  world.timestep = STEP

  const ground = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, -0.5, 0))
  world.createCollider(
    RAPIER.ColliderDesc.cuboid(60, 0.5, 60).setFriction(0.8).setRestitution(0.1),
    ground,
  )

  const entries = new Map<number, Entry>()
  let nextId = 1
  let container: RAPIER.RigidBody | null = null
  let accumulator = 0
  let disposed = false

  const add = (body: RAPIER.RigidBody, mesh: THREE.Mesh | null): Body => {
    const id = nextId++
    entries.set(id, { body, mesh, coin: mesh === null })
    return { id }
  }

  const wakeAll = () => {
    for (const { body } of entries.values()) body.wakeUp()
  }

  const writeMeshes = () => {
    for (const { body, mesh } of entries.values()) {
      if (!mesh || body.isSleeping()) continue
      const t = body.translation()
      const r = body.rotation()
      mesh.position.set(t.x, t.y, t.z)
      mesh.quaternion.set(r.x, r.y, r.z, r.w)
    }
  }

  // A coin on its edge can roll a long way, so coins near the bench get more drag.
  const slowRollers = () => {
    for (const { body, coin } of entries.values()) {
      if (!coin || body.isSleeping()) continue
      body.setLinearDamping(body.translation().y < COIN_RADIUS + 0.05 ? 1.6 : COIN_DAMPING)
    }
  }

  const physics: PotPhysics = {
    get hasContainer() {
      return container !== null
    },

    setContainer(cavity: Vessel['cavity'] | null) {
      if (container) {
        world.removeRigidBody(container)
        container = null
        wakeAll()
      }
      if (!cavity) return
      const { radius, floorY, height } = cavity
      container = world.createRigidBody(RAPIER.RigidBodyDesc.fixed())
      const floor = RAPIER.ColliderDesc.cylinder(0.1, radius + WALL_THICKNESS)
        .setTranslation(0, floorY - 0.1, 0)
        .setFriction(0.7)
        .setRestitution(0.05)
      world.createCollider(floor, container)
      const wallHeight = height + WALL_EXTRA
      // Each flat segment touches the cavity circle at its middle, and they overlap at the ends.
      const halfWidth = (radius + WALL_THICKNESS) * Math.tan(Math.PI / WALL_SEGMENTS) * 1.05
      const up = new THREE.Vector3(0, 1, 0)
      const turn = new THREE.Quaternion()
      for (let i = 0; i < WALL_SEGMENTS; i++) {
        const angle = (i / WALL_SEGMENTS) * Math.PI * 2
        const middle = radius + WALL_THICKNESS / 2
        turn.setFromAxisAngle(up, -angle)
        const wall = RAPIER.ColliderDesc.cuboid(WALL_THICKNESS / 2, wallHeight / 2, halfWidth)
          .setTranslation(
            Math.cos(angle) * middle,
            floorY + wallHeight / 2,
            Math.sin(angle) * middle,
          )
          .setRotation(turn)
          .setFriction(0.5)
          .setRestitution(0.05)
        world.createCollider(wall, container)
      }
    },

    addShard(shard: Shard) {
      const { mesh, hull } = shard
      const s = mesh.scale
      const points = new Float32Array(hull.length)
      for (let i = 0; i < hull.length; i += 3) {
        points[i] = hull[i]! * s.x
        points[i + 1] = hull[i + 1]! * s.y
        points[i + 2] = hull[i + 2]! * s.z
      }
      const body = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(mesh.position.x, mesh.position.y, mesh.position.z)
          .setRotation(mesh.quaternion)
          .setLinearDamping(0.15)
          .setAngularDamping(0.6),
      )
      // A flat or tiny set of points has no hull, so a small ball stands in for it.
      const shape = RAPIER.ColliderDesc.convexHull(points) ?? RAPIER.ColliderDesc.ball(0.08)
      world.createCollider(shape.setDensity(2.4).setFriction(0.75).setRestitution(0.12), body)
      return add(body, mesh)
    },

    addCoin(position, quaternion, linvel, angvel) {
      const desc = RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(position.x, position.y, position.z)
        .setRotation(quaternion)
        .setLinearDamping(COIN_DAMPING)
        .setAngularDamping(1.5)
      if (linvel) desc.setLinvel(linvel.x, linvel.y, linvel.z)
      if (angvel) desc.setAngvel(angvel)
      const body = world.createRigidBody(desc)
      // A cylinder with a slightly round edge rests in a heap with far less jitter.
      const shape = RAPIER.ColliderDesc.roundCylinder(
        COIN_THICKNESS / 2 - COIN_ROUND,
        COIN_RADIUS - COIN_ROUND,
        COIN_ROUND,
      )
        .setDensity(8)
        .setFriction(0.45)
        .setRestitution(0.18)
      world.createCollider(shape, body)
      return add(body, null)
    },

    read(handle, position, quaternion) {
      const entry = entries.get(handle.id)
      if (!entry) return false
      const t = entry.body.translation()
      const r = entry.body.rotation()
      position.set(t.x, t.y, t.z)
      quaternion.set(r.x, r.y, r.z, r.w)
      return !entry.body.isSleeping()
    },

    kick(handle, dv, dw) {
      const entry = entries.get(handle.id)
      if (!entry) return
      const { body } = entry
      const v = body.linvel()
      const w = body.angvel()
      body.setLinvel({ x: v.x + dv.x, y: v.y + dv.y, z: v.z + dv.z }, true)
      body.setAngvel({ x: w.x + dw.x, y: w.y + dw.y, z: w.z + dw.z }, true)
    },

    remove(handle: Body) {
      const entry = entries.get(handle.id)
      if (!entry) return
      entries.delete(handle.id)
      world.removeRigidBody(entry.body)
    },

    explode(origin: THREE.Vector3, strength: number) {
      for (const { body } of entries.values()) {
        const t = body.translation()
        let x = t.x - origin.x
        let z = t.z - origin.z
        const flat = Math.hypot(x, z)
        if (flat < 0.05) {
          const angle = Math.random() * Math.PI * 2
          x = Math.cos(angle)
          z = Math.sin(angle)
        } else {
          x /= flat
          z /= flat
        }
        // Pieces close to the blast leave faster than pieces far from it.
        const distance = Math.hypot(flat, t.y - origin.y)
        const speed = (strength * (2.6 + Math.random() * 2.2)) / (1 + distance * 0.35)
        const lift = 0.35 + Math.random() * 0.75
        const v = body.linvel()
        body.setLinvel({ x: v.x + x * speed, y: v.y + lift * speed, z: v.z + z * speed }, true)
        const spin = strength * 9
        body.setAngvel(
          {
            x: (Math.random() - 0.5) * spin,
            y: (Math.random() - 0.5) * spin,
            z: (Math.random() - 0.5) * spin,
          },
          true,
        )
      }
    },

    step(dt: number) {
      if (disposed) return
      accumulator = Math.min(accumulator + dt, STEP * MAX_STEPS)
      let stepped = false
      if (accumulator >= STEP) slowRollers()
      while (accumulator >= STEP) {
        world.step()
        accumulator -= STEP
        stepped = true
      }
      if (stepped) writeMeshes()
    },

    settle(seconds: number) {
      const steps = Math.ceil(seconds / STEP)
      for (let i = 0; i < steps; i++) {
        world.step()
        if (i % 12 !== 11) continue
        // Rapier waits two seconds before a body sleeps; slow enough is good enough here.
        let moving = false
        for (const { body } of entries.values()) {
          if (body.isSleeping()) continue
          const v = body.linvel()
          const w = body.angvel()
          if (Math.hypot(v.x, v.y, v.z) > 0.04 || Math.hypot(w.x, w.y, w.z) > 0.25) {
            moving = true
            break
          }
        }
        if (!moving) break
      }
      writeMeshes()
    },

    dispose() {
      if (disposed) return
      disposed = true
      entries.clear()
      container = null
      world.free()
    },
  }

  worlds.add(physics)
  return physics
}

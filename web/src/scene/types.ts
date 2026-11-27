// The contract between the parts of the 3D scene. Each part lives in its own
// file and talks to the others only through these types.
//
// World: Y is up, the floor is the plane y = 0, units are roughly decimetres
// of a real piggy bank. The pot stands on the floor at the origin, fits in a
// cylinder of radius 1.1 and is about 1.7 high. The camera looks at it from +Z.

import type * as THREE from 'three/webgpu'

/** What every part receives from the stage. */
export type Ctx = {
  renderer: THREE.WebGPURenderer
  scene: THREE.Scene
  camera: THREE.PerspectiveCamera
  /** `low` on phones and on the WebGL2 fallback: fewer coins, no heavy effects. */
  quality: 'high' | 'low'
}

/** stage.ts: the renderer, camera, light, floor, post-processing and frame loop. */
export interface Stage {
  ctx: Ctx
  /** Calls `fn` every frame with the step in seconds (capped) and the time. */
  onFrame(fn: (dt: number, now: number) => void): () => void
  /** Shakes the camera; `strength` 0 to 1 decays by itself. */
  shake(strength: number): void
  /** Moves the camera rig: `idle` orbits slowly, `tense` leans in, `wide` pulls back for a shatter. */
  frame(mode: 'idle' | 'tense' | 'wide'): void
  /**
   * Shifts the pot on screen by fractions of the canvas (x right, y up), so
   * panels can sit beside it. Eased, and safe to call on every resize.
   */
  offset(x: number, y: number): void
  /** A short pulse of light at a point, such as a hit or a gold seam closing. */
  flash(at: THREE.Vector3, color: THREE.ColorRepresentation, strength: number): void
  /** The world point under a pointer event on the canvas, on the pot's bounds, or null. */
  pick(event: PointerEvent): THREE.Vector3 | null
  dispose(): void
}

export type CreateStage = (canvas: HTMLCanvasElement) => Promise<Stage>

/** One piece of the broken pot. */
export type Shard = {
  mesh: THREE.Mesh
  /** Points of the shard's convex hull in the mesh's local space, xyz triples. */
  hull: Float32Array
  /** Where the mesh sits when the pot is whole (its rest transform). */
  rest: { position: THREE.Vector3; quaternion: THREE.Quaternion }
}

/** vessel.ts: the ceramic pot, its cracks, its shards and its repair. */
export interface Vessel {
  /** Holds the whole pot and, when broken, the shards. Added to the scene by the vessel. */
  group: THREE.Group
  /** The hollow inside, for the coins: a vertical cylinder from `floorY` up. */
  cavity: { radius: number; floorY: number; height: number }
  /**
   * The centre of the pot's open mouth, just above the rim, in world space.
   * Coins drop in from here. The pot is open so the pile of coins can be seen.
   */
  slot: THREE.Vector3
  /**
   * How close the pot is to breaking, 0 to 1. Cracks spread from `from` (world
   * space, default the front) as the level rises. A lower level fades the
   * cracks beyond it, as when a proposal is cancelled.
   */
  setCracks(level: number, from?: THREE.Vector3): void
  /** A knock: the pot squashes and wobbles. `strength` 0 to 1. */
  hit(at: THREE.Vector3, strength: number): void
  /**
   * Breaks the pot. The whole mesh hides and the shards show at their rest
   * transforms. The caller hands them to physics; until `reassemble` the
   * vessel does not move them.
   */
  shatter(): Shard[]
  /**
   * Repairs the pot. The caller must have removed the shards from physics.
   * Shards fly back to rest over `seconds`, the seams close with molten gold,
   * and the whole pot returns with one more gold seam than before (kintsugi).
   */
  reassemble(seconds: number): Promise<void>
  /** Sets the glaze: `body` for the pot, `band` for the dipped foot and the lining. Eased. */
  setColor(body: THREE.ColorRepresentation, band: THREE.ColorRepresentation): void
  /** How many repairs the pot shows as gold seams. Set once at load for an old pot. */
  setRepairs(count: number): void
  readonly broken: boolean
  update(dt: number, now: number): void
  dispose(): void
}

export type CreateVessel = (ctx: Ctx) => Promise<Vessel>

/** A rigid body that moves a mesh. */
export type Body = { readonly id: number }

/** physics.ts: one rigid-body world for coins and shards. */
export interface Physics {
  /** The pot's walls, so coins pile up inside it. `null` removes them when the pot breaks. */
  setContainer(cavity: Vessel['cavity'] | null): void
  /** Adds a shard as a convex body at its mesh's current transform. */
  addShard(shard: Shard): Body
  remove(body: Body): void
  /** Pushes every body away from `origin`. `strength` 1 is a firm smash. */
  explode(origin: THREE.Vector3, strength: number): void
  /** Advances the world and writes every body's transform to its mesh. */
  step(dt: number): void
  dispose(): void
}

export type CreatePhysics = () => Promise<Physics>

/** One kind of coin: a currency, drawn in its own colour with its own mark. */
export type CoinKind = {
  /** The enamel colour of the face. */
  color: string
  /** `$` draws the dollar sign in two broken ring arcs. Any other text is one glyph in the same arcs. */
  mark: string
}

/** coins.ts: the coins, one kind for each currency. They use the physics world passed at creation. */
export interface Coins {
  /**
   * Sets how many coins of each kind the pot holds: `counts[i]` coins of
   * `kinds[i]`. New coins drop in through `slot` one after another; with
   * `instant` they appear already settled. Surplus coins are removed quietly.
   */
  setCounts(counts: number[], options?: { instant?: boolean }): void
  /** Coins currently in the scene, of every kind. */
  readonly count: number
  /** Coins of one kind currently in the scene. */
  countOf(kind: number): number
  /**
   * Sends `n` coins away as a payment: they lift out of the pile, arc toward
   * `toward` (world space, usually off screen) and vanish. With `kind`, only
   * coins of that kind leave. Resolves when the last is gone.
   */
  payOut(n: number, toward: THREE.Vector3, kind?: number): Promise<void>
  /**
   * Brings scattered coins back to the pot before a repair: they leave
   * physics, hop to a tidy stack inside `cavity`, and wait. Resolves when all arrived.
   */
  gather(): Promise<void>
  /** Returns gathered coins to physics after the pot is whole again. */
  release(): void
  /** A jingle: every resting coin gets a small random kick, as when the pot is knocked. */
  rattle(strength: number): void
  update(dt: number, now: number): void
  dispose(): void
}

export type CreateCoins = (
  ctx: Ctx,
  physics: Physics,
  vessel: Pick<Vessel, 'cavity' | 'slot'>,
  kinds: CoinKind[],
) => Promise<Coins>

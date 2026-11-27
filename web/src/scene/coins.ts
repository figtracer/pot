// The coins: one instanced mesh for each kind of coin, a Rapier body per coin,
// and the small animations for coins that arrive, are paid out, or hop back
// into the pot.

import * as THREE from 'three/webgpu'
import { asPotPhysics, COIN_RADIUS, COIN_THICKNESS } from './physics'
import type { Body, CoinKind, CreateCoins } from './types'

const DROPS_PER_SECOND = 12
const UP = new THREE.Vector3(0, 1, 0)

// The USDC mark in a 2000 by 2000 box: the dollar sign, then the two broken ring arcs.
const MARK_DOLLAR =
  'M1275 1158.33c0-145.83-87.5-195.83-262.5-216.67-125-16.67-150-50-150-108.33s41.67-95.83 ' +
  '125-95.83c75 0 116.67 25 137.5 87.5 4.17 12.5 16.67 20.83 29.17 20.83h66.67c16.67 0 ' +
  '29.17-12.5 29.17-29.17v-4.17c-16.67-91.67-91.67-162.5-187.5-170.83v-100c0-16.67-12.5-29.17' +
  '-33.33-33.33h-62.5c-16.67 0-29.17 12.5-33.33 33.33v95.83c-125 16.67-204.17 100-204.17 ' +
  '204.17 0 137.5 83.33 191.67 258.33 212.5 116.67 20.83 154.17 45.83 154.17 112.5s-58.33 ' +
  '112.5-137.5 112.5c-108.33 0-145.83-45.83-158.33-108.33-4.17-16.67-16.67-25-29.17-25h' +
  '-70.83c-16.67 0-29.17 12.5-29.17 29.17v4.17c16.67 104.17 83.33 179.17 220.83 200v100c0 ' +
  '16.67 12.5 29.17 33.33 33.33h62.5c16.67 0 29.17-12.5 33.33-33.33v-100c125-20.83 ' +
  '208.33-108.33 208.33-220.83z'
// A glyph mark is as tall as the dollar sign, and stays inside this radius, clear of the arcs.
const GLYPH_HEIGHT = 900
const GLYPH_REACH = 520
const GLYPH_FONT =
  '800 1000px system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif'
const MARK_ARCS =
  'M787.5 1595.83c-325-116.67-491.67-479.17-370.83-800 62.5-175 200-308.33 370.83-370.83 ' +
  '16.67-8.33 25-20.83 25-41.67V325c0-16.67-8.33-29.17-25-33.33-4.17 0-12.5 0-16.67 4.17' +
  '-395.83 125-612.5 545.83-487.5 941.67 75 233.33 254.17 412.5 487.5 487.5 16.67 8.33 ' +
  '33.33 0 37.5-16.67 4.17-4.17 4.17-8.33 4.17-16.67v-58.33c0-12.5-12.5-29.17-25-37.5z' +
  'M1229.17 295.83c-16.67-8.33-33.33 0-37.5 16.67-4.17 4.17-4.17 8.33-4.17 16.67v58.33c0 ' +
  '16.67 12.5 33.33 25 41.67 325 116.67 491.67 479.17 370.83 800-62.5 175-200 308.33-370.83 ' +
  '370.83-16.67 8.33-25 20.83-25 41.67V1700c0 16.67 8.33 29.17 25 33.33 4.17 0 12.5 0 ' +
  '16.67-4.17 395.83-125 612.5-545.83 487.5-941.67-75-237.5-258.33-416.67-487.5-491.67z'

function canvasOf(size: number) {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = size
  return { canvas, g: canvas.getContext('2d', { willReadFrequently: true })! }
}

/** Draws the ring arcs with the mark inside them: the dollar path, or the text as one glyph. */
function drawMark(g: CanvasRenderingContext2D, size: number, color: string, mark: string) {
  g.save()
  g.scale(size / 2000, size / 2000)
  g.fillStyle = color
  g.fill(new Path2D(MARK_ARCS))
  if (mark === '$') {
    g.fill(new Path2D(MARK_DOLLAR))
  } else {
    g.font = GLYPH_FONT
    g.textAlign = 'left'
    g.textBaseline = 'alphabetic'
    // The glyph is centred by its ink, not by its advance or its baseline.
    const ink = g.measureText(mark)
    const width = ink.actualBoundingBoxLeft + ink.actualBoundingBoxRight
    const height = ink.actualBoundingBoxAscent + ink.actualBoundingBoxDescent
    if (width > 0 && height > 0) {
      const fit = Math.min(GLYPH_HEIGHT / height, (GLYPH_REACH * 2) / Math.hypot(width, height))
      g.translate(1000, 1000)
      g.scale(fit, fit)
      g.fillText(
        mark,
        ink.actualBoundingBoxLeft - width / 2,
        ink.actualBoundingBoxAscent - height / 2,
      )
    }
  }
  g.restore()
}

/** A box blur over one channel, done by hand because canvas filters are not in every browser. */
function blur(data: Float32Array, size: number, radius: number, passes: number) {
  const line = new Float32Array(size)
  for (let pass = 0; pass < passes * 2; pass++) {
    const stride = pass % 2 === 0 ? 1 : size
    const other = pass % 2 === 0 ? size : 1
    for (let row = 0; row < size; row++) {
      const base = row * other
      let sum = 0
      for (let i = -radius; i <= radius; i++) {
        sum += data[base + Math.min(size - 1, Math.max(0, i)) * stride]!
      }
      for (let i = 0; i < size; i++) {
        line[i] = sum / (radius * 2 + 1)
        const add = Math.min(size - 1, i + radius + 1)
        const drop = Math.max(0, i - radius)
        sum += data[base + add * stride]! - data[base + drop * stride]!
      }
      for (let i = 0; i < size; i++) data[base + i * stride] = line[i]!
    }
  }
}

function textureOf(canvas: HTMLCanvasElement, srgb: boolean, anisotropy: number) {
  const map = new THREE.CanvasTexture(canvas)
  map.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace
  map.anisotropy = anisotropy
  return map
}

/** Paints the colour of a face: the enamel with the mark in white. */
function colorTexture(size: number, anisotropy: number, kind: CoinKind) {
  const { canvas, g } = canvasOf(size)
  g.fillStyle = kind.color
  g.fillRect(0, 0, size, size)
  drawMark(g, size, '#ffffff', kind.mark)
  return textureOf(canvas, true, anisotropy)
}

/** Paints the relief of a mark: a normal map that raises it, and roughness plus metalness. */
function reliefTextures(size: number, anisotropy: number, mark: string) {
  const mask = canvasOf(size)
  mask.g.fillStyle = '#000'
  mask.g.fillRect(0, 0, size, size)
  drawMark(mask.g, size, '#fff', mark)
  const pixels = mask.g.getImageData(0, 0, size, size).data
  const height = new Float32Array(size * size)
  for (let i = 0; i < height.length; i++) height[i] = pixels[i * 4]! / 255

  // Green is roughness and blue is metalness, as three reads them.
  const surface = canvasOf(size)
  const surfaceImage = surface.g.createImageData(size, size)
  for (let i = 0; i < height.length; i++) {
    const m = height[i]!
    surfaceImage.data[i * 4 + 1] = 255 * (0.3 + 0.16 * m)
    surfaceImage.data[i * 4 + 2] = 255 * (0.68 - 0.5 * m)
    surfaceImage.data[i * 4 + 3] = 255
  }
  surface.g.putImageData(surfaceImage, 0, 0)

  // A soft edge on the height gives the mark a struck, slightly domed side.
  blur(height, size, Math.max(1, Math.round(size / 340)), 2)
  const normal = canvasOf(size)
  const normalImage = normal.g.createImageData(size, size)
  const strength = size / 190
  for (let y = 0; y < size; y++) {
    const up = Math.max(0, y - 1) * size
    const down = Math.min(size - 1, y + 1) * size
    for (let x = 0; x < size; x++) {
      const dx =
        height[y * size + Math.min(size - 1, x + 1)]! - height[y * size + Math.max(0, x - 1)]!
      const dy = height[down + x]! - height[up + x]!
      const nx = -dx * strength
      const ny = dy * strength
      const scale = 1 / Math.hypot(nx, ny, 1)
      const i = (y * size + x) * 4
      normalImage.data[i] = (nx * scale * 0.5 + 0.5) * 255
      normalImage.data[i + 1] = (ny * scale * 0.5 + 0.5) * 255
      normalImage.data[i + 2] = (scale * 0.5 + 0.5) * 255
      normalImage.data[i + 3] = 255
    }
  }
  normal.g.putImageData(normalImage, 0, 0)

  return {
    normalMap: textureOf(normal.canvas, false, anisotropy),
    surfaceMap: textureOf(surface.canvas, false, anisotropy),
  }
}

/**
 * The coin shape: a sunk face, a raised rim and a reeded edge. The faces map
 * the whole texture; the edge maps a corner of it, which is plain enamel.
 */
function coinGeometry(segments: number) {
  const R = COIN_RADIUS
  const H = COIN_THICKNESS / 2
  const profile: [number, number][] = [
    [0, H - 0.0035],
    [R * 0.825, H - 0.0035],
    [R * 0.87, H],
    [R * 0.965, H],
    [R, H - 0.003],
  ]
  const positions: number[] = []
  const normals: number[] = []
  const uvs: number[] = []
  type Vertex = { p: THREE.Vector3; n: THREE.Vector3; u: number; v: number }
  const a = new THREE.Vector3()
  const b = new THREE.Vector3()
  const push = (v: Vertex) => {
    positions.push(v.p.x, v.p.y, v.p.z)
    normals.push(v.n.x, v.n.y, v.n.z)
    uvs.push(v.u, v.v)
  }
  // Adds a triangle and turns it to face the same way as its normals.
  const triangle = (v0: Vertex, v1: Vertex, v2: Vertex, facing = v0.n) => {
    a.subVectors(v1.p, v0.p)
    b.subVectors(v2.p, v0.p)
    const flip = a.cross(b).dot(facing) < 0
    push(v0)
    push(flip ? v2 : v1)
    push(flip ? v1 : v2)
  }
  const quad = (v0: Vertex, v1: Vertex, v2: Vertex, v3: Vertex) => {
    if (v0.p.distanceToSquared(v1.p) > 1e-12) triangle(v0, v1, v2)
    triangle(v0, v2, v3)
  }
  const capVertex = (r: number, y: number, angle: number, nr: number, ny: number): Vertex => {
    const cos = Math.cos(angle)
    const sin = Math.sin(angle)
    const side = Math.sign(y)
    return {
      p: new THREE.Vector3(r * cos, y, r * sin),
      n: new THREE.Vector3(nr * cos, ny * side, nr * sin),
      // The bottom face is mirrored, so the mark reads the right way from below too.
      u: 0.5 + (side * 0.5 * r * cos) / R,
      v: 0.5 - (0.5 * r * sin) / R,
    }
  }
  for (const side of [1, -1]) {
    for (let k = 0; k < profile.length - 1; k++) {
      const [r0, y0] = profile[k]!
      const [r1, y1] = profile[k + 1]!
      const length = Math.hypot(r1 - r0, y1 - y0)
      const nr = -(y1 - y0) / length
      const ny = (r1 - r0) / length
      for (let i = 0; i < segments; i++) {
        const t0 = (i / segments) * Math.PI * 2
        const t1 = ((i + 1) / segments) * Math.PI * 2
        quad(
          capVertex(r0, y0 * side, t0, nr, ny),
          capVertex(r0, y0 * side, t1, nr, ny),
          capVertex(r1, y1 * side, t1, nr, ny),
          capVertex(r1, y1 * side, t0, nr, ny),
        )
      }
    }
  }
  // The reeds are only in the normals: each flat strip is lit like a small round ridge.
  const edgeY = profile[profile.length - 1]![1]
  const lean = 0.6
  const edgeVertex = (angle: number, y: number, normalAngle: number): Vertex => ({
    p: new THREE.Vector3(R * Math.cos(angle), y, R * Math.sin(angle)),
    n: new THREE.Vector3(Math.cos(normalAngle), 0, Math.sin(normalAngle)),
    u: 0.02,
    v: 0.02,
  })
  for (let i = 0; i < segments; i++) {
    const t0 = (i / segments) * Math.PI * 2
    const t1 = ((i + 1) / segments) * Math.PI * 2
    const v0 = edgeVertex(t0, edgeY, t0 - lean)
    const v1 = edgeVertex(t1, edgeY, t1 + lean)
    const v2 = edgeVertex(t1, -edgeY, t1 + lean)
    const v3 = edgeVertex(t0, -edgeY, t0 - lean)
    // The winding test needs the true outward direction, not the leaning normals.
    const out = edgeVertex(t0, edgeY, (t0 + t1) / 2).n
    triangle(v0, v1, v2, out)
    triangle(v0, v2, v3, out)
  }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3))
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2))
  geometry.computeBoundingSphere()
  return geometry
}

type Mode = 'physics' | 'fly' | 'hop' | 'held' | 'dying'

type Coin = {
  /** The index of the coin's kind, and its place in that kind's mesh. */
  kind: number
  slot: number
  mode: Mode
  body: Body | null
  position: THREE.Vector3
  quaternion: THREE.Quaternion
  scale: number
  age: number
  dirty: boolean
  /** A move that waits its turn; the coin stays in physics until `at`. */
  next: { mode: 'fly' | 'hop'; at: number; to: THREE.Vector3; done: () => void } | null
  // The running animation.
  start: number
  duration: number
  from: THREE.Vector3
  fromQ: THREE.Quaternion
  to: THREE.Vector3
  toQ: THREE.Quaternion
  c1: THREE.Vector3
  c2: THREE.Vector3
  axis: THREE.Vector3
  turns: number
  arc: number
  done: (() => void) | null
}

export const createCoins: CreateCoins = async (ctx, world, vessel, kinds) => {
  const physics = asPotPhysics(world)
  const high = ctx.quality === 'high'
  // The most coins in the scene, of every kind together.
  const max = high ? 80 : 40
  const { cavity, slot } = vessel

  let anisotropy = 1
  try {
    anisotropy = Math.min(8, ctx.renderer.getMaxAnisotropy())
  } catch {
    // The backend is not ready yet, so the plain filter stays.
  }
  const textureSize = high ? 1024 : 512
  // Kinds with the same mark share its relief; only the colour is painted for each kind.
  const reliefs = new Map<string, ReturnType<typeof reliefTextures>>()
  const geometry = coinGeometry(high ? 64 : 40)
  // One mesh for each kind. They share the geometry, and each can hold every coin.
  const meshes = kinds.map((kind, k) => {
    let relief = reliefs.get(kind.mark)
    if (!relief) {
      relief = reliefTextures(textureSize, anisotropy, kind.mark)
      reliefs.set(kind.mark, relief)
    }
    const shared = {
      map: colorTexture(textureSize, anisotropy, kind),
      normalMap: relief.normalMap,
      normalScale: new THREE.Vector2(1, 1),
      roughnessMap: relief.surfaceMap,
      metalnessMap: relief.surfaceMap,
      roughness: 1,
      metalness: 1,
      envMapIntensity: 1.25,
    }
    // The clear coat gives the wet enamel shine; the low setting does without it.
    const material = high
      ? new THREE.MeshPhysicalMaterial({ ...shared, clearcoat: 0.7, clearcoatRoughness: 0.12 })
      : new THREE.MeshStandardMaterial(shared)
    const mesh = new THREE.InstancedMesh(geometry, material, max)
    mesh.name = `coins-${k}`
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
    mesh.castShadow = true
    mesh.receiveShadow = true
    mesh.frustumCulled = false
    mesh.count = 0
    ctx.scene.add(mesh)
    return mesh
  })

  const coins: Coin[] = []
  /** Coins of each kind that still wait to drop. */
  const pending = kinds.map(() => 0)
  /** Coins of each kind in its mesh, counted again at every layout. */
  const used = kinds.map(() => 0)
  let dropTimer = 0
  let time = 0
  let holding = false
  let layoutDirty = true
  let disposed = false
  const waiting = new Set<() => void>()

  const matrix = new THREE.Matrix4()
  const size = new THREE.Vector3()
  const tmpQ = new THREE.Quaternion()
  const tmpV = new THREE.Vector3()
  const rand = (spread: number) => (Math.random() - 0.5) * 2 * spread
  const sum = (list: number[]) => list.reduce((total, n) => total + n, 0)
  const shuffle = (list: unknown[]) => {
    for (let i = list.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      ;[list[i], list[j]] = [list[j], list[i]]
    }
  }

  const blank = (kind: number): Coin => ({
    kind,
    slot: 0,
    mode: 'physics',
    body: null,
    position: new THREE.Vector3(),
    quaternion: new THREE.Quaternion(),
    scale: 1,
    age: 0,
    dirty: true,
    next: null,
    start: 0,
    duration: 1,
    from: new THREE.Vector3(),
    fromQ: new THREE.Quaternion(),
    to: new THREE.Vector3(),
    toQ: new THREE.Quaternion(),
    c1: new THREE.Vector3(),
    c2: new THREE.Vector3(),
    axis: new THREE.Vector3(1, 0, 0),
    turns: 1,
    arc: 0,
    done: null,
  })

  /** Slot `index` of the tidy heap: flat coins in rings, each layer turned half a step. */
  const heapSlot = (index: number, out: THREE.Vector3) => {
    const step = COIN_RADIUS * 2 + 0.012
    const reach = Math.max(0, cavity.radius - COIN_RADIUS - 0.03)
    const rings = Math.floor(reach / step)
    const counts = [1]
    for (let k = 1; k <= rings; k++) {
      counts.push(Math.floor((Math.PI * 2 * ((k * reach) / rings)) / step))
    }
    const perLayer = sum(counts)
    const layer = Math.floor(index / perLayer)
    let i = index % perLayer
    let ring = 0
    while (i >= counts[ring]!) i -= counts[ring++]!
    const radius = ring === 0 ? 0 : (ring * reach) / rings
    const angle = ((i + (layer % 2) * 0.5) / counts[ring]!) * Math.PI * 2 + ring
    return out.set(
      Math.cos(angle) * radius,
      cavity.floorY + COIN_THICKNESS / 2 + 0.002 + layer * (COIN_THICKNESS + 0.003),
      Math.sin(angle) * radius,
    )
  }

  /** True for a coin that still belongs to the pot. */
  const live = (coin: Coin) =>
    coin.mode !== 'dying' && coin.mode !== 'fly' && coin.next?.mode !== 'fly'

  /** Takes one waiting coin at random, so the kinds drop in a mixed order. */
  const nextDrop = () => {
    let pick = Math.floor(Math.random() * sum(pending))
    let kind = 0
    while (pick >= pending[kind]!) pick -= pending[kind++]!
    pending[kind]!--
    return kind
  }

  /**
   * The counts the pot can show: whole, not negative, and at most `max` in
   * all. When there are too many, every kind keeps its share, and at least one coin.
   */
  const fit = (counts: number[]) => {
    const wanted = kinds.map((_, k) => Math.max(0, Math.round(counts[k] ?? 0)) || 0)
    const total = sum(wanted)
    if (total <= max) return wanted
    const share = wanted.map((n) => (n * max) / total)
    const fitted = share.map((n) => (n > 0 ? Math.max(1, Math.floor(n)) : 0))
    let left = max - sum(fitted)
    for (; left > 0; left--) {
      // The kind that lost the most to rounding gets the next coin.
      const lost = share.map((n, k) => n - fitted[k]!)
      fitted[lost.indexOf(Math.max(...lost))]!++
    }
    // The coins kept for small kinds come from the largest ones.
    for (; left < 0; left++) fitted[fitted.indexOf(Math.max(...fitted))]!--
    return fitted
  }

  /** Sets the coin's next move. A move it replaces counts as done. */
  const plan = (coin: Coin, next: NonNullable<Coin['next']>) => {
    coin.next?.done()
    coin.next = next
  }

  const leavePhysics = (coin: Coin) => {
    if (!coin.body) return
    physics.read(coin.body, coin.position, coin.quaternion)
    physics.remove(coin.body)
    coin.body = null
  }

  const drop = (kind: number) => {
    const coin = blank(kind)
    const reach = Math.min(0.14, Math.max(0, cavity.radius - COIN_RADIUS - 0.05))
    coin.position.set(slot.x + rand(reach), slot.y + rand(0.03), slot.z + rand(reach))
    coin.quaternion.setFromEuler(new THREE.Euler(rand(1.3), rand(Math.PI), rand(1.3)))
    coin.scale = 0.3
    coin.body = physics.addCoin(
      coin.position,
      coin.quaternion,
      { x: rand(0.25), y: -1.6, z: rand(0.25) },
      { x: rand(5), y: rand(3), z: rand(5) },
    )
    coins.push(coin)
    layoutDirty = true
  }

  /**
   * Adds one coin for each entry of `added`, a kind index, with no drop. They
   * start as a loose column over the pot, a few per level so none overlap, and
   * the world runs ahead until they rest.
   */
  const place = (added: number[]) => {
    const n = added.length
    const first = coins.filter(live).length
    // New coins start above the ones already in the pot.
    let base = cavity.floorY
    for (const coin of coins) {
      if (coin.body) physics.read(coin.body, coin.position, tmpQ)
      if (live(coin)) base = Math.max(base, coin.position.y)
    }
    base = Math.min(base, cavity.floorY + cavity.height) + 0.1
    // One level is a ring of coins, plus one in the middle when there is room.
    const reach = Math.max(0, cavity.radius - COIN_RADIUS - 0.04)
    const clear = COIN_RADIUS + 0.02
    const inner = Math.min(reach, clear * 2)
    const onRing = inner < clear ? 0 : Math.floor(Math.PI / Math.asin(clear / inner))
    const perLevel = onRing + (onRing === 0 || inner >= clear * 2 ? 1 : 0)
    let turn = 0
    let ring = inner
    for (let i = 0; i < n; i++) {
      const coin = blank(added[i]!)
      if (holding) {
        heapSlot(first + i, coin.position)
        coin.quaternion.setFromAxisAngle(UP, rand(Math.PI))
        coin.mode = 'held'
      } else {
        const k = i % perLevel
        if (k === 0) {
          turn = Math.random() * Math.PI * 2
          ring = inner + Math.random() * (reach - inner)
        }
        const angle = turn + (k / Math.max(1, onRing)) * Math.PI * 2
        const radius = k < onRing ? ring : 0
        coin.position.set(
          Math.cos(angle) * radius,
          base + Math.floor(i / perLevel) * 0.1,
          Math.sin(angle) * radius,
        )
        coin.quaternion.setFromEuler(new THREE.Euler(rand(0.35), rand(Math.PI), rand(0.35)))
        coin.body = physics.addCoin(coin.position, coin.quaternion, undefined, {
          x: rand(3),
          y: rand(2),
          z: rand(3),
        })
      }
      coin.age = 1
      coins.push(coin)
    }
    if (!holding && n > 0) physics.settle(5)
    for (const coin of coins) coin.dirty = true
    layoutDirty = true
  }

  const removeAt = (index: number) => {
    const coin = coins[index]!
    if (coin.body) physics.remove(coin.body)
    coin.body = null
    coins.splice(index, 1)
    layoutDirty = true
    coin.next?.done()
    coin.next = null
    coin.done?.()
    coin.done = null
  }

  const beginFly = (coin: Coin, to: THREE.Vector3, done: () => void) => {
    leavePhysics(coin)
    coin.done?.()
    coin.mode = 'fly'
    coin.start = time
    coin.duration = 0.95 + Math.random() * 0.15
    coin.from.copy(coin.position)
    coin.fromQ.copy(coin.quaternion)
    coin.to.copy(to)
    const distance = coin.from.distanceTo(to)
    coin.c1.copy(coin.from).add(tmpV.set(rand(0.12), 0.75, rand(0.12)))
    coin.c2.lerpVectors(coin.from, to, 0.55)
    coin.c2.y = Math.max(coin.from.y, to.y) + 0.7 + distance * 0.12
    const angle = Math.random() * Math.PI * 2
    coin.axis.set(Math.cos(angle), 0, Math.sin(angle))
    coin.turns = 2 + Math.random() * 1.5
    coin.done = done
  }

  const beginHop = (coin: Coin, to: THREE.Vector3, done: () => void) => {
    leavePhysics(coin)
    coin.done?.()
    coin.mode = 'hop'
    coin.start = time
    coin.from.copy(coin.position)
    coin.fromQ.copy(coin.quaternion)
    coin.to.copy(to)
    coin.toQ.setFromAxisAngle(UP, rand(Math.PI))
    const distance = Math.hypot(to.x - coin.from.x, to.z - coin.from.z)
    coin.duration = Math.min(1, 0.5 + distance * 0.11)
    // The arc must clear the rim of the pot on its way in.
    const rim = cavity.floorY + cavity.height + 0.3
    const far = Math.min(1, distance / (cavity.radius * 0.8))
    coin.arc = Math.max(0.16, far * (rim - (coin.from.y + to.y) / 2), 0.1 + distance * 0.12)
    const angle = Math.random() * Math.PI * 2
    coin.axis.set(Math.cos(angle), 0, Math.sin(angle))
    coin.turns = distance > 0.5 ? 1 : 0
    coin.done = done
  }

  const animate = (coin: Coin): boolean => {
    const u = Math.min(1, (time - coin.start) / coin.duration)
    if (coin.mode === 'fly') {
      // A slow lift first, then the coin speeds away.
      const e = 0.3 * u + 0.7 * u * u * u
      const k = 1 - e
      coin.position
        .copy(coin.from)
        .multiplyScalar(k * k * k)
        .addScaledVector(coin.c1, 3 * k * k * e)
        .addScaledVector(coin.c2, 3 * k * e * e)
        .addScaledVector(coin.to, e * e * e)
      tmpQ.setFromAxisAngle(coin.axis, coin.turns * Math.PI * 2 * (0.25 * u + 0.75 * u * u))
      coin.quaternion.copy(coin.fromQ).multiply(tmpQ)
      coin.scale = u < 0.8 ? 1 : Math.max(0, 1 - (u - 0.8) / 0.2)
    } else {
      const smooth = u * u * (3 - 2 * u)
      coin.position.lerpVectors(coin.from, coin.to, u)
      coin.position.y += coin.arc * 4 * u * (1 - u)
      tmpQ.setFromAxisAngle(coin.axis, coin.turns * Math.PI * 2 * smooth)
      coin.quaternion.slerpQuaternions(coin.fromQ, coin.toQ, smooth).multiply(tmpQ)
    }
    return u >= 1
  }

  /** A promise that also resolves if the scene is torn down mid-animation. */
  const track = (run: (finish: () => void) => void) =>
    new Promise<void>((resolve) => {
      const finish = () => {
        waiting.delete(finish)
        resolve()
      }
      waiting.add(finish)
      run(finish)
    })

  const write = (coin: Coin) => {
    matrix.compose(coin.position, coin.quaternion, size.setScalar(Math.max(coin.scale, 1e-4)))
    meshes[coin.kind]!.setMatrixAt(coin.slot, matrix)
  }

  return {
    get count() {
      let n = sum(pending)
      for (const coin of coins) if (live(coin)) n++
      return n
    },

    countOf(kind) {
      let n = pending[kind] ?? 0
      for (const coin of coins) if (coin.kind === kind && live(coin)) n++
      return n
    },

    setCounts(counts, options) {
      const targets = fit(counts)
      const added: number[] = []
      kinds.forEach((_, k) => {
        const shown = coins.filter((coin) => coin.kind === k && live(coin))
        const target = targets[k]!
        pending[k] = 0
        if (target >= shown.length) {
          if (!options?.instant) pending[k] = target - shown.length
          else for (let i = shown.length; i < target; i++) added.push(k)
          return
        }
        // The newest coins go first; each one shrinks where it lies.
        for (let i = shown.length - 1; i >= target; i--) {
          const coin = shown[i]!
          if (options?.instant) {
            removeAt(coins.indexOf(coin))
          } else {
            coin.mode = 'dying'
            coin.start = time + (shown.length - 1 - i) * 0.02
          }
        }
      })
      // The new coins go in together, shuffled, so the kinds mix in the heap.
      shuffle(added)
      if (added.length > 0) place(added)
    },

    payOut(n, toward, kind) {
      const pool = coins.filter((coin) => live(coin) && (kind === undefined || coin.kind === kind))
      if (physics.hasContainer || holding) {
        // In a whole pot the top of the pile leaves first.
        for (const coin of pool) if (coin.body) physics.read(coin.body, coin.position, tmpQ)
        pool.sort((p, q) => q.position.y - p.position.y)
      } else {
        shuffle(pool)
      }
      const chosen = pool.slice(0, Math.max(0, Math.round(n)))
      // Coins still waiting to drop can pay too; they just never appear.
      let short = Math.round(n) - chosen.length
      pending.forEach((waits, k) => {
        if (kind !== undefined && k !== kind) return
        const taken = Math.max(0, Math.min(waits, short))
        pending[k] = waits - taken
        short -= taken
      })
      if (chosen.length === 0) return Promise.resolve()
      const to = toward.clone()
      const gap = Math.min(0.08, 1.4 / chosen.length)
      return track((finish) => {
        let left = chosen.length
        const done = () => {
          if (--left === 0) finish()
        }
        chosen.forEach((coin, i) => {
          plan(coin, { mode: 'fly', at: time + i * gap, to, done })
        })
      })
    },

    gather() {
      holding = true
      const pool = coins.filter(live)
      if (pool.length === 0) return Promise.resolve()
      for (const coin of pool) if (coin.body) physics.read(coin.body, coin.position, tmpQ)
      // Near coins take the low slots, so the heap grows from the bottom.
      const reach = (coin: Coin) => Math.hypot(coin.position.x, coin.position.z)
      pool.sort((p, q) => reach(p) - reach(q))
      const gap = Math.min(0.045, 1.6 / pool.length)
      return track((finish) => {
        let left = pool.length
        const done = () => {
          if (--left === 0) finish()
        }
        pool.forEach((coin, i) => {
          const to = heapSlot(i, new THREE.Vector3())
          plan(coin, { mode: 'hop', at: time + i * gap, to, done })
        })
      })
    },

    release() {
      holding = false
      for (const coin of coins) {
        if (coin.next?.mode === 'hop') {
          coin.next.done()
          coin.next = null
        }
        if (coin.mode === 'hop') {
          coin.position.copy(coin.to)
          coin.quaternion.copy(coin.toQ)
          coin.done?.()
          coin.done = null
          coin.mode = 'held'
        }
        if (coin.mode !== 'held') continue
        coin.mode = 'physics'
        coin.body = physics.addCoin(coin.position, coin.quaternion)
        coin.dirty = true
      }
    },

    rattle(strength) {
      for (const coin of coins) {
        if (coin.mode !== 'physics' || !coin.body) continue
        physics.kick(
          coin.body,
          {
            x: rand(0.5) * strength,
            y: (0.5 + Math.random() * 0.9) * strength,
            z: rand(0.5) * strength,
          },
          { x: rand(5) * strength, y: rand(3) * strength, z: rand(5) * strength },
        )
      }
    },

    update(dt) {
      if (disposed) return
      time += dt

      let waits = holding ? 0 : sum(pending)
      if (waits > 0) {
        dropTimer += dt
        for (; dropTimer >= 1 / DROPS_PER_SECOND && waits > 0; waits--) {
          dropTimer -= 1 / DROPS_PER_SECOND
          drop(nextDrop())
        }
      } else {
        dropTimer = 1 / DROPS_PER_SECOND
      }

      for (let i = coins.length - 1; i >= 0; i--) {
        const coin = coins[i]!
        coin.age += dt
        let moved = coin.dirty
        coin.dirty = false

        if (coin.next && time >= coin.next.at && coin.mode !== 'dying') {
          const { mode, to, done } = coin.next
          coin.next = null
          if (mode === 'fly') beginFly(coin, to, done)
          else beginHop(coin, to, done)
        }

        if (coin.body && physics.read(coin.body, coin.position, coin.quaternion)) moved = true

        if (coin.mode === 'physics') {
          if (coin.scale < 1) {
            coin.scale = Math.min(1, 0.3 + coin.age / 0.12)
            moved = true
          }
          // A coin that left the bench is gone for good.
          if (coin.position.y < -4) {
            removeAt(i)
            continue
          }
        } else if (coin.mode === 'fly' || coin.mode === 'hop') {
          moved = true
          if (animate(coin)) {
            const done = coin.done
            coin.done = null
            if (coin.mode === 'fly') {
              removeAt(i)
              done?.()
              continue
            }
            coin.mode = 'held'
            done?.()
          }
        } else if (coin.mode === 'dying' && time >= coin.start) {
          coin.scale = Math.max(0, 1 - (time - coin.start) / 0.22)
          moved = true
          if (coin.scale === 0) {
            removeAt(i)
            continue
          }
        }

        if (moved && !layoutDirty) {
          write(coin)
          meshes[coin.kind]!.instanceMatrix.needsUpdate = true
        }
      }

      // When coins come or go they change places in the buffers, so all are written again.
      if (layoutDirty) {
        layoutDirty = false
        used.fill(0)
        for (const coin of coins) {
          coin.slot = used[coin.kind]!++
          write(coin)
        }
        meshes.forEach((mesh, k) => {
          mesh.count = used[k]!
          mesh.instanceMatrix.needsUpdate = true
        })
      }
    },

    dispose() {
      if (disposed) return
      disposed = true
      for (const coin of coins) if (coin.body) physics.remove(coin.body)
      coins.length = 0
      for (const finish of [...waiting]) finish()
      for (const mesh of meshes) {
        ctx.scene.remove(mesh)
        mesh.dispose()
        mesh.material.map?.dispose()
        mesh.material.dispose()
      }
      geometry.dispose()
      for (const relief of reliefs.values()) {
        relief.normalMap.dispose()
        relief.surfaceMap.dispose()
      }
    },
  }
}

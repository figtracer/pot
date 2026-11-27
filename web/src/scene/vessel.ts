// The vessel: a glazed ceramic piggy-bank pot that cracks, shatters into
// shards and is repaired with gold seams.

import * as THREE from 'three/webgpu'
import {
  abs,
  attribute,
  color,
  float,
  length,
  max,
  mix,
  mx_noise_float,
  positionLocal,
  saturate,
  smoothstep,
  step,
  uniform,
  vec3,
} from 'three/tsl'
import type { CreateVessel, Shard, Vessel } from './types'
import {
  type FractureOptions,
  type Piece,
  type Seg,
  buildFracture,
  seeded,
} from './vessel-fracture'
import { CAVITY_DEPTH, CAVITY_R, FLOOR_Y, RIM_Y, TOP_Y, outerAt } from './vessel-shape'

const HIGH: FractureOptions = {
  columns: 144,
  bodyRows: 44,
  rimRows: 5,
  shardRows: 3,
  shardColumns: 7,
  falseBottomPieces: 3,
  basePieces: 2,
}

const LOW: FractureOptions = {
  columns: 96,
  bodyRows: 30,
  rimRows: 3,
  shardRows: 2,
  shardColumns: 4,
  falseBottomPieces: 2,
  basePieces: 2,
}

const CREAM = '#f1f0ee'
const SAGE = '#b8b8bc'
const INK = '#1b1b1f'
const CLAY = '#96928d'
const GOLD = '#e0ad3e'

/** Most gold seams a pot can show, and the share of crack lines they may cover. */
const MAX_SEAMS = 24
const MAX_GOLD_SHARE = 0.7
const NO_SEAM = 999

const CRACK_HALF_WIDTH = 0.0034
const GOLD_HALF_WIDTH = 0.0105
/** Seconds for cracks to grow or fade to a new level. */
const CRACK_SECONDS = 0.65
/** Seconds the fresh seams take to cool after the pot is whole again. */
const COOL_SECONDS = 1.8
/** The part of a repair each shard spends in flight; the rest is the stagger. */
const FLIGHT = 0.45
const DUST_COUNT = 36
/** Seconds a change of glaze colour takes. */
const TINT_SECONDS = 0.7

const floatUniform = (value: number) => uniform(value)
type Uniform = ReturnType<typeof floatUniform>

type Ribbon = { geometry: THREE.BufferGeometry; nodes: Int32Array }

type Flight = {
  seconds: number
  elapsed: number
  whole: boolean
  from: { position: THREE.Vector3; quaternion: THREE.Quaternion }[]
  resolve: () => void
}

// Builds flat ribbons along crack segments. The vertex shader gives them their width.
function buildRibbon(
  segs: Seg[],
  list: number[],
  origin: THREE.Vector3,
  nodeOf: Map<number, number>,
  macroOf: number[],
  seamOf: number[],
  arriveOf: number[],
): Ribbon {
  // Ends that continue the same line share a direction, so the ribbon has no notches.
  const joins = new Map<number, number[]>()
  const joinKey = (key: number, inner: boolean) => key * 2 + (inner ? 1 : 0)
  for (const s of list) {
    const seg = segs[s]!
    for (const key of [seg.ka, seg.kb]) {
      const k = joinKey(key, seg.inner)
      const at = joins.get(k)
      if (at) at.push(s)
      else joins.set(k, [s])
    }
  }
  const dirOf = (s: number) => new THREE.Vector3().subVectors(segs[s]!.b, segs[s]!.a).normalize()

  const count = list.length
  const position = new Float32Array(count * 12)
  const normal = new Float32Array(count * 12)
  const side = new Float32Array(count * 12)
  const seam = new Float32Array(count * 4)
  const arrive = new Float32Array(count * 4)
  const reveal = new Float32Array(count * 4).fill(2)
  const nodes = new Int32Array(count * 4)
  const index: number[] = []
  const dir = new THREE.Vector3()
  const across = new THREE.Vector3()

  list.forEach((s, n) => {
    const seg = segs[s]!
    const ends = [
      { p: seg.a, normal: seg.na, key: seg.ka },
      { p: seg.b, normal: seg.nb, key: seg.kb },
    ]
    ends.forEach((end, e) => {
      const at = joins.get(joinKey(end.key, seg.inner))!
      dir.copy(dirOf(s))
      if (at.length === 2 && macroOf[at[0]!] === macroOf[at[1]!]) {
        dir.copy(dirOf(at[0]!)).add(dirOf(at[1]!)).normalize()
      }
      across.crossVectors(dir, end.normal).normalize()
      for (let k = 0; k < 2; k++) {
        const v = n * 4 + e * 2 + k
        const sign = k === 0 ? -1 : 1
        position[v * 3] = end.p.x - origin.x
        position[v * 3 + 1] = end.p.y - origin.y
        position[v * 3 + 2] = end.p.z - origin.z
        normal[v * 3] = end.normal.x
        normal[v * 3 + 1] = end.normal.y
        normal[v * 3 + 2] = end.normal.z
        side[v * 3] = across.x * sign
        side[v * 3 + 1] = across.y * sign
        side[v * 3 + 2] = across.z * sign
        seam[v] = seamOf[macroOf[s]!]!
        arrive[v] = arriveOf[s]!
        nodes[v] = nodeOf.get(end.key)!
      }
    })
    const v = n * 4
    index.push(v, v + 1, v + 3, v, v + 3, v + 2)
  })

  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(position, 3))
  geometry.setAttribute('normal', new THREE.BufferAttribute(normal, 3))
  geometry.setAttribute('aSide', new THREE.BufferAttribute(side, 3))
  geometry.setAttribute('aSeam', new THREE.BufferAttribute(seam, 1))
  geometry.setAttribute('aArrive', new THREE.BufferAttribute(arrive, 1))
  geometry.setAttribute('aReveal', new THREE.BufferAttribute(reveal, 1))
  geometry.setIndex(index)
  return { geometry, nodes }
}

function pieceGeometry(pieces: Piece[], origin: THREE.Vector3): THREE.BufferGeometry {
  let vertices = 0
  let indices = 0
  for (const p of pieces) {
    vertices += p.kind.length
    indices += p.index.length
  }
  const position = new Float32Array(vertices * 3)
  const rest = new Float32Array(vertices * 3)
  const normal = new Float32Array(vertices * 3)
  const kind = new Float32Array(vertices)
  const index = new Uint32Array(indices)
  let v = 0
  let i = 0
  for (const p of pieces) {
    rest.set(p.position, v * 3)
    normal.set(p.normal, v * 3)
    kind.set(p.kind, v)
    for (let k = 0; k < p.kind.length; k++) {
      position[(v + k) * 3] = p.position[k * 3]! - origin.x
      position[(v + k) * 3 + 1] = p.position[k * 3 + 1]! - origin.y
      position[(v + k) * 3 + 2] = p.position[k * 3 + 2]! - origin.z
    }
    for (const k of p.index) index[i++] = v + k
    v += p.kind.length
  }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(position, 3))
  geometry.setAttribute('normal', new THREE.BufferAttribute(normal, 3))
  geometry.setAttribute('aRest', new THREE.BufferAttribute(rest, 3))
  geometry.setAttribute('aKind', new THREE.BufferAttribute(kind, 1))
  geometry.setIndex(new THREE.BufferAttribute(index, 1))
  geometry.computeBoundingSphere()
  return geometry
}

// The glaze: cream with a dipped sage foot, a sage inside, small iron specks,
// and bare clay on broken faces.
type Tint = ReturnType<typeof colorUniform>
const colorUniform = (value: string) => uniform(new THREE.Color(value))

function glazeMaterial(molten: Uniform, body: Tint, band: Tint): THREE.MeshPhysicalNodeMaterial {
  const rest = attribute('aRest', 'vec3')
  const kind = attribute('aKind', 'float')
  const y = rest.y
  const inside = step(0.5, kind)
  const raw = max(step(1.5, kind), inside.mul(step(y, FLOOR_Y - 0.03)))

  const cloud = mx_noise_float(rest.mul(2.4))
  const fine = mx_noise_float(rest.mul(vec3(11, 4, 11)))
  const dip = float(0.52).add(cloud.mul(0.035)).add(fine.mul(0.012))
  const dipped = smoothstep(dip.sub(0.012), dip.add(0.012), y).oneMinus()
  const pooled = smoothstep(0.0, 0.035, abs(y.sub(dip))).oneMinus()
  const outside = mix(body, band, dipped).mul(pooled.mul(-0.1).add(1))
  // The lining is the band's glaze, a little deeper where less light reaches.
  const lining = mix(band.mul(0.86), body, smoothstep(RIM_Y - 0.03, RIM_Y + 0.03, y))

  // The face: two small eyes and two nostrils, painted in dark green ink.
  const dot = (theta: number, height: number, radius: number) => {
    const at = outerAt(theta, height, new THREE.Vector3())
    const d = length(rest.sub(vec3(at.x, at.y, at.z)).mul(vec3(1, 0.8, 1)))
    return smoothstep(radius - 0.004, radius + 0.004, d).oneMinus()
  }
  const ink = max(
    max(dot(-0.27, 1.0, 0.026), dot(0.27, 1.0, 0.026)),
    max(dot(-0.075, 0.745, 0.02), dot(0.075, 0.745, 0.02)),
  ).mul(inside.oneMinus())

  const speck = smoothstep(0.55, 0.72, mx_noise_float(rest.mul(70)))
  const shade = cloud.mul(0.035).add(fine.mul(0.02)).add(1)
  const glaze = mix(mix(outside, lining, inside), color('#75644e'), speck.mul(0.45))
  const painted = mix(glaze.mul(shade), color(INK), ink)
  const grain = mx_noise_float(rest.mul(38)).mul(0.12).add(1)
  const clay = color(CLAY).mul(grain)

  const material = new THREE.MeshPhysicalNodeMaterial()
  material.colorNode = mix(painted, clay, raw)
  material.roughnessNode = mix(float(0.34).add(fine.mul(0.04)), float(0.95), raw)
  material.metalnessNode = float(0)
  material.clearcoatNode = raw.oneMinus()
  material.clearcoatRoughnessNode = float(0.07)
  // Broken faces glow with molten gold while the pot is repaired.
  material.emissiveNode = vec3(1.0, 0.42, 0.07).mul(raw.mul(molten).mul(0.4))
  return material
}

function crackMaterial(level: Uniform): THREE.MeshBasicNodeMaterial {
  const open = level.sub(attribute('aReveal', 'float'))
  const width = smoothstep(0.0, 0.07, open)
    .mul(saturate(open.mul(2.5)).mul(0.7).add(0.65))
    .mul(level.mul(0.45).add(0.8))
    .mul(CRACK_HALF_WIDTH)
  const material = new THREE.MeshBasicNodeMaterial()
  material.colorNode = color('#2a2420')
  material.positionNode = positionLocal.add(attribute('aSide', 'vec3').mul(width))
  material.polygonOffset = true
  material.polygonOffsetFactor = -6
  material.polygonOffsetUnits = -6
  return material
}

// Gold seams. `progress` runs 0 to 1 while shards fly home and on to 2 while
// the seams cool; `repairs` old seams always show; seam `fresh` is the new one.
function goldMaterial(
  progress: Uniform,
  repairs: Uniform,
  fresh: Uniform,
): THREE.MeshStandardNodeMaterial {
  const seam = attribute('aSeam', 'float')
  const arrive = attribute('aArrive', 'float')
  const old = step(seam.add(0.5), repairs)
  const isFresh = step(abs(seam.sub(fresh)), 0.5)
  const closed = smoothstep(arrive, arrive.add(0.04), progress)
  const fading = smoothstep(1.1, 1.85, progress).oneMinus()
  const shown = max(old, closed.mul(max(isFresh, fading.mul(0.8))))
  const heat = closed.mul(smoothstep(arrive.add(0.1), arrive.add(0.85), progress).oneMinus())

  const material = new THREE.MeshStandardNodeMaterial()
  material.colorNode = color(GOLD)
  material.metalnessNode = float(1)
  material.roughnessNode = float(0.3)
  material.emissiveNode = mix(color(GOLD).mul(0.4), vec3(1.0, 0.5, 0.1).mul(2.2), heat)
  material.positionNode = positionLocal.add(
    attribute('aSide', 'vec3').mul(shown.mul(heat.mul(0.5).add(1)).mul(GOLD_HALF_WIDTH)),
  )
  material.polygonOffset = true
  material.polygonOffsetFactor = -3
  material.polygonOffsetUnits = -3
  return material
}

function easeInOut(u: number): number {
  return u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2
}

export const createVessel: CreateVessel = async (ctx) => {
  const high = ctx.quality === 'high'
  const fracture = buildFracture(high ? HIGH : LOW)
  const { pieces, segs } = fracture
  const random = seeded(7)

  const group = new THREE.Group()
  group.name = 'vessel'
  const body = new THREE.Group()
  group.add(body)
  ctx.scene.add(group)

  const molten = floatUniform(0)
  const crackLevel = floatUniform(0)
  const progress = floatUniform(10)
  const repairs = floatUniform(0)
  const fresh = floatUniform(-1)
  const bodyTint = colorUniform(CREAM)
  const bandTint = colorUniform(SAGE)
  const tintFrom = { body: new THREE.Color(CREAM), band: new THREE.Color(SAGE) }
  const tintTo = { body: new THREE.Color(CREAM), band: new THREE.Color(SAGE) }
  let tintTime = TINT_SECONDS
  const glaze = glazeMaterial(molten, bodyTint, bandTint)
  const cracksMat = crackMaterial(crackLevel)
  const gold = goldMaterial(progress, repairs, fresh)

  // The crack network: nodes, links and the lines ("macros") between two shards.
  const nodeOf = new Map<number, number>()
  const nodePos: THREE.Vector3[] = []
  const links: { to: number; length: number }[][] = []
  const macroIds = new Map<string, number>()
  const macroOf: number[] = []
  const macroNodes: Set<number>[] = []
  for (const seg of segs) {
    const key = `${seg.owner}_${seg.other}`
    let macro = macroIds.get(key)
    if (macro === undefined) {
      macro = macroIds.size
      macroIds.set(key, macro)
      macroNodes.push(new Set())
    }
    macroOf.push(macro)
    if (seg.inner) continue
    const ends = [seg.ka, seg.kb].map((k, e) => {
      let id = nodeOf.get(k)
      if (id === undefined) {
        id = nodePos.length
        nodeOf.set(k, id)
        nodePos.push(e === 0 ? seg.a : seg.b)
        links.push([])
      }
      macroNodes[macro!]!.add(id)
      return id
    }) as [number, number]
    const len = seg.a.distanceTo(seg.b)
    links[ends[0]]!.push({ to: ends[1], length: len })
    links[ends[1]]!.push({ to: ends[0], length: len })
  }

  // Choose the gold seams once: each repair adds a short path of crack lines.
  const macroCount = macroIds.size
  const nodeMacros = nodePos.map(() => [] as number[])
  macroNodes.forEach((set, m) => set.forEach((n) => nodeMacros[n]!.push(m)))
  const neighbours = macroNodes.map((set, m) => {
    const out = new Set<number>()
    set.forEach((n) => {
      if (nodeMacros[n]!.length > 1) nodeMacros[n]!.forEach((o) => o !== m && out.add(o))
    })
    return [...out]
  })
  const seamOf = new Array<number>(macroCount).fill(NO_SEAM)
  let seamCount = 0
  let covered = 0
  // Early seams start on the front, where the camera sees them.
  const frontness = macroNodes.map((set) => {
    let z = 0
    set.forEach((n) => (z += nodePos[n]!.z))
    return z / Math.max(1, set.size) + random() * 0.7
  })
  const order = [...seamOf.keys()].sort((a, b) => frontness[b]! - frontness[a]!)
  for (const startAt of order) {
    if (seamCount >= MAX_SEAMS || covered >= macroCount * MAX_GOLD_SHARE) break
    if (seamOf[startAt] !== NO_SEAM) continue
    const path = [startAt]
    const want = 2 + Math.floor(random() * 3)
    while (path.length < want) {
      const options = neighbours[path[path.length - 1]!]!.filter((m) => !path.includes(m))
      if (options.length === 0) break
      const unused = options.filter((m) => seamOf[m] === NO_SEAM)
      const pool = unused.length > 0 ? unused : options
      path.push(pool[Math.floor(random() * pool.length)]!)
    }
    for (const m of path) {
      if (seamOf[m] !== NO_SEAM) continue
      seamOf[m] = seamCount
      covered++
    }
    seamCount++
  }

  // Shards go home lowest first. A seam closes when both its shards are home.
  const rank = pieces.map((_, i) => i).sort((a, b) => pieces[a]!.centroid.y - pieces[b]!.centroid.y)
  const delay = new Array<number>(pieces.length)
  rank.forEach((piece, r) => {
    delay[piece] = ((1 - FLIGHT) * r) / Math.max(1, pieces.length - 1)
  })
  const arriveOf = segs.map((seg) => Math.max(delay[seg.owner]!, delay[seg.other]!) + FLIGHT)

  // The whole pot.
  const zero = new THREE.Vector3()
  const allSegs = segs.map((_, i) => i)
  const wholeGeometry = pieceGeometry(pieces, zero)
  const whole = new THREE.Mesh(wholeGeometry, glaze)
  whole.castShadow = true
  whole.receiveShadow = true
  const wholeRibbon = buildRibbon(segs, allSegs, zero, nodeOf, macroOf, seamOf, arriveOf)
  const crackMesh = new THREE.Mesh(wholeRibbon.geometry, cracksMat)
  const goldMesh = new THREE.Mesh(wholeRibbon.geometry, gold)
  crackMesh.frustumCulled = false
  goldMesh.frustumCulled = false
  crackMesh.visible = false
  // A crack that runs along an old gold seam shows on top of it.
  crackMesh.renderOrder = 2
  goldMesh.renderOrder = 1
  body.add(whole, crackMesh, goldMesh)

  // The shards, each with the gold seams it owns.
  const geometries: THREE.BufferGeometry[] = [wholeGeometry, wholeRibbon.geometry]
  const shards: Shard[] = pieces.map((piece, i) => {
    const geometry = pieceGeometry([piece], piece.centroid)
    const mesh = new THREE.Mesh(geometry, glaze)
    mesh.castShadow = true
    mesh.receiveShadow = true
    mesh.visible = false
    mesh.position.copy(piece.centroid)
    geometries.push(geometry)
    const own = allSegs.filter((s) => segs[s]!.owner === i)
    if (own.length > 0) {
      const ribbon = buildRibbon(segs, own, piece.centroid, nodeOf, macroOf, seamOf, arriveOf)
      const seams = new THREE.Mesh(ribbon.geometry, gold)
      seams.frustumCulled = false
      mesh.add(seams)
      geometries.push(ribbon.geometry)
    }
    group.add(mesh)
    const hull = new Float32Array(piece.hull.length)
    for (let k = 0; k < hull.length; k += 3) {
      hull[k] = piece.hull[k]! - piece.centroid.x
      hull[k + 1] = piece.hull[k + 1]! - piece.centroid.y
      hull[k + 2] = piece.hull[k + 2]! - piece.centroid.z
    }
    return {
      mesh,
      hull,
      rest: { position: piece.centroid.clone(), quaternion: new THREE.Quaternion() },
    }
  })

  // Dust: a few small grains that shrink away.
  const dustGeometry = new THREE.IcosahedronGeometry(1, 0)
  const dustMaterial = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false })
  dustMaterial.colorNode = color('#d9d5c8')
  dustMaterial.opacityNode = float(0.55)
  const dust = new THREE.InstancedMesh(dustGeometry, dustMaterial, DUST_COUNT)
  dust.frustumCulled = false
  dust.visible = false
  group.add(dust)
  const grains = Array.from({ length: DUST_COUNT }, () => ({
    position: new THREE.Vector3(),
    velocity: new THREE.Vector3(),
    life: 0,
    span: 1,
    size: 0,
  }))
  let nextGrain = 0
  let dustLive = false
  const matrix = new THREE.Matrix4()
  const unit = new THREE.Quaternion()
  const scale = new THREE.Vector3()

  function puff(at: THREE.Vector3, count: number, speed: number) {
    const out = new THREE.Vector3(at.x, 0, at.z)
    if (out.lengthSq() < 1e-6) out.set(0, 0, 1)
    out.normalize()
    for (let i = 0; i < count; i++) {
      const g = grains[nextGrain]!
      nextGrain = (nextGrain + 1) % DUST_COUNT
      g.position.copy(at)
      g.velocity
        .set((random() - 0.5) * 1.8, random() * 0.9, (random() - 0.5) * 1.8)
        .multiplyScalar(speed)
        .addScaledVector(out, speed * (0.3 + random() * 0.6))
      g.span = 0.45 + random() * 0.4
      g.life = g.span
      g.size = 0.014 + random() * 0.022
    }
    dustLive = true
    dust.visible = true
  }

  function updateDust(dt: number) {
    if (!dustLive) return
    let live = false
    grains.forEach((g, i) => {
      if (g.life > 0) {
        g.life -= dt
        g.velocity.multiplyScalar(Math.exp(-3.5 * dt))
        g.velocity.y -= 0.5 * dt
        g.position.addScaledVector(g.velocity, dt)
        live = true
      }
      const s = g.life > 0 ? g.size * Math.sqrt(g.life / g.span) : 0
      matrix.compose(g.position, unit, scale.setScalar(s))
      dust.setMatrixAt(i, matrix)
    })
    dust.instanceMatrix.needsUpdate = true
    dustLive = live
    dust.visible = live
  }

  // Cracks. Each node holds the level at which the crack reaches it.
  const reveal = new Float32Array(nodePos.length).fill(2)
  const revealAttr = wholeRibbon.geometry.getAttribute('aReveal') as THREE.BufferAttribute
  let crackTarget = 0
  let crackStart = 0
  let crackTime = CRACK_SECONDS
  const front = new THREE.Vector3(0, 0.8, 1.05)

  function spreadCracks(from: THREE.Vector3) {
    // Distances along the crack lines from the node nearest to `from`.
    const local = group.worldToLocal(from.clone())
    let source = 0
    let best = Infinity
    nodePos.forEach((p, i) => {
      const d = p.distanceToSquared(local)
      if (d < best) {
        best = d
        source = i
      }
    })
    const dist = new Float32Array(nodePos.length).fill(Infinity)
    dist[source] = 0
    const queue = [source]
    for (let head = 0; head < queue.length; head++) {
      const n = queue[head]!
      for (const link of links[n]!) {
        const d = dist[n]! + link.length
        if (d < dist[link.to]! - 1e-9) {
          dist[link.to] = d
          queue.push(link.to)
        }
      }
    }
    let far = 0
    let near = Infinity
    const known = crackTarget
    for (let i = 0; i < dist.length; i++) {
      if (dist[i] === Infinity) dist[i] = 0
      far = Math.max(far, dist[i]!)
      if (reveal[i]! >= known) near = Math.min(near, dist[i]!)
    }
    // Nodes not cracked yet open in order of distance, between the old level and 1.
    const span = Math.max(1e-6, far - near)
    for (let i = 0; i < dist.length; i++) {
      if (reveal[i]! < known) continue
      const u = Math.max(0, (dist[i]! - near) / span)
      reveal[i] = known + (0.93 - known * 0.93) * u
    }
    const array = revealAttr.array as Float32Array
    for (let v = 0; v < array.length; v++) array[v] = reveal[wholeRibbon.nodes[v]!]!
    revealAttr.needsUpdate = true
  }

  // The knock spring: a squash along Y and a tilt about X and Z.
  const spring = { squash: 0, squashV: 0, tiltX: 0, tiltXV: 0, tiltZ: 0, tiltZV: 0 }
  let springLive = false

  function updateSpring(dt: number) {
    if (!springLive) return
    const k = 260
    const c = 9
    const steps = Math.max(1, Math.ceil(dt / 0.008))
    const h = dt / steps
    for (let i = 0; i < steps; i++) {
      spring.squashV += (-k * 1.6 * spring.squash - c * 1.3 * spring.squashV) * h
      spring.squash += spring.squashV * h
      spring.tiltXV += (-k * spring.tiltX - c * spring.tiltXV) * h
      spring.tiltX += spring.tiltXV * h
      spring.tiltZV += (-k * spring.tiltZ - c * spring.tiltZV) * h
      spring.tiltZ += spring.tiltZV * h
    }
    const energy =
      Math.abs(spring.squash) +
      Math.abs(spring.tiltX) +
      Math.abs(spring.tiltZ) +
      (Math.abs(spring.squashV) + Math.abs(spring.tiltXV) + Math.abs(spring.tiltZV)) * 0.05
    if (energy < 1e-4) {
      spring.squash = spring.tiltX = spring.tiltZ = 0
      spring.squashV = spring.tiltXV = spring.tiltZV = 0
      springLive = false
    }
    body.scale.set(1 + spring.squash * 0.5, 1 - spring.squash, 1 + spring.squash * 0.5)
    body.rotation.set(spring.tiltX, 0, spring.tiltZ)
  }

  let broken = false
  let repairCount = 0
  let flight: Flight | null = null
  const lift = new THREE.Vector3()

  function showWhole(on: boolean) {
    whole.visible = on
    goldMesh.visible = on
    crackMesh.visible = on && crackLevel.value > 0
    for (const shard of shards) shard.mesh.visible = !on
  }

  function finishFlight() {
    if (!flight) return
    const done = flight
    flight = null
    repairCount = Math.min(repairCount + 1, seamCount)
    repairs.value = repairCount
    fresh.value = -1
    progress.value = 10
    molten.value = 0
    if (!done.whole) {
      showWhole(true)
      broken = false
      done.resolve()
    }
  }

  function updateFlight(dt: number) {
    if (!flight) return
    flight.elapsed += dt
    const p = Math.min(1, flight.elapsed / flight.seconds)
    if (!flight.whole) {
      shards.forEach((shard, i) => {
        const u = Math.min(1, Math.max(0, (p - delay[i]!) / FLIGHT))
        const e = easeInOut(u)
        const from = flight!.from[i]!
        const rest = shard.rest.position
        // The arc rises and swings out, more for shards that come from far away.
        const reach = Math.min(1, from.position.distanceTo(rest) / 1.2)
        lift.set(rest.x, 0, rest.z).multiplyScalar(0.3).setY(0.55)
        shard.mesh.position
          .lerpVectors(from.position, rest, e)
          .addScaledVector(lift, Math.sin(Math.PI * e) * reach)
        shard.mesh.quaternion.slerpQuaternions(from.quaternion, shard.rest.quaternion, e)
      })
      molten.value = Math.min(1, flight.elapsed / 0.35) * (1 - smooth(0.9, 1, p))
      progress.value = p
      if (p >= 1) {
        for (const shard of shards) {
          shard.mesh.position.copy(shard.rest.position)
          shard.mesh.quaternion.copy(shard.rest.quaternion)
        }
        showWhole(true)
        broken = false
        flight.whole = true
        flight.elapsed = 0
        flight.resolve()
      }
      return
    }
    progress.value = 1 + flight.elapsed / COOL_SECONDS
    if (flight.elapsed >= COOL_SECONDS) finishFlight()
  }

  const vessel: Vessel = {
    group,
    cavity: { radius: CAVITY_R, floorY: FLOOR_Y, height: CAVITY_DEPTH },
    slot: new THREE.Vector3(0, TOP_Y + 0.3, 0),

    setCracks(level, from) {
      const next = Math.min(1, Math.max(0, level))
      if (next === crackTarget) return
      if (next > crackTarget) spreadCracks(from ?? front)
      crackTarget = next
      crackStart = crackLevel.value
      crackTime = 0
      if (next === 0) reveal.fill(2)
    },

    hit(at, strength) {
      const s = Math.min(1, Math.max(0, strength))
      const local = group.worldToLocal(at.clone())
      if (!broken) {
        const push = new THREE.Vector3(-local.x, 0, -local.z)
        if (push.lengthSq() > 1e-6) push.normalize()
        spring.squashV += 1.1 * s
        spring.tiltXV += push.z * 1.3 * s
        spring.tiltZV -= push.x * 1.3 * s
        springLive = true
      }
      puff(local, Math.round((high ? 10 : 5) * (0.5 + s)), 0.5 + s * 0.5)
    },

    shatter() {
      if (flight) finishFlight()
      if (!broken) {
        broken = true
        spring.squash = spring.tiltX = spring.tiltZ = 0
        spring.squashV = spring.tiltXV = spring.tiltZV = 0
        body.scale.setScalar(1)
        body.rotation.set(0, 0, 0)
        for (const shard of shards) {
          shard.mesh.position.copy(shard.rest.position)
          shard.mesh.quaternion.copy(shard.rest.quaternion)
        }
        showWhole(false)
        // The cracks became real edges; the repaired pot starts clean.
        crackTarget = 0
        crackLevel.value = 0
        crackTime = CRACK_SECONDS
        reveal.fill(2)
        crackMesh.visible = false
      }
      return shards
    },

    reassemble(seconds) {
      if (flight) finishFlight()
      if (!broken) return Promise.resolve()
      return new Promise<void>((resolve) => {
        flight = {
          seconds: Math.max(0.05, seconds),
          elapsed: 0,
          whole: false,
          from: shards.map((shard) => ({
            position: shard.mesh.position.clone(),
            quaternion: shard.mesh.quaternion.clone(),
          })),
          resolve,
        }
        fresh.value = repairCount < seamCount ? repairCount : -1
        progress.value = 0
      })
    },

    setColor(body, band) {
      tintFrom.body.copy(bodyTint.value)
      tintFrom.band.copy(bandTint.value)
      tintTo.body.set(body)
      tintTo.band.set(band)
      tintTime = 0
    },

    setRepairs(count) {
      repairCount = Math.min(seamCount, Math.max(0, Math.floor(count)))
      repairs.value = repairCount
    },

    get broken() {
      return broken
    },

    update(dt) {
      if (crackTime < CRACK_SECONDS) {
        crackTime = Math.min(CRACK_SECONDS, crackTime + dt)
        const u = crackTime / CRACK_SECONDS
        crackLevel.value = crackStart + (crackTarget - crackStart) * (1 - Math.pow(1 - u, 3))
        crackMesh.visible = !broken && crackLevel.value > 0
      }
      if (tintTime < TINT_SECONDS) {
        tintTime = Math.min(TINT_SECONDS, tintTime + dt)
        const u = tintTime / TINT_SECONDS
        bodyTint.value.lerpColors(tintFrom.body, tintTo.body, u)
        bandTint.value.lerpColors(tintFrom.band, tintTo.band, u)
      }
      updateSpring(dt)
      updateFlight(dt)
      updateDust(dt)
    },

    dispose() {
      if (flight) finishFlight()
      ctx.scene.remove(group)
      for (const geometry of geometries) geometry.dispose()
      dustGeometry.dispose()
      dust.dispose()
      for (const material of [glaze, cracksMat, gold, dustMaterial]) material.dispose()
    },
  }
  return vessel
}

function smooth(a: number, b: number, x: number): number {
  const u = Math.min(1, Math.max(0, (x - a) / (b - a)))
  return u * u * (3 - 2 * u)
}

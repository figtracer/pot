// The lab for coins.ts and physics.ts: a small stage, a stand-in pot and buttons.
//
// URL parameters, for screenshots of one state:
//   webgl       force the WebGL2 backend
//   low         use the low quality setting
//   n=60        coins at the start, shared evenly by the kinds (placed at once unless `drop` is set)
//   counts=30,20,5,5   coins of each kind at the start, in place of `n`
//   view=face   a close look at one coin; `edge` looks at its side, `top` into the pot,
//               `kinds` shows one coin of each kind face-on, apart from the pot
//   act=explode|payout|gather|cycle   an action to run after `at` seconds (default 1)
//   kind=1      with `act=payout`: only coins of this kind leave
//   ff=2        run the action, if any, at once and the scene 2 seconds ahead
//   bench       show how long placing took and the CPU cost of a frame

import * as THREE from 'three/webgpu'
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'
import { createCoins } from '../src/scene/coins'
import { createPhysics } from '../src/scene/physics'
import type { Body, CoinKind, Ctx, Shard } from '../src/scene/types'

const params = new URLSearchParams(window.location.search)
const canvas = document.querySelector<HTMLCanvasElement>('#view')!
const panel = document.querySelector<HTMLDivElement>('#panel')!
const info = document.querySelector<HTMLDivElement>('#info')!

const renderer = new THREE.WebGPURenderer({
  canvas,
  antialias: true,
  forceWebGL: params.has('webgl'),
})
await renderer.init()
const isWebGPU = (renderer.backend as { isWebGPUBackend?: boolean }).isWebGPUBackend === true
const quality: Ctx['quality'] = isWebGPU && !params.has('low') ? 'high' : 'low'
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
renderer.toneMapping = THREE.NeutralToneMapping
renderer.shadowMap.enabled = true
renderer.shadowMap.type = quality === 'high' ? THREE.VSMShadowMap : THREE.PCFShadowMap

const scene = new THREE.Scene()
scene.background = new THREE.Color(0x141617)
const camera = new THREE.PerspectiveCamera(32, 1, 0.1, 80)

// The same reflections and lights as the real stage, so the coin looks the same here.
const pmrem = new THREE.PMREMGenerator(renderer)
scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture
scene.environmentIntensity = 0.3
const key = new THREE.DirectionalLight(0xfff0dc, 1.85)
key.position.set(3.4, 6.5, 4.2)
key.castShadow = true
key.shadow.mapSize.setScalar(2048)
key.shadow.camera.near = 1
key.shadow.camera.far = 20
key.shadow.camera.left = key.shadow.camera.bottom = -5
key.shadow.camera.right = key.shadow.camera.top = 5
key.shadow.radius = 4
key.shadow.bias = -0.0003
key.shadow.normalBias = 0.03
const rim = new THREE.DirectionalLight(0xa9c6ff, 1.1)
rim.position.set(-4.5, 3.6, -5)
scene.add(key, rim, new THREE.HemisphereLight(0xd6dccd, 0x141617, 0.25))

const floor = new THREE.Mesh(
  new THREE.PlaneGeometry(40, 40),
  new THREE.MeshStandardMaterial({ color: 0x232421, roughness: 0.9 }),
)
floor.rotation.x = -Math.PI / 2
floor.receiveShadow = true
scene.add(floor)

// The stand-in pot: an open cylinder with a raised floor inside.
const cavity = { radius: 0.72, floorY: 1.1, height: 0.5 }
const slot = new THREE.Vector3(0, 1.9, 0)
const rimY = cavity.floorY + cavity.height
const ceramic = new THREE.MeshStandardMaterial({
  color: 0xecebe2,
  roughness: 0.45,
  side: THREE.DoubleSide,
})
const pot = new THREE.Group()
const wall = new THREE.Mesh(
  new THREE.CylinderGeometry(cavity.radius + 0.04, cavity.radius + 0.04, rimY, 64, 1, true),
  ceramic,
)
wall.position.y = rimY / 2
const base = new THREE.Mesh(new THREE.CircleGeometry(cavity.radius + 0.04, 64), ceramic)
base.rotation.x = -Math.PI / 2
base.position.y = cavity.floorY - 0.005
for (const part of [wall, base]) part.castShadow = part.receiveShadow = true
pot.add(wall, base)
scene.add(pot)

const ctx: Ctx = { renderer, scene, camera, quality }
const physics = await createPhysics()
physics.setContainer(cavity)
const kinds: CoinKind[] = [
  { color: '#2775CA', mark: '$' },
  { color: '#2f9e6f', mark: 'P' },
  { color: '#e0873a', mark: 'β' },
  { color: '#8a6fd1', mark: 'θ' },
]
const builtFrom = performance.now()
const coins = await createCoins(ctx, physics, { cavity, slot }, kinds)
const builtIn = performance.now() - builtFrom

/** Shares `n` coins between the kinds as evenly as it can; the first kinds get the rest. */
const share = (n: number) =>
  kinds.map((_, k) => Math.floor((n + kinds.length - 1 - k) / kinds.length))

// Box shards stand in for the broken pot: two rings of flat pieces where the wall is.
const shardGroup = new THREE.Group()
scene.add(shardGroup)
let shards: { shard: Shard; body: Body }[] = []

function breakPot() {
  if (!pot.visible) return
  pot.visible = false
  physics.setContainer(null)
  const perRing = 14
  for (let i = 0; i < perRing * 2; i++) {
    const high = i >= perRing
    const geometry = new THREE.BoxGeometry(0.34, high ? 0.75 : 0.8, 0.06)
    const mesh = new THREE.Mesh(geometry, ceramic)
    const angle = ((i + (high ? 0.5 : 0)) / perRing) * Math.PI * 2
    mesh.position.set(
      Math.cos(angle) * (cavity.radius + 0.04),
      high ? 1.2 : 0.4,
      Math.sin(angle) * (cavity.radius + 0.04),
    )
    mesh.rotation.y = Math.PI / 2 - angle
    mesh.castShadow = mesh.receiveShadow = true
    shardGroup.add(mesh)
    const shard: Shard = {
      mesh,
      hull: new Float32Array(geometry.getAttribute('position').array),
      rest: { position: mesh.position.clone(), quaternion: mesh.quaternion.clone() },
    }
    shards.push({ shard, body: physics.addShard(shard) })
  }
  physics.explode(new THREE.Vector3(0, 1, 0), 1)
}

function mendPot() {
  for (const { shard, body } of shards) {
    physics.remove(body)
    shardGroup.remove(shard.mesh)
    shard.mesh.geometry.dispose()
  }
  shards = []
  pot.visible = true
  physics.setContainer(cavity)
}

const away = new THREE.Vector3(5, 3.2, 1)
const wait = (seconds: number) => new Promise((done) => setTimeout(done, seconds * 1000))

async function cycle() {
  breakPot()
  await wait(1.6)
  await coins.payOut(8, away)
  await coins.gather()
  mendPot()
  coins.release()
}

const payKind = params.has('kind') ? Number(params.get('kind')) : undefined
const payOut = (n: number, kind?: number) =>
  coins.payOut(n, away, kind).then(() => console.log('paid'))

const actions: Record<string, () => unknown> = {
  'count 0': () => coins.setCounts(share(0)),
  'count 5': () => coins.setCounts(share(5)),
  'count 20': () => coins.setCounts(share(20)),
  'count 60': () => coins.setCounts(share(60)),
  'count 80': () => coins.setCounts(share(80)),
  '40 at once': () => coins.setCounts(share(40), { instant: true }),
  'uneven 30 6 3 1': () => coins.setCounts([30, 6, 3, 1]),
  'only $': () => coins.setCounts([20, 0, 0, 0]),
  rattle: () => coins.rattle(1),
  explode: breakPot,
  'pay out 8': () => payOut(8),
  ...Object.fromEntries(kinds.map((kind, k) => [`pay out 4 ${kind.mark}`, () => payOut(4, k)])),
  gather: () => coins.gather().then(() => console.log('gathered')),
  release: () => {
    mendPot()
    coins.release()
  },
  'full cycle': cycle,
}
for (const [label, run] of Object.entries(actions)) {
  const button = document.createElement('button')
  button.textContent = label
  button.onclick = run
  panel.appendChild(button)
}

const view = params.get('view')
const target = new THREE.Vector3(0, 0.9, 0)
if (view === 'kinds') {
  // One plain coin of each kind in a row on the bench, with the shape and material of the real ones.
  kinds.forEach((_, k) => {
    const source = scene.getObjectByName(`coins-${k}`) as THREE.InstancedMesh
    const coin = new THREE.Mesh(source.geometry, source.material)
    coin.position.set((k - (kinds.length - 1) / 2) * 0.4, 0.015, 2)
    coin.castShadow = coin.receiveShadow = true
    scene.add(coin)
  })
  camera.position.set(0, 2, 2.3)
  target.set(0, 0, 2)
} else if (view === 'face') {
  camera.position.set(0.05, cavity.floorY + 0.75, 0.42)
  target.set(0, cavity.floorY, 0)
} else if (view === 'edge') {
  camera.position.set(0.1, cavity.floorY + 0.16, 0.6)
  target.set(0, cavity.floorY, 0)
} else if (view === 'top') {
  camera.position.set(0, 4.2, 2.6)
  target.set(0, 1.2, 0)
} else {
  camera.position.set(0, 4.6, 8.2)
}
camera.lookAt(target)

function resize() {
  const width = window.innerWidth
  const height = window.innerHeight
  renderer.setSize(width, height, false)
  camera.aspect = width / height
  camera.updateProjectionMatrix()
}
window.addEventListener('resize', resize)
resize()

const startedAt = performance.now()
const close = view === 'face' || view === 'edge'
const first = params.has('counts')
  ? params.get('counts')!.split(',').map(Number)
  : share(Number(params.get('n') ?? (view === 'kinds' ? 0 : close ? 1 : 24)))
coins.setCounts(first, { instant: !params.has('drop') })

const placedIn = performance.now() - startedAt

const backend = `${isWebGPU ? 'WebGPU' : 'WebGL2'} ${quality}`
const tally = () =>
  `coins ${coins.count}: ` + kinds.map((kind, k) => `${kind.mark} ${coins.countOf(k)}`).join('  ')

const acts: Record<string, () => unknown> = {
  explode: breakPot,
  payout: () => payOut(8, payKind),
  gather: actions.gather!,
}
const act = params.get('act') ?? ''
if (params.has('ff')) {
  acts[act]?.()
  for (let t = 0; t < Number(params.get('ff')); t += 1 / 60) {
    physics.step(1 / 60)
    coins.update(1 / 60, t)
  }
} else if (act) {
  const run = { ...acts, cycle }[act]
  setTimeout(() => run?.(), Number(params.get('at') ?? 1) * 1000)
}
// The frame loop writes this line again; a screenshot of one state shows it as it is here.
info.textContent = `${backend}  ${tally()}  built in ${builtIn.toFixed(0)} ms`

// `bench` times the CPU side of a frame: the world step plus the coin update.
if (params.has('bench')) {
  const from = performance.now()
  for (let i = 0; i < 300; i++) {
    physics.step(1 / 60)
    coins.update(1 / 60, i / 60)
  }
  const each = (performance.now() - from) / 300
  info.textContent =
    `${backend}  ${tally()}  built in ${builtIn.toFixed(0)} ms, ` +
    `placed in ${placedIn.toFixed(0)} ms, ${each.toFixed(2)} ms per frame on the CPU`
}

// For driving the lab from the console: `lab.advance(2)` runs two seconds at once.
Object.assign(window, {
  lab: {
    coins,
    kinds,
    physics,
    scene,
    actions,
    advance(seconds: number) {
      const from = performance.now()
      const steps = Math.round(seconds * 60)
      for (let i = 0; i < steps; i++) {
        physics.step(1 / 60)
        coins.update(1 / 60, i / 60)
      }
      renderer.render(scene, camera)
      return (performance.now() - from) / Math.max(1, steps)
    },
  },
})

let last = performance.now()
let frames = 0
let since = last
let busy = 0
renderer.setAnimationLoop((now: number) => {
  const dt = Math.min((now - last) / 1000, 1 / 30)
  last = now
  const from = performance.now()
  physics.step(dt)
  coins.update(dt, now / 1000)
  renderer.render(scene, camera)
  busy += performance.now() - from
  frames++
  if (now - since > 500 && !params.has('bench')) {
    const fps = (frames * 1000) / (now - since)
    const cpu = busy / frames
    info.textContent =
      `${backend}  ${tally()}  ${fps.toFixed(0)} fps  ${cpu.toFixed(2)} ms on the CPU  ` +
      `built in ${builtIn.toFixed(0)} ms, placed in ${placedIn.toFixed(0)} ms`
    frames = 0
    busy = 0
    since = now
  }
})

// Lab for the vessel: a small renderer, floor and lights, the pot, and buttons
// for each vessel call. URL parameters set one state for a screenshot:
// `state` (whole, cracked, shattered, reassembling, repaired), `level`, `t`,
// `repairs`, `q=low`, `webgl`, `az` and `el` (camera angles in degrees),
// `dist`, `coins`, `bar=0`.

import * as THREE from 'three/webgpu'
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'
import { createVessel } from '../src/scene/vessel'
import type { Ctx, Shard } from '../src/scene/types'

const params = new URLSearchParams(window.location.search)
const number = (name: string, fallback: number) => {
  const raw = params.get(name)
  return raw === null || Number.isNaN(Number(raw)) ? fallback : Number(raw)
}

const canvas = document.querySelector<HTMLCanvasElement>('#stage')!
const bar = document.querySelector<HTMLDivElement>('#bar')!
const info = document.querySelector<HTMLDivElement>('#info')!

const renderer = new THREE.WebGPURenderer({
  canvas,
  antialias: true,
  forceWebGL: params.has('webgl'),
})
await renderer.init()
renderer.setPixelRatio(Math.min(2, window.devicePixelRatio))
renderer.toneMapping = THREE.ACESFilmicToneMapping
renderer.toneMappingExposure = 1
renderer.shadowMap.enabled = true
renderer.shadowMap.type = THREE.PCFShadowMap

const scene = new THREE.Scene()
scene.background = new THREE.Color(0x141617)
const pmrem = new THREE.PMREMGenerator(renderer)
scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture
scene.environmentIntensity = 0.4

const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 100)
const az = (number('az', 0) * Math.PI) / 180
const el = (number('el', 27) * Math.PI) / 180
const dist = number('dist', 9)
const target = new THREE.Vector3(0, 0.8, 0)
camera.position.set(
  target.x + dist * Math.cos(el) * Math.sin(az),
  target.y + dist * Math.sin(el),
  target.z + dist * Math.cos(el) * Math.cos(az),
)
camera.lookAt(target)

const floor = new THREE.Mesh(
  new THREE.PlaneGeometry(40, 40),
  new THREE.MeshStandardMaterial({ color: 0x1b1e1f, roughness: 0.8 }),
)
floor.rotation.x = -Math.PI / 2
floor.receiveShadow = true
scene.add(floor)

const key = new THREE.DirectionalLight(0xfff4e6, 1.7)
key.position.set(-3, 6, 4)
key.castShadow = true
key.shadow.mapSize.set(2048, 2048)
key.shadow.camera.left = key.shadow.camera.bottom = -4
key.shadow.camera.right = key.shadow.camera.top = 4
key.shadow.bias = -0.0004
key.shadow.normalBias = 0.02
scene.add(key)
const rim = new THREE.DirectionalLight(0xdfe8ff, 0.9)
rim.position.set(4, 3, -5)
scene.add(rim)

const quality: Ctx['quality'] = params.get('q') === 'low' ? 'low' : 'high'
const vessel = await createVessel({ renderer, scene, camera, quality })

// Stand-in coins, so the depth of the hollow can be judged.
const coinCount = number('coins', 0)
if (coinCount > 0) {
  const coins = new THREE.InstancedMesh(
    new THREE.CylinderGeometry(0.16, 0.16, 0.03, 24),
    new THREE.MeshStandardMaterial({ color: 0x2775ca, metalness: 0.7, roughness: 0.35 }),
    coinCount,
  )
  const m = new THREE.Matrix4()
  const q = new THREE.Quaternion()
  const e = new THREE.Euler()
  const { radius, floorY } = vessel.cavity
  for (let i = 0; i < coinCount; i++) {
    const a = i * 2.4
    const r = (radius - 0.17) * Math.sqrt(((i * 7) % 11) / 11)
    e.set(Math.sin(i * 1.7) * 0.25, a, Math.cos(i * 2.3) * 0.25)
    const y = floorY + 0.02 + (i / coinCount) * 0.36
    m.compose(
      new THREE.Vector3(Math.sin(a) * r, y, Math.cos(a) * r),
      q.setFromEuler(e),
      new THREE.Vector3(1, 1, 1),
    )
    coins.setMatrixAt(i, m)
  }
  coins.castShadow = true
  coins.receiveShadow = true
  scene.add(coins)
}

// A fake tumble for the shards, in place of the physics part.
type Tumble = { shard: Shard; velocity: THREE.Vector3; axis: THREE.Vector3; spin: number }
let tumble: Tumble[] = []

function shatter() {
  const shards = vessel.shatter()
  tumble = shards.map((shard, i) => {
    const p = shard.rest.position
    const out = new THREE.Vector3(p.x, 0, p.z)
    if (out.lengthSq() > 1e-6) out.normalize()
    const k = Math.sin(i * 12.9898) * 43758.5453
    const r = k - Math.floor(k)
    return {
      shard,
      velocity: out.multiplyScalar(1.6 + r * 1.6).setY(1.2 + r * 2 + p.y),
      axis: new THREE.Vector3(Math.sin(i * 3.1), Math.cos(i * 1.7), Math.sin(i * 5.3)).normalize(),
      spin: 2 + r * 5,
    }
  })
}

const turn = new THREE.Quaternion()
function stepTumble(dt: number) {
  for (const t of tumble) {
    const mesh = t.shard.mesh
    if (mesh.position.y <= 0.12 && t.velocity.y <= 0) {
      t.velocity.multiplyScalar(Math.exp(-6 * dt)).setY(0)
      t.spin *= Math.exp(-6 * dt)
      mesh.position.y = 0.12
    } else {
      t.velocity.y -= 9.8 * dt
    }
    mesh.position.addScaledVector(t.velocity, dt)
    mesh.quaternion.premultiply(turn.setFromAxisAngle(t.axis, t.spin * dt))
  }
}

function reassemble(seconds: number) {
  tumble = []
  return vessel.reassemble(seconds)
}

let repairsShown = number('repairs', 0)
vessel.setRepairs(repairsShown)

const button = (label: string, run: () => void) => {
  const b = document.createElement('button')
  b.textContent = label
  b.onclick = run
  bar.appendChild(b)
}
const front = new THREE.Vector3(0, 0.9, 1.05)
for (const level of [0, 0.33, 0.66, 1]) button(`cracks ${level}`, () => vessel.setCracks(level))
button('cracks from back', () => vessel.setCracks(0.5, new THREE.Vector3(0, 1.2, -1)))
button('hit soft', () => vessel.hit(front, 0.3))
button('hit hard', () => vessel.hit(new THREE.Vector3(0.8, 1.0, 0.6), 1))
button('shatter', shatter)
button('reassemble', () => void reassemble(2.4))
button('repairs +1', () => vessel.setRepairs(++repairsShown))
button('repairs 0', () => vessel.setRepairs((repairsShown = 0)))
button('repairs 40', () => vessel.setRepairs((repairsShown = 40)))
if (params.get('bar') === '0') bar.style.display = 'none'

// Bring the scene to the state asked for in the URL, in fixed steps.
const state = params.get('state') ?? 'whole'
const t = number('t', 0.6)
const run = (seconds: number, each?: (dt: number) => void) => {
  const dt = 1 / 120
  for (let s = 0; s < seconds; s += dt) {
    each?.(dt)
    vessel.update(dt, s)
  }
}
let frozen = false
if (state === 'cracked') {
  vessel.setCracks(number('level', 0.5))
  run(t)
  frozen = true
} else if (state === 'hit') {
  vessel.hit(front, 1)
  run(t)
  frozen = true
} else if (state === 'shattered') {
  shatter()
  run(t, stepTumble)
  frozen = true
} else if (state === 'reassembling' || state === 'repaired') {
  shatter()
  run(1.2, stepTumble)
  void reassemble(2.4)
  run(state === 'repaired' ? 6 : t)
  frozen = true
}

function resize() {
  const w = window.innerWidth
  const h = window.innerHeight
  renderer.setSize(w, h, false)
  camera.aspect = w / h
  camera.updateProjectionMatrix()
}
window.addEventListener('resize', resize)
resize()

let last = performance.now()
let frames = 0
let since = last
renderer.setAnimationLoop((now: number) => {
  const dt = Math.min(1 / 30, (now - last) / 1000)
  last = now
  if (!frozen) {
    stepTumble(dt)
    vessel.update(dt, now / 1000)
  }
  renderer.render(scene, camera)
  frames++
  if (now - since > 500) {
    const backend = (renderer.backend as { isWebGPUBackend?: boolean }).isWebGPUBackend
    const calls = renderer.info.render.drawCalls
    const fps = Math.round((frames * 1000) / (now - since))
    info.textContent = `${backend ? 'WebGPU' : 'WebGL2'} · ${quality} · ${fps} fps · ${calls} calls · broken ${vessel.broken}`
    frames = 0
    since = now
  }
})

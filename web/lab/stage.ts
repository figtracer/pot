// Lab for the stage: mounts it with placeholder objects and buttons for each call.

import * as THREE from 'three/webgpu'
import { createStage } from '../src/scene/stage'

const canvas = document.querySelector<HTMLCanvasElement>('#stage')!
const bar = document.querySelector<HTMLDivElement>('#bar')!
const info = document.querySelector<HTMLDivElement>('#info')!

const stage = await createStage(canvas)
const { scene, renderer, quality } = stage.ctx

// A cream pot stand-in with an open mouth, made on a lathe.
const profile = [
  [0.0, 0.0],
  [0.62, 0.0],
  [0.95, 0.3],
  [1.08, 0.75],
  [0.98, 1.2],
  [0.7, 1.52],
  [0.74, 1.68],
  [0.66, 1.68],
  [0.62, 1.52],
  [0.9, 1.18],
  [1.0, 0.75],
  [0.88, 0.34],
  [0.58, 0.08],
  [0.0, 0.08],
].map(([x, y]) => new THREE.Vector2(x, y))
const pot = new THREE.Mesh(
  new THREE.LatheGeometry(profile, 64),
  new THREE.MeshPhysicalMaterial({
    color: 0xecebe2,
    roughness: 0.35,
    clearcoat: 0.6,
    clearcoatRoughness: 0.2,
    side: THREE.DoubleSide,
  }),
)
pot.castShadow = true
pot.receiveShadow = true
scene.add(pot)

// Blue coins: a pile inside and a few on the floor.
const coinGeometry = new THREE.CylinderGeometry(0.2, 0.2, 0.035, 32)
const coinMaterial = new THREE.MeshStandardMaterial({
  color: 0x2775ca,
  metalness: 0.85,
  roughness: 0.3,
})
const spots: [number, number, number, number][] = [
  [0, 1.36, 0, 0.1],
  [0.3, 1.4, 0.2, -0.3],
  [-0.35, 1.39, -0.1, 0.4],
  [0.1, 1.44, -0.35, 0.2],
  [1.7, 0.02, 0.9, 0],
  [2.0, 0.055, 1.0, 0],
  [-1.8, 0.2, 1.2, 1.5],
]
for (const [x, y, z, tilt] of spots) {
  const coin = new THREE.Mesh(coinGeometry, coinMaterial)
  coin.position.set(x, y, z)
  coin.rotation.z = tilt
  coin.castShadow = true
  coin.receiveShadow = true
  scene.add(coin)
}

// A gold ring that glows, to check the bloom.
const seam = new THREE.Mesh(
  new THREE.TorusGeometry(1.085, 0.012, 8, 96),
  new THREE.MeshStandardMaterial({
    color: 0xd9a441,
    metalness: 1,
    roughness: 0.25,
    emissive: 0xffb84d,
    emissiveIntensity: 2.5,
  }),
)
seam.rotation.x = Math.PI / 2
seam.position.y = 0.75
scene.add(seam)

const button = (label: string, run: () => void) => {
  const el = document.createElement('button')
  el.textContent = label
  el.addEventListener('click', run)
  bar.appendChild(el)
}

const front = new THREE.Vector3(0.4, 0.9, 1.15)
button('shake 0.4', () => stage.shake(0.4))
button('shake 1', () => stage.shake(1))
button('flash warm', () => stage.flash(front, 0xffc46b, 1))
button('flash white', () => stage.flash(new THREE.Vector3(-0.8, 1.2, 0.9), 0xffffff, 0.6))
button('idle', () => stage.frame('idle'))
button('tense', () => stage.frame('tense'))
button('wide', () => stage.frame('wide'))
button('offset left', () => stage.offset(-0.2, 0))
button('offset right', () => stage.offset(0.2, 0))
button('offset up', () => stage.offset(0, 0.15))
button('offset none', () => stage.offset(0, 0))
button('dispose', () => stage.dispose())

// A click on the pot's bounds flashes at the picked point.
canvas.addEventListener('click', (event) => {
  const at = stage.pick(event as PointerEvent)
  if (at) stage.flash(at, 0xe4edc2, 0.8)
})

// Start-up state from the address, so a headless screenshot can show each mode.
const query = new URLSearchParams(window.location.search)
const mode = query.get('frame')
if (mode === 'idle' || mode === 'tense' || mode === 'wide') stage.frame(mode)
if (query.has('offset')) stage.offset(Number(query.get('offset')), 0)
if (query.has('flash')) stage.flash(front, 0xffc46b, 1)

// Real frame rate, from the wall clock. The stage caps its own step.
let frames = 0
let since = performance.now()
const backend = (renderer.backend as { isWebGPUBackend?: boolean }).isWebGPUBackend
stage.onFrame(() => {
  frames += 1
  const span = performance.now() - since
  if (span < 500) return
  const fps = Math.round((frames * 1000) / span)
  info.textContent = `${backend ? 'WebGPU' : 'WebGL2'} · ${quality} · ${fps} fps`
  frames = 0
  since = performance.now()
})

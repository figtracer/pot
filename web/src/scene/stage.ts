// The stage: renderer, camera rig, studio light, floor, post-processing and the frame loop.

import * as THREE from 'three/webgpu'
import {
  color,
  float,
  length,
  pass,
  positionWorld,
  reflector,
  renderOutput,
  smoothstep,
  vec3,
  vec4,
} from 'three/tsl'
import { bloom } from 'three/addons/tsl/display/BloomNode.js'
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'
import type { CreateStage, Ctx, Stage } from './types'

type Mode = 'idle' | 'tense' | 'wide'
type Pose = { dist: number; el: number; targetY: number; sway: number }

const PAGE = 0x0b0b0d
const DEG = Math.PI / 180

// Camera poses. `el` is the elevation, `sway` scales the slow idle orbit.
const POSES: Record<Mode, Pose> = {
  idle: { dist: 8.4, el: 27 * DEG, targetY: 0.8, sway: 1 },
  tense: { dist: 7.2, el: 24 * DEG, targetY: 0.88, sway: 0.35 },
  wide: { dist: 11.5, el: 30 * DEG, targetY: 0.95, sway: 0.6 },
}

const FOV = 30
const MAX_DT = 1 / 30
const DRAG_AZ = 50 * DEG
const DRAG_EL = 10 * DEG
const POT_RADIUS = 1.1
const POT_HEIGHT = 1.7

// Moves `from` toward `to` at `rate` per second, independent of the frame rate.
function damp(from: number, to: number, rate: number, dt: number): number {
  return from + (to - from) * (1 - Math.exp(-rate * dt))
}

function isPhone(): boolean {
  const coarse = window.matchMedia('(pointer: coarse)').matches
  const small = Math.min(window.innerWidth, window.screen.width) < 720
  return coarse || small
}

export const createStage: CreateStage = async (canvas) => {
  // `?webgl` in the page address forces the WebGL2 backend, for testing.
  const forceWebGL = /[?&]webgl\b/.test(window.location.search)
  const renderer = new THREE.WebGPURenderer({ canvas, antialias: true, alpha: true, forceWebGL })
  await renderer.init()

  const isWebGPU = (renderer.backend as { isWebGPUBackend?: boolean }).isWebGPUBackend === true
  const quality: Ctx['quality'] = isWebGPU && !isPhone() ? 'high' : 'low'
  const high = quality === 'high'
  const maxPixelRatio = high ? 2 : 1.5

  renderer.setClearColor(0x000000, 0)
  renderer.outputColorSpace = THREE.SRGBColorSpace
  renderer.toneMapping = THREE.NeutralToneMapping
  renderer.toneMappingExposure = 1
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = high ? THREE.VSMShadowMap : THREE.PCFShadowMap

  canvas.style.display = 'block'
  canvas.style.width = '100%'
  canvas.style.height = '100%'
  canvas.style.touchAction = 'pan-y'

  const scene = new THREE.Scene()
  const camera = new THREE.PerspectiveCamera(FOV, 1, 0.1, 80)

  // Reflections for glaze and metal. The background itself stays empty.
  const pmrem = new THREE.PMREMGenerator(renderer)
  const room = new RoomEnvironment()
  const envTarget = pmrem.fromScene(room, 0.04)
  room.dispose()
  pmrem.dispose()
  scene.environment = envTarget.texture
  scene.environmentIntensity = 0.42

  // Warm key light from the front right. It casts the only shadows.
  const key = new THREE.DirectionalLight(0xf7f5ff, 1.85)
  key.position.set(3.4, 6.5, 4.2)
  key.castShadow = true
  key.shadow.mapSize.setScalar(high ? 2048 : 1024)
  key.shadow.camera.near = 1
  key.shadow.camera.far = 20
  key.shadow.camera.left = -5
  key.shadow.camera.right = 5
  key.shadow.camera.top = 5
  key.shadow.camera.bottom = -5
  key.shadow.radius = high ? 5 : 3
  key.shadow.blurSamples = 12
  key.shadow.bias = high ? -0.0002 : -0.0006
  key.shadow.normalBias = 0.03

  // Cool rim light from behind, and a low fill so shadows do not go black.
  const rim = new THREE.DirectionalLight(0xb9b4ff, 1.25)
  rim.position.set(-4.5, 3.6, -5)
  const fill = new THREE.HemisphereLight(0xdcdce6, PAGE, 0.25)
  scene.add(key, key.target, rim, fill)

  // The floor fades to nothing, so the page colour shows and no horizon is seen.
  const reach = length(positionWorld.xz)
  const fade = smoothstep(float(7), float(1.6), reach)
  const contact = smoothstep(float(0.5), float(1.9), reach).mul(0.3).add(0.7)
  const floorMaterial = new THREE.MeshStandardNodeMaterial({ transparent: true })
  floorMaterial.colorNode = color(0x18181b).mul(contact)
  floorMaterial.opacityNode = fade
  floorMaterial.roughness = 0.9
  floorMaterial.metalness = 0
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(40, 40), floorMaterial)
  floor.rotation.x = -Math.PI / 2
  floor.receiveShadow = true
  floor.renderOrder = -1
  scene.add(floor)

  // A faint mirror image on the floor, on the high path only.
  if (high) {
    // Half size is enough on a dense screen. On a plain one it shows steps.
    const resolutionScale = window.devicePixelRatio >= 2 ? 0.5 : 1
    const mirror = reflector({ resolutionScale, bounces: false })
    floor.add(mirror.target)
    const near = smoothstep(float(4.5), float(0.6), reach)
    floorMaterial.emissiveNode = mirror.rgb.mul(near).mul(0.016)
  }

  // A small pool of lights for `flash`. They stay in the scene so shaders do not rebuild.
  const flashes = Array.from({ length: high ? 4 : 2 }, () => {
    const light = new THREE.PointLight(0xffffff, 0, 3.5, 2)
    scene.add(light)
    return light
  })
  let nextFlash = 0

  // Post-processing. Tone mapping happens here, then the page colour goes behind the scene.
  const scenePass = pass(scene, camera)
  const sceneColor = scenePass.getTextureNode('output')
  const glow = high ? bloom(sceneColor, 0.2, 0.5, 1.5) : null
  const hdr = glow ? sceneColor.rgb.add(glow.rgb) : sceneColor.rgb
  const mapped = renderOutput(vec4(hdr, 1), THREE.NeutralToneMapping, THREE.SRGBColorSpace)
  // The page colour is written as it is, already in sRGB.
  const page = new THREE.Color(PAGE).convertLinearToSRGB()
  const behind = vec3(page.r, page.g, page.b).mul(sceneColor.a.oneMinus())
  const pipeline = new THREE.RenderPipeline(renderer, vec4(mapped.rgb.add(behind), 1))
  pipeline.outputColorTransform = false

  // Size follows the parent of the canvas.
  const holder = canvas.parentElement ?? canvas
  let width = 1
  let height = 1
  let viewDirty = true
  const resize = () => {
    width = Math.max(1, holder.clientWidth)
    height = Math.max(1, holder.clientHeight)
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, maxPixelRatio))
    renderer.setSize(width, height, false)
    camera.aspect = width / height
    camera.updateProjectionMatrix()
    viewDirty = true
  }
  const resizeObserver = new ResizeObserver(resize)
  resizeObserver.observe(holder)
  resize()

  // Rig state. Every value moves toward its goal with damping.
  let mode: Mode = 'idle'
  const pose: Pose = { ...POSES.idle }
  const view = { x: 0, y: 0, goalX: 0, goalY: 0 }
  const drag = { active: false, moved: false, id: -1, x: 0, y: 0, az: 0, el: 0, releasedAt: -10 }
  const pointer = { x: 0, y: 0, smoothX: 0, smoothY: 0 }
  let azimuth = 0
  let elevationNudge = 0
  let trauma = 0
  const target = new THREE.Vector3()

  const onPointerDown = (event: PointerEvent) => {
    if (!event.isPrimary || event.button !== 0) return
    drag.active = true
    drag.moved = false
    drag.id = event.pointerId
    drag.x = event.clientX
    drag.y = event.clientY
  }
  const onPointerMove = (event: PointerEvent) => {
    pointer.x = (event.clientX / window.innerWidth) * 2 - 1
    pointer.y = (event.clientY / window.innerHeight) * 2 - 1
    if (!drag.active || event.pointerId !== drag.id) return
    const dx = event.clientX - drag.x
    const dy = event.clientY - drag.y
    // A small move is still a click, so the canvas owner can use it.
    if (!drag.moved && Math.hypot(dx, dy) < 5) return
    if (!drag.moved) {
      drag.moved = true
      // Capture can fail for a pointer that is already gone. The drag still works.
      try {
        canvas.setPointerCapture(drag.id)
      } catch {}
    }
    drag.x = event.clientX
    drag.y = event.clientY
    drag.az = THREE.MathUtils.clamp(drag.az - dx * 0.006, -DRAG_AZ, DRAG_AZ)
    drag.el = THREE.MathUtils.clamp(drag.el + dy * 0.003, -DRAG_EL, DRAG_EL)
  }
  const onPointerUp = (event: PointerEvent) => {
    if (!drag.active || event.pointerId !== drag.id) return
    if (drag.moved && canvas.hasPointerCapture(drag.id)) canvas.releasePointerCapture(drag.id)
    drag.active = false
    drag.releasedAt = time
  }
  // The click that ends a drag is not a click on the pot.
  const onClick = (event: MouseEvent) => {
    if (drag.moved) event.stopImmediatePropagation()
    drag.moved = false
  }
  canvas.addEventListener('pointerdown', onPointerDown)
  canvas.addEventListener('click', onClick, true)
  window.addEventListener('pointermove', onPointerMove)
  window.addEventListener('pointerup', onPointerUp)
  window.addEventListener('pointercancel', onPointerUp)

  const updateRig = (dt: number, now: number) => {
    const goal = POSES[mode]
    pose.dist = damp(pose.dist, goal.dist, 2.6, dt)
    pose.el = damp(pose.el, goal.el, 2.6, dt)
    pose.targetY = damp(pose.targetY, goal.targetY, 2.6, dt)
    pose.sway = damp(pose.sway, goal.sway, 2, dt)

    // After a drag the view rests for a moment, then eases back to the front.
    if (!drag.active && now - drag.releasedAt > 0.9) {
      drag.az = damp(drag.az, 0, 1.6, dt)
      drag.el = damp(drag.el, 0, 1.6, dt)
    }
    pointer.smoothX = damp(pointer.smoothX, pointer.x, 3, dt)
    pointer.smoothY = damp(pointer.smoothY, pointer.y, 3, dt)

    const sway = Math.sin(now * 0.11) * 0.2 * pose.sway
    azimuth = damp(azimuth, sway + drag.az - pointer.smoothX * 0.06, 6, dt)
    elevationNudge = damp(elevationNudge, drag.el + pointer.smoothY * 0.03, 6, dt)

    // On a narrow canvas the camera backs off so the pot still fits.
    const fit = Math.max(1, 1.05 / camera.aspect)
    const dist = pose.dist * fit
    const el = pose.el + elevationNudge
    target.set(0, pose.targetY, 0)
    camera.position.set(
      Math.sin(azimuth) * Math.cos(el) * dist,
      target.y + Math.sin(el) * dist,
      Math.cos(azimuth) * Math.cos(el) * dist,
    )
    camera.lookAt(target)

    // Shake falls off with the square of the trauma, so it ends softly.
    if (trauma > 0.001) {
      const power = trauma * trauma
      const t = now * 38
      camera.position.x += Math.sin(t * 1.13 + 1.7) * 0.11 * power
      camera.position.y += Math.sin(t * 0.87 + 4.1) * 0.11 * power
      camera.rotateZ(Math.sin(t * 1.31) * 0.025 * power)
      camera.rotateX(Math.sin(t * 0.97 + 2.3) * 0.012 * power)
      trauma = Math.max(0, trauma - dt * 1.7)
    }

    const beforeX = view.x
    const beforeY = view.y
    view.x = damp(view.x, view.goalX, 4, dt)
    view.y = damp(view.y, view.goalY, 4, dt)
    const moved = Math.abs(view.x - beforeX) + Math.abs(view.y - beforeY) > 1e-5
    if (moved || viewDirty) {
      viewDirty = false
      if (Math.abs(view.x) + Math.abs(view.y) < 1e-4) camera.clearViewOffset()
      else camera.setViewOffset(width, height, -view.x * width, view.y * height, width, height)
    }
  }

  const updateFlashes = (dt: number) => {
    const keep = Math.exp(-dt * 7)
    for (const light of flashes) {
      if (light.intensity === 0) continue
      light.intensity *= keep
      if (light.intensity < 0.02) light.intensity = 0
    }
  }

  // The frame loop.
  const listeners = new Set<(dt: number, now: number) => void>()
  let time = 0
  let last = -1
  let disposed = false
  const tick = (stamp: number) => {
    const dt = last < 0 ? 1 / 60 : Math.min((stamp - last) / 1000, MAX_DT)
    last = stamp
    time += dt
    for (const fn of listeners) fn(dt, time)
    updateRig(dt, time)
    updateFlashes(dt)
    pipeline.render()
  }
  const onVisibility = () => {
    if (disposed) return
    last = -1
    void renderer.setAnimationLoop(document.hidden ? null : tick)
  }
  document.addEventListener('visibilitychange', onVisibility)
  updateRig(0, 0)
  if (!document.hidden) void renderer.setAnimationLoop(tick)

  // The pot's bounds, for `pick`. It is never drawn.
  const proxyGeometry = new THREE.CylinderGeometry(POT_RADIUS, POT_RADIUS, POT_HEIGHT, 24)
  const proxy = new THREE.Mesh(proxyGeometry, new THREE.MeshBasicMaterial())
  proxy.position.y = POT_HEIGHT / 2
  proxy.updateMatrixWorld()
  const raycaster = new THREE.Raycaster()
  const ndc = new THREE.Vector2()
  const toCamera = new THREE.Vector3()

  const stage: Stage = {
    ctx: { renderer, scene, camera, quality },
    onFrame(fn) {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    shake(strength) {
      trauma = Math.min(1, Math.max(trauma, strength))
    },
    frame(next) {
      mode = next
    },
    offset(x, y) {
      view.goalX = x
      view.goalY = y
    },
    flash(at, tint, strength) {
      const light = flashes[nextFlash]
      if (!light) return
      nextFlash = (nextFlash + 1) % flashes.length
      // The light sits a little toward the camera, so a point on a surface is lit softly.
      toCamera.subVectors(camera.position, at).setLength(0.4)
      light.position.copy(at).add(toCamera)
      light.color.set(tint)
      light.intensity = 3 * strength
    },
    pick(event) {
      const rect = canvas.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) return null
      ndc.x = ((event.clientX - rect.left) / rect.width) * 2 - 1
      ndc.y = -((event.clientY - rect.top) / rect.height) * 2 + 1
      camera.updateMatrixWorld()
      raycaster.setFromCamera(ndc, camera)
      const hit = raycaster.intersectObject(proxy, false)[0]
      return hit ? hit.point.clone() : null
    },
    dispose() {
      if (disposed) return
      disposed = true
      void renderer.setAnimationLoop(null)
      listeners.clear()
      resizeObserver.disconnect()
      document.removeEventListener('visibilitychange', onVisibility)
      canvas.removeEventListener('pointerdown', onPointerDown)
      canvas.removeEventListener('click', onClick, true)
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerUp)
      scene.remove(floor, key, key.target, rim, fill, ...flashes)
      scene.environment = null
      key.shadow.dispose()
      for (const light of flashes) light.dispose()
      floor.geometry.dispose()
      floorMaterial.dispose()
      proxyGeometry.dispose()
      proxy.material.dispose()
      envTarget.dispose()
      glow?.dispose()
      scenePass.dispose()
      pipeline.dispose()
      renderer.dispose()
    },
  }
  return stage
}

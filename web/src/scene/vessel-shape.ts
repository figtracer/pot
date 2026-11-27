// The pot's shape: the outer and inner wall surfaces as functions of the
// angle around the pot and the distance `t` up the wall.

import * as THREE from 'three/webgpu'

/** Half the thickness of the rim, which is also the radius of its rounding. */
export const RIM_HALF = 0.065
/** The height where the straight wall ends and the rounded rim starts. */
export const RIM_Y = 1.5
/** The largest `t`: the top of the rim. */
export const WALL_T = RIM_Y + (RIM_HALF * Math.PI) / 2
/** The height of the rim's top, without the ears. */
export const TOP_Y = RIM_Y + RIM_HALF
/** The radius of the hollow that holds the coins. */
export const CAVITY_R = 0.7
/** The depth of the hollow below the rim. */
export const CAVITY_DEPTH = 0.5
/** The top of the false bottom. */
export const FLOOR_Y = TOP_Y - CAVITY_DEPTH
/** The thickness of the false bottom. */
export const FALSE_BOTTOM = 0.1
/** The thickness of the real bottom. */
export const BASE_THICK = 0.09
/** The radius that turns an angle into a length for the shard layout. */
export const REF_R = 0.9

const RIM_R = CAVITY_R + RIM_HALF
const WALL_THICK = 0.1

// The outer profile: radius at each height, bottom to rim.
const PROFILE_Y = [0, 0.05, 0.12, 0.3, 0.55, 0.75, 0.95, 1.15, 1.32, 1.42, RIM_Y]
const PROFILE_R = [0.58, 0.59, 0.69, 0.9, 1.025, 1.035, 0.975, 0.89, 0.82, 0.805, RIM_R + RIM_HALF]

const EAR_ANGLE = 0.62
const EAR_HALF_WIDTH = 0.25
const EAR_HEIGHT = 0.15
const SNOUT_Y = 0.74
const SNOUT_HEIGHT = 0.055
const SNOUT_RX = 0.21
const SNOUT_RY = 0.16

function smoothstep(a: number, b: number, x: number): number {
  const u = Math.min(1, Math.max(0, (x - a) / (b - a)))
  return u * u * (3 - 2 * u)
}

function slope(i: number): number {
  const a = Math.max(0, i - 1)
  const b = Math.min(PROFILE_Y.length - 1, i + 1)
  return (PROFILE_R[b]! - PROFILE_R[a]!) / (PROFILE_Y[b]! - PROFILE_Y[a]!)
}

/** The outer radius of the plain body at a height. */
export function bodyRadius(y: number): number {
  const last = PROFILE_Y.length - 1
  let i = 0
  while (i < last - 1 && y > PROFILE_Y[i + 1]!) i++
  const y0 = PROFILE_Y[i]!
  const h = PROFILE_Y[i + 1]! - y0
  const u = Math.min(1, Math.max(0, (y - y0) / h))
  const u2 = u * u
  const u3 = u2 * u
  return (
    (2 * u3 - 3 * u2 + 1) * PROFILE_R[i]! +
    (u3 - 2 * u2 + u) * h * slope(i) +
    (-2 * u3 + 3 * u2) * PROFILE_R[i + 1]! +
    (u3 - u2) * h * slope(i + 1)
  )
}

/** The inner radius at a height: the coin hollow above, a thin shell below the false bottom. */
export function innerRadius(y: number): number {
  const shell = bodyRadius(y) - WALL_THICK
  const under = FLOOR_Y - FALSE_BOTTOM
  return shell + (CAVITY_R - shell) * smoothstep(under - 0.1, under, y)
}

function wrapAngle(a: number): number {
  return a - Math.PI * 2 * Math.round(a / (Math.PI * 2))
}

// How much of an ear stands at an angle, 0 to 1.
function ear(theta: number): number {
  const a = Math.abs(wrapAngle(theta))
  const u = (a - EAR_ANGLE) / EAR_HALF_WIDTH
  if (u <= -1 || u >= 1) return 0
  const k = 1 - u * u
  return k * k
}

// How much the snout stands out at a point of the outer wall, 0 to 1.
function snout(theta: number, y: number): number {
  const dx = (wrapAngle(theta) * REF_R) / SNOUT_RX
  const dy = (y - SNOUT_Y) / SNOUT_RY
  const d = Math.sqrt(dx * dx + dy * dy)
  return d >= 1 ? 0 : 1 - smoothstep(0.3, 1, d)
}

function wallPoint(theta: number, t: number, side: 1 | -1, out: THREE.Vector3): THREE.Vector3 {
  let r: number
  let y: number
  if (t <= RIM_Y) {
    y = t
    r = side > 0 ? bodyRadius(y) + SNOUT_HEIGHT * snout(theta, y) : innerRadius(y)
  } else {
    const phi = (t - RIM_Y) / RIM_HALF
    r = RIM_R + side * RIM_HALF * Math.cos(phi)
    y = RIM_Y + RIM_HALF * Math.sin(phi)
  }
  const e = ear(theta)
  if (e > 0) {
    // The ears are the rim itself, pulled up into two thin tabs.
    const g = e * smoothstep(RIM_Y - 0.07, WALL_T, t)
    y += EAR_HEIGHT * g
    r = RIM_R + (r - RIM_R) * (1 - 0.45 * g) + 0.035 * g
  }
  return out.set(r * Math.sin(theta), y, r * Math.cos(theta))
}

/** A point of the glazed outside. Angle 0 is the front (+Z). */
export function outerAt(theta: number, t: number, out: THREE.Vector3): THREE.Vector3 {
  return wallPoint(theta, t, 1, out)
}

/** A point of the inside of the wall, opposite `outerAt(theta, t)`. */
export function innerAt(theta: number, t: number, out: THREE.Vector3): THREE.Vector3 {
  return wallPoint(theta, t, -1, out)
}

const pa = new THREE.Vector3()
const pb = new THREE.Vector3()
const du = new THREE.Vector3()
const dv = new THREE.Vector3()

/** The surface normal of the outside (`side` 1) or the inside (`side` -1), facing away from the clay. */
export function wallNormal(
  theta: number,
  t: number,
  side: 1 | -1,
  out: THREE.Vector3,
): THREE.Vector3 {
  const e = 2e-3
  wallPoint(theta + e, t, side, pa)
  wallPoint(theta - e, t, side, pb)
  du.subVectors(pa, pb)
  wallPoint(theta, Math.min(WALL_T, t + e), side, pa)
  wallPoint(theta, Math.max(0, t - e), side, pb)
  dv.subVectors(pa, pb)
  return out.crossVectors(du, dv).normalize().multiplyScalar(side)
}

// Breaks the pot into shards once, at load. The wall is cut by a jittered,
// warped Voronoi layout in (angle, height) space. Every shard is a closed solid.

import * as THREE from 'three/webgpu'
import {
  BASE_THICK,
  CAVITY_R,
  FALSE_BOTTOM,
  FLOOR_Y,
  REF_R,
  RIM_Y,
  WALL_T,
  innerAt,
  innerRadius,
  outerAt,
  wallNormal,
} from './vessel-shape'

/** Face kinds, stored per vertex: glazed outside, inside of the wall, broken clay. */
export const KIND_OUTER = 0
export const KIND_INNER = 1
export const KIND_RAW = 2

/** The mesh data of one shard, in the pot's space. */
export type Piece = {
  position: Float32Array
  normal: Float32Array
  kind: Float32Array
  index: number[]
  /** Points for the physics hull, in the pot's space. */
  hull: Float32Array
  centroid: THREE.Vector3
}

/** A short piece of the line between two wall shards, on the outside or the inside. */
export type Seg = {
  a: THREE.Vector3
  b: THREE.Vector3
  na: THREE.Vector3
  nb: THREE.Vector3
  /** Keys of the end points; equal keys are the same point of the crack network. */
  ka: number
  kb: number
  inner: boolean
  /** The two shards the line parts. The owner carries the gold seam when broken. */
  owner: number
  other: number
}

export type FractureOptions = {
  /** Grid columns around the pot and rows up the body and over the rim. */
  columns: number
  bodyRows: number
  rimRows: number
  /** Rows and columns of wall shards. */
  shardRows: number
  shardColumns: number
  falseBottomPieces: number
  basePieces: number
}

export type Fracture = { pieces: Piece[]; segs: Seg[]; wallCount: number }

// A point of the wall layout: true coordinates and warped ones for the cuts.
type V = { x: number; t: number; wx: number; wt: number }

class Builder {
  pos: number[] = []
  nor: number[] = []
  kind: number[] = []
  idx: number[] = []
  hull: number[] = []

  add(p: THREE.Vector3, n: THREE.Vector3, kind: number): number {
    this.pos.push(p.x, p.y, p.z)
    this.nor.push(n.x, n.y, n.z)
    this.kind.push(kind)
    return this.kind.length - 1
  }

  // A flat quad of broken clay. `away` is a point the face must look away from.
  quad(
    p0: THREE.Vector3,
    p1: THREE.Vector3,
    p2: THREE.Vector3,
    p3: THREE.Vector3,
    away?: THREE.Vector3,
  ) {
    const n = new THREE.Vector3().subVectors(p1, p0).cross(new THREE.Vector3().subVectors(p2, p0))
    if (n.lengthSq() < 1e-16) n.subVectors(p2, p1).cross(new THREE.Vector3().subVectors(p3, p1))
    if (n.lengthSq() < 1e-16) return
    n.normalize()
    let flip = false
    if (away && n.dot(new THREE.Vector3().subVectors(p0, away)) < 0) {
      n.negate()
      flip = true
    }
    const i = this.add(p0, n, KIND_RAW)
    this.add(p1, n, KIND_RAW)
    this.add(p2, n, KIND_RAW)
    this.add(p3, n, KIND_RAW)
    if (flip) this.idx.push(i, i + 2, i + 1, i, i + 3, i + 2)
    else this.idx.push(i, i + 1, i + 2, i, i + 2, i + 3)
  }

  finish(): Piece {
    const centroid = new THREE.Vector3()
    const count = this.hull.length / 3
    for (let i = 0; i < count; i++) {
      centroid.x += this.hull[i * 3]!
      centroid.y += this.hull[i * 3 + 1]!
      centroid.z += this.hull[i * 3 + 2]!
    }
    centroid.divideScalar(Math.max(1, count))
    return {
      position: new Float32Array(this.pos),
      normal: new Float32Array(this.nor),
      kind: new Float32Array(this.kind),
      index: this.idx,
      hull: new Float32Array(this.hull),
      centroid,
    }
  }
}

/** A small seeded random generator, so the pot breaks the same way on every load. */
export function seeded(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let z = s
    z = Math.imul(z ^ (z >>> 15), z | 1)
    z ^= z + Math.imul(z ^ (z >>> 7), z | 61)
    return ((z ^ (z >>> 14)) >>> 0) / 4294967296
  }
}

// Bends the layout so the cuts wander like real cracks. Periodic around the pot.
function warp(v: V) {
  const a = v.x / REF_R
  const t = v.t
  v.wx =
    v.x +
    0.05 * Math.sin(3 * a + 4.1 * t + 1.3) +
    0.025 * Math.sin(7 * a - 6.3 * t + 0.4) +
    0.012 * Math.sin(13 * a + 11 * t + 2.9)
  v.wt =
    v.t +
    0.045 * Math.sin(4 * a - 3.7 * t + 2.2) +
    0.02 * Math.sin(9 * a + 7.1 * t + 5) +
    0.01 * Math.sin(17 * a - 13 * t + 0.7)
}

// Keeps the part of a convex polygon on the left of the line a to b, in warped space.
function clip(poly: V[], ax: number, ay: number, bx: number, by: number): V[] {
  const out: V[] = []
  const ex = bx - ax
  const ey = by - ay
  const n = poly.length
  for (let i = 0; i < n; i++) {
    const p = poly[i]!
    const q = poly[(i + 1) % n]!
    const dp = ex * (p.wt - ay) - ey * (p.wx - ax)
    const dq = ex * (q.wt - ay) - ey * (q.wx - ax)
    if (dp >= 0) out.push(p)
    if (dp >= 0 !== dq >= 0) {
      // The same order of the two ends always gives the same point, bit for bit.
      const swap = q.x < p.x || (q.x === p.x && q.t < p.t)
      const u = swap ? q : p
      const w = swap ? p : q
      const duv = swap ? dq : dp
      const dw = swap ? dp : dq
      const s = duv / (duv - dw)
      out.push({
        x: u.x + (w.x - u.x) * s,
        t: u.t + (w.t - u.t) * s,
        wx: u.wx + (w.wx - u.wx) * s,
        wt: u.wt + (w.wt - u.wt) * s,
      })
    }
  }
  return out
}

// The Voronoi cell of site `c` as a convex polygon, counter-clockwise.
function cellPolygon(sites: number[][], c: number, width: number): number[][] {
  const [sx, st] = sites[c] as [number, number]
  let poly = [
    [sx - width / 2, -1],
    [sx + width / 2, -1],
    [sx + width / 2, WALL_T + 1],
    [sx - width / 2, WALL_T + 1],
  ]
  for (let o = 0; o < sites.length; o++) {
    for (let shift = -1; shift <= 1; shift++) {
      if (o === c && shift === 0) continue
      const ox = sites[o]![0]! + shift * width
      const ot = sites[o]![1]!
      const nx = ox - sx
      const ny = ot - st
      const mx = (ox + sx) / 2
      const my = (ot + st) / 2
      const next: number[][] = []
      for (let i = 0; i < poly.length; i++) {
        const p = poly[i]!
        const q = poly[(i + 1) % poly.length]!
        const dp = (p[0]! - mx) * nx + (p[1]! - my) * ny
        const dq = (q[0]! - mx) * nx + (q[1]! - my) * ny
        if (dp <= 0) next.push(p)
        if (dp <= 0 !== dq <= 0) {
          const s = dp / (dp - dq)
          next.push([p[0]! + (q[0]! - p[0]!) * s, p[1]! + (q[1]! - p[1]!) * s])
        }
      }
      poly = next
    }
  }
  return poly
}

// The site nearest to a warped point, other than `skip`.
function nearestSite(sites: number[][], wx: number, wt: number, width: number, skip: number) {
  let best = -1
  let bestD = Infinity
  for (let o = 0; o < sites.length; o++) {
    if (o === skip) continue
    let dx = Math.abs(sites[o]![0]! - wx) % width
    if (dx > width / 2) dx = width - dx
    const dt = sites[o]![1]! - wt
    const d = dx * dx + dt * dt
    if (d < bestD) {
      bestD = d
      best = o
    }
  }
  return best
}

function buildWall(o: FractureOptions, random: () => number): { pieces: Piece[]; segs: Seg[] } {
  const width = Math.PI * 2 * REF_R
  const dx = width / o.columns
  const rows: number[] = []
  for (let j = 0; j <= o.bodyRows; j++) rows.push((RIM_Y * j) / o.bodyRows)
  for (let j = 1; j <= o.rimRows; j++) rows.push(RIM_Y + ((WALL_T - RIM_Y) * j) / o.rimRows)
  rows[rows.length - 1] = WALL_T

  const sites: number[][] = []
  for (let r = 0; r < o.shardRows; r++) {
    for (let c = 0; c < o.shardColumns; c++) {
      const x = ((c + (r % 2) * 0.5 + 0.5 + (random() - 0.5) * 0.7) / o.shardColumns) * width
      const t = ((r + 0.5 + (random() - 0.5) * 0.6) / o.shardRows) * WALL_T
      sites.push([x, t])
    }
  }

  const pieces: Piece[] = []
  const segs: Seg[] = []
  const po = new THREE.Vector3()
  const pi = new THREE.Vector3()
  const no = new THREE.Vector3()
  const ni = new THREE.Vector3()
  const keyOf = (v: V) => {
    const u = ((Math.round((v.x / dx) * 64) % (o.columns * 64)) + o.columns * 64) % (o.columns * 64)
    return u * 10000 + Math.round(v.t * 4000)
  }

  for (let c = 0; c < sites.length; c++) {
    const poly = cellPolygon(sites, c, width)
    let minX = Infinity
    let maxX = -Infinity
    let minT = Infinity
    let maxT = -Infinity
    for (const p of poly) {
      minX = Math.min(minX, p[0]!)
      maxX = Math.max(maxX, p[0]!)
      minT = Math.min(minT, p[1]!)
      maxT = Math.max(maxT, p[1]!)
    }
    const pad = 0.14
    const i0 = Math.floor((minX - pad) / dx)
    const i1 = Math.ceil((maxX + pad) / dx)

    const grid = new Map<string, V>()
    const gridV = (i: number, j: number): V => {
      const k = `${i},${j}`
      let v = grid.get(k)
      if (!v) {
        v = { x: i * dx, t: rows[j]!, wx: 0, wt: 0 }
        warp(v)
        grid.set(k, v)
      }
      return v
    }

    // Clip every grid triangle near the cell and weld the results.
    const verts: V[] = []
    const ids = new Map<string, number>()
    const idOf = (v: V) => {
      const k = `${v.x},${v.t}`
      let id = ids.get(k)
      if (id === undefined) {
        id = verts.length
        verts.push(v)
        ids.set(k, id)
      }
      return id
    }
    const polys: number[][] = []
    const edges = new Map<string, { a: number; b: number; count: number }>()
    for (let j = 0; j < rows.length - 1; j++) {
      if (rows[j + 1]! < minT - pad || rows[j]! > maxT + pad) continue
      for (let i = i0; i < i1; i++) {
        const quad = [gridV(i, j), gridV(i + 1, j), gridV(i + 1, j + 1), gridV(i, j + 1)]
        for (const tri of [
          [quad[0]!, quad[1]!, quad[2]!],
          [quad[0]!, quad[2]!, quad[3]!],
        ]) {
          let part = tri
          for (let e = 0; e < poly.length && part.length > 0; e++) {
            const a = poly[e]!
            const b = poly[(e + 1) % poly.length]!
            part = clip(part, a[0]!, a[1]!, b[0]!, b[1]!)
          }
          if (part.length < 3) continue
          const loop: number[] = []
          for (const v of part) {
            const id = idOf(v)
            if (loop[loop.length - 1] !== id && loop[0] !== id) loop.push(id)
          }
          if (loop.length < 3) continue
          polys.push(loop)
          for (let k = 0; k < loop.length; k++) {
            const a = loop[k]!
            const b = loop[(k + 1) % loop.length]!
            const key = a < b ? `${a}_${b}` : `${b}_${a}`
            const edge = edges.get(key)
            if (edge) edge.count++
            else edges.set(key, { a, b, count: 1 })
          }
        }
      }
    }

    // The glazed outside and the inside of the wall.
    const b = new Builder()
    const outer: THREE.Vector3[] = []
    const inner: THREE.Vector3[] = []
    const outerN: THREE.Vector3[] = []
    const innerN: THREE.Vector3[] = []
    for (const v of verts) {
      const theta = v.x / REF_R
      outerAt(theta, v.t, po)
      innerAt(theta, v.t, pi)
      wallNormal(theta, v.t, 1, no)
      wallNormal(theta, v.t, -1, ni)
      b.add(po, no, KIND_OUTER)
      outer.push(po.clone())
      inner.push(pi.clone())
      outerN.push(no.clone())
      innerN.push(ni.clone())
    }
    const count = verts.length
    for (let i = 0; i < count; i++) b.add(inner[i]!, innerN[i]!, KIND_INNER)
    for (const loop of polys) {
      for (let k = 1; k < loop.length - 1; k++) {
        b.idx.push(loop[0]!, loop[k]!, loop[k + 1]!)
        b.idx.push(count + loop[0]!, count + loop[k + 1]!, count + loop[k]!)
      }
    }
    for (let i = 0; i < count; i += 9) b.hull.push(outer[i]!.x, outer[i]!.y, outer[i]!.z)

    // The broken edges, and the crack lines shared with the neighbours.
    let n = 0
    for (const edge of edges.values()) {
      if (edge.count !== 1) continue
      const va = verts[edge.a]!
      const vb = verts[edge.b]!
      if (n++ % 2 === 0) {
        b.hull.push(outer[edge.a]!.x, outer[edge.a]!.y, outer[edge.a]!.z)
        b.hull.push(inner[edge.a]!.x, inner[edge.a]!.y, inner[edge.a]!.z)
      }
      if (va.t === WALL_T && vb.t === WALL_T) continue
      b.quad(outer[edge.a]!, inner[edge.a]!, inner[edge.b]!, outer[edge.b]!)
      if (va.t === 0 && vb.t === 0) continue
      const other = nearestSite(sites, (va.wx + vb.wx) / 2, (va.wt + vb.wt) / 2, width, c)
      if (other < c) continue
      const ka = keyOf(va)
      const kb = keyOf(vb)
      if (ka === kb) continue
      segs.push({
        a: outer[edge.a]!,
        b: outer[edge.b]!,
        na: outerN[edge.a]!,
        nb: outerN[edge.b]!,
        ka,
        kb,
        inner: false,
        owner: c,
        other,
      })
      if (Math.min(inner[edge.a]!.y, inner[edge.b]!.y) > FLOOR_Y) {
        segs.push({
          a: inner[edge.a]!,
          b: inner[edge.b]!,
          na: innerN[edge.a]!,
          nb: innerN[edge.b]!,
          ka,
          kb,
          inner: true,
          owner: c,
          other,
        })
      }
    }
    pieces.push(b.finish())
  }
  return { pieces, segs }
}

// Splits a flat disc into wedges around a point off its centre.
function buildDisc(
  radius: number,
  y0: number,
  y1: number,
  count: number,
  columns: number,
  topKind: number,
  random: () => number,
): Piece[] {
  const start = Math.floor(random() * columns)
  const cuts: number[] = []
  for (let k = 0; k < count; k++) {
    cuts.push(start + Math.round(((k + (random() - 0.5) * 0.4) / count) * columns))
  }
  cuts.push(cuts[0]! + columns)
  const angle = random() * Math.PI * 2
  const off = radius * 0.25 * random()
  const ax = Math.sin(angle) * off
  const az = Math.cos(angle) * off
  const up = new THREE.Vector3(0, 1, 0)
  const down = new THREE.Vector3(0, -1, 0)
  const pieces: Piece[] = []
  for (let k = 0; k < count; k++) {
    const b = new Builder()
    const top: THREE.Vector3[] = []
    const bottom: THREE.Vector3[] = []
    for (let i = cuts[k]!; i <= cuts[k + 1]!; i++) {
      const a = (i / columns) * Math.PI * 2
      top.push(new THREE.Vector3(radius * Math.sin(a), y1, radius * Math.cos(a)))
      bottom.push(new THREE.Vector3(radius * Math.sin(a), y0, radius * Math.cos(a)))
    }
    const apexTop = new THREE.Vector3(ax, y1, az)
    const apexBottom = new THREE.Vector3(ax, y0, az)
    const last = top.length - 1
    const middle = new THREE.Vector3()
      .addVectors(top[0]!, top[last]!)
      .add(apexBottom)
      .divideScalar(3)

    const t0 = b.add(apexTop, up, topKind)
    for (const p of top) b.add(p, up, topKind)
    for (let i = 0; i < last; i++) b.idx.push(t0, t0 + 1 + i, t0 + 2 + i)
    const b0 = b.add(apexBottom, down, KIND_RAW)
    for (const p of bottom) b.add(p, down, KIND_RAW)
    for (let i = 0; i < last; i++) b.idx.push(b0, b0 + 2 + i, b0 + 1 + i)
    for (let i = 0; i < last; i++) b.quad(top[i]!, bottom[i]!, bottom[i + 1]!, top[i + 1]!)
    b.quad(apexTop, apexBottom, bottom[0]!, top[0]!, middle)
    b.quad(apexTop, apexBottom, bottom[last]!, top[last]!, middle)

    b.hull.push(ax, y1, az, ax, y0, az)
    for (let i = 0; i <= last; i += 3) {
      b.hull.push(top[i]!.x, y1, top[i]!.z, bottom[i]!.x, y0, bottom[i]!.z)
    }
    b.hull.push(top[last]!.x, y1, top[last]!.z, bottom[last]!.x, y0, bottom[last]!.z)
    pieces.push(b.finish())
  }
  return pieces
}

/** Cuts the whole pot into shards. Wall shards come first in `pieces`. */
export function buildFracture(o: FractureOptions): Fracture {
  const random = seeded(20261127)
  const wall = buildWall(o, random)
  const under = FLOOR_Y - FALSE_BOTTOM
  const falseBottom = buildDisc(
    CAVITY_R,
    under,
    FLOOR_Y,
    o.falseBottomPieces,
    o.columns,
    KIND_INNER,
    random,
  )
  const base = buildDisc(innerRadius(0), 0, BASE_THICK, o.basePieces, o.columns, KIND_RAW, random)
  return {
    pieces: [...wall.pieces, ...falseBottom, ...base],
    segs: wall.segs,
    wallCount: wall.pieces.length,
  }
}

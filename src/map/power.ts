import { type CustomLayerInterface, type CustomRenderMethodInput, type GeoJSONFeature, type Map as MapLibreMap, MercatorCoordinate } from 'maplibre-gl'
import { OWN_SOURCE } from './ownStyle'
import { ownFeatures } from './ownFeatures'
import type { MapTheme } from './style'

/**
 * The power grid standing in 3D close in: OSM's pylons (power=tower) as steel lattice towers with
 * their crossarms, its poles (power=pole) as poles with a crossarm, and its lines (power=line,
 * minor_line) as wires strung from support to support, sagging between them, as many as the line's
 * cables tag says. Read from our own tiles (layer power, scripts/tiles/baltic.yml). The tiles
 * simplify a line's own vertices away and cut it at their edges, so the line is pieced together
 * again and the wires are strung between the supports found along it, not between its vertices.
 *
 * The wires are drawn as ribbons a pixel or so wide, set out on the screen and softened at their
 * edges, never as the GPU's own one-pixel lines, which stair-step; close in they are as thick as a
 * real cable. Everything stands on z = 0: like the trees (osmTrees.ts) it is not lifted onto the relief.
 */
export const POWER_LAYER = 'power-3d'
/** Towers and their wires from this zoom in; spans reach 400 m, so the whole view is strung. */
const MIN_ZOOM = 15
/** Poles and the lines they carry from this zoom in: smaller, and many more. */
const POLE_ZOOM = 16
const BUDGET = { towers: 3000, poles: 6000, wires: 40_000 }

/** Poles are drawn larger than life further out, else they are a speck (as the street furniture is). */
const growPoles = (zoom: number) => Math.max(1, 2 ** ((17 - zoom) * 0.8))

export type SupportKind = 'tower' | 'pole' | 'portal'
export type LineKind = 'line' | 'minor_line'

/** A piece of a line as a tile has it, in metres east and north of the origin. `cut` marks the ends where a tile's edge cut it. */
export interface LinePiece {
  points: [number, number][]
  kind: LineKind
  voltage: number
  cables: number | null
  /** The OSM way it is a piece of, where the tile says: two circuits mapped as two ways on one row of towers are told apart by it. */
  way?: number
  cut?: [boolean, boolean]
}

export interface Support {
  x: number
  y: number
  kind: SupportKind
  height?: number
}

/** A span of a line: its two ends (index into the supports, or -1 where none stands: a substation, a cable going underground). */
export interface Span {
  a: [number, number]
  b: [number, number]
  from: number
  to: number
  kind: LineKind
  voltage: number
  cables: number | null
  /** Where on each end's support this line's cables start among its attachments: past the circuits of the stronger lines it shares that support with. */
  slots: [number, number]
}

/** A support placed: which way the line runs through it (radians from east), and the line it was given its design by; `cables` is all it carries, the circuits of every line sharing a span with it added up. */
export interface Placed extends Support {
  /** Its place in the supports given. */
  index: number
  bearing: number
  lineKind: LineKind
  voltage: number
  cables: number | null
}

const key = (p: LinePiece) => `${p.kind}|${p.voltage}|${p.cables ?? ''}`
const close = (a: readonly number[], b: readonly number[], within: number) => Math.hypot(a[0] - b[0], a[1] - b[1]) <= within
/** Whether going p → at → q turns straight back. */
function doublesBack(p: readonly number[], at: readonly number[], q: readonly number[]): boolean {
  const [ux, uy] = normal2(at[0] - p[0], at[1] - p[1])
  const [vx, vy] = normal2(q[0] - at[0], q[1] - at[1])
  return ux * vx + uy * vy < -0.9
}

/** The pieces joined end to end where one ends within `within` metres of another of the same line (the same `keyOf`). */
export function stitch<T extends { points: [number, number][]; cut?: [boolean, boolean] }>(pieces: readonly T[], within = 0.5, keyOf: (piece: T) => string = key as unknown as (piece: T) => string): T[] {
  const open = pieces.map((p) => ({ ...p, points: [...p.points], cut: [...(p.cut ?? [false, false])] as [boolean, boolean] }))
  const out: T[] = []
  while (open.length) {
    const line = open.pop()!
    let grown = true
    while (grown) {
      grown = false
      for (let k = 0; k < open.length; k++) {
        const other = open[k]
        if (keyOf(other) !== keyOf(line)) continue
        const [s, e] = [line.points[0], line.points.at(-1)!]
        const [os, oe] = [other.points[0], other.points.at(-1)!]
        // Never back along itself: that is a second circuit drawn on the same towers, not more of this one.
        const [s2, e2] = [line.points[1] ?? s, line.points.at(-2) ?? e]
        const [os2, oe2] = [other.points[1] ?? os, other.points.at(-2) ?? oe]
        if (close(e, os, within) && !doublesBack(e2, e, os2)) {
          line.points.push(...other.points.slice(1))
          line.cut[1] = other.cut[1]
        } else if (close(e, oe, within) && !doublesBack(e2, e, oe2)) {
          line.points.push(...other.points.slice(0, -1).reverse())
          line.cut[1] = other.cut[0]
        } else if (close(s, oe, within) && !doublesBack(s2, s, oe2)) {
          line.points.unshift(...other.points.slice(0, -1))
          line.cut[0] = other.cut[0]
        } else if (close(s, os, within) && !doublesBack(s2, s, os2)) {
          line.points.unshift(...other.points.slice(1).reverse())
          line.cut[0] = other.cut[1]
        } else continue
        open.splice(k, 1)
        grown = true
        break
      }
    }
    out.push(line)
  }
  return out
}

/**
 * The spans of the lines: the pieces stitched together, then each tower within 2 m (a pole within
 * 1.5 m) of a line set on it in order along it; one support to the next is a span. A line's own end
 * where no support stands is a span's end with nothing drawn there; an end a tile's edge made, left
 * unmatched where the tiles in hand stop, ends no span. Each support turned along the line, on the
 * bisector where it turns a corner.
 */
export function buildSpans(pieces: readonly LinePiece[], supports: readonly Support[]): { spans: Span[]; placed: Placed[] } {
  // A way's piece the tiles hold twice (one square loaded at two zooms) is the same circuit, not a second one.
  const once = new Set<string>()
  const lines = stitch(
    pieces.filter((p) => {
      if (p.way === undefined) return true
      const id = [p.way, ...[...p.points[0], ...p.points.at(-1)!].map((v) => Math.round(v * 10))].join(',')
      if (once.has(id)) return false
      once.add(id)
      return true
    }),
  )
  // Supports filed by 50 m squares, for the few near each segment.
  const CELL = 50
  const cells = new Map<string, number[]>()
  supports.forEach((s, i) => {
    const k = `${Math.floor(s.x / CELL)},${Math.floor(s.y / CELL)}`
    const list = cells.get(k)
    if (list) list.push(i)
    else cells.set(k, [i])
  })
  const spans: Span[] = []
  // Each support's tangents along the lines through it, and the strongest line it carries.
  const tangents = new Map<number, [number, number][]>()
  const design = new Map<number, LinePiece>()
  // The lines through each support, by their place in `lines`, and the lines sharing each span (by its two supports).
  const through = new Map<number, Set<number>>()
  const sharing = new Map<string, Set<number>>()
  const owner: number[] = []
  const seenSpan = new Set<string>()
  for (const [n, line] of lines.entries()) {
    const pts = line.points
    if (pts.length < 2) continue
    const along: number[] = [0]
    for (let i = 1; i < pts.length; i++) along.push(along[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]))
    const found = new Map<number, { s: number; x: number; y: number }>()
    for (let i = 1; i < pts.length; i++) {
      const [ax, ay] = pts[i - 1]
      const [bx, by] = pts[i]
      const dx = bx - ax
      const dy = by - ay
      const l2 = dx * dx + dy * dy
      if (!l2) continue
      for (let cx = Math.floor((Math.min(ax, bx) - 2) / CELL); cx <= Math.floor((Math.max(ax, bx) + 2) / CELL); cx++) {
        for (let cy = Math.floor((Math.min(ay, by) - 2) / CELL); cy <= Math.floor((Math.max(ay, by) + 2) / CELL); cy++) {
          for (const index of cells.get(`${cx},${cy}`) ?? []) {
            const s = supports[index]
            const t = Math.max(0, Math.min(1, ((s.x - ax) * dx + (s.y - ay) * dy) / l2))
            const d = Math.hypot(s.x - ax - t * dx, s.y - ay - t * dy)
            if (d > (s.kind === 'pole' ? 1.5 : 2)) continue
            const at = along[i - 1] + t * Math.sqrt(l2)
            const before = found.get(index)
            if (!before || d < Math.hypot(before.x - s.x, before.y - s.y)) found.set(index, { s: at, x: ax + t * dx, y: ay + t * dy })
          }
        }
      }
    }
    // Supports in order along the line, and its ends where none stands (unless a tile's edge made them).
    const stops: { s: number; index: number; x: number; y: number }[] = [...found].map(([index, f]) => ({ index, ...f }))
    const total = along.at(-1)!
    const endFree = (s: number) => !stops.some((stop) => Math.abs(stop.s - s) < 3)
    if (!line.cut?.[0] && endFree(0)) stops.push({ s: 0, index: -1, x: pts[0][0], y: pts[0][1] })
    if (!line.cut?.[1] && endFree(total)) stops.push({ s: total, index: -1, x: pts.at(-1)![0], y: pts.at(-1)![1] })
    stops.sort((a, b) => a.s - b.s)
    for (let k = 0; k + 1 < stops.length; k++) {
      const [p, q] = [stops[k], stops[k + 1]]
      const length = q.s - p.s
      if (length < 1 || length > 1000) continue
      const pair = p.index >= 0 && q.index >= 0 ? `${Math.min(p.index, q.index)}|${Math.max(p.index, q.index)}` : ''
      const spanKey = pair && `${pair}|${n}`
      if (spanKey && seenSpan.has(spanKey)) continue
      if (spanKey) seenSpan.add(spanKey)
      if (pair) sharing.set(pair, (sharing.get(pair) ?? new Set<number>()).add(n))
      spans.push({ a: [p.x, p.y], b: [q.x, q.y], from: p.index, to: q.index, kind: line.kind, voltage: line.voltage, cables: line.cables, slots: [0, 0] })
      owner.push(n)
    }
    // The tangent at each support: from the one before it to the one after, so a corner gets its bisector.
    for (let k = 0; k < stops.length; k++) {
      const stop = stops[k]
      if (stop.index < 0) continue
      const prev = stops[k - 1] ?? stop
      const next = stops[k + 1] ?? stop
      const din = normal2(stop.x - prev.x, stop.y - prev.y)
      const dout = normal2(next.x - stop.x, next.y - stop.y)
      const list = tangents.get(stop.index) ?? []
      list.push(normal2(din[0] + dout[0], din[1] + dout[1]))
      tangents.set(stop.index, list)
      through.set(stop.index, (through.get(stop.index) ?? new Set<number>()).add(n))
      const was = design.get(stop.index)
      if (!was || line.voltage > was.voltage || (line.voltage === was.voltage && (line.cables ?? 0) > (was.cables ?? 0))) design.set(stop.index, line)
    }
  }
  const carried = (n: number) => cablesOf(lines[n].kind, lines[n].voltage, lines[n].cables)
  // At each support its lines in one order, strongest first: each line's cables take the next block of its attachments.
  const slot = new Map<string, number>()
  for (const [index, set] of through) {
    let at = 0
    for (const n of [...set].sort((a, b) => lines[b].voltage - lines[a].voltage || a - b)) {
      slot.set(`${index}|${n}`, at)
      at += carried(n)
    }
  }
  // What a support carries: the most cables on any one span it holds, the circuits sharing that span added up.
  const load = new Map<number, number>()
  for (const [pair, set] of sharing) {
    const sum = [...set].reduce((t, n) => t + carried(n), 0)
    for (const index of pair.split('|').map(Number)) load.set(index, Math.max(load.get(index) ?? 0, sum))
  }
  spans.forEach((span, k) => {
    span.slots = [slot.get(`${span.from}|${owner[k]}`) ?? 0, slot.get(`${span.to}|${owner[k]}`) ?? 0]
  })
  const placed: Placed[] = []
  supports.forEach((s, index) => {
    const list = tangents.get(index)
    const line = design.get(index)
    if (!list || !line) return
    // Lines through one support may be drawn either way along: their tangents are averaged as axes.
    let [c, sn] = [0, 0]
    for (const [tx, ty] of list) {
      const angle = Math.atan2(ty, tx)
      c += Math.cos(2 * angle)
      sn += Math.sin(2 * angle)
    }
    placed.push({ ...s, index, bearing: Math.atan2(sn, c) / 2, lineKind: line.kind, voltage: line.voltage, cables: Math.max(load.get(index) ?? 0, cablesOf(line.kind, line.voltage, line.cables)) })
  })
  return { spans, placed }
}

function normal2(x: number, y: number): [number, number] {
  const l = Math.hypot(x, y)
  return l ? [x / l, y / l] : [0, 0]
}

/** A support's design: how tall it is, which model it is drawn with, and where on it each cable hangs ([across, up], metres; the earth wire's last, where it has one). */
export interface Design {
  height: number
  family: string
  attachments: [number, number][]
  earth: [number, number] | null
}

/** The first number of a voltage tag ("330000;110000"), in kV; 0 where there is none. */
export function voltageKV(tag: unknown): number {
  const volts = Number.parseFloat(String(tag ?? '').split(';')[0])
  return Number.isFinite(volts) ? volts / 1000 : 0
}

/**
 * The cables a line's tags say it carries: its cables tag, a part per circuit added up ("3;3" is
 * six); else three a circuit (four at 0.4 kV) times its circuits tag ("1;1" is two); null where
 * neither says.
 */
export function taggedCables(kind: LineKind, voltage: number, cables: unknown, circuits: unknown): number | null {
  const sum = (tag: unknown) => {
    const parts = String(tag ?? '').split(';').map((part) => Number.parseInt(part, 10))
    return parts.every((v) => Number.isFinite(v) && v > 0) ? parts.reduce((t, v) => t + v, 0) : 0
  }
  const tagged = sum(cables)
  if (tagged) return tagged
  const count = sum(circuits)
  return count ? count * cablesOf(kind, voltage, null) : null
}

/** The cables a line carries: as tagged, else three for a line or a minor line, four for a low-voltage one (0.4 kV, with its neutral). */
export function cablesOf(kind: LineKind, voltage: number, tagged: number | null): number {
  if (tagged && tagged > 0 && tagged <= 24) return Math.round(tagged)
  return kind === 'minor_line' && voltage > 0 && voltage < 1 ? 4 : 3
}

/**
 * How a support is built, as the Baltic grid's are. A tower: 27 m for 110 kV, 36 m for 330 kV, else
 * 30 m; one circuit (three cables) on three arms, one high on one side and two lower; two circuits
 * (six) on three arms each side; more on further arms below; an earth wire on its peak from 110 kV
 * up. A pole: 9 m (8 m for 0.4 kV), its cables on one crossarm, four on a short one at 0.4 kV.
 * Tagged heights win. The attachments are fractions of the height, as the models (towerMesh,
 * poleMesh) are drawn, so a taller tower has its arms where its model has them.
 */
export function supportDesign(kind: SupportKind, voltage: number, cables: number, heightTag?: number): Design {
  const tagged = heightTag && heightTag > 3 && heightTag < 120 ? heightTag : 0
  if (kind === 'pole') {
    const height = tagged || (voltage > 0 && voltage < 1 ? 8 : voltage > 20 ? 11 : 9)
    const n = Math.max(1, Math.min(cables, 6))
    const spread = n === 4 ? 0.035 : 0.1
    const attachments: [number, number][] = []
    for (let i = 0; i < n; i++) attachments.push([((i - (n - 1) / 2) / Math.max(1, (n - 1) / 2)) * (n === 1 ? 0 : n === 4 ? spread * 1.5 : spread), 0.95])
    return { height, family: n === 4 ? 'pole4' : 'pole3', attachments: attachments.map(([a, u]) => [a * height, u * height]), earth: null }
  }
  const height = tagged || (voltage >= 300 ? 36 : voltage >= 100 && voltage < 150 ? 27 : 30)
  const levels = towerLevels(cables)
  const attachments: [number, number][] = levels.tips.slice(0, Math.max(cables, 1)).map(([a, u]) => [a * height, (u - INSULATOR) * height])
  // More cables than the model has arms for: the rest hang where the first do.
  while (attachments.length < cables) attachments.push(attachments[attachments.length % levels.tips.length])
  return { height, family: levels.family, attachments, earth: voltage >= 100 ? [0, height] : null }
}

/** How far below an arm's tip a cable hangs, of the tower's height: its insulator string. */
const INSULATOR = 0.045

/** A tower model's arm tips, [across, up] of its height, and its name: one circuit, two, or more. */
function towerLevels(cables: number): { family: string; tips: [number, number][] } {
  if (cables <= 3) return { family: 'single', tips: [[-0.11, 0.86], [-0.14, 0.72], [0.14, 0.72]] }
  const levels = Math.min(5, Math.ceil(cables / 2))
  const tips: [number, number][] = []
  const reach = [0.12, 0.16, 0.13, 0.15, 0.12]
  for (let k = 0; k < levels; k++) for (const side of [-1, 1]) tips.push([side * reach[k], 0.9 - 0.12 * k])
  return { family: `double${levels}`, tips }
}

/** How far a wire sags at the middle of a span, metres: about 3% of it on a line, 2% on a minor one. */
export function wireSag(span: number, kind: LineKind): number {
  return span * (kind === 'minor_line' ? 0.02 : 0.03)
}

type Rgb = readonly [number, number, number]
const STEEL: Rgb = [0.56, 0.58, 0.6]
const WOOD: Rgb = [0.42, 0.34, 0.26]
const CONCRETE: Rgb = [0.62, 0.62, 0.6]
const GLASS: Rgb = [0.55, 0.62, 0.66]

/** A beam from p to q of `t` across, its four sides (the ends are too small to see), into `out` as x, y, z, r, g, b. */
function beam(out: number[], p: readonly number[], q: readonly number[], t: number, color: Rgb): void {
  const d = [q[0] - p[0], q[1] - p[1], q[2] - p[2]]
  const l = Math.hypot(d[0], d[1], d[2])
  if (!l) return
  const dir = d.map((v) => v / l)
  const helper = Math.abs(dir[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0]
  const u = normalize3(cross3(dir, helper))
  const v = cross3(dir, u)
  const corner = (base: readonly number[], a: number, b: number) => [base[0] + (u[0] * a + v[0] * b) * t, base[1] + (u[1] * a + v[1] * b) * t, base[2] + (u[2] * a + v[2] * b) * t]
  const ring: [number, number][] = [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]]
  for (let k = 0; k < 4; k++) {
    const [a0, b0] = ring[k]
    const [a1, b1] = ring[(k + 1) % 4]
    const quad = [corner(p, a0, b0), corner(p, a1, b1), corner(q, a1, b1), corner(q, a0, b0)]
    for (const i of [0, 1, 2, 0, 2, 3]) out.push(...quad[i], ...color)
  }
}

const cross3 = (a: readonly number[], b: readonly number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
function normalize3(a: number[]): number[] {
  const l = Math.hypot(a[0], a[1], a[2])
  return a.map((v) => v / l)
}

/**
 * A lattice tower one unit tall, x along the line, y across it, z up: four legs leaning in to a
 * waist and on to the peak, girts round it at six heights, a cross of braces on each face between
 * them, and its arms, each tied back up to the body, with an insulator hanging from its tip.
 */
export function towerMesh(family: string): Float32Array {
  const { tips } = towerLevels(family === 'single' ? 3 : Number(family.slice(6)) * 2)
  const out: number[] = []
  // Half the body's width at a height: wide at the foot, narrowing to the waist, then slowly on up.
  const half = (z: number) => (z < 0.62 ? 0.1 - (0.1 - 0.03) * (z / 0.62) : 0.03 - 0.015 * ((z - 0.62) / 0.38))
  const corners = (z: number) => ([[1, 1], [1, -1], [-1, -1], [-1, 1]] as const).map(([a, b]) => [a * half(z), b * half(z), z])
  const LEVELS = [0, 0.14, 0.28, 0.42, 0.54, 0.62, 0.74, 0.86, 0.95]
  for (let k = 0; k + 1 < LEVELS.length; k++) {
    const [low, high] = [corners(LEVELS[k]), corners(LEVELS[k + 1])]
    for (let c = 0; c < 4; c++) {
      beam(out, low[c], high[c], 0.011, STEEL)
      // The braces: a cross on each face, on the open lower panels; above, one diagonal.
      beam(out, low[c], high[(c + 1) % 4], 0.005, STEEL)
      if (LEVELS[k] < 0.62) beam(out, low[(c + 1) % 4], high[c], 0.005, STEEL)
      if (k > 0) beam(out, low[c], low[(c + 1) % 4], 0.006, STEEL)
    }
  }
  // The peak, where the earth wire runs.
  for (const c of corners(0.95)) beam(out, c, [0, 0, 1], 0.007, STEEL)
  for (const [across, up] of tips) {
    const side = Math.sign(across)
    const root = half(up)
    beam(out, [0, side * root, up], [0, across, up], 0.009, STEEL)
    beam(out, [0.4 * root, side * root, up], [0, across, up], 0.006, STEEL)
    beam(out, [-0.4 * root, side * root, up], [0, across, up], 0.006, STEEL)
    beam(out, [0, side * root, up + 0.06], [0, across, up], 0.005, STEEL)
    beam(out, [0, across, up], [0, across, up - INSULATOR], 0.006, GLASS)
  }
  return Float32Array.from(out)
}

/** A pole one unit tall, narrowing upwards, with its crossarm and an insulator for each cable (three, or four close set). */
export function poleMesh(family: string): Float32Array {
  const out: number[] = []
  const SIDES = 8
  for (let i = 0; i < SIDES; i++) {
    const [a0, a1] = [(i / SIDES) * 2 * Math.PI, ((i + 1) / SIDES) * 2 * Math.PI]
    const at = (a: number, r: number, z: number) => [Math.cos(a) * r, Math.sin(a) * r, z]
    const quad = [at(a0, 0.017, 0), at(a1, 0.017, 0), at(a1, 0.011, 1), at(a0, 0.011, 1)]
    for (const k of [0, 1, 2, 0, 2, 3]) out.push(...quad[k], ...(family === 'pole4' ? CONCRETE : WOOD))
  }
  const design = supportDesign('pole', family === 'pole4' ? 0.4 : 10, family === 'pole4' ? 4 : 3, 1)
  const reach = Math.max(...design.attachments.map(([a]) => Math.abs(a))) + 0.02
  beam(out, [0, -reach, 0.93], [0, reach, 0.93], 0.012, family === 'pole4' ? STEEL : WOOD)
  for (const [across, up] of design.attachments) beam(out, [0, across, 0.93], [0, across, up + 0.005], 0.007, GLASS)
  return Float32Array.from(out)
}

const SOLID_VERTEX = `#version 300 es
precision highp float;
uniform mat4 u_matrix;
uniform float u_grow;
in vec3 a_pos;
in vec3 a_color;
// x, y of the foot (metres from the origin), which way the line runs (radians), how tall.
in vec4 a_place;
out vec3 v_pos;
out vec3 v_color;

void main() {
  float c = cos(a_place.z);
  float s = sin(a_place.z);
  vec3 p = a_pos * a_place.w * u_grow;
  v_pos = vec3(a_place.xy + vec2(p.x * c - p.y * s, p.x * s + p.y * c), p.z);
  v_color = a_color;
  gl_Position = u_matrix * vec4(v_pos, 1.0);
}
`
const SOLID_FRAGMENT = `#version 300 es
precision highp float;
uniform vec3 u_sun;
uniform float u_ambient;
uniform float u_diffuse;
uniform vec3 u_tint;
in vec3 v_pos;
in vec3 v_color;
out vec4 fragColor;

void main() {
  // Lit flat, the face's normal from how the position changes across the screen (as the city is).
  vec3 n = normalize(cross(dFdx(v_pos), dFdy(v_pos)));
  float light = u_ambient * (0.8 + 0.2 * abs(n.z)) + u_diffuse * abs(dot(n, u_sun));
  fragColor = vec4(v_color * u_tint * light, 1.0);
}
`

/**
 * A wire: a strip along t from 0 to 1, its corners on the span's parabola, set out to either side
 * on the screen by half its width in pixels (at least WIRE_PX, else the cable's own thickness) plus
 * half a pixel to soften its edge, which the fragment shader fades out.
 */
const WIRE_VERTEX = `#version 300 es
precision highp float;
uniform mat4 u_matrix;
uniform vec2 u_viewport;
uniform float u_pixel;
uniform float u_grow;
// Each end: where it hangs (metres), and 1 where it hangs from a pole, which is grown further out.
in vec4 a_from;
in vec4 a_to;
// Each end's attachment, from its support's foot, for a grown pole; and the sag, metres.
in vec3 a_fromArm;
in vec3 a_toArm;
in float a_sag;
in vec2 a_corner;
out float v_across;
out float v_half;
out float v_alpha;

vec4 screen(vec3 p) {
  return u_matrix * vec4(p, 1.0);
}

void main() {
  vec3 a = a_from.xyz + a_fromArm * (a_from.w > 0.5 ? u_grow : 1.0);
  vec3 b = a_to.xyz + a_toArm * (a_to.w > 0.5 ? u_grow : 1.0);
  float t = a_corner.x;
  vec3 p = mix(a, b, t);
  p.z -= 4.0 * a_sag * t * (1.0 - t);
  vec3 tangent = b - a;
  tangent.z -= 4.0 * a_sag * (1.0 - 2.0 * t);
  vec4 here = screen(p);
  vec4 ahead = screen(p + normalize(tangent));
  // Pixels of a metre across the wire here, for its true thickness close in.
  vec3 side = normalize(cross(tangent, vec3(0.0, 0.0, 1.0)) + vec3(1e-6));
  vec4 beside = screen(p + side);
  vec2 h = here.xy / here.w;
  vec2 dir = (ahead.xy / ahead.w - h) * u_viewport;
  vec2 normal = normalize(vec2(-dir.y, dir.x) + vec2(1e-6));
  float perMetre = length((beside.xy / beside.w - h) * u_viewport) * 0.5;
  float real = 0.025 * perMetre;
  float core = max(0.75 * u_pixel, real) * 0.5;
  float half_ = core + 0.5 * u_pixel;
  // Thinner than it is drawn, it is drawn fainter: far off a wire is a hair, not a line.
  v_alpha = clamp(real / (0.25 * u_pixel), 0.45, 1.0);
  v_across = a_corner.y * half_;
  v_half = core;
  here.xy += normal * a_corner.y * half_ * 2.0 / u_viewport * here.w;
  gl_Position = here;
}
`
const WIRE_FRAGMENT = `#version 300 es
precision highp float;
uniform vec4 u_color;
uniform float u_pixel;
in float v_across;
in float v_half;
in float v_alpha;
out vec4 fragColor;

void main() {
  float cover = clamp((v_half + 0.5 * u_pixel - abs(v_across)) / u_pixel, 0.0, 1.0);
  float a = u_color.a * cover * v_alpha;
  fragColor = vec4(u_color.rgb * a, a);
}
`
const WIRE_SEGMENTS = 16

/** Towards the sun, as the city has it: from the south-south-west, 35° up. */
const SUN = (() => {
  const azimuth = 210 * (Math.PI / 180)
  const elevation = 35 * (Math.PI / 180)
  return [Math.sin(azimuth) * Math.cos(elevation), Math.cos(azimuth) * Math.cos(elevation), Math.sin(elevation)]
})()
const LOOK: Record<MapTheme, { ambient: number; diffuse: number; tint: Rgb; wire: [number, number, number, number] }> = {
  light: { ambient: 0.95, diffuse: 0.25, tint: [1, 1, 1], wire: [0.22, 0.24, 0.27, 0.9] },
  dark: { ambient: 0.62, diffuse: 0.32, tint: [0.75, 0.8, 0.86], wire: [0.72, 0.76, 0.8, 0.85] },
}

/** One model, drawn once for every support built to it. */
interface Model {
  vao: WebGLVertexArrayObject
  places: WebGLBuffer
  vertices: number
  count: number
  pole: boolean
}

interface Built {
  models: Map<string, Float32Array>
  wires: Float32Array
}

/** Floats a wire instance takes: from (4), to (4), from's arm (3), to's arm (3), sag (1). */
const WIRE_STRIDE = 15

function lines(feature: GeoJSONFeature): number[][][] {
  const g = feature.geometry
  if (g.type === 'LineString') return [g.coordinates]
  if (g.type === 'MultiLineString') return g.coordinates
  return []
}

/** A line cut to a box [x0, y0, x1, y1]: its pieces inside, each end marked where the box's edge cut it. */
export function clipLine(points: readonly [number, number][], [x0, y0, x1, y1]: readonly [number, number, number, number]): { points: [number, number][]; cut: [boolean, boolean] }[] {
  const out: { points: [number, number][]; cut: [boolean, boolean] }[] = []
  let current: [number, number][] | null = null
  let cutStart = false
  for (let i = 1; i < points.length; i++) {
    const [ax, ay] = points[i - 1]
    const [bx, by] = points[i]
    // Liang–Barsky: the part of the segment inside the box.
    let [t0, t1] = [0, 1]
    const dx = bx - ax
    const dy = by - ay
    let inside = true
    for (const [p, q] of [[-dx, ax - x0], [dx, x1 - ax], [-dy, ay - y0], [dy, y1 - ay]]) {
      if (p === 0) {
        if (q < 0) inside = false
        continue
      }
      const r = q / p
      if (p < 0) t0 = Math.max(t0, r)
      else t1 = Math.min(t1, r)
    }
    if (!inside || t0 > t1) {
      if (current) out.push({ points: current, cut: [cutStart, true] })
      current = null
      continue
    }
    const a: [number, number] = [ax + t0 * dx, ay + t0 * dy]
    const b: [number, number] = [ax + t1 * dx, ay + t1 * dy]
    if (!current) {
      current = [a]
      cutStart = t0 > 0
    }
    current.push(b)
    if (t1 < 1) {
      out.push({ points: current, cut: [cutStart, true] })
      current = null
    }
  }
  if (current) out.push({ points: current, cut: [cutStart, false] })
  return out.filter((p) => p.points.length > 1)
}

class PowerLayer implements CustomLayerInterface {
  readonly id = POWER_LAYER
  readonly type = 'custom'
  readonly renderingMode = '3d'
  private map: MapLibreMap | null = null
  private solid: WebGLProgram | null = null
  private wire: WebGLProgram | null = null
  private uniforms: Record<string, WebGLUniformLocation | null> = {}
  private wireUniforms: Record<string, WebGLUniformLocation | null> = {}
  private models = new Map<string, Model>()
  private wireVao: WebGLVertexArrayObject | null = null
  private wireBuffer: WebGLBuffer | null = null
  private wireCount = 0
  private buffers: WebGLBuffer[] = []
  private pending: Built | null = null
  private origin: [number, number, number] = [0, 0, 1]
  private timer = 0
  private theme: MapTheme = 'light'
  private readonly refresh = () => {
    clearTimeout(this.timer)
    this.timer = window.setTimeout(() => this.rebuild(), 300)
  }
  private readonly onData = (e: { sourceId?: string; tile?: unknown }) => {
    if (e.sourceId === OWN_SOURCE && e.tile) this.refresh()
  }

  onAdd(map: MapLibreMap, gl: WebGL2RenderingContext): void {
    this.map = map
    this.solid = program(gl, SOLID_VERTEX, SOLID_FRAGMENT)
    this.wire = program(gl, WIRE_VERTEX, WIRE_FRAGMENT)
    for (const name of ['u_matrix', 'u_grow', 'u_sun', 'u_ambient', 'u_diffuse', 'u_tint']) this.uniforms[name] = gl.getUniformLocation(this.solid, name)
    for (const name of ['u_matrix', 'u_viewport', 'u_pixel', 'u_grow', 'u_color']) this.wireUniforms[name] = gl.getUniformLocation(this.wire, name)
    gl.bindVertexArray(null)
    // The wire's strip: t along it, and which side.
    const strip: number[] = []
    for (let i = 0; i <= WIRE_SEGMENTS; i++) strip.push(i / WIRE_SEGMENTS, -1, i / WIRE_SEGMENTS, 1)
    const stripBuffer = this.buffer(gl, Float32Array.from(strip))
    this.wireBuffer = gl.createBuffer()!
    this.buffers.push(this.wireBuffer)
    this.wireVao = gl.createVertexArray()
    gl.bindVertexArray(this.wireVao)
    const wp = this.wire
    const at = (name: string) => gl.getAttribLocation(wp, name)
    gl.bindBuffer(gl.ARRAY_BUFFER, stripBuffer)
    gl.enableVertexAttribArray(at('a_corner'))
    gl.vertexAttribPointer(at('a_corner'), 2, gl.FLOAT, false, 0, 0)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.wireBuffer)
    for (const [name, size, offset] of [['a_from', 4, 0], ['a_to', 4, 4], ['a_fromArm', 3, 8], ['a_toArm', 3, 11], ['a_sag', 1, 14]] as const) {
      gl.enableVertexAttribArray(at(name))
      gl.vertexAttribPointer(at(name), size, gl.FLOAT, false, WIRE_STRIDE * 4, offset * 4)
      gl.vertexAttribDivisor(at(name), 1)
    }
    gl.bindVertexArray(null)
    map.on('moveend', this.refresh)
    map.on('sourcedata', this.onData)
    this.refresh()
  }

  private buffer(gl: WebGL2RenderingContext, data: Float32Array): WebGLBuffer {
    const buffer = gl.createBuffer()!
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW)
    this.buffers.push(buffer)
    return buffer
  }

  /** A model's vertex array, made the first time a support is built to it. */
  private model(gl: WebGL2RenderingContext, family: string): Model {
    const have = this.models.get(family)
    if (have) return have
    const pole = family.startsWith('pole')
    const mesh = pole ? poleMesh(family) : towerMesh(family)
    gl.bindVertexArray(null)
    const unit = this.buffer(gl, mesh)
    const places = gl.createBuffer()!
    this.buffers.push(places)
    const vao = gl.createVertexArray()!
    gl.bindVertexArray(vao)
    const sp = this.solid!
    const at = (name: string) => gl.getAttribLocation(sp, name)
    gl.bindBuffer(gl.ARRAY_BUFFER, unit)
    gl.enableVertexAttribArray(at('a_pos'))
    gl.vertexAttribPointer(at('a_pos'), 3, gl.FLOAT, false, 24, 0)
    gl.enableVertexAttribArray(at('a_color'))
    gl.vertexAttribPointer(at('a_color'), 3, gl.FLOAT, false, 24, 12)
    gl.bindBuffer(gl.ARRAY_BUFFER, places)
    gl.enableVertexAttribArray(at('a_place'))
    gl.vertexAttribPointer(at('a_place'), 4, gl.FLOAT, false, 0, 0)
    gl.vertexAttribDivisor(at('a_place'), 1)
    gl.bindVertexArray(null)
    const model = { vao, places, vertices: mesh.length / 6, count: 0, pole }
    this.models.set(family, model)
    return model
  }

  onRemove(map: MapLibreMap, gl: WebGL2RenderingContext): void {
    clearTimeout(this.timer)
    map.off('moveend', this.refresh)
    map.off('sourcedata', this.onData)
    for (const buffer of this.buffers) gl.deleteBuffer(buffer)
    for (const model of this.models.values()) gl.deleteVertexArray(model.vao)
    gl.deleteVertexArray(this.wireVao)
    gl.deleteProgram(this.solid)
    gl.deleteProgram(this.wire)
    this.map = null
  }

  setTheme(theme: MapTheme): void {
    this.theme = theme
    this.map?.triggerRepaint()
  }

  private rebuild(): void {
    const map = this.map
    if (!map) return
    const zoom = map.getZoom()
    if (zoom < MIN_ZOOM - 0.5 || !map.getSource(OWN_SOURCE)) {
      this.pending = { models: new Map(), wires: new Float32Array(0) }
      map.triggerRepaint()
      return
    }
    const poles = zoom >= POLE_ZOOM - 0.5
    const o = MercatorCoordinate.fromLngLat(map.getCenter(), 0)
    const unit = o.meterInMercatorCoordinateUnits()
    this.origin = [o.x, o.y, unit]
    const toMetres = (lon: number, lat: number): [number, number] => {
      const m = MercatorCoordinate.fromLngLat({ lng: lon, lat }, 0)
      return [(m.x - o.x) / unit, (o.y - m.y) / unit]
    }
    // The view, and a span's length past it, so a span reaching into the view is strung.
    const bounds = map.getBounds()
    const [w, s] = toMetres(bounds.getWest(), bounds.getSouth())
    const [e, n] = toMetres(bounds.getEast(), bounds.getNorth())
    const view = [w - 500, s - 500, e + 500, n + 500]
    const inView = ([x, y]: readonly number[]) => x >= view[0] && x <= view[2] && y >= view[1] && y <= view[3]
    const supports: Support[] = []
    const seen = new Set<string>()
    const pieces: LinePiece[] = []
    for (const f of ownFeatures(map, 'power')) {
      const kind = String(f.properties.kind ?? '')
      if (f.geometry.type === 'Point') {
        if (kind !== 'tower' && kind !== 'pole' && kind !== 'portal') continue
        if (kind === 'pole' && !poles) continue
        const [lon, lat] = f.geometry.coordinates
        const id = `${lon.toFixed(7)},${lat.toFixed(7)}`
        if (seen.has(id)) continue
        seen.add(id)
        const [x, y] = toMetres(lon, lat)
        if (!inView([x, y])) continue
        supports.push({ x, y, kind, height: Number.parseFloat(String(f.properties.height ?? '')) || undefined })
        continue
      }
      if (kind !== 'line' && kind !== 'minor_line') continue
      if (kind === 'minor_line' && !poles) continue
      // Cut to the tile's own square: each tile carries a margin of its neighbours', which would overlap.
      const { _x: tx, _y: ty, _z: tz } = f as unknown as { _x: number; _y: number; _z: number }
      const side = 2 ** tz
      const [cw, cn] = toMetresMerc(tx / side, ty / side, o, unit)
      const [ce, cs] = toMetresMerc((tx + 1) / side, (ty + 1) / side, o, unit)
      const voltage = voltageKV(f.properties.voltage)
      const cables = taggedCables(kind, voltage, f.properties.cables, f.properties.circuits)
      const way = typeof f.id === 'number' ? f.id : undefined
      for (const line of lines(f)) {
        const metres = line.map(([lon, lat]) => toMetres(lon, lat))
        // A straight line in the tiles may have no vertex near the view, only its two far ends: any segment crossing it counts.
        const crosses = metres.some((b, i) => {
          const a = metres[i - 1] ?? b
          return Math.max(a[0], b[0]) >= view[0] && Math.min(a[0], b[0]) <= view[2] && Math.max(a[1], b[1]) >= view[1] && Math.min(a[1], b[1]) <= view[3]
        })
        if (!crosses) continue
        for (const piece of clipLine(metres, [cw, cs, ce, cn])) pieces.push({ ...piece, kind, voltage, cables, way })
      }
    }
    const { spans, placed } = buildSpans(pieces, supports)
    // Nearest first, within the budgets.
    const d2 = (x: number, y: number) => x * x + y * y
    const towers = placed.filter((p) => p.kind !== 'pole').sort((a, b) => d2(a.x, a.y) - d2(b.x, b.y)).slice(0, BUDGET.towers)
    const polesPlaced = placed.filter((p) => p.kind === 'pole').sort((a, b) => d2(a.x, a.y) - d2(b.x, b.y)).slice(0, BUDGET.poles)
    const designs = new Map<Placed, Design>()
    const instances = new Map<string, number[]>()
    for (const p of [...towers, ...polesPlaced]) {
      const design = supportDesign(p.kind, p.voltage, cablesOf(p.lineKind, p.voltage, p.cables), p.height)
      designs.set(p, design)
      const list = instances.get(design.family) ?? []
      list.push(p.x, p.y, p.bearing, design.height)
      instances.set(design.family, list)
    }
    const byIndex = new Map<number, Placed>()
    for (const p of placed) byIndex.set(p.index, p)
    const wires: number[] = []
    const ordered = spans.slice().sort((a, b) => d2((a.a[0] + a.b[0]) / 2, (a.a[1] + a.b[1]) / 2) - d2((b.a[0] + b.b[0]) / 2, (b.a[1] + b.b[1]) / 2))
    for (const span of ordered) {
      if (wires.length / WIRE_STRIDE >= BUDGET.wires) break
      const from = byIndex.get(span.from)
      const to = byIndex.get(span.to)
      const ends = [from && designs.get(from), to && designs.get(to)]
      if (!ends[0] && !ends[1]) continue
      // An end where nothing stands (or out of the budget) hangs as the other end's support has it, lower.
      const fallback = ends[0] ?? ends[1]!
      const cables = cablesOf(span.kind, span.voltage, span.cables)
      const length = Math.hypot(span.b[0] - span.a[0], span.b[1] - span.a[1])
      const across = normal2(-(span.b[1] - span.a[1]), span.b[0] - span.a[0])
      // Each end's attachments in the world, top down and then left to right as seen along the span, so
      // cable k runs from the k-th at one end to the k-th at the other, however either support is turned.
      const end = (p: Placed | undefined, design: Design | undefined, at: [number, number]) => {
        const d = design ?? fallback
        const [ax, ay] = p && design ? [-Math.sin(p.bearing), Math.cos(p.bearing)] : across
        const lower = design ? 1 : 0.6
        const pole = !!design && p?.kind === 'pole'
        const arm = ([off, up]: [number, number]) => [ax * off, ay * off, up * lower]
        const hangs = d.attachments.map(arm).sort((m, k) => (Math.abs(m[2] - k[2]) > 0.5 ? k[2] - m[2] : m[0] * across[0] + m[1] * across[1] - (k[0] * across[0] + k[1] * across[1])))
        return { x: at[0], y: at[1], hangs, earth: d.earth && design ? arm(d.earth) : null, pole }
      }
      const a = end(from, ends[0], from && ends[0] ? [from.x, from.y] : span.a)
      const b = end(to, ends[1], to && ends[1] ? [to.x, to.y] : span.b)
      // Where a cable hangs: a pole's from its foot, grown with it further out; a tower's in place.
      const hang = (e: ReturnType<typeof end>, arm: number[]): number[] => (e.pole ? [e.x, e.y, 0, 1, ...arm] : [e.x + arm[0], e.y + arm[1], arm[2], 0, 0, 0, 0])
      const strings: [number[], number[]][] = []
      for (let k = 0; k < cables; k++) strings.push([a.hangs[(span.slots[0] + k) % a.hangs.length], b.hangs[(span.slots[1] + k) % b.hangs.length]])
      if (a.earth && b.earth) strings.push([a.earth, b.earth])
      for (const [armA, armB] of strings) {
        const [fa, fb] = [hang(a, armA), hang(b, armB)]
        const sag = Math.min(wireSag(length, span.kind), Math.min(armA[2], armB[2]) * 0.65)
        wires.push(fa[0], fa[1], fa[2], fa[3], fb[0], fb[1], fb[2], fb[3], fa[4], fa[5], fa[6], fb[4], fb[5], fb[6], sag)
      }
    }
    this.pending = { models: new Map([...instances].map(([family, list]) => [family, Float32Array.from(list)])), wires: Float32Array.from(wires) }
    map.triggerRepaint()
  }

  render(gl: WebGL2RenderingContext, args: CustomRenderMethodInput): void {
    const map = this.map
    if (!map || !this.solid || !this.wire) return
    if (this.pending) {
      const built = this.pending
      this.pending = null
      for (const model of this.models.values()) model.count = 0
      for (const [family, data] of built.models) {
        const model = this.model(gl, family)
        gl.bindBuffer(gl.ARRAY_BUFFER, model.places)
        gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW)
        model.count = data.length / 4
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, this.wireBuffer)
      gl.bufferData(gl.ARRAY_BUFFER, built.wires, gl.STATIC_DRAW)
      this.wireCount = built.wires.length / WIRE_STRIDE
    }
    const zoom = map.getZoom()
    if (zoom < MIN_ZOOM - 0.5) return
    const [ox, oy, s] = this.origin
    const main = args.defaultProjectionData.mainMatrix
    const local = [s, 0, 0, 0, 0, -s, 0, 0, 0, 0, s, 0, ox, oy, 0, 1]
    const matrix = new Float32Array(16)
    for (let column = 0; column < 4; column++) {
      for (let row = 0; row < 4; row++) {
        let sum = 0
        for (let k = 0; k < 4; k++) sum += main[k * 4 + row] * local[column * 4 + k]
        matrix[column * 4 + row] = sum
      }
    }
    const look = LOOK[this.theme]
    const grow = growPoles(zoom)
    gl.enable(gl.DEPTH_TEST)
    gl.depthFunc(gl.LEQUAL)
    gl.depthMask(true)
    gl.disable(gl.CULL_FACE)
    gl.disable(gl.BLEND)
    const u = this.uniforms
    gl.useProgram(this.solid)
    gl.uniformMatrix4fv(u.u_matrix, false, matrix)
    gl.uniform3fv(u.u_sun, SUN)
    gl.uniform1f(u.u_ambient, look.ambient)
    gl.uniform1f(u.u_diffuse, look.diffuse)
    gl.uniform3fv(u.u_tint, look.tint)
    for (const model of this.models.values()) {
      if (!model.count) continue
      gl.uniform1f(u.u_grow, model.pole ? grow : 1)
      gl.bindVertexArray(model.vao)
      gl.drawArraysInstanced(gl.TRIANGLES, 0, model.vertices, model.count)
    }
    if (this.wireCount) {
      // The wires last, softened at their edges over what is behind them, hiding nothing.
      const w = this.wireUniforms
      gl.useProgram(this.wire)
      gl.uniformMatrix4fv(w.u_matrix, false, matrix)
      gl.uniform2f(w.u_viewport, gl.drawingBufferWidth, gl.drawingBufferHeight)
      gl.uniform1f(w.u_pixel, window.devicePixelRatio || 1)
      gl.uniform1f(w.u_grow, grow)
      gl.uniform4fv(w.u_color, look.wire)
      gl.enable(gl.BLEND)
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
      gl.depthMask(false)
      gl.bindVertexArray(this.wireVao)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, (WIRE_SEGMENTS + 1) * 2, this.wireCount)
      gl.depthMask(true)
    }
    gl.bindVertexArray(null)
  }
}

/** Metres east and north of the origin of a Mercator point. */
function toMetresMerc(x: number, y: number, o: MercatorCoordinate, unit: number): [number, number] {
  return [(x - o.x) / unit, (o.y - y) / unit]
}

function program(gl: WebGL2RenderingContext, vertex: string, fragment: string): WebGLProgram {
  const p = gl.createProgram()!
  for (const [type, source] of [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, fragment],
  ] as const) {
    const shader = gl.createShader(type)!
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(`[power] shader: ${gl.getShaderInfoLog(shader)}`)
    gl.attachShader(p, shader)
  }
  gl.linkProgram(p)
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`[power] program: ${gl.getProgramInfoLog(p)}`)
  return p
}

// The map holds this module's layer: swapped in place while developing, the module would lose hold
// of it (theme would no longer reach it), so a change reloads the page instead.
import.meta.hot?.accept(() => window.location.reload())

let layer: PowerLayer | null = null

export function addPower(map: MapLibreMap, before: string): void {
  if (map.getLayer(POWER_LAYER)) return
  layer = new PowerLayer()
  map.addLayer(layer, map.getLayer(before) ? before : undefined)
}

export function setPowerTheme(theme: MapTheme): void {
  layer?.setTheme(theme)
}

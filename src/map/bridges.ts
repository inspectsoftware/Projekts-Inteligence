import earcut from 'earcut'
import type { Feature } from 'geojson'
import { type CustomLayerInterface, type CustomRenderMethodInput, type GeoJSONFeature, type Map as MapLibreMap, MercatorCoordinate } from 'maplibre-gl'
import { meshCovers, setBridgeDecks } from './city/layer'
import { OWN_SOURCE } from './ownStyle'
import { ownFeatures } from './ownFeatures'
import { runSliced } from './sliced'
import { clipLine, stitch } from './power'
import { STREETS_ZOOM, onStreetsTiles } from './streets'
import type { MapTheme } from './style'

/**
 * Bridges standing in 3D close in: each deck's sides, its parapets or railings, and the piers it
 * stands on down to the ground or the water. The streets on a bridge are painted lane by lane as a
 * flat layer on the ground (map/streets.ts) and must stay exactly where they are, so the deck's top
 * stays at street level and the bridge is built down and up from it: the ground and the water are
 * at z = 0 too, and a deck with its sides and piers hanging below that looks just as a deck raised
 * over lower ground does, while every lane, zebra and arrow keeps its place. Only the underside is
 * made up, and it is never seen: the deck, and its underside over the gaps between its decks, are
 * first drawn into the depth alone, so nothing of the bridge below shows through it. The 2D shadow
 * the streets cast under a bridge stays as it is.
 *
 * Road decks come from the streets lane by lane; footbridges and railway bridges, which those do
 * not have, are given decks of their own from our tiles (layers road and rail), and so are the
 * piers: along each bridge's line, about a span apart, deeper over water, shallow at its ends where
 * it meets the ground, moved off the roads and railways that run under it. Like the trees (osmTrees.ts), it is not lifted onto the relief. Where Rīga's
 * photographed mesh is drawn it shows the real bridges, so none is drawn there.
 */
export const BRIDGES_LAYER = 'bridges-3d'
const MIN_ZOOM = STREETS_ZOOM

/** Kinds of face, each coloured by the theme's palette (PALETTES, in this order). */
const FASCIA = 0
const PARAPET = 1
const RAILING = 2
const PIER = 3
const FOOT_DECK = 4
const RAIL_DECK = 5

const PALETTES: Record<MapTheme, string[]> = {
  light: ['#bdb7ad', '#cfcac1', '#7d838a', '#c4beb4', '#e4e3dd', '#a39e96', '#6b6f75'],
  dark: ['#35404b', '#3f4a56', '#6f7c89', '#36414c', '#2b3642', '#2a323b', '#8a96a3'],
}

/** Road classes the streets lane by lane build (scripts/extract-roads.mjs): their decks come from there. */
const LANE_CLASSES = new Set(['motorway', 'motorway_link', 'trunk', 'trunk_link', 'primary', 'primary_link', 'secondary', 'secondary_link', 'tertiary', 'tertiary_link', 'unclassified', 'residential', 'living_street', 'service', 'road', 'busway'])
/** Half a deck's width, metres, for the bridges our tiles give a deck of their own. */
const OWN_DECK: Record<string, number> = { footway: 1.5, path: 1.5, cycleway: 1.5, steps: 1.5, bridleway: 1.5, pedestrian: 2.5, track: 2 }
const RAIL_CLASSES = new Set(['rail', 'narrow_gauge', 'light_rail', 'subway'])

/** How thick a deck is under its surface, metres: thicker for the bigger roads and for rail. */
export function deckThickness(cls: string): number {
  if (/^(motorway|trunk)/.test(cls) || RAIL_CLASSES.has(cls)) return 1.8
  if (/^(primary|secondary|tertiary)/.test(cls)) return 1.4
  return 1
}

/** Whether a bridge of this class has a solid concrete parapet; the others have a railing. */
export function solidParapet(cls: string): boolean {
  return /^(motorway|trunk|primary)/.test(cls) || RAIL_CLASSES.has(cls)
}

/** How far a bridge stands over what it crosses, metres: 5.5 a level, at least 9 over water. */
export function bridgeClearance(layer: number, overWater: boolean): number {
  const level = 5.5 * Math.max(1, layer)
  return overWater ? Math.max(9, level) : level
}

/** A pier every so many metres: further apart under the motorways. */
export function pierSpan(cls: string): number {
  return /^(motorway|trunk)/.test(cls) ? 45 : 30
}

/** Where along a bridge `length` long its piers stand: evenly, about `span` apart, none within 6 m of its ends. */
export function pierStations(length: number, span: number): number[] {
  const n = Math.round(length / span) - 1
  const out: number[] = []
  for (let k = 1; k <= n; k++) {
    const s = (length * k) / (n + 1)
    if (s >= 6 && s <= length - 6) out.push(s)
  }
  return out
}

/**
 * The piers' stations and how far each may move to stand clear: a bridge too short for even one
 * by its span, but over a road or railway, still asks for one at its middle, anywhere along its
 * middle 80% (on the median between two carriageways, say); none if it finds no place there.
 */
export function pierPlan(length: number, span: number, overRoad: boolean): { stations: number[]; shift: number } {
  const stations = pierStations(length, span)
  if (!stations.length && overRoad && length >= 20) return { stations: [length / 2], shift: length * 0.4 }
  return { stations, shift: span * 0.4 }
}

/** How deep the ground lies under a bridge at `s` along it: its clearance, rising to nothing over its first and last 15%, where it meets the approaches. */
export function clearanceAt(s: number, length: number, clearance: number): number {
  if (length <= 0) return 0
  const f = s / length
  return clearance * Math.max(0, Math.min(1, f / 0.15, (1 - f) / 0.15))
}

/** Half a railway deck's width, metres: one track or two. */
export function railHalfWidth(tracks = 1): number {
  return tracks >= 2 ? 3.2 : 2.4
}

type Ring = readonly (readonly number[])[]

/** Whether (x, y) is inside the rings, by the even-odd rule (holes stay out). */
export function insideRings(x: number, y: number, rings: readonly Ring[]): boolean {
  let inside = false
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [ax, ay] = ring[i]
      const [bx, by] = ring[j]
      if (ay > y !== by > y && x < ax + ((y - ay) * (bx - ax)) / (by - ay)) inside = !inside
    }
  }
  return inside
}

/**
 * Whether a footbridge's piece lies on the ground: shorter than 25 m, over no water, and crossing no
 * waterway nor a road or railway below its layer (a footpath or steps it meets on the bank do not
 * count). OSM carries a road bridge's pavement off its ends onto the bank as short bridge pieces like
 * these; built, their railings and deck would stand on the ground and the road beside the bridge's end.
 */
export function onGround(points: Ring, layer: number, water: readonly (readonly Ring[])[], waterways: readonly Ring[], lower: readonly { points: Ring; layer: number; path?: boolean }[]): boolean {
  let length = 0
  for (let i = 1; i < points.length; i++) length += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1])
  if (length >= 25) return false
  if (water.some((rings) => points.some(([x, y]) => insideRings(x, y, rings)))) return false
  return !waterways.some((line) => crosses(points, line)) && !lower.some((line) => !line.path && line.layer < layer && crosses(points, line.points))
}

/** A deck: its outline (metres), its box, and the road it carries. */
export interface Deck {
  rings: number[][][]
  box: [number, number, number, number]
  cls: string
  /** Its outline's edges by the 4 m rows of its box they cross, [ax, ay, bx, by] each: a point asks its row's alone. */
  rows: number[][]
}

const ROW = 4

/** The box around some points: west, south, east, north. */
export function boxOf(points: readonly (readonly number[])[]): [number, number, number, number] {
  const box: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity]
  for (const [x, y] of points) {
    box[0] = Math.min(box[0], x)
    box[1] = Math.min(box[1], y)
    box[2] = Math.max(box[2], x)
    box[3] = Math.max(box[3], y)
  }
  return box
}

/** Whether two boxes meet, or come within `pad` metres of each other. */
export function boxesMeet(a: readonly number[], b: readonly number[], pad = 0): boolean {
  return a[0] <= b[2] + pad && a[2] >= b[0] - pad && a[1] <= b[3] + pad && a[3] >= b[1] - pad
}

export function deckOf(rings: number[][][], cls: string): Deck {
  const box = boxOf(rings.flat())
  const rows: number[][] = Array.from({ length: Math.max(1, Math.floor((box[3] - box[1]) / ROW) + 1) }, () => [])
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [ax, ay] = ring[i]
      const [bx, by] = ring[j]
      const last = Math.floor((Math.max(ay, by) - box[1]) / ROW)
      for (let r = Math.floor((Math.min(ay, by) - box[1]) / ROW); r <= last; r++) rows[r].push(ax, ay, bx, by)
    }
  }
  return { rings, box, cls, rows }
}

/** The deck under a point, if any. */
export function deckAt(x: number, y: number, decks: readonly Deck[]): Deck | null {
  for (const d of decks) {
    if (x < d.box[0] || x > d.box[2] || y < d.box[1] || y > d.box[3]) continue
    // The even-odd rule as insideRings has it, over the edges of the point's row only.
    const row = d.rows[Math.floor((y - d.box[1]) / ROW)]
    let inside = false
    for (let i = 0; i < row.length; i += 4) {
      const [ax, ay, bx, by] = [row[i], row[i + 1], row[i + 2], row[i + 3]]
      if (ay > y !== by > y && x < ax + ((y - ay) * (bx - ax)) / (by - ay)) inside = !inside
    }
    if (inside) return d
  }
  return null
}

/**
 * Whether a point lies on any of the decks, as deckAt has it, but asking only the decks filed under
 * its square of `cell` metres: the city asks it of thousands of blocks' corners, over as many decks.
 */
export function onDecks(decks: readonly Deck[], cell = 32): (x: number, y: number) => boolean {
  const squares = new Map<string, Deck[]>()
  for (const d of decks) {
    for (let i = Math.floor(d.box[0] / cell); i <= Math.floor(d.box[2] / cell); i++) {
      for (let j = Math.floor(d.box[1] / cell); j <= Math.floor(d.box[3] / cell); j++) {
        const key = `${i},${j}`
        const list = squares.get(key)
        if (list) list.push(d)
        else squares.set(key, [d])
      }
    }
  }
  return (x, y) => {
    const list = squares.get(`${Math.floor(x / cell)},${Math.floor(y / cell)}`)
    return !!list && deckAt(x, y, list) !== null
  }
}

/**
 * How far a bridge reaches either side of the point (x, y) on it, along the unit (cx, cy) across
 * it: from the deck there out to its edges, over any gaps between decks narrower than `gap` (a
 * median, a tram's track, the space between a carriageway and its pavement). Sampled every
 * `step` m up to `reach` m out; null where no deck lies within a few metres of the point.
 */
export function spanAcross(x: number, y: number, cx: number, cy: number, decks: readonly Deck[], reach = 20, gap = 8, step = 0.5): [number, number] | null {
  const n = Math.round(reach / step)
  const covered = (k: number) => deckAt(x + cx * k * step, y + cy * k * step, decks) !== null
  // The deck the point is on, or the nearest one to it: the line in the tiles may run off its deck.
  let start: number | null = null
  for (let k = 0; k <= 4 / step && start === null; k++) start = covered(k) ? k : covered(-k) ? -k : null
  if (start === null) return null
  const from = start
  const edge = (dir: 1 | -1) => {
    let last = from
    for (let k = from + dir; Math.abs(k) <= n && Math.abs(k - last) * step <= gap; k += dir) if (covered(k)) last = k
    return last * step + (dir * step) / 2
  }
  return [edge(-1), edge(1)]
}

/** Half a road's or railway's width, metres: as mapped, else by its lanes, else by its class. */
export function underHalfWidth(cls: string, width?: unknown, lanes?: unknown): number {
  const mapped = Number.parseFloat(String(width ?? ''))
  if (mapped > 0) return mapped / 2
  if (Number(lanes) > 0) return Number(lanes) * 1.75 + 0.5
  if (RAIL_CLASSES.has(cls)) return railHalfWidth()
  if (cls === 'tram') return 1.6
  if (cls in OWN_DECK) return 1.25
  if (cls.endsWith('_link')) return 3.5
  if (/^(motorway|trunk)/.test(cls)) return 5.5
  if (/^(primary|secondary)/.test(cls)) return 5
  if (/^tertiary/.test(cls)) return 4
  if (cls === 'service') return 2.5
  return 3
}

/** A road or railway under a bridge: its line, metres, and half its width. */
export interface Under {
  points: readonly (readonly number[])[]
  half: number
}

/** The distance between the segments a to b and c to d. */
function segmentGap(a: readonly number[], b: readonly number[], c: readonly number[], d: readonly number[]): number {
  const side = (p: readonly number[], q: readonly number[], r: readonly number[]) => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]))
  if (side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0) return 0
  const toSegment = (p: readonly number[], q: readonly number[], r: readonly number[]) => {
    const [dx, dy] = [r[0] - q[0], r[1] - q[1]]
    const l = dx * dx + dy * dy
    const t = l ? Math.max(0, Math.min(1, ((p[0] - q[0]) * dx + (p[1] - q[1]) * dy) / l)) : 0
    return Math.hypot(p[0] - q[0] - dx * t, p[1] - q[1] - dy * t)
  }
  return Math.min(toSegment(a, c, d), toSegment(b, c, d), toSegment(c, a, b), toSegment(d, a, b))
}

/**
 * Whether a pier's footing, a slab from a to b `radius` thick either side, stands clear of every
 * road and railway under the bridge, with `margin` to spare beyond each one's edge.
 */
export function pierClear(a: readonly number[], b: readonly number[], radius: number, under: readonly Under[], margin = 0.5): boolean {
  for (const line of under) {
    for (let i = 1; i < line.points.length; i++) if (segmentGap(a, b, line.points[i - 1], line.points[i]) < radius + line.half + margin) return false
  }
  return true
}

/**
 * The piers' places along a bridge: each station where `ok` holds, else the nearest place within
 * `shift` metres of it where it does, a metre at a time; a pier with none is left out, and so is
 * one that would land within 3 m of the one before.
 */
export function placePiers(stations: readonly number[], ok: (s: number) => boolean, shift: number): number[] {
  const out: number[] = []
  for (const s of stations) {
    for (let d = 0; d <= shift; d++) {
      const at = [s - d, s + d].find((t) => ok(t) && !(out.length && t - out[out.length - 1] < 3))
      if (at === undefined) continue
      out.push(at)
      break
    }
  }
  return out
}

/**
 * Which way is out from a parapet's segment a to b: the side 1 m off it that no deck lies on. The
 * streets draw a parapet along a deck's outer edge only, so one side is deck and the other is not.
 * Returns the outward unit normal and the deck found, which gives the parapet its road's class.
 */
export function outward(a: readonly number[], b: readonly number[], decks: readonly Deck[]): { normal: [number, number]; deck: Deck | null } {
  const dx = b[0] - a[0]
  const dy = b[1] - a[1]
  const l = Math.hypot(dx, dy) || 1
  const right: [number, number] = [dy / l, -dx / l]
  const [mx, my] = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]
  const onRight = deckAt(mx + right[0], my + right[1], decks)
  if (onRight) return { normal: [-right[0], -right[1]], deck: onRight }
  return { normal: right, deck: deckAt(mx - right[0], my - right[1], decks) }
}

/** A line widened to `half` either side: two triangles a segment, [x, y] each, a little past its ends so the joints close. */
export function deckStrip(points: readonly (readonly number[])[], half: number): number[][] {
  const out: number[][] = []
  for (let i = 1; i < points.length; i++) {
    const [ax, ay] = points[i - 1]
    const [bx, by] = points[i]
    const l = Math.hypot(bx - ax, by - ay)
    if (!l) continue
    const [ux, uy] = [(bx - ax) / l, (by - ay) / l]
    const [nx, ny] = [-uy * half, ux * half]
    const ext = Math.min(half * 0.4, l / 2)
    const [sx, sy, ex, ey] = [ax - ux * ext, ay - uy * ext, bx + ux * ext, by + uy * ext]
    const quad = [[sx + nx, sy + ny], [sx - nx, sy - ny], [ex - nx, ey - ny], [ex + nx, ey + ny]]
    for (const k of [0, 1, 2, 0, 2, 3]) out.push(quad[k])
  }
  return out
}

/** The bridge built in metres from the origin: the depth-only decks, then the outward-facing sides, then everything else; x, y, z and a kind a vertex. */
interface Built {
  deck: Float32Array
  faces: Float32Array
  fascia: number
  /** Mercator x, y of the metres' origin, and Mercator units to a metre there. */
  origin: [number, number, number]
}

/** Collects the triangles: walls wound to face out (culled from behind), and closed boxes. */
class Mesh {
  readonly deck: number[] = []
  readonly fascia: number[] = []
  readonly rest: number[] = []

  /** A wall from a to b, z0 to z1, facing out along n: wound anticlockwise as seen from outside. */
  wall(a: readonly number[], b: readonly number[], n: readonly number[], z0: number, z1: number, kind: number, into = this.fascia): void {
    let [p, q] = [a, b]
    // Seen from outside, looking in along -n with z up, the right is (-ny, nx).
    if ((q[0] - p[0]) * -n[1] + (q[1] - p[1]) * n[0] < 0) [p, q] = [q, p]
    const quad = [[p[0], p[1], z0], [q[0], q[1], z0], [q[0], q[1], z1], [p[0], p[1], z1]]
    for (const k of [0, 1, 2, 0, 2, 3]) into.push(...quad[k], kind)
  }

  /** A box along a to b, `half` either side of it, z0 to z1. */
  box(a: readonly number[], b: readonly number[], half: number, z0: number, z1: number, kind: number): void {
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1
    const [nx, ny] = [(-(b[1] - a[1]) / l) * half, ((b[0] - a[0]) / l) * half]
    const c = [
      [a[0] + nx, a[1] + ny],
      [b[0] + nx, b[1] + ny],
      [b[0] - nx, b[1] - ny],
      [a[0] - nx, a[1] - ny],
    ]
    for (let k = 0; k < 4; k++) {
      const [p, q] = [c[k], c[(k + 1) % 4]]
      const quad = [[p[0], p[1], z0], [q[0], q[1], z0], [q[0], q[1], z1], [p[0], p[1], z1]]
      for (const i of [0, 1, 2, 0, 2, 3]) this.rest.push(...quad[i], kind)
    }
    for (const z of [z0, z1]) for (const i of [0, 1, 2, 0, 2, 3]) this.rest.push(c[i][0], c[i][1], z, kind)
  }

  /** A flat strip of triangles at height z, seen from above. */
  top(triangles: readonly (readonly number[])[], z: number, kind: number): void {
    for (const [x, y] of triangles) this.rest.push(x, y, z, kind)
  }
}

/** A parapet or railing along a line, on its outward side, and the deck's side under it, z = 0 down to -thickness; only the segments `keep` keeps. */
function edge(mesh: Mesh, points: readonly (readonly number[])[], normals: readonly (readonly number[])[], cls: string, thickness: number, keep: (a: readonly number[], b: readonly number[], n: readonly number[]) => boolean = () => true): void {
  const solid = solidParapet(cls)
  // A railing's post every 2 m, carried on round the corners.
  let carried = 0
  for (let i = 1; i < points.length; i++) {
    const [a, b] = [points[i - 1], points[i]]
    const n = normals[i - 1]
    const off = (p: readonly number[], d: number) => [p[0] + n[0] * d, p[1] + n[1] * d]
    const l = Math.hypot(b[0] - a[0], b[1] - a[1])
    if (!l || !keep(a, b, n)) continue
    if (solid) {
      mesh.box(off(a, 0.15), off(b, 0.15), 0.125, 0, 1.1, PARAPET)
      mesh.wall(off(a, 0.28), off(b, 0.28), n, -thickness, 0, FASCIA)
    } else {
      mesh.box(off(a, 0.1), off(b, 0.1), 0.035, 1.02, 1.1, RAILING)
      mesh.box(off(a, 0.1), off(b, 0.1), 0.02, 0.45, 0.5, RAILING)
      for (let s = carried; s < l; s += 2) {
        const t = s / l
        const p = off([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], 0.1)
        const u = [((b[0] - a[0]) / l) * 0.03, ((b[1] - a[1]) / l) * 0.03]
        mesh.box([p[0] - u[0], p[1] - u[1]], [p[0] + u[0], p[1] + u[1]], 0.03, 0, 1.06, RAILING)
      }
      carried = (((carried - l) % 2) + 2) % 2
      mesh.wall(off(a, 0.14), off(b, 0.14), n, -thickness, 0, FASCIA)
    }
  }
}

/** A pier at (x, y) across a deck running at `angle`: a slab from `lo` to `hi` across (to the left is plus) and 1.2 m thick, from the deck's underside down to the ground, on a wider footing. */
function pier(mesh: Mesh, x: number, y: number, angle: number, lo: number, hi: number, top: number, bottom: number): void {
  const [cx, cy] = [Math.cos(angle + Math.PI / 2), Math.sin(angle + Math.PI / 2)]
  const a = [x + cx * lo, y + cy * lo]
  const b = [x + cx * hi, y + cy * hi]
  mesh.box(a, b, 0.6, bottom, top, PIER)
  const footing = Math.min(0.8, (top - bottom) / 3)
  mesh.box([a[0] - cx * 0.5, a[1] - cy * 0.5], [b[0] + cx * 0.5, b[1] + cy * 0.5], 1.1, bottom, bottom + footing, PIER)
}

const VERTEX = `#version 300 es
precision highp float;
uniform mat4 u_matrix;
in vec4 a_pos;
out vec3 v_pos;
flat out int v_kind;

void main() {
  v_pos = a_pos.xyz;
  v_kind = int(a_pos.w + 0.5);
  gl_Position = u_matrix * vec4(a_pos.xyz, 1.0);
}
`
const FRAGMENT = `#version 300 es
precision highp float;
uniform vec3 u_sun;
uniform float u_ambient;
uniform float u_diffuse;
uniform vec3 u_palette[7];
in vec3 v_pos;
flat in int v_kind;
out vec4 fragColor;

void main() {
  // Lit flat, the face's normal from how the position changes across the screen (as the city is).
  vec3 n = normalize(cross(dFdx(v_pos), dFdy(v_pos)));
  float light = u_ambient * (0.8 + 0.2 * n.z) + u_diffuse * max(dot(n, u_sun), 0.0);
  fragColor = vec4(u_palette[v_kind] * light, 1.0);
}
`

/** Towards the sun, as the city has it: from the south-south-west, 35° up. */
export const SUN = (() => {
  const azimuth = 210 * (Math.PI / 180)
  const elevation = 35 * (Math.PI / 180)
  return [Math.sin(azimuth) * Math.cos(elevation), Math.cos(azimuth) * Math.cos(elevation), Math.sin(elevation)]
})()
export const LIGHTING: Record<MapTheme, [ambient: number, diffuse: number]> = { light: [0.95, 0.22], dark: [0.62, 0.3] }
export const rgb = (hex: string) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255)

function lineCoords(feature: GeoJSONFeature): number[][][] {
  const g = feature.geometry
  if (g.type === 'LineString') return [g.coordinates]
  if (g.type === 'MultiLineString') return g.coordinates
  return []
}

function polygonCoords(geometry: Feature['geometry'] | GeoJSONFeature['geometry']): number[][][][] {
  if (geometry.type === 'Polygon') return [geometry.coordinates]
  if (geometry.type === 'MultiPolygon') return geometry.coordinates
  return []
}

/** A bridge's line from our tiles, cut to its tile and pieced back together across tiles. */
interface BridgeLine {
  points: [number, number][]
  cut?: [boolean, boolean]
  cls: string
  layer: number
  rail: boolean
}

class BridgesLayer implements CustomLayerInterface {
  readonly id = BRIDGES_LAYER
  readonly type = 'custom'
  readonly renderingMode = '3d'
  private map: MapLibreMap | null = null
  private program: WebGLProgram | null = null
  private uniforms: Record<string, WebGLUniformLocation | null> = {}
  private buffers: WebGLBuffer[] = []
  private vaos: WebGLVertexArrayObject[] = []
  private counts = { deck: 0, fascia: 0, faces: 0 }
  private pending: Built | null = null
  private origin: [number, number, number] = [0, 0, 1]
  private timer = 0
  private theme: MapTheme = 'light'
  /** The streets' bridge pieces in hand, lon/lat. */
  private streets: Feature[] = []
  private stopStreets: (() => void) | null = null
  /** Stops the rebuild under way, which runs a slice at a time (see build). */
  private stopBuild: (() => void) | null = null
  // A rebuild under way is given up too: it would finish with what the tiles and the view were.
  private readonly refresh = () => {
    clearTimeout(this.timer)
    this.stopBuild?.()
    this.timer = window.setTimeout(() => this.rebuild(), 300)
  }
  private readonly onData = (e: { sourceId?: string; tile?: unknown }) => {
    if (e.sourceId === OWN_SOURCE && e.tile) this.refresh()
  }

  onAdd(map: MapLibreMap, gl: WebGL2RenderingContext): void {
    this.map = map
    const program = gl.createProgram()!
    for (const [type, source] of [
      [gl.VERTEX_SHADER, VERTEX],
      [gl.FRAGMENT_SHADER, FRAGMENT],
    ] as const) {
      const shader = gl.createShader(type)!
      gl.shaderSource(shader, source)
      gl.compileShader(shader)
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(`[bridges] shader: ${gl.getShaderInfoLog(shader)}`)
      gl.attachShader(program, shader)
    }
    gl.linkProgram(program)
    this.program = program
    for (const name of ['u_matrix', 'u_sun', 'u_ambient', 'u_diffuse', 'u_palette']) this.uniforms[name] = gl.getUniformLocation(program, name)
    gl.bindVertexArray(null)
    const at = gl.getAttribLocation(program, 'a_pos')
    for (let k = 0; k < 2; k++) {
      const buffer = gl.createBuffer()!
      const vao = gl.createVertexArray()!
      gl.bindVertexArray(vao)
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
      gl.enableVertexAttribArray(at)
      gl.vertexAttribPointer(at, 4, gl.FLOAT, false, 0, 0)
      gl.bindVertexArray(null)
      this.buffers.push(buffer)
      this.vaos.push(vao)
    }
    this.stopStreets = onStreetsTiles((features) => {
      this.streets = features.filter((f) => Number(f.properties?.layer) >= 1 && ['carriageway', 'junction', 'parapet'].includes(String(f.properties?.kind)))
      this.refresh()
    })
    map.on('moveend', this.refresh)
    map.on('sourcedata', this.onData)
    this.refresh()
  }

  onRemove(map: MapLibreMap, gl: WebGL2RenderingContext): void {
    clearTimeout(this.timer)
    this.stopBuild?.()
    this.stopStreets?.()
    setBridgeDecks(null)
    map.off('moveend', this.refresh)
    map.off('sourcedata', this.onData)
    for (const buffer of this.buffers) gl.deleteBuffer(buffer)
    for (const vao of this.vaos) gl.deleteVertexArray(vao)
    gl.deleteProgram(this.program)
    this.map = null
  }

  setTheme(theme: MapTheme): void {
    this.theme = theme
    this.map?.triggerRepaint()
  }

  /** Begins the bridges anew, the rebuild under way given up. */
  private rebuild(): void {
    this.stopBuild?.()
    this.stopBuild = runSliced(this.build())
  }

  /**
   * The bridges in view, from the tiles the map has. A view of the Daugava's bridges takes 50 to
   * 100 ms, a frozen map: done a few milliseconds at a time instead, between its frames, yielding
   * after each street, road and bridge; the bridges drawn until then stay until it is done.
   */
  private *build(): Generator<void, void> {
    const map = this.map
    if (!map) return
    const empty: Built = { deck: new Float32Array(0), faces: new Float32Array(0), fascia: 0, origin: this.origin }
    if (map.getZoom() < MIN_ZOOM - 0.5 || !map.getSource(OWN_SOURCE)) {
      this.pending = empty
      setBridgeDecks(null)
      map.triggerRepaint()
      return
    }
    const o = MercatorCoordinate.fromLngLat(map.getCenter(), 0)
    const unit = o.meterInMercatorCoordinateUnits()
    const toMetres = (lon: number, lat: number): [number, number] => {
      const m = MercatorCoordinate.fromLngLat({ lng: lon, lat }, 0)
      return [(m.x - o.x) / unit, (o.y - m.y) / unit]
    }
    const toLngLat = (x: number, y: number) => new MercatorCoordinate(o.x + x * unit, o.y - y * unit).toLngLat()
    const covered = (x: number, y: number) => {
      const at = toLngLat(x, y)
      return meshCovers(at.lng, at.lat)
    }
    const bounds = map.getBounds()
    const [w, s] = toMetres(bounds.getWest(), bounds.getSouth())
    const [e, n] = toMetres(bounds.getEast(), bounds.getNorth())
    const view = [w - 200, s - 200, e + 200, n + 200]
    const inView = ([x, y]: readonly number[]) => x >= view[0] && x <= view[2] && y >= view[1] && y <= view[3]
    const mesh = new Mesh()

    // The streets' decks: into the depth as they are, and what the parapets along them need.
    const decks: Deck[] = []
    const deckLayer = new Map<Deck, number>()
    for (const f of this.streets) {
      yield
      if (f.properties?.kind === 'parapet') continue
      for (const polygon of polygonCoords(f.geometry)) {
        const rings = polygon.map((ring) => ring.map(([lon, lat]) => toMetres(lon, lat)))
        if (!rings[0]?.some(inView)) continue
        // Asked of thousands of times a rebuild: its outline to a quarter metre, as few points as that takes.
        const deck = deckOf(rings.map((ring) => simplify(ring, 0.25)), String(f.properties?.highway ?? ''))
        if (covered((deck.box[0] + deck.box[2]) / 2, (deck.box[1] + deck.box[3]) / 2)) continue
        decks.push(deck)
        deckLayer.set(deck, Number(f.properties?.layer))
        const flat = rings.flat()
        const holes: number[] = []
        let count = 0
        for (const ring of rings.slice(0, -1)) holes.push((count += ring.length))
        for (const i of earcut(flat.flat(), holes)) mesh.deck.push(flat[i][0], flat[i][1], 0, 0)
      }
    }
    for (const f of this.streets) {
      yield
      if (f.properties?.kind !== 'parapet' || f.geometry.type !== 'LineString') continue
      // The streets sample their edges every metre or so: straight runs are one segment here.
      const points = simplify(f.geometry.coordinates.map(([lon, lat]) => toMetres(lon, lat)), 0.1)
      if (!points.some(inView)) continue
      // A parapet runs along one deck's edge, the deck on the same side all the way: which side is
      // asked of its longest few segments, the most of them deciding.
      const segments = points.slice(1).map((_, i) => i).sort((i, k) => dist(points[k], points[k + 1]) - dist(points[i], points[i + 1])).slice(0, 3)
      const votes = segments.map((i) => ({ i, side: outward(points[i], points[i + 1], decks) })).filter((v) => v.side.deck)
      if (!votes.length) continue
      const deck = votes[0].side.deck!
      const right = (i: number) => {
        const l = dist(points[i], points[i + 1]) || 1
        return [(points[i + 1][1] - points[i][1]) / l, -(points[i + 1][0] - points[i][0]) / l]
      }
      const sign = votes.reduce((sum, v) => sum + Math.sign(v.side.normal[0] * right(v.i)[0] + v.side.normal[1] * right(v.i)[1]), 0) >= 0 ? 1 : -1
      const mid = points[Math.floor(points.length / 2)]
      if (covered(mid[0], mid[1])) continue
      edge(mesh, points, points.slice(1).map((_, i) => right(i).map((v) => v * sign)), deck.cls, deckThickness(deck.cls))
    }

    // Our tiles' bridges: every road's and railway's, for their piers; footbridges' and railways' decks too.
    const pieces: BridgeLine[] = []
    // And the roads and railways that might run under them, which no pier may stand on: by the
    // level each is at, a bridge's own being its layer, the ground's 0.
    const lower: (Under & { layer: number; box: Deck['box']; path: boolean })[] = []
    for (const [sourceLayer, rail] of [['road', false], ['rail', true]] as const) {
      for (const f of ownFeatures(map, sourceLayer)) {
        yield
        const cls = String(f.properties.class ?? '')
        if (!f.properties.tunnel) {
          const half = underHalfWidth(cls, f.properties.width, f.properties.lanes)
          const layer = f.properties.bridge ? Number(f.properties.layer) || 1 : 0
          for (const line of lineCoords(f)) {
            const metres = line.map(([lon, lat]) => toMetres(lon, lat))
            // By its box, not its points: a straight road in the tiles may have none near the view.
            const box = boxOf(metres)
            if (boxesMeet(box, view)) lower.push({ points: metres, half, layer, box, path: cls in OWN_DECK })
          }
        }
        if (!f.properties.bridge) continue
        if (rail ? !RAIL_CLASSES.has(cls) : !LANE_CLASSES.has(cls) && !(cls in OWN_DECK)) continue
        const { _x: tx, _y: ty, _z: tz } = f as unknown as { _x: number; _y: number; _z: number }
        const side = 2 ** tz
        const [cw, cn] = [(tx / side - o.x) / unit, (o.y - ty / side) / unit]
        const [ce, cs] = [((tx + 1) / side - o.x) / unit, (o.y - (ty + 1) / side) / unit]
        for (const line of lineCoords(f)) {
          const metres = line.map(([lon, lat]) => toMetres(lon, lat))
          if (!boxesMeet(boxOf(metres), view)) continue
          for (const piece of clipLine(metres, [cw, cs, ce, cn])) pieces.push({ ...piece, cls, layer: Number(f.properties.layer) || 1, rail })
        }
      }
    }
    // What lies under them: water, for how deep the piers go.
    const water: number[][][][] = []
    for (const f of ownFeatures(map, 'water')) for (const polygon of polygonCoords(f.geometry)) water.push(polygon.map((ring) => ring.map(([lon, lat]) => toMetres(lon, lat))))
    const waterways: number[][][] = []
    for (const f of ownFeatures(map, 'waterway')) for (const line of lineCoords(f)) waterways.push(line.map(([lon, lat]) => toMetres(lon, lat)))
    // A footbridge's way lying on the ground (a road bridge's pavement carried on onto the bank) is not
    // built: asked of each way whole in its tile, before it is joined to the bridge it leads onto.
    const grounded = (p: BridgeLine) => !p.rail && p.cls in OWN_DECK && !p.cut?.some(Boolean) && onGround(p.points, p.layer, water, waterways, lower)
    const bridges = stitch(pieces.filter((p) => !grounded(p)), 0.5, (p) => `${p.cls}|${p.layer}|${p.rail}`)
    // Every deck, the ones the tiles give footbridges and railways too: what a bridge's underside covers.
    const solid = [...decks]
    for (const bridge of bridges) {
      const half = bridge.rail ? railHalfWidth() : OWN_DECK[bridge.cls]
      if (!half) continue
      const strip = deckStrip(bridge.points, half)
      for (let i = 0; i < strip.length; i += 6) solid.push(deckOf([[strip[i], strip[i + 1], strip[i + 2], strip[i + 5]]], bridge.cls))
    }
    for (const bridge of bridges) {
      yield
      const pts = bridge.points
      const along: number[] = [0]
      for (let i = 1; i < pts.length; i++) along.push(along[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]))
      const length = along.at(-1)!
      if (length < 2) continue
      const mid = pointAt(pts, along, length / 2)
      if (covered(mid.x, mid.y)) continue
      const thickness = deckThickness(bridge.cls)
      const ownDeck = bridge.rail ? railHalfWidth() : OWN_DECK[bridge.cls]
      if (ownDeck) {
        // A deck of its own, with its sides and its railings or parapets along both edges. Drawn on top
        // of a road bridge's deck below it, but under one on its own level (a road bridge's pavement
        // where OSM's line runs onto the road's asphalt): there the road's deck, in the depth, wins.
        const roads = decks.filter((d) => deckLayer.get(d) === bridge.layer)
        const over = decks.some((d) => deckLayer.get(d)! < bridge.layer && boxesMeet(d.box, boxOf(pts)))
        mesh.top(deckStrip(pts, ownDeck), over ? 0.02 : -0.02, bridge.rail ? RAIL_DECK : FOOT_DECK)
        // The track on it is the railways' own (map/railways.ts), on the deck's top.
        for (const sign of [1, -1]) {
          const line = pts.map((_, i) => shift(pts, i, sign * ownDeck, Math.min(i, pts.length - 2)))
          const normals = pts.slice(1).map((b, i) => {
            const l = Math.hypot(b[0] - pts[i][0], b[1] - pts[i][1]) || 1
            return [(-(b[1] - pts[i][1]) / l) * sign, ((b[0] - pts[i][0]) / l) * sign]
          })
          // Not along a road's deck on its level (a road bridge's pavement): the road's parapet stands
          // there, and the two, a little apart where OSM's lines are, would draw a thin wedge between them.
          const offRoad = (a: readonly number[], b: readonly number[], n: readonly number[]) => {
            const [mx, my] = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]
            return !deckAt(mx, my, roads) && !deckAt(mx + n[0], my + n[1], roads)
          }
          edge(mesh, line, normals, bridge.rail ? 'rail' : bridge.cls, thickness, offRoad)
        }
      }
      const overWater = water.some((rings) => pts.some(([x, y]) => insideRings(x, y, rings)) || insideRings(mid.x, mid.y, rings)) || waterways.some((line) => crosses(pts, line))
      const clearance = bridgeClearance(bridge.layer, overWater)
      // The decks within reach of this bridge, so each look across it asks only those.
      const box = boxOf(pts)
      const near = solid.filter((d) => boxesMeet(d.box, box, 25))
      // Each look across once: the underside and the piers ask at the same places again and again.
      const looks = new Map<number, { p: ReturnType<typeof pointAt>; cx: number; cy: number; span: [number, number] | null }>()
      const across = (at: number) => {
        let look = looks.get(at)
        if (!look) {
          const p = pointAt(pts, along, at)
          const [cx, cy] = [Math.cos(p.angle + Math.PI / 2), Math.sin(p.angle + Math.PI / 2)]
          looks.set(at, (look = { p, cx, cy, span: spanAcross(p.x, p.y, cx, cy, near) }))
        }
        return look
      }
      // The deck's underside, into the depth alone, over all the bridge is between its outer edges,
      // the gaps between its decks too: seen from above, nothing under it shows through, while the
      // deck's sides above it and what stands beyond its edges still do.
      let before: ReturnType<typeof across> | null = null
      for (let k = 0, n = Math.max(1, Math.ceil(length / 2)); k <= n; k++) {
        const now = across((length * k) / n)
        if (before?.span && now.span) {
          const corner = (c: ReturnType<typeof across>, off: number) => [c.p.x + c.cx * off, c.p.y + c.cy * off]
          const quad = [corner(before, before.span[0]), corner(now, now.span[0]), corner(now, now.span[1]), corner(before, before.span[1])]
          // A hair above the piers' tops, which would otherwise show through it where they meet.
          for (const i of [0, 1, 2, 0, 2, 3]) mesh.deck.push(quad[i][0], quad[i][1], -thickness + 0.02, 0)
        }
        before = now
      }
      // What a pier may not stand on: the roads and railways below this bridge, but not the ones
      // it carries on from at either end.
      const ends = [pts[0], pts[pts.length - 1]]
      const under = lower.filter((line) => line.layer < bridge.layer && boxesMeet(line.box, box, 25) && !ends.some((e) => [line.points[0], line.points[line.points.length - 1]].some((q) => dist(e, q) < 1.5)))
      const half = (ownDeck ? ownDeck * 2 : laneWidth(bridge.cls)) * 0.35
      const placed = new Map<number, ReturnType<typeof fit>>()
      const place = (at: number) => {
        if (!placed.has(at)) placed.set(at, fit(at))
        return placed.get(at)!
      }
      const fit = (at: number) => {
        if (at < 6 || at > length - 6 || clearanceAt(at, length, clearance) < thickness + 0.5) return null
        const { p, cx, cy, span } = across(at)
        // A road's pier only under its deck as the streets draw it: no deck in hand, no pier. And
        // never out past the deck's edges, where it would show beside it from above.
        if (!span || (!ownDeck && !deckAt(p.x, p.y, decks))) return null
        const [lo, hi] = [Math.max(-half, span[0] + 0.3), Math.min(half, span[1] - 0.3)]
        if (hi - lo < 1) return null
        // The footing reaches half a metre further out and 1.1 m along the bridge.
        const a = [p.x + cx * (lo - 0.5), p.y + cy * (lo - 0.5)]
        const b = [p.x + cx * (hi + 0.5), p.y + cy * (hi + 0.5)]
        return pierClear(a, b, 1.1, under) ? { p, lo, hi } : null
      }
      const spacing = pierSpan(bridge.cls)
      const plan = pierPlan(length, spacing, under.some((line) => crosses(pts, line.points)))
      for (const at of placePiers(plan.stations, (s) => place(s) !== null, plan.shift)) {
        const { p, lo, hi } = place(at)!
        pier(mesh, p.x, p.y, p.angle, lo, hi, -thickness, -clearanceAt(at, length, clearance))
      }
    }
    const faces = new Float32Array(mesh.fascia.length + mesh.rest.length)
    faces.set(mesh.fascia)
    faces.set(mesh.rest, mesh.fascia.length)
    this.pending = { deck: Float32Array.from(mesh.deck), faces, fascia: mesh.fascia.length / 4, origin: [o.x, o.y, unit] }
    // The city leaves out the blocks under these decks (city/layer.ts): they would stand up through them.
    // The decks told apart by their boxes in Mercator, to the centimetre or so: the same decks again
    // (a move that brings no new ones) leave the blocks as they are.
    const all = solid.length ? boxOf(solid.flatMap((d) => [d.box.slice(0, 2), d.box.slice(2)])) : null
    const on = onDecks(solid)
    const key = solid.map((d) => [o.x + d.box[0] * unit, o.y - d.box[1] * unit].map((v) => v.toFixed(9)).join()).join()
    setBridgeDecks(all && [o.x + all[0] * unit, o.y - all[3] * unit, o.x + all[2] * unit, o.y - all[1] * unit], (x, y) => on((x - o.x) / unit, (o.y - y) / unit), key)
    map.triggerRepaint()
  }

  render(gl: WebGL2RenderingContext, args: CustomRenderMethodInput): void {
    const map = this.map
    if (!map || !this.program) return
    if (this.pending) {
      const built = this.pending
      this.pending = null
      for (const [k, data] of [built.deck, built.faces].entries()) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers[k])
        gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW)
      }
      this.counts = { deck: built.deck.length / 4, fascia: built.fascia, faces: built.faces.length / 4 }
      this.origin = built.origin
    }
    if (!this.counts.faces || map.getZoom() < MIN_ZOOM - 0.5) return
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
    const u = this.uniforms
    gl.useProgram(this.program)
    gl.uniformMatrix4fv(u.u_matrix, false, matrix)
    gl.uniform3fv(u.u_sun, SUN)
    const [ambient, diffuse] = LIGHTING[this.theme]
    gl.uniform1f(u.u_ambient, ambient)
    gl.uniform1f(u.u_diffuse, diffuse)
    gl.uniform3fv(u.u_palette, PALETTES[this.theme].flatMap(rgb))
    gl.enable(gl.DEPTH_TEST)
    gl.depthFunc(gl.LEQUAL)
    gl.depthMask(true)
    gl.disable(gl.BLEND)
    // The streets' decks into the depth alone: their paint, drawn flat before, stays as it is, and
    // nothing of the bridge below shows through them.
    if (this.counts.deck) {
      gl.colorMask(false, false, false, false)
      gl.disable(gl.CULL_FACE)
      gl.bindVertexArray(this.vaos[0])
      gl.drawArrays(gl.TRIANGLES, 0, this.counts.deck)
      gl.colorMask(true, true, true, true)
    }
    gl.bindVertexArray(this.vaos[1])
    // The decks' sides only from outside.
    gl.enable(gl.CULL_FACE)
    gl.cullFace(gl.BACK)
    gl.frontFace(gl.CCW)
    gl.drawArrays(gl.TRIANGLES, 0, this.counts.fascia)
    gl.disable(gl.CULL_FACE)
    gl.drawArrays(gl.TRIANGLES, this.counts.fascia, this.counts.faces - this.counts.fascia)
    gl.bindVertexArray(null)
  }
}

/** A road bridge's width when the streets do not give it, metres, by its class. */
function laneWidth(cls: string): number {
  if (/^(motorway|trunk)/.test(cls)) return cls.endsWith('_link') ? 7 : 14
  if (/^(primary|secondary)/.test(cls)) return cls.endsWith('_link') ? 6 : 12
  if (/^tertiary/.test(cls)) return 9
  return 7
}

/** The point `at` metres along a line, and which way it runs there (radians from east). */
function pointAt(pts: readonly (readonly number[])[], along: readonly number[], at: number): { x: number; y: number; angle: number } {
  let i = 1
  while (i < pts.length - 1 && along[i] < at) i++
  const [a, b] = [pts[i - 1], pts[i]]
  const t = along[i] > along[i - 1] ? (at - along[i - 1]) / (along[i] - along[i - 1]) : 0
  return { x: a[0] + (b[0] - a[0]) * t, y: a[1] + (b[1] - a[1]) * t, angle: Math.atan2(b[1] - a[1], b[0] - a[0]) }
}

/** The line's i-th point moved `d` to its left, square to the segment `seg` (the one leaving it, by default). */
function shift(pts: readonly (readonly number[])[], i: number, d: number, seg = Math.min(i, pts.length - 2)): number[] {
  const [a, b] = [pts[seg], pts[seg + 1]]
  const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1
  return [pts[i][0] - ((b[1] - a[1]) / l) * d, pts[i][1] + ((b[0] - a[0]) / l) * d]
}

const dist = (a: readonly number[], b: readonly number[]) => Math.hypot(b[0] - a[0], b[1] - a[1])

/** A line with the points that lie within `tolerance` metres of it left out (Douglas–Peucker). */
export function simplify(points: number[][], tolerance: number): number[][] {
  if (points.length < 3) return points
  const keep = new Uint8Array(points.length)
  keep[0] = keep[points.length - 1] = 1
  const stack: [number, number][] = [[0, points.length - 1]]
  while (stack.length) {
    const [first, last] = stack.pop()!
    const [a, b] = [points[first], points[last]]
    const l = dist(a, b)
    let [far, at] = [0, -1]
    for (let i = first + 1; i < last; i++) {
      const p = points[i]
      const d = l ? Math.abs((b[0] - a[0]) * (a[1] - p[1]) - (a[0] - p[0]) * (b[1] - a[1])) / l : dist(a, p)
      if (d > far) [far, at] = [d, i]
    }
    if (far > tolerance) {
      keep[at] = 1
      stack.push([first, at], [at, last])
    }
  }
  return points.filter((_, i) => keep[i])
}

/** Whether two lines cross anywhere. */
function crosses(p: readonly (readonly number[])[], q: readonly (readonly number[])[]): boolean {
  const side = (a: readonly number[], b: readonly number[], c: readonly number[]) => Math.sign((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]))
  for (let i = 1; i < p.length; i++) {
    for (let j = 1; j < q.length; j++) {
      if (side(p[i - 1], p[i], q[j - 1]) !== side(p[i - 1], p[i], q[j]) && side(q[j - 1], q[j], p[i - 1]) !== side(q[j - 1], q[j], p[i])) return true
    }
  }
  return false
}

// The map holds this module's layer: swapped in place while developing, the module would lose hold
// of it (theme would no longer reach it), so a change reloads the page instead.
import.meta.hot?.accept(() => window.location.reload())

let layer: BridgesLayer | null = null

export function addBridges(map: MapLibreMap, before: string): void {
  if (map.getLayer(BRIDGES_LAYER)) return
  layer = new BridgesLayer()
  map.addLayer(layer, map.getLayer(before) ? before : undefined)
}

export function setBridgesTheme(theme: MapTheme): void {
  layer?.setTheme(theme)
}

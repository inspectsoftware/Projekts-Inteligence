import { type CustomLayerInterface, type CustomRenderMethodInput, type GeoJSONFeature, type Map as MapLibreMap, MercatorCoordinate } from 'maplibre-gl'
import { FIR_INDICES, FIR_LOW_INDICES, TREE_INDICES, TREE_LOW_INDICES, TREE_STRIDE, UNIT_FIR, UNIT_FIR_LOW, UNIT_TREE, UNIT_TREE_LOW, firLook, meshCovers, treeLook } from './city/layer'
import { FIR_VERTEX, TREE_FRAGMENT, TREE_VERTEX } from './city/shaders'
import { OWN_SOURCE } from './ownStyle'
import { ownFeatures } from './ownFeatures'
import { runSliced } from './sliced'
import type { MapTheme } from './style'

/**
 * Trees from OpenStreetMap, in 3D like the city's own (city/layer.ts, with its model and shading),
 * where the city's tree survey does not reach: Rīga's covers its outer districts, not its centre,
 * and other towns have none. Each tree as tall as mapped, else 8 to 14 m, its crown shaped by
 * where it stands. A pine, a spruce or any other conifer is drawn as a fir, in tiers; the others
 * round. Close in, the woods are filled with trees too: OSM maps a forest as an outline, not tree by
 * tree, so its trees are scattered over it, the same ones every time, firs as many as its leaf type
 * says (the Baltic woods are mostly pine and spruce).
 */
export const OSM_TREES_LAYER = 'osm-trees'
const MIN_ZOOM = 15.5
/** The woods' trees from this zoom in, and only so far round the middle of the view: there are millions. */
const FOREST_ZOOM = 16
const FOREST_REACH = 700
/** At most so many of the woods' trees at once, the nearest. */
const FOREST_BUDGET = 25_000
/** How far past the view the woods are scattered, metres, so a pan or a turn within it scatters none anew. */
const FOREST_MARGIN = 150
/** About one tree per so many metres, each way: a wood's canopy, closed, from above. */
const FOREST_SPACING_M = 7
/** The scatter's grid, fixed to the world (in Mercator units, metres at the Baltic's middle latitude), so every rebuild and every tile gives the same trees. */
const FOREST_SPACING = FOREST_SPACING_M / (40_075_016.686 * Math.cos((57 * Math.PI) / 180))
/** The share of firs in a wood whose leaf type is not mapped: most Baltic woods are pine and spruce. */
const UNSAID_FIRS = 0.8
/** The share of firs in a wood mapped mixed: a Baltic one is pine and spruce with birch among them (Mežaparks). */
const MIXED_FIRS = 0.7
/** About one tree per so many metres along a mapped row of trees (natural=tree_row), Mercator units as FOREST_SPACING. */
const ROW_SPACING = 8 / (40_075_016.686 * Math.cos((57 * Math.PI) / 180))

/** Where the city's own trees are (public/data/city-3d.json): no OSM tree is drawn there as well. */
let surveyed: [number, number, number, number][] = []
void fetch('/data/city-3d.json')
  .then((res) => res.json())
  .then((catalogue: { trees?: { bbox: [number, number, number, number] }[] }) => {
    surveyed = (catalogue.trees ?? []).map((t) => t.bbox)
  })
  .catch(() => undefined)

/** A tree's height, metres: as mapped, else one of its own between 8 and 14 m by where it stands. Exported for tests. */
export function treeHeight(tagged: unknown, lon: number, lat: number): number {
  const mapped = Number.parseFloat(String(tagged ?? ''))
  if (Number.isFinite(mapped) && mapped > 2 && mapped < 45) return mapped
  const seed = Math.abs(Math.sin(lon * 12_345.678 + lat * 98_765.432)) % 1
  return 8 + 6 * seed
}

const CONIFER_GENERA = ['pinus', 'picea', 'abies', 'larix', 'juniperus', 'thuja', 'taxus', 'pseudotsuga', 'cedrus', 'tsuga', 'chamaecyparis', 'metasequoia', 'sequoia', 'cupressus']
/** The common names, as mappers write them in taxon: Latvian, Lithuanian, Estonian, English, Russian. */
const CONIFER_WORDS = /(?:^|[^\p{L}])(?:priede|priedes|egle|egles|pušis|eglė|mänd|kuusk|pine|spruce|fir|larch|сосна|ель)(?![\p{L}])/iu

/** Whether a mapped tree is a conifer, drawn as a fir: by its leaf type, else by its genus, species or taxon. */
export function isConifer(props: Record<string, unknown>): boolean {
  const leaf = String(props.leaf_type ?? '').toLowerCase()
  if (leaf === 'needleleaved') return true
  if (leaf === 'broadleaved') return false
  for (const key of ['genus', 'species', 'taxon']) {
    const value = String(props[key] ?? '').trim().toLowerCase()
    if (!value) continue
    if (CONIFER_GENERA.some((genus) => value.startsWith(genus))) return true
    if (key === 'taxon' && CONIFER_WORDS.test(value)) return true
  }
  return false
}

/** A number in [0, 1) of a grid cell and a salt: the same each time it is asked. */
function cellHash(i: number, j: number, salt: number): number {
  let h = Math.imul(i | 0, 0x27d4eb2d) ^ Math.imul(j | 0, 0x165667b1) ^ Math.imul(salt, 0x9e3779b1)
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b)
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35)
  h ^= h >>> 16
  return (h >>> 0) / 4_294_967_296
}

/** A tree of a wood: where (Mercator), how tall (m), whether a fir, and its grid cell's key, the same in every tile. */
export interface ForestTree {
  x: number
  y: number
  height: number
  fir: boolean
  key: number
}

/**
 * The trees standing in a wood: one in each cell of a grid fixed to the world, `spacing` on a side
 * (Mercator units), set somewhere in it by the cell's own hash, kept where it falls inside the
 * outline (its rings by the even-odd rule, so holes stay clear) and within `bbox` ([x0, y0, x1, y1],
 * Mercator). The same wood in two tiles, or on the next rebuild, gives the very same trees. Needle
 * woods are all firs, broadleaf woods none, mixed ones 70% firs, and woods that do not say mostly
 * firs, as the Baltic pine and spruce woods mostly are. At most `budget`, the nearest the box's middle.
 */
export function forestTrees(rings: readonly (readonly (readonly number[])[])[], leafType: string, bbox: readonly [number, number, number, number], spacing: number, budget = Infinity): ForestTree[] {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity]
  for (const ring of rings) {
    for (const [x, y] of ring) {
      x0 = Math.min(x0, x)
      y0 = Math.min(y0, y)
      x1 = Math.max(x1, x)
      y1 = Math.max(y1, y)
    }
  }
  x0 = Math.max(x0, bbox[0])
  y0 = Math.max(y0, bbox[1])
  x1 = Math.min(x1, bbox[2])
  y1 = Math.min(y1, bbox[3])
  if (x0 > x1 || y0 > y1) return []
  const edges: [number, number, number, number][] = []
  for (const ring of rings) {
    for (let k = 0; k < ring.length; k++) {
      const a = ring[k]
      const b = ring[(k + 1) % ring.length]
      if (a[1] !== b[1]) edges.push([a[0], a[1], b[0], b[1]])
    }
  }
  const fir = leafType === 'needleleaved' ? 1 : leafType === 'broadleaved' ? 0 : leafType === 'mixed' ? MIXED_FIRS : UNSAID_FIRS
  const out: ForestTree[] = []
  const [i0, i1, j0, j1] = [Math.floor(x0 / spacing), Math.floor(x1 / spacing), Math.floor(y0 / spacing), Math.floor(y1 / spacing)]
  const side = 2 ** 26
  // Each edge filed under the rows of cells it reaches across, so a cell tries only those.
  const rows = new Map<number, [number, number, number, number][]>()
  for (const edge of edges) {
    const [from, to] = [Math.max(j0, Math.floor(Math.min(edge[1], edge[3]) / spacing)), Math.min(j1, Math.floor(Math.max(edge[1], edge[3]) / spacing))]
    for (let j = from; j <= to; j++) {
      const list = rows.get(j)
      if (list) list.push(edge)
      else rows.set(j, [edge])
    }
  }
  for (let j = j0; j <= j1; j++) {
    const row = rows.get(j)
    if (!row) continue
    for (let i = i0; i <= i1; i++) {
      const x = (i + 0.15 + 0.7 * cellHash(i, j, 1)) * spacing
      const y = (j + 0.15 + 0.7 * cellHash(i, j, 2)) * spacing
      if (x < bbox[0] || x > bbox[2] || y < bbox[1] || y > bbox[3]) continue
      let inside = false
      for (const [ax, ay, bx, by] of row) if (ay > y !== by > y && x < ax + ((y - ay) * (bx - ax)) / (by - ay)) inside = !inside
      if (!inside) continue
      out.push({ x, y, height: 14 + 10 * cellHash(i, j, 3), fir: cellHash(i, j, 4) < fir, key: i * side + j })
    }
  }
  if (out.length <= budget) return out
  const [cx, cy] = [(bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2]
  return out.sort((a, b) => (a.x - cx) ** 2 + (a.y - cy) ** 2 - ((b.x - cx) ** 2 + (b.y - cy) ** 2)).slice(0, budget)
}

/**
 * The trees of a mapped row of trees, its line's points in Mercator units: where the line crosses a
 * grid of `spacing` fixed to the world, along whichever axis each segment runs more, so the pieces
 * of one row cut at two tiles' edges give the same trees. Exported for tests.
 */
export function rowTrees(points: readonly (readonly number[])[], spacing: number): [number, number][] {
  const out: [number, number][] = []
  for (let k = 1; k < points.length; k++) {
    const [ax, ay] = points[k - 1]
    const [bx, by] = points[k]
    const along = Math.abs(bx - ax) >= Math.abs(by - ay) ? 0 : 1
    const [a, b] = along ? [ay, by] : [ax, bx]
    if (a === b) continue
    // Each grid line once: from the segment's start, up to and with its end only for the last one.
    for (let i = Math.ceil(Math.min(a, b) / spacing); i * spacing <= Math.max(a, b); i++) {
      const t = (i * spacing - a) / (b - a)
      if (t === 1 && k < points.length - 1) continue
      const [x, y] = [ax + t * (bx - ax), ay + t * (by - ay)]
      // Where the row turns and the grid's axis with it, two trees can meet at the corner: one is enough.
      const last = out[out.length - 1]
      if (last && Math.hypot(x - last[0], y - last[1]) < spacing / 2) continue
      out.push([x, y])
    }
  }
  return out
}

/** How far from a way's middle a wood is kept clear, metres: half the road, and a crown's reach past its edge. */
const CLEAR_HALF: Record<string, number> = {
  motorway: 14,
  motorway_link: 8,
  trunk: 12,
  trunk_link: 8,
  primary: 10,
  primary_link: 7,
  secondary: 9,
  secondary_link: 7,
  tertiary: 8,
  tertiary_link: 6,
  unclassified: 6,
  residential: 6,
  living_street: 6,
  busway: 6,
  service: 5,
  pedestrian: 5,
  track: 4,
  footway: 3,
  cycleway: 3,
  path: 3,
  steps: 3,
  rail: 6,
  narrow_gauge: 5,
  light_rail: 5,
  tram: 5,
  subway: 5,
}
/** How far clear of a building's walls a wood stands, metres. */
const CLEAR_BUILDING = 2
/** How far past a carriageway's kerb a wood's nearest trunk stands at least, metres. */
const CLEAR_KERB = 2
/** How far past a way's edge a single mapped tree is moved, metres: its trunk off the asphalt. */
const TRUNK_M = 0.5

/** Ways drawn as wide as they are whatever their lanes, metres: paths and tracks, and a railway's ballast. */
const FIXED_WIDTH: Record<string, number> = { footway: 2, cycleway: 2.5, path: 2, steps: 2, track: 3, rail: 4, narrow_gauge: 3, light_rail: 4, tram: 3, subway: 4 }
/** How wide a street with no lanes mapped is drawn, kerb to kerb, two-way (server/streets/lanes.mjs, PLAIN), metres; one-way three quarters of it. */
const PLAIN_WIDTH: Record<string, number> = { motorway: 8, trunk: 10, primary: 10, secondary: 9, tertiary: 8, unclassified: 6.5, residential: 6.5, busway: 6.5, living_street: 5, pedestrian: 6, service: 4, motorway_link: 7, trunk_link: 7, primary_link: 7, secondary_link: 7, tertiary_link: 6.5 }

/**
 * How wide a road or a railway is drawn, metres, from its tile properties: close in a street is
 * drawn by its lanes twice over, by the map's own lines (map/ownStyle.ts, 3.2 m a lane and 0.8 m)
 * and by the lane graph's asphalt (server/streets/lanes.mjs, up to 3.75 m a lane, 4.25 m on a slip
 * road, and the gutters), so the wider of the two; a tagged width only for a street with no lanes
 * mapped, as the lane graph takes it, and never narrower than its lanes. 0 for what is not drawn.
 * Exported for tests.
 */
export function wayWidth(props: Record<string, unknown>): number {
  const cls = String(props.class ?? '')
  if (FIXED_WIDTH[cls]) return FIXED_WIDTH[cls]
  if (!CLEAR_HALF[cls]) return 0
  const num = (v: unknown) => {
    const n = Number.parseFloat(String(v ?? ''))
    return Number.isFinite(n) && n > 0 ? n : null
  }
  const tagged = num(props.width)
  const oneway = ['yes', '1', '-1'].includes(String(props.oneway)) || cls === 'motorway' || cls === 'motorway_link'
  const [lanes, fw, bw] = [num(props.lanes), num(props.lanes_fw), num(props.lanes_bw)]
  // Turn lanes count lanes too, where the lane count was left behind (lanes.mjs, halvesOf).
  const [turn, turnFw, turnBw] = [props.turn, props.turn_fw, props.turn_bw].map((v) => (v ? String(v).split('|').length : 0))
  const known = lanes != null || fw != null || bw != null || !!(turn || turnFw || turnBw)
  const total = Math.max(lanes ?? 0, (fw ?? 0) + (bw ?? 0), turn, turnFw + turnBw, oneway ? 1 : 2)
  // The lane graph's asphalt: lanes as wide as the width shares among them, if it does plausibly, else
  // the widest it gives one, and the gutters; with no lanes mapped the width as tagged, or the class's.
  // A motorway with none mapped is two lanes.
  const lane = tagged && lanes && tagged / lanes > 2.5 && tagged / lanes < 4.5 ? tagged / lanes : cls.endsWith('_link') ? 4.25 : 3.75
  const plain = tagged && tagged >= 2 && tagged <= 40 ? tagged : (PLAIN_WIDTH[cls] ?? 6)
  const graph = known ? total * lane + 0.5 : cls === 'motorway' ? 7 : plain * (oneway ? 0.75 : 1)
  // The map's own lines, by lanes alone, whatever the width says; a yard drive one lane wide, whatever it is.
  return Math.max(graph, (cls === 'service' ? 1 : total) * 3.2 + 0.8)
}

/**
 * How far a road or a railway of a class keeps a wood clear of its middle, metres; 0 for one it does
 * not: the class's own reach, or half the way as drawn (`width`, metres) and a little past its kerb,
 * whichever is further. Exported for tests.
 */
export function clearHalf(cls: unknown, width = 0): number {
  const half = CLEAR_HALF[String(cls ?? '')] ?? 0
  return half && Math.max(half, width / 2 + CLEAR_KERB)
}

/** A grid square's key, for squares `cell` a side: a number, not a string, as it is asked for each tree. */
const cellKey = (x: number, y: number, cell: number) => Math.floor(x / cell) * 2_097_152 + Math.floor(y / cell)

/**
 * The segments of ways, each with how far it reaches (`half`), filed by squares of `cell`: a point's
 * own square holds all that reach it. A long segment is filed in pieces about a square long, so a
 * diagonal one is not filed under every square of its box.
 */
function segmentGrid(ways: readonly { points: readonly (readonly number[])[]; half: number }[], cell: number): (x: number, y: number) => readonly (readonly number[])[] {
  const segs = new Map<number, number[][]>()
  for (const { points, half } of ways) {
    for (let k = 1; k < points.length; k++) {
      const [ax, ay] = points[k - 1]
      const [bx, by] = points[k]
      const pieces = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / cell))
      for (let p = 0; p < pieces; p++) {
        const seg = [ax + ((bx - ax) * p) / pieces, ay + ((by - ay) * p) / pieces, ax + ((bx - ax) * (p + 1)) / pieces, ay + ((by - ay) * (p + 1)) / pieces, half]
        for (let i = Math.floor((Math.min(seg[0], seg[2]) - half) / cell); i <= Math.floor((Math.max(seg[0], seg[2]) + half) / cell); i++) {
          for (let j = Math.floor((Math.min(seg[1], seg[3]) - half) / cell); j <= Math.floor((Math.max(seg[1], seg[3]) + half) / cell); j++) {
            const key = i * 2_097_152 + j
            const list = segs.get(key)
            if (list) list.push(seg)
            else segs.set(key, [seg])
          }
        }
      }
    }
  }
  return (x, y) => segs.get(cellKey(x, y, cell)) ?? []
}

/** The nearest point to (x, y) of a segment [ax, ay, bx, by]. */
function nearestOn(x: number, y: number, [ax, ay, bx, by]: readonly number[]): [number, number] {
  const [dx, dy] = [bx - ax, by - ay]
  const l2 = dx * dx + dy * dy
  const t = l2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2)) : 0
  return [ax + t * dx, ay + t * dy]
}

/**
 * Where a single mapped tree stands off the ways (`half` from each one's middle, as `clearings`
 * has them): where it is, if on none; moved straight out from the way it is deepest in to just past
 * its edge, if that puts it on none; else null, and it is not drawn. A tree mapped on the asphalt,
 * a few metres out, or one the road is drawn wider than its line over, stands beside it.
 */
export function offWays(ways: readonly { points: readonly (readonly number[])[]; half: number }[], cell: number): (x: number, y: number) => [number, number] | null {
  const near = segmentGrid(ways, cell)
  const deepest = (x: number, y: number) => {
    let [most, seg, at] = [0, null as readonly number[] | null, [x, y]]
    for (const s of near(x, y)) {
      const p = nearestOn(x, y, s)
      const depth = s[4] - Math.hypot(x - p[0], y - p[1])
      if (depth > most) [most, seg, at] = [depth, s, p]
    }
    return { seg, at }
  }
  return (x, y) => {
    const { seg, at } = deepest(x, y)
    if (!seg) return [x, y]
    let [dx, dy] = [x - at[0], y - at[1]]
    let d = Math.hypot(dx, dy)
    // Right on the line: out to its left, across it.
    if (d < seg[4] * 1e-6) [dx, dy, d] = [-(seg[3] - seg[1]), seg[2] - seg[0], Math.hypot(seg[2] - seg[0], seg[3] - seg[1]) || 1]
    const moved: [number, number] = [at[0] + (dx / d) * seg[4] * 1.01, at[1] + (dy / d) * seg[4] * 1.01]
    return deepest(moved[0], moved[1]).seg ? null : moved
  }
}

/**
 * Whether a point lies where no tree of a wood should stand: within `half` of a way's middle (its
 * points in Mercator units, as the trees), or inside a building or within `margin` of it. OSM draws
 * a wood's outline round its tracks, roads and houses, not cut out of it, so its scatter would
 * put firs on the asphalt. Ways and buildings are filed by squares of `cell` so each point tries
 * only those near it.
 */
export function clearings(ways: readonly { points: readonly (readonly number[])[]; half: number }[], buildings: readonly (readonly (readonly (readonly number[])[])[])[], margin: number, cell: number): (x: number, y: number) => boolean {
  const segs = segmentGrid(ways, cell)
  const halls = new Map<number, { rings: readonly (readonly (readonly number[])[])[]; box: [number, number, number, number] }[]>()
  const file = <T,>(into: Map<number, T[]>, box: readonly number[], item: T) => {
    for (let i = Math.floor(box[0] / cell); i <= Math.floor(box[2] / cell); i++) {
      for (let j = Math.floor(box[1] / cell); j <= Math.floor(box[3] / cell); j++) {
        const key = i * 2_097_152 + j
        const list = into.get(key)
        if (list) list.push(item)
        else into.set(key, [item])
      }
    }
  }
  for (const rings of buildings) {
    const box: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity]
    for (const [x, y] of rings[0] ?? []) {
      box[0] = Math.min(box[0], x - margin)
      box[1] = Math.min(box[1], y - margin)
      box[2] = Math.max(box[2], x + margin)
      box[3] = Math.max(box[3], y + margin)
    }
    if (box[0] <= box[2]) file(halls, box, { rings, box })
  }
  const near = (x: number, y: number, seg: readonly number[], within: number) => {
    const [px, py] = nearestOn(x, y, seg)
    return (x - px) ** 2 + (y - py) ** 2 <= within * within
  }
  return (x, y) => {
    for (const seg of segs(x, y)) if (near(x, y, seg, seg[4])) return true
    for (const { rings, box } of halls.get(cellKey(x, y, cell)) ?? []) {
      if (x < box[0] || x > box[2] || y < box[1] || y > box[3]) continue
      let inside = false
      for (const ring of rings) {
        for (let k = 0; k < ring.length; k++) {
          const a = ring[k]
          const b = ring[(k + 1) % ring.length]
          if (a[1] > y !== b[1] > y && x < a[0] + ((y - a[1]) * (b[0] - a[0])) / (b[1] - a[1])) inside = !inside
          if (near(x, y, [a[0], a[1], b[0], b[1]], margin)) return true
        }
      }
      if (inside) return true
    }
    return false
  }
}

/** Mercator x, y of a longitude and latitude, as MercatorCoordinate has them, without making one. */
const mercX = (lon: number) => (180 + lon) / 360
const mercY = (lat: number) => (180 - (180 / Math.PI) * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360))) / 360

function polygons(feature: GeoJSONFeature): number[][][][] {
  const g = feature.geometry
  if (g.type === 'Polygon') return [g.coordinates]
  if (g.type === 'MultiPolygon') return g.coordinates
  return []
}

/**
 * Whether a feature is one not seen yet: past zoom 14 the map holds a z14 tile several times over,
 * once for each tile of the zoom it shows, and each gives the same features. By the feature's id,
 * its first and last points and how many it has, so the pieces of one feature in two tiles, cut
 * differently, are each kept.
 */
function firstSeen(): (feature: GeoJSONFeature) => boolean {
  const seen = new Set<string>()
  return (f) => {
    const g = f.geometry
    let [first, last, count]: [unknown, unknown, number] = [null, null, 0]
    // A line or a ring at a time, not point by point: its first and last points and its length.
    const walk = (c: unknown): void => {
      if (!Array.isArray(c)) return
      if (typeof c[0] === 'number') {
        first ??= c
        last = c
        count++
      } else if (Array.isArray(c[0]) && typeof c[0][0] === 'number') {
        first ??= c[0]
        last = c[c.length - 1]
        count += c.length
      } else for (const part of c) walk(part)
    }
    walk('coordinates' in g ? g.coordinates : null)
    const key = `${f.id}|${String(first)}|${String(last)}|${count}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  }
}

/** Which features a query gave, near enough: as many, with the same first and last ids. Cheap, as it reads no geometry. */
const featuresKey = (list: readonly GeoJSONFeature[]) => `${list.length}:${list[0]?.id}:${list.at(-1)?.id}`

/** Longitude and latitude of Mercator x, y: the inverse of mercX and mercY. */
const lonOf = (x: number) => x * 360 - 180
const latOf = (y: number) => (360 / Math.PI) * Math.atan(Math.exp((180 - y * 360) * (Math.PI / 180))) - 90

/** A road or a railway of the tiles: its points (Mercator), its class, and how wide it is drawn (metres). */
interface Way {
  points: number[][]
  cls: string
  width: number
}

const SUN = (() => {
  const azimuth = 210 * (Math.PI / 180)
  const elevation = 35 * (Math.PI / 180)
  return [Math.sin(azimuth) * Math.cos(elevation), Math.cos(azimuth) * Math.cos(elevation), Math.sin(elevation)]
})()
const rgb = (hex: string) => [Number.parseInt(hex.slice(1, 3), 16) / 255, Number.parseInt(hex.slice(3, 5), 16) / 255, Number.parseInt(hex.slice(5, 7), 16) / 255]

/** One model drawn once for many trees: its program, vertex array, and the trees' own buffer. */
interface Kind {
  program: WebGLProgram
  uniforms: Record<string, WebGLUniformLocation | null>
  vao: WebGLVertexArrayObject
  trees: WebGLBuffer
  indices: number
  count: number
  ground: number
}

class OsmTreesLayer implements CustomLayerInterface {
  readonly id = OSM_TREES_LAYER
  readonly type = 'custom'
  readonly renderingMode = '3d'
  private map: MapLibreMap | null = null
  /** Round trees, firs, and the woods' coarser round trees and firs. */
  private kinds: Kind[] = []
  private buffers: WebGLBuffer[] = []
  /** The trees' buffers to upload, and the origin they are in metres from. */
  private pending: { lists: Float32Array[]; origin: [number, number, number] } | null = null
  private origin: [number, number, number] = [0, 0, 1]
  private timer = 0
  /** Stops the rebuild under way, which runs a slice at a time (see build). */
  private stopBuild: (() => void) | null = null
  theme: MapTheme = 'light'
  // A rebuild under way is given up too: it would finish with what the tiles were, and keep the woods it scattered.
  private readonly refresh = () => {
    clearTimeout(this.timer)
    this.stopBuild?.()
    this.timer = window.setTimeout(() => this.rebuild(), 300)
  }
  /**
   * The roads and railways last read out of the tiles, kept while the tiles give the same roads, as
   * reading their lines is most of a rebuild's time; and where each single tree stood off them, which
   * its own tile's roads settle (they reach a little past its edge), so kept as long as the map is.
   */
  private wayCache: { key: string; ways: Way[]; offRoad: ((x: number, y: number) => [number, number] | null) | null } | null = null
  private placed = new Map<string, [number, number] | null>()
  /** The woods' trees last scattered and cleared in `box`: kept until a tile over it loads. */
  private forestCache: { box: number[]; trees: ForestTree[] } | null = null
  private readonly onData = (e: { sourceId?: string; tile?: unknown; coord?: { canonical: { x: number; y: number; z: number } } }) => {
    if (e.sourceId !== OWN_SOURCE || !e.tile) return
    // A tile over the woods scattered last may bring a wood, a road or a house they did not have.
    const at = e.coord?.canonical
    const box = this.forestCache?.box
    if (box && (!at || ((at.x + 1) / 2 ** at.z >= box[0] && at.x / 2 ** at.z <= box[2] && (at.y + 1) / 2 ** at.z >= box[1] && at.y / 2 ** at.z <= box[3]))) this.forestCache = null
    this.refresh()
  }

  onAdd(map: MapLibreMap, gl: WebGL2RenderingContext): void {
    this.map = map
    // Out of whatever vertex array the map may have bound, before an index buffer is bound.
    gl.bindVertexArray(null)
    this.kinds = [
      [TREE_VERTEX, UNIT_TREE, TREE_INDICES],
      [FIR_VERTEX, UNIT_FIR, FIR_INDICES],
      [TREE_VERTEX, UNIT_TREE_LOW, TREE_LOW_INDICES],
      [FIR_VERTEX, UNIT_FIR_LOW, FIR_LOW_INDICES],
    ].map(([vertex, unitData, indexData]) => this.kind(gl, vertex as string, unitData as Float32Array, indexData as Uint16Array))
    map.on('moveend', this.refresh)
    map.on('sourcedata', this.onData)
    this.refresh()
  }

  private kind(gl: WebGL2RenderingContext, vertex: string, unitData: Float32Array, indexData: Uint16Array): Kind {
    const program = gl.createProgram()!
    for (const [type, source] of [
      [gl.VERTEX_SHADER, vertex],
      [gl.FRAGMENT_SHADER, TREE_FRAGMENT],
    ] as const) {
      const shader = gl.createShader(type)!
      gl.shaderSource(shader, source)
      gl.compileShader(shader)
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(`[osm trees] shader: ${gl.getShaderInfoLog(shader)}`)
      gl.attachShader(program, shader)
    }
    gl.linkProgram(program)
    const uniforms: Record<string, WebGLUniformLocation | null> = {}
    for (const name of ['u_matrix', 'u_sun', 'u_fogColor', 'u_fog', 'u_opacity', 'u_ambient', 'u_diffuse', 'u_shade', 'u_leaf', 'u_bark']) uniforms[name] = gl.getUniformLocation(program, name)
    const at = (name: string) => gl.getAttribLocation(program, name)
    const unit = gl.createBuffer()!
    const index = gl.createBuffer()!
    const trees = gl.createBuffer()!
    this.buffers.push(unit, index, trees)
    const vao = gl.createVertexArray()!
    gl.bindVertexArray(vao)
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, index)
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indexData, gl.STATIC_DRAW)
    gl.bindBuffer(gl.ARRAY_BUFFER, unit)
    gl.bufferData(gl.ARRAY_BUFFER, unitData, gl.STATIC_DRAW)
    gl.enableVertexAttribArray(at('a_shape'))
    gl.vertexAttribPointer(at('a_shape'), 4, gl.FLOAT, false, TREE_STRIDE * 4, 0)
    gl.enableVertexAttribArray(at('a_normal'))
    gl.vertexAttribPointer(at('a_normal'), 3, gl.FLOAT, false, TREE_STRIDE * 4, 16)
    gl.bindBuffer(gl.ARRAY_BUFFER, trees)
    gl.enableVertexAttribArray(at('a_tree'))
    gl.vertexAttribPointer(at('a_tree'), 3, gl.FLOAT, false, 0, 0)
    gl.vertexAttribDivisor(at('a_tree'), 1)
    gl.bindVertexArray(null)
    return { program, uniforms, vao, trees, indices: indexData.length, count: 0, ground: at('a_ground') }
  }

  onRemove(map: MapLibreMap, gl: WebGL2RenderingContext): void {
    clearTimeout(this.timer)
    this.stopBuild?.()
    map.off('moveend', this.refresh)
    map.off('sourcedata', this.onData)
    for (const b of this.buffers) gl.deleteBuffer(b)
    for (const kind of this.kinds) {
      gl.deleteVertexArray(kind.vao)
      gl.deleteProgram(kind.program)
    }
    this.map = null
  }

  private rebuild(): void {
    this.stopBuild?.()
    this.stopBuild = runSliced(this.build())
  }

  /**
   * The trees in view, from the tiles the map has. Scattering a view's woods took 10 to 30 ms, a
   * frame or two lost: done a few milliseconds at a time instead, between the map's frames,
   * yielding after each tile's trees and each wood; the trees drawn until then stay until it is done.
   */
  private *build(): Generator<void, void> {
    const map = this.map
    if (!map) return
    if (map.getZoom() < MIN_ZOOM - 0.5 || !map.getSource(OWN_SOURCE)) {
      this.pending = { lists: [0, 1, 2, 3].map(() => new Float32Array(0)), origin: this.origin }
      return
    }
    const o = MercatorCoordinate.fromLngLat(map.getCenter(), 0)
    const unit = o.meterInMercatorCoordinateUnits()
    const bounds = map.getBounds()
    const [w, e, s, n] = [bounds.getWest() - 0.002, bounds.getEast() + 0.002, bounds.getSouth() - 0.001, bounds.getNorth() + 0.001]
    const round: number[] = []
    const firs: number[] = []
    const seen = new Set<string>()
    const view: [number, number, number, number] = [mercX(w), mercY(n), mercX(e), mercY(s)]
    const single: { key: string; at: number[]; props: Record<string, unknown>; lon: number; lat: number }[] = []
    const add = (lon: number, lat: number, props: Record<string, unknown>, digits: number) => {
      if (lon < w || lon > e || lat < s || lat > n) return
      if (surveyed.some(([a, b, c, d]) => lon >= a && lon <= c && lat >= b && lat <= d) || meshCovers(lon, lat)) return
      const key = `${lon.toFixed(digits)},${lat.toFixed(digits)}`
      if (seen.has(key)) return
      seen.add(key)
      single.push({ key, at: [mercX(lon), mercY(lat)], props, lon, lat })
    }
    for (const f of ownFeatures(map, 'tree')) {
      yield
      const g = f.geometry
      if (g.type === 'Point') add(g.coordinates[0], g.coordinates[1], f.properties, 6)
      // A row of trees (an alley, a hedge of poplars) as trees along its line; the same one from two
      // tiles gives the same trees, to the metre or so.
      else if (g.type === 'LineString' || g.type === 'MultiLineString') {
        for (const part of g.type === 'LineString' ? [g.coordinates] : g.coordinates) {
          for (const [x, y] of rowTrees(part.map(([lon, lat]) => [mercX(lon), mercY(lat)]), ROW_SPACING)) add(lonOf(x), latOf(y), f.properties, 5)
        }
      }
    }
    const forest = map.getZoom() >= FOREST_ZOOM
    // The roads only when a tree not placed yet is in view (and the woods, when scattered anew): a turn reads none.
    if (this.placed.size > 100_000) this.placed.clear()
    if (single.some((t) => !this.placed.has(t.key))) this.readWays(map)
    for (const { key, at: [x, y], props, lon, lat } of single) {
      let at = this.placed.get(key)
      if (at === undefined && this.wayCache) {
        // A single mapped tree stands off the asphalt, the rails and the paths, as wide as they are drawn.
        this.wayCache.offRoad ??= offWays(
          this.wayCache.ways.map(({ points, width }) => ({ points, half: (width / 2 + TRUNK_M) * unit })),
          25 * unit,
        )
        at = this.wayCache.offRoad(x, y)
        this.placed.set(key, at)
      }
      if (at) (isConifer(props) ? firs : round).push((at[0] - o.x) / unit, (o.y - at[1]) / unit, treeHeight(props.height, lon, lat))
    }
    const [woodRound, woodFirs]: number[][] = [[], []]
    if (forest) yield* this.scatterForests(map, [o.x, o.y, unit], view, woodRound, woodFirs)
    this.pending = { lists: [round, firs, woodRound, woodFirs].map((list) => Float32Array.from(list)), origin: [o.x, o.y, unit] }
    map.triggerRepaint()
  }

  /**
   * The roads and railways of the tiles, but those in tunnels, into wayCache. Read out of the tiles
   * again only when they give other roads (featuresKey), which asking costs a millisecond: a pan or
   * a turn within the same tiles reads none.
   */
  private readWays(map: MapLibreMap): void {
    const found = ['road', 'rail'].map((layer) => ownFeatures(map, layer))
    const key = found.map(featuresKey).join('|')
    if (this.wayCache?.key !== key) {
      const all: Way[] = []
      const fresh = firstSeen()
      for (const features of found) {
        for (const f of features) {
          const width = wayWidth(f.properties)
          if (!width || f.properties.tunnel || !fresh(f)) continue
          const g = f.geometry
          const parts = g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : []
          for (const part of parts) {
            all.push({ points: part.map(([lon, lat]) => [mercX(lon), mercY(lat)]), cls: String(f.properties.class), width })
          }
        }
      }
      this.wayCache = { key, ways: all, offRoad: null }
    }
  }

  /**
   * The woods' trees within FOREST_REACH of the view's middle, the nearest FOREST_BUDGET, added to
   * the round trees and the firs. Unlike the single trees they are scattered inside the city's tree
   * survey too: it maps the trees along streets and in yards, not a wood's thousands, so a wood
   * there stood bare (Mežaparks, Kleisti) but for the odd surveyed tree, which now stands among them.
   */
  private *scatterForests(map: MapLibreMap, [ox, oy, unit]: [number, number, number], view: [number, number, number, number], round: number[], firs: number[]): Generator<void, void> {
    const reach = FOREST_REACH * unit
    const box: [number, number, number, number] = [Math.max(view[0], ox - reach), Math.max(view[1], oy - reach), Math.min(view[2], ox + reach), Math.min(view[3], oy + reach)]
    if (box[0] >= box[2] || box[1] >= box[3]) return
    const cache = this.forestCache
    // Scattered and cleared again only for a view past the box scattered last, or once a tile over it loads.
    if (!cache || box[0] < cache.box[0] || box[1] < cache.box[1] || box[2] > cache.box[2] || box[3] > cache.box[3]) {
      this.readWays(map)
      this.forestCache = yield* this.scatterIn(ownFeatures(map, 'landcover'), ownFeatures(map, 'building'), box, unit)
    }
    // Those standing clear, each with how far it is from the middle; sorted only when over budget.
    const kept: [ForestTree, number][] = []
    for (const t of this.forestCache!.trees) {
      if (t.x < box[0] || t.x > box[2] || t.y < box[1] || t.y > box[3]) continue
      const far = (t.x - ox) ** 2 + (t.y - oy) ** 2
      if (far > reach * reach || meshCovers(lonOf(t.x), latOf(t.y))) continue
      kept.push([t, far])
    }
    if (kept.length > FOREST_BUDGET) kept.sort((a, b) => a[1] - b[1]).length = FOREST_BUDGET
    for (const [t] of kept) (t.fir ? firs : round).push((t.x - ox) / unit, (oy - t.y) / unit, t.height)
  }

  /**
   * The woods' trees standing clear of the roads, railways and houses in them, in `view` and
   * FOREST_MARGIN round it, so the next few pans and turns reuse them: the box they fill, and them.
   */
  private *scatterIn(woods: GeoJSONFeature[], houses: GeoJSONFeature[], view: [number, number, number, number], unit: number): Generator<void, { box: number[]; trees: ForestTree[] }> {
    const margin = FOREST_MARGIN * unit
    const box: [number, number, number, number] = [view[0] - margin, view[1] - margin, view[2] + margin, view[3] + margin]
    const trees = new Map<number, ForestTree>()
    const fresh = firstSeen()
    for (const f of woods) {
      yield
      const cls = f.properties.class
      if ((cls !== 'forest' && cls !== 'wood') || !fresh(f)) continue
      for (const polygon of polygons(f)) {
        const rings = polygon.map((ring) => ring.map(([lon, lat]) => [mercX(lon), mercY(lat)]))
        for (const tree of forestTrees(rings, String(f.properties.leaf_type ?? ''), box, FOREST_SPACING)) trees.set(tree.key, tree)
      }
    }
    if (!trees.size) return { box, trees: [] }
    // The roads, railways and buildings inside the woods, near enough to matter, kept clear of trees.
    const [bx0, by0, bx1, by1] = box
    const pad = 20 * unit
    const inBox = (pts: number[][]) => {
      let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity]
      for (const [x, y] of pts) [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x), Math.max(y1, y)]
      return x1 >= bx0 - pad && x0 <= bx1 + pad && y1 >= by0 - pad && y0 <= by1 + pad
    }
    const ways = (this.wayCache?.ways ?? []).filter((way) => inBox(way.points)).map(({ points, cls, width }) => ({ points, half: clearHalf(cls, width) * unit }))
    const buildings: number[][][][] = []
    const freshHouse = firstSeen()
    // A house whose first corner is this far out of the box is passed over before its outline is converted.
    const [far, w, e, n, s] = [150 * unit, lonOf(bx0), lonOf(bx1), latOf(by0), latOf(by1)]
    const [dLon, dLat] = [lonOf(bx0 + far) - w, n - latOf(by0 + far)]
    for (const f of houses) {
      yield
      if (!freshHouse(f)) continue
      for (const polygon of polygons(f)) {
        const [lon, lat] = polygon[0]?.[0] ?? []
        if (!(lon >= w - dLon && lon <= e + dLon && lat >= s - dLat && lat <= n + dLat)) continue
        const rings = polygon.map((ring) => ring.map(([lon, lat]) => [mercX(lon), mercY(lat)]))
        if (rings[0] && inBox(rings[0])) buildings.push(rings)
      }
    }
    const clear = clearings(ways, buildings, CLEAR_BUILDING * unit, 25 * unit)
    return { box, trees: [...trees.values()].filter((t) => !clear(t.x, t.y)) }
  }

  render(gl: WebGL2RenderingContext, args: CustomRenderMethodInput): void {
    const map = this.map
    if (!map || !this.kinds.length) return
    if (this.pending) {
      this.pending.lists.forEach((data, k) => {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.kinds[k].trees)
        gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW)
        this.kinds[k].count = data.length / 3
      })
      this.origin = this.pending.origin
      this.pending = null
    }
    if (!this.kinds.some((kind) => kind.count) || map.getZoom() < MIN_ZOOM - 0.5) return
    const [ox, oy, s] = this.origin
    const local = [s, 0, 0, 0, 0, -s, 0, 0, 0, 0, s, 0, ox, oy, 0, 1]
    const main = args.defaultProjectionData.mainMatrix
    const matrix = new Float32Array(16)
    for (let column = 0; column < 4; column++) {
      for (let row = 0; row < 4; row++) {
        let sum = 0
        for (let k = 0; k < 4; k++) sum += main[k * 4 + row] * local[column * 4 + k]
        matrix[column * 4 + row] = sum
      }
    }
    gl.enable(gl.DEPTH_TEST)
    gl.depthFunc(gl.LEQUAL)
    gl.depthMask(true)
    gl.disable(gl.CULL_FACE)
    this.kinds.forEach((kind, k) => {
      if (!kind.count) return
      const look = k % 2 === 0 ? treeLook(this.theme) : firLook(this.theme)
      const u = kind.uniforms
      gl.useProgram(kind.program)
      gl.uniformMatrix4fv(u.u_matrix, false, matrix)
      gl.uniform3fv(u.u_sun, SUN)
      gl.uniform3fv(u.u_fogColor, [1, 1, 1])
      // No haze: these are near the camera only.
      gl.uniform2f(u.u_fog, 1e9, 2e9)
      gl.uniform1f(u.u_opacity, 1)
      gl.uniform1f(u.u_ambient, look.ambient)
      gl.uniform1f(u.u_diffuse, look.diffuse)
      gl.uniform1f(u.u_shade, look.shade)
      gl.uniform3fv(u.u_leaf, rgb(look.leaf))
      gl.uniform3fv(u.u_bark, rgb(look.bark))
      gl.bindVertexArray(kind.vao)
      gl.vertexAttrib1f(kind.ground, 0)
      gl.drawElementsInstanced(gl.TRIANGLES, kind.indices, gl.UNSIGNED_SHORT, 0, kind.count)
    })
    gl.bindVertexArray(null)
  }
}

let layer: OsmTreesLayer | null = null

export function addOsmTrees(map: MapLibreMap, before: string): void {
  if (map.getLayer(OSM_TREES_LAYER)) return
  layer = new OsmTreesLayer()
  map.addLayer(layer, map.getLayer(before) ? before : undefined)
}

export function setOsmTreesTheme(theme: MapTheme): void {
  if (layer) {
    layer.theme = theme
  }
}

// The map holds this module's layer: a change reloads the page rather than losing hold of it.
import.meta.hot?.accept(() => window.location.reload())

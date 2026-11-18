import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import type { Feature, Point, Polygon } from 'geojson'
import { describe, expect, it } from 'vitest'
import { streetTile, streetsVersion, tileBounds, unzipTile } from '../../server/streets/detailed'
import { arrowIcon, buildRoads, type RoadNode, type RoadWay } from '../../server/streets/lanes.mjs'
import { writeFits } from '../../server/streets/photoFit.mjs'
import { bucketKey, roadsIn } from '../../server/streets/roads'

const BOX: [number, number, number, number] = [24.09, 56.94, 24.13, 56.96]
const way = (id: number, nodes: number[], coords: [number, number][], tags: Record<string, string>): RoadWay => ({ id, nodes, coords, tags })

/** A four-lane main road east-west and a side street without lanes crossing it at a signal. */
const CROSSING: RoadWay[] = [
  way(1, [1, 2, 3], [[24.098, 56.95], [24.1, 56.95], [24.102, 56.95]], { highway: 'primary', lanes: '4' }),
  way(2, [4, 2, 5], [[24.1, 56.9488], [24.1, 56.95], [24.1, 56.9512]], { highway: 'residential' }),
]
const SIGNAL: RoadNode[] = [{ node: 2, tags: { highway: 'traffic_signals' } }]

const kinds = (features: Feature[]) => features.map((f) => f.properties?.kind as string)
const middle = (f: Feature) => {
  const ring = (f.geometry as Polygon).coordinates[0]
  return [ring.reduce((s, p) => s + p[0], 0) / ring.length, ring.reduce((s, p) => s + p[1], 0) / ring.length]
}

describe('streets lane by lane', () => {
  it('cuts the world into z15 tiles, about 670 m square at Rīga', () => {
    const [w, s, e, n] = tileBounds(15, 18571, 10045)
    expect(e - w).toBeCloseTo(360 / 2 ** 15, 9)
    expect(n).toBeGreaterThan(s)
    expect((e - w) * 111_320 * Math.cos((((s + n) / 2) * Math.PI) / 180)).toBeGreaterThan(600)
  })

  it('paves a junction, paints the road OSM gives lanes for and leaves the one it does not plain', () => {
    const fc = buildRoads(CROSSING, SIGNAL, BOX)
    const k = kinds(fc.features)
    expect(k.filter((x) => x === 'carriageway').length).toBeGreaterThanOrEqual(6)
    expect(k).toContain('junction')
    expect(k).toContain('stop-line')
    // Four lanes in town: a lane line each way and one solid line between the directions.
    const centres = (f: { features: Feature[] }) => new Set(f.features.filter((x) => x.properties?.kind === 'centre-line').map((x) => x.properties?.dash))
    expect(centres(fc)).toEqual(new Set(['solid']))
    expect(k.filter((x) => x === 'lane-line').length).toBeGreaterThanOrEqual(2)
    // Every line is on the main road (north-south lines would be the side street's).
    for (const f of fc.features.filter((x) => x.properties?.kind === 'lane-line' || x.properties?.kind === 'centre-line')) {
      const [[x0], [x1]] = [(f.geometry as { coordinates: number[][] }).coordinates[0], (f.geometry as { coordinates: number[][] }).coordinates.at(-1)!]
      expect(Math.abs(x1 - x0)).toBeGreaterThan(0)
    }
  })

  it('paints lines by the road: a double line and long dashes out of town, none on a plain street or where OSM says none', () => {
    const lines = (tags: Record<string, string>) => {
      const fc = buildRoads([{ ...CROSSING[0], tags }, CROSSING[1]], SIGNAL, BOX)
      return new Set(fc.features.filter((f) => f.properties?.kind === 'centre-line' || f.properties?.kind === 'lane-line').map((f) => `${f.properties?.kind}:${f.properties?.dash}`))
    }
    const fast = lines({ highway: 'primary', lanes: '4', maxspeed: '90' })
    expect(fast.has('centre-line:double')).toBe(true)
    expect(fast.has('lane-line:long')).toBe(true)
    // In town: short dashes, the approach dashes before they turn solid at the lights.
    expect(lines({ highway: 'primary', lanes: '4', maxspeed: '50' })).toEqual(new Set(['centre-line:solid', 'lane-line:short', 'lane-line:approach', 'lane-line:solid']))
    expect(lines({ highway: 'primary', lanes: '4', lane_markings: 'no' }).size).toBe(0)
    // A two-lane residential street is just asphalt; with turn lanes it is painted.
    expect(lines({ highway: 'residential', lanes: '2' }).size).toBe(0)
    expect(lines({ highway: 'residential', lanes: '2', 'turn:lanes:forward': 'left|through' }).size).toBeGreaterThan(0)
  })

  it('joins a slip road on its own side: one coming from the right stays right of the main road', () => {
    // Eastbound main road; the slip road comes up from the south-west, on its right.
    const ways = [
      way(10, [1, 2], [[24.1, 56.95], [24.11, 56.95]], { highway: 'trunk', oneway: 'yes', lanes: '2' }),
      way(11, [2, 3], [[24.11, 56.95], [24.12, 56.95]], { highway: 'trunk', oneway: 'yes', lanes: '2' }),
      way(12, [4, 2], [[24.104, 56.9496], [24.11, 56.95]], { highway: 'trunk_link', oneway: 'yes', lanes: '1' }),
    ]
    const slip = buildRoads(ways, [], BOX).features.filter((f) => f.properties?.kind === 'carriageway' && f.properties?.highway === 'trunk_link')
    expect(slip.length).toBe(1)
    expect(middle(slip[0])[1]).toBeLessThan(56.95)
  })

  it('keeps a lane a slip road joins on behind a block line the whole way to where it closes, and not one that carries on', () => {
    // Eastbound: two lanes, a slip road joining from the right on a lane of its own, which closes 300 m on.
    const join = (after: Record<string, string>) => [
      way(50, [1, 2], [[24.1, 56.95], [24.105, 56.95]], { highway: 'trunk', oneway: 'yes', lanes: '2', maxspeed: '90' }),
      way(51, [4, 2], [[24.099, 56.9494], [24.105, 56.95]], { highway: 'trunk_link', oneway: 'yes', lanes: '1' }),
      way(52, [2, 3], [[24.105, 56.95], [24.11, 56.95]], { highway: 'trunk', oneway: 'yes', lanes: '3', maxspeed: '90', ...after }),
      way(53, [3, 5], [[24.11, 56.95], [24.12, 56.95]], { highway: 'trunk', oneway: 'yes', lanes: '2', maxspeed: '90' }),
    ]
    const block = (ways: RoadWay[]) => {
      const kx = 111320 * Math.cos((56.95 * Math.PI) / 180)
      return buildRoads(ways, [], BOX).features.filter((f) => f.properties?.kind === 'lane-line' && f.properties.dash === 'block').reduce((t, f) => {
        const c = (f.geometry as { coordinates: number[][] }).coordinates
        return t + c.slice(1).reduce((s, p, i) => s + Math.hypot((p[0] - c[i][0]) * kx, (p[1] - c[i][1]) * 110540), 0)
      }, 0)
    }
    // Marked to merge: most of its 300 m (it narrows away over its last 60 m).
    expect(block(join({ 'turn:lanes': 'through|through|merge_to_left' }))).toBeGreaterThan(200)
    // As the road's own lane on (no lane ends, nothing turns off): no block line.
    const on = join({})
    on[3] = { ...on[3], tags: { ...on[3].tags, lanes: '3' } }
    expect(block(on)).toBe(0)
  })

  it('paints a plain street’s middle only on its way into a busier road', () => {
    // A two-lane residential street meeting a primary road square-on: a solid line on its last metres there only.
    const ways = [
      way(60, [1, 2, 3], [[24.1, 56.95], [24.105, 56.95], [24.11, 56.95]], { highway: 'primary', lanes: '2' }),
      way(61, [4, 2], [[24.105, 56.946], [24.105, 56.95]], { highway: 'residential', lanes: '2' }),
    ]
    const centre = buildRoads(ways, [], BOX).features.filter((f) => f.properties?.kind === 'centre-line' && (f.geometry as { coordinates: number[][] }).coordinates[0][1] < 56.9499)
    expect(centre.map((f) => f.properties?.dash)).toEqual(['solid'])
    const c = (centre[0].geometry as { coordinates: number[][] }).coordinates
    expect((c[c.length - 1][1] - c[0][1]) * 110540).toBeLessThan(30)
  })

  it('paints the slanting exit arrow before a slip road leaves, and a right-turn arrow before a junction', () => {
    // Eastbound main road, its right lane leaving on a slip road that parts to the right at a slant.
    const exit = [
      way(40, [1, 2], [[24.1, 56.95], [24.11, 56.95]], { highway: 'trunk', oneway: 'yes', lanes: '3', 'turn:lanes': 'through|through|right' }),
      way(41, [2, 3], [[24.11, 56.95], [24.12, 56.95]], { highway: 'trunk', oneway: 'yes', lanes: '2' }),
      way(42, [2, 4], [[24.11, 56.95], [24.12, 56.9488]], { highway: 'trunk_link', oneway: 'yes', lanes: '1' }),
    ]
    const icons = (ways: RoadWay[], nodes: RoadNode[] = []) => new Set(buildRoads(ways, nodes, BOX).features.filter((f) => f.properties?.kind === 'arrow').map((f) => f.properties?.icon))
    expect(icons(exit)).toEqual(new Set(['arrow-through', 'arrow-slight_right']))
    // The same road split into two ways before the slip road (its tags change): the first way's arrows are exit arrows too.
    const split = [
      way(43, [1, 5], [[24.1, 56.95], [24.106, 56.95]], { highway: 'trunk', oneway: 'yes', lanes: '3', 'turn:lanes': 'through|through|right', maxspeed: '70' }),
      way(44, [5, 2], [[24.106, 56.95], [24.11, 56.95]], { highway: 'trunk', oneway: 'yes', lanes: '3', 'turn:lanes': 'through|through|right', maxspeed: '50' }),
      ...exit.slice(1),
    ]
    expect(icons(split)).toEqual(new Set(['arrow-through', 'arrow-slight_right']))
    // A real turn at a junction keeps its arrow.
    const turnAt = [{ ...CROSSING[0], tags: { ...CROSSING[0].tags, oneway: 'yes', lanes: '2', 'turn:lanes': 'through|right' } }, CROSSING[1]]
    expect(icons(turnAt, SIGNAL)).toEqual(new Set(['arrow-through', 'arrow-right']))
  })

  it('paints the exit arrow for a lane going on onto a slip road, whatever the slip road’s own lanes do later', () => {
    const icons = (ways: RoadWay[]) => new Set(buildRoads(ways, [], BOX).features.filter((f) => f.properties?.kind === 'arrow').map((f) => f.properties?.icon))
    // A frontage road (a lesser one-way road, not a link) parting at a slant: the lane going on onto it as well.
    const frontage = [
      way(50, [1, 2], [[24.1, 56.95], [24.11, 56.95]], { highway: 'trunk', oneway: 'yes', lanes: '3', 'turn:lanes': 'through|through|through;right' }),
      way(51, [2, 3], [[24.11, 56.95], [24.12, 56.95]], { highway: 'trunk', oneway: 'yes', lanes: '3' }),
      way(52, [2, 4], [[24.11, 56.95], [24.12, 56.9488]], { highway: 'unclassified', oneway: 'yes' }),
    ]
    expect(icons(frontage)).toEqual(new Set(['arrow-through', 'arrow-slight_right+through']))
    // A slip road long enough for arrows of its own, its lanes turning right where it ends: still an exit before it.
    const long = [
      way(53, [1, 2], [[24.1, 56.95], [24.11, 56.95]], { highway: 'trunk', oneway: 'yes', lanes: '3', 'turn:lanes': 'through|through|right' }),
      way(54, [2, 3], [[24.11, 56.95], [24.12, 56.95]], { highway: 'trunk', oneway: 'yes', lanes: '2' }),
      way(55, [2, 4], [[24.11, 56.95], [24.12, 56.9488]], { highway: 'trunk_link', oneway: 'yes', lanes: '1', 'turn:lanes': 'right' }),
    ]
    // (before the fork, on the main road: the slip road's own lanes have their own arrows where it ends)
    const before = (ways: RoadWay[]) => new Set(buildRoads(ways, [], BOX).features.filter((f) => f.properties?.kind === 'arrow' && (f.geometry as Point).coordinates[0] < 24.11).map((f) => f.properties?.icon))
    expect(before(long)).toEqual(new Set(['arrow-through', 'arrow-slight_right']))
    // A turn lane parting just before its junction (a slip road of 20 m, turning off where it ends): the turn.
    const pocket = [
      ...long.slice(0, 2),
      way(56, [2, 6], [[24.11, 56.95], [24.1103, 56.94988]], { highway: 'trunk_link', oneway: 'yes', lanes: '1', 'turn:lanes': 'right' }),
      way(57, [7, 6, 8], [[24.1106, 56.951], [24.1103, 56.94988], [24.1103, 56.948]], { highway: 'secondary', lanes: '2' }),
    ]
    expect(before(pocket)).toEqual(new Set(['arrow-through', 'arrow-right']))
  })

  it('keeps the islands mappers drew, grass or paved', () => {
    const island = way(20, [20, 21, 22, 20], [[24.1009, 56.95015], [24.1011, 56.95015], [24.101, 56.95025], [24.1009, 56.95015]], { 'area:highway': 'traffic_island', surface: 'grass' })
    const found = buildRoads([...CROSSING, island], SIGNAL, BOX).features.filter((f) => f.properties?.kind === 'island')
    expect(found.map((f) => f.properties?.grass)).toEqual([true])
  })

  it('lays no pavements beside the road, and puts a tunnel under the ground', () => {
    const ways = [
      way(30, [1, 2], [[24.1, 56.95], [24.11, 56.95]], { highway: 'residential', sidewalk: 'both' }),
      way(31, [3, 4], [[24.1, 56.952], [24.11, 56.952]], { highway: 'residential', oneway: 'yes', 'sidewalk:right': 'yes' }),
      way(32, [5, 6], [[24.1, 56.954], [24.11, 56.954]], { highway: 'primary', lanes: '2', tunnel: 'yes', sidewalk: 'both' }),
    ]
    const fs = buildRoads(ways, [], BOX).features
    // Tagged with pavements all the same: beside the road they read as a second road.
    expect(fs.filter((f) => f.properties?.kind === 'sidewalk')).toEqual([])
    expect(fs.filter((f) => f.properties?.kind === 'carriageway' && f.properties.layer === -1).length).toBeGreaterThan(0)
  })

  it('names a turn arrow by the ways its lane goes', () => {
    expect(arrowIcon(['through', 'left'])).toBe('arrow-left+through')
    expect(arrowIcon(['sharp_right'])).toBe('arrow-right')
    // A turn and a slight turn the same way are one arrow, the turn.
    expect(arrowIcon(['right', 'slight_right'])).toBe('arrow-right')
    expect(arrowIcon(['slight_left', 'through', 'left'])).toBe('arrow-left+through')
    // A lane marked to merge that also turns: the turn alone. Merging alone, or going on as it merges: the merge too.
    expect(arrowIcon(['merge_to_left', 'right'])).toBe('arrow-right')
    expect(arrowIcon(['merge_to_right', 'left'])).toBe('arrow-left')
    expect(arrowIcon(['merge_to_left'])).toBe('arrow-slight_left')
    expect(arrowIcon(['through', 'merge_to_left'])).toBe('arrow-slight_left+through')
    // A lane marked none has no arrow.
    expect(arrowIcon(['none'])).toBeNull()
    expect(arrowIcon([])).toBeNull()
  })

  it('puts the stop line before the zebra its lights guard, and no lane line past it or over the zebra', () => {
    // Eastbound two lanes into a junction; the crossing with lights about 18 m before it (not on the junction's node).
    const ways = [
      way(60, [1, 2, 3, 4], [[24.097, 56.95], [24.0997, 56.95], [24.1, 56.95], [24.102, 56.95]], { highway: 'primary', oneway: 'yes', lanes: '2' }),
      way(61, [5, 3, 6], [[24.1, 56.9488], [24.1, 56.95], [24.1, 56.9512]], { highway: 'residential' }),
    ]
    const nodes: RoadNode[] = [{ node: 2, tags: { highway: 'crossing', crossing: 'traffic_signals' } }]
    const F = buildRoads(ways, nodes, BOX).features
    const xs = (kind: string) => F.filter((f) => f.properties?.kind === kind).flatMap((f) => JSON.stringify(f.geometry).match(/24\.\d+/g)!.map(Number))
    const stop = xs('stop-line'), zebra = xs('zebra')
    expect(stop.length).toBeGreaterThan(0)
    expect(Math.max(...stop)).toBeLessThan(Math.min(...zebra))
    // The lane line between the two lanes ends at the stop line (before the junction; past it the road goes on).
    for (const f of F.filter((f) => f.properties?.kind === 'lane-line')) {
      for (const [x] of (f.geometry as { coordinates: number[][] }).coordinates) if (x < 24.0999) expect(x).toBeLessThanOrEqual(Math.max(...stop) + 1e-6)
    }
  })

  it('draws a crossing where a road parts once, straight and across the whole road, and no stop line over an island', () => {
    // A two-lane one-way road parting into two one-lane roads at node 3, which carries the crossing.
    const ways = [
      way(70, [1, 2, 3], [[24.097, 56.95], [24.099, 56.95], [24.1, 56.95]], { highway: 'primary', oneway: 'yes', lanes: '2' }),
      way(71, [3, 4], [[24.1, 56.95], [24.102, 56.9502]], { highway: 'primary', oneway: 'yes', lanes: '1' }),
      way(72, [3, 5], [[24.1, 56.95], [24.102, 56.9498]], { highway: 'primary', oneway: 'yes', lanes: '1' }),
    ]
    const nodes: RoadNode[] = [{ node: 3, tags: { highway: 'crossing', crossing: 'zebra' } }]
    const stripes = buildRoads(ways, nodes, BOX).features.filter((f) => f.properties?.kind === 'zebra')
    // One zebra: as many stripes as the road before the fork is wide (2 lanes, about 7 m: 6 or 7), none on another.
    expect(stripes.length).toBeGreaterThanOrEqual(5)
    expect(stripes.length).toBeLessThanOrEqual(8)
    const mids = stripes.map(middle)
    for (let a = 0; a < mids.length; a++) for (let b = a + 1; b < mids.length; b++) expect(Math.hypot((mids[a][0] - mids[b][0]) * 61_000, (mids[a][1] - mids[b][1]) * 111_000)).toBeGreaterThan(0.6)
    // Straight: every stripe runs the same way.
    const heading = (f: Feature) => {
      const [p, q] = (f.geometry as Polygon).coordinates[0]
      return Math.atan2((q[1] - p[1]) * 111_000, (q[0] - p[0]) * 61_000)
    }
    for (const f of stripes) expect(Math.abs(Math.sin(heading(f) - heading(stripes[0])))).toBeLessThan(0.02)

    // Lights at a junction, and a raised island mapped over half of the approach's end: the stop line only beside it.
    const island: RoadWay = way(80, [90, 91, 92, 93, 90], [[24.0996, 56.95], [24.0999, 56.95], [24.0999, 56.95004], [24.0996, 56.95004], [24.0996, 56.95]], { 'area:highway': 'traffic_island' })
    const F = buildRoads([...CROSSING, island], SIGNAL, BOX).features
    const inIsland = ([x, y]: number[]) => x > 24.0996 && x < 24.0999 && y > 56.95 && y < 56.95004
    for (const f of F.filter((f) => f.properties?.kind === 'stop-line')) {
      const [p, q] = (f.geometry as { coordinates: number[][] }).coordinates
      for (let k = 1; k < 10; k++) expect(inIsland([p[0] + ((q[0] - p[0]) * k) / 10, p[1] + ((q[1] - p[1]) * k) / 10])).toBe(false)
    }
  })

  it('draws edge lines on a trunk road in town as out of it, and on a primary road only out of town or as an arterial', () => {
    const edges = (tags: Record<string, string>) => buildRoads([{ ...CROSSING[0], tags }, CROSSING[1]], SIGNAL, BOX).features.filter((f) => f.properties?.kind === 'edge-line').length
    expect(edges({ highway: 'trunk', lanes: '4', maxspeed: '50' })).toBeGreaterThan(0)
    expect(edges({ highway: 'primary', lanes: '4', maxspeed: '70' })).toBeGreaterThan(0)
    expect(edges({ highway: 'primary', lanes: '4', maxspeed: '50', sidewalk: 'separate' })).toBe(0)
    expect(edges({ highway: 'secondary', lanes: '4', maxspeed: '50' })).toBe(0)
  })

  it('builds a tile from the roads kept in squares, keeps it, and has none where no roads were built', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pwh-roads-'))
    mkdirSync(join(dir, '12'))
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ built: '2026-11-11T00:00:00Z' }))
    const lines = [...CROSSING.map((w) => JSON.stringify(w)), JSON.stringify({ ...SIGNAL[0], coord: [24.1, 56.95] })]
    writeFileSync(join(dir, '12', `${bucketKey([24.1, 56.95])}.ndjson.gz`), gzipSync(lines.join('\n')))
    const found = await roadsIn(dir, [24.099, 56.949, 24.101, 56.951])
    expect(found.ways.map((w) => w.id).sort()).toEqual([1, 2])
    expect(found.nodes.map((n) => n.node)).toEqual([2])

    // The z15 tile the crossing is in.
    const x = Math.floor(((24.1 + 180) / 360) * 2 ** 15)
    const r = (56.95 * Math.PI) / 180
    const y = Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** 15)
    const cache = mkdtempSync(join(tmpdir(), 'pwh-lanes-'))
    const gz = await streetTile(15, x, y, dir, cache)
    expect(kinds(unzipTile(gz!).features)).toContain('junction')
    expect(await streetTile(15, x, y, dir, cache)).toEqual(gz)
    expect(await streetTile(15, x, y, null, cache)).toBeNull()
  })
})
describe('streets put on the photo', () => {
  /** The metres south of the line along latitude 56.95, as lanes.mjs measures them. */
  const south = (lat: number) => (56.95 - lat) * 110540
  /** Paint: lines 15 cm wide where at(lon) says, across an east-west road at 56.95. */
  const lines = (at: (lon: number) => number[]) => (lon: number, lat: number) => at(lon).some((o) => Math.abs(south(lat) - o) < 0.08)
  const eastWest = (tags: Record<string, string>) => [way(1, [1, 2, 3], [[24.098, 56.95], [24.1, 56.95], [24.102, 56.95]], tags)]
  const surface = (fc: { features: Feature[] }) => JSON.stringify(fc.features.filter((f) => f.properties?.kind === 'carriageway' || f.properties?.kind === 'edge-line').map((f) => f.geometry))
  /** The carriageways' mean latitude near the road's west and east ends. */
  const ends = (fc: { features: Feature[] }) => {
    const pts = fc.features.filter((f) => f.properties?.kind === 'carriageway').flatMap((f) => (f.geometry as Polygon).coordinates[0])
    const mean = (ps: number[][]) => ps.reduce((s, p) => s + p[1], 0) / ps.length
    return [mean(pts.filter((p) => p[0] < 24.0985)), mean(pts.filter((p) => p[0] > 24.1015))]
  }

  // A four-lane two-way road whose lines lie 1 m south of where OSM puts them, its lanes 3.2 m wide.
  const twoWay = () => eastWest({ highway: 'primary', lanes: '4' })
  const shifted = lines(() => [-2, -1, 0, 1, 2].map((k) => 1 + k * 3.2))

  it('measures a two-way road against its paint: how far it is off and how wide its lanes are', () => {
    const fc = buildRoads(twoWay(), [], BOX, { paint: shifted })
    const fit = fc.fits?.['1:1-3:f']
    expect(fit?.k).toBe('two')
    if (fit?.k !== 'two') return
    expect(fit.d).toBeCloseTo(1, 0)
    expect(Math.abs(fit.d - 1)).toBeLessThan(0.15)
    expect(Math.abs(fit.w - 3.2)).toBeLessThan(0.1)
    expect(fit.n).toBeGreaterThanOrEqual(2)
  })

  it('draws a road from fits kept as it does from the photo, and not as without them', () => {
    const { fits } = buildRoads(twoWay(), [], BOX, { paint: shifted })
    const photo = buildRoads(twoWay(), [], BOX, { paint: shifted })
    const kept = buildRoads(twoWay(), [], BOX, { fits })
    const plain = buildRoads(twoWay(), [], BOX)
    expect(surface(kept)).toBe(surface(photo))
    expect(surface(kept)).not.toBe(surface(plain))
    // moved south by about the metre the paint is off
    expect((ends(plain)[0] - ends(kept)[0]) * 110540).toBeGreaterThan(0.8)
  })

  it('keeps a one-way road’s shift at either end, and moves it along a straight line between them', () => {
    const oneWay = () => eastWest({ highway: 'primary', oneway: 'yes', lanes: '2' })
    // first where its lane frame lies (l0, its left edge), from a grid of lines 3.3 m apart
    const l0 = buildRoads(oneWay(), [], BOX, { paint: lines(() => Array.from({ length: 13 }, (_, k) => (k - 6) * 3.3)) }).fits?.['1:1-3:o']?.l0
    expect(l0).toBeDefined()
    // its lines 0.3 m south of that at the west end, 1.1 m at the east
    const along = (lon: number) => (lon - 24.098) / 0.004
    const paint = lines((lon) => [0, 1, 2].map((k) => l0! + 0.3 + 0.8 * along(lon) + k * 3.3))
    const fits = buildRoads(oneWay(), [], BOX, { paint }).fits!
    const fit = fits['1:1-3:o']
    expect(fit?.k).toBe('one')
    if (fit?.k !== 'one') return
    expect(Math.abs(fit.d0 - 0.3)).toBeLessThan(0.2)
    expect(Math.abs(fit.d1 - 1.1)).toBeLessThan(0.2)
    const [w0, e0] = ends(buildRoads(oneWay(), [], BOX)), [w1, e1] = ends(buildRoads(oneWay(), [], BOX, { fits }))
    expect((w0 - w1) * 110540).toBeGreaterThan(0.1)
    expect((e0 - e1) * 110540).toBeGreaterThan((w0 - w1) * 110540 + 0.4)
    // never more than 2.5 m, nor a fit its stretches do not agree on
    const far = { ...fit, d0: 4, d1: 4 }
    expect(surface(buildRoads(oneWay(), [], BOX, { fits: { '1:1-3:o': far } }))).toBe(surface(buildRoads(oneWay(), [], BOX)))
    const unsure = { ...fit, m: 0.8 }
    expect(surface(buildRoads(oneWay(), [], BOX, { fits: { '1:1-3:o': unsure } }))).toBe(surface(buildRoads(oneWay(), [], BOX)))
  })

  it('puts a road where it was measured though the rules have moved it since (l0)', () => {
    const fits = buildRoads(twoWay(), [], BOX, { paint: shifted }).fits!
    const fit = fits['1:1-3:f']
    if (fit?.k !== 'two') throw new Error('no fit')
    // measured when its line lay 0.4 m further right, and found 0.4 m less off: the same place
    const moved = { '1:1-3:f': { ...fit, l0: fit.l0 + 0.4, d: fit.d - 0.4 } }
    expect(surface(buildRoads(twoWay(), [], BOX, { fits: moved }))).toBe(surface(buildRoads(twoWay(), [], BOX, { fits })))
  })

  it('builds a tile with the fits kept for it, and says so in its version', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pwh-roads-'))
    mkdirSync(join(dir, '12'))
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ built: '2026-11-11T00:00:00Z' }))
    const lines = [...CROSSING.map((w) => JSON.stringify(w)), JSON.stringify({ ...SIGNAL[0], coord: [24.1, 56.95] })]
    writeFileSync(join(dir, '12', `${bucketKey([24.1, 56.95])}.ndjson.gz`), gzipSync(lines.join('\n')))
    const x = Math.floor(((24.1 + 180) / 360) * 2 ** 15)
    const r = (56.95 * Math.PI) / 180
    const y = Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** 15)
    const photo = join(dir, 'photo')
    const fits = buildRoads(structuredClone(CROSSING), SIGNAL, BOX, { paint: shifted }).fits!
    expect(Object.keys(fits).length).toBeGreaterThan(0)
    writeFits(photo, `${x}-${y}`, fits)

    // only the tiles with fits round them are versioned by them: one far off (Tallinn) is not
    expect(streetsVersion(dir, photo, [15, x, y])).toMatch(/-f[0-9a-f]{10}$/)
    expect(streetsVersion(dir, photo, [15, Math.floor(((24.75 + 180) / 360) * 2 ** 15), 9500])).toBe(streetsVersion(dir, null))
    expect(streetsVersion(dir, photo)).toBe(streetsVersion(dir, null))
    expect(streetsVersion(dir, null, [15, x, y])).not.toMatch(/-f/)
    expect(streetsVersion(dir, join(dir, 'none'), [15, x, y])).toBe(streetsVersion(dir, null))
    const cache = mkdtempSync(join(tmpdir(), 'pwh-lanes-'))
    const fitted = unzipTile((await streetTile(15, x, y, dir, cache, photo))!)
    const plain = unzipTile((await streetTile(15, x, y, dir, cache, null))!)
    expect(surface(fitted)).not.toBe(surface(plain))
  })
})

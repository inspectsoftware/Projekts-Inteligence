import { describe, expect, it } from 'vitest'
import { FIR_INDICES, TREE_STRIDE, UNIT_FIR } from '../../src/map/city/layer'
import { clearHalf, clearings, forestTrees, isConifer, offWays, rowTrees, treeHeight, wayWidth } from '../../src/map/osmTrees'

describe('trees from OpenStreetMap', () => {
  it('stands as tall as mapped, else between 8 and 14 m, the same tree the same each time', () => {
    expect(treeHeight('17', 24.1, 56.95)).toBe(17)
    expect(treeHeight('12.5 m', 24.1, 56.95)).toBe(12.5)
    const unmapped = treeHeight(undefined, 24.1234, 56.9512)
    expect(unmapped).toBeGreaterThanOrEqual(8)
    expect(unmapped).toBeLessThanOrEqual(14)
    expect(treeHeight(null, 24.1234, 56.9512)).toBe(unmapped)
    // Nonsense heights are not believed.
    expect(treeHeight('400', 24.1, 56.95)).toBeLessThanOrEqual(14)
  })
})

describe('firs and woods', () => {
  it('knows a conifer by its leaf type, genus, species or common name', () => {
    expect(isConifer({ leaf_type: 'needleleaved' })).toBe(true)
    expect(isConifer({ genus: 'Pinus' })).toBe(true)
    expect(isConifer({ genus: 'picea' })).toBe(true)
    expect(isConifer({ species: 'Picea abies' })).toBe(true)
    expect(isConifer({ taxon: 'Parastā priede' })).toBe(true)
    expect(isConifer({ taxon: 'paprastoji eglė' })).toBe(true)
    expect(isConifer({ taxon: 'harilik mänd' })).toBe(true)
    expect(isConifer({ taxon: 'Scots pine' })).toBe(true)
    expect(isConifer({ leaf_type: 'broadleaved', genus: 'Pinus' })).toBe(false)
    expect(isConifer({ genus: 'Tilia', species: 'Tilia cordata' })).toBe(false)
    expect(isConifer({ taxon: 'firethorn' })).toBe(false)
    expect(isConifer({})).toBe(false)
  })

  // A square wood 200 by 200 grid units, with a square clearing in it; the grid one unit a side.
  const outer = [[0, 0], [200, 0], [200, 200], [0, 200]]
  const hole = [[50, 50], [150, 50], [150, 150], [50, 150]]
  const all: [number, number, number, number] = [-10, -10, 210, 210]

  it('scatters the same trees every time, fixed to the world, never in a clearing', () => {
    const a = forestTrees([outer, hole], '', all, 1)
    expect(forestTrees([outer, hole], '', all, 1)).toEqual(a)
    expect(a.length).toBeGreaterThan(25_000)
    expect(a.some((t) => t.x > 51 && t.x < 149 && t.y > 51 && t.y < 149)).toBe(false)
    // Two boxes overlapping: the same trees where they overlap.
    const left = forestTrees([outer], '', [0, 0, 120, 200], 1)
    const right = forestTrees([outer], '', [80, 0, 200, 200], 1)
    const overlap = (list: typeof left) => list.filter((t) => t.x >= 80 && t.x <= 120).map((t) => t.key).sort()
    expect(overlap(left)).toEqual(overlap(right))
    expect(overlap(left).length).toBeGreaterThan(1000)
  })

  it('makes a needle wood all firs, a broadleaf one none, a mixed one mostly firs, an unsaid one mostly firs', () => {
    const share = (leaf: string) => {
      const trees = forestTrees([outer], leaf, all, 1)
      return trees.filter((t) => t.fir).length / trees.length
    }
    expect(share('needleleaved')).toBe(1)
    expect(share('broadleaved')).toBe(0)
    expect(share('mixed')).toBeGreaterThan(0.65)
    expect(share('mixed')).toBeLessThan(0.75)
    expect(share('')).toBeGreaterThan(0.75)
    expect(share('')).toBeLessThan(0.85)
    for (const t of forestTrees([outer], '', all, 1)) {
      expect(t.height).toBeGreaterThanOrEqual(14)
      expect(t.height).toBeLessThanOrEqual(24)
    }
  })

  it('keeps a wood clear of the roads through it and the houses in it', () => {
    const road = { points: [[0, 100], [200, 100]], half: clearHalf('track') }
    const house = [[[20, 20], [30, 20], [30, 30], [20, 30]]]
    const clear = clearings([road], [house], 2, 25)
    expect(clear(100, 100)).toBe(true)
    expect(clear(100, 103.5)).toBe(true)
    expect(clear(100, 110)).toBe(false)
    expect(clear(25, 25)).toBe(true)
    expect(clear(31.5, 25)).toBe(true)
    expect(clear(40, 25)).toBe(false)
    expect(clearHalf('motorway')).toBeGreaterThan(clearHalf('residential'))
    expect(clearHalf('platform')).toBe(0)
  })

  it('keeps a wood clear of a road as wide as it is drawn, lanes and all', () => {
    // An untagged street, a six-lane avenue, a slip road, a mapped width; paths and rails as drawn.
    expect(wayWidth({ class: 'residential' })).toBeGreaterThanOrEqual(7.2)
    expect(wayWidth({ class: 'primary', lanes: 6 })).toBeGreaterThanOrEqual(6 * 3.75)
    expect(wayWidth({ class: 'primary', lanes_fw: 3, lanes_bw: 2 })).toBeGreaterThanOrEqual(5 * 3.5)
    expect(wayWidth({ class: 'trunk_link', lanes: 2, oneway: 'yes' })).toBeGreaterThanOrEqual(8.5)
    expect(wayWidth({ class: 'secondary', width: '14' })).toBe(14)
    // A mapped width narrower than the lanes: the map draws the lanes all the same.
    expect(wayWidth({ class: 'primary', lanes: 4, width: 6 })).toBeGreaterThanOrEqual(13.6)
    expect(wayWidth({ class: 'residential', width: 4 })).toBeGreaterThanOrEqual(7.2)
    // Turn lanes outnumbering the lane count, and a motorway with none mapped, as the lane graph draws them.
    expect(wayWidth({ class: 'primary', oneway: 'yes', lanes: 2, turn: 'left|through|through|right' })).toBeGreaterThanOrEqual(4 * 3.5)
    expect(wayWidth({ class: 'motorway' })).toBeGreaterThanOrEqual(7)
    // A yard drive is drawn one lane wide: a tree beside it stays where mapped.
    expect(wayWidth({ class: 'service' })).toBeLessThanOrEqual(4.5)
    expect(wayWidth({ class: 'footway' })).toBeGreaterThan(0)
    expect(wayWidth({ class: 'rail' })).toBeGreaterThan(0)
    expect(wayWidth({ class: 'platform' })).toBe(0)
    // No trunk of a wood on the asphalt: the clearing reaches past the kerb of the widest drawn.
    for (const props of [{ class: 'residential' }, { class: 'primary', lanes: 6 }, { class: 'motorway', lanes: 4 }, { class: 'trunk', lanes: 8 }, { class: 'service' }, { class: 'track' }, { class: 'rail' }]) {
      expect(clearHalf(props.class, wayWidth(props))).toBeGreaterThan(wayWidth(props) / 2 + 1)
    }
  })

  it('moves a single tree mapped on the road to beside it, and drops one with nowhere to go', () => {
    // A road along y = 0, 4 either side; another along y = 10, 4 either side.
    const road = { points: [[0, 0], [100, 0]], half: 4 }
    const off = offWays([road], 25)
    expect(off(50, 20)).toEqual([50, 20])
    const [x, y] = off(50, 1)!
    expect(x).toBeCloseTo(50)
    expect(y).toBeGreaterThan(4)
    expect(y).toBeLessThan(4.2)
    // Right on the line: out to one side.
    expect(Math.abs(off(50, 0)![1])).toBeGreaterThan(4)
    // Squeezed between two roads with no room: not drawn.
    const both = offWays([road, { points: [[0, 7], [100, 7]], half: 4 }], 25)
    expect(both(50, 2)).toBeNull()
    // A long diagonal, filed in pieces: still found anywhere along it, and nowhere off it.
    const diagonal = offWays([{ points: [[0, 0], [1000, 1000]], half: 4 }], 25)
    expect(diagonal(500, 502)).not.toEqual([500, 502])
    expect(diagonal(999, 997)).not.toEqual([999, 997])
    expect(diagonal(500, 520)).toEqual([500, 520])
  })

  it('plants a row of trees along its line, the same trees from a row cut in two', () => {
    const row = [[0, 0], [100, 30], [100, 60]]
    const trees = rowTrees(row, 8)
    expect(trees.length).toBeGreaterThan(14)
    for (const [x, y] of trees) expect(x === 100 || Math.abs(y - 0.3 * x) < 1e-9).toBe(true)
    // Cut where a tile's edge would cut it, mid-segment: the same trees either side.
    const cut = [...rowTrees([[0, 0], [50, 15]], 8), ...rowTrees([[50, 15], [100, 30], [100, 60]], 8)]
    const key = ([x, y]: number[]) => `${x.toFixed(6)},${y.toFixed(6)}`
    expect(new Set(cut.map(key))).toEqual(new Set(trees.map(key)))
    // A turn where the grid's axis changes: no second tree at the corner.
    const turn = rowTrees([[0, 0], [16.3, 0], [17.3, 30]], 8)
    for (let k = 1; k < turn.length; k++) expect(Math.hypot(turn[k][0] - turn[k - 1][0], turn[k][1] - turn[k - 1][1])).toBeGreaterThanOrEqual(4)
  })

  it('keeps to its budget, the nearest the middle', () => {
    const some = forestTrees([outer], '', all, 1, 500)
    expect(some).toHaveLength(500)
    for (const t of some) expect(Math.hypot(t.x - 100, t.y - 100)).toBeLessThan(20)
  })

  it('builds a fir of tiers inside its one-metre cone', () => {
    const vertices = UNIT_FIR.length / TREE_STRIDE
    for (const i of FIR_INDICES) expect(i).toBeLessThan(vertices)
    expect(FIR_INDICES.length / 3).toBeLessThanOrEqual(600)
    let crown = 0
    for (let v = 0; v < vertices; v++) {
      const [x, y, z, w] = UNIT_FIR.subarray(v * TREE_STRIDE, v * TREE_STRIDE + 4)
      if (w < 0.5) continue
      crown++
      expect(Math.hypot(x, y)).toBeLessThanOrEqual(0.3)
      expect(z).toBeLessThanOrEqual(1)
      expect(z).toBeGreaterThan(0)
    }
    expect(crown).toBeGreaterThan(0)
  })
})

import { describe, expect, it } from 'vitest'
import { SLEEPER_SPACING, alongHeight, densify, gaugeOf, sleepersAlong, trackModel } from '../../src/map/railways'

describe('railways in 3D', () => {
  it('lays each track at its gauge', () => {
    expect(gaugeOf('rail')).toBe(1.52)
    expect(gaugeOf('light_rail')).toBe(1.52)
    expect(gaugeOf('narrow_gauge')).toBe(0.75)
    expect(gaugeOf('tram')).toBe(1.435)
  })

  // Where a model's vertex lies across the track, half the gauge given, and its kind.
  const across = (model: Float32Array, half: number) => {
    const out: { across: number; z: number; bed: number; kind: number }[] = []
    for (let i = 0; i < model.length; i += 6) out.push({ across: model[i + 1] + model[i + 2] * half, z: model[i + 3], bed: model[i + 4], kind: model[i + 5] })
    return out
  }

  it('sets the rails apart by the gauge between their inner faces, on a bed wider than the sleepers', () => {
    const { segment, rails, sleeper } = trackModel()
    for (const cls of ['rail', 'tram', 'narrow_gauge']) {
      const half = gaugeOf(cls) / 2
      const all = across(segment, half)
      const railVerts = all.slice(rails)
      expect(railVerts.every((v) => v.kind === 2 && v.bed === 1)).toBe(true)
      const inner = Math.min(...railVerts.filter((v) => v.across > 0).map((v) => v.across)) - Math.max(...railVerts.filter((v) => v.across < 0).map((v) => v.across))
      expect(inner).toBeCloseTo(gaugeOf(cls))
      // The bed, all before the rails, reaches past the sleepers' ends, which reach past the rails.
      const bed = all.slice(0, rails)
      expect(bed.every((v) => v.kind === 0 && v.bed === 0 && v.z >= 0)).toBe(true)
      const sleeperEnd = Math.max(...across(sleeper, half).map((v) => v.across))
      const bedTop = Math.max(...bed.filter((v) => v.z > 0).map((v) => v.across))
      expect(sleeperEnd).toBeGreaterThan(half + 0.07)
      expect(bedTop).toBeGreaterThan(sleeperEnd)
    }
    // Whole triangles, six floats a vertex.
    expect(segment.length % 18).toBe(0)
    expect(sleeper.length % 18).toBe(0)
  })

  it('lays the sleepers evenly along a line, round its corners', () => {
    // 10 m east, then 10 m north.
    const line = [
      [0, 0],
      [10, 0],
      [10, 10],
    ]
    const placed = sleepersAlong(line)
    expect(placed.length).toBe(Math.floor(20 / SLEEPER_SPACING))
    expect(placed[0]).toMatchObject({ x: SLEEPER_SPACING / 2, y: 0, dx: 1, dy: 0, seg: 0 })
    // Spaced evenly along the line, the corner too.
    const along = placed.map((p) => (p.seg === 0 ? p.x : 10 + p.y))
    for (let i = 1; i < along.length; i++) expect(along[i] - along[i - 1]).toBeCloseTo(SLEEPER_SPACING)
    const north = placed.find((p) => p.seg === 1)!
    expect([north.dx, north.dy]).toEqual([0, 1])
    // A point repeated is a segment of no length, and lays none.
    expect(sleepersAlong([[0, 0], [0, 0], [1, 0]]).every((p) => p.seg === 1)).toBe(true)
    expect(sleepersAlong([[0, 0]])).toEqual([])
  })

  it('lays a line on the relief in short pieces, its corners kept', () => {
    const dense = densify(
      [
        [0, 0],
        [20, 0],
        [20, 3],
      ],
      8,
    )
    expect(dense).toEqual([[0, 0], [20 / 3, 0], [40 / 3, 0], [20, 0], [20, 3]])
    expect(densify([], 8)).toEqual([])
  })

  it("lays a bridge's track straight from one end's height to the other's, by the way along it", () => {
    // 10 m east, then 30 m north: from 90 m up to 94.
    const height = alongHeight(
      [
        [0, 0],
        [10, 0],
        [10, 30],
      ],
      90,
      94,
    )
    expect(height(0, 0)).toBeCloseTo(90)
    expect(height(10, 0)).toBeCloseTo(91)
    expect(height(10, 10)).toBeCloseTo(92)
    expect(height(10, 30)).toBeCloseTo(94)
    // A point a little off the line takes its nearest point's height.
    expect(height(5, 0.5)).toBeCloseTo(90.5)
    expect(alongHeight([[3, 3]], 7, 9)(3, 3)).toBe(7)
  })
})

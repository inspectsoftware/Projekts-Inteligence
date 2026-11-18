import { describe, expect, it } from 'vitest'
import { type LinePiece, type Support, buildSpans, cablesOf, clipLine, poleMesh, supportDesign, taggedCables, towerMesh, voltageKV, wireSag } from '../../src/map/power'

const line = (points: [number, number][], cut: [boolean, boolean] = [false, false]): LinePiece => ({ points, kind: 'line', voltage: 330, cables: 3, cut })
const tower = (x: number, y: number): Support => ({ x, y, kind: 'tower' })

describe('power lines in 3D', () => {
  it('pieces a line cut at a tile edge back together and strings the span across the edge', () => {
    // Cut at x = 150 by two tiles; the towers at 0, 300 and 600.
    const pieces = [line([[0, 0], [150, 0]], [false, true]), line([[150, 0], [600, 0]], [true, false])]
    const { spans } = buildSpans(pieces, [tower(0, 0), tower(300, 0), tower(600, 0)])
    expect(spans).toHaveLength(2)
    expect(spans.map((s) => [s.from, s.to])).toEqual([
      [0, 1],
      [1, 2],
    ])
  })

  it('finds the towers the tiles simplified out of the line, in order along it', () => {
    // A straight line with only its two ends left, and towers a little off it in between.
    const { spans } = buildSpans([line([[0, 0], [1000, 0]])], [tower(700, 0.8), tower(0, 0), tower(350, -1.2), tower(1000, 0)])
    expect(spans.map((s) => [s.from, s.to])).toEqual([
      [1, 2],
      [2, 0],
      [0, 3],
    ])
    // A tower 5 m off is not on this line.
    expect(buildSpans([line([[0, 0], [1000, 0]])], [tower(0, 0), tower(500, 5), tower(1000, 0)]).spans).toHaveLength(1)
  })

  it('lets two lines share a tower', () => {
    const a = line([[0, 0], [300, 0]])
    const b = { ...line([[300, 0], [300, 300]]), voltage: 110 }
    const { spans, placed } = buildSpans([a, b], [tower(0, 0), tower(300, 0), tower(300, 300)])
    expect(spans).toHaveLength(2)
    expect(spans.filter((s) => s.from === 1 || s.to === 1)).toHaveLength(2)
    // The shared tower is built for the stronger line.
    expect(placed.find((p) => p.index === 1)!.voltage).toBe(330)
  })

  it('reads a circuit at a time from the cables and circuits tags', () => {
    expect(taggedCables('line', 330, '3;3', undefined)).toBe(6)
    expect(taggedCables('line', 330, '3', undefined)).toBe(3)
    expect(taggedCables('line', 110, undefined, '2')).toBe(6)
    expect(taggedCables('minor_line', 10, undefined, '1;1')).toBe(6)
    expect(taggedCables('minor_line', 0.4, undefined, '2')).toBe(8)
    expect(taggedCables('line', 330, 'unknown', undefined)).toBeNull()
    expect(taggedCables('line', 330, undefined, undefined)).toBeNull()
  })

  it('builds a tower for both circuits where two ways run along the same towers, each on its own arms', () => {
    const towers = [tower(0, 0), tower(300, 0), tower(600, 0)]
    // The second circuit drawn the other way along, as OSM often has it.
    const a = { ...line([[0, 0], [600, 0]]), way: 1 }
    const b = { ...line([[600, 0], [0, 0]]), way: 2 }
    const { spans, placed } = buildSpans([a, b], towers)
    expect(spans).toHaveLength(4)
    for (const p of placed) expect(p.cables).toBe(6)
    const atMiddle = spans.filter((s) => s.from === 1).map((s) => s.slots[0])
    expect(atMiddle.sort()).toEqual([0, 3])
    // The same way held twice by the tiles is still one circuit.
    expect(buildSpans([a, { ...a }], towers).placed.every((p) => p.cables === 3)).toBe(true)
  })

  it('turns a tower at a corner along the bisector', () => {
    const { placed } = buildSpans([line([[0, 0], [300, 0], [300, 300]])], [tower(0, 0), tower(300, 0), tower(300, 300)])
    const corner = placed.find((p) => p.index === 1)!
    const axis = ((corner.bearing % Math.PI) + Math.PI) % Math.PI
    expect(axis).toBeCloseTo(Math.PI / 4, 5)
    expect(placed.find((p) => p.index === 0)!.bearing).toBeCloseTo(0, 5)
  })

  it('ends a span where no support stands at a line’s own end, never at a tile’s edge', () => {
    const own = buildSpans([line([[0, 0], [400, 0]])], [tower(0, 0), tower(200, 0)])
    expect(own.spans.map((s) => [s.from, s.to])).toEqual([
      [0, 1],
      [1, -1],
    ])
    const cut = buildSpans([line([[0, 0], [400, 0]], [false, true])], [tower(0, 0), tower(200, 0)])
    expect(cut.spans).toHaveLength(1)
  })

  it('cuts a line to a box, marking the ends the box made', () => {
    const pieces = clipLine([[-10, 5], [10, 5], [10, 20], [5, 5]], [0, 0, 20, 10])
    expect(pieces).toHaveLength(2)
    expect(pieces[0].points).toEqual([[0, 5], [10, 5], [10, 10]])
    expect(pieces[0].cut).toEqual([true, true])
    expect(pieces[1].cut).toEqual([true, false])
  })

  it('hangs a tower’s cables as its circuits have them', () => {
    const one = supportDesign('tower', 330, 3)
    expect(one.height).toBe(36)
    expect(one.attachments).toHaveLength(3)
    expect(one.earth).not.toBeNull()
    const two = supportDesign('tower', 110, 6)
    expect(two.height).toBe(27)
    expect(two.attachments).toHaveLength(6)
    expect(two.attachments.filter(([across]) => across < 0)).toHaveLength(3)
    expect(two.attachments.filter(([across]) => across > 0)).toHaveLength(3)
    for (const [, up] of two.attachments) expect(up).toBeLessThan(27)
    expect(supportDesign('tower', 110, 12).attachments).toHaveLength(12)
    expect(supportDesign('tower', 20, 3).earth).toBeNull()
    expect(supportDesign('tower', 330, 3, 42).height).toBe(42)
  })

  it('makes a pole short, a low-voltage one shorter with four cables close set', () => {
    expect(cablesOf('line', 330, null)).toBe(3)
    expect(cablesOf('minor_line', 0.4, null)).toBe(4)
    expect(cablesOf('minor_line', 10, null)).toBe(3)
    expect(cablesOf('line', 330, 6)).toBe(6)
    const low = supportDesign('pole', 0.4, 4)
    expect(low.height).toBe(8)
    expect(low.attachments).toHaveLength(4)
    for (const [across] of low.attachments) expect(Math.abs(across)).toBeLessThan(0.6)
    expect(supportDesign('pole', 10, 3).height).toBe(9)
    expect(voltageKV('330000;110000')).toBe(330)
    expect(voltageKV(undefined)).toBe(0)
  })

  it('sags a wire a few percent of its span', () => {
    expect(wireSag(300, 'line')).toBeGreaterThan(5)
    expect(wireSag(300, 'line')).toBeLessThan(15)
    expect(wireSag(50, 'minor_line')).toBeLessThan(wireSag(50, 'line'))
  })

  it('builds its models within their budgets of triangles', () => {
    expect(towerMesh('single').length / 6 / 3).toBeLessThan(1200)
    expect(towerMesh('double3').length / 6 / 3).toBeLessThan(1200)
    expect(poleMesh('pole3').length / 6 / 3).toBeLessThan(200)
  })
})

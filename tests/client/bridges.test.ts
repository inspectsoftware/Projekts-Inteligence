import { describe, expect, it } from 'vitest'
import { boxOf, boxesMeet, bridgeClearance, clearanceAt, deckAt, deckOf, deckStrip, deckThickness, onDecks, onGround, outward, pierClear, pierPlan, pierStations, placePiers, railHalfWidth, solidParapet, spanAcross, underHalfWidth } from '../../src/map/bridges'
import { onStreetsTiles } from '../../src/map/streets'

describe('bridges in 3D', () => {
  // A deck 20 m wide along x, from y = 0 to y = 20.
  const deck = deckOf([[[0, 0], [100, 0], [100, 20], [0, 20]]], 'primary')

  it('finds which side of a parapet is out from its deck', () => {
    // Along the deck's north edge, drawn east: the deck is to its right, so out is north.
    const north = outward([0, 20], [100, 20], [deck])
    expect(north.normal[0]).toBeCloseTo(0)
    expect(north.normal[1]).toBeCloseTo(1)
    expect(north.deck).toBe(deck)
    // Along the south edge, drawn east: the deck is to its left, so out is south.
    expect(outward([0, 0], [100, 0], [deck]).normal[1]).toBeCloseTo(-1)
    // The same edge drawn west.
    expect(outward([100, 0], [0, 0], [deck]).normal[1]).toBeCloseTo(-1)
  })

  it('stands piers about a span apart, none near the ends, the ground rising to the deck at both', () => {
    const stations = pierStations(200, 30)
    expect(stations.length).toBeGreaterThanOrEqual(5)
    for (const s of stations) {
      expect(s).toBeGreaterThanOrEqual(6)
      expect(s).toBeLessThanOrEqual(194)
    }
    for (let k = 1; k < stations.length; k++) expect(stations[k] - stations[k - 1]).toBeCloseTo(200 / (stations.length + 1))
    expect(pierStations(40, 30)).toEqual([])
    expect(clearanceAt(0, 200, 9)).toBe(0)
    expect(clearanceAt(200, 200, 9)).toBe(0)
    expect(clearanceAt(100, 200, 9)).toBe(9)
    expect(clearanceAt(15, 200, 9)).toBeCloseTo(4.5)
  })

  it('stands higher over water', () => {
    expect(bridgeClearance(1, false)).toBe(5.5)
    expect(bridgeClearance(1, true)).toBe(9)
    expect(bridgeClearance(2, false)).toBe(11)
    expect(bridgeClearance(0, false)).toBe(5.5)
  })

  it('gives a railway its deck, wider for two tracks, and the big roads their thickness and parapets', () => {
    expect(railHalfWidth()).toBe(2.4)
    expect(railHalfWidth(2)).toBe(3.2)
    const strip = deckStrip([[0, 0], [50, 0]], railHalfWidth())
    expect(strip).toHaveLength(6)
    const ys = strip.map(([, y]) => y)
    expect(Math.max(...ys) - Math.min(...ys)).toBeCloseTo(4.8)
    expect(deckThickness('motorway')).toBe(1.8)
    expect(deckThickness('rail')).toBe(1.8)
    expect(deckThickness('residential')).toBe(1)
    expect(solidParapet('trunk')).toBe(true)
    expect(solidParapet('footway')).toBe(false)
  })

  it('spans a bridge across the gap between its decks, but no further than its outer edges', () => {
    // Two carriageways 10 m wide along x, a 4 m median between them, and a third deck 15 m off.
    const north = deckOf([[[0, 7], [100, 7], [100, 17], [0, 17]]], 'primary')
    const south = deckOf([[[0, -7], [100, -7], [100, 3], [0, 3]]], 'primary')
    const far = deckOf([[[0, 32], [100, 32], [100, 40], [0, 40]]], 'primary')
    const span = spanAcross(50, 12, 0, 1, [north, south, far])!
    expect(span[0]).toBeCloseTo(-19, 0)
    expect(span[1]).toBeCloseTo(5, 0)
    // Off its deck by a little, the line in the tiles still finds it; far off, it finds none.
    expect(spanAcross(50, 18, 0, 1, [north])).not.toBeNull()
    expect(spanAcross(50, 30, 0, 1, [north])).toBeNull()
  })

  it('keeps piers off the roads and railways under a bridge, moving or dropping them', () => {
    expect(underHalfWidth('primary', '9')).toBe(4.5)
    expect(underHalfWidth('secondary', undefined, 2)).toBe(4)
    expect(underHalfWidth('rail')).toBe(railHalfWidth())
    expect(underHalfWidth('motorway')).toBeGreaterThan(underHalfWidth('residential'))
    // A bridge along x; a road 8 m wide crosses under it at x = 86, square to it.
    const road = { points: [[86, -50], [86, 50]], half: 4 }
    const footing = (s: number) => pierClear([s, -5], [s, 5], 1.1, [road])
    expect(footing(86)).toBe(false)
    expect(footing(81)).toBe(false)
    expect(footing(92)).toBe(true)
    const stations = pierStations(200, 30)
    const placed = placePiers(stations, footing, 12)
    expect(placed).toHaveLength(stations.length)
    for (const s of placed) expect(Math.abs(s - 86)).toBeGreaterThanOrEqual(4 + 1.1 + 0.5)
    // The one over the road moved off it, to the nearest free place; the others stayed.
    expect(stations[2]).toBeCloseTo(85.7, 1)
    expect(placed).toEqual([...stations.slice(0, 2), stations[2] - 6, ...stations.slice(3)])
    // A road too wide to step off within reach: the pier is left out.
    expect(placePiers([86], (s) => pierClear([s, -5], [s, 5], 1.1, [{ ...road, half: 30 }]), 12)).toEqual([])
    // Nor do two piers end up within 3 m of each other.
    expect(placePiers([10, 11], () => true, 5)).toEqual([10, 13])
  })

  it('stands one pier on the median of a short bridge over a motorway, and none where there is no room', () => {
    // A bridge 55 m long along x over two carriageways 11 m wide, square to it, a 5 m median between them.
    const roads = [27.5 - 8, 27.5 + 8].map((x) => ({ points: [[x, -50], [x, 50]], half: 5.5 }))
    expect(pierStations(55, 45)).toEqual([])
    const plan = pierPlan(55, 45, true)
    expect(plan.stations).toEqual([27.5])
    const footing = (s: number) => s >= 6 && s <= 49 && pierClear([s, -5], [s, 5], 1.1, roads)
    const placed = placePiers(plan.stations, footing, plan.shift)
    expect(placed).toHaveLength(1)
    expect(placed[0]).toBeGreaterThan(25)
    expect(placed[0]).toBeLessThan(30)
    // Without the median, nowhere to stand; nor does a bridge over nothing ask for one.
    const wide = [{ points: [[27.5, -50], [27.5, 50]], half: 22 }]
    expect(placePiers(plan.stations, (s) => s >= 6 && s <= 49 && pierClear([s, -5], [s, 5], 1.1, wide), plan.shift)).toEqual([])
    expect(pierPlan(55, 45, false).stations).toEqual([])
  })

  it('counts a road under a bridge whose points all lie outside the view', () => {
    // A straight road in the tiles, one segment 2 km long, its ends far off a view 400 m across.
    const road = [[-1000, 0], [1000, 0]]
    const view = [-200, -200, 200, 200]
    expect(road.some(([x, y]) => x >= view[0] && x <= view[2] && y >= view[1] && y <= view[3])).toBe(false)
    expect(boxesMeet(boxOf(road), view)).toBe(true)
    // And under a bridge across it there, within reach of the bridge's box.
    expect(boxesMeet(boxOf(road), boxOf([[50, -30], [50, 30]]), 25)).toBe(true)
    expect(boxesMeet(boxOf([[-1000, 300], [1000, 300]]), view)).toBe(false)
  })

  it('finds a deck by its rows of edges as by its whole outline', () => {
    // A ring-shaped deck 40 m across with a hole: the point in the hole is off it.
    const ring = deckOf([[[0, 0], [40, 0], [40, 40], [0, 40], [0, 0]], [[10, 10], [30, 10], [30, 30], [10, 30], [10, 10]]], 'primary')
    for (const [x, y, on] of [[5, 5, true], [20, 20, false], [35, 39.9, true], [20, 0, true], [41, 20, false]] as const) expect(deckAt(x, y, [ring]) !== null).toBe(on)
  })

  it('finds the decks by their squares as deckAt does over them all', () => {
    // Strips of deck criss-crossing 300 m, some across many squares, some at negative coordinates.
    const decks = Array.from({ length: 40 }, (_, k) => {
      const [x, y, a] = [((k * 37) % 300) - 150, ((k * 53) % 300) - 150, k * 0.7]
      const [dx, dy, nx, ny] = [Math.cos(a) * 60, Math.sin(a) * 60, -Math.sin(a) * 4, Math.cos(a) * 4]
      return deckOf([[[x - nx, y - ny], [x + dx - nx, y + dy - ny], [x + dx + nx, y + dy + ny], [x + nx, y + ny]]], 'primary')
    })
    const on = onDecks(decks)
    let hits = 0
    for (let x = -200; x <= 200; x += 3.1) {
      for (let y = -200; y <= 200; y += 2.9) {
        expect(on(x, y)).toBe(deckAt(x, y, decks) !== null)
        if (on(x, y)) hits++
      }
    }
    expect(hits).toBeGreaterThan(100)
    expect(onDecks([])(0, 0)).toBe(false)
  })

  it('leaves out a short footbridge piece lying on the bank, not one over water or a road', () => {
    // A road bridge's pavement carried 6 m on off its end onto the bank, beside steps it meets there.
    const stub = [[0, 0], [3, 2], [0, 5]]
    const steps = { points: [[-2, 1], [4, 1]], layer: 0, path: true }
    expect(onGround(stub, 1, [], [], [steps])).toBe(true)
    // Over water, across a waterway, or over a road below: a real footbridge.
    expect(onGround(stub, 1, [[[[-5, -5], [5, -5], [5, 5], [-5, 5]]]], [], [])).toBe(false)
    expect(onGround(stub, 1, [], [[[-2, 1], [4, 1]]], [])).toBe(false)
    expect(onGround(stub, 1, [], [], [{ ...steps, path: false }])).toBe(false)
    // A road on its own level is not under it, and a long one is not a stub.
    expect(onGround(stub, 1, [], [], [{ ...steps, layer: 1, path: false }])).toBe(true)
    expect(onGround([[0, 0], [30, 0]], 1, [], [], [])).toBe(false)
  })

  it('tells nothing of the streets before there are any', () => {
    const heard: unknown[] = []
    const stop = onStreetsTiles((features) => heard.push(features))
    expect(heard).toEqual([])
    stop()
  })
})

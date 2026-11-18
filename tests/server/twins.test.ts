import { describe, expect, it } from 'vitest'
import { inStepState, withoutTwins } from '../../server/transit/twins'

/** A bus of route 3 this many metres east of Rīga's centre. */
function bus(id: string, east: number, extra: { route?: string; mode?: string; trk?: number; spd?: number; ts?: number; scheduled?: boolean; vehicle?: string } = {}) {
  return {
    id,
    lon: 24.1 + east / (111_320 * Math.cos((56.95 * Math.PI) / 180)),
    lat: 56.95,
    ts: extra.ts ?? 1000,
    trk: extra.trk,
    spd: extra.spd,
    label: '3',
    props: { mode: extra.mode ?? 'bus', route: extra.route ?? 'riga-3', scheduled: extra.scheduled, vehicle: extra.vehicle ?? null },
  }
}

describe('twin vehicles', () => {
  it('makes one of one bus read from two files, under one fleet number, the one heard from last', () => {
    const kept = withoutTwins([bus('a', 0, { ts: 1000, vehicle: '79.280' }), bus('b', 12, { ts: 2000, vehicle: '79280' })])
    expect(kept.map((v) => v.id)).toEqual(['b'])
  })

  it('keeps a live bus over its timetable stand-in', () => {
    const kept = withoutTwins([bus('live', 0, { ts: 1000 }), bus('timetable', 20, { ts: 5000, scheduled: true })])
    expect(kept.map((v) => v.id)).toEqual(['live'])
  })

  it('leaves two of one number on different routes, or of different kinds, alone', () => {
    expect(withoutTwins([bus('a', 0, { vehicle: '1' }), bus('b', 5, { route: 'riga-3-night', vehicle: '1' })])).toHaveLength(2)
    expect(withoutTwins([bus('a', 0, { vehicle: '1' }), bus('b', 5, { mode: 'trolleybus', vehicle: '1' })])).toHaveLength(2)
  })

  it('leaves two passing each other the other way alone', () => {
    expect(withoutTwins([bus('a', 0, { trk: 90, spd: 30, vehicle: '1' }), bus('b', 10, { trk: 270, spd: 30, vehicle: '1' })])).toHaveLength(2)
  })

  it('drops a stand-in for a trip a live vehicle runs, however far off its timetable it is', () => {
    const live = { ...bus('estonia:20445', 0), props: { mode: 'bus', route: 'riga-3', trip: 'TALV-1516' } }
    const planned = { ...bus('narva:s1', 250, { scheduled: true }), props: { mode: 'bus', route: 'riga-3', trip: 'TALV-1516', scheduled: true } }
    const other = { ...bus('narva:s2', 260, { scheduled: true }), props: { mode: 'bus', route: 'riga-3', trip: 'TALV-1530', scheduled: true } }
    expect(withoutTwins([live, planned, other]).map((v) => v.id)).toEqual(['estonia:20445', 'narva:s2'])
  })

  it('keeps two live buses of one route bunched at a stop two: other fleet numbers, or none', () => {
    expect(withoutTwins([bus('a', 0, { vehicle: '17540' }), bus('b', 15, { vehicle: '17791' })])).toHaveLength(2)
    expect(withoutTwins([bus('a', 0), bus('b', 15)])).toHaveLength(2)
  })

  it("drops a route-less bus of one network that keeps in step with another network's, fix after fix", () => {
    // Ridango's Läänemaa bus on route 15, and the same bus again under Harju County's feed, by plate, with no route.
    const at = (ts: number, east: number) => [
      { ...bus('estonia:36868', east, { route: '15', trk: 44, spd: 19, ts }), props: { mode: 'bus', network: 'Läänemaa', route: '15', vehicle: '36868' } },
      { ...bus('harjumaa:661BXT', east + 3, { trk: 44, spd: 18.6, ts }), props: { mode: 'bus', network: 'Harju County', route: null, vehicle: '661BXT' } },
    ]
    const inStep = inStepState()
    expect(withoutTwins(at(1000, 0), inStep)).toHaveLength(2)
    // The same fix again (the list is read every 15 s, the feed every 2): not one more in step.
    expect(withoutTwins(at(1000, 0), inStep)).toHaveLength(2)
    expect(withoutTwins(at(16_000, 280), inStep)).toHaveLength(2)
    expect(withoutTwins(at(31_000, 560), inStep).map((v) => v.id)).toEqual(['estonia:36868'])
    // Standing at a stop together, still one.
    const standing = at(46_000, 560).map((v) => ({ ...v, spd: 0 }))
    expect(withoutTwins(standing, inStep)).toHaveLength(1)
    // Its fixes 10 s behind the other's, 190 m back along the way both go: still in step.
    const lagging = inStepState()
    const behind = (ts: number, east: number) => at(ts, east).map((v, i) => (i ? { ...bus('harjumaa:661BXT', east - 190, { trk: 90, spd: 19, ts: ts - 10_000 }), props: v.props } : { ...v, trk: 90 }))
    for (const [ts, east] of [[11_000, 0], [26_000, 285]]) expect(withoutTwins(behind(ts, east), lagging)).toHaveLength(2)
    expect(withoutTwins(behind(41_000, 570), lagging)).toHaveLength(1)
    // Parted: two again.
    expect(withoutTwins(at(61_000, 560).map((v, i) => (i ? { ...v, lon: v.lon + 0.005 } : v)), inStep)).toHaveLength(2)
  })

  it('keeps a route-less bus beside another two: of its own network, the other way, or for one fix only', () => {
    const pair = (network: string, trk: number, ts: number) => [
      { ...bus('a', 0, { route: '15', trk: 44, spd: 19, ts }), props: { mode: 'bus', network: 'Läänemaa', route: '15' } },
      { ...bus('b', 3, { trk, spd: 19, ts }), props: { mode: 'bus', network, route: null } },
    ]
    for (const [network, trk] of [['Läänemaa', 44], ['Harju County', 224]] as const) {
      const inStep = inStepState()
      for (const ts of [1000, 16_000, 31_000, 46_000]) expect(withoutTwins(pair(network, trk, ts), inStep)).toHaveLength(2)
    }
    expect(withoutTwins(pair('Harju County', 44, 1000))).toHaveLength(2)
  })

  it('leaves two of a route far enough apart alone', () => {
    expect(withoutTwins([bus('a', 0, { vehicle: '1' }), bus('b', 60, { vehicle: '1' })])).toHaveLength(2)
  })
})

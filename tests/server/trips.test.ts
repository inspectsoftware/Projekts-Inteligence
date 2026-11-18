import { describe, expect, it } from 'vitest'
import { indexGtfs, seconds, withoutStopKinks } from '../../server/transit/gtfs'
import { answerFor, balticDay, findTrip, pathAlong, snapToRoute, trailOn, trailStart } from '../../server/transit/match'

// One bus line through three stops eastwards along 54.68° N in Vilnius, every half hour, on weekdays.
const files = new Map([
  ['stops.txt', 'stop_id,stop_name,stop_lat,stop_lon\nA,Stotis,54.68,25.27\nB,"Rotušė, centras",54.68,25.28\nC,Antakalnis,54.68,25.29\n'],
  ['routes.txt', 'route_id,route_short_name,route_long_name,route_type\nb4,4,Stotis–Antakalnis,3\nt4,4,Trolleybus four,800\n'],
  ['calendar.txt', 'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nwd,1,1,1,1,1,0,0,20260101,20271231\n'],
  ['calendar_dates.txt', 'service_id,date,exception_type\nwd,20261110,2\n'],
  ['trips.txt', 'route_id,service_id,trip_id,trip_headsign,shape_id\nb4,wd,T1000,Antakalnis,east\nb4,wd,T1030,Antakalnis,east\nt4,wd,TR1000,Elsewhere,\n'],
  // The line the buses follow, its points out of order on purpose.
  ['shapes.txt', 'shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\neast,54.68,25.29,3\neast,54.68,25.27,1\neast,54.68,25.28,2\n'],
  [
    'stop_times.txt',
    // Out of order on purpose: the index sorts by stop_sequence.
    'trip_id,arrival_time,departure_time,stop_id,stop_sequence\nT1000,10:10:00,10:10:00,C,3\nT1000,10:00:00,10:00:00,A,1\nT1000,10:05:00,10:05:00,B,2\n' +
      'T1030,10:30:00,10:30:00,A,1\nT1030,10:35:00,10:35:00,B,2\nT1030,10:40:00,10:40:00,C,3\n' +
      'TR1000,10:00:00,10:00:00,A,1\nTR1000,10:10:00,10:10:00,C,2\n',
  ],
])
const index = indexGtfs(files)
/** Monday 9 November 2026, local (EET, UTC+2) time. */
const at = (time: string) => Date.UTC(2026, 10, 9) + (seconds(time) - 2 * 3600) * 1000

describe('timetable trips', () => {
  it('reads stops, quoted names and trips in stop order', () => {
    expect(index.stops[1].name).toBe('Rotušė, centras')
    expect(Array.from(index.trips[0].times)).toEqual([36_000, 36_300, 36_600])
    expect(index.tripsByRoute.get('4')).toHaveLength(3)
  })

  it('knows the Baltic day and second, across a change of date', () => {
    expect(balticDay(at('10:05:00'))).toMatchObject({ date: 20261109, weekday: 0, second: 36_300 })
  })

  it('finds a bus by route and place, and tells it from the trolleybus of the same number', () => {
    const fix = { lon: 25.285, lat: 54.68, route: '4', mode: 'bus' }
    expect(findTrip(index, fix, at('10:07:30'))?.trip.id).toBe('T1000')
    expect(findTrip(index, { ...fix, mode: 'trolleybus' }, at('10:07:30'))?.trip.id).toBe('TR1000')
    // The next one along, by the minute it set out.
    expect(findTrip(index, { ...fix, start: 630 }, at('10:37:30'))?.trip.id).toBe('T1030')
    // A minute no trip set out at (Rīga's feed gives such): by its line and time alone, for putting it on
    // its line; never for its card, which would show another trip's stops and times.
    expect(findTrip(index, { ...fix, start: 615 }, at('10:07:30'), true)?.trip.id).toBe('T1000')
    expect(findTrip(index, { ...fix, start: 615 }, at('10:07:30'))).toBeNull()
    expect(answerFor(index, { ...fix, start: 615 }, at('10:07:30'))).toBeNull()
    // Tuesday the 10th is taken out of the calendar; and nothing fits a bus kilometres away.
    expect(findTrip(index, fix, at('10:07:30') + 86_400_000)).toBeNull()
    expect(findTrip(index, { ...fix, lat: 54.75 }, at('10:07:30'))).toBeNull()
  })

  it('says which stops are passed and how late the bus is', () => {
    // Half way from B to C at 10:09:30, due there at 10:07:30: two minutes late.
    const answer = answerFor(index, { lon: 25.285, lat: 54.68, route: '4', mode: 'bus' }, at('10:09:30'))
    expect(answer).toMatchObject({ route: '4', headsign: 'Antakalnis', next: 2, delay: 120 })
    expect(answer?.stops.map((stop) => stop.at)).toEqual([at('10:00:00'), at('10:05:00'), at('10:10:00')])
    expect(answer?.shape[0]).toEqual([25.27, 54.68])
  })

  it('takes a trip by its id when the feed gives one', () => {
    const answer = answerFor(index, { lon: 25.27, lat: 54.68, route: null, mode: 'bus', trip: 'T1030' }, at('10:29:00'))
    expect(answer).toMatchObject({ next: 0 })
    expect(answer?.stops[0].at).toBe(at('10:30:00'))
  })
})

describe('vehicles on their routes', () => {
  it('puts a bus that the GPS has off the street back on its line, heading the way the line runs', () => {
    // About 30 m north of the line, between B and C, at 10:07:30.
    const snapped = snapToRoute(index, { lon: 25.285, lat: 54.68027, route: '4', mode: 'bus' }, at('10:07:30'))
    expect(snapped).toMatchObject({ lon: 25.285, lat: 54.68, trk: 90 })
    // Half way along the second of two 643 m stretches.
    expect(snapped?.along).toBeCloseTo(965, -1)
    // Its next stop, C, at the end of the line: where carrying it on along its route has to end.
    expect(snapped?.nextStop).toBeCloseTo(1287, -1)
  })

  it('is not put on a line that runs only against the way it is going', () => {
    // Heading west on an eastbound line: the trip back, or the far side of the street.
    expect(snapToRoute(index, { lon: 25.285, lat: 54.68027, route: '4', mode: 'bus', trk: 270 }, at('10:07:30'))).toBeNull()
    expect(snapToRoute(index, { lon: 25.285, lat: 54.68027, route: '4', mode: 'bus', trk: 80 }, at('10:07:30'))).not.toBeNull()
  })

  it('leaves a bus well off its line, and one with no trip, where it said it was', () => {
    expect(snapToRoute(index, { lon: 25.285, lat: 54.681, route: '4', mode: 'bus' }, at('10:07:30'))).toBeNull()
    expect(snapToRoute(index, { lon: 25.285, lat: 54.68, route: '99', mode: 'bus' }, at('10:07:30'))).toBeNull()
  })
})

describe('the way a vehicle went', () => {
  // An L: 643 m east along 54.68° N, then about 555 m north.
  const shape = Float64Array.from([25.27, 54.68, 25.28, 54.68, 25.28, 54.685])

  it('follows the line round its bend between two distances along it', () => {
    const path = pathAlong(shape, 320, 900)
    expect(path).toHaveLength(3)
    expect(path[0][0]).toBeCloseTo(25.275, 4)
    expect(path[1]).toEqual([25.28, 54.68])
    expect(path[2][0]).toBeCloseTo(25.28, 6)
    expect(path[2][1]).toBeGreaterThan(54.682)
  })

  it('is a single straight piece when both ends lie on one stretch', () => {
    expect(pathAlong(shape, 100, 300)).toHaveLength(2)
  })

  it('reaches back a few fixes, so a map that missed the one it moved in still follows the line', () => {
    let trail = trailOn([], 100, 0)
    trail = trailOn(trail, 100, 2000)
    trail = trailOn(trail, 300, 6000)
    trail = trailOn(trail, 500, 12_000)
    // Moved twice lately: from where it was two fixes back.
    expect(trailStart(trail, 12_000)).toBe(100)
    // Standing there a while: the same way, every refresh, until it moves again.
    expect(trailStart(trailOn(trail, 500, 20_000), 20_000)).toBe(100)
    // Half a minute on, only from the fix before its latest.
    expect(trailStart(trail, 40_000)).toBe(300)
    // Never more than a few fixes back.
    for (const [along, now] of [[600, 13_000], [700, 14_000], [800, 15_000]]) trail = trailOn(trail, along, now)
    expect(trail).toHaveLength(4)
    expect(trailStart(trail, 15_000)).toBe(500)
  })
})

describe('route lines', () => {
  it('lose the jog the operator drew to each stop on the pavement, and keep their real bends', () => {
    // Along 54.68° N, through a stop 12 m to the north, then a real corner north.
    const line = Float64Array.from([25.27, 54.68, 25.275, 54.68011, 25.28, 54.68, 25.28, 54.685])
    const kept = withoutStopKinks(line, [{ lon: 25.275, lat: 54.68011 }])
    expect(Array.from(kept)).toEqual([25.27, 54.68, 25.28, 54.68, 25.28, 54.685])
    // A stop the line passes straight through stays a vertex; so does any vertex with no stop on it.
    const straight = Float64Array.from([25.27, 54.68, 25.275, 54.68, 25.28, 54.68])
    expect(withoutStopKinks(straight, [{ lon: 25.275, lat: 54.68 }])).toHaveLength(6)
    expect(withoutStopKinks(line, [])).toHaveLength(8)
  })
})

describe('a vehicle off its timetable, in its lane all the same', () => {
  it("is put on its route's line nearby, its way, once the line is in its lanes", async () => {
    const { onRouteNear } = await import('../../server/transit/match')
    const lanes = indexGtfs(files)
    // Off its line until the line is put in its lanes (streets.ts).
    expect(onRouteNear(lanes, '4', 'bus', 25.285, 54.68012, 90)).toBeNull()
    lanes.onStreets = lanes.shapes.map(() => true)
    // 13 m north of the line, heading east as it runs: on it.
    const near = onRouteNear(lanes, '4', 'bus', 25.285, 54.68012, 90)
    expect(near?.lat).toBeCloseTo(54.68, 6)
    expect(near?.lon).toBeCloseTo(25.285, 6)
    expect(near?.trk).toBe(90)
    // Which line, and how far along it: for the way between two such fixes.
    expect(lanes.shapes[near!.shape]).toBeDefined()
    expect(near!.along).toBeGreaterThanOrEqual(0)
    // Heading west, against the line: it is not this line's lane.
    expect(onRouteNear(lanes, '4', 'bus', 25.285, 54.68012, 270)).toBeNull()
    // 55 m off: not on it.
    expect(onRouteNear(lanes, '4', 'bus', 25.285, 54.6805, 90)).toBeNull()
  })

  it('with no route, is put on the nearest line of its own kind: a bus on a bus line, never on tram tracks', async () => {
    const { onRouteNear } = await import('../../server/transit/match')
    const lanes = indexGtfs(files)
    lanes.onStreets = lanes.shapes.map(() => true)
    const bus = onRouteNear(lanes, null, 'bus', 25.285, 54.6805, undefined, 80)
    expect(bus?.lat).toBeCloseTo(54.68, 6)
    // Nothing for trams runs here.
    expect(onRouteNear(lanes, null, 'tram', 25.285, 54.6805, undefined, 80)).toBeNull()
    // Too far from any line: left where it is.
    expect(onRouteNear(lanes, null, 'bus', 25.285, 54.69, undefined, 80)).toBeNull()
  })
})

describe('a vehicle driving well off any line its way', () => {
  it('is put on the nearest line all the same, still turned its own way, not left on the grass (trolleybus 3 out of the Art Academy yard)', async () => {
    const { onRoutes } = await import('../../server/feeds/transit')
    const lanes = indexGtfs(files)
    lanes.onStreets = lanes.shapes.map(() => true)
    // 55 m north of the eastbound line, driving west: no line runs its way, and no road is known near.
    const vehicle = { id: 'transit:test:1', kind: 'transit' as const, lon: 25.285, lat: 54.6805, trk: 270, spd: 8, ts: 0, flags: 0, props: { network: 'Test', mode: 'bus' as const, route: '4', vehicle: null } }
    onRoutes(lanes, [vehicle])
    expect(vehicle.lat).toBeCloseTo(54.68, 6)
    expect(vehicle.trk).toBe(270)
    expect(vehicle.props).toMatchObject({ lane: true })
  })
})

describe("a trolleybus where the timetable has none", () => {
  it('is matched as the bus it is, but not where the town has trolleybuses of its own', async () => {
    const { modeIn } = await import('../../server/transit/match')
    // This timetable has a trolleybus route (t4): a trolleybus stays one.
    expect(modeIn(indexGtfs(files), 'trolleybus')).toBe('trolleybus')
    // Without it (Tallinn since 2023): a bus.
    const busesOnly = new Map(files)
    busesOnly.set('routes.txt', 'route_id,route_short_name,route_long_name,route_type\nb4,4,Stotis–Antakalnis,3\n')
    busesOnly.set('trips.txt', 'route_id,service_id,trip_id,trip_headsign,shape_id\nb4,wd,T1000,Antakalnis,east\n')
    expect(modeIn(indexGtfs(busesOnly), 'trolleybus')).toBe('bus')
    expect(modeIn(indexGtfs(busesOnly), 'tram')).toBe('tram')
  })
})

describe('a bus of a network with no timetable here', () => {
  it('is put on the middle of the nearest road it drives on, and told how far along it', async () => {
    const { nearestRoad } = await import('../../server/transit/onRoad')
    // A road east along 57° N, and a bus 8 m north of it, on its verge.
    const road = Float64Array.from([24, 57, 24.01, 57])
    const on = nearestRoad([road], 24.005, 57.00007)
    expect(on?.lat).toBeCloseTo(57, 6)
    expect(on?.lon).toBeCloseTo(24.005, 6)
    expect(on?.road).toBe(road)
    expect(on?.along).toBeGreaterThan(300)
    // Far from any road it knows: left where it is.
    expect(nearestRoad([road], 24.005, 57.001)).toBeNull()
  })
})

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { normaliseGpsTxt, normalisePieturasCsv } from '../../shared/adapters/transit'
import { trainCountry, trainShown } from '../../shared/transitPick'
import { NETWORKS } from '../../server/feeds/transit'
import { indexGtfs, seconds } from '../../server/transit/gtfs'
import { modeIn } from '../../server/transit/match'
import { scheduledTrains, scheduledVehicles } from '../../server/transit/scheduled'

const NOW = Date.UTC(2026, 10, 18, 17, 50)
const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8')

/** Monday 9 November 2026, local (EET, UTC+2) time. */
const at = (time: string) => Date.UTC(2026, 10, 9) + (seconds(time) - 2 * 3600) * 1000

/** One line east along 55.71° N in Klaipėda, on weekdays, under route `short` of type `type`, its id and page `id` and `url`. */
const oneLine = (routes: string, stops = 'A,Klaipėda,55.71,21.13\nB,Melnragė,55.71,21.14\n') =>
  indexGtfs(
    new Map([
      ['stops.txt', `stop_id,stop_name,stop_lat,stop_lon\n${stops}`],
      ['routes.txt', `route_id,route_short_name,route_long_name,route_type,route_url\n${routes}`],
      ['calendar.txt', 'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nwd,1,1,1,1,1,0,0,20260101,20271231\n'],
      ['trips.txt', 'route_id,service_id,trip_id,trip_headsign,shape_id\nr1,wd,T1,B,east\n'],
      ['shapes.txt', 'shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\neast,55.71,21.13,1\neast,55.71,21.14,2\n'],
      ['stop_times.txt', 'trip_id,arrival_time,departure_time,stop_id,stop_sequence\nT1,10:00:00,10:00:00,A,1\nT1,10:10:00,10:10:00,B,2\n'],
    ]),
  )

describe('minibuses', () => {
  // As stops.lt's Klaipėda and Šiauliai timetables have them: route type 3, a minibus by its page or its id.
  const klaipeda = oneLine(
    'r1,M6,Mogiliovo g. - Melnragė,3,https://www.stops.lt/klaipeda/index.html#minibus\n' +
      'r2,6,Centras - Melnragė,3,https://www.stops.lt/klaipeda/index.html#bus\n' +
      'siauliai_minibus_P1,P1,Zoknių žiedo st. - Oro uosto žiedo st.,3,\n',
  )

  it('are the vehicles on routes their timetable calls minibus routes, whatever the feed calls them', () => {
    expect(modeIn(klaipeda, 'bus', 'M6')).toBe('minibus')
    expect(modeIn(klaipeda, 'bus', 'p1')).toBe('minibus')
    expect(modeIn(klaipeda, 'bus', '6')).toBe('bus')
    expect(modeIn(klaipeda, 'bus', null)).toBe('bus')
    // Never a trolleybus or tram.
    expect(modeIn(klaipeda, 'tram', 'M6')).toBe('tram')
  })

  it('are minibuses where only the timetable says where they are, too', () => {
    const [vehicle] = scheduledVehicles(klaipeda, { id: 'klaipeda', name: 'Klaipėda' }, at('10:05:00'))
    expect(vehicle.props).toMatchObject({ route: 'M6', mode: 'minibus', scheduled: true })
  })
})

describe('more Lithuanian buses', () => {
  it('reads BBus’s file at stops.lt, plates and all', () => {
    const bbus = NETWORKS.find((network) => network.id === 'bbus')!
    expect(bbus.url).toBe('https://www.stops.lt/LVA/gps.txt')
    const vehicles = normaliseGpsTxt(fixture('transit.bbus.txt'), bbus, NOW)
    expect(vehicles).toHaveLength(4)
    expect(vehicles[0]).toMatchObject({ id: 'transit:bbus:M1165', lon: 21.083603, lat: 55.939491, trk: 182, props: { network: 'BBus', mode: 'bus', route: '3', vehicle: 'M1165' } })
    // Without the operator's mark, as the timetable has it too.
    expect(vehicles[2]).toMatchObject({ label: '787', props: { route: '787' } })
    expect(normaliseGpsTxt('2,PNV_412,24360767,55761253,0,308,M1200,', bbus, NOW)[0].props.route).toBe('412')
    const timetable = oneLine('palanga_bus_3_VLP,"3_VLP",Palanga - Šventoji,3,\n')
    expect(timetable.routes[0].short).toBe(vehicles[0].props.route)
  })

  it('reads Kaunas district and Birštonas out of pieturas.lv’s list', () => {
    const ts = Math.round(NOW / 1000)
    const text = [
      'id,lat,lon,bearing,speed,type,route_id,route_short_name,route_long_name,route_color,route_text_color,trip_id,headsign,displayed_icon,icons,accessible,make_model,ts,block_trips,label,carriages',
      `kaunor-gtfsrt_972,54.92616653442383,24.09203338623047,186,28,Bus,kaunor-14_25457,M-156,,,,kaunor-14_38301-20261116,,,,,,${ts},,972,`,
      `birstonosav_2361,54.886356353759766,23.93022346496582,46,32,Bus,birstonosav-58_25541,M-152,,,,,,,,,,${ts},,2361,`,
    ].join('\n')
    expect(normalisePieturasCsv(text, NOW)).toMatchObject([
      { id: 'transit:kaunas-district:972', lon: 24.092033, lat: 54.926167, props: { network: 'Kaunas district', mode: 'bus', route: 'M-156', vehicle: '972' } },
      { id: 'transit:birstonas:2361', props: { network: 'Birštonas', route: 'M-152' } },
    ])
  })

  it('reads each of their buses once, not again as an intercity one', () => {
    const ts = Math.round(NOW / 1000)
    const text = [
      'id,lat,lon,bearing,speed,type,route_id,route_short_name,route_long_name,route_color,route_text_color,trip_id,headsign,displayed_icon,icons,accessible,make_model,ts,block_trips,label,carriages',
      `ltsar_2686,54.924774169921875,23.964698791503906,61,0,Bus,kaunor-14_25437,M-150,,,,,,,,,,${ts},,2686,`,
      `kaunor-gtfsrt_944,54.924774169921875,23.96470069885254,62,0,Bus,kaunor-14_25437,M-150,,,,,,,,,,${ts},,944,`,
      `ltsar_2340,54.638382,23.9448,249,,Bus,birstonosav-58_25541,M-152,,,,,,,,,,${ts},,2340,`,
      `ltsar_2343,55.009291,24.152792,232,,Bus,ltsar-2_1034,M-336,,,,,,,,,,${ts},,2343,`,
      // The same bus as kaunor-gtfsrt_944 with no route, 300 m on; and one with none far from any.
      `ltsar_2700,54.9265,23.9682,61,30,Bus,,,,,,,,,,,,${ts},,2700,`,
      `ltsar_2701,55.3,23.5,61,30,Bus,,,,,,,,,,,,${ts},,2701,`,
    ].join('\n')
    expect(normalisePieturasCsv(text, NOW).map((vehicle) => vehicle.id)).toEqual(['transit:kaunas-district:944', 'transit:lt-intercity:2343', 'transit:lt-intercity:2701'])
  })
})

describe('Lithuanian trains by the timetable', () => {
  // A train from Vilnius to Kaunas, as LTG Link's timetable has its stations (route type 2).
  const ltg = oneLine('r1,18,,2,\n', 'A,Vilnius,54.67,25.28\nB,Kaunas,54.67,25.38\n')
  // The line runs where the stops do.
  ltg.shapes[0] = new Float64Array([25.28, 54.67, 25.38, 54.67])

  it('are where the timetable has them, from first station to last, marked as not GPS, and Lithuania’s', () => {
    const [train, ...rest] = scheduledTrains(ltg, 'ltg', at('10:05:00'), [])
    expect(rest).toEqual([])
    expect(train).toMatchObject({ kind: 'train', label: '18', props: { number: '18', route: 'Vilnius – Kaunas', destination: 'Kaunas', gps: false, operator: 'ltg', trip: 'T1' } })
    expect(train.id).toMatch(/^train:ltgs[0-9a-z]+$/)
    expect(train.lon).toBeCloseTo(25.33, 3)
    expect(trainCountry(train)).toBe('LT')
    expect(trainShown(train, ['LT'])).toBe(true)
    expect(trainShown(train, ['LV', 'EE'])).toBe(false)
    // The Vilnius–Rīga train, past the border towards Jelgava: Latvia's.
    expect(trainCountry({ ...train, lat: 56.6 })).toBe('LV')
  })

  it('leave a train to the live one beside it, and are not drawn in Poland', () => {
    expect(scheduledTrains(ltg, 'ltg', at('10:05:00'), [{ lon: 25.331, lat: 54.671 }])).toEqual([])
    const warsaw = oneLine('r1,31,,102,\n', 'A,Warszawa,52.23,21.0\nB,Białystok,53.13,23.15\n')
    warsaw.shapes[0] = new Float64Array([21.0, 52.23, 23.15, 53.13])
    expect(scheduledTrains(warsaw, 'ltg', at('10:05:00'), [])).toEqual([])
  })
})

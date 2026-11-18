import { describe, expect, it, vi } from 'vitest'
import type { NewsSource, RawNews } from '../../shared/adapters/news'
import { normaliseGpsFull, normaliseGpsTxt, normalisePieturasCsv, normaliseRigaGps } from '../../shared/adapters/transit'
import { advisoryLevel } from '../../server/feeds/advisories'
import { candidateVersions } from '../../server/feeds/conflicts'
import { pickNotices } from '../../server/feeds/notices'
import { PlaceBusy, createPlaceLookup } from '../../server/http/place'
import { ViewBusy, cellOf, createViewAircraft } from '../../server/http/viewAircraft'
import { normaliseQuakes } from '../../server/feeds/quakes'
import { pickFires } from '../../server/feeds/weather'
import type { Fire } from '../../shared/adapters/fires'

const NOW = Date.parse('2026-10-08T12:00:00Z')

describe('travel advisories', () => {
  it('ranks a warning about a whole country over one about part of it', () => {
    expect(advisoryLevel([])).toBe(0)
    expect(advisoryLevel(['avoid_all_but_essential_travel_to_parts'])).toBe(1)
    expect(advisoryLevel(['avoid_all_travel_to_parts', 'avoid_all_but_essential_travel_to_parts'])).toBe(2)
    expect(advisoryLevel(['avoid_all_but_essential_travel_to_whole_country', 'avoid_all_travel_to_parts'])).toBe(3)
    expect(advisoryLevel(['avoid_all_travel_to_whole_country'])).toBe(4)
  })
})

describe('conflict events', () => {
  it('asks for the newest monthly release first, across a year’s end', () => {
    expect(candidateVersions(NOW)).toEqual(['26.0.9', '26.0.8', '26.0.7'])
    expect(candidateVersions(Date.parse('2027-01-15T00:00:00Z'))).toEqual(['26.0.12', '26.0.11', '26.0.10'])
  })
})

describe('public alerts', () => {
  const source = (patch: Partial<NewsSource> = {}): NewsSource => ({
    id: 't', url: 'https://t.example/rss', publisher: 'LSM', group: 't', lang: 'lv', country: 'LV', kind: 'media', weight: 0.9, ai: 'none', ...patch,
  })
  const story = (title: string, desc = ''): RawNews => ({ title, link: `https://t.example/${encodeURIComponent(title)}`, at: NOW, desc, foreign: false })

  it('picks appeals and warnings out of headlines, with who sent them', () => {
    const picked = pickNotices([
      { item: story('Policija meklē bezvēsts pazudušu pusaudzi'), source: source({ publisher: 'State Police', kind: 'official' }) },
      { item: story('Missing child found safe in Tartu'), source: source({ publisher: 'ERR', lang: 'en', country: 'EE' }) },
      { item: story('Rīgā izsludināta gaisa trauksme'), source: source() },
      // Somebody else's sirens, and a story that only mentions an evacuation further down.
      { item: story('Air raid sirens sound across Kyiv'), source: source({ publisher: 'Kyiv Independent', country: 'INT' }) },
      { item: story('Fuel prices rise again', 'Residents recalled the evacuation of 2019.'), source: source() },
    ])
    expect(picked.map((notice) => [notice.kind, notice.issuer, notice.official])).toEqual([
      ['missing', 'State Police', true],
      ['missing', 'ERR', false],
      ['emergency', 'LSM', false],
    ])
  })
})

describe('public transport positions', () => {
  it('reads Tallinn and Vilnius in the same file format', () => {
    const tallinn = normaliseGpsTxt('3,T1,24669040,59461320,,316,98,Z,88,Kopli', { id: 'tallinn', name: 'Tallinn' }, NOW)
    expect(tallinn).toMatchObject([{ id: 'transit:tallinn:98', lon: 24.66904, lat: 59.46132, trk: 316, props: { mode: 'tram', route: 'T1' } }])
    const vilnius = normaliseGpsTxt('1,2,25283620,54670325,15,58,1565,-1,45,', { id: 'vilnius', name: 'Vilnius' }, NOW)
    expect(vilnius).toMatchObject([{ props: { mode: 'trolleybus', route: '2', network: 'Vilnius' } }])
  })

  it("takes Panevėžys's fleet number a column later, and gives two buses under one number (Tauragė) an id each", () => {
    const panevezys = normaliseGpsTxt('2,15,24370178,55749550,26,172,,2186,', { id: 'panevezys', name: 'Panevėžys' }, NOW)
    expect(panevezys).toMatchObject([{ id: 'transit:panevezys:2186', props: { vehicle: '2186' } }])
    const taurage = normaliseGpsTxt('2,J2,22765364,55077320,38,258,14,\n2,S6,22202610,55486173,0,352,14,', { id: 'taurage', name: 'Tauragė' }, NOW)
    expect(taurage.map((vehicle) => vehicle.id)).toEqual(['transit:taurage:14-J2', 'transit:taurage:14-S6'])
    // The same ids whatever the order of the rows; the one left alone under it is the number itself.
    const swapped = normaliseGpsTxt('2,S6,22202610,55486173,0,352,14,\n2,J2,22765364,55077320,38,258,14,', { id: 'taurage', name: 'Tauragė' }, NOW)
    expect(swapped.map((vehicle) => vehicle.id)).toEqual(['transit:taurage:14-S6', 'transit:taurage:14-J2'])
    expect(normaliseGpsTxt('2,S6,22202610,55486173,0,352,14,', { id: 'taurage', name: 'Tauragė' }, NOW)[0].id).toBe('transit:taurage:14')
    // No number at all (Rēzekne): by its row on its route.
    expect(normaliseGpsTxt('2,15,27338208,56506758,0,18,,', { id: 'rezekne', name: 'Rēzekne' }, NOW)[0].id).toBe('transit:rezekne:2-15-1')
  })

  it('reads the gps_full.txt that Kaunas and Alytus publish, header row and all', () => {
    const text = [
      'Transportas,Marsrutas,Grafikas,MasinosNumeris,Ilguma,Platuma,Greitis,Azimutas,ReisoPradziaMinutemis,NuokrypisSekundemis,SekanciosStotelesNum,AtvykimoLaikasSekundemis,KryptiesPavadinimas,',
      'Troleibusai,2,2-01,105,23940015,54931407,52,94,787,0,505,49440,Islandijos pl.,',
      'Autobusai Druskininkai,1,600301501,60.735,24010202,54412781,0,236,901,0,56058,,',
      'Autobusai,7,7-03,,0,0,0,0,,,,,Garbage,',
    ].join('\n')
    const vehicles = normaliseGpsFull(text, { id: 'kaunas', name: 'Kaunas' }, NOW)
    expect(vehicles).toMatchObject([
      { id: 'transit:kaunas:105', lon: 23.940015, lat: 54.931407, trk: 94, props: { mode: 'trolleybus', route: '2', vehicle: '105' } },
      { props: { mode: 'bus', route: '1' } },
    ])
    expect(normaliseGpsFull('0', { id: 'alytus', name: 'Alytus' }, NOW)).toEqual([])
  })

  it('reads Rīga’s position file, with its fleet number and the minute its trip set out', () => {
    const text = '1,15,24213103,56897075,,58,L,16305,b1-b,898,0,\n3,7,24120947,56943215,,230,L,30612,a-b,,0,\n'
    expect(normaliseRigaGps(text, { id: 'riga', name: 'Rīga' }, NOW)).toMatchObject([
      { id: 'transit:riga:16305', lon: 24.213103, lat: 56.897075, trk: 58, props: { mode: 'trolleybus', route: '15', vehicle: '16305', start: 898 } },
      { id: 'transit:riga:30612', props: { mode: 'tram', route: '7', vehicle: '30612' } },
    ])
    expect(normaliseRigaGps(text, { id: 'riga', name: 'Rīga' }, NOW)[1].props.start).toBeUndefined()
  })

  it('reads the towns pieturas.lv gathers, and leaves out trains, the networks read at source and stale rows', () => {
    const at = Math.round(NOW / 1000)
    const text = [
      'id,lat,lon,bearing,speed,type,route_id,route_short_name,route_long_name,route_color,route_text_color,trip_id,headsign,displayed_icon,icons,accessible,make_model,ts,block_trips,label,carriages',
      `tartu-ridango_368TNS,58.3773,26.7281,53,36,Bus,ee-3ef8,2,"Lõunakeskus - Kannikese, Nõlvaku",de2c42,FFFFFF,ee-Talv_26/27-MoWeTh-3ef8-A-A--1805,Nõlvaku,,,,,${at},,368TNS,`,
      `jurmala-diais_138,56.961093,23.616944,,,Bus,js-5,5,Bulduri - Ķemeru stacija,E7232E,FFFFFF,,,,,,,${at},,138,`,
      `elron_E35,59.42,24.72,,,Train,ee-80ab,E35,Tallinn - Tartu,ff711d,FFFFFF,,,,,,,${at},,,`,
      `rs_1234,56.95,24.1,10,20,Bus,rs-19,19,Pētersala,,,,,,,,,${at},,1234,`,
      `marijampoles_2301,54.436309,23.402921,329,,Bus,m-16,16,Mokolai,,,,,,,,,${at - 3600},,2301,`,
    ].join('\n')
    expect(normalisePieturasCsv(text, NOW)).toMatchObject([
      { id: 'transit:tartu:368TNS', lon: 26.7281, lat: 58.3773, trk: 53, spd: 10, label: '2', props: { network: 'Tartu', mode: 'bus', route: '2', vehicle: '368TNS', trip: 'Talv_26/27-MoWeTh-3ef8-A-A--1805' } },
      { id: 'transit:jurmala:138', spd: 0, props: { network: 'Jūrmala', route: '5' } },
    ])
    expect(normalisePieturasCsv(text, NOW)[1].trk).toBeUndefined()
  })
})

describe('place lookup', () => {
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 })
  const place = { lat: '56.5', lon: '21.0', name: 'Liepāja', display_name: 'Liepāja, Latvia', addresstype: 'city', address: { city: 'Liepāja', country: 'Latvia', country_code: 'lv' }, extratags: { population: '66746', wikidata: 'Q167668; DROP' } }

  it('answers from the map’s own facts, never sends a malformed id on, and asks once per place', async () => {
    const fetchImpl = vi.fn(async (_url: string) => json(place))
    const lookup = createPlaceLookup(fetchImpl, () => NOW)
    const first = await lookup.at(21.0101, 56.5201, 10.4, 'en')
    expect(first).toMatchObject({ name: 'Liepāja', kind: 'city', country: 'Latvia', countryCode: 'LV', chain: ['Latvia'], population: 66746, extract: null })
    // The same hundred metres at the same zoom is the same question.
    expect(await lookup.at(21.0102, 56.5203, 10, 'en')).toBe(first)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(String(fetchImpl.mock.calls[0][0])).toMatch(/^https:\/\/nominatim\.openstreetmap\.org\/reverse\?/)
  })

  it('says when a place has no name of its own, so a house number is not offered for reviews', async () => {
    const house = { ...place, name: '', display_name: '12, Brīvības iela, Rīga, Latvia', addresstype: 'building', osm_type: 'way', osm_id: 42 }
    const info = await createPlaceLookup(async () => json(house), () => NOW).at(24.12, 56.95, 18, 'en')
    expect(info).toMatchObject({ name: '12', named: false, kind: 'building' })
    expect((await createPlaceLookup(async () => json(place), () => NOW).at(21, 56.5, 10, 'en'))?.named).toBe(true)
  })

  it('adds political facts from Wikidata in the reader’s language, and leaves out what has no name', async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.startsWith('https://nominatim.')) return json({ ...place, name: 'Latvija', addresstype: 'country', extratags: { wikidata: 'Q211' } })
      if (url.startsWith('https://query.wikidata.org/')) {
        return json({ results: { bindings: [{ pop: { value: '1860000' }, area: { value: '64589' }, capitalLabel: { value: 'Rīga' }, headOfStateLabel: { value: 'Q12345' }, currencyLabel: { value: 'eiro' }, ownTitle: { value: 'Latvija' } }] } })
      }
      return json({ extract: 'Latvija ir valsts.', content_urls: { desktop: { page: 'https://lv.wikipedia.org/wiki/Latvija' } } })
    })
    const info = await createPlaceLookup(fetchImpl, () => NOW).at(24.6, 56.9, 3, 'lv')
    expect(info).toMatchObject({ kind: 'country', population: 1860000, areaKm2: 64589, extract: 'Latvija ir valsts.', wiki: 'https://lv.wikipedia.org/wiki/Latvija' })
    expect(info!.facts).toEqual([
      { key: 'capital', value: 'Rīga' },
      { key: 'currency', value: 'eiro' },
    ])
    const asked = decodeURIComponent(String(fetchImpl.mock.calls[1][0]))
    expect(asked).toContain('wd:Q211 wdt:P35 ?headOfState')
    expect(asked).toContain('wikibase:language "lv,en"')
    expect(String(fetchImpl.mock.calls[2][0])).toBe('https://lv.wikipedia.org/api/rest_v1/page/summary/Latvija')
  })

  it('refuses to queue more than a few questions for the one-a-second service', async () => {
    const lookup = createPlaceLookup(() => new Promise<Response>(() => {}), () => NOW)
    const asked = Array.from({ length: 5 }, (_, index) => lookup.search(`place ${index}`, 'en'))
    await expect(lookup.search('one too many', 'en')).rejects.toBeInstanceOf(PlaceBusy)
    expect(asked).toHaveLength(5)
  })
})

describe('world layers', () => {
  it('keeps every fire near the Baltic and only the strongest elsewhere', () => {
    const fire = (lon: number, lat: number, frpMw: number): Fire => ({ id: `fire:${lon},${lat},${frpMw}`, kind: 'fire', lon, lat, ts: NOW, flags: 0, props: { frpMw, brightnessK: null, confidence: null, satellite: null, night: false } })
    const far = Array.from({ length: 15_010 }, (_, index) => fire(-60, -10, index))
    const picked = pickFires([fire(24, 57, 0.1), ...far])
    expect(picked).toHaveLength(15_001)
    expect(picked[0]).toMatchObject({ lon: 24, lat: 57 })
    // The ten weakest of the far ones are the ones left out.
    expect(Math.min(...picked.slice(1).map((one) => one.props.frpMw!))).toBe(10)
  })

  it('reads earthquakes and nothing else from the survey’s list', () => {
    const feature = (type: string, mag: number | null) => ({ id: `us${type}${mag}`, geometry: { coordinates: [168.19, -15.54, 10] as [number, number, number] }, properties: { mag, place: '102 km NE of Norsup, Vanuatu', time: NOW, url: 'https://earthquake.usgs.gov/x', tsunami: 1, type } })
    const quakes = normaliseQuakes({ features: [feature('earthquake', 6.3), feature('quarry blast', 2.6), feature('earthquake', null)] })
    expect(quakes).toMatchObject([{ kind: 'quake', lon: 168.19, lat: -15.54, label: 'M 6.3', props: { magnitude: 6.3, depthKm: 10, tsunami: true } }])
  })

  it('asks about aircraft by grid cell, once per cell while the answer is fresh, and refuses a long queue', async () => {
    expect(cellOf(35.68, 139.77)).toEqual({ lat: 34, lon: 138, key: '34,138' })
    expect(cellOf(35.1, 136.2).key).toBe('34,138')
    expect(cellOf(-0.5, -179.5).key).toBe('-2,-178')

    const asked: string[] = []
    let now = NOW
    const view = createViewAircraft(async (url) => {
      asked.push(url)
      return new Response(JSON.stringify({ now: now / 1000, ac: [{ hex: 'abc123', flight: 'JAL1', lat: 35, lon: 139, alt_baro: 30000, gs: 400, seen_pos: 1 }] }), { status: 200 })
    }, () => now)
    const first = await view.around(35.68, 139.77)
    expect(first.entities).toMatchObject([{ id: 'aircraft:abc123' }])
    expect(await view.around(35.1, 136.2)).toBe(first)
    expect(asked).toEqual(['https://api.adsb.lol/v2/point/34/138/250'])

    // Five different cells at once: the first is on its way, four wait, and the sixth is turned away.
    const stuck = createViewAircraft(() => new Promise<Response>(() => {}), () => now)
    for (let lon = 0; lon < 16; lon += 4) void stuck.around(10, lon).catch(() => undefined)
    await expect(stuck.around(10, 40)).rejects.toBeInstanceOf(ViewBusy)
    now += 1
  })
})

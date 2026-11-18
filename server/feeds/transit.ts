import { type TransitNetwork, type TransitVehicle, normaliseGpsFull, normaliseGpsTxt, normalisePieturasCsv, normaliseRigaGps } from '../../shared/adapters/transit'
import { bearing, haversine } from '../../shared/geo/sphere'
import { UpstreamError } from '../core/upstream'
import type { GtfsIndex } from '../transit/gtfs'
import { type Trail, lineBearingNear, modeIn, onRouteNear, pathAlong, snapToRoute, trailOn, trailStart } from '../transit/match'
import { onRoads } from '../transit/onRoad'
import { RowNames } from '../transit/ordinals'
import { ParkedVehicles } from '../transit/parked'
import { inStepState, withoutTwins } from '../transit/twins'
import { SCHEDULED_NETWORKS, nameFromTimetable, scheduledVehicles } from '../transit/scheduled'
import { tripService } from '../transit/service'
import type { FeedDef } from './types'

/**
 * Puts each vehicle on the line of the timetable trip it runs, turned the way the line goes there,
 * so buses keep to their streets instead of wandering with the GPS. A vehicle whose trip is unknown,
 * or which is well off its line (a detour), goes on the nearest line of its kind, else the nearest road; one that went on along its
 * line carries the way it went over its last few fixes (props.path), for the map to follow the street,
 * every refresh until it moves again, so a map that missed the refresh it moved in has it too. Only for networks whose
 * timetable is already loaded: until it is, its vehicles go on the nearest road (onRoad.ts).
 */
export function onRoutes(timetable: GtfsIndex, vehicles: TransitVehicle[]): void {
  const now = Date.now()
  const offLines: TransitVehicle[] = []
  for (const vehicle of vehicles) {
    const { route, trip, start } = vehicle.props
    const mode = modeIn(timetable, vehicle.props.mode, route)
    // Drawn as what it is: Tallinn's feed still calls the buses on its old trolleybus lines trolleybuses,
    // Klaipėda's and Šiauliai's the minibuses on their minibus lines buses.
    vehicle.props.mode = mode as TransitVehicle['props']['mode']
    // A standing vehicle's heading is whatever it last was, and says nothing.
    const moving = (vehicle.spd ?? 0) > 1
    const before = onLine.get(vehicle.id)
    // Which way it is going, for telling its side of the street from the other: as it reports while
    // it moves, else the way it went lately, else the way it was put on its line before. Tallinn's
    // feed gives no speed: matched without a heading, half its buses were put on the line back the
    // other way, turned round and on the far side of the street.
    const heading = moving && vehicle.trk !== undefined ? vehicle.trk : (wentWay(vehicle, now) ?? before?.trk)
    const snapped = snapToRoute(timetable, { lon: vehicle.lon, lat: vehicle.lat, route, mode, trip, start, ...(heading !== undefined && { trk: heading }) }, now)
    if (!snapped) {
      // Off its line: a detour round roadworks, or a trip the timetable does not know.
      // Standing with no heading of its own (at its terminus, say): along the nearest of its route's lines.
      if (!moving && !vehicle.trk) vehicle.trk = lineBearingNear(timetable, route, mode, vehicle.lon, vehicle.lat) ?? vehicle.trk
      // On the street all the same, never on the grass beside it: where one of its route's lines runs by
      // it its way, else the nearest line of any route of its kind running its way (a tram on the
      // tracks, a bus on a street buses run on). Its way, so it is not drawn on the far side of the street.
      const trk = heading ?? (vehicle.trk || undefined)
      const near =
        onRouteNear(timetable, route, mode, vehicle.lon, vehicle.lat, trk) ??
        onRouteNear(timetable, route, mode, vehicle.lon, vehicle.lat, trk, NEAR_M) ??
        onRouteNear(timetable, null, mode, vehicle.lon, vehicle.lat, trk, NEAR_M) ??
        // None its way, standing: in a yard off its street, its heading the way it drove in (trolleybus 3
        // in the Art Academy's yard in Rīga, drawn there for minutes). On the nearest line all the same,
        // turned the line's way. One driving on is left for the road, its own way.
        (moving ? null : anyWayNear(timetable, route, mode, vehicle))
      if (near) {
        putOnLine(timetable, vehicle, near, now)
      } else {
        onLine.delete(vehicle.id)
        // No line of its kind near (its lines not on the streets yet, a detour): on the nearest road it drives on.
        offLines.push(vehicle)
      }
      continue
    }
    // The same line object: once its line is put on the streets (streets.ts), distances along it change.
    const sameLine = before && before.line === timetable.shapes[snapped.shape]
    const moved = sameLine ? snapped.along - before.along : 0
    if (sameLine && moved < 0 && moved > -BACKTRACK_M) {
      // A few metres back along the line is the GPS wavering at a stop: it stays where it was.
      Object.assign(vehicle, { lon: before.lon, lat: before.lat, trk: before.trk })
      // Still in its lane: drawn off it for a refresh, the map shifted it sideways and back.
      if (timetable.onStreets?.[snapped.shape]) vehicle.props.lane = true
      carryPath(vehicle, before.line, before.trail, before.along, now)
      before.at = now
      continue
    }
    vehicle.lon = Math.round(snapped.lon * 1e6) / 1e6
    vehicle.lat = Math.round(snapped.lat * 1e6) / 1e6
    vehicle.trk = snapped.trk
    // On along the same line: its trail goes on; turned round, a new trip or a jump: it starts again here.
    const trail = sameLine && moved >= 0 && moved < MAX_STEP_M ? trailOn(before.trail, snapped.along, now) : trailOn([], snapped.along, now)
    carryPath(vehicle, timetable.shapes[snapped.shape], trail, snapped.along, now)
    // Never past its next stop or traffic signal: it may stand there, and the map must not show it already gone on.
    const aheadTo = Math.min(snapped.along + AHEAD_M, snapped.nextStop ?? Infinity, (snapped.nextSignal ?? Infinity) - STOP_LINE_M)
    const ahead = aheadTo - snapped.along > 2 ? pathAlong(timetable.shapes[snapped.shape], snapped.along, aheadTo) : []
    if (ahead.length >= 2) vehicle.props.ahead = ahead.map(([lon, lat]) => [Math.round(lon * 1e6) / 1e6, Math.round(lat * 1e6) / 1e6])
    // On a line put on the streets it already stands in its lane.
    if (timetable.onStreets?.[snapped.shape]) vehicle.props.lane = true
    onLine.set(vehicle.id, { line: timetable.shapes[snapped.shape], along: snapped.along, lon: vehicle.lon, lat: vehicle.lat, trk: vehicle.trk, at: now, trail })
  }
  // Driving on where no road is near either (a tram, a yard the roads folder does not have): on the
  // nearest line any way, still turned its own way, rather than on the grass where its GPS put it.
  for (const vehicle of onRoads(offLines, now)) {
    const near = anyWayNear(timetable, vehicle.props.route, vehicle.props.mode, vehicle)
    if (near) putOnLine(timetable, vehicle, { ...near, trk: vehicle.trk ?? near.trk }, now)
  }
  for (const [id, last] of onLine) if (now - last.at > 10 * 60_000) onLine.delete(id)
  for (const [id, last] of wentFrom) if (now - last.at > 10 * 60_000) wentFrom.delete(id)
}

/** The nearest of its route's lines within NEAR_M, else of any route of its kind, whichever way it runs. */
function anyWayNear(timetable: GtfsIndex, route: string | null, mode: string, { lon, lat }: TransitVehicle): ReturnType<typeof onRouteNear> {
  return onRouteNear(timetable, route, mode, lon, lat, undefined, NEAR_M) ?? onRouteNear(timetable, null, mode, lon, lat, undefined, NEAR_M)
}

/** Puts a vehicle off its trip's line on another line near it, in its lane, turned `near.trk`. */
function putOnLine(timetable: GtfsIndex, vehicle: TransitVehicle, near: NonNullable<ReturnType<typeof onRouteNear>>, now: number): void {
  const before = onLine.get(vehicle.id)
  vehicle.lon = Math.round(near.lon * 1e6) / 1e6
  vehicle.lat = Math.round(near.lat * 1e6) / 1e6
  vehicle.trk = near.trk
  vehicle.props.lane = true
  // Two fixes running on along the same line: the way between them along it, as for a vehicle on its trip.
  const line = timetable.shapes[near.shape]
  const moved = before && before.line === line ? near.along - before.along : -1
  const trail = moved >= 0 && moved < MAX_STEP_M ? trailOn(before!.trail, near.along, now) : trailOn([], near.along, now)
  carryPath(vehicle, line, trail, near.along, now)
  onLine.set(vehicle.id, { line, along: near.along, lon: vehicle.lon, lat: vehicle.lat, trk: vehicle.trk, at: now, trail })
}

/** The way a vehicle went along its line over its last few fixes, up to `to` metres along it (props.path), where it went any way. */
function carryPath(vehicle: TransitVehicle, line: Float64Array, trail: Trail, to: number, now: number): void {
  const from = trailStart(trail, now)
  if (!(to > from && to - from < MAX_STEP_M)) return
  const path = pathAlong(line, from, to)
  if (path.length >= 2) vehicle.props.path = path.map(([lon, lat]) => [Math.round(lon * 1e6) / 1e6, Math.round(lat * 1e6) / 1e6])
}

/** Where each vehicle was when last seen moving on: its GPS, before it is put on its line. */
const wentFrom = new Map<string, { lon: number; lat: number; at: number; trk?: number }>()
/** Moved this far, the way it went says which way it is going; less is GPS wander. */
const WENT_M = 20
/** Older than this, where it was says nothing of where it is going now: it may have turned round. */
const WENT_MS = 120_000

/** Which way a vehicle went since it was last seen well away from here, or undefined. */
function wentWay(vehicle: TransitVehicle, now: number): number | undefined {
  const from = wentFrom.get(vehicle.id)
  if (from && now - from.at < WENT_MS && haversine(from.lon, from.lat, vehicle.lon, vehicle.lat) < WENT_M) return from.trk
  const trk = from && now - from.at < WENT_MS ? bearing(from.lon, from.lat, vehicle.lon, vehicle.lat) : undefined
  wentFrom.set(vehicle.id, { lon: vehicle.lon, lat: vehicle.lat, at: now, trk })
  return trk
}

/** Where each vehicle was last put on its line, so the next refresh knows which way, and how far, it went. */
const onLine = new Map<string, { line: Float64Array; along: number; lon: number; lat: number; trk: number; at: number; trail: Trail }>()
/** Off its trip's line, a vehicle this near a line of its kind is put on it: GPS beside the street, a depot's yard. */
const NEAR_M = 80
/** Where a vehicle waits short of a traffic signal: carrying it on ends there, red or green, until a fix says it went through. */
const STOP_LINE_M = 6
/** Further back than this along its line is not jitter: the vehicle turned round, or a new trip began. */
const BACKTRACK_M = 30
/** Further on than this between two refreshes is not one stretch of driving: shown as a jump, not a path. */
const MAX_STEP_M = 1500
/** How much of its route ahead each vehicle carries: more than the map ever moves it on before the next fix. */
const AHEAD_M = 60

/**
 * pieturas.lv's Baltic-wide list (shared/adapters/transit.ts AGGREGATED): half a megabyte, from a
 * private project whose own data is a minute behind, so asked at most every 15 s, not every refresh.
 */
const AGGREGATE_URL = 'https://rt.pieturas.lv/vehicles.csv'
const AGGREGATE_MS = 15_000
let aggregate: { at: number; vehicles: TransitVehicle[]; text: string } = { at: 0, vehicles: [], text: '' }

async function aggregated(http: Parameters<FeedDef['load']>[0]['http']): Promise<TransitVehicle[]> {
  if (Date.now() - aggregate.at < AGGREGATE_MS) return aggregate.vehicles
  const at = Date.now()
  try {
    const text = await http.text(AGGREGATE_URL, { timeoutMs: 8000, maxBytes: 4 * 1024 * 1024 })
    const vehicles = normalisePieturasCsv(text, at)
    // Put on their lines, network by network, where a timetable is in.
    const byNetwork = new Map<string, TransitVehicle[]>()
    for (const vehicle of vehicles) {
      const id = vehicle.id.split(':')[1]
      const list = byNetwork.get(id)
      if (list) list.push(vehicle)
      else byNetwork.set(id, [vehicle])
    }
    for (const [id, list] of byNetwork) {
      const timetable = tripService.loadedFor(id)
      if (timetable) onRoutes(timetable, list)
      // No timetable for it here (intercity and regional lines), or not read yet: on the nearest road buses drive on.
      else onRoads(list)
    }
    aggregate = { at, vehicles, text }
  } catch (err) {
    console.warn('[pwh] transit: pieturas.lv list unavailable:', err instanceof Error ? err.message : err)
    // Kept for up to a minute, as the other networks' are; then the towns drop off until it answers.
    if (Date.now() - aggregate.at > KEEP_MS) aggregate = { at: aggregate.at, vehicles: [], text: '' }
  }
  return aggregate.vehicles
}

const parked = new ParkedVehicles()
/** Route-less vehicles keeping in step with another network's, between refreshes (twins.ts). */
const inStep = inStepState()
const rowNames = new RowNames()

/** The last heading each vehicle had while moving, kept for when it stands and its feed says none, or 0. */
const lastHeading = new Map<string, { trk: number; at: number }>()

function keepHeadings(vehicles: TransitVehicle[], now: number): void {
  for (const vehicle of vehicles) {
    const moving = (vehicle.spd ?? 0) > 1
    const held = lastHeading.get(vehicle.id)
    if (!moving && held && (vehicle.trk === undefined || vehicle.trk === 0)) vehicle.trk = held.trk
    else if (vehicle.trk !== undefined && (moving || vehicle.trk !== 0)) lastHeading.set(vehicle.id, { trk: vehicle.trk, at: now })
  }
  if (lastHeading.size > 20_000) for (const [id, held] of lastHeading) if (now - held.at > 3600_000) lastHeading.delete(id)
}

/**
 * The same list as text, and when it came, fetched if it is older than AGGREGATE_MS: for the trains
 * feed, which reads Estonia's trains out of it. One request serves both feeds.
 */
export async function aggregatedText(http: Parameters<FeedDef['load']>[0]['http']): Promise<{ at: number; text: string }> {
  await aggregated(http)
  return { at: aggregate.at, text: aggregate.text }
}

/** Each network's vehicles from its last answer, and when: shown again while a refresh of it fails. */
const lastGood = new Map<string, { at: number; vehicles: TransitVehicle[] }>()
/** How long a network's last vehicles stand in for it: past this they are too old to show as live. */
const KEEP_MS = 60_000

// Live vehicle positions for the networks that publish them.
// Rīgas satiksme's timetables moved to saraksti.lv (saraksti.rigassatiksme.lv no longer answers);
// its map reads the positions from stops.lt's read.php, which is what is read here too.
// marsruti.lv/rigasmikroautobusi carries the same regional buses as LSA, so it is left out.
// Checked on 2026-11-09 and not published: Daugavpils, Jelgava, Jūrmala, Ventspils, Valmiera,
// Šiauliai, Marijampolė, Utena, Tartu, Pärnu.
export const NETWORKS: readonly (TransitNetwork & { url: string; format?: 'full' | 'riga' })[] = [
  { id: 'riga', name: 'Rīga', url: 'https://www.stops.lt/rigaapp/read.php?gps', format: 'riga' },
  { id: 'liepaja', name: 'Liepāja', url: 'https://marsruti.lv/liepaja/gps.txt' },
  { id: 'rezekne', name: 'Rēzekne', url: 'https://marsruti.lv/rezekne/gps.txt' },
  { id: 'regional', name: 'Regional buses', url: 'https://marsruti.lv/LSA/gps.txt' },
  // The same file format from the same software, published by Tallinn and by stops.lt for Lithuanian towns.
  { id: 'tallinn', name: 'Tallinn', url: 'https://transport.tallinn.ee/gps.txt' },
  { id: 'vilnius', name: 'Vilnius', url: 'https://www.stops.lt/vilnius/gps_full.txt', format: 'full' },
  { id: 'klaipeda', name: 'Klaipėda', url: 'https://www.stops.lt/klaipeda/gps_full.txt', format: 'full' },
  { id: 'panevezys', name: 'Panevėžys', url: 'https://www.stops.lt/panevezys/gps.txt' },
  { id: 'taurage', name: 'Tauragė region', url: 'https://www.stops.lt/taurage/gps.txt' },
  { id: 'dzukija', name: 'Druskininkai and Alytus region', url: 'https://www.stops.lt/druskininkai/gps.txt' },
  // BBus: Palanga's town buses and some intercity ones (pieturas.lv's "ltbbus-gps" is this file).
  { id: 'bbus', name: 'BBus', url: 'https://www.stops.lt/LVA/gps.txt' },
  // gps_full.txt also says which timetable trip each vehicle runs, and Kaunas and Alytus put next
  // to nothing in gps.txt and their whole fleet in gps_full.txt.
  { id: 'kaunas', name: 'Kaunas', url: 'https://www.stops.lt/kaunas/gps_full.txt', format: 'full' },
  { id: 'alytus', name: 'Alytus', url: 'https://www.stops.lt/alytus/gps_full.txt', format: 'full' },
  { id: 'druskininkai', name: 'Druskininkai', url: 'https://www.stops.lt/druskininkai/gps_full.txt', format: 'full' },
]

export const transitFeed: FeedDef = {
  id: 'transit',
  title: 'Public transport',
  origins: [...new Set([...NETWORKS.map((network) => new URL(network.url).origin), new URL(AGGREGATE_URL).origin])],
  // Measured on 2026-11-09: Liepāja's file changes about every 5 s, stops.lt's (Rīga, Vilnius, Kaunas…)
  // every 2-15 s, 6 on average, Tallinn's every 10. Two seconds catches each change soon after it
  // happens, at four or five requests a second to stops.lt for all of its towns together: one server
  // fetching for every visitor, so it never grows with them. Faster than that only repeats the same file.
  ttlMs: 2000,
  staleMs: 90_000,
  waitMs: 1500,
  timeoutMs: 9000,
  attribution: [
    { label: 'marsruti.lv', href: 'https://marsruti.lv' },
    { label: 'Tallinna Transport', href: 'https://transport.tallinn.ee' },
    { label: 'stops.lt', href: 'https://www.stops.lt/' },
    // Their terms: free to use with a reference to pieturas.lv or gsvalbe.id.lv.
    { label: 'pieturas.lv (gsvalbe.id.lv)', href: 'https://gsvalbe.id.lv/pieturas/avoti.html' },
  ],
  async load({ http }) {
    const fromAggregate = aggregated(http)
    const results = await Promise.allSettled(
      NETWORKS.map(async (network) => {
        const text = await http.text(network.url, { timeoutMs: 6000 })
        const parse = network.format === 'full' ? normaliseGpsFull : network.format === 'riga' ? normaliseRigaGps : normaliseGpsTxt
        const vehicles = parse(text, network, Date.now())
        // Named by their rows (no fleet numbers): each keeps its name by where it was, before anything goes by names.
        rowNames.keep(vehicles, Date.now())
        const timetable = tripService.loadedFor(network.id)
        if (timetable) onRoutes(timetable, vehicles)
        // Its timetable still being read (the first minutes after a start): on the road meanwhile, not off it.
        else onRoads(vehicles)
        return vehicles
      }),
    )
    const entities: TransitVehicle[] = []
    const aggregate = await fromAggregate
    // Towns without live positions: where their timetables say the vehicles are, once each timetable is in.
    // A town whose vehicles report where they are but not their route (Daugavpils) shows those instead,
    // each named after the timetable's vehicle nearest it, and put on that trip's line.
    for (const network of SCHEDULED_NETWORKS) {
      const timetable = tripService.loadedFor(network.id)
      if (!timetable) continue
      const planned = scheduledVehicles(timetable, network, Date.now(), transitFeed.ttlMs)
      const live = aggregate.filter((vehicle) => vehicle.id.startsWith(`transit:${network.id}:`) && !vehicle.props.route)
      if (!live.length) {
        entities.push(...planned)
        continue
      }
      nameFromTimetable(live, planned)
      onRoutes(timetable, live.filter((vehicle) => vehicle.props.route))
    }
    let failures = 0
    const now = Date.now()
    results.forEach((result, i) => {
      const { id } = NETWORKS[i]
      if (result.status === 'fulfilled') {
        lastGood.set(id, { at: now, vehicles: result.value })
        entities.push(...result.value)
        return
      }
      failures += 1
      // A town whose file did not come in this time keeps its vehicles from the last one for a while,
      // rather than vanishing from the map for one slow answer.
      const kept = lastGood.get(id)
      if (kept && now - kept.at < KEEP_MS) entities.push(...kept.vehicles)
    })
    entities.push(...aggregate)
    keepHeadings(entities, now)
    // Parked over five minutes: off the map until it drives off. The timetable's vehicles never park.
    const moving = new Set(parked.shown(entities.filter((vehicle) => !vehicle.props.scheduled), now))
    // And each vehicle once: twins of one route side by side are one (server/transit/twins.ts).
    const shown = withoutTwins(entities.filter((vehicle) => vehicle.props.scheduled || moving.has(vehicle)), inStep)
    // One network being down should not blank the others; all of them down is a failed refresh.
    if (failures === NETWORKS.length) throw new UpstreamError('network', 'No public transport network could be reached')
    return { shape: 'entities', entities: shown }
  },
}

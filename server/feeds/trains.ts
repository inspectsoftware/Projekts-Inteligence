import { type RawTrain, type TrainFixes, normaliseElronTrains, normaliseTrains } from '../../shared/adapters/trains'
import { LazyStream } from '../core/stream'
import { UpstreamError } from '../core/upstream'
import { type Trail, pathAlong, snapToRoute, trailOn, trailStart } from '../transit/match'
import { tripService } from '../transit/service'
import { aggregatedText } from './transit'
import type { FeedDef } from './types'
import { ParkedVehicles } from '../transit/parked'
import { scheduledTrains } from '../transit/scheduled'

const parkedTrains = new ParkedVehicles()

/** Where each train was last put on its line, as feeds/transit.ts keeps the buses'. */
const onRails = new Map<string, { line: Float64Array; along: number; lon: number; lat: number; trk: number; at: number; trail: Trail }>()
/** Further back than this along its line is not the fix wavering: it reversed, or began a new trip. */
const BACKTRACK_M = 60
/** Further on than this between two fixes is not one stretch of running. */
const MAX_STEP_M = 5000

/** The way a train went along its line over its last few fixes, up to `to` metres along it (props.path). */
function railPath(train: { props: { path?: [number, number][] } }, line: Float64Array, trail: Trail, to: number, now: number): void {
  const from = trailStart(trail, now)
  if (!(to > from && to - from < MAX_STEP_M)) return
  const path = pathAlong(line, from, to)
  if (path.length >= 2) train.props.path = path.map(([lon, lat]) => [Math.round(lon * 1e6) / 1e6, Math.round(lat * 1e6) / 1e6])
}

// The data behind Vivi's own public live map: one frame a second with every running train.
// Undocumented and without published terms, so it is used gently (one shared connection,
// closed when nobody is watching) and may change without notice.
const STREAM_URL = 'wss://trainmap.pv.lv/ws'

/** Frames are about 100 kB each; one in three is plenty for a map that polls every few seconds. */
const MIN_PARSE_INTERVAL_MS = 2500

let latest: { trains: RawTrain[]; receivedAt: number } | null = null
const fixes: TrainFixes = new Map()
const elronFixes: TrainFixes = new Map()

const stream = new LazyStream({
  name: 'The train feed',
  url: STREAM_URL,
  idleCloseMs: 120_000,
  onMessage(raw, receivedAt) {
    if (latest && receivedAt - latest.receivedAt < MIN_PARSE_INTERVAL_MS) return true
    // The type is the first key of every frame; skip station lists and pings unparsed.
    if (!raw.slice(0, 40).includes('back-end')) return latest !== null
    try {
      const frame = JSON.parse(raw) as { data?: RawTrain[] }
      if (Array.isArray(frame.data)) latest = { trains: frame.data, receivedAt }
    } catch {
      // A malformed frame is skipped; the next one arrives within a second.
    }
    return latest !== null
  },
  onClose() {
    latest = null
  },
})

export const trainsFeed: FeedDef = {
  id: 'trains',
  title: 'Trains',
  origins: ['wss://trainmap.pv.lv', 'https://rt.pieturas.lv'],
  ttlMs: 4000,
  staleMs: 60_000,
  waitMs: 1000,
  timeoutMs: 8000,
  attribution: [
    { label: 'Vivi live train map', href: 'https://trainmap.vivi.lv' },
    // Elron's own live map, relayed by pieturas.lv: free to use with a reference to it.
    { label: 'Elron via pieturas.lv (gsvalbe.id.lv)', href: 'https://gsvalbe.id.lv/pieturas/avoti.html' },
    // Lithuania's by LTG Link's timetable, as Transitous builds it; its lines and stops © OpenStreetMap contributors (ODbL).
    { label: 'LTG Link timetable (Transitous, © OpenStreetMap)', href: 'https://ltglink.lt' },
  ],
  async load({ http }) {
    // Estonia's from the list the buses come in, Latvia's from Vivi's stream: either alone is still trains.
    const elron = aggregatedText(http)
      .then(({ text, at }) => (text ? normaliseElronTrains(text, at, elronFixes) : []))
      .catch(() => [])
    await stream.ready(6000).catch(() => undefined)
    const estonian = await elron
    // Lithuania's: LTG Link publishes no positions; where its timetable says, once the timetable is in.
    const ltg = tripService.loadedFor('ltg')
    if (!latest && !estonian.length && !ltg) throw new UpstreamError('bad-body', 'The train feed sent no train list')
    const trains = [...(latest ? normaliseTrains(latest.trains, latest.receivedAt, fixes) : []), ...estonian]
    // Each train on its line, which is on the rails (transit/streets.ts), turned the way the line runs
    // there: a GPS fix or the feed's own guess between stations falls beside the track, on a road or
    // a field. Seen only once, or standing since, a train has no heading of its own either.
    const timetables = { vivi: tripService.loadedFor('trains'), elron: tripService.loadedFor('elron') }
    const now = Date.now()
    for (const train of trains) {
      const elronTrain = train.props.operator === 'elron'
      const timetable = elronTrain ? timetables.elron : timetables.vivi
      if (!timetable) continue
      const fix = { lon: train.lon, lat: train.lat, route: elronTrain ? train.props.number : null, mode: 'rail', trip: train.props.trip ?? train.props.number }
      const snapped = snapToRoute(timetable, { ...fix, ...((train.spd ?? 0) > 1 && train.trk !== undefined && { trk: train.trk }) }, now)
      if (!snapped) {
        onRails.delete(train.id)
        continue
      }
      const line = timetable.shapes[snapped.shape]
      const before = onRails.get(train.id)
      const moved = before && before.line === line ? snapped.along - before.along : null
      // A few metres back is the fix wavering: it stays where it was, rather than reversing on the rails.
      if (moved !== null && moved < 0 && moved > -BACKTRACK_M) {
        Object.assign(train, { lon: before!.lon, lat: before!.lat, trk: before!.trk })
        railPath(train, line, before!.trail, before!.along, now)
        before!.at = now
        continue
      }
      train.lon = Math.round(snapped.lon * 1e6) / 1e6
      train.lat = Math.round(snapped.lat * 1e6) / 1e6
      if (train.trk === undefined || (train.spd ?? 0) > 1) train.trk = snapped.trk
      // The way it went along the rails over its last few fixes, round the curves, for the map to follow:
      // every refresh until it moves again, as the buses' (feeds/transit.ts).
      const trail = moved !== null && moved >= 0 && moved < MAX_STEP_M ? trailOn(before!.trail, snapped.along, now) : trailOn([], snapped.along, now)
      railPath(train, line, trail, snapped.along, now)
      onRails.set(train.id, { line, along: snapped.along, lon: train.lon, lat: train.lat, trk: train.trk!, at: now, trail })
    }
    for (const [id, last] of onRails) if (now - last.at > 10 * 60_000) onRails.delete(id)
    // A train standing over five minutes (a terminus, a siding, overnight) is off the map until it leaves.
    // The timetable's never park: they are only there while their trip runs.
    const shown = parkedTrains.shown(trains, Date.now())
    return { shape: 'entities', entities: ltg ? [...shown, ...scheduledTrains(ltg, 'ltg', now, trains, trainsFeed.ttlMs)] : shown }
  },
}

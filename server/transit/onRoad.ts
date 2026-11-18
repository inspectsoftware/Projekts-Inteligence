import type { TransitVehicle } from '../../shared/adapters/transit'
import { BUCKET_ZOOM, type BBox, bucketKey, findRoadsDir, roadsIn } from '../streets/roads'

/**
 * Buses of networks with no timetable here (intercity and regional lines; service.ts TIMETABLES),
 * put on the middle of the nearest road buses drive on, from the roads folder (streets/roads.ts),
 * rather than where their GPS puts them, a few metres off it, on the verge. Not in a lane: which lane
 * is not known without the line it runs. Two fixes on the same road carry the way between along it
 * (props.path), for the map to follow its bends.
 */

/** What buses drive on: not footways, tracks or paths. */
const BUS_ROAD = /^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|busway|road)(_link)?$/
/** Further than this from any such road, a bus is somewhere the roads folder does not know: left where it is. */
const NEAR_M = 40
/** Further on than this along one road between two fixes is not one stretch of driving. */
const MAX_STEP_M = 1500

/** Each square's bus roads, each as [lon, lat, lon, lat, …], by the square's name; loaded in the background, least lately used first. */
const squares = new Map<string, Float64Array[] | Promise<void>>()
/** Squares held at once: buses crossing the country would otherwise load and keep every one. */
const HOLD = 400

/** A square's west, south, east and north edges, a hair inside, so only that square is read. */
function squareBounds(key: string): BBox {
  const [x, y] = key.split('-').map(Number)
  const n = 2 ** BUCKET_ZOOM
  const lon = (i: number) => (i / n) * 360 - 180
  const lat = (j: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * j) / n))) * 180) / Math.PI
  const e = 1e-9
  return [lon(x) + e, lat(y + 1) + e, lon(x + 1) - e, lat(y) - e]
}

/** The bus roads of the squares round a point, or null while any of them is still being read. */
function roadsNear(dir: string, lon: number, lat: number): Float64Array[] | null {
  const dLat = NEAR_M / 110_000
  const dLon = dLat / Math.cos(lat * (Math.PI / 180))
  const keys = new Set([bucketKey([lon - dLon, lat - dLat]), bucketKey([lon + dLon, lat - dLat]), bucketKey([lon - dLon, lat + dLat]), bucketKey([lon + dLon, lat + dLat])])
  const out: Float64Array[] = []
  let ready = true
  for (const key of keys) {
    const held = squares.get(key)
    if (Array.isArray(held)) {
      out.push(...held)
      squares.delete(key)
      squares.set(key, held)
    } else {
      ready = false
      if (!held) {
        for (const [old, value] of squares) {
          if (squares.size < HOLD) break
          if (Array.isArray(value)) squares.delete(old)
        }
        squares.set(
          key,
          roadsIn(dir, squareBounds(key))
            .then(({ ways }) => void squares.set(key, ways.filter((way) => BUS_ROAD.test(way.tags.highway ?? '')).map((way) => Float64Array.from(way.coords.flat()))))
            .catch(() => void squares.set(key, [])),
        )
      }
    }
  }
  return ready ? out : null
}

function metres(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const k = Math.cos(((lat1 + lat2) / 2) * (Math.PI / 180))
  return Math.hypot((lon2 - lon1) * k, lat2 - lat1) * 111_320
}

/** Degrees clockwise from north, from a to b. */
function bearingOf(a: [number, number], b: [number, number]): number {
  const k = Math.cos(((a[1] + b[1]) / 2) * (Math.PI / 180))
  return ((Math.atan2((b[0] - a[0]) * k, b[1] - a[1]) * 180) / Math.PI + 360) % 360
}

/** The nearest point on any of these roads within NEAR_M, which road, and how far along it. */
export function nearestRoad(roads: Float64Array[], lon: number, lat: number): { lon: number; lat: number; road: Float64Array; along: number } | null {
  let best: { off: number; lon: number; lat: number; road: Float64Array; along: number } | null = null
  const k = Math.cos(lat * (Math.PI / 180))
  for (const road of roads) {
    let walked = 0
    for (let i = 2; i < road.length; i += 2) {
      const [ax, ay, bx, by] = [road[i - 2], road[i - 1], road[i], road[i + 1]]
      const length = metres(ax, ay, bx, by)
      const [dx, dy] = [(bx - ax) * k, by - ay]
      const len = dx * dx + dy * dy
      const f = len === 0 ? 0 : Math.max(0, Math.min(1, ((lon - ax) * k * dx + (lat - ay) * dy) / len))
      const [px, py] = [ax + f * (bx - ax), ay + f * (by - ay)]
      const off = metres(lon, lat, px, py)
      if (off <= NEAR_M && (!best || off < best.off)) best = { off, lon: px, lat: py, road, along: walked + f * length }
      walked += length
    }
  }
  return best && { lon: best.lon, lat: best.lat, road: best.road, along: best.along }
}

/** The stretch of a road between two distances along it, either way along it, as [lon, lat] points. */
function roadBetween(road: Float64Array, from: number, to: number): [number, number][] {
  const [lo, hi] = from < to ? [from, to] : [to, from]
  const out: [number, number][] = []
  let walked = 0
  for (let i = 2; i < road.length; i += 2) {
    const [ax, ay, bx, by] = [road[i - 2], road[i - 1], road[i], road[i + 1]]
    const length = metres(ax, ay, bx, by)
    const at = (d: number): [number, number] => {
      const f = length === 0 ? 0 : (d - walked) / length
      return [ax + f * (bx - ax), ay + f * (by - ay)]
    }
    if (lo >= walked && lo <= walked + length) out.push(at(lo))
    if (out.length && hi > walked + length) out.push([bx, by])
    if (hi >= walked && hi <= walked + length) {
      out.push(at(hi))
      break
    }
    walked += length
  }
  return from < to ? out : out.reverse()
}

/** Where each bus was last put on a road, for the way it went to the next fix. */
const lastOn = new Map<string, { road: Float64Array; along: number; at: number; path?: [number, number][] }>()

/** Puts buses on the nearest road they drive on, where the roads folder is built; trams and the rest are left as they are. Returns those left where they were. */
export function onRoads(vehicles: TransitVehicle[], now = Date.now(), dir = findRoadsDir()): TransitVehicle[] {
  if (!dir) return vehicles
  const left: TransitVehicle[] = []
  for (const vehicle of vehicles) {
    if (vehicle.props.mode !== 'bus' && vehicle.props.mode !== 'minibus' && vehicle.props.mode !== 'trolleybus') {
      left.push(vehicle)
      continue
    }
    const roads = roadsNear(dir, vehicle.lon, vehicle.lat)
    const on = roads && nearestRoad(roads, vehicle.lon, vehicle.lat)
    if (!on) {
      lastOn.delete(vehicle.id)
      left.push(vehicle)
      continue
    }
    const before = lastOn.get(vehicle.id)
    const step = before && before.road === on.road ? Math.abs(on.along - before.along) : Infinity
    let path: [number, number][] | undefined
    if (step <= 2) path = before!.path
    else if (step < MAX_STEP_M) {
      const way = roadBetween(on.road, before!.along, on.along).map(([lon, lat]): [number, number] => [Math.round(lon * 1e6) / 1e6, Math.round(lat * 1e6) / 1e6])
      // Only the way it is heading: a step back is the GPS wavering, not a way for the map to drive.
      const turn = vehicle.trk === undefined || way.length < 2 ? 0 : Math.abs(((bearingOf(way[0], way[way.length - 1]) - vehicle.trk + 540) % 360) - 180)
      if (way.length >= 2 && turn <= 90) path = way
    }
    // Kept while the fix stands, so a map that missed the refresh it moved in still has it.
    if (path) vehicle.props.path = path
    vehicle.lon = Math.round(on.lon * 1e6) / 1e6
    vehicle.lat = Math.round(on.lat * 1e6) / 1e6
    lastOn.set(vehicle.id, { road: on.road, along: on.along, at: now, ...(path && { path }) })
  }
  for (const [id, last] of lastOn) if (now - last.at > 10 * 60_000) lastOn.delete(id)
  return left
}

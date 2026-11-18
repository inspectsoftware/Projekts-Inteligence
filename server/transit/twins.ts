/**
 * One vehicle where the feeds show two: a bus whose timetable stand-in is still drawn beside the
 * real one reporting, one bus read from two files (stops.lt's gps.txt and gps_full.txt of a town). Two
 * of the same kind on the same route, under the same number, within 40 m of each other and going the
 * same way (or standing) are one, if one of them is the timetable's or both carry the same fleet
 * number; the one kept is a live one over the timetable's, then the one heard from last. Two live ones
 * under different fleet numbers, or none, are two however close: a pair of a line queued nose to tail
 * at their terminus, or bunched at a stop, are two buses. Different routes, kinds or ways are never
 * merged: two buses of a line passing each other in the street are two buses. And a timetable stand-in for a trip a live vehicle says it runs is that
 * vehicle, wherever the timetable puts it: Narva's and Kohtla-Järve's buses report live under Estonia's
 * regional feed, a minute or two off their timetable, so their stand-ins drove a block behind or ahead.
 * And a live one with no route that keeps in step with a live one of another network that has one, fix
 * after fix, is that one read twice: Ridango gives some of Läänemaa's buses under Harju County's feed
 * too, by plate and with no route (harjumaa:661BXT on route 15 as estonia:36868, at 60 km/h, its fixes
 * 8-15 s behind or ahead, so up to 250 m apart, but in the same place once each is put at the same time).
 */

/** Closer than this, two of a route are one. */
const TWIN_M = 40
/** Headings closer than this are the same way. */
const SAME_WAY_DEG = 45
/** Slower than this a vehicle's heading says little: it may be standing. */
const MOVING_KMH = 3
/** In step for this many fixes of its own, a vehicle with no route is the one beside it. */
const IN_STEP_FIXES = 3
/**
 * Closer than this at once, two are in step: each feed's fix put on its own network's line, a bend cut
 * between two fixes (16-50 m for harjumaa:661BXT and estonia:36868). Once one, twice as far apart still
 * is, so the bus does not flicker in and out for one fix a little further off.
 */
const IN_STEP_M = 60
/** Fixes further apart in time than this are not compared. */
const IN_STEP_MS = 30_000

interface Vehicle {
  id: string
  lon: number
  lat: number
  ts: number
  trk?: number
  spd?: number
  label?: string
  props: { mode: string; network?: string; route?: string | null; scheduled?: boolean; trip?: string; vehicle?: string | null }
}

function metres(a: Vehicle, b: Vehicle): number {
  const k = Math.cos((((a.lat + b.lat) / 2) * Math.PI) / 180)
  return Math.hypot((b.lon - a.lon) * 111_320 * k, (b.lat - a.lat) * 110_540)
}

function sameWay(a: Vehicle, b: Vehicle): boolean {
  const standing = (v: Vehicle) => v.trk === undefined || (v.spd ?? 0) < MOVING_KMH
  if (standing(a) || standing(b)) return true
  const d = Math.abs((((a.trk! - b.trk!) % 360) + 540) % 360 - 180)
  return d < SAME_WAY_DEG
}

/** The same vehicle, as far as can be told: one a timetable's stand-in, or both under one fleet number ("79.280" and "79280" alike). */
function oneVehicle(a: Vehicle, b: Vehicle): boolean {
  if (a.props.scheduled || b.props.scheduled) return true
  const number = (v: Vehicle) => v.props.vehicle?.replace(/[^\p{L}\p{N}]+/gu, '') || null
  return number(a) !== null && number(a) === number(b)
}

/** Which of two twins to keep: live over the timetable's, then the last heard from. */
const better = (a: Vehicle, b: Vehicle): boolean => (!!a.props.scheduled !== !!b.props.scheduled ? !a.props.scheduled : a.ts >= b.ts)

/**
 * What is carried from one refresh to the next for the route-less ones: each live vehicle's last
 * fixes, and each route-less one's run of fixes in step with one beside it (how many, the last
 * counted, and with which).
 */
export interface InStep {
  tracks: Map<string, Fix[]>
  runs: Map<string, { with: string; fixes: number; ts: number }>
}
type Fix = Pick<Vehicle, 'lon' | 'lat' | 'ts'>

export const inStepState = (): InStep => ({ tracks: new Map(), runs: new Map() })

/**
 * How far apart two vehicles are at the time of the older one's fix: the newer one where its own
 * last fixes put it then, else carried back along its way at its speed. Two feeds' fixes of one bus
 * come 5-15 s apart: at 60 km/h, 250 m.
 */
function metresAtOnce(a: Vehicle, b: Vehicle, tracks: InStep['tracks']): number {
  const [older, newer] = a.ts <= b.ts ? [a, b] : [b, a]
  if (newer.ts === older.ts) return metres(a, b)
  const track = tracks.get(newer.id) ?? []
  for (let i = 1; i < track.length; i++) {
    const [p, q] = [track[i - 1], track[i]]
    if (p.ts > older.ts || q.ts < older.ts) continue
    const f = (older.ts - p.ts) / (q.ts - p.ts)
    return metres(older, { ...older, lon: p.lon + f * (q.lon - p.lon), lat: p.lat + f * (q.lat - p.lat) })
  }
  const back = newer.trk === undefined ? 0 : ((newer.spd ?? 0) * (newer.ts - older.ts)) / 1000
  const way = ((newer.trk ?? 0) * Math.PI) / 180
  const k = Math.cos((newer.lat * Math.PI) / 180)
  return metres(older, { ...older, lon: newer.lon - (Math.sin(way) * back) / (111_320 * k), lat: newer.lat - (Math.cos(way) * back) / 110_540 })
}

/** Route-less live vehicles in step with a routed live one of another network, for IN_STEP_FIXES fixes of their own: dropped. */
function inStepTwins<T extends Vehicle>(vehicles: readonly T[], { tracks, runs }: InStep, dropped: Set<T>): void {
  const live = vehicles.filter((vehicle) => !vehicle.props.scheduled)
  // Each one's last fixes, for where it was at another's fix.
  const ids = new Set<string>()
  for (const { id, lon, lat, ts } of live) {
    ids.add(id)
    const track = tracks.get(id) ?? []
    if (track.at(-1)?.ts !== ts) tracks.set(id, [...track.filter((fix) => ts - fix.ts <= IN_STEP_MS), { lon, lat, ts }])
  }
  for (const id of tracks.keys()) if (!ids.has(id)) tracks.delete(id)
  const routed = live.filter((vehicle) => vehicle.props.route)
  const seen = new Set<string>()
  for (const vehicle of live) {
    if (vehicle.props.route) continue
    const held = runs.get(vehicle.id)
    // Moving the same way, in the same place at once; once in step, standing beside it together too.
    const beside = (other: T) =>
      other.props.mode === vehicle.props.mode &&
      other.props.network !== vehicle.props.network &&
      Math.abs(vehicle.ts - other.ts) <= IN_STEP_MS &&
      (held?.with === other.id && held.fixes >= IN_STEP_FIXES
        ? metresAtOnce(vehicle, other, tracks) < 2 * IN_STEP_M
        : metresAtOnce(vehicle, other, tracks) < IN_STEP_M && (vehicle.spd ?? 0) >= MOVING_KMH && (other.spd ?? 0) >= MOVING_KMH && sameWay(vehicle, other))
    const twin = routed.find((other) => other.id === held?.with && beside(other)) ?? routed.find(beside)
    if (!twin) continue
    seen.add(vehicle.id)
    const fixes = held?.with !== twin.id ? 1 : held.ts === vehicle.ts ? held.fixes : held.fixes + 1
    runs.set(vehicle.id, { with: twin.id, fixes, ts: vehicle.ts })
    if (fixes >= IN_STEP_FIXES) dropped.add(vehicle)
  }
  for (const id of runs.keys()) if (!seen.has(id)) runs.delete(id)
}

/** The vehicles with each one's twins left out; `inStep` carries the route-less ones' runs in step between refreshes. */
export function withoutTwins<T extends Vehicle>(vehicles: readonly T[], inStep: InStep = inStepState()): T[] {
  const dropped = new Set<T>()
  inStepTwins(vehicles, inStep, dropped)
  // The trips live vehicles run, with their route and kind (two towns' timetables may number trips alike): no stand-in for them.
  const tripOf = (vehicle: T) => vehicle.props.trip && `${vehicle.props.mode}|${vehicle.props.route}|${vehicle.props.trip}`
  const running = new Set(vehicles.filter((vehicle) => !vehicle.props.scheduled).map(tripOf).filter(Boolean))
  for (const vehicle of vehicles) if (vehicle.props.scheduled && vehicle.props.trip && running.has(tripOf(vehicle))) dropped.add(vehicle)
  // Only vehicles of one route under one number can be twins: compared within those groups.
  const groups = new Map<string, T[]>()
  for (const vehicle of vehicles) {
    if (!vehicle.label || !vehicle.props.route) continue
    const key = `${vehicle.props.mode}|${vehicle.props.route}|${vehicle.label}`
    const group = groups.get(key)
    if (group) group.push(vehicle)
    else groups.set(key, [vehicle])
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue
    // Best first, so each kept vehicle swallows the twins worse than it.
    group.sort((a, b) => (better(a, b) ? -1 : 1))
    for (let i = 0; i < group.length; i++) {
      if (dropped.has(group[i])) continue
      for (let j = i + 1; j < group.length; j++) {
        if (!dropped.has(group[j]) && metres(group[i], group[j]) < TWIN_M && sameWay(group[i], group[j]) && oneVehicle(group[i], group[j])) dropped.add(group[j])
      }
    }
  }
  return dropped.size ? vehicles.filter((vehicle) => !dropped.has(vehicle)) : [...vehicles]
}

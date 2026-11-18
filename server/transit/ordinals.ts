/**
 * Feeds that do not say which vehicle is which (Rēzekne's, Latvia's regional buses'): the adapter
 * names each "the first bus on route 15" by its row in the file (shared/adapters/transit.ts), and the
 * rows change order. Read as they come, two buses of a route swapped names, each icon slid across
 * town to the other bus and back, the two drawn driving together, and a parked one woke as the other
 * drove. Here each keeps its name by where it was: every bus of a route takes the name of the one
 * last seen nearest it, nearest pairs first; one that cannot have come from any of them takes a name
 * none of them has.
 */

/** Faster than this between two fixes no bus goes: not the same one. */
const TOP_MPS = 35
/** Added to how far one could have gone: GPS jumps, a fix late in the file. */
const SLACK_M = 300
/** Unseen this long, a name is free again. */
const FORGET_MS = 10 * 60_000

/** "transit:rezekne:2-15-1": named by its row, the group's name and then its place in it. */
const BY_ROW = /^(.*-)(\d+)$/

/** Carried on along its last heading no longer than this when guessing where a bus is now. */
const AHEAD_MS = 60_000

interface Seen {
  lon: number
  lat: number
  at: number
  /** Degrees per millisecond, from its last two fixes; 0 for a new one. */
  vlon: number
  vlat: number
}

function metres(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const k = Math.cos((((lat1 + lat2) / 2) * Math.PI) / 180)
  return Math.hypot((lon2 - lon1) * 111_320 * k, (lat2 - lat1) * 110_540)
}

export class RowNames {
  private readonly seen = new Map<string, Seen>()

  /** Renames, in place, the vehicles named by their row (no fleet number of their own) after the ones last seen nearest them. */
  keep<T extends { id: string; lon: number; lat: number; props: { vehicle?: string | null } }>(vehicles: readonly T[], now: number): void {
    const groups = new Map<string, T[]>()
    for (const vehicle of vehicles) {
      const row = vehicle.props.vehicle ? null : BY_ROW.exec(vehicle.id)
      if (!row) continue
      const group = groups.get(row[1])
      if (group) group.push(vehicle)
      else groups.set(row[1], [vehicle])
    }
    for (const [prefix, group] of groups) {
      // The names this route's buses had lately, and every bus that could be each of them.
      const before: [string, Seen][] = []
      for (const [id, seen] of this.seen) if (id.startsWith(prefix) && BY_ROW.exec(id)?.[1] === prefix && now - seen.at < FORGET_MS) before.push([id, seen])
      const pairs: { vehicle: T; id: string; d: number }[] = []
      for (const vehicle of group) {
        for (const [id, seen] of before) {
          const dt = Math.max(0, now - seen.at)
          if (metres(seen.lon, seen.lat, vehicle.lon, vehicle.lat) > (TOP_MPS * dt) / 1000 + SLACK_M) continue
          // Paired by where each would be now, not where it was: else a bus close behind another takes its name.
          const ahead = Math.min(dt, AHEAD_MS)
          pairs.push({ vehicle, id, d: metres(seen.lon + seen.vlon * ahead, seen.lat + seen.vlat * ahead, vehicle.lon, vehicle.lat) })
        }
      }
      pairs.sort((a, b) => a.d - b.d)
      const named = new Map<T, string>()
      const taken = new Set<string>()
      for (const { vehicle, id } of pairs) {
        if (named.has(vehicle) || taken.has(id)) continue
        named.set(vehicle, id)
        taken.add(id)
      }
      // New ones: the first number neither taken now nor lately another's.
      const used = new Set([...taken, ...before.map(([id]) => id)])
      let next = 1
      for (const vehicle of group) {
        if (named.has(vehicle)) continue
        while (used.has(`${prefix}${next}`)) next++
        named.set(vehicle, `${prefix}${next}`)
        used.add(`${prefix}${next}`)
      }
      for (const [vehicle, id] of named) {
        vehicle.id = id
        const last = taken.has(id) ? this.seen.get(id) : undefined
        const dt = last ? now - last.at : 0
        this.seen.set(id, {
          lon: vehicle.lon,
          lat: vehicle.lat,
          at: now,
          vlon: last && dt > 0 ? (vehicle.lon - last.lon) / dt : 0,
          vlat: last && dt > 0 ? (vehicle.lat - last.lat) / dt : 0,
        })
      }
    }
    if (this.seen.size > 5000 || Math.random() < 0.01) for (const [id, seen] of this.seen) if (now - seen.at > FORGET_MS) this.seen.delete(id)
  }
}

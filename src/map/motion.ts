import type { Entity, EntityKind } from '../../shared/entity'
import { advance } from '../../shared/geo/sphere'
import { rewound } from '../state/rewind'

/** Never project further ahead than this: a target that stopped reporting should not fly on forever. */
const MAX_EXTRAPOLATION_S = 25

/**
 * Vehicles that keep to a road or a track glide from where they are drawn to each new fix,
 * instead of being carried on along their heading: projected ahead in a straight line they leave
 * the street on the first bend and jump back when the next fix arrives. The value is the shortest
 * glide, about the feed's refresh; how long one really takes is worked out from the vehicle's speed.
 */
const GLIDE_MS: Partial<Record<EntityKind, number>> = { transit: 2000, train: 4000 }
/** The pace of a vehicle seen moving for the first time with no speed of its own, m/s. */
const FIRST_MPS = 8
/**
 * Never faster than this, m/s: a fix that changed twice in quick succession (vehicles report when
 * they like, not with the file), or a speed the feed got wrong, made a bus race 200 m in 3 s.
 */
const TOP_MPS: Partial<Record<EntityKind, number>> = { transit: 20, train: 45 }
/** Never stretch one glide past this: a vehicle that went quiet catches up rather than crawls. */
const MAX_GLIDE_MS = 30_000
/** A step back shorter than this is the GPS wavering at a stop, not the vehicle reversing: it stays put. */
const JITTER_M = 30
/** A jump longer than this is a vehicle seen again after a gap, not motion: it is shown there at once. */
const TELEPORT_M = 2000
/**
 * A fix this far behind where it is drawn, the way it is heading, is a late fix or the vehicle
 * having been drawn a little ahead: it waits there rather than sliding back. Still behind after
 * HOLD_MS, the drawing was wrong, and it is eased back to the fix in one short glide. Further back
 * than this it is put at the fix at once rather than driven backwards across whatever lies between.
 */
const HOLD_BACK_M = 300
const HOLD_MS = 15_000

interface Glide {
  /** The way from where it was drawn to its latest fix: two points, or the bends of its route between. */
  points: [number, number][]
  /** Metres from the first point to each one. */
  walked: number[]
  /** When the glide began, and how long it takes: the way's length at the vehicle's own speed. */
  at: number
  duration: number
  /** The fix it is gliding to, by its time, so a new fix is noticed. */
  ts: number
  /** When its position last changed, by the feed's clock (NaN until it has): many feeds repeat a fix for several refreshes. */
  moved: number
  /** Last asked about, for forgetting vehicles that have gone. */
  seen: number
  /** Its route on from the latest fix (TransitProps.ahead), and how fast it goes, m/s: for keeping it moving until the next fix. */
  ahead: Pick<Glide, 'points' | 'walked'> | null
  speed: number
  /** Since when it has waited for a fix that landed behind it, or 0. */
  held: number
}

/**
 * How far, and for how long, a vehicle is carried on along its route past its latest fix. Under the
 * jitter allowance, so when the real fix lands a little behind, the vehicle waits for it rather than
 * sliding back.
 */
const PREDICT_M = 25
const PREDICT_MS = 8000

const glides = new Map<string, Glide>()
let lastSweep = 0

function metres(a: [number, number], b: [number, number]): number {
  const k = Math.cos(((a[1] + b[1]) / 2) * (Math.PI / 180))
  return Math.hypot((b[0] - a[0]) * k, b[1] - a[1]) * 111_320
}

function track(points: [number, number][]): Pick<Glide, 'points' | 'walked'> {
  const walked = [0]
  for (let i = 1; i < points.length; i++) walked.push(walked[i - 1] + metres(points[i - 1], points[i]))
  return { points, walked }
}

/**
 * Where along its glide a vehicle is, and which way that stretch runs (degrees from north). Past the
 * end of the glide, before the next fix, it keeps on along its route ahead at its own speed, a
 * little: no further than PREDICT_M and for no longer than PREDICT_MS.
 */
function along(glide: Glide, now: number): { at: [number, number]; trk: number | null } {
  const over = now - glide.at - glide.duration
  if (over > 0 && glide.ahead && glide.speed > 0) {
    const d = Math.min(PREDICT_M, (glide.speed * Math.min(over, PREDICT_MS)) / 1000, glide.ahead.walked[glide.ahead.walked.length - 1])
    if (d > 0) return pointOn(glide.ahead, d)
  }
  const f = Math.min(1, Math.max(0, (now - glide.at) / glide.duration))
  // At an even pace: eased at both ends, each glide stopped dead at every fix and set off again, a
  // bus lurching forward every few seconds.
  return pointOn(glide, f * glide.walked[glide.walked.length - 1])
}

/** The point d metres along a track, and which way the track runs there. */
function pointOn(track: Pick<Glide, 'points' | 'walked'>, d: number): { at: [number, number]; trk: number | null } {
  const { points, walked } = track
  let i = 1
  while (i < points.length - 1 && walked[i] < d) i++
  const [a, b] = [points[i - 1] ?? points[0], points[i] ?? points[0]]
  const span = walked[i] - walked[i - 1] || 1
  const g = Math.min(1, Math.max(0, (d - walked[i - 1]) / span))
  const k = Math.cos(a[1] * (Math.PI / 180))
  const trk = a === b || (a[0] === b[0] && a[1] === b[1]) ? null : ((Math.atan2((b[0] - a[0]) * k, b[1] - a[1]) * 180) / Math.PI + 360) % 360
  return { at: [a[0] + (b[0] - a[0]) * g, a[1] + (b[1] - a[1]) * g], trk }
}

/** Is the step from a to b backwards for something heading `trk` (degrees from north)? */
function backwards(a: [number, number], b: [number, number], trk: number | undefined): boolean {
  if (trk === undefined) return false
  const k = Math.cos(a[1] * (Math.PI / 180))
  const rad = (trk * Math.PI) / 180
  return (b[0] - a[0]) * k * Math.sin(rad) + (b[1] - a[1]) * Math.cos(rad) < 0
}

/** A stretch of route the feed gave a vehicle (TransitProps.path or .ahead), if it gave one. */
function routeProp(entity: Entity, name: 'path' | 'ahead'): [number, number][] | null {
  const value = (entity.props as Record<string, unknown> | undefined)?.[name]
  return Array.isArray(value) && value.length >= 2 ? (value as [number, number][]) : null
}

/**
 * The way from where a vehicle is drawn to its new fix: along the street it took where the feed
 * says, joined at the stretch of that street nearest to where it is drawn (it may already be a little
 * way along it, past a bend), else straight. Exported for tests.
 */
export function wayFrom(drawn: [number, number], path: [number, number][] | null, fix: [number, number]): [number, number][] {
  if (!path) return [drawn, fix]
  // On from the end of the stretch it is on: never back to that stretch's start.
  return [drawn, ...path.slice(nearestOn(drawn, path).from)]
}

/**
 * The stretch of a path nearest a point (the index of its end), how far off it the point is, and how
 * much of the path is left on from there, in metres.
 */
function nearestOn(drawn: [number, number], path: [number, number][]): { from: number; off: number; left: number } {
  let from = 1
  let best = Infinity
  let rest = 0
  const k = Math.cos(drawn[1] * (Math.PI / 180))
  for (let i = 1; i < path.length; i++) {
    const [a, b] = [path[i - 1], path[i]]
    const [dx, dy] = [(b[0] - a[0]) * k, b[1] - a[1]]
    const len = dx * dx + dy * dy
    const f = len === 0 ? 0 : Math.max(0, Math.min(1, (((drawn[0] - a[0]) * k) * dx + (drawn[1] - a[1]) * dy) / len))
    const d = metres(drawn, [a[0] + f * (b[0] - a[0]), a[1] + f * (b[1] - a[1])])
    // The first of equally near stretches: a line that doubles back is joined where it is drawn, not on its way back.
    if (d < best - 0.5) [best, from, rest] = [d, i, (1 - f) * metres(a, b)]
  }
  let left = rest
  for (let i = from + 1; i < path.length; i++) left += metres(path[i - 1], path[i])
  return { from, off: best, left }
}

/**
 * Drawn this near the way the feed says a vehicle went, short of its end, it is going on along it,
 * whatever the new fix's own heading says: round a terminus loop or a sharp bend between two fixes
 * the fix lies behind the vehicle by its heading, and is still ahead along the street.
 */
const ON_PATH_M = 20
/** Exported for tests. */
export function aheadOnPath(drawn: [number, number], path: [number, number][] | null): boolean {
  if (!path) return false
  const { off, left } = nearestOn(drawn, path)
  return off < ON_PATH_M && left > 2
}

/**
 * How long to take over a way this long: at the speed the vehicle reports, or else at the pace it
 * actually covered it, from one changed fix to the next. Either way about as fast as it really goes,
 * not the whole way in one refresh when the feed only moved it every half minute.
 */
function durationFor(length: number, entity: Entity, sinceMoved: number, shortest: number): number {
  const speed = entity.spd ?? 0
  // Its first move since the page opened: how long it took is not known yet, so at a town bus's pace.
  const ms = speed > 1 ? (length / speed) * 1000 : Number.isNaN(sinceMoved) ? (length / FIRST_MPS) * 1000 : sinceMoved
  return Math.min(MAX_GLIDE_MS, Math.max(shortest, ms, (length / (TOP_MPS[entity.kind] ?? Infinity)) * 1000))
}

function glideOf(entity: Entity, now: number, shortest: number): Glide {
  const fix: [number, number] = [entity.lon, entity.lat]
  let glide = glides.get(entity.id)
  if (!glide) {
    glide = { ...track([fix]), at: now, duration: shortest, ts: entity.ts, moved: NaN, seen: now, ahead: null, speed: 0, held: 0 }
    glides.set(entity.id, glide)
  }
  glide.seen = now
  // A fix older than the one it is gliding to (a feed answering late, a cached copy) says nothing new.
  if (entity.ts > glide.ts) {
    const { at: drawn } = along(glide, now)
    const last = glide.points[glide.points.length - 1]
    const changed = last[0] !== fix[0] || last[1] !== fix[1]
    const sinceMoved = entity.ts - glide.moved
    if (changed) glide.moved = entity.ts
    const step = metres(drawn, fix)
    glide.ts = entity.ts
    const ahead = routeProp(entity, 'ahead')
    // Behind where it is drawn, by its heading, unless it is drawn on the way it went, short of the fix.
    const back = changed && !aheadOnPath(drawn, routeProp(entity, 'path')) && backwards(drawn, fix, entity.trk)
    if (!changed) {
      // The same fix again: carry on with the glide under way. A vehicle stood still that long has
      // stopped: where it is drawn, rather than drawn back to the fix from as far on as it was carried.
      if (sinceMoved > PREDICT_MS && glide.speed > 0) Object.assign(glide, track([along(glide, now).at]), { at: now, duration: shortest, ahead: null, speed: 0 })
    } else if (step > TELEPORT_M) Object.assign(glide, track([fix]), { at: now, duration: shortest, ahead: null, speed: 0, held: 0 })
    else if (back && (step < JITTER_M || (step < HOLD_BACK_M && now - (glide.held || now) < HOLD_MS))) {
      // Holds still rather than twitching back a few metres, or sliding back on a late fix.
      Object.assign(glide, track([drawn]), { at: now, duration: shortest, ahead: null, speed: 0, held: glide.held || now })
    } else if (back && step >= HOLD_BACK_M) Object.assign(glide, track([fix]), { at: now, duration: shortest, ahead: null, speed: 0, held: 0 })
    // Still behind after HOLD_MS: the drawing was wrong. Eased back to the fix, a short way, rather than jumped.
    else if (back) Object.assign(glide, track([drawn, fix]), { at: now, duration: shortest, ahead: null, speed: 0, held: 0 })
    else {
      const way = track(wayFrom(drawn, routeProp(entity, 'path'), fix))
      const length = way.walked[way.walked.length - 1]
      const duration = durationFor(length, entity, sinceMoved, shortest)
      // Its pace: what the feed says, else what it just covered; none if it barely moved.
      const speed = (entity.spd ?? 0) > 1 ? entity.spd! : length > 5 ? (length / duration) * 1000 : 0
      Object.assign(glide, way, { at: now, duration, ahead: ahead ? track(ahead) : null, speed, held: 0 })
    }
  }
  // Now and then, forget vehicles not drawn for a few minutes.
  if (now - lastSweep > 60_000) {
    lastSweep = now
    for (const [id, old] of glides) if (now - old.seen > 300_000) glides.delete(id)
  }
  return glide
}

/** Which way a vehicle is pointing right now: along the bend it is gliding round, else its reported course. */
export function headingAt(entity: Entity, now: number): number | undefined {
  const shortest = GLIDE_MS[entity.kind]
  if (!shortest || rewound(entity.kind)) return entity.trk
  return along(glideOf(entity, now, shortest), now).trk ?? entity.trk
}

/**
 * Where an entity is right now. Buses, trams and trains glide between their fixes (see GLIDE_MS);
 * aircraft and ships are carried forward from their last reported position along their last
 * reported course, which is what makes their icons move between polls.
 */
export function positionAt(entity: Entity, now: number): [number, number] {
  // A frame from the past shows where things were, not where they were headed.
  if (rewound(entity.kind)) return [entity.lon, entity.lat]
  const shortest = GLIDE_MS[entity.kind]
  if (shortest) return along(glideOf(entity, now, shortest), now).at
  if (entity.spd === undefined || entity.trk === undefined || entity.spd < 1) return [entity.lon, entity.lat]
  const seconds = Math.min(MAX_EXTRAPOLATION_S, Math.max(0, (now - entity.ts) / 1000))
  return advance(entity.lon, entity.lat, entity.trk, entity.spd * seconds)
}

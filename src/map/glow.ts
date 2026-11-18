import type { Map as MapLibreMap } from 'maplibre-gl'

const DEG = Math.PI / 180

/** The point `distance` degrees of arc from [lon, lat] on the bearing `bearing` (degrees from north), [lon, lat]. */
export function destination([lon, lat]: [number, number], distance: number, bearing: number): [number, number] {
  const φ = lat * DEG, δ = distance * DEG, θ = bearing * DEG
  const φ2 = Math.asin(Math.sin(φ) * Math.cos(δ) + Math.cos(φ) * Math.sin(δ) * Math.cos(θ))
  const λ2 = lon * DEG + Math.atan2(Math.sin(θ) * Math.sin(δ) * Math.cos(φ), Math.cos(δ) - Math.sin(φ) * Math.sin(φ2))
  return [((λ2 / DEG + 540) % 360) - 180, φ2 / DEG]
}

/**
 * Arc out from the middle of the view the edge is looked for in, degrees: from where the side facing the camera
 * is told, by the coarse step, pinned to the fine one (a few tenths of a px on a globe filling the screen); and
 * the small step the screen's stretch is measured over. The far side runs over half a turn of any way, so a coarse
 * step under that can never jump across it and land on the facing side again.
 */
const FROM = 1
const STEP = 30
const FINE = 0.02
const NUDGE = 0.01
/**
 * Ways out from the middle of the view the edge is looked for along, degrees from the camera's bearing; the ones
 * between them too when too few of those reach it (tilted, only the ways up the screen meet the horizon).
 */
const WAYS = [0, 45, 90, 135, 180, 225, 270, 315]
const BETWEEN = WAYS.map((w) => w + 22.5)

type Screen = { x: number; y: number }
/** An ellipse with its axes along the screen's: [x, y, half width, half height], px. */
export type Rim = [number, number, number, number]

/** Solves the square system `m` (each row its coefficients and then its right side) in place, or null if singular. */
function solve(m: number[][]): number[] | null {
  const n = m.length
  for (let c = 0; c < n; c++) {
    let pivot = c
    for (let r = c + 1; r < n; r++) if (Math.abs(m[r][c]) > Math.abs(m[pivot][c])) pivot = r
    ;[m[c], m[pivot]] = [m[pivot], m[c]]
    if (Math.abs(m[c][c]) < 1e-9) return null
    for (let r = 0; r < n; r++) {
      if (r === c) continue
      const f = m[r][c] / m[c][c]
      for (let k = c; k <= n; k++) m[r][k] -= f * m[c][k]
    }
  }
  return m.map((row, r) => row[n] / row[r])
}

/**
 * An ellipse with its axes along the screen's through points, by least squares: x² + B y² + C x + D y + E = 0.
 * Null for fewer than four points, or points no such ellipse goes through; `width` is the screen's, px.
 */
export function fitEllipse(points: Screen[], width?: number): Rim | null {
  if (points.length < 4) return null
  // Centred on their mean, so the sums stay small.
  const mx = points.reduce((s, p) => s + p.x, 0) / points.length
  const my = points.reduce((s, p) => s + p.y, 0) / points.length
  const m = [0, 1, 2, 3].map(() => [0, 0, 0, 0, 0])
  for (const p of points) {
    const x = p.x - mx, y = p.y - my
    const row = [y * y, x, y, 1]
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 4; j++) m[i][j] += row[i] * row[j]
      m[i][4] -= row[i] * x * x
    }
  }
  const s = solve(m)
  if (!s) return null
  const [B, C, D, E] = s
  if (!B) return null
  const x = -C / 2, y = -D / (2 * B), F = x * x + B * y * y - E
  // Open up and down (B < 0) it is a hyperbola, the lower of its two arcs: seen from so low, tilted, that the
  // camera's own plane cuts the edge, which bends down off the screen's sides flatter than any ellipse.
  if (!(F * B > 0)) return null
  const a = Math.sqrt(Math.abs(F)), b = Math.sqrt(F / B), cx = mx + x
  const span = width ? Math.max(cx, width - cx, 1) : a
  // CSS keeps six figures: a half height past this would move the edge whole px.
  const tall = 20 * span
  if (B > 0 && (b <= tall || a <= span)) return [cx, my + y, a, b]
  // In its place, across the screen, an ellipse `tall` px high fitted to its top by least squares: how far it
  // drops `d` px to the side is d² / 2·round, and d⁴ / 8·round²·tall more, taken off first once `round` is known.
  const drop = (d2: number) => (B > 0 ? b * (1 - Math.sqrt(1 - d2 / (a * a))) : b * (Math.sqrt(1 + d2 / (a * a)) - 1))
  let round = Infinity, c0 = 0
  for (let pass = 0; pass < 2; pass++) {
    let n = 0, t = 0, tt = 0, h = 0, th = 0
    for (let i = 0; i <= 16; i++) {
      const d2 = ((span * i) / 16) ** 2, rise = drop(d2) - (d2 * d2) / (8 * round * round * tall)
      n++, t += d2, tt += d2 * d2, h += rise, th += d2 * rise
    }
    const c2 = (n * th - t * h) / (n * tt - t * t)
    if (!(c2 > 0)) return null
    round = 1 / (2 * c2)
    c0 = (h - c2 * t) / n
  }
  if (round * tall <= span * span) return null
  return [cx, my + y + (B > 0 ? -b : b) + c0 + tall, Math.sqrt(round * tall), tall]
}

/**
 * The Earth's edge on the screen, or null where it cannot be told. The edge is where the screen stops seeing the
 * ground face on: along each of eight ways out from the middle of the view, a small step along the way and one
 * across it turn the same way round on the screen on the side facing the camera, and the other way round on the
 * far side, which `project` draws through the globe. Only `project`, never `unproject`: that one reads the ground
 * back from the depth with the relief on, and lost the edge tens of px in from where it is drawn. The camera sees
 * the globe in perspective, so off the middle of the screen (tilted) its edge is a little oval: an ellipse is
 * fitted, not a circle. A way that runs under the camera turns round too where it passes the camera's own plane,
 * but there the screen's stretch blows up instead of dying away as at the edge, and the point lands thousands of
 * px off: such a way adds nothing.
 */
export function limb(center: [number, number], bearing: number, project: (lngLat: [number, number]) => Screen, width?: number): Rim | null {
  const edges: Screen[] = []
  const look = (turn: number) => {
    const way = bearing + turn
    // How much, and which way round, a small patch of ground is stretched on the screen there.
    const stretch = (arc: number) => {
      const p = project(destination(center, arc, way))
      const along = project(destination(center, arc + NUDGE, way))
      const across = project(destination(center, arc, way + NUDGE))
      return (along.x - p.x) * (across.y - p.y) - (along.y - p.y) * (across.x - p.x)
    }
    const face = stretch(FROM)
    const facing = Math.sign(face)
    if (!facing) return
    let lo = FROM
    // None yet: the edge is never right by the middle of the view.
    let hi = 0
    for (let arc = FROM + STEP; arc < 180; arc += STEP) {
      if (Math.sign(stretch(arc)) === facing) lo = arc
      else {
        hi = arc
        break
      }
    }
    if (!hi) return
    // Pinned between the last facing and the first not, halving.
    while (hi - lo > FINE) {
      const mid = (lo + hi) / 2
      if (Math.sign(stretch(mid)) === facing) lo = mid
      else hi = mid
    }
    // The edge squeezes the ground flat; the camera's plane stretches it without end.
    if (Math.abs(stretch(lo)) < Math.abs(face)) edges.push(project(destination(center, (lo + hi) / 2, way)))
  }
  WAYS.forEach(look)
  if (edges.length < 6) BETWEEN.forEach(look)
  return fitEllipse(edges, width)
}

/** The globe's half width, px, past which the rim gets no thicker. */
const RIM = 450

/**
 * The CSS for the air round the Earth seen from space: a thin blue rim along the edge, a little haze just in
 * from it, nothing over the rest of the globe, fading out into space a short way past it.
 */
export function glowBackground([x, y, r, ry]: Rim): string {
  // As thick as for a globe of the smaller half axis, never more than for one RIM px across; the stops are measured
  // along the half width and stretch with the ellipse up and down, so set by the longer axis to stay that thin.
  const thick = Math.min(r, ry, RIM) / Math.max(r, ry)
  const at = (k: number) => `${(r * (1 + (k - 1) * thick)).toFixed(1)}px`
  return (
    `radial-gradient(ellipse ${r.toFixed(1)}px ${ry.toFixed(1)}px at ${x.toFixed(1)}px ${y.toFixed(1)}px, ` +
    `rgba(120,175,255,0) ${at(0.93)}, rgba(120,175,255,0.18) ${at(0.985)}, rgba(175,215,255,0.85) ${at(1.002)}, ` +
    `rgba(95,150,255,0.38) ${at(1.018)}, rgba(70,120,240,0.12) ${at(1.045)}, rgba(60,100,220,0) ${at(1.09)})`
  )
}

/**
 * The zoom past which, on a map 1000 px high tilted all the way (60°), the Earth's edge is never on the screen: it
 * leaves the top at about 7.1. Each doubling of the height shows it one zoom further.
 */
const EDGE_ZOOM = 7.5

/**
 * Draws the rim on `element` (laid over the map, letting the pointer through) wherever the globe's edge is, as
 * the camera moves; nothing once the map is flat or the edge is out of reach. Returns a function that stops it.
 */
export function addGlow(map: MapLibreMap, element: HTMLElement): () => void {
  let frame = 0
  const draw = () => {
    frame = 0
    // Past it the edge is over the top of the screen however tilted, so not looked for at all (a few ms a frame).
    if (map.getProjection()?.type !== 'globe' || map.getZoom() > EDGE_ZOOM + Math.log2(map.getCanvas().clientHeight / 1000)) {
      element.style.background = 'none'
      return
    }
    const { lng, lat } = map.getCenter()
    const rim = limb([lng, lat], map.getBearing(), (lngLat) => map.project(lngLat), map.getCanvas().clientWidth)
    element.style.background = rim ? glowBackground(rim) : 'none'
  }
  // Once a frame at most, however many moves come in it.
  const queue = () => {
    if (!frame) frame = requestAnimationFrame(draw)
  }
  draw()
  map.on('move', queue)
  map.on('resize', queue)
  map.on('styledata', queue)
  map.on('projectiontransition', queue)
  return () => {
    cancelAnimationFrame(frame)
    map.off('move', queue)
    map.off('resize', queue)
    map.off('styledata', queue)
    map.off('projectiontransition', queue)
  }
}

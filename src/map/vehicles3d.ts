import type { Color } from '@deck.gl/core'
import { type CustomLayerInterface, type CustomRenderMethodInput, type Map as MapLibreMap, MercatorCoordinate } from 'maplibre-gl'
import type { TransitVehicle } from '../../shared/adapters/transit'
import { KIND_COLORS, type PinKind } from '../layers/pins'
import { onLane } from '../layers/transit'
import { serverNow } from '../runtime/clock'
import { getEntities } from '../runtime/entityStore'
import { isLayerOn, regionsOf, transitPick, useLayers } from '../state/layers'
import type { Train } from '../../shared/adapters/trains'
import { picked, trainShown } from '../../shared/transitPick'
import { headingAt, positionAt } from './motion'
import type { MapTheme } from './style'
import { vehiclesIn3d } from './threeD'

/**
 * Buses, trolleybuses, trams, minibuses and trains standing on the streets in 3D, close in with the
 * map tilted: each kind its own model in its own colour, at its real size, where its icon would be
 * (in its lane, gliding between its fixes) and turned the way it goes. Drawn by the map itself, in
 * the same depth as the city, so a house hides the bus behind it. One model a kind, drawn for every
 * vehicle of the kind at once.
 */
export const VEHICLES_3D_LAYER = 'vehicles-3d'

type Rgba = readonly [number, number, number, number]
const shade = ([r, g, b]: Color, k: number, a = 255): Rgba => [Math.min(255, r * k), Math.min(255, g * k), Math.min(255, b * k), a]
const GLASS: Rgba = [38, 50, 62, 255]
const DOOR: Rgba = [26, 32, 40, 255]
const TYRE: Rgba = [28, 30, 33, 255]
const HUB: Rgba = [150, 154, 160, 255]
const DARK: Rgba = [58, 62, 68, 255]
const ROOF: Rgba = [226, 228, 230, 255]
const KIT: Rgba = [196, 200, 205, 255]
const LAMP: Rgba = [244, 240, 220, 255]
const TAIL: Rgba = [196, 40, 36, 255]
const SIGN: Rgba = [255, 168, 40, 255]

type P3 = readonly [number, number, number]
/** A solid, metres: x along the vehicle (front +), y to its left, z up; its faces, each a flat polygon, and its colour. */
interface Solid {
  faces: P3[][]
  color: Rgba
}

/**
 * A block from x0 to x1, y0 to y1 and z0 to z1, without its bottom. Its top may run between other
 * x (a raked windscreen, a sloping nose) and stand in from the sides (a rounded roof).
 */
function block(x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, color: Rgba, top: { x0?: number; x1?: number; inset?: number } = {}): Solid {
  const [a, b, i] = [top.x0 ?? x0, top.x1 ?? x1, top.inset ?? 0]
  const foot: P3[] = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0]]
  const head: P3[] = [[a, y0 + i, z1], [b, y0 + i, z1], [b, y1 - i, z1], [a, y1 - i, z1]]
  return { color, faces: [head, ...foot.map((p, k) => [p, foot[(k + 1) % 4], head[(k + 1) % 4], head[k]])] }
}

/** A bar this thick from a to b: a trolley pole, a pantograph's arm, a mirror's stalk. */
function bar(a: P3, b: P3, thick: number, color: Rgba): Solid {
  const d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]]
  // Across it level, and across both.
  const u = Math.hypot(d[0], d[1]) > 1e-6 ? [d[1], -d[0], 0] : [1, 0, 0]
  const v = [d[1] * u[2] - d[2] * u[1], d[2] * u[0] - d[0] * u[2], d[0] * u[1] - d[1] * u[0]]
  const [lu, lv] = [thick / 2 / Math.hypot(...u), thick / 2 / Math.hypot(...v)]
  const ring = (p: P3): P3[] =>
    [[1, 1], [-1, 1], [-1, -1], [1, -1]].map(([su, sv]) => [p[0] + u[0] * su * lu + v[0] * sv * lv, p[1] + u[1] * su * lu + v[1] * sv * lv, p[2] + u[2] * su * lu + v[2] * sv * lv])
  const [ra, rb] = [ring(a), ring(b)]
  return { color, faces: [ra, rb, ...ra.map((p, k) => [p, ra[(k + 1) % 4], rb[(k + 1) % 4], rb[k]])] }
}

/** A wheel at x this big round, its tyre from y0 out to y1, and its hub on the outside. */
function wheel(x: number, y0: number, y1: number, r: number): Solid[] {
  const ring = (y: number, rr: number): P3[] => Array.from({ length: 8 }, (_, k) => [x + Math.cos(((k + 0.5) * Math.PI) / 4) * rr, y, r + Math.sin(((k + 0.5) * Math.PI) / 4) * rr])
  const [inner, outer] = [ring(y0, r), ring(y1, r)]
  return [
    { color: TYRE, faces: [outer, ...inner.map((p, k) => [p, inner[(k + 1) % 8], outer[(k + 1) % 8], outer[k]])] },
    { color: HUB, faces: [ring(y1 + Math.sign(y1 - y0) * 0.01, r * 0.5)] },
  ]
}

/** The other way round, front to back: the tail section of a tram or a train, its cab at the back. */
const mirror = (solids: Solid[]): Solid[] => solids.map(({ faces, color }) => ({ color, faces: faces.map((face) => face.map(([x, y, z]): P3 => [-x, y, z])) }))

interface Shell {
  x0: number
  x1: number
  /** Half its width. */
  w: number
  color: Rgba
  /** Heights: the panels' foot, the windows' sill and head, the top of the roof. */
  floor: number
  belt: number
  head: number
  roof: number
  wheels: number[]
  r: number
  /** How far apart the pillars between the windows stand. */
  pane: number
  /** An end left open for a windscreen rather than closed by a pillar. */
  front?: boolean
  back?: boolean
}

/**
 * A body: its dark underframe, the panels below the windows cut round the wheel arches where the
 * wheels reach up into them, the wheels, the band of windows split by pillars, and the roof.
 */
function shell({ x0, x1, w, color, floor, belt, head, roof, wheels, r, pane, front, back }: Shell): Solid[] {
  const out: Solid[] = [block(x0 + 0.15, x1 - 0.15, -w + 0.28, w - 0.28, r * 0.5, belt - 0.05, DARK)]
  const arches = 2 * r + 0.06 > floor ? [...wheels].sort((a, b) => a - b).map((x) => [x - r - 0.12, x + r + 0.12]) : []
  let from = x0
  for (const [a, b] of [...arches, [x1, x1]]) {
    if (a > from) out.push(block(from, a, -w, w, floor, belt, color))
    if (b > a && 2 * r + 0.08 < belt) out.push(block(a, b, -w, w, 2 * r + 0.08, belt, color))
    from = b
  }
  for (const x of wheels) out.push(...wheel(x, -w + 0.3, -w + 0.04, r), ...wheel(x, w - 0.3, w - 0.04, r))
  out.push(block(x0 + 0.04, x1 - 0.04, -w + 0.03, w - 0.03, belt, head, GLASS))
  for (let x = x0 + pane; x < x1 - pane / 2; x += pane) out.push(block(x - 0.07, x + 0.07, -w, w, belt, head, color))
  for (const [a, b, open] of [[x1 - 0.16, x1, front], [x0, x0 + 0.16, back]] as const) {
    if (open) out.push(block(a, b, -w, -w + 0.1, belt, head, color), block(a, b, w - 0.1, w, belt, head, color))
    else out.push(block(a, b, -w, w, belt, head, color))
  }
  out.push(block(x0, x1, -w, w, head, head + 0.14, color), block(x0, x1, -w, w, head + 0.14, roof, ROOF, { x0: x0 + 0.15, x1: x1 - 0.15, inset: 0.14 }))
  return out
}

/** Doors at each x this wide, from z0 to z1, on the right (kerb) side or both: their glass leaves proud of the side, the seam between them. */
function doors(xs: number[], width: number, w: number, z0: number, z1: number, both = false): Solid[] {
  return xs.flatMap((x) =>
    (both ? [-1, 1] : [-1]).flatMap((side) => [
      block(x - width / 2, x + width / 2, side * (w - 0.05), side * (w + 0.03), z0, z1, DOOR),
      block(x - 0.03, x + 0.03, side * w, side * (w + 0.05), z0, z1, DARK),
    ]),
  )
}

/** A pair of lamps, one either side y0 to y1 out from the middle, over x0 to x1 and z0 to z1. */
const lamps = (x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, color: Rgba, top: { x0?: number; x1?: number } = {}): Solid[] => [
  block(x0, x1, y0, y1, z0, z1, color, top),
  block(x0, x1, -y1, -y0, z0, z1, color, top),
]

/** A mirror on its stalk at either front corner, at x, out from the side w, its glass from z up. */
const mirrors = (x: number, w: number, z: number): Solid[] =>
  [-1, 1].flatMap((side) => [
    bar([x - 0.1, side * (w - 0.05), z + 0.4], [x + 0.2, side * (w + 0.25), z + 0.5], 0.05, DARK),
    block(x + 0.14, x + 0.24, side * (w + 0.12), side * (w + 0.34), z, z + 0.55, DARK),
  ])

/** A city bus, 12 m: a flat front with a deep windscreen, a band of windows, three doors on the kerb side, wheels in their arches. */
function cityBus(color: Rgba): Solid[] {
  const [x0, x1, w] = [-6, 6, 1.275]
  return [
    ...shell({ x0, x1, w, color, floor: 0.3, belt: 1.15, head: 2.6, roof: 3.0, wheels: [x0 + 3.4, x1 - 2.7], r: 0.5, pane: 1.45, front: true }),
    // The windscreen down almost to the bumper, the destination sign above it, lamps and bumper.
    block(x1 - 0.03, x1 + 0.02, -w + 0.08, w - 0.08, 0.9, 2.62, GLASS),
    block(x1 - 0.02, x1 + 0.04, -w + 0.3, w - 0.3, 2.64, 2.86, SIGN),
    ...lamps(x1 - 0.02, x1 + 0.04, 0.75, 1.15, 0.55, 0.72, LAMP),
    block(x1 - 0.1, x1 + 0.07, -w, w, 0.26, 0.5, DARK),
    ...mirrors(x1, w, 1.95),
    // At the back a smaller window, the route number over it, the tail lamps.
    block(x0 - 0.02, x0 + 0.03, -w + 0.25, w - 0.25, 1.65, 2.5, GLASS),
    block(x0 - 0.03, x0 + 0.02, -0.45, 0.45, 2.64, 2.84, SIGN),
    ...lamps(x0 - 0.03, x0 + 0.02, 0.85, 1.2, 0.7, 1.05, TAIL),
    block(x0 - 0.07, x0 + 0.1, -w, w, 0.26, 0.5, DARK),
    ...doors([x1 - 1.1, 0.6, x0 + 1.65], 1.25, w, 0.35, 2.55),
  ]
}

/** A minibus, a van: the bonnet low in front, the windscreen raked back over it, a high roof, the sliding door on the right. */
function minibus(color: Rgba): Solid[] {
  const [x0, x1, w] = [-3.5, 3.5, 1.02]
  return [
    // The underframe, and the wheels a hair proud of the panels, as a van's are.
    block(x0 + 0.3, x1 - 0.4, -w + 0.2, w - 0.2, 0.2, 0.5, DARK),
    ...[-2.25, 2.35].flatMap((x) => [...wheel(x, -w + 0.22, -w - 0.01, 0.38), ...wheel(x, w - 0.22, w + 0.01, 0.38)]),
    block(x0, x1, -w, w, 0.38, 1.12, color, { x1: x1 - 0.25 }),
    block(x0, 2.3, -w, w, 1.12, 2.3, color, { x1: 1.6 }),
    block(x0, 1.62, -w, w, 2.3, 2.6, color, { x1: 1.3, inset: 0.1 }),
    block(1.8, 2.34, -w + 0.06, w - 0.06, 1.12, 2.2, GLASS, { x0: 1.16, x1: 1.7 }),
    // The side windows, back to front up to the windscreen pillar, split by pillars; the sliding door's seams.
    block(-3.2, 2.05, -w - 0.02, w + 0.02, 1.35, 2.08, GLASS, { x1: 1.62 }),
    ...[-1.85, -0.45, 0.95].map((x) => block(x - 0.06, x + 0.06, -w - 0.03, w + 0.03, 1.35, 2.08, color)),
    ...[-0.45, 0.95].map((x) => block(x - 0.02, x + 0.02, -w - 0.035, -w + 0.1, 0.45, 1.35, DARK)),
    // The grille and lamps on the sloping front, bumpers, mirrors; at the back its window and tall tail lamps.
    block(3.3, 3.46, -0.55, 0.55, 0.62, 1.0, DARK, { x0: 3.17, x1: 3.33 }),
    ...lamps(3.28, 3.4, 0.6, 0.92, 0.85, 1.0, LAMP, { x0: 3.23, x1: 3.35 }),
    block(3.35, 3.58, -w, w, 0.3, 0.55, DARK),
    block(x0 - 0.08, x0 + 0.1, -w, w, 0.3, 0.55, DARK),
    ...mirrors(2.0, w, 1.45),
    block(x0 - 0.02, x0 + 0.02, -w + 0.15, w - 0.15, 1.4, 2.1, GLASS),
    ...lamps(x0 - 0.03, x0 + 0.01, w - 0.18, w - 0.04, 0.9, 1.9, TAIL),
  ]
}

/** A pantograph on the roof at z: its frame, two arms folded at the knee, and the bar on top along the wire. */
const pantograph = (z: number): Solid[] => [
  block(-0.9, 0.9, -0.7, 0.7, z, z + 0.12, DARK),
  ...[-0.3, 0.3].flatMap((y) => [bar([-0.7, y, z + 0.12], [0.45, y * 0.5, z + 0.8], 0.06, DARK), bar([0.45, y * 0.5, z + 0.8], [-0.25, 0, z + 1.4], 0.06, DARK)]),
  block(-0.4, -0.1, -0.85, 0.85, z + 1.38, z + 1.46, DARK),
]

/** A tram's front section: low floor, big windows, two doors, the cab's nose sloping back under a raked windscreen. */
function tramHead(color: Rgba): Solid[] {
  const w = 1.25
  return [
    ...shell({ x0: -4.8, x1: 3.9, w, color, floor: 0.25, belt: 1.0, head: 2.6, roof: 3.3, wheels: [-2.9, 1.9], r: 0.33, pane: 1.25, front: true }),
    block(3.9, 4.8, -w, w, 0.25, 1.0, color, { x1: 4.65, inset: 0.12 }),
    block(3.86, 4.66, -w + 0.04, w - 0.04, 1.0, 2.6, GLASS, { x1: 4.1, inset: 0.18 }),
    block(3.88, 4.16, -w + 0.16, w - 0.16, 2.6, 3.1, color, { x1: 3.95, inset: 0.1 }),
    block(4.1, 4.2, -0.75, 0.75, 2.64, 2.86, SIGN, { x0: 4.03, x1: 4.12 }),
    ...lamps(4.6, 4.77, 0.7, 1.0, 0.6, 0.75, LAMP, { x1: 4.75 }),
    block(4.7, 4.86, -w + 0.1, w - 0.1, 0.22, 0.4, DARK),
    ...doors([-0.6, 3.1], 1.2, w, 0.3, 2.5),
    block(-3.5, 1.5, -0.8, 0.8, 3.3, 3.55, KIT, { x0: -3.4, x1: 1.4, inset: 0.06 }),
  ]
}

/** A tram's middle section: two doors, the joints to the sections either side, and the pantograph. */
function tramMid(color: Rgba): Solid[] {
  const w = 1.25
  return [
    ...shell({ x0: -4.8, x1: 4.8, w, color, floor: 0.25, belt: 1.0, head: 2.6, roof: 3.3, wheels: [-3, 3], r: 0.33, pane: 1.25 }),
    ...doors([-1.6, 1.6], 1.2, w, 0.3, 2.5),
    block(4.8, 5.3, -1.05, 1.05, 0.4, 3.0, DARK),
    block(-5.3, -4.8, -1.05, 1.05, 0.4, 3.0, DARK),
    ...pantograph(3.3),
  ]
}

const TRAIN = { w: 1.5, floor: 1.05, belt: 1.55, head: 2.75, roof: 4.1, r: 0.46, pane: 1.5 }
/** A train car's four axles, two to each bogie at ± 9.8 m. */
const AXLES = [-11.05, -8.55, 8.55, 11.05]
/** The frames of its bogies along the wheels either side. */
const bogies = (w: number): Solid[] => [-9.8, 9.8].flatMap((x) => [-1, 1].map((side) => block(x - 1.6, x + 1.6, side * (w - 0.03), side * (w + 0.01), 0.36, 0.58, DARK)))

/** A train's leading car, 24.6 m: a cab nose raked back to the roof, doors on both sides, the gangway behind. */
function trainHead(color: Rgba): Solid[] {
  const { w } = TRAIN
  return [
    ...shell({ ...TRAIN, x0: -12.3, x1: 10.2, color, wheels: AXLES, front: true }),
    ...bogies(w),
    block(10.2, 12.3, -w, w, 1.05, 1.55, color, { x1: 12.05, inset: 0.1 }),
    block(10.2, 12.35, -w + 0.15, w - 0.15, 0.4, 1.05, shade(color, 0.75)),
    block(10.16, 12.05, -w + 0.06, w - 0.06, 1.55, 2.85, GLASS, { x1: 11.0, inset: 0.35 }),
    block(10.16, 11.0, -w + 0.04, w - 0.04, 2.85, 4.0, color, { x1: 10.3, inset: 0.3 }),
    ...lamps(12.0, 12.3, 0.9, 1.25, 1.15, 1.3, LAMP, { x1: 12.24 }),
    block(12.3, 12.6, -0.25, 0.25, 0.7, 0.95, DARK),
    ...doors([-7.2, 6.4], 1.3, w, 1.1, 2.65, true),
    block(-12.65, -12.3, -1.0, 1.0, 1.0, 3.6, DARK),
    block(-8, 6, -0.9, 0.9, 4.1, 4.3, KIT, { inset: 0.06 }),
  ]
}

/** A train's middle car: doors on both sides, gangways at both ends, and on the roof its pantograph or a diesel's engine cover, or neither when the feed does not say which it is. */
function trainCar(color: Rgba, traction: 'diesel' | 'electric' | null): Solid[] {
  const { w } = TRAIN
  return [
    ...shell({ ...TRAIN, x0: -12.3, x1: 12.3, color, wheels: AXLES }),
    ...bogies(w),
    ...doors([-7.2, 7.2], 1.3, w, 1.1, 2.65, true),
    block(12.3, 12.65, -1.0, 1.0, 1.0, 3.6, DARK),
    block(-12.65, -12.3, -1.0, 1.0, 1.0, 3.6, DARK),
    ...(traction === 'electric' ? pantograph(TRAIN.roof) : []),
    // A diesel's engine cover and exhaust instead.
    ...(traction === 'diesel' ? [block(-3, 3, -0.8, 0.8, 4.1, 4.4, KIT, { inset: 0.06 }), block(3.4, 3.9, -0.15, 0.15, 4.1, 4.6, DARK)] : []),
  ]
}

/** What is drawn: a rigid vehicle whole, an articulated one section by section. */
type Model = 'bus' | 'trolleybus' | 'minibus' | 'tram-head' | 'tram-mid' | 'tram-tail' | 'train-head' | 'train-car' | 'train-car-electric' | 'train-car-diesel' | 'train-tail'
const MODELS: Model[] = ['bus', 'trolleybus', 'minibus', 'tram-head', 'tram-mid', 'tram-tail', 'train-head', 'train-car', 'train-car-electric', 'train-car-diesel', 'train-tail']

/**
 * Each kind's parts and where along the vehicle each one's middle is, metres ahead of its own
 * middle: a tram's three sections and a train's three cars follow the line round a bend each on its
 * own, rather than cutting across the pavement as one rigid box would.
 */
export const PARTS: Record<PinKind, { model: Model; at: number }[]> = {
  bus: [{ model: 'bus', at: 0 }],
  trolleybus: [{ model: 'trolleybus', at: 0 }],
  minibus: [{ model: 'minibus', at: 0 }],
  tram: [
    { model: 'tram-head', at: 10.1 },
    { model: 'tram-mid', at: 0 },
    { model: 'tram-tail', at: -10.1 },
  ],
  train: [
    { model: 'train-head', at: 25.3 },
    { model: 'train-car', at: 0 },
    { model: 'train-tail', at: -25.3 },
  ],
}
/** A train the feed says is electric or diesel: the same, with its pantograph or engine cover on the middle car. */
const withCar = (car: Model) => PARTS.train.map((part) => (part.model === 'train-car' ? { ...part, model: car } : part))
export const ELECTRIC_TRAIN = withCar('train-car-electric')
export const DIESEL_TRAIN = withCar('train-car-diesel')

/** Each model, centred on its own middle, in its kind's colour. Exported for tests. */
export function model(kind: Model): Solid[] {
  const paint = (pin: PinKind) => shade(KIND_COLORS[pin], 1)
  switch (kind) {
    case 'bus':
      // Its air conditioning on the roof, and a hatch.
      return [...cityBus(paint('bus')), block(-2.2, 0.8, -0.95, 0.95, 3.0, 3.28, KIT, { x0: -2.1, x1: 0.7, inset: 0.06 }), block(2.2, 3.0, -0.45, 0.45, 3.0, 3.07, DARK)]
    case 'trolleybus':
      return [
        ...cityBus(paint('trolleybus')),
        // Its traction gear under covers on the roof, and its two poles trailing back up to the wires from a frame behind it.
        block(0.4, 4.2, -0.9, 0.9, 3.0, 3.34, KIT, { x0: 0.5, x1: 4.1, inset: 0.08 }),
        block(-2.4, -1.2, -0.6, 0.6, 3.0, 3.22, DARK),
        ...[-0.32, 0.32].flatMap((y) => [bar([-1.8, y, 3.24], [-7.6, y * 1.15, 5.45], 0.08, DARK), block(-7.75, -7.4, y * 1.15 - 0.06, y * 1.15 + 0.06, 5.38, 5.52, DARK)]),
      ]
    case 'minibus':
      return minibus(paint('minibus'))
    case 'tram-head':
      return tramHead(paint('tram'))
    case 'tram-tail':
      return mirror(tramHead(paint('tram')))
    case 'tram-mid':
      return tramMid(paint('tram'))
    case 'train-head':
      return trainHead(paint('train'))
    case 'train-tail':
      return mirror(trainHead(paint('train')))
    case 'train-car':
      return trainCar(paint('train'), null)
    case 'train-car-electric':
      return trainCar(paint('train'), 'electric')
    case 'train-car-diesel':
      return trainCar(paint('train'), 'diesel')
  }
}

/** A model's triangles: positions and colours, each face fanned from its first corner. */
export function modelMesh(solids: readonly Solid[]): { positions: Float32Array; colors: Uint8Array; count: number } {
  const positions: number[] = []
  const colors: number[] = []
  for (const { faces, color } of solids) {
    for (const face of faces) {
      for (let k = 1; k + 1 < face.length; k++) {
        for (const p of [face[0], face[k], face[k + 1]]) {
          positions.push(...p)
          colors.push(...color)
        }
      }
    }
  }
  return { positions: new Float32Array(positions), colors: new Uint8Array(colors), count: positions.length / 3 }
}

const VERTEX = `#version 300 es
precision highp float;
uniform mat4 u_matrix;
in vec3 a_pos;
in vec4 a_color;
// Where the vehicle is, metres east, north and up of the origin, and which way it faces (radians from east).
in vec4 a_place;
out vec3 v_pos;
out vec4 v_color;

void main() {
  float c = cos(a_place.w);
  float s = sin(a_place.w);
  v_pos = vec3(a_place.x + a_pos.x * c - a_pos.y * s, a_place.y + a_pos.x * s + a_pos.y * c, a_place.z + a_pos.z);
  v_color = a_color;
  gl_Position = u_matrix * vec4(v_pos, 1.0);
}
`
const FRAGMENT = `#version 300 es
precision highp float;
uniform vec3 u_sun;
uniform float u_ambient;
uniform float u_diffuse;
in vec3 v_pos;
in vec4 v_color;
out vec4 fragColor;

void main() {
  // Lit flat, as the city and the street furniture are.
  vec3 n = normalize(cross(dFdx(v_pos), dFdy(v_pos)));
  float light = u_ambient * (0.8 + 0.2 * n.z) + u_diffuse * max(dot(n, u_sun), 0.0);
  fragColor = vec4(v_color.rgb * light, 1.0);
}
`

const SUN = (() => {
  const azimuth = 210 * (Math.PI / 180)
  const elevation = 35 * (Math.PI / 180)
  return [Math.sin(azimuth) * Math.cos(elevation), Math.cos(azimuth) * Math.cos(elevation), Math.sin(elevation)]
})()
const LIGHTING: Record<MapTheme, [ambient: number, diffuse: number]> = { light: [0.88, 0.28], dark: [0.62, 0.32] }

/** A vehicle to draw: its kind, where it is, which way it is heading (degrees from north, clockwise) and the route ahead of it. */
interface Pose {
  id: string
  kind: PinKind
  lon: number
  lat: number
  trk: number
  ahead?: [number, number][]
  /** A train's traction if the feed says: a pantograph only on an electric one. */
  traction?: 'diesel' | 'electric' | null
}

/**
 * Where a part `at` metres ahead of a vehicle's middle stands and which way it faces, along the
 * line through where it has been (`behind`, oldest first, ending where it is now) and where it is
 * going (`ahead`, from where it is now): x, y and the angle from east. Off either end, straight on
 * from the last stretch. Exported for tests.
 */
export function alongPath(behind: readonly [number, number][], ahead: readonly [number, number][], at: number): [number, number, number] {
  const line = [...behind, ...ahead.slice(1)]
  const step = at >= 0 ? 1 : -1
  let i = behind.length - 1
  let [x, y] = line[i]
  let left = Math.abs(at)
  // The stretch it ends on, as the two points either end in the way of travel.
  let from = line[Math.max(0, i - 1)]
  let to = line[Math.min(line.length - 1, i + 1)]
  while (left > 0) {
    const j = i + step
    if (j < 0 || j >= line.length) break
    const d = Math.hypot(line[j][0] - x, line[j][1] - y)
    from = step > 0 ? line[i] : line[j]
    to = step > 0 ? line[j] : line[i]
    if (d >= left) {
      const t = left / d
      x += (line[j][0] - x) * t
      y += (line[j][1] - y) * t
      left = 0
      break
    }
    left -= d
    ;[x, y] = line[j]
    i = j
  }
  const angle = Math.atan2(to[1] - from[1], to[0] - from[0])
  // Run out of line: on, straight, by what is left.
  return [x + Math.cos(angle) * left * step, y + Math.sin(angle) * left * step, angle]
}

/** How far past the view, degrees, a vehicle's last fix may lie and it still be drawn: more than one glides between two fixes. */
const NEAR = 0.03

/**
 * The vehicles of the layers that are on, near the view (w, e, s, n), where each is now: worked out
 * for the two thousand across the Baltic, every frame, it cost two milliseconds a frame.
 */
function poses(now: number, [w, e, s, n]: readonly number[]): Pose[] {
  const { visible, hiddenModes, modeRegion } = useLayers.getState()
  const pick = transitPick({ hiddenModes, modeRegion })
  const trainRegions = regionsOf(modeRegion, 'train')
  const out: Pose[] = []
  const far = (entity: { lon: number; lat: number }) => entity.lon < w - NEAR || entity.lon > e + NEAR || entity.lat < s - NEAR || entity.lat > n + NEAR
  if (isLayerOn(visible, 'transit', true)) {
    for (const vehicle of getEntities('transit') as TransitVehicle[]) {
      if (far(vehicle) || !picked(vehicle, pick)) continue
      const [lon, lat] = onLane(vehicle, now)
      out.push({ id: vehicle.id, kind: vehicle.props.mode, lon, lat, trk: headingAt(vehicle, now) ?? 0, ahead: vehicle.props.ahead })
    }
  }
  if (isLayerOn(visible, 'trains', true)) {
    for (const train of getEntities('trains') as Train[]) {
      if (far(train) || !trainShown(train, trainRegions)) continue
      const [lon, lat] = positionAt(train, now)
      out.push({ id: train.id, kind: 'train', lon, lat, trk: headingAt(train, now) ?? train.trk ?? 0, traction: train.props.traction })
    }
  }
  return out
}

interface KindMesh {
  vao: WebGLVertexArrayObject
  places: WebGLBuffer
  count: number
}

class VehiclesLayer implements CustomLayerInterface {
  readonly id = VEHICLES_3D_LAYER
  readonly type = 'custom'
  readonly renderingMode = '3d'
  private map: MapLibreMap | null = null
  private program: WebGLProgram | null = null
  private uniforms: Record<string, WebGLUniformLocation | null> = {}
  private meshes = new Map<Model, KindMesh>()
  /** Where each articulated vehicle has been lately, lon, lat, oldest first: its sections follow it. */
  private trails = new Map<string, { points: [number, number][]; seen: number }>()
  private buffers: WebGLBuffer[] = []
  theme: MapTheme = 'light'

  onAdd(map: MapLibreMap, gl: WebGL2RenderingContext): void {
    this.map = map
    const program = gl.createProgram()!
    for (const [type, source] of [
      [gl.VERTEX_SHADER, VERTEX],
      [gl.FRAGMENT_SHADER, FRAGMENT],
    ] as const) {
      const shader = gl.createShader(type)!
      gl.shaderSource(shader, source)
      gl.compileShader(shader)
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(`[vehicles3d] shader: ${gl.getShaderInfoLog(shader)}`)
      gl.attachShader(program, shader)
    }
    gl.linkProgram(program)
    this.program = program
    for (const name of ['u_matrix', 'u_sun', 'u_ambient', 'u_diffuse']) this.uniforms[name] = gl.getUniformLocation(program, name)
    const at = (name: string) => gl.getAttribLocation(program, name)
    for (const kind of MODELS) {
      const mesh = modelMesh(model(kind))
      const vao = gl.createVertexArray()!
      gl.bindVertexArray(vao)
      const buffer = (data: ArrayBufferView | null, location: number, size: number, type: number, normalized: boolean, divisor: number) => {
        const b = gl.createBuffer()!
        this.buffers.push(b)
        gl.bindBuffer(gl.ARRAY_BUFFER, b)
        if (data) gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW)
        gl.enableVertexAttribArray(location)
        gl.vertexAttribPointer(location, size, type, normalized, 0, 0)
        gl.vertexAttribDivisor(location, divisor)
        return b
      }
      buffer(mesh.positions, at('a_pos'), 3, gl.FLOAT, false, 0)
      buffer(mesh.colors, at('a_color'), 4, gl.UNSIGNED_BYTE, true, 0)
      const places = buffer(null, at('a_place'), 4, gl.FLOAT, false, 1)
      this.meshes.set(kind, { vao, places, count: mesh.count })
    }
    gl.bindVertexArray(null)
  }

  onRemove(_map: MapLibreMap, gl: WebGL2RenderingContext): void {
    for (const mesh of this.meshes.values()) gl.deleteVertexArray(mesh.vao)
    for (const b of this.buffers) gl.deleteBuffer(b)
    gl.deleteProgram(this.program)
    this.map = null
  }

  /** Keeps where an articulated vehicle has been, its last 80 m, for its sections to follow. */
  private remember(pose: Pose, now: number): void {
    let trail = this.trails.get(pose.id)
    if (!trail) {
      trail = { points: [], seen: now }
      this.trails.set(pose.id, trail)
    }
    trail.seen = now
    const last = trail.points.at(-1)
    const k = Math.cos((pose.lat * Math.PI) / 180)
    const metres = last ? Math.hypot((pose.lon - last[0]) * 111_320 * k, (pose.lat - last[1]) * 110_540) : Infinity
    if (metres < 1) return
    // A jump (a fix far off, a trip begun anew) is no path to follow: it starts again from here.
    if (metres > 60) trail.points = []
    trail.points.push([pose.lon, pose.lat])
    let length = 0
    for (let i = trail.points.length - 1; i > 0; i--) {
      const [a, b] = [trail.points[i], trail.points[i - 1]]
      length += Math.hypot((a[0] - b[0]) * 111_320 * k, (a[1] - b[1]) * 110_540)
      if (length > 80) {
        trail.points = trail.points.slice(i - 1)
        break
      }
    }
  }

  /** The route ahead from where the vehicle is now: its points beyond the stretch it is on. */
  private aheadOf(route: [number, number][], here: [number, number]): [number, number][] {
    let best = 1
    let bestD = Infinity
    for (let i = 1; i < route.length; i++) {
      const [ax, ay] = route[i - 1]
      const [bx, by] = route[i]
      const dx = bx - ax
      const dy = by - ay
      const t = Math.max(0, Math.min(1, ((here[0] - ax) * dx + (here[1] - ay) * dy) / (dx * dx + dy * dy || 1)))
      const d = Math.hypot(here[0] - (ax + dx * t), here[1] - (ay + dy * t))
      if (d < bestD) {
        bestD = d
        best = i
      }
    }
    return route.slice(best)
  }

  render(gl: WebGL2RenderingContext, args: CustomRenderMethodInput): void {
    const map = this.map
    if (!map || !this.program || !vehiclesIn3d(map.getZoom(), map.getPitch())) return
    const now = serverNow()
    const centre = map.getCenter()
    const o = MercatorCoordinate.fromLngLat(centre, 0)
    const unit = o.meterInMercatorCoordinateUnits()
    const bounds = map.getBounds()
    const [w, e, s, n] = [bounds.getWest() - 0.003, bounds.getEast() + 0.003, bounds.getSouth() - 0.002, bounds.getNorth() + 0.002]
    const terrain = !!map.getTerrain()
    const toMetres = ([lon, lat]: [number, number]): [number, number] => {
      const m = MercatorCoordinate.fromLngLat({ lng: lon, lat }, 0)
      return [(m.x - o.x) / unit, (o.y - m.y) / unit]
    }
    // Each model's parts in view: x, y, z and the way each faces.
    const places = new Map<Model, number[]>(MODELS.map((kind) => [kind, []]))
    for (const pose of poses(now, [w, e, s, n])) {
      const parts = pose.traction === 'electric' ? ELECTRIC_TRAIN : pose.traction === 'diesel' ? DIESEL_TRAIN : PARTS[pose.kind]
      const articulated = parts.length > 1
      if (articulated) this.remember(pose, now)
      if (pose.lon < w || pose.lon > e || pose.lat < s || pose.lat > n) continue
      const z = terrain ? (map.queryTerrainElevation({ lng: pose.lon, lat: pose.lat }) ?? 0) : 0
      const here = toMetres([pose.lon, pose.lat])
      const facing = ((90 - pose.trk) * Math.PI) / 180
      if (!articulated) {
        places.get(parts[0].model)!.push(here[0], here[1], z, facing)
        continue
      }
      // Its sections along where it has been and where it is going; straight on where neither is known.
      const behind = (this.trails.get(pose.id)?.points ?? []).map(toMetres)
      const last = behind.at(-1)
      if (!last || Math.hypot(last[0] - here[0], last[1] - here[1]) > 0.5) behind.push(here)
      if (behind.length < 2) behind.unshift([here[0] - Math.cos(facing), here[1] - Math.sin(facing)])
      const route = pose.ahead && pose.ahead.length >= 2 ? this.aheadOf(pose.ahead.map(toMetres), here) : []
      const ahead: [number, number][] = route.length ? [here, ...route] : [here, [here[0] + Math.cos(facing), here[1] + Math.sin(facing)]]
      for (const part of parts) {
        const [x, y, angle] = alongPath(behind, ahead, part.at)
        places.get(part.model)!.push(x, y, z, angle)
      }
    }
    for (const [id, trail] of this.trails) if (now - trail.seen > 120_000) this.trails.delete(id)
    const local = [unit, 0, 0, 0, 0, -unit, 0, 0, 0, 0, unit, 0, o.x, o.y, 0, 1]
    const main = args.defaultProjectionData.mainMatrix
    const matrix = new Float32Array(16)
    for (let column = 0; column < 4; column++) {
      for (let row = 0; row < 4; row++) {
        let sum = 0
        for (let k = 0; k < 4; k++) sum += main[k * 4 + row] * local[column * 4 + k]
        matrix[column * 4 + row] = sum
      }
    }
    gl.useProgram(this.program)
    gl.uniformMatrix4fv(this.uniforms.u_matrix, false, matrix)
    gl.uniform3fv(this.uniforms.u_sun, SUN)
    const [ambient, diffuse] = LIGHTING[this.theme]
    gl.uniform1f(this.uniforms.u_ambient, ambient)
    gl.uniform1f(this.uniforms.u_diffuse, diffuse)
    gl.enable(gl.DEPTH_TEST)
    gl.depthFunc(gl.LEQUAL)
    gl.depthMask(true)
    gl.disable(gl.BLEND)
    gl.disable(gl.CULL_FACE)
    for (const kind of MODELS) {
      const list = places.get(kind)!
      if (!list.length) continue
      const mesh = this.meshes.get(kind)!
      gl.bindVertexArray(mesh.vao)
      gl.bindBuffer(gl.ARRAY_BUFFER, mesh.places)
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(list), gl.DYNAMIC_DRAW)
      gl.drawArraysInstanced(gl.TRIANGLES, 0, mesh.count, list.length / 4)
    }
    gl.bindVertexArray(null)
    gl.enable(gl.BLEND)
  }
}

let layer: VehiclesLayer | null = null

export function addVehicles3d(map: MapLibreMap, before: string): void {
  if (map.getLayer(VEHICLES_3D_LAYER)) return
  layer = new VehiclesLayer()
  map.addLayer(layer, map.getLayer(before) ? before : undefined)
}

export function setVehicles3dTheme(theme: MapTheme): void {
  if (layer) layer.theme = theme
}

// The map holds this module's layer: swapped in place while developing, the module would lose hold
// of it, so a change reloads the page instead.
import.meta.hot?.accept(() => window.location.reload())

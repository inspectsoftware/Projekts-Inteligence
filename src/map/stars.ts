import type { Map as MapLibreMap } from 'maplibre-gl'

/** The side of the starfield's tile, px: repeated across the sky behind the globe. */
export const STAR_TILE = 1024
/** Stars on a tile: a clear night far from town, not a snowstorm. */
const STARS = 900

/** A small, fixed pseudo-random sequence: the same sky on every visit (mulberry32). */
function random(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export interface Star {
  x: number
  y: number
  /** Radius, px. */
  r: number
  /** Brightness, 0-1. */
  a: number
  /** Colour, from blue-white through white to warm. */
  rgb: [number, number, number]
}

/**
 * The stars on one tile: most of them faint and small, a few bright, as the sky has them (the count rising
 * steeply with faintness); a cool or warm tint to some, as the eye sees the hottest and the coolest.
 */
export function starfield(seed = 7): Star[] {
  const next = random(seed)
  return Array.from({ length: STARS }, () => {
    const m = next() ** 3
    const tint = next()
    const rgb: [number, number, number] = tint < 0.15 ? [170, 195, 255] : tint > 0.9 ? [255, 222, 180] : [235, 240, 255]
    return { x: next() * STAR_TILE, y: next() * STAR_TILE, r: 0.35 + 1.15 * m, a: 0.25 + 0.75 * m, rgb }
  })
}

/** The starfield drawn on a tile, as a URL for a CSS background; null where the browser cannot draw. */
function starTile(): string | null {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = STAR_TILE
  const context = canvas.getContext('2d')
  if (!context) return null
  for (const { x, y, r, a, rgb } of starfield()) {
    // A soft glow round the brighter ones.
    if (r > 0.9) {
      const glow = context.createRadialGradient(x, y, 0, x, y, r * 4)
      glow.addColorStop(0, `rgba(${rgb.join(',')},${a * 0.35})`)
      glow.addColorStop(1, `rgba(${rgb.join(',')},0)`)
      context.fillStyle = glow
      context.fillRect(x - r * 4, y - r * 4, r * 8, r * 8)
    }
    context.fillStyle = `rgba(${rgb.join(',')},${a})`
    context.beginPath()
    context.arc(x, y, r, 0, Math.PI * 2)
    context.fill()
  }
  return canvas.toDataURL('image/png')
}

/** The tile's size on the screen, px (drawn at twice that, for sharp stars on fine screens). */
const SHOWN = STAR_TILE / 2
/**
 * How far the sky slides for a degree the camera turns, px: far less than the globe, so it reads as far off. A
 * whole turn is a whole tile, so crossing the date line (where the longitude jumps by 360°) moves nothing.
 */
const DRIFT = SHOWN / 360

/** The sky's offset for a camera over [lon, lat], px, within one tile (the element is a tile larger every way). */
export function starOffset(lon: number, lat: number): [number, number] {
  const wrap = (v: number) => ((v % SHOWN) + SHOWN) % SHOWN - SHOWN
  return [wrap(-lon * DRIFT), wrap(lat * DRIFT)]
}

/**
 * Lays the stars on `element`, the space behind the map, which the globe's transparent surroundings show; they
 * drift a little as the camera turns, as a sky does behind a planet. Returns a function that stops the drift.
 */
export function addStars(map: MapLibreMap, element: HTMLElement): () => void {
  const tile = starTile()
  if (!tile) return () => {}
  element.style.backgroundImage = `url(${tile})`
  element.style.backgroundSize = `${SHOWN}px ${SHOWN}px`
  // Slid as a layer of its own, which costs no repaint as the globe turns.
  const move = () => {
    const { lng, lat } = map.getCenter()
    const [x, y] = starOffset(lng, lat)
    element.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`
  }
  move()
  map.on('move', move)
  return () => map.off('move', move)
}

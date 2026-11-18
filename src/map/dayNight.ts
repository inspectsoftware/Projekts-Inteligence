import type { FeatureCollection, Polygon } from 'geojson'
import { addProtocol, type CanvasSource, type ExpressionSpecification, type GeoJSONSource, type Map as MapLibreMap, type RasterTileSource } from 'maplibre-gl'
import type { MapTheme } from './style'
import { TILE_ORIGINS } from '../../shared/origins'

/**
 * Far out the map is a globe, with the night side of the Earth in shadow where it is night now.
 * Close in it is the flat map it always was: MapLibre's globe has turned flat by zoom 12 (its own
 * blend runs from 11 to 12), and from there the projection is switched to plain Mercator, so the 3D
 * city, the streets and the live layers close in are drawn exactly as before.
 */
export const GLOBE_UNTIL = 12

/** The projection for a zoom: the globe out to GLOBE_UNTIL, flat from there. */
export function projectionAt(zoom: number): 'globe' | 'mercator' {
  return zoom < GLOBE_UNTIL ? 'globe' : 'mercator'
}

/**
 * Keeps the projection to projectionAt. A change of projection reloads every tile, so it is made as seldom as
 * it can be: to the globe as soon as the camera is out past GLOBE_UNTIL (it looks different there), back to
 * flat only once the camera has come to rest in (the globe is flat there anyway). A flight or a wavering pinch
 * across zoom 12 reloads at most once each way. Returns a function that stops it.
 */
export function keepGlobeFarOut(map: MapLibreMap): () => void {
  const set = (want: 'globe' | 'mercator') => {
    if (map.getProjection()?.type !== want) map.setProjection({ type: want })
  }
  const onZoom = () => {
    if (map.getZoom() < GLOBE_UNTIL) set('globe')
  }
  const onRest = () => set(projectionAt(map.getZoom()))
  onRest()
  map.on('zoom', onZoom)
  map.on('moveend', onRest)
  return () => {
    map.off('zoom', onZoom)
    map.off('moveend', onRest)
  }
}

/**
 * Names (every symbol layer) shown only from here in: on the globe it is land, sea and borders alone. Under 5,
 * so the home view of the Baltic states on a narrow phone (about 4.9) keeps its names.
 */
export const LABELS_FROM = 4.5
/** Names that belong to the whole world, kept on the globe: the time zones' offsets, clicked to read. */
const WORLD_NAMES = new Set(['timezones-label'])

/**
 * Keeps every symbol layer, those added later too, out of view below LABELS_FROM by raising its minzoom.
 * Returns a function that stops watching for new layers.
 */
export function hideLabelsFarOut(map: MapLibreMap): () => void {
  const apply = () => {
    for (const id of map.getLayersOrder()) {
      const layer = map.getLayer(id)
      if (layer?.type !== 'symbol' || WORLD_NAMES.has(id) || layer.minzoom >= LABELS_FROM || layer.maxzoom <= LABELS_FROM) continue
      map.setLayerZoomRange(id, LABELS_FROM, layer.maxzoom)
    }
  }
  apply()
  map.on('styledata', apply)
  return () => map.off('styledata', apply)
}

/** The globe turns by itself while it is this far out and left alone. */
export const SPIN_UNTIL = LABELS_FROM
/** One turn in two minutes. */
const SPIN_DEGREES_PER_SECOND = 360 / 120
/** Let go this long, it starts turning again, ms. */
const SPIN_RESUME = 3000

/** A step of the turning is under way: a move of the app's own that need not be waited for (MapButtons). */
let stepping = false
export function spinStepUnderWay(): boolean {
  return stepping
}

/** What ends a camera move, as far as the turning goes. */
export type RestKind = 'spin' | 'hand' | 'app'

/**
 * What comes after a camera move ends: the turning goes on after its own step; after a hand (a drag, the wheel,
 * the keys, the zoom buttons) it starts again once let go for SPIN_RESUME; after a move the app made (a flight to
 * a place, a link, the intro) it stays stopped, so what the camera was sent to stays in view, until a hand moves it.
 */
export function restKind(event: { spin?: boolean; byHand?: boolean; originalEvent?: unknown }): RestKind {
  return event.spin ? 'spin' : event.originalEvent || event.byHand ? 'hand' : 'app'
}

/**
 * Turns the globe slowly west to east, as the Earth turns, while the camera is out past SPIN_UNTIL and left
 * alone (see restKind), and not while `paused` (following something). Not at all for those who asked for less
 * motion. Returns a function that stops it.
 */
export function spinGlobe(map: MapLibreMap, paused: () => boolean = () => false): () => void {
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return () => {}
  let turning = true
  let pressed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const turn = () => {
    if (!turning || pressed || map.isMoving() || map.getZoom() >= SPIN_UNTIL || paused()) return
    const center = map.getCenter()
    center.lng -= SPIN_DEGREES_PER_SECOND
    stepping = true
    map.easeTo({ center, duration: 1000, easing: (t) => t }, { spin: true })
  }
  // Counted from when the hand is gone and the camera at rest, however long the drag.
  const resumeLater = () => {
    turning = false
    clearTimeout(timer)
    const again = () => {
      if (pressed || map.isMoving()) timer = setTimeout(again, SPIN_RESUME)
      else {
        turning = true
        turn()
      }
    }
    timer = setTimeout(again, SPIN_RESUME)
  }
  const stop = () => {
    turning = false
    clearTimeout(timer)
  }
  const press = () => {
    pressed = true
    resumeLater()
  }
  // Let go anywhere, off the map too.
  const lift = () => {
    if (!pressed) return
    pressed = false
    resumeLater()
  }
  // A jump or a flight stops the step under way, whose moveend comes first: the next step waits until the
  // jump's own moveend has stopped the turning (or the flight is under way), so it does not carry the camera back.
  const onRest = (event: object) => {
    const kind = restKind(event)
    if (kind === 'spin') stepping = false
    if (kind === 'spin') setTimeout(turn, 0)
    else if (kind === 'hand') resumeLater()
    else stop()
  }
  map.on('mousedown', press)
  map.on('touchstart', press)
  map.on('wheel', resumeLater)
  window.addEventListener('mouseup', lift)
  window.addEventListener('touchend', lift)
  // A touch the system takes over (a gesture, a call) ends with no touchend.
  window.addEventListener('touchcancel', lift)
  map.on('moveend', onRest)
  turn()
  return () => {
    turning = false
    stepping = false
    clearTimeout(timer)
    window.removeEventListener('touchcancel', lift)
    map.off('mousedown', press)
    map.off('touchstart', press)
    map.off('wheel', resumeLater)
    window.removeEventListener('mouseup', lift)
    window.removeEventListener('touchend', lift)
    map.off('moveend', onRest)
  }
}

const DEG = Math.PI / 180
const wrap = (lon: number) => ((((lon + 180) % 360) + 360) % 360) - 180

/**
 * The point the Sun stands straight over at `date`: [longitude, latitude], degrees. The Astronomical
 * Almanac's low-precision formulae, good to about 0.01° in latitude this century; the longitude from
 * the Sun's right ascension and Greenwich sidereal time.
 */
export function subsolarPoint(date: Date): [number, number] {
  // days from J2000.0, 2000-01-01 12:00 UTC
  const d = date.getTime() / 86_400_000 - 10_957.5
  const g = (357.529 + 0.98560028 * d) * DEG
  const q = 280.459 + 0.98564736 * d
  const L = (q + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * DEG
  const e = (23.439 - 0.00000036 * d) * DEG
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L)) / DEG
  const dec = Math.asin(Math.sin(e) * Math.sin(L)) / DEG
  const gmst = 280.46061837 + 360.98564736629 * d
  return [wrap(ra - gmst), dec]
}

/** How high the Sun stands over [lon, lat] when it is over `sun`, degrees (negative below the horizon). */
export function sunElevation(lon: number, lat: number, sun: [number, number]): number {
  const s = Math.sin(lat * DEG) * Math.sin(sun[1] * DEG) + Math.cos(lat * DEG) * Math.cos(sun[1] * DEG) * Math.cos((lon - sun[0]) * DEG)
  return Math.asin(Math.max(-1, Math.min(1, s))) / DEG
}

/** How dark it is where the Sun stands `elevation` degrees high, 0 to 1: none by day, deepening through dusk to full night 10° below the horizon. */
export function darkness(elevation: number): number {
  const t = Math.min(1, Math.max(0, (0.8 - elevation) / 10.8))
  return t * t * (3 - 2 * t)
}

/** As far north and south as the map goes (Web Mercator). */
const MAX_LAT = 85.051129
/**
 * The night's shade, [r, g, b, opacity 0-1], by theme, where the Earth at night (lightsTile) has not come or
 * does not reach: black over the dark map, night blue over the light one. The day is left as it is.
 */
export const SHADES: Record<MapTheme, number[]> = {
  dark: [0, 0, 0, 0.72],
  light: [8, 20, 48, 0.5],
}

/**
 * The night's shade over the whole map at `date`, as RGBA pixels `width` x `height`: nothing where the Sun is
 * up, the theme's shade where it is dark, deepening through dusk. Rows are spaced as the map is (Web Mercator),
 * the first at MAX_LAT north.
 */
export function nightImage(date: Date, width: number, height: number, theme: MapTheme = 'dark'): Uint8ClampedArray<ArrayBuffer> {
  const night = SHADES[theme]
  const sun = subsolarPoint(date)
  const sinD = Math.sin(sun[1] * DEG), cosD = Math.cos(sun[1] * DEG)
  const cosH = Array.from({ length: width }, (_, x) => Math.cos((-180 + (360 * (x + 0.5)) / width - sun[0]) * DEG))
  const out = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++) {
    const lat = Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 0.5)) / height)))
    const a = Math.sin(lat) * sinD, b = Math.cos(lat) * cosD
    for (let x = 0; x < width; x++) {
      const el = Math.asin(Math.max(-1, Math.min(1, a + b * cosH[x]))) / DEG
      const i = (y * width + x) * 4
      out[i] = night[0]
      out[i + 1] = night[1]
      out[i + 2] = night[2]
      out[i + 3] = Math.round(255 * night[3] * darkness(el))
    }
  }
  return out
}

/**
 * One tile of the Earth at night (NASA's Black Marble, RGBA pixels, `size` a side) made to show only where it is
 * night at `date`: each pixel's opacity scaled by how dark it is there (see darkness), so the lit side of the
 * Earth shows through it and the night side is the night lights. In place; returns `rgba`.
 */
export function lightsTile(date: Date, z: number, x: number, y: number, rgba: Uint8ClampedArray, size = 256): Uint8ClampedArray {
  const sun = subsolarPoint(date)
  const sinD = Math.sin(sun[1] * DEG), cosD = Math.cos(sun[1] * DEG)
  const n = 2 ** z
  const cosH = Array.from({ length: size }, (_, px) => Math.cos((((x + (px + 0.5) / size) / n) * 360 - 180 - sun[0]) * DEG))
  for (let py = 0; py < size; py++) {
    const lat = Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + (py + 0.5) / size)) / n)))
    const a = Math.sin(lat) * sinD, b = Math.cos(lat) * cosD
    for (let px = 0; px < size; px++) {
      const i = (py * size + px) * 4 + 3
      rgba[i] = Math.round(rgba[i] * darkness(Math.asin(Math.max(-1, Math.min(1, a + b * cosH[px]))) / DEG))
    }
  }
  return rgba
}

/** The scheme our night-lights tiles are asked for by: nightlights://{z}/{x}/{y}/{time bucket}. */
const LIGHTS_SCHEME = 'nightlights'
/** The night lights are made again this often, ms: the night's edge moves 1.25° in that time. */
const LIGHTS_EVERY = 5 * 60_000
/** The Black Marble's deepest level. */
const LIGHTS_MAXZOOM = 8
const blackMarble = (z: number, x: number, y: number) =>
  `${TILE_ORIGINS.gibs}/wmts/epsg3857/best/VIIRS_Black_Marble/default/2016-01-01/GoogleMapsCompatible_Level8/${z}/${y}/${x}.png`
const lightsTiles = (bucket: number) => `${LIGHTS_SCHEME}://{z}/{x}/{y}/${bucket}`

/** Fetches a Black Marble tile and lets the day through it (lightsTile), as a picture for the map. */
async function loadLightsTile(params: { url: string }, abort: AbortController): Promise<{ data: ImageBitmap }> {
  const [z, x, y, bucket] = params.url.slice(LIGHTS_SCHEME.length + 3).split('/').map(Number)
  const response = await fetch(blackMarble(z, x, y), { signal: abort.signal })
  if (!response.ok) throw new Error(`night lights ${z}/${x}/${y}: ${response.status}`)
  const bitmap = await createImageBitmap(await response.blob())
  // A page canvas, not an offscreen one: older Safari has none, and tiles are made here on the page anyway.
  const canvas = document.createElement('canvas')
  canvas.width = bitmap.width
  canvas.height = bitmap.height
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) throw new Error('night lights: no 2D canvas')
  context.drawImage(bitmap, 0, 0)
  bitmap.close()
  const image = context.getImageData(0, 0, canvas.width, canvas.height)
  lightsTile(new Date(bucket * LIGHTS_EVERY), z, x, y, image.data, canvas.width)
  context.putImageData(image, 0, 0)
  // Handed over as a bitmap: no PNG to make and read back.
  return { data: await createImageBitmap(canvas) }
}
let lightsProtocol = false

/** How white a pixel has to be to start to count as cloud, and to be cloud wholly (its dullest channel, 0-255). */
const CLOUD_FROM = 125
const CLOUD_FULL = 215
/** How grey it has to stay: sand and bare rock are bright too, but coloured. */
const CLOUD_TINT = 0.22
/** Darker than this every way, a pixel is no picture at all: a gap between swaths, or the polar night. */
const NO_DATA = 12

/** How much a pixel of a pass looks like cloud, 0-1: white, and grey rather than coloured; eased in. */
function cloudiness(r: number, g: number, b: number): number {
  const low = Math.min(r, g, b), high = Math.max(r, g, b)
  const white = Math.max(0, Math.min(1, (low - CLOUD_FROM) / (CLOUD_FULL - CLOUD_FROM)))
  const grey = Math.max(0, Math.min(1, 1 - ((high - low) / Math.max(high, 1) - 0.08) / CLOUD_TINT))
  const k = white * grey
  return k * k * (3 - 2 * k)
}

/**
 * The clouds of one tile from the day's passes of several satellites (RGBA pixels each, the same size): at each
 * pixel the clouds of the passes that saw it, averaged (each by its `weights` at that column, 1 by default). One satellite's day is strips taken hours apart, and its
 * clouds break off in straight lines where two strips meet; the others' strips meet elsewhere, so there the cloud
 * only thins, and the gaps one leaves the others fill. Land, sea, the gaps none saw and the polar night drop out
 * and the globe's own photo shows there; snow and ice count as cloud, as they look the same from space. Its edges
 * are softened a pixel each way, and each row is weighed by `rows` (see cloudRows). Returns the tile, RGBA, size
 * pixels a side.
 */
export function cloudTile(
  passes: readonly Uint8ClampedArray[],
  size = 256,
  rows?: ArrayLike<number>,
  weights?: readonly ArrayLike<number>[],
): Uint8ClampedArray<ArrayBuffer> {
  const n = size * size
  const alpha = new Float32Array(n)
  const out = new Uint8ClampedArray(n * 4)
  for (let p = 0; p < n; p++) {
    let seen = 0, sum = 0, r = 0, g = 0, b = 0
    for (let q = 0; q < passes.length; q++) {
      const pass = passes[q], w = weights ? weights[q][p % size] : 1
      const i = p * 4
      const pr = pass[i], pg = pass[i + 1], pb = pass[i + 2]
      if (Math.max(pr, pg, pb) < NO_DATA) continue
      seen += w
      const k = cloudiness(pr, pg, pb) * w
      sum += k
      r += pr * k; g += pg * k; b += pb * k
    }
    if (!seen || !sum) continue
    alpha[p] = sum / seen
    out[p * 4] = r / sum
    out[p * 4 + 1] = g / sum
    out[p * 4 + 2] = b / sum
  }
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let sum = 0, count = 0
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy
        if (yy < 0 || yy >= size) continue
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx
          if (xx < 0 || xx >= size) continue
          sum += alpha[yy * size + xx]
          count++
        }
      }
      out[(y * size + x) * 4 + 3] = Math.round(((255 * sum) / count) * (rows ? rows[y] : 1))
    }
  }
  return out
}

/** The satellites pass over in the early afternoon: the local solar time of their pass, hours from noon. */
const PASS_HOURS = 1.5
/** Sun this low at the pass (degrees), the pictures thin out; this high, they are whole. */
const LOW_SUN = 6
const SUN_UP = 18

/**
 * How much of each row of a tile the day's pictures can be trusted for, 0-1, by how high the sun stood there as
 * the satellites passed: towards the winter pole it is low, the pictures go dark and the strips end raggedly one
 * after another. So the clouds fade out there along a smooth line of latitude, not in the strips' steps.
 */
export function cloudRows(day: string, z: number, y: number, size = 256): Float32Array {
  const sun = subsolarPoint(new Date(`${day}T12:00:00Z`))
  const sinD = Math.sin(sun[1] * DEG), cosD = Math.cos(sun[1] * DEG), cosH = Math.cos(PASS_HOURS * 15 * DEG)
  const n = 2 ** z
  const rows = new Float32Array(size)
  for (let py = 0; py < size; py++) {
    const lat = Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + (py + 0.5) / size)) / n)))
    const elevation = Math.asin(Math.max(-1, Math.min(1, Math.sin(lat) * sinD + Math.cos(lat) * cosD * cosH))) / DEG
    const k = Math.max(0, Math.min(1, (elevation - LOW_SUN) / (SUN_UP - LOW_SUN)))
    rows[py] = k * k * (3 - 2 * k)
  }
  return rows
}

/** The scheme our cloud tiles are asked for by: clouds://{z}/{x}/{y}/{hour}, the hours since 1970 they are for. */
const CLOUDS_SCHEME = 'clouds'
/** The deepest level they are made at: they are gone by the time a finer one would show. */
const CLOUDS_MAXZOOM = 5
/**
 * Seen over the planet, gone as the camera comes down to a country (a 100 km scale bar): from here they thin out,
 * and by CLOUDS_GONE there are none, so the map underneath is clear.
 */
const CLOUDS_THIN = 4.2
const CLOUDS_GONE = 5.2
const HOUR = 3_600_000
const cloudTiles = (hour: number) => `${CLOUDS_SCHEME}://{z}/{x}/{y}/${hour}`
/** The true-colour passes the clouds are made from: two satellites over at about the same hour, early afternoon. */
const CLOUD_PASSES = ['VIIRS_NOAA20_CorrectedReflectance_TrueColor', 'VIIRS_NOAA21_CorrectedReflectance_TrueColor']
/** How old the pictures used are, hours: between these, the newest of each place's passes. */
const OLDEST = 36
const NEWEST = 12
/** Hours either side of those over which one day's pass gives way to the next. */
const HANDOVER = 1
/** A day's pass counts this much even where the other is the one used: it fills the gaps between that one's strips. */
const FILL = 0.08

/** The UTC hour of the day the satellites pass over longitude `lon`: half past one, local solar time. */
function passHour(lon: number): number {
  return ((((12 + PASS_HOURS - lon / 15) % 24) + 24) % 24)
}

/**
 * How much the day `day` (a UTC date, ms) counts at longitude `lon`, 0-1, for clouds shown at `now` (ms). The
 * satellites take a day to go round, so any one day of pictures has a seam somewhere where its first strips meet
 * its last, a day apart, and the clouds jump. Each place takes the pass from 12 to 36 hours back instead: the
 * seam is then where it is half past one at night, in the dark under the night's shade; there the two passes a
 * day apart are each given half, handing over across a couple of hours (thirty degrees). At any longitude the days
 * add up to one.
 */
export function cloudDayWeight(day: number, lon: number, now: number): number {
  const age = (now - day) / HOUR - passHour(lon)
  const ramp = (v: number) => Math.max(0, Math.min(1, v))
  return ramp((age - (NEWEST - HANDOVER)) / (2 * HANDOVER)) * ramp((OLDEST + HANDOVER - age) / (2 * HANDOVER))
}

/** Fetches a tile of each of the passes (CLOUD_PASSES, the days cloudDayWeight takes) and makes their clouds (cloudTile), as a picture for the map. */
async function loadCloudTile(params: { url: string }, abort: AbortController): Promise<{ data: ImageBitmap }> {
  const [z, x, y, day] = params.url.slice(CLOUDS_SCHEME.length + 3).split('/')
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 256
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) throw new Error('clouds: no 2D canvas')
  const now = Number(day) * HOUR
  const n = 2 ** Number(z)
  // The days this tile's places take their passes from, and how much, column by column.
  const lons = Array.from({ length: 256 }, (_, px) => ((Number(x) + (px + 0.5) / 256) / n) * 360 - 180)
  const today = Math.floor(now / (24 * HOUR)) * 24 * HOUR
  const days = [0, 1, 2].map((back) => today - back * 24 * HOUR)
    .map((start) => ({ start, columns: Float32Array.from(lons, (lon) => cloudDayWeight(start, lon, now)) }))
    .filter(({ columns }) => columns.some((w) => w > 0))
    .map(({ start, columns }) => ({ date: new Date(start).toISOString().slice(0, 10), columns: columns.map((w) => Math.max(w, FILL)) }))
  // A pass that is missing (a satellite down, a day not processed yet) leaves the others.
  const asked = days.flatMap(({ date, columns }) => CLOUD_PASSES.map((layer) => ({ layer, date, columns })))
  const pictures = await Promise.allSettled(
    asked.map(async ({ layer, date }) => {
      const url = `${TILE_ORIGINS.gibs}/wmts/epsg3857/best/${layer}/default/${date}/GoogleMapsCompatible_Level9/${z}/${y}/${x}.jpg`
      const response = await fetch(url, { signal: abort.signal })
      if (!response.ok) throw new Error(`clouds ${layer} ${z}/${x}/${y}: ${response.status}`)
      return createImageBitmap(await response.blob())
    }),
  )
  const passes: Uint8ClampedArray[] = []
  const weights: Float32Array[] = []
  for (const [i, picture] of pictures.entries()) {
    if (picture.status !== 'fulfilled') continue
    weights.push(asked[i].columns)
    context.clearRect(0, 0, 256, 256)
    context.drawImage(picture.value, 0, 0, 256, 256)
    picture.value.close()
    passes.push(context.getImageData(0, 0, 256, 256).data)
  }
  if (!passes.length) throw new Error(`clouds ${z}/${x}/${y}: no pass`)
  context.putImageData(new ImageData(cloudTile(passes, 256, cloudRows(new Date(now - 24 * HOUR).toISOString().slice(0, 10), Number(z), Number(y)), weights), 256, 256), 0, 0)
  return { data: await createImageBitmap(canvas) }
}
let cloudsProtocol = false

/** Slices of each pole's cap, each shaded as the image's edge is at its middle. */
const CAP_SLICES = 36

/**
 * The shade over each pole's cap, past MAX_LAT where the image ends. The globe draws a fill on out over the pole
 * from its edge, so each is a thin ring along the edge, in CAP_SLICES slices each shaded as the image's edge row
 * is there: no seam where the cap meets the image (near an equinox the edge is lit on one side, dark on the other).
 */
export function poleCaps(date: Date, theme: MapTheme = 'dark'): FeatureCollection<Polygon, { colour: string; alpha: number }> {
  const night = SHADES[theme]
  const sun = subsolarPoint(date)
  const features = []
  for (const pole of [1, -1]) {
    const a = pole * (MAX_LAT - 0.02), b = pole * MAX_LAT
    for (let i = 0; i < CAP_SLICES; i++) {
      const w = -180 + (360 * i) / CAP_SLICES, e = w + 360 / CAP_SLICES
      features.push({
        type: 'Feature' as const,
        properties: { colour: `rgb(${night[0]}, ${night[1]}, ${night[2]})`, alpha: night[3] * darkness(sunElevation((w + e) / 2, pole * MAX_LAT, sun)) },
        geometry: { type: 'Polygon' as const, coordinates: [[[w, a], [e, a], [e, b], [w, b], [w, a]]] },
      })
    }
  }
  return { type: 'FeatureCollection', features }
}

export const DAY_NIGHT_LAYER = 'day-night'
const POLES = 'day-night-poles'
/** The night lights over the night side. */
export const NIGHT_LIGHTS = 'night-lights'
/** The photo of the Earth on the globe, fading into the map with the night. */
export const GLOBE_PHOTO = 'globe-photo'
/** Yesterday's clouds over it, seen from far out only. */
export const GLOBE_CLOUDS = 'globe-clouds'
const GLOBE_PHOTO_TILES = `${TILE_ORIGINS.eox}/wmts/1.0.0/s2cloudless-2025_3857/default/g/{z}/{y}/{x}.jpg`
/**
 * Fits the globe to the base: the photo is the globe's far out over every base but the two that are a whole
 * picture of the Earth of their own (Daily, yesterday's pass; Night, the Black Marble), which it would hide; the
 * photo bases far out are a patchwork of passes, the national ones only nearer in. And over the Night base the
 * lights are not laid twice.
 */
export function fitGlobeToBase(map: MapLibreMap, base: string): void {
  const show = (id: string, on: boolean) => map.getLayer(id) && map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none')
  show(GLOBE_PHOTO, base !== 'daily' && base !== 'night')
  show(NIGHT_LIGHTS, base !== 'night')
  // The Daily base is yesterday's pass itself, clouds and all; the Night base has no day side to see them on.
  show(GLOBE_CLOUDS, base !== 'daily' && base !== 'night')
}
let themeNow: MapTheme = 'dark'
let onTheme: (() => void) | null = null
/** Shades the night for the map's theme (see SHADES). */
export function setDayNightTheme(next: MapTheme): void {
  themeNow = next
  onTheme?.()
}
/** The shade's canvas, px a side: the night's edge is soft over a thousand kilometres, so no more is needed. */
const SIZE = 360
/** Redrawn this often, ms: the shadow moves a quarter of a degree a minute. */
const EVERY = 60_000
/**
 * The photo of the Earth, the night and its lights, shown far out and fading into the map from FADE_FROM to
 * FADE_TO, a region across, where the map's own detail takes over.
 */
const FADE_FROM = 8
export const FADE_TO = 10
const fade = (from: unknown = 1) => ['interpolate', ['linear'], ['zoom'], FADE_FROM, from, FADE_TO, 0] as ExpressionSpecification

/**
 * Lays the night over the map (under the labels, `before`): its shade, and over it the lights of the towns, with
 * the photo of the Earth under them both (under `photoBefore`, so the roads show over it as it fades). Moves
 * them on as the Earth turns while they are in view. Returns a function that stops that.
 */
export function addDayNight(map: MapLibreMap, before?: string, photoBefore = before): () => void {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = SIZE
  const context = canvas.getContext('2d')
  if (!context) return () => {}
  const draw = (now: Date) => context.putImageData(new ImageData(nightImage(now, SIZE, SIZE, themeNow), SIZE, SIZE), 0, 0)
  const now = new Date()
  draw(now)
  // Under it all, the Earth as it looks from space, whatever the base: the cloudless Sentinel-2 mosaic the Sat
  // base starts from (the same tiles, so the browser has them already there).
  map.addSource(GLOBE_PHOTO, { type: 'raster', tiles: [GLOBE_PHOTO_TILES], tileSize: 256, maxzoom: FADE_TO })
  map.addLayer(
    { id: GLOBE_PHOTO, type: 'raster', source: GLOBE_PHOTO, maxzoom: FADE_TO, paint: { 'raster-opacity': fade(), 'raster-fade-duration': 200 } },
    photoBefore && map.getLayer(photoBefore) ? photoBefore : before,
  )
  // The clouds over the photo, under the night (so they go dark with the land) and the towns' lights.
  if (!cloudsProtocol) {
    addProtocol(CLOUDS_SCHEME, loadCloudTile)
    cloudsProtocol = true
  }
  let hour = Math.floor(now.getTime() / HOUR)
  map.addSource(GLOBE_CLOUDS, { type: 'raster', tiles: [cloudTiles(hour)], tileSize: 256, maxzoom: CLOUDS_MAXZOOM })
  map.addLayer({
    id: GLOBE_CLOUDS,
    type: 'raster',
    source: GLOBE_CLOUDS,
    maxzoom: CLOUDS_GONE,
    paint: {
      'raster-opacity': ['interpolate', ['linear'], ['zoom'], CLOUDS_THIN, 0.9, CLOUDS_GONE, 0],
      'raster-fade-duration': 200,
      'raster-resampling': 'linear',
    },
  }, before)
  map.addSource(POLES, { type: 'geojson', data: poleCaps(now, themeNow) })
  map.addLayer({
    id: POLES,
    type: 'fill',
    source: POLES,
    maxzoom: FADE_TO,
    paint: { 'fill-color': ['get', 'colour'], 'fill-opacity': fade(['get', 'alpha']), 'fill-antialias': false },
  }, before)
  map.addSource(DAY_NIGHT_LAYER, {
    type: 'canvas',
    canvas,
    animate: false,
    coordinates: [[-180, MAX_LAT], [180, MAX_LAT], [180, -MAX_LAT], [-180, -MAX_LAT]],
  })
  map.addLayer({
    id: DAY_NIGHT_LAYER,
    type: 'raster',
    source: DAY_NIGHT_LAYER,
    maxzoom: FADE_TO,
    paint: { 'raster-opacity': fade(), 'raster-fade-duration': 0, 'raster-resampling': 'linear' },
  }, before)
  // The lights, as sharp as the Black Marble has them: its own tiles, each made to show the night only.
  if (!lightsProtocol) {
    addProtocol(LIGHTS_SCHEME, loadLightsTile)
    lightsProtocol = true
  }
  let bucket = Math.floor(now.getTime() / LIGHTS_EVERY)
  map.addSource(NIGHT_LIGHTS, { type: 'raster', tiles: [lightsTiles(bucket)], tileSize: 256, maxzoom: LIGHTS_MAXZOOM })
  // Gone sooner than the rest: past the Black Marble's own level its towns turn to blurred blobs over the map.
  map.addLayer({
    id: NIGHT_LIGHTS,
    type: 'raster',
    source: NIGHT_LIGHTS,
    maxzoom: LIGHTS_MAXZOOM,
    paint: { 'raster-opacity': ['interpolate', ['linear'], ['zoom'], LIGHTS_MAXZOOM - 2, 1, LIGHTS_MAXZOOM, 0] },
  }, before)

  // A canvas source takes its picture again only while it plays: one frame, then paused. Out of view (closer
  // in than FADE_TO) it is all left until the camera comes back out.
  let stale = false
  const refresh = () => {
    if (map.getZoom() >= FADE_TO) return void (stale = true)
    stale = false
    const now = new Date()
    draw(now)
    map.getSource<GeoJSONSource>(POLES)?.setData(poleCaps(now, themeNow))
    if (Math.floor(now.getTime() / HOUR) !== hour) {
      hour = Math.floor(now.getTime() / HOUR)
      map.getSource<RasterTileSource>(GLOBE_CLOUDS)?.setTiles([cloudTiles(hour)])
    }
    const next = Math.floor(now.getTime() / LIGHTS_EVERY)
    if (next !== bucket) {
      bucket = next
      map.getSource<RasterTileSource>(NIGHT_LIGHTS)?.setTiles([lightsTiles(bucket)])
    }
    const source = map.getSource<CanvasSource>(DAY_NIGHT_LAYER)
    if (!source) return
    source.play()
    map.once('render', () => source.pause())
  }
  const timer = setInterval(refresh, EVERY)
  onTheme = refresh
  const onZoom = () => {
    if (stale) refresh()
  }
  map.on('zoomend', onZoom)
  return () => {
    if (onTheme === refresh) onTheme = null
    clearInterval(timer)
    map.off('zoomend', onZoom)
  }
}

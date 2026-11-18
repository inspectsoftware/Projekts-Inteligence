import type { Feature, FeatureCollection } from 'geojson'
import type { ExpressionSpecification, GeoJSONSource, LayerSpecification, Map as MapLibreMap } from 'maplibre-gl'
import type { MapTheme } from './style'

/**
 * Close in, the streets as they lie on the ground, built lane by lane on our server from the roads
 * of the Baltic states (server/streets/detailed.ts): each carriageway as wide as its lanes, the
 * paint on it (lane lines, block lines beside slip-road lanes, double centre lines, stop lines,
 * zebras, turn arrows), junctions paved across with their kerbs rounded and dotted guides over
 * them, the hatched areas mappers drew (not their islands), and bridges with their shadows. Drawn as a detailed city map draws them: one grey, thin paint.
 * Fetched a z15 tile at a time (about 670 m square) for the tiles in view; the map's own street
 * lines stay underneath, so a street not yet built still shows.
 */
export const STREETS_SOURCE = 'streets'
/** The asphalt from this zoom in; tiles are fetched a little before. */
export const STREETS_ZOOM = 16
/** The paint from this zoom in, as on a detailed city map: further out it is noise. */
export const PAINT_ZOOM = 17
const TILE_ZOOM = 15
/** Tiles kept in hand at most; the least lately seen go first. */
const KEEP = 20

export interface StreetsPalette {
  asphalt: string
  bridge: string
  shadow: string
  paint: string
  island: string
  grass: string
  kerb: string
  pavement: string
  kerbLine: string
  parapet: string
}

export const STREETS_PALETTES: Record<MapTheme, StreetsPalette> = {
  light: { asphalt: '#b4b4b4', bridge: '#bdbdbd', shadow: 'rgba(60,60,50,0.3)', paint: '#ffffff', island: '#cdcdcd', grass: '#c6ea96', kerb: '#c2c2c2', pavement: '#e4e3dd', kerbLine: '#c9c8c1', parapet: '#8c8c8c' },
  dark: { asphalt: '#2c3844', bridge: '#33414e', shadow: 'rgba(0,0,0,0.55)', paint: '#c5d1dc', island: '#2a3542', grass: '#1f3a2c', kerb: '#4a5868', pavement: '#1c2530', kerbLine: '#34404d', parapet: '#56626f' },
}

/** The hatching, a tile of it: the paint's stripes slanting over the asphalt, at twice the screen's pixels. */
export function hatchImage(C: StreetsPalette): { width: number; height: number; data: Uint8Array } {
  const size = 16
  const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))
  const [paint, asphalt] = [rgb(C.paint), rgb(C.asphalt)]
  const data = new Uint8Array(size * size * 4)
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) data.set([...((x + y) % size < 5 ? paint : asphalt), 255], (y * size + x) * 4)
  return { width: size, height: size, data }
}

/** The z15 tiles a view's bounds reach into, at most 16 (a wider view is too far out to draw them). */
export function tilesInView(view: [number, number, number, number], reach = REACH_M): [number, number][] {
  // A piece of road lives in the tile its middle is in, so a long one can show here from the tile next door:
  // those near the view are fetched too, when that keeps to the limit.
  const dLat = reach / 110_540, dLon = reach / (111_320 * Math.cos((((view[1] + view[3]) / 2) * Math.PI) / 180))
  const near = tilesCovering([view[0] - dLon, view[1] - dLat, view[2] + dLon, view[3] + dLat])
  return near.length || !reach ? near : tilesCovering(view)
}

/** How far past the view tiles are fetched: about half the longest piece of road a tile holds. */
const REACH_M = 300

function tilesCovering([west, south, east, north]: [number, number, number, number]): [number, number][] {
  const n = 2 ** TILE_ZOOM
  const tx = (lon: number) => Math.floor(((lon + 180) / 360) * n)
  const ty = (lat: number) => {
    const r = (Math.max(-85, Math.min(85, lat)) * Math.PI) / 180
    return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n)
  }
  const out: [number, number][] = []
  for (let x = tx(west); x <= tx(east); x++) for (let y = ty(north); y <= ty(south); y++) out.push([x, y])
  return out.length > 16 ? [] : out
}

/** Screen pixels a metre takes at zoom 15 in the Baltic states (latitude 57; the map's tiles are 512 px). */
const PX_PER_M_Z15 = (512 * 2 ** 15) / (40_075_016.686 * Math.cos((57 * Math.PI) / 180))
/** A width of so many metres on the ground, at every zoom; never thinner than `min` pixels. */
export function metres(m: number, min = 0): ExpressionSpecification {
  const stops = [15, 16, 17, 18, 19, 20, 21, 22].flatMap((z) => [z, Math.max(m * PX_PER_M_Z15 * 2 ** (z - 15), min)])
  return ['interpolate', ['exponential', 2], ['zoom'], ...stops] as ExpressionSpecification
}

type Ex = ExpressionSpecification
const kind = (...k: string[]): Ex => ['in', ['get', 'kind'], ['literal', k]]
const dash = (d: string): Ex => ['==', ['get', 'dash'], d]
/** Lane and centre line dashes, [paint, gap] in widths of a 0.15 m line. */
export const DASHES = { short: [2 / 0.15, 6 / 0.15], long: [3 / 0.15, 9 / 0.15], approach: [6 / 0.15, 2 / 0.15] }
const level = (above: boolean): Ex => (above ? ['>=', ['get', 'layer'], 1] : ['==', ['get', 'layer'], 0])
const all = (...xs: Ex[]): Ex => ['all', ...xs] as Ex
const any = (...xs: Ex[]): Ex => ['any', ...xs] as Ex

/**
 * The layers, bottom to top, on the ground and then again on bridges: asphalt; the hatching; the
 * paint; the arrows. The bridges' shadows go under them all.
 */
export function streetsLayers(theme: MapTheme): LayerSpecification[] {
  const C = STREETS_PALETTES[theme]
  const asphalt = { source: STREETS_SOURCE, minzoom: STREETS_ZOOM } as const
  const paint = { source: STREETS_SOURCE, minzoom: PAINT_ZOOM } as const
  const set = (above: boolean): LayerSpecification[] => {
    const at = level(above)
    const sfx = above ? '-bridge' : ''
    const road = above ? C.bridge : C.asphalt
    const lines = (id: string, filter: Ex, width: Ex, dasharray?: number[], opacity = 0.9): LayerSpecification =>
      ({ id: `streets-${id}${sfx}`, type: 'line', ...paint, filter: all(at, filter), paint: { 'line-color': C.paint, 'line-width': width, 'line-opacity': opacity, ...(dasharray ? { 'line-dasharray': dasharray } : {}) } }) as LayerSpecification
    return [
      { id: `streets-asphalt${sfx}`, type: 'fill', ...asphalt, filter: all(at, kind('carriageway', 'junction')), paint: { 'fill-color': road } } as LayerSpecification,
      ...(above
        ? []
        : ([
            // Where no car may go: the hatching inside a painted outline. No islands and no wedges between
            // roads parting (the kinds 'island' and 'gore' the streets may carry): drawn, they look wrong.
            { id: 'streets-hatch', type: 'fill', ...asphalt, filter: kind('hatch'), paint: { 'fill-pattern': `streets-hatch-${theme}` } },
            { id: 'streets-hatch-edge', type: 'line', ...paint, filter: kind('hatch'), layout: { 'line-join': 'round' }, paint: { 'line-color': C.paint, 'line-width': metres(0.15, 0.8) } },
          ] as LayerSpecification[])),
      // Dash lengths are in line widths (a 0.15 m line), as Baltic roads are painted: a third of the line is
      // paint, 2 m with 6 m gaps in town and 3 m with 9 m gaps on fast roads; the approach to a junction the other
      // way about, 6 m of paint and 2 m gaps; the block line beside a lane that leaves or joins, 1 m and 1 m.
      lines('lane-short', all(kind('lane-line', 'centre-line'), dash('short')), metres(0.15, 0.8), DASHES.short),
      lines('lane-long', all(kind('lane-line', 'centre-line'), dash('long')), metres(0.15, 0.8), DASHES.long),
      lines('lane-approach', all(kind('lane-line', 'centre-line'), dash('approach')), metres(0.15, 0.8), DASHES.approach),
      lines('lane-solid', any(all(kind('lane-line', 'centre-line'), dash('solid')), kind('edge-line')), metres(0.15, 0.8)),
      lines('lane-block', all(kind('lane-line'), dash('block')), metres(0.4, 1.5), [2.5, 2.5]),
      lines('centre-double', all(kind('centre-line'), dash('double')), metres(0.45, 2.2), undefined, 1),
      // The gap down the middle of a double line: the road showing through.
      { id: `streets-centre-gap${sfx}`, type: 'line', ...paint, filter: all(at, kind('centre-line'), dash('double')), paint: { 'line-color': road, 'line-width': metres(0.15, 0.7) } } as LayerSpecification,
      // A bridge's parapets, drawn over its edges.
      { id: `streets-parapet${sfx}`, type: 'line', ...asphalt, filter: all(at, kind('parapet')), layout: { 'line-cap': 'round' }, paint: { 'line-color': C.parapet, 'line-width': metres(0.5, 1.2) } } as LayerSpecification,
      lines('guide', kind('guide'), metres(0.12, 0.7), [5, 12], 0.7),
      lines('stop', kind('stop-line'), metres(0.4, 1.5)),
      { id: `streets-zebra${sfx}`, type: 'fill', ...paint, filter: all(at, kind('zebra')), paint: { 'fill-color': C.paint, 'fill-opacity': 0.9 } } as LayerSpecification,
      // Turn arrows painted 5 m long, turned the way their lane goes; one image per set of turns (arrowImage).
      {
        id: `streets-arrows${sfx}`,
        type: 'symbol',
        source: STREETS_SOURCE,
        minzoom: PAINT_ZOOM + 0.5,
        filter: all(at, kind('arrow')),
        layout: { 'icon-image': ['get', 'icon'], 'icon-rotate': ['get', 'bearing'], 'icon-rotation-alignment': 'map', 'icon-pitch-alignment': 'map', 'icon-allow-overlap': true, 'icon-ignore-placement': true, 'icon-size': metres(5 / ARROW_PX) },
        paint: { 'icon-color': C.paint, 'icon-opacity': 0.9 },
      } as LayerSpecification,
    ]
  }
  // Tunnels and underpasses first, faint: under the ground, seen through it.
  const tunnels = { id: 'streets-tunnel', type: 'fill', ...asphalt, filter: all(['<', ['get', 'layer'], 0], kind('carriageway', 'junction')), paint: { 'fill-color': C.asphalt, 'fill-opacity': 0.4 } } as LayerSpecification
  // The shadow a bridge casts, off to one side: under all the streets on the ground, so it falls only on the
  // water and the land under it; over them it would spill past the deck's ends onto the road it carries on as.
  // A soft shade drawn as a wide blurred line round the deck is no more: it threw long black spikes out of the
  // deck's corners, round joins or not.
  const shadow = { id: 'streets-bridge-shadow', type: 'fill', ...asphalt, filter: all(level(true), kind('carriageway')), paint: { 'fill-color': C.shadow, 'fill-translate': ['interpolate', ['exponential', 2], ['zoom'], 16, ['literal', [1, 1.5]], 20, ['literal', [10, 14]]], 'fill-translate-anchor': 'map' } } as LayerSpecification
  return [tunnels, shadow, ...set(false), ...set(true)]
}

/** An arrow image's height in pixels: 5 m of road at icon-size 1/… (see the arrows layer). */
const ARROW_PX = 64
/** An arrow shaft's width in pixels. */
export const ARROW_LINE = 4

/**
 * A turn arrow as paint has it, pointing up, in pixels: a shaft and a head for each way the lane goes
 * (arrow-left+through, arrow-right…). As wide as it is high; the 5 m scale is the height's. Narrow enough for
 * a 3 m lane: nothing reaches more than ARROW_REACH m to either side of the shaft, so an arrow in the outer lane
 * keeps off the kerb (an arm out to the side is short, its head smaller than the one going on).
 */
export function arrowShape(name: string): { W: number; H: number; lines: [number, number][][]; heads: [number, number][][] } {
  const H = ARROW_PX, W = ARROW_PX, cx = W / 2
  const turns = name.replace(/^arrow-/, '').split('+')
  // Beside a U-turn's hook (its head coming back down at the top) an arm to the side leaves the shaft lower.
  const split = H * (turns.includes('reverse') && turns.length > 1 ? 0.72 : 0.55)
  const lines: [number, number][][] = [[[cx, H - 2], [cx, split]]]
  const heads: [number, number][][] = []
  // The head: a triangle `len` px ahead of a line's end and `half` px either side, turned the line's way (a, from up).
  const head = (ex: number, ey: number, a: number, len = 12, half = 7) => {
    const c = Math.cos(a), sn = Math.sin(a)
    heads.push(([[0, -len], [-half, 1], [half, 1]] as const).map(([x, y]): [number, number] => [ex + x * c - y * sn, ey + x * sn + y * c]))
  }
  const arm = (x0: number, y0: number, a: number, len: number, headLen?: number, headHalf?: number) => {
    const ex = x0 + Math.sin(a) * len, ey = y0 - Math.cos(a) * len
    lines.push([[x0, y0], [ex, ey]])
    head(ex, ey, a, headLen, headHalf)
  }
  for (const turn of turns) {
    if (turn === 'through') arm(cx, split, 0, split - 14)
    else if (turn === 'reverse') {
      // Up the shaft and round to the left in a half circle, the head pointing back down.
      const r = 5, cy = 18, at = (u: number): [number, number] => [cx - r + r * Math.cos(u), cy - r * Math.sin(u)]
      lines.push([[cx, split], [cx, cy]])
      for (let k = 0; k < 8; k++) lines.push([at((Math.PI * k) / 8), at((Math.PI * (k + 1)) / 8)])
      head(cx - 2 * r, cy, Math.PI, 10, 5)
    } else if (/^slight_/.test(turn)) {
      const a = turn === 'slight_right' ? 0.5 : -0.5
      // Beside a through arrow the exit's branch leaves the shaft low and runs long, its head clear of the other.
      if (turns.includes('through')) arm(cx, H * 0.75, a, 21)
      else arm(cx, split, a, 16)
    } else arm(cx, split, turn === 'right' ? 1.45 : turn === 'left' ? -1.45 : 0, 6, 10, 6)
  }
  return { W, H, lines, heads }
}

/** How far an arrow reaches to either side of its shaft at most, m (see arrowShape): inside a 3 m lane. */
export const ARROW_REACH = 1.3
/** How far out from an arrow's edge its distance field runs, in pixels (as MapLibre's own glyphs: 8). */
const SDF_RADIUS = 8

/**
 * A turn arrow's image (arrowShape) as a distance field, white, for the map to colour (an sdf icon, drawn in
 * the paint's colour): each pixel's alpha says how far it is from the arrow's edge, 0.75 on the edge, rising
 * inside and falling outside by 1/SDF_RADIUS a pixel, as MapLibre reads an sdf image. So the map draws the
 * edge crisp and smooth at every size, a slanting arm as whole as an upright one (a plain antialiased image read
 * as a field loses the soft quarter of its edge and shows its pixels' steps when the icon is drawn larger).
 */
export function arrowImage(name: string): { width: number; height: number; data: Uint8Array } {
  const { W, H, lines, heads } = arrowShape(name)
  const segment = (px: number, py: number, [ax, ay]: [number, number], [bx, by]: [number, number]) => {
    const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy
    const t = l2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0
    return Math.hypot(px - ax - t * dx, py - ay - t * dy)
  }
  // To a head: the way to its nearest side, less than nothing inside it.
  const triangle = (px: number, py: number, t: [number, number][]) => {
    const d = Math.min(...t.map((p, i) => segment(px, py, p, t[(i + 1) % t.length])))
    const side = t.map(([ax, ay], i) => {
      const [bx, by] = t[(i + 1) % t.length]
      return Math.sign((bx - ax) * (py - ay) - (by - ay) * (px - ax))
    })
    return side.every((s) => s >= 0) || side.every((s) => s <= 0) ? -d : d
  }
  const data = new Uint8Array(W * H * 4)
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const px = x + 0.5, py = y + 0.5
      let d = Infinity
      for (const [p, q] of lines) d = Math.min(d, segment(px, py, p, q) - ARROW_LINE / 2)
      for (const t of heads) d = Math.min(d, triangle(px, py, t))
      data.set([255, 255, 255, Math.round(255 * Math.max(0, Math.min(1, 0.75 - d / SDF_RADIUS)))], (y * W + x) * 4)
    }
  }
  return { width: W, height: H, data }
}

let map: MapLibreMap | null = null
let theme: MapTheme = 'dark'
let on = true
/** Whether the server has the roads to build streets from: until it answers with one, nothing is hidden. */
let served = false
const tiles = new Map<string, Feature[]>()
const asked = new Set<string>()

/** The map's own street lines (src/map/ownStyle.ts), which ours replace from STREETS_ZOOM in. */
export const BASE_ROADS = ['own-road-minor', 'own-road-mid', 'own-road-major', 'own-road-motorway']

/** Close in, the map's own street lines go where ours are drawn, so none shows wider beneath them. */
function hideBaseRoads(): void {
  if (!map) return
  const hide = on && served
  for (const id of BASE_ROADS) {
    // Pedestrian streets and busways are not built as carriageways: they keep their line.
    if (map.getLayer(id)) map.setPaintProperty(id, 'line-opacity', hide ? ['step', ['zoom'], 1, STREETS_ZOOM, ['match', ['get', 'class'], ['pedestrian', 'busway'], 1, 0]] : 1)
  }
}

function draw(): void {
  if (!map) return
  if (!served) {
    served = true
    hideBaseRoads()
  }
  const features = [...tiles.values()].flat()
  // Each set of turns the arrows in hand need, made the first time it is seen.
  for (const f of features) {
    const icon = f.properties?.icon as string | undefined
    if (!icon || map.hasImage(icon)) continue
    map.addImage(icon, arrowImage(icon), { sdf: true })
  }
  // Only the tiles come and gone, not every street in hand again: sent whole, ten megabytes of them
  // were copied to the map's worker and every tile of the source made again, the map frozen for half
  // a second each time a tile came in. Each feature is given an id for it to be taken out by. With
  // the source gone (the map made again) nothing is counted as sent: addStreets sends them all anew.
  const src = map.getSource(STREETS_SOURCE) as GeoJSONSource | undefined
  if (src) {
    const remove: number[] = []
    for (const [key, ids] of sent) {
      if (tiles.has(key)) continue
      remove.push(...ids)
      sent.delete(key)
    }
    const add: Feature[] = []
    for (const [key, list] of tiles) {
      if (sent.has(key)) continue
      sent.set(key, list.map((f) => (f.id = nextId++)))
      add.push(...list)
    }
    if (add.length || remove.length) src.updateData({ add, remove })
  }
  for (const listener of listeners) listener(features)
}

/** The tiles whose features are in the map's source, with the ids they were given there. */
const sent = new Map<string, number[]>()
let nextId = 1

const listeners = new Set<(features: Feature[]) => void>()

/**
 * Told the streets in hand each time they change (none while they are switched off), for what is
 * built on them: the bridges stand in 3D under their decks (map/bridges.ts). Returns the unsubscribe.
 */
export function onStreetsTiles(listener: (features: Feature[]) => void): () => void {
  listeners.add(listener)
  if (map && tiles.size) listener(on ? [...tiles.values()].flat() : [])
  return () => listeners.delete(listener)
}

/** Fetch the tiles in view not yet in hand; drop the least lately seen past KEEP. */
async function refresh(): Promise<void> {
  if (!map || !on || map.getZoom() < STREETS_ZOOM - 0.5) return
  const b = map.getBounds()
  const wanted = tilesInView([b.getWest(), b.getSouth(), b.getEast(), b.getNorth()])
  for (const [x, y] of wanted) {
    const key = `${x}/${y}`
    const have = tiles.get(key)
    if (have) {
      // Seen again: to the back of the queue.
      tiles.delete(key)
      tiles.set(key, have)
      continue
    }
    if (asked.has(key)) continue
    asked.add(key)
    void fetch(`/api/streets/${TILE_ZOOM}/${key}`)
      .then((res) => (res.ok ? (res.json() as Promise<FeatureCollection>) : null))
      .then((fc) => {
        if (!fc) return
        tiles.set(key, fc.features)
        while (tiles.size > KEEP) tiles.delete(tiles.keys().next().value!)
        draw()
      })
      .catch(() => {})
      // Not there now: asked again on a later move.
      .finally(() => asked.delete(key))
  }
}

export function addStreets(target: MapLibreMap, before: string): void {
  if (target.getSource(STREETS_SOURCE)) return
  map = target
  sent.clear()
  target.addSource(STREETS_SOURCE, { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, tolerance: 0.2 })
  for (const t of ['light', 'dark'] as const) if (!target.hasImage(`streets-hatch-${t}`)) target.addImage(`streets-hatch-${t}`, hatchImage(STREETS_PALETTES[t]), { pixelRatio: 2 })
  for (const layer of streetsLayers(theme)) target.addLayer({ ...layer, layout: { ...layer.layout, visibility: on ? 'visible' : 'none' } } as LayerSpecification, target.getLayer(before) ? before : undefined)
  target.on('moveend', () => void refresh())
  void refresh()
  // Tiles already in hand from the map before this one: refresh skips them, so sent here.
  if (tiles.size) draw()
}

export function setStreetsTheme(next: MapTheme): void {
  theme = next
  if (!map) return
  for (const layer of streetsLayers(theme)) {
    for (const [key, value] of Object.entries(layer.paint ?? {})) {
      if ((key.endsWith('color') || key.endsWith('pattern')) && map.getLayer(layer.id)) map.setPaintProperty(layer.id, key as Parameters<MapLibreMap['setPaintProperty']>[1], value)
    }
  }
  hideBaseRoads()
}

/** Over a photo the streets lane by lane come in from this zoom, so further out the photo is left clear. */
export const PHOTO_STREETS_ZOOM = 17

/**
 * Over a photo: the streets from PHOTO_STREETS_ZOOM in, so the lanes and the lines between them (the
 * oncoming side's too) read on the photo. Their asphalt stays solid: see-through, the photo's own paint
 * would show a little beside ours, and pieces overlapping at junctions would show their seams.
 */
export function setStreetsOverPhoto(photo: boolean): void {
  if (!map) return
  for (const layer of streetsLayers(theme)) {
    if (!map.getLayer(layer.id)) continue
    const min = layer.minzoom ?? 0
    map.setLayerZoomRange(layer.id, photo ? Math.max(min, PHOTO_STREETS_ZOOM) : min, 24)
  }
}

/** Whether the streets lane by lane are drawn at all. */
export function setStreetsOn(next: boolean): void {
  on = next
  if (!map) return
  for (const layer of streetsLayers(theme)) if (map.getLayer(layer.id)) map.setLayoutProperty(layer.id, 'visibility', on ? 'visible' : 'none')
  for (const listener of listeners) listener(on ? [...tiles.values()].flat() : [])
  hideBaseRoads()
  void refresh()
}

// The map holds this module's layers: a change reloads the page rather than losing hold of them.
import.meta.hot?.accept(() => window.location.reload())

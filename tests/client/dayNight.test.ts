import { describe, expect, it } from 'vitest'
import type { Map as MapLibreMap } from 'maplibre-gl'
import { cloudDayWeight, cloudRows, cloudTile, GLOBE_UNTIL, LABELS_FROM, SPIN_UNTIL, darkness, restKind, hideLabelsFarOut, lightsTile, nightImage, poleCaps, projectionAt, subsolarPoint, sunElevation } from '../../src/map/dayNight'

describe('names far out', () => {
  it('hides every name below LABELS_FROM, those added later too, and leaves the lines and closer names alone', () => {
    const layers: Record<string, { type: string; minzoom: number; maxzoom: number }> = {
      'place-country': { type: 'symbol', minzoom: 0, maxzoom: 24 },
      'boundary-country': { type: 'line', minzoom: 0, maxzoom: 24 },
      'label-street': { type: 'symbol', minzoom: 13, maxzoom: 24 },
    }
    let onStyle = () => {}
    const map = {
      getLayersOrder: () => Object.keys(layers),
      getLayer: (id: string) => layers[id],
      setLayerZoomRange: (id: string, min: number, max: number) => Object.assign(layers[id], { minzoom: min, maxzoom: max }),
      on: (_: string, f: () => void) => (onStyle = f),
      off: () => {},
    } as unknown as MapLibreMap
    hideLabelsFarOut(map)
    expect(layers['place-country'].minzoom).toBe(LABELS_FROM)
    expect(layers['boundary-country'].minzoom).toBe(0)
    expect(layers['label-street'].minzoom).toBe(13)
    layers['timezone-names'] = { type: 'symbol', minzoom: 0, maxzoom: 24 }
    onStyle()
    expect(layers['timezone-names'].minzoom).toBe(LABELS_FROM)
    // The time zones' offsets belong to the whole world.
    layers['timezones-label'] = { type: 'symbol', minzoom: 0, maxzoom: 24 }
    onStyle()
    expect(layers['timezones-label'].minzoom).toBe(0)
  })

  it('keeps the home view of the Baltic states on a narrow phone (about zoom 4.9) named and still', () => {
    expect(LABELS_FROM).toBeLessThan(4.85)
    expect(SPIN_UNTIL).toBeLessThanOrEqual(LABELS_FROM)
  })
})

describe('the globe turning', () => {
  it('goes on after its own step, waits after a hand, and stops after a move the app made', () => {
    expect(restKind({ spin: true })).toBe('spin')
    expect(restKind({ originalEvent: new Event('mouseup') })).toBe('hand')
    expect(restKind({ byHand: true })).toBe('hand')
    // A flight to a place, a link, the intro: what the camera was sent to stays in view.
    expect(restKind({})).toBe('app')
  })
})

describe('the globe far out, with the night side in shadow', () => {
  it('is a globe far out and the flat map from zoom 12, where the globe has turned flat anyway', () => {
    expect(GLOBE_UNTIL).toBe(12)
    expect(projectionAt(1.5)).toBe('globe')
    expect(projectionAt(11.99)).toBe('globe')
    expect(projectionAt(12)).toBe('mercator')
    expect(projectionAt(18)).toBe('mercator')
  })

  it('puts the Sun over the tropics at the solstices and over the equator at the equinox', () => {
    // 2024's solstices and March equinox (UTC).
    expect(subsolarPoint(new Date('2024-06-20T20:51:00Z'))[1]).toBeCloseTo(23.44, 1)
    expect(subsolarPoint(new Date('2024-12-21T09:20:00Z'))[1]).toBeCloseTo(-23.44, 1)
    expect(Math.abs(subsolarPoint(new Date('2024-03-20T03:06:00Z'))[1])).toBeLessThan(0.05)
  })

  it('puts the Sun over the longitude where it is noon, the equation of time apart', () => {
    // Mid-November the Sun runs about 15 minutes ahead of the clock: at 12:00 UTC it is noon about 3.8° west.
    const [lon] = subsolarPoint(new Date('2026-11-17T12:00:00Z'))
    expect(lon).toBeGreaterThan(-4.5)
    expect(lon).toBeLessThan(-3)
    // Six hours later it is over the Americas, 90° on.
    const [later] = subsolarPoint(new Date('2026-11-17T18:00:00Z'))
    expect(later).toBeCloseTo(lon - 90, 0)
  })

  it('has the Sun overhead under it and straight below on the far side', () => {
    const sun = subsolarPoint(new Date('2026-11-17T16:34:00Z'))
    expect(sunElevation(sun[0], sun[1], sun)).toBeCloseTo(90, 5)
    expect(sunElevation(sun[0] + 180, -sun[1], sun)).toBeCloseTo(-90, 5)
  })

  it('darkens nothing by day and all of it from 10° below the horizon, deepening through dusk', () => {
    expect(darkness(30)).toBe(0)
    expect(darkness(0.8)).toBe(0)
    expect(darkness(-10)).toBe(1)
    expect(darkness(-90)).toBe(1)
    for (let el = 0.8; el > -10; el -= 0.5) expect(darkness(el - 0.5)).toBeGreaterThanOrEqual(darkness(el))
    expect(darkness(-5)).toBeGreaterThan(0.3)
    expect(darkness(-5)).toBeLessThan(0.7)
  })

  it('shades the night side and lights the day side, row by row as the map is laid out', () => {
    const W = 360, H = 360
    // 2026-11-17 16:34 UTC: the Sun over Peru, Rīga long after sunset.
    const date = new Date('2026-11-17T16:34:00Z')
    const image = nightImage(date, W, H, 'dark')
    const alpha = (lon: number, lat: number) => {
      const x = Math.floor(((lon + 180) / 360) * W)
      const y = Math.floor(((1 - Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) / Math.PI) / 2) * H)
      return image[(y * W + x) * 4 + 3]
    }
    const sun = subsolarPoint(date)
    // The day left as it is, under the photo of the Earth.
    expect(alpha(sun[0], sun[1])).toBe(0)
    expect(alpha(24.1, 56.95)).toBe(Math.round(255 * 0.72))
    // Over the light map, the day is left as it is.
    expect(nightImage(date, W, H, 'light')[(Math.floor(H / 2) * W + Math.floor(((sun[0] + 180) / 360) * W)) * 4 + 3]).toBe(0)
  })

  it('shades each pole as dark as it is there: the north in its polar night in November, the south in sun', () => {
    const caps = poleCaps(new Date('2026-11-17T12:00:00Z'), 'dark').features
    const north = caps.filter((f) => f.geometry.coordinates[0][0][1] > 85), south = caps.filter((f) => f.geometry.coordinates[0][0][1] < -85)
    expect(north.length + south.length).toBe(caps.length)
    for (const f of north) expect(f.properties.alpha).toBeCloseTo(0.72, 5)
    for (const f of south) expect(f.properties.alpha).toBeCloseTo(0, 5)
  })

  it('shades a cap as the image’s edge beside it, lit on one side and dark on the other at an equinox', () => {
    const date = new Date('2026-03-20T12:00:00Z'), W = 360
    const image = nightImage(date, W, W, 'dark')
    for (const f of poleCaps(date, 'dark').features) {
      const ring = f.geometry.coordinates[0], mid = (ring[0][0] + ring[1][0]) / 2
      const row = ring[0][1] > 0 ? 0 : W - 1, x = Math.floor(((mid + 180) / 360) * W)
      expect(Math.abs(f.properties.alpha * 255 - image[(row * W + x) * 4 + 3])).toBeLessThan(6)
    }
    const alphas = poleCaps(date, 'dark').features.map((f) => f.properties.alpha)
    expect(Math.max(...alphas) - Math.min(...alphas)).toBeGreaterThan(0.2)
  })
})

describe('the lights of the towns at night', () => {
  it('shows a tile of the Earth at night where it is night and lets the day through it', () => {
    // 2026-11-17 16:34 UTC: the Sun over Peru. Zoom 3 tile 5/2 is Central Asia, deep in the night; 2/4 South America, in the day.
    const date = new Date('2026-11-17T16:34:00Z')
    const opaque = () => new Uint8ClampedArray(16 * 16 * 4).fill(255)
    const riga = lightsTile(date, 3, 5, 2, opaque(), 16)
    const peru = lightsTile(date, 3, 2, 4, opaque(), 16)
    for (let i = 3; i < riga.length; i += 4) expect(riga[i]).toBe(255)
    for (let i = 3; i < peru.length; i += 4) expect(peru[i]).toBe(0)
    // Colours are left alone; only how much of it shows.
    expect(riga[0]).toBe(255)
  })

  it('fades the lights in across the evening, as the shade deepens', () => {
    const date = new Date('2026-11-17T16:34:00Z')
    // One tile across the whole world: its row through the equator runs from day through dusk into night.
    const tile = lightsTile(date, 0, 0, 0, new Uint8ClampedArray(256 * 256 * 4).fill(255))
    const row = Array.from({ length: 256 }, (_, x) => tile[(128 * 256 + x) * 4 + 3])
    const values = new Set(row)
    expect(values.has(0)).toBe(true)
    expect(values.has(255)).toBe(true)
    expect([...values].some((v) => v > 0 && v < 255)).toBe(true)
  })
})

describe('the clouds over the globe', () => {
  const pass = (r: number, g: number, b: number) => {
    const rgba = new Uint8ClampedArray(9 * 4)
    for (let i = 0; i < 9; i++) rgba.set([r, g, b, 255], i * 4)
    return rgba
  }
  const middle = (passes: Uint8ClampedArray[]) => cloudTile(passes, 3)[4 * 4 + 3]

  it('keeps the white and drops the land, the sea and sand', () => {
    expect(middle([pass(235, 238, 240)])).toBe(255)
    expect(middle([pass(20, 40, 70)])).toBe(0)
    expect(middle([pass(60, 90, 40)])).toBe(0)
    expect(middle([pass(225, 190, 140)])).toBe(0)
    const thin = middle([pass(150, 152, 156)])
    expect(thin).toBeGreaterThan(0)
    expect(thin).toBeLessThan(255)
  })

  it('averages the passes that saw a place, and leaves out those that did not', () => {
    // Cloud in one pass, clear sea in another: half a cloud, not a hard edge.
    expect(middle([pass(235, 238, 240), pass(20, 40, 70)])).toBeCloseTo(128, -1)
    // A gap between one satellite's strips (black) does not thin the other's cloud.
    expect(middle([pass(235, 238, 240), pass(0, 0, 0)])).toBe(255)
    expect(middle([pass(0, 0, 0)])).toBe(0)
  })

  it('fades them out towards the winter pole, where the sun is too low for the pictures, and not in summer', () => {
    // A z2 tile from the equator to about 67° north: whole in the tropics, gone up at the top in November.
    const winter = cloudRows('2026-11-17', 2, 1)
    expect(winter[255]).toBe(1)
    expect(winter[0]).toBe(0)
    for (let i = 1; i < 256; i++) expect(winter[i]).toBeGreaterThanOrEqual(winter[i - 1])
    expect(cloudRows('2026-06-20', 2, 1)[0]).toBe(1)
  })

  it('takes each place from one day or the next, adding up to one, the seam at night', () => {
    const day = 24 * 3_600_000
    const now = Date.parse('2026-11-18T20:00:00Z')
    const start = Date.parse('2026-11-18T00:00:00Z')
    for (let lon = -180; lon <= 180; lon += 7.5) {
      const sum = [0, 1, 2, 3].reduce((s, back) => s + cloudDayWeight(start - back * day, lon, now), 0)
      expect(sum).toBeCloseTo(1, 6)
    }
    // Where it is early afternoon now, yesterday's pass alone (a day old): no seam in daylight.
    expect(cloudDayWeight(start - day, -97.5, now)).toBe(1)
    // The handover is where it is about half past one at night: 20:00 UTC is 01:30 at 82.5° E.
    expect(cloudDayWeight(start, 82.5, now)).toBeCloseTo(0.5, 6)
    expect(cloudDayWeight(start - day, 82.5, now)).toBeCloseTo(0.5, 6)
  })
})

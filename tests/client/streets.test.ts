import { describe, expect, it } from 'vitest'
import { ARROW_LINE, ARROW_REACH, arrowImage, arrowShape, DASHES, hatchImage, metres, PAINT_ZOOM, STREETS_PALETTES, STREETS_SOURCE, STREETS_ZOOM, streetsLayers, tilesInView } from '../../src/map/streets'

describe('streets lane by lane on the map', () => {
  it('fetches the z15 tiles a view reaches into, and none for a view too wide', () => {
    // A few hundred metres of central Rīga: one tile or a few.
    const few = tilesInView([24.1, 56.948, 24.108, 56.952])
    expect(few.length).toBeGreaterThan(0)
    expect(few.length).toBeLessThanOrEqual(4)
    for (const [x, y] of few) {
      expect(x).toBe(Math.floor(((24.1 + 180) / 360) * 2 ** 15) + (x - few[0][0]))
      expect(y).toBeGreaterThan(0)
    }
    expect(tilesInView([23.5, 56.5, 24.5, 57.2])).toEqual([])
  })

  it('also fetches the tile next door, whose long pieces of road reach into the view', () => {
    // A close view of the A10 by K Senukai, well inside tile 18568/10049; the trunk there is a piece whose
    // middle lies in the tile to the north.
    const view: [number, number, number, number] = [24.0012, 56.9374, 24.0028, 56.9382]
    expect(tilesInView(view, 0)).toEqual([[18568, 10049]])
    expect(tilesInView(view)).toContainEqual([18568, 10048])
    expect(tilesInView(view).length).toBeLessThanOrEqual(16)
  })

  it('draws the asphalt, then what lies on it, then the paint; a bridge after the ground, its shadow under all', () => {
    const ids = streetsLayers('light').map((l) => l.id)
    const at = (id: string) => ids.indexOf(id)
    expect(at('streets-tunnel')).toBe(0)
    expect(ids.some((id) => id.startsWith('streets-sidewalk'))).toBe(false)
    expect(at('streets-hatch')).toBeGreaterThan(at('streets-asphalt'))
    expect(at('streets-lane-short')).toBeGreaterThan(at('streets-hatch'))
    expect(at('streets-arrows')).toBeGreaterThan(at('streets-lane-short'))
    expect(at('streets-asphalt-bridge')).toBeGreaterThan(at('streets-arrows'))
    // Under the ground's asphalt, so no shadow spills past a deck's ends onto the road it meets.
    expect(at('streets-bridge-shadow')).toBeGreaterThan(at('streets-tunnel'))
    // No wide blurred shade round a deck: it drew black spikes out of the deck's corners.
    expect(streetsLayers('dark').some((l) => l.type === 'line' && 'line-blur' in (l.paint ?? {}))).toBe(false)
    expect(at('streets-bridge-shadow')).toBeLessThan(at('streets-asphalt'))
    expect(new Set(ids).size).toBe(ids.length)
    for (const layer of streetsLayers('dark')) {
      expect((layer as { source: string }).source).toBe(STREETS_SOURCE)
      // The asphalt from STREETS_ZOOM; the paint, as on a detailed city map, only closer in.
      expect(layer.minzoom).toBeGreaterThanOrEqual(STREETS_ZOOM)
    }
    expect(streetsLayers('light').find((l) => l.id === 'streets-lane-short')!.minzoom).toBe(PAINT_ZOOM)
  })

  it('gives each theme its own asphalt and paint', () => {
    const colour = (theme: 'light' | 'dark') => (streetsLayers(theme).find((l) => l.id === 'streets-asphalt')!.paint as Record<string, unknown>)['fill-color']
    expect(colour('light')).toBe(STREETS_PALETTES.light.asphalt)
    expect(colour('dark')).toBe(STREETS_PALETTES.dark.asphalt)
    expect(STREETS_PALETTES.light.asphalt).not.toBe(STREETS_PALETTES.dark.asphalt)
  })

  it('draws paint as wide as it is on the road: twice as wide a zoom closer in', () => {
    const stops = (metres(0.15) as unknown[]).slice(3) as number[]
    const at = (z: number) => stops[stops.indexOf(z) + 1]
    expect(at(19) / at(18)).toBeCloseTo(2, 6)
    // About 6 px a metre at zoom 18 in the Baltic states.
    expect(at(18) / 0.15).toBeGreaterThan(5)
    expect(at(18) / 0.15).toBeLessThan(7)
    expect((metres(0.15, 1).slice(3) as number[])[1]).toBe(1)
  })

  it('dashes lane and centre lines as Baltic roads are painted: a third paint, the approach the other way about', () => {
    // [paint, gap] in widths of a 0.15 m line, in metres.
    const m = (d: number[]) => d.map((x) => Math.round(x * 0.15 * 10) / 10)
    expect(m(DASHES.short)).toEqual([2, 6])
    expect(m(DASHES.long)).toEqual([3, 9])
    expect(m(DASHES.approach)).toEqual([6, 2])
    const layer = (id: string) => streetsLayers('light').find((l) => l.id === id) as { paint: Record<string, unknown>; filter: unknown }
    expect(layer('streets-lane-long').paint['line-dasharray']).toEqual(DASHES.long)
    expect(JSON.stringify(layer('streets-lane-long').filter)).toContain('centre-line')
    expect(layer('streets-lane-approach').paint['line-dasharray']).toEqual(DASHES.approach)
  })

  it('draws no islands, no wedges between roads and no chevrons, whatever the streets carry', () => {
    const filters = JSON.stringify(streetsLayers('light').map((l) => (l as { filter?: unknown }).filter))
    for (const k of ['island', 'gore', 'chevron']) expect(filters).not.toContain(`"${k}"`)
  })

  it('hatches in the theme’s paint over its asphalt', () => {
    const paint = (theme: 'light' | 'dark', id: string) => streetsLayers(theme).find((l) => l.id === id)!.paint as Record<string, unknown>
    expect(paint('dark', 'streets-hatch')['fill-pattern']).toBe('streets-hatch-dark')
    const { width, height, data } = hatchImage(STREETS_PALETTES.light)
    expect(data.length).toBe(width * height * 4)
    const pixels = new Set(Array.from({ length: width * height }, (_, i) => Array.from(data.slice(i * 4, i * 4 + 3), (v) => v.toString(16).padStart(2, '0')).join('')))
    expect([...pixels].sort()).toEqual(['b4b4b4', 'ffffff'])
  })

  it('draws every turn arrow whole on its image, a head turned out to the side too', () => {
    const turns = ['through', 'left', 'right', 'slight_left', 'slight_right', 'reverse']
    const names = turns.flatMap((a) => turns.map((b) => [...new Set([a, b])].sort().join('+')))
    for (const name of names) {
      const { W, H, lines, heads } = arrowShape(`arrow-${name}`)
      expect(H).toBe(64)
      for (const [x, y] of heads.flat()) {
        expect(x).toBeGreaterThanOrEqual(0)
        expect(x).toBeLessThanOrEqual(W)
        expect(y).toBeGreaterThanOrEqual(0)
        expect(y).toBeLessThanOrEqual(H)
      }
      for (const [x, y] of lines.flat()) {
        expect(x - ARROW_LINE / 2).toBeGreaterThanOrEqual(0)
        expect(x + ARROW_LINE / 2).toBeLessThanOrEqual(W)
        expect(y + ARROW_LINE / 2).toBeLessThanOrEqual(H)
      }
    }
  })

  it('keeps every arrow inside a 3 m lane: no arm or head more than ARROW_REACH m beside its shaft', () => {
    const turns = ['through', 'left', 'right', 'slight_left', 'slight_right', 'reverse']
    const names = turns.flatMap((a) => turns.map((b) => [...new Set([a, b])].sort().join('+')))
    expect(ARROW_REACH).toBeLessThanOrEqual(1.3)
    for (const name of names) {
      const { W, H, lines, heads } = arrowShape(`arrow-${name}`)
      // (the image's height is 5 m)
      const most = (ARROW_REACH * H) / 5
      for (const [x] of heads.flat()) expect(Math.abs(x - W / 2)).toBeLessThanOrEqual(most)
      for (const [x] of lines.flat()) expect(Math.abs(x - W / 2) + ARROW_LINE / 2).toBeLessThanOrEqual(most)
    }
  })

  it('makes an arrow’s image a distance field, so a slanting arm draws as whole as an upright one', () => {
    const { width, height, data } = arrowImage('arrow-slight_right+through')
    expect(data.length).toBe(width * height * 4)
    const alpha = (x: number, y: number) => data[(Math.floor(y) * width + Math.floor(x)) * 4 + 3]
    const { lines } = arrowShape('arrow-slight_right+through')
    // Inside the paint, all along each line (the slanting branch too): over the 0.75 the map draws the edge at.
    for (const [[ax, ay], [bx, by]] of lines) for (let t = 0; t <= 1; t += 0.1) expect(alpha(ax + (bx - ax) * t, ay + (by - ay) * t)).toBeGreaterThan(191)
    // Out from the shaft: falling by 1/8 a pixel, through the edge 2 px out, to nothing 8 px out.
    const row = Array.from({ length: 8 }, (_, k) => alpha(32 + k, 58))
    for (let k = 1; k < row.length; k++) expect(row[k]).toBeLessThan(row[k - 1])
    expect(alpha(32 + 1.5, 58)).toBeGreaterThan(191)
    expect(alpha(32 + 2.5, 58)).toBeLessThan(191)
    expect(alpha(32 + 9, 58)).toBe(0)
  })

  it('draws an exit beside a through arrow as its own branch, and a U-turn as a hook coming back down', () => {
    // The exit's head is clear of the through head (no corner of one within 3 px of the other's).
    const { heads } = arrowShape('arrow-slight_right+through')
    const gap = Math.min(...heads[0].flatMap(([x, y]) => heads[1].map(([u, v]) => Math.hypot(x - u, y - v))))
    expect(gap).toBeGreaterThan(3)
    // The U-turn's head points down (its tip below its base), left of the shaft.
    const [[tip, b1, b2]] = arrowShape('arrow-reverse').heads
    expect(tip[1]).toBeGreaterThan(Math.max(b1[1], b2[1]))
    expect(tip[0]).toBeLessThan(32)
  })
})

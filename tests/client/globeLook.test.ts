import { describe, expect, it } from 'vitest'
import { destination, fitEllipse, glowBackground, limb } from '../../src/map/glow'
import { STAR_TILE, starOffset, starfield } from '../../src/map/stars'

const DEG = Math.PI / 180

/**
 * A globe of radius R px seen straight on from far away, its middle over [lon0, lat0], at [cx, cy] on the screen:
 * where a point is drawn, the far side through the globe as MapLibre draws it.
 */
function orthographic(lon0: number, lat0: number, R: number, cx: number, cy: number) {
  const φ0 = lat0 * DEG
  return ([lon, lat]: [number, number]) => {
    const φ = lat * DEG, λ = (lon - lon0) * DEG
    return {
      x: cx + R * Math.cos(φ) * Math.sin(λ),
      y: cy - R * (Math.cos(φ0) * Math.sin(φ) - Math.sin(φ0) * Math.cos(φ) * Math.cos(λ)),
    }
  }
}

/**
 * A globe of radius 1 seen in perspective from `distance` out over [0, 0], the camera turned `tilt` degrees up
 * off its middle (as tilting the map does), `focal` px: where a point is drawn, on a 1600 by 1000 px screen.
 */
function perspective(distance: number, tilt: number, focal: number) {
  const t = tilt * DEG
  // The camera on +z; forward towards the globe, turned up by the tilt.
  const forward = [0, Math.sin(t), -Math.cos(t)], up = [0, Math.cos(t), Math.sin(t)]
  const at = (p: number[]) => {
    const v = [p[0], p[1], p[2] - distance]
    const z = v[1] * forward[1] + v[2] * forward[2]
    return { x: 800 + (focal * v[0]) / z, y: 500 - (focal * (v[1] * up[1] + v[2] * up[2])) / z, z }
  }
  const project = ([lon, lat]: [number, number]) => at([Math.cos(lat * DEG) * Math.sin(lon * DEG), Math.sin(lat * DEG), Math.cos(lat * DEG) * Math.cos(lon * DEG)])
  // The true edge: where the line of sight just grazes the globe, a ring at z = 1 / distance; the part in front.
  const r = Math.sqrt(1 - 1 / distance ** 2)
  const edge = Array.from({ length: 72 }, (_, k) => at([r * Math.cos(k * 5 * DEG), r * Math.sin(k * 5 * DEG), 1 / distance])).filter((p) => p.z > 0)
  return [project, edge] as const
}

describe('the air round the globe', () => {
  it('goes the right way and distance over the sphere', () => {
    const [lon, lat] = destination([24, 0], 90, 0)
    expect(lat).toBeCloseTo(90, 5)
    const east = destination([0, 0], 45, 90)
    expect(east[0]).toBeCloseTo(45, 5)
    expect(east[1]).toBeCloseTo(0, 5)
    expect(Number.isFinite(lon)).toBe(true)
  })

  it("finds the Earth's edge on the screen, wherever the middle of the view is", () => {
    for (const [lon0, lat0] of [[24, 57], [-100, 0], [150, -60]] as const) {
      const [x, y, rx, ry] = limb([lon0, lat0], 0, orthographic(lon0, lat0, 300, 400, 420))!
      expect(Math.abs(x - 400)).toBeLessThan(0.5)
      expect(Math.abs(y - 420)).toBeLessThan(0.5)
      expect(Math.abs(rx - 300)).toBeLessThan(0.5)
      expect(Math.abs(ry - 300)).toBeLessThan(0.5)
    }
  })

  it('finds it with the middle of the view off the middle of the globe, as with the camera tilted', () => {
    // The view's middle 40° from the globe's: the edge lies far nearer on one side than the other.
    const [x, y, rx, ry] = limb([24, 57], 30, orthographic(24, 17, 300, 400, 420))!
    expect(Math.abs(x - 400)).toBeLessThan(0.5)
    expect(Math.abs(y - 420)).toBeLessThan(0.5)
    expect(Math.abs(rx - 300)).toBeLessThan(0.5)
    expect(Math.abs(ry - 300)).toBeLessThan(0.5)
  })

  it('finds it seen in perspective with the camera tilted, where the edge is a little oval', () => {
    for (const [distance, tilt] of [[3, 0], [3, 12], [1.8, 25]] as const) {
      const [project, edge] = perspective(distance, tilt, 900)
      const [x, y, rx, ry] = limb([0, 20], 15, project)!
      for (const p of edge) {
        const off = (Math.hypot((p.x - x) / rx, (p.y - y) / ry) - 1) * Math.max(rx, ry)
        expect(Math.abs(off)).toBeLessThan(1)
      }
    }
  })

  it("finds it with the camera so low and tilted its own plane cuts the globe, not where that plane does", () => {
    // Ways down the screen run under the camera, through its plane, where the screen flips round thousands of px off.
    for (const [distance, tilt] of [[1.3, 50], [1.15, 58]] as const) {
      const [project, edge] = perspective(distance, tilt, 1500)
      expect(distance * Math.cos(tilt * DEG)).toBeLessThan(1)
      const [x, y, rx, ry] = limb([0, 20], 0, project, 1600)!
      const seen = edge.filter((p) => p.x > 0 && p.x < 1600 && p.y > 0 && p.y < 1000)
      expect(seen.length).toBeGreaterThan(3)
      // The horizon across the top of the screen: the rim's top, straight above or below each point of it.
      for (const p of seen) expect(Math.abs(y - ry * Math.sqrt(1 - ((p.x - x) / rx) ** 2) - p.y)).toBeLessThan(1)
    }
  })

  it('puts an ellipse through points on it, and none through a line', () => {
    const on = Array.from({ length: 6 }, (_, k) => ({ x: 10 + 50 * Math.cos(k), y: -20 + 40 * Math.sin(k) }))
    const [x, y, rx, ry] = fitEllipse(on)!
    expect(x).toBeCloseTo(10, 6)
    expect(y).toBeCloseTo(-20, 6)
    expect(rx).toBeCloseTo(50, 6)
    expect(ry).toBeCloseTo(40, 6)
    expect(fitEllipse([0, 1, 2, 3, 4].map((k) => ({ x: k, y: k })))).toBeNull()
    expect(fitEllipse([{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 0 }])).toBeNull()
  })

  it('draws a rim: clear over the face, brightest at the edge, gone a little way out', () => {
    const css = glowBackground([400, 420, 300, 310])
    const stops = [...css.matchAll(/rgba\((\d+),(\d+),(\d+),([\d.]+)\) ([\d.]+)px/g)].map((m) => ({ alpha: Number(m[4]), at: Number(m[5]) }))
    expect(stops[0].alpha).toBe(0)
    expect(stops[0].at).toBeGreaterThan(270)
    const brightest = stops.reduce((a, b) => (b.alpha > a.alpha ? b : a))
    expect(Math.abs(brightest.at - 300)).toBeLessThan(3)
    expect(stops.at(-1)!.alpha).toBe(0)
    expect(stops.at(-1)!.at).toBeLessThan(340)
  })

  it('keeps the rim thin round a globe far bigger than the screen, tilted into a tall ellipse', () => {
    const [rx, ry] = [3361, 7775]
    const stops = [...glowBackground([438, 8056, rx, ry]).matchAll(/\) ([\d.]+)px/g)].map((m) => Number(m[1]))
    // Up and down, where the horizon is seen, the stops stretch by ry / rx.
    expect(((stops.at(-1)! - stops[0]) * ry) / rx).toBeLessThan(80)
    expect(Math.abs(stops[2] - rx)).toBeLessThan(3)
  })
})

describe('the stars behind it', () => {
  it('slides within a tile, the same either side of the date line', () => {
    const [ax, ay] = starOffset(179.999, 10), [bx, by] = starOffset(-180.001, 10)
    expect(Math.abs(ax - bx) % (STAR_TILE / 2)).toBeLessThan(0.01)
    expect(ay).toBe(by)
    for (const lon of [-180, -90, 0, 45, 180]) {
      const [x] = starOffset(lon, 0)
      expect(x).toBeGreaterThanOrEqual(-STAR_TILE / 2)
      expect(x).toBeLessThan(0)
    }
  })

  it('is the same sky each time, on the tile, mostly faint', () => {
    const a = starfield(), b = starfield()
    expect(a).toEqual(b)
    for (const s of a) {
      expect(s.x).toBeGreaterThanOrEqual(0)
      expect(s.x).toBeLessThan(STAR_TILE)
      expect(s.a).toBeGreaterThan(0)
      expect(s.a).toBeLessThanOrEqual(1)
    }
    const bright = a.filter((s) => s.a > 0.7).length
    expect(bright).toBeLessThan(a.length / 5)
  })
})

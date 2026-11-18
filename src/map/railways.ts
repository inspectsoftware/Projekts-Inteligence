import { type CustomLayerInterface, type CustomRenderMethodInput, type GeoJSONFeature, type Map as MapLibreMap, MercatorCoordinate } from 'maplibre-gl'
import { LIGHTING, SUN, rgb } from './bridges'
import { bridgeDecksNow, meshCovers } from './city/layer'
import { OWN_SOURCE } from './ownStyle'
import { ownFeatures } from './ownFeatures'
import { clipLine } from './power'
import { runSliced } from './sliced'
import type { MapTheme } from './style'

/**
 * The railways in 3D close in, from our tiles' rail layer: a ballast bed, the sleepers on it and two
 * rails at the track's gauge, the Baltic states' broad 1520 mm, 750 mm for the narrow gauge; trams
 * at 1435 mm, their rails set into the street with neither bed nor sleepers. All on the ground, which
 * on a bridge is its deck's top (map/bridges.ts builds its decks down from z = 0), and none inside a
 * tunnel. Each segment of track is one instance of a model of its bed and rails, each sleeper one of
 * a sleeper's: a few draws a frame, whatever the track in view. With the relief on it lies on the
 * ground the relief raises, as the street furniture stands on it: a track a few decimetres high
 * would be lost under it otherwise; on a bridge, straight from the ground at one end to the other's,
 * over the valley under it. Under another bridge's deck none is drawn: it would come up through it. Where Rīga's photographed mesh is drawn, which shows the real
 * tracks, none is drawn. The flat line under it fades out as it comes in (map/ownStyle.ts).
 */
export const RAILWAYS_LAYER = 'railways-3d'
/** The track from here in; the flat line fades out by RAIL_LINE_FADE (map/ownStyle.ts). */
const MIN_ZOOM = 15.5
/** The sleepers from here in: further out they are a fraction of a pixel, and only shimmer. */
const SLEEPER_ZOOM = 17
/** The sleepers built only within this many metres of the view's middle, so a view tilted to the horizon stays cheap. */
const SLEEPER_REACH = 1500

/** How high the sleepers' tops stand, metres: on a heavy track over its bed, in a tram's street a little under it, the rails' heads just proud. */
const BED: Record<'heavy' | 'tram', number> = { heavy: 0.26, tram: -0.1 }
/** How far each segment's model reaches past its ends, metres, so the joints round a bend close. */
const EXT = 0.3
/** One sleeper every so many metres, about 1840 a kilometre. */
export const SLEEPER_SPACING = 0.55
/** With the relief on, the track is laid in pieces this long at most, each end on the ground: about the relief's own grid. */
const RELIEF_STEP = 8
/** And this far over it, metres: the relief's ground between those ends would come up through the bed's edges. */
const RELIEF_LIFT = 0.3
/** Near a bridge's deck, the track is cut into pieces this long at most, so it stops at the deck's edge. */
const DECK_STEP = 2

/** Kinds of face, each coloured by the theme's palette (PALETTES, in this order). */
const BALLAST = 0
const SLEEPER = 1
const RAIL = 2

const PALETTES: Record<MapTheme, string[]> = {
  light: ['#aaa398', '#cbc6bd', '#5f646b'],
  dark: ['#3b4047', '#57606a', '#9aa5b1'],
}

/** A track's gauge, metres, between its rails' inner faces: the Baltic states' broad gauge but for the narrow-gauge lines and the trams. */
export function gaugeOf(cls: string): number {
  if (cls === 'tram') return 1.435
  if (cls === 'narrow_gauge') return 0.75
  return 1.52
}

/** The classes drawn: the trams on their own, without bed or sleepers. */
const HEAVY = new Set(['rail', 'narrow_gauge', 'light_rail', 'subway'])

/**
 * The models, metres: [u, across, g, z] and [bed, kind] a vertex. Across a track it lies at
 * across + g × half the gauge, so one model fits every gauge; up, at z, plus the sleepers' top for
 * what stands on them (bed 1). Along a segment u runs 0 to 1, end to end; along a sleeper, it is metres.
 * The segment's model is its bed's top and slopes, then its rails: a tram's draw starts at `rails`.
 */
export function trackModel(): { segment: Float32Array; rails: number; sleeper: Float32Array } {
  const segment: number[] = []
  const sleeper: number[] = []
  const face = (into: number[], corners: readonly (readonly number[])[], bed: number, kind: number) => {
    for (const k of [0, 1, 2, 0, 2, 3]) into.push(...corners[k], bed, kind)
  }
  // A strip along the segment from one line across it (across, g, z) to another.
  const strip = (a: readonly number[], b: readonly number[], bed: number, kind: number) =>
    face(
      segment,
      [
        [0, ...a],
        [1, ...a],
        [1, ...b],
        [0, ...b],
      ],
      bed,
      kind,
    )
  // The bed: its top 0.95 m past the rails, out to the sleepers' ends and a shoulder, sloping down 0.3 m further out.
  const [top, toe, height] = [0.95, 1.25, 0.2]
  strip([-top, -1, height], [top, 1, height], 0, BALLAST)
  for (const s of [-1, 1]) strip([s * top, s, height], [s * toe, s, 0], 0, BALLAST)
  const rails = segment.length / 6
  // The rails: heads 7 cm wide just outside the gauge, 14 cm high from the sleepers' tops.
  for (const s of [-1, 1]) {
    const [inner, outer] = [0, s * 0.07]
    strip([inner, s, 0.14], [outer, s, 0.14], 1, RAIL)
    strip([inner, s, 0], [inner, s, 0.14], 1, RAIL)
    strip([outer, s, 0], [outer, s, 0.14], 1, RAIL)
  }
  // A sleeper: 26 cm along the track, 0.6 m past the rails either side, its top and its long sides, 12 cm down into the bed.
  const [w, l, d] = [0.13, 0.6, 0.12]
  face(
    sleeper,
    [
      [-w, -l, -1, 0],
      [w, -l, -1, 0],
      [w, l, 1, 0],
      [-w, l, 1, 0],
    ],
    1,
    SLEEPER,
  )
  for (const u of [-w, w]) {
    face(
      sleeper,
      [
        [u, -l, -1, -d],
        [u, l, 1, -d],
        [u, l, 1, 0],
        [u, -l, -1, 0],
      ],
      1,
      SLEEPER,
    )
  }
  return { segment: Float32Array.from(segment), rails, sleeper: Float32Array.from(sleeper) }
}

/**
 * The sleepers along a line, metres: every `spacing` m from half a spacing in, each as its middle,
 * the unit along the track there and the segment it lies on.
 */
export function sleepersAlong(points: readonly (readonly number[])[], spacing = SLEEPER_SPACING): { x: number; y: number; dx: number; dy: number; seg: number }[] {
  const out: { x: number; y: number; dx: number; dy: number; seg: number }[] = []
  let next = spacing / 2
  let walked = 0
  for (let i = 1; i < points.length; i++) {
    const [a, b] = [points[i - 1], points[i]]
    const l = Math.hypot(b[0] - a[0], b[1] - a[1])
    if (!l) continue
    const [dx, dy] = [(b[0] - a[0]) / l, (b[1] - a[1]) / l]
    for (; next <= walked + l; next += spacing) {
      const t = next - walked
      out.push({ x: a[0] + dx * t, y: a[1] + dy * t, dx, dy, seg: i - 1 })
    }
    walked += l
  }
  return out
}

/** A line with points put in along it, none more than `step` apart, evenly along each segment. */
export function densify(points: readonly (readonly number[])[], step: number): number[][] {
  const out: number[][] = points.length ? [[...points[0]]] : []
  for (let i = 1; i < points.length; i++) {
    const [a, b] = [points[i - 1], points[i]]
    const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / step))
    for (let k = 1; k <= n; k++) out.push([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n])
  }
  return out
}

/**
 * Heights along a line, from z0 at its first point to z1 at its last by the way along it, at a
 * point on it (its nearest segment's): a bridge's track, straight from bank to bank.
 */
export function alongHeight(line: readonly (readonly number[])[], z0: number, z1: number): (x: number, y: number) => number {
  const along = [0]
  for (let i = 1; i < line.length; i++) along.push(along[i - 1] + Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]))
  const total = along.at(-1) ?? 0
  return (x, y) => {
    if (!total) return z0
    let [best, at] = [Infinity, 0]
    for (let i = 1; i < line.length; i++) {
      const [a, b] = [line[i - 1], line[i]]
      const l = along[i] - along[i - 1]
      const t = l ? Math.min(1, Math.max(0, ((x - a[0]) * (b[0] - a[0]) + (y - a[1]) * (b[1] - a[1])) / (l * l))) : 0
      const d = Math.hypot(a[0] + (b[0] - a[0]) * t - x, a[1] + (b[1] - a[1]) * t - y)
      if (d < best) [best, at] = [d, along[i - 1] + l * t]
    }
    return z0 + ((z1 - z0) * at) / total
  }
}

/** Floats an instance takes: from x, y, z, to x, y, z (a sleeper's middle, and a metre along the track from it), and half the gauge. */
const STRIDE = 7

const VERTEX = `#version 300 es
precision highp float;
uniform mat4 u_matrix;
uniform float u_mode;
uniform float u_ext;
uniform float u_bed;
in vec4 a_corner;
in vec2 a_kind;
in vec3 a_from;
in vec3 a_to;
in float a_half;
out vec3 v_pos;
flat out int v_kind;

void main() {
  vec2 a = a_from.xy;
  vec2 d = a_to.xy - a;
  float l = max(length(d), 1e-6);
  vec2 t = d / l;
  vec2 n = vec2(-t.y, t.x);
  // Along a segment, end to end and a little past; along a sleeper, metres from its middle.
  float along = u_mode < 0.5 ? a_corner.x * (l + 2.0 * u_ext) - u_ext : a_corner.x;
  // On the ground under it: along a segment from one end's to the other's, a sleeper's where it lies.
  float ground = mix(a_from.z, a_to.z, u_mode < 0.5 ? clamp(along / l, 0.0, 1.0) : 0.0);
  vec3 p = vec3(a + t * along + n * (a_corner.y + a_corner.z * a_half), ground + a_corner.w + a_kind.x * u_bed);
  v_pos = p;
  v_kind = int(a_kind.y + 0.5);
  gl_Position = u_matrix * vec4(p, 1.0);
}
`
const FRAGMENT = `#version 300 es
precision highp float;
uniform vec3 u_sun;
uniform float u_ambient;
uniform float u_diffuse;
uniform vec3 u_palette[3];
in vec3 v_pos;
flat in int v_kind;
out vec4 fragColor;

void main() {
  // Lit flat as the bridges are, the face's normal from how the position changes across the screen.
  vec3 n = normalize(cross(dFdx(v_pos), dFdy(v_pos)));
  float light = u_ambient * (0.8 + 0.2 * n.z) + u_diffuse * max(dot(n, u_sun), 0.0);
  fragColor = vec4(u_palette[v_kind] * light, 1.0);
}
`

function lineCoords(feature: GeoJSONFeature): number[][][] {
  const g = feature.geometry
  if (g.type === 'LineString') return [g.coordinates]
  if (g.type === 'MultiLineString') return g.coordinates
  return []
}

/** The track built: instances for the heavy segments, the trams' and the sleepers, and the metres' origin in Mercator with its units to a metre. */
interface Built {
  heavy: Float32Array
  tram: Float32Array
  sleepers: Float32Array
  origin: [number, number, number]
}

class RailwaysLayer implements CustomLayerInterface {
  readonly id = RAILWAYS_LAYER
  readonly type = 'custom'
  readonly renderingMode = '3d'
  private map: MapLibreMap | null = null
  private program: WebGLProgram | null = null
  private uniforms: Record<string, WebGLUniformLocation | null> = {}
  private buffers: WebGLBuffer[] = []
  /** The instances' buffers and vertex arrays: heavy segments, trams' segments, sleepers. */
  private instances: WebGLBuffer[] = []
  private vaos: WebGLVertexArrayObject[] = []
  private counts = { heavy: 0, tram: 0, sleepers: 0 }
  private model = trackModel()
  private pending: Built | null = null
  private origin: [number, number, number] = [0, 0, 1]
  private timer = 0
  private theme: MapTheme = 'light'
  private stopBuild: (() => void) | null = null
  /** The bridges' decks' version the track was last kept off (bridgeDecksNow): built again when they change. */
  private decksSeen = -1
  private readonly refresh = () => {
    clearTimeout(this.timer)
    this.stopBuild?.()
    this.timer = window.setTimeout(() => {
      this.stopBuild?.()
      this.stopBuild = runSliced(this.build())
    }, 300)
  }
  // The relief's ground comes in a tile at a time too, and the track is laid on it.
  private readonly onData = (e: { sourceId?: string; tile?: unknown }) => {
    if (e.tile && (e.sourceId === OWN_SOURCE || e.sourceId === this.map?.getTerrain()?.source)) this.refresh()
  }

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
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(`[railways] shader: ${gl.getShaderInfoLog(shader)}`)
      gl.attachShader(program, shader)
    }
    gl.linkProgram(program)
    this.program = program
    for (const name of ['u_matrix', 'u_mode', 'u_ext', 'u_bed', 'u_sun', 'u_ambient', 'u_diffuse', 'u_palette']) this.uniforms[name] = gl.getUniformLocation(program, name)
    const at = (name: string) => gl.getAttribLocation(program, name)
    gl.bindVertexArray(null)
    const upload = (data: Float32Array) => {
      const buffer = gl.createBuffer()!
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW)
      this.buffers.push(buffer)
      return buffer
    }
    const segment = upload(this.model.segment)
    const sleeper = upload(this.model.sleeper)
    for (const unit of [segment, segment, sleeper]) {
      const places = upload(new Float32Array(0))
      const vao = gl.createVertexArray()!
      gl.bindVertexArray(vao)
      gl.bindBuffer(gl.ARRAY_BUFFER, unit)
      gl.enableVertexAttribArray(at('a_corner'))
      gl.vertexAttribPointer(at('a_corner'), 4, gl.FLOAT, false, 24, 0)
      gl.enableVertexAttribArray(at('a_kind'))
      gl.vertexAttribPointer(at('a_kind'), 2, gl.FLOAT, false, 24, 16)
      gl.bindBuffer(gl.ARRAY_BUFFER, places)
      for (const [name, size, offset] of [['a_from', 3, 0], ['a_to', 3, 3], ['a_half', 1, 6]] as const) {
        gl.enableVertexAttribArray(at(name))
        gl.vertexAttribPointer(at(name), size, gl.FLOAT, false, STRIDE * 4, offset * 4)
        gl.vertexAttribDivisor(at(name), 1)
      }
      gl.bindVertexArray(null)
      this.instances.push(places)
      this.vaos.push(vao)
    }
    map.on('moveend', this.refresh)
    map.on('terrain', this.refresh)
    map.on('sourcedata', this.onData)
    this.refresh()
  }

  onRemove(map: MapLibreMap, gl: WebGL2RenderingContext): void {
    clearTimeout(this.timer)
    this.stopBuild?.()
    map.off('moveend', this.refresh)
    map.off('terrain', this.refresh)
    map.off('sourcedata', this.onData)
    for (const buffer of this.buffers) gl.deleteBuffer(buffer)
    for (const vao of this.vaos) gl.deleteVertexArray(vao)
    gl.deleteProgram(this.program)
    this.map = null
  }

  setTheme(theme: MapTheme): void {
    this.theme = theme
    this.map?.triggerRepaint()
  }

  /**
   * The track in view, from the tiles the map has, a slice at a time between the map's frames,
   * yielding after each railway; the track drawn until then stays until it is done. Each line is cut
   * to its own tile, so the tiles' overlap is not built twice. Measured as `railways-build`
   * (Performance panel), with the time it took up and what it built.
   */
  private *build(): Generator<void, void> {
    const map = this.map
    if (!map) return
    const start = performance.now()
    let busy = 0
    let resumed = start
    const empty = new Float32Array(0)
    if (map.getZoom() < MIN_ZOOM || !map.getSource(OWN_SOURCE)) {
      this.pending = { heavy: empty, tram: empty, sleepers: empty, origin: this.origin }
      map.triggerRepaint()
      return
    }
    const o = MercatorCoordinate.fromLngLat(map.getCenter(), 0)
    const unit = o.meterInMercatorCoordinateUnits()
    const toMetres = (lon: number, lat: number): [number, number] => {
      const m = MercatorCoordinate.fromLngLat({ lng: lon, lat }, 0)
      return [(m.x - o.x) / unit, (o.y - m.y) / unit]
    }
    const toLngLat = (x: number, y: number) => new MercatorCoordinate(o.x + x * unit, o.y - y * unit).toLngLat()
    const covered = (x: number, y: number) => {
      const at = toLngLat(x, y)
      return meshCovers(at.lng, at.lat)
    }
    // Other bridges' decks, in these metres: no track under them.
    const decks = bridgeDecksNow()
    this.decksSeen = decks.version
    const db = decks.bounds
    const deckBox = db && [(db[0] - o.x) / unit, (o.y - db[3]) / unit, (db[2] - o.x) / unit, (o.y - db[1]) / unit]
    const underDeck = (x: number, y: number) => decks.covers(o.x + x * unit, o.y - y * unit)
    const relief = !!map.getTerrain()
    const ground = (x: number, y: number) => (relief ? (map.queryTerrainElevation(toLngLat(x, y)) ?? 0) + RELIEF_LIFT : 0)
    const bounds = map.getBounds()
    const [w, s] = toMetres(bounds.getWest(), bounds.getSouth())
    const [e, n] = toMetres(bounds.getEast(), bounds.getNorth())
    const view = [w - 200, s - 200, e + 200, n + 200]
    const sleepers = map.getZoom() >= SLEEPER_ZOOM - 0.5
    const out = { heavy: [] as number[], tram: [] as number[], sleepers: [] as number[] }
    for (const f of ownFeatures(map, 'rail')) {
      busy += performance.now() - resumed
      yield
      resumed = performance.now()
      const cls = String(f.properties.class ?? '')
      if (f.properties.tunnel || (cls !== 'tram' && !HEAVY.has(cls))) continue
      const half = gaugeOf(cls) / 2
      const into = cls === 'tram' ? out.tram : out.heavy
      const { _x: tx, _y: ty, _z: tz } = f as unknown as { _x: number; _y: number; _z: number }
      const side = 2 ** tz
      const tile: [number, number, number, number] = [(tx / side - o.x) / unit, (o.y - (ty + 1) / side) / unit, ((tx + 1) / side - o.x) / unit, (o.y - ty / side) / unit]
      const bridge = !!f.properties.bridge
      for (const line of lineCoords(f)) {
        const metres = line.map(([lon, lat]) => toMetres(lon, lat))
        const deck = bridge && relief ? alongHeight(metres, ground(...metres[0]), ground(...metres.at(-1)!)) : null
        for (const piece of clipLine(metres, tile)) {
          const xs = piece.points.map((p) => p[0])
          const ys = piece.points.map((p) => p[1])
          const near = !bridge && !!deckBox && Math.max(...xs) >= deckBox[0] && Math.min(...xs) <= deckBox[2] && Math.max(...ys) >= deckBox[1] && Math.min(...ys) <= deckBox[3]
          const points = !bridge && (near || relief) ? densify(piece.points, near ? DECK_STEP : RELIEF_STEP) : piece.points
          // Each segment in view, off the photographed mesh and from under other bridges' decks, the sleepers along those alone.
          const kept: boolean[] = []
          const z = points.map(([x, y]) => (deck ? deck(x, y) : ground(x, y)))
          for (let i = 1; i < points.length; i++) {
            const [a, b] = [points[i - 1], points[i]]
            const ok = Math.max(a[0], b[0]) >= view[0] && Math.min(a[0], b[0]) <= view[2] && Math.max(a[1], b[1]) >= view[1] && Math.min(a[1], b[1]) <= view[3] && Math.hypot(b[0] - a[0], b[1] - a[1]) > 0.05 && !covered((a[0] + b[0]) / 2, (a[1] + b[1]) / 2) && !(near && underDeck((a[0] + b[0]) / 2, (a[1] + b[1]) / 2))
            kept.push(ok)
            if (ok) into.push(a[0], a[1], z[i - 1], b[0], b[1], z[i], half)
          }
          if (!sleepers || into === out.tram) continue
          for (const p of sleepersAlong(points)) {
            if (!kept[p.seg] || Math.hypot(p.x, p.y) > SLEEPER_REACH) continue
            const [a, b] = [points[p.seg], points[p.seg + 1]]
            const t = Math.hypot(p.x - a[0], p.y - a[1]) / (Math.hypot(b[0] - a[0], b[1] - a[1]) || 1)
            const h = z[p.seg] + (z[p.seg + 1] - z[p.seg]) * t
            out.sleepers.push(p.x, p.y, h, p.x + p.dx, p.y + p.dy, h, half)
          }
        }
      }
    }
    this.pending = { heavy: Float32Array.from(out.heavy), tram: Float32Array.from(out.tram), sleepers: Float32Array.from(out.sleepers), origin: [o.x, o.y, unit] }
    busy += performance.now() - resumed
    performance.measure('railways-build', { start, end: performance.now(), detail: { busy, heavy: out.heavy.length / STRIDE, tram: out.tram.length / STRIDE, sleepers: out.sleepers.length / STRIDE } })
    map.triggerRepaint()
  }

  render(gl: WebGL2RenderingContext, args: CustomRenderMethodInput): void {
    const map = this.map
    if (!map || !this.program) return
    if (this.pending) {
      const built = this.pending
      this.pending = null
      for (const [k, data] of [built.heavy, built.tram, built.sleepers].entries()) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.instances[k])
        gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW)
      }
      this.counts = { heavy: built.heavy.length / STRIDE, tram: built.tram.length / STRIDE, sleepers: built.sleepers.length / STRIDE }
      this.origin = built.origin
    }
    const zoom = map.getZoom()
    // Other decks drawn since (map/bridges.ts builds its own a moment after a move): the track kept off them anew.
    if (zoom >= MIN_ZOOM && bridgeDecksNow().version !== this.decksSeen) {
      this.decksSeen = bridgeDecksNow().version
      this.refresh()
    }
    if (zoom < MIN_ZOOM || !(this.counts.heavy + this.counts.tram)) return
    const [ox, oy, s] = this.origin
    const main = args.defaultProjectionData.mainMatrix
    const local = [s, 0, 0, 0, 0, -s, 0, 0, 0, 0, s, 0, ox, oy, 0, 1]
    const matrix = new Float32Array(16)
    for (let column = 0; column < 4; column++) {
      for (let row = 0; row < 4; row++) {
        let sum = 0
        for (let k = 0; k < 4; k++) sum += main[k * 4 + row] * local[column * 4 + k]
        matrix[column * 4 + row] = sum
      }
    }
    const u = this.uniforms
    gl.useProgram(this.program)
    gl.uniformMatrix4fv(u.u_matrix, false, matrix)
    gl.uniform1f(u.u_ext, EXT)
    gl.uniform3fv(u.u_sun, SUN)
    const [ambient, diffuse] = LIGHTING[this.theme]
    gl.uniform1f(u.u_ambient, ambient)
    gl.uniform1f(u.u_diffuse, diffuse)
    gl.uniform3fv(u.u_palette, PALETTES[this.theme].flatMap(rgb))
    gl.enable(gl.DEPTH_TEST)
    gl.depthFunc(gl.LEQUAL)
    gl.depthMask(true)
    gl.disable(gl.BLEND)
    gl.disable(gl.CULL_FACE)
    const segment = this.model.segment.length / 6
    const draw = (k: number, mode: number, bed: number, first: number, count: number, instances: number) => {
      if (!instances) return
      gl.uniform1f(u.u_mode, mode)
      gl.uniform1f(u.u_bed, bed)
      gl.bindVertexArray(this.vaos[k])
      gl.drawArraysInstanced(gl.TRIANGLES, first, count, instances)
    }
    draw(0, 0, BED.heavy, 0, segment, this.counts.heavy)
    draw(1, 0, BED.tram, this.model.rails, segment - this.model.rails, this.counts.tram)
    if (zoom >= SLEEPER_ZOOM) draw(2, 1, BED.heavy, 0, this.model.sleeper.length / 6, this.counts.sleepers)
    gl.bindVertexArray(null)
  }
}

// The map holds this module's layer: swapped in place while developing, the module would lose hold
// of it (theme would no longer reach it), so a change reloads the page instead.
import.meta.hot?.accept(() => window.location.reload())

let layer: RailwaysLayer | null = null

export function addRailways(map: MapLibreMap, before: string): void {
  if (map.getLayer(RAILWAYS_LAYER)) return
  layer = new RailwaysLayer()
  map.addLayer(layer, map.getLayer(before) ? before : undefined)
}

export function setRailwaysTheme(theme: MapTheme): void {
  layer?.setTheme(theme)
}

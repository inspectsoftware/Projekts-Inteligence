// The LĢIA orthophoto (Orto_LKS, free WMTS, no key; Latvia only) read in bulk for scripts/roads/photo-fit.ts,
// which measures the roads of Latvia against the paint on them ahead of time (lanes.mjs, measureFits), so the
// server draws the roads where the photo has them without reading the photo itself. Tiles at zoom 19
// (about 30 cm): the service's zoom 20 is the same picture made twice as large, so z19 is a quarter of the
// asking. Each is made twice as large here (bilinear) before paintMask, whose thresholds were chosen at z20.
// Kept in the server's cache folder (ortho/<x>-<y>.bin, the name the bench keeps them by).
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { paintMask } from './paint.mjs'

const require = createRequire(import.meta.url)
const jpeg = require('jpeg-js')
const { PNG } = require('pngjs')

export const ORTHO_DIR = join(process.env.CACHE_DIR || join(tmpdir(), 'pwh-cache'), 'ortho')
const SERVICE = 'https://geoserver.lvmgeo.lv/wmts8699a6fe9bb543bcbf4e463a88bf9049?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=Orto_LKS&STYLE=raster&TILEMATRIXSET=WebMercatorQuad&FORMAT=image/vnd.jpeg-png8'
const USER_AGENT = 'ProjektsInteligence/0.1 (non-commercial Latvia OSINT dashboard; road checks)'
export const Z = 19
const T19 = 256 * 2 ** Z, T20 = 2 * T19
const mx = (lon, T) => ((lon + 180) / 360) * T
const my = (lat, T) => ((1 - Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) / Math.PI) / 2) * T

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * A z19 tile's bytes, from the cache or the service: three tries, 20 s each, half a minute's wait when the
 * service says it is busy (429, 5xx), so a long run does not hammer a free public service. Null when it
 * cannot be had; an empty buffer where the service has no photo (a tile of nothing is still an answer).
 */
export async function orthoTile19(tx, ty, { dir = ORTHO_DIR, fetchImpl = fetch, wait = 30000 } = {}) {
  const file = join(dir, `${tx}-${ty}.bin`)
  if (existsSync(file)) return readFileSync(file)
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetchImpl(`${SERVICE}&TILEMATRIX=${Z}&TILEROW=${ty}&TILECOL=${tx}`, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(20000) })
      if (res.ok || res.status === 404 || res.status === 400) {
        const buf = res.ok ? Buffer.from(await res.arrayBuffer()) : Buffer.alloc(0)
        mkdirSync(dir, { recursive: true })
        // Through a temporary name, so a run cut off mid-write never leaves a half tile that is trusted later.
        writeFileSync(`${file}.tmp`, buf)
        renameSync(`${file}.tmp`, file)
        return buf
      }
      await sleep(res.status === 429 || res.status >= 500 ? wait : 2000)
    } catch {
      await sleep(2000)
    }
  }
  return null
}

/** Drops a kept z19 tile: the whole country's photo is more disk than one run should keep. */
export const dropTile19 = (key, dir = ORTHO_DIR) => rmSync(join(dir, `${key}.bin`), { force: true })

/** An image made twice as large, bilinear (each pixel's centre kept where it was). */
function double(t) {
  const W = t.width, H = t.height, out = new Uint8Array(W * 2 * H * 2 * 4)
  for (let y = 0; y < H * 2; y++) {
    const fy = Math.max(0, Math.min(H - 1, (y + 0.5) / 2 - 0.5)), y0 = Math.floor(fy), y1 = Math.min(H - 1, y0 + 1), ry = fy - y0
    for (let x = 0; x < W * 2; x++) {
      const fx = Math.max(0, Math.min(W - 1, (x + 0.5) / 2 - 0.5)), x0 = Math.floor(fx), x1 = Math.min(W - 1, x0 + 1), rx = fx - x0
      const o = (y * W * 2 + x) * 4, a = (y0 * W + x0) * 4, b = (y0 * W + x1) * 4, c = (y1 * W + x0) * 4, d = (y1 * W + x1) * 4
      for (let k = 0; k < 3; k++) out[o + k] = (t.data[a + k] * (1 - rx) + t.data[b + k] * rx) * (1 - ry) + (t.data[c + k] * (1 - rx) + t.data[d + k] * rx) * ry
      out[o + 3] = 255
    }
  }
  return { width: W * 2, height: H * 2, data: out }
}

/** Where a z19 tile shows paint, as z20 sees it: 512 x 512, a bit a pixel (32 KB). Null for a tile with no picture. */
export function maskOf19(buf) {
  if (!buf || buf.length < 100) return null
  let img
  try {
    img = buf[0] === 0x89 ? PNG.sync.read(buf) : jpeg.decode(buf, { useTArray: true })
  } catch {
    return null
  }
  const { width, mask } = paintMask(double(img))
  const bits = new Uint8Array((mask.length + 7) >> 3)
  for (let i = 0; i < mask.length; i++) if (mask[i]) bits[i >> 3] |= 1 << (i & 7)
  return { width, bits }
}

/** The roads worth measuring in town: those whose lanes are painted (motorway to residential). */
export const FIT_CLASSES = /^(motorway|trunk|primary|secondary|tertiary|unclassified|residential)(_link)?$/
/** Out of town only the main roads: the rest of the country's lanes would take days to fetch. */
export const MAIN_CLASSES = /^(motorway|trunk|primary|secondary)(_link)?$/

/**
 * The z19 tiles within bufferM of the roads, as "x-y": along each, every 30 pixels (about 9 m), the tiles
 * under it and bufferM (at most 75 pixels) either side.
 */
export function corridorTiles(ways, bufferM = 12) {
  const out = new Set()
  for (const w of ways) {
    const c = w.coords
    for (let i = 0; i < c.length; i++) {
      const lat = c[i][1], perMetre = T19 / (40075016.686 * Math.cos((lat * Math.PI) / 180))
      const r = Math.min(75, Math.ceil(bufferM * perMetre))
      const ax = mx(c[i][0], T19), ay = my(lat, T19)
      const bx = i + 1 < c.length ? mx(c[i + 1][0], T19) : ax, by = i + 1 < c.length ? my(c[i + 1][1], T19) : ay
      const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 30))
      for (let k = 0; k <= steps; k++) {
        const x = ax + ((bx - ax) * k) / steps, y = ay + ((by - ay) * k) / steps
        for (const dx of [-r, 0, r]) for (const dy of [-r, 0, r]) out.add(`${Math.floor((x + dx) / 256)}-${Math.floor((y + dy) / 256)}`)
      }
    }
  }
  return out
}

/**
 * paint(lon, lat) over the masks (by "x-y" of their z19 tile), and paint.covers: whether the photo is there
 * at all. What lanes.mjs takes as opts.paint, as paintNear makes it, but from z19.
 */
export function paintFrom(masks) {
  const paint = (lon, lat) => {
    const X = mx(lon, T20), Y = my(lat, T20), m = masks.get(`${Math.floor(X / 512)}-${Math.floor(Y / 512)}`)
    if (!m) return false
    const i = (Math.floor(Y) % 512) * m.width + (Math.floor(X) % 512)
    return (m.bits[i >> 3] & (1 << (i & 7))) !== 0
  }
  paint.covers = (lon, lat) => !!masks.get(`${Math.floor(mx(lon, T19) / 256)}-${Math.floor(my(lat, T19) / 256)}`)
  return paint
}

// ---- a run's bookkeeping (kept pure, for the tests) ------------------------------------------------------

/** Progress as kept in roads/photo/progress.json: the z15 tiles done and those that failed, as "x-y". */
export function readProgress(text) {
  try {
    const o = JSON.parse(text)
    return { done: new Set(o.done ?? []), failed: new Set(o.failed ?? []) }
  } catch {
    return { done: new Set(), failed: new Set() }
  }
}
export const writeProgress = (p) => JSON.stringify({ done: [...p.done], failed: [...p.failed] })
/** The tiles still to do, in their order: all with redo, else those not done (the failed ones again). */
export const todo = (tiles, p, redo = false) => tiles.filter((t) => redo || !p.done.has(t))
/** Marks a tile done or failed (never both). */
export function mark(p, tile, ok) {
  if (ok) {
    p.done.add(tile)
    p.failed.delete(tile)
  } else {
    p.failed.add(tile)
    p.done.delete(tile)
  }
}

/** The z15 tiles over a box, nearest its middle first: a run stopped halfway has done what matters most. */
export function tilesOut([w, s, e, n], z = 15) {
  const tx = (lon) => Math.floor(((lon + 180) / 360) * 2 ** z)
  const ty = (lat) => Math.floor(((1 - Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) / Math.PI) / 2) * 2 ** z)
  const x0 = tx(w), x1 = tx(e), y0 = ty(n), y1 = ty(s), cx = (x0 + x1) / 2, cy = (y0 + y1) / 2
  const out = []
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) out.push([x, y])
  const ring = ([x, y]) => Math.max(Math.abs(x - cx), Math.abs(y - cy))
  out.sort((a, b) => ring(a) - ring(b) || Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx))
  return out.map(([x, y]) => `${x}-${y}`)
}

// ---- the fits as kept: roads/photo/15/<x>-<y>.json.gz, each a z15 tile's pieces -------------------------

export const FIT_ZOOM = 15
const tileX = (lon, z) => Math.floor(((lon + 180) / 360) * 2 ** z)
const tileY = (lat, z) => Math.floor(((1 - Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) / Math.PI) / 2) * 2 ** z)

/** Halfway along a line, by length. */
export function midpoint(coords) {
  const k = Math.cos((coords[0][1] * Math.PI) / 180)
  const seg = (i) => Math.hypot((coords[i + 1][0] - coords[i][0]) * k, coords[i + 1][1] - coords[i][1])
  let total = 0
  for (let i = 0; i + 1 < coords.length; i++) total += seg(i)
  let left = total / 2
  for (let i = 0; i + 1 < coords.length; i++) {
    const l = seg(i)
    if (l >= left && l > 0) return [coords[i][0] + ((coords[i + 1][0] - coords[i][0]) * left) / l, coords[i][1] + ((coords[i + 1][1] - coords[i][1]) * left) / l]
    left -= l
  }
  return coords[0]
}

/**
 * The tile a piece's fit is kept in: the z15 tile its middle is in. Each piece is measured once, by that
 * tile's run, and a tile drawn reads its neighbours' fits too (fitsIn), for the pieces that reach into it.
 */
export const ownerOf = (coords) => {
  const [lon, lat] = midpoint(coords)
  return `${tileX(lon, FIT_ZOOM)}-${tileY(lat, FIT_ZOOM)}`
}

/**
 * The fit files a box reads, with when each was written: the z15 tiles over it and one more all round (a
 * piece crossing the box may have its middle, and so its fit, in the next tile). Only those that exist.
 */
function fitFiles(dir, [w, s, e, n]) {
  const out = []
  for (let x = tileX(w, FIT_ZOOM) - 1; x <= tileX(e, FIT_ZOOM) + 1; x++) {
    for (let y = tileY(n, FIT_ZOOM) - 1; y <= tileY(s, FIT_ZOOM) + 1; y++) {
      const file = join(dir, String(FIT_ZOOM), `${x}-${y}.json.gz`)
      const st = statSync(file, { throwIfNoEntry: false })
      if (st) out.push({ file, key: `${x}-${y}:${st.mtimeMs}:${st.size}` })
    }
  }
  return out
}

/**
 * What the fits a box reads are, as a short stamp; '' where there are none. It goes by those files alone,
 * so a run that measures one town changes the stamp of the tiles round it and of no others, and each new
 * fit file changes it as soon as it is written (not when the run ends).
 */
export function fitsStampIn(dir, bbox) {
  const files = fitFiles(dir, bbox)
  return files.length ? createHash('sha1').update(files.map((f) => f.key).join('|')).digest('hex').slice(0, 10) : ''
}

/** Files read lately, each kept while it is unchanged on disk (same time and size). */
const read = new Map()
const HOLD = 400

/** Every fit kept for pieces within reach of the box (see fitFiles). Null where there are none. */
export function fitsIn(dir, bbox) {
  const out = {}
  let any = false
  for (const { file, key } of fitFiles(dir, bbox)) {
    let hit = read.get(file)
    if (hit?.key !== key) {
      let fits
      try {
        fits = JSON.parse(gunzipSync(readFileSync(file)).toString('utf8')).fits ?? null
      } catch {
        fits = null
      }
      hit = { key, fits }
      read.delete(file)
      read.set(file, hit)
      while (read.size > HOLD) read.delete(read.keys().next().value)
    }
    if (!hit.fits) continue
    for (const k in hit.fits) if (!(k in out)) out[k] = hit.fits[k]
    any = true
  }
  return any ? out : null
}

/**
 * Writes a tile's fits, whole or not at all (a run stopped mid-write leaves no half a file). A tile with none
 * now has its old file taken away, so fits measured before a --redo or on older roads are not served.
 */
export function writeFits(dir, key, fits, at = new Date().toISOString()) {
  const folder = join(dir, String(FIT_ZOOM))
  const file = join(folder, `${key}.json.gz`)
  if (!Object.keys(fits).length) {
    rmSync(file, { force: true })
    return
  }
  mkdirSync(folder, { recursive: true })
  writeFileSync(`${file}.tmp`, gzipSync(JSON.stringify({ v: 1, ortho: 'Orto_LKS', z19: true, at, fits })))
  renameSync(`${file}.tmp`, file)
}

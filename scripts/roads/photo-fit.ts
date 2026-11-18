// Measures the roads of Latvia against the LĢIA orthophoto ahead of time: each road piece's shift onto the
// lines painted on it and the width of its lanes (server/streets/lanes.mjs, measureFits), kept by z15 tile
// in roads/photo/15/<x>-<y>.json.gz, which the server reads as it builds a tile (detailed.ts), so it never
// reads the photo itself. By hand; resumes where it stopped (roads/photo/progress.json).
//
//   npm run roads:photo-fit -- --area spots      # the bench's places, Daugavpils and Liepāja: about 2 min
//   npm run roads:photo-fit -- --area riga       # Rīga: about 20 min
//   npm run roads:photo-fit -- --area towns      # the next nine towns: about 22 min
//   npm run roads:photo-fit -- --area latvia     # the rest (main roads out of town): about 5 h
//   npm run roads:photo-fit -- --bbox 24.0,56.9,24.2,57.0
// Options: --concurrency 8 (photo tiles fetched at once, at most 8: a free public service), --workers 3,
// --keep-photo (keep the z19 photo tiles; kept by default except for latvia), --redo (measure done tiles again).
// The photo: Orto_LKS, LĢIA, CC BY 4.0 (README, data sources). Logs to scripts/.cache/roads/photo-fit.log.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { gunzipSync } from 'node:zlib'
import type { RoadFit } from '../../server/streets/lanes.mjs'
import { roadPieces } from '../../server/streets/lanes.mjs'
import { tileRoads } from '../../server/streets/detailed'
import { corridorTiles, dropTile19, FIT_CLASSES, MAIN_CLASSES, mark, ORTHO_DIR, orthoTile19, ownerOf, readProgress, tilesOut, todo, writeFits, writeProgress } from '../../server/streets/photoFit.mjs'
import { findRoadsDir } from '../../server/streets/roads'

type Box = [number, number, number, number]
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

/** The bench's places (scripts/roads/bench/run.mjs), and the middles of Daugavpils and Liepāja. */
const SPOTS: Record<string, Box> = {
  interchange: [24.0085, 56.9305, 24.014, 56.9335],
  juglas: [24.249, 56.954, 24.2565, 56.958],
  centre: [24.1265, 56.956, 24.1335, 56.96],
  station: [24.1165, 56.9455, 24.1235, 56.9495],
  slavu: [24.168, 56.9205, 24.176, 56.9245],
  daugavpils: [26.52, 55.865, 26.55, 55.885],
  liepaja: [21.0, 56.5, 21.03, 56.515],
}
const RIGA: Box = [23.93, 56.86, 24.33, 57.09]
/** The nine next biggest towns, roughly their bounds. */
const TOWNS: Record<string, Box> = {
  daugavpils: [26.43, 55.83, 26.65, 55.93],
  liepaja: [20.96, 56.45, 21.09, 56.59],
  jelgava: [23.65, 56.6, 23.8, 56.69],
  ventspils: [21.51, 57.36, 21.66, 57.43],
  jurmala: [23.48, 56.93, 23.95, 57.01],
  rezekne: [27.28, 56.48, 27.38, 56.53],
  valmiera: [25.36, 57.5, 25.46, 57.56],
  jekabpils: [25.81, 56.47, 25.95, 56.53],
  ogre: [24.55, 56.79, 24.66, 56.84],
}
/** Latvia, roughly: the service has no photo past its border (it answers 400), so the rest costs a request a tile. */
const LATVIA: Box = [20.9, 55.6, 28.3, 58.1]
const TOWN_BOXES = [RIGA, ...Object.values(TOWNS)]
const inBox = ([lon, lat]: [number, number], [w, s, e, n]: Box) => lon >= w && lon <= e && lat >= s && lat <= n

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const area = arg('area') ?? (arg('bbox') ? 'bbox' : 'spots')
const CONCURRENCY = Math.min(8, Math.max(1, Number(arg('concurrency') ?? 8)))
const WORKERS = Math.max(1, Number(arg('workers') ?? Math.min(3, cpus().length - 2)))
const KEEP = process.argv.includes('--keep-photo') || area !== 'latvia'
const REDO = process.argv.includes('--redo')

const areas: [string, Box][] =
  area === 'spots' ? Object.entries(SPOTS)
  : area === 'riga' ? [['riga', RIGA]]
  : area === 'towns' ? Object.entries(TOWNS)
  : area === 'latvia' ? [['latvia', LATVIA]]
  : area === 'bbox' ? [[`bbox ${arg('bbox')}`, arg('bbox')!.split(',').map(Number) as Box]]
  : []
if (!areas.length) {
  console.error('--area spots|riga|towns|latvia, or --bbox w,s,e,n')
  process.exit(1)
}

const roadsDir = findRoadsDir()
if (!roadsDir) {
  console.error('No roads/ (npm run extract-roads first).')
  process.exit(1)
}
const photoDir = process.env.ROADS_PHOTO_DIR ?? join(roadsDir, 'photo')
mkdirSync(photoDir, { recursive: true })
const progressFile = join(photoDir, 'progress.json')
const progress = readProgress(existsSync(progressFile) ? readFileSync(progressFile, 'utf8') : '')
const logFile = join(root, 'scripts/.cache/roads/photo-fit.log')
mkdirSync(dirname(logFile), { recursive: true })
const log = (msg: string) => {
  const line = `${new Date().toISOString()} ${msg}`
  console.log(line)
  appendFileSync(logFile, `${line}\n`)
}
const save = () => writeFileSync(progressFile, writeProgress(progress))

// ---- photo tiles: at most CONCURRENCY asked at once, over every tile in hand ----------------------------
let active = 0
const waiting: (() => void)[] = []
async function fetchTile(key: string) {
  while (active >= CONCURRENCY) await new Promise<void>((r) => waiting.push(r))
  active++
  try {
    const [x, y] = key.split('-').map(Number)
    return await orthoTile19(x, y)
  } finally {
    active--
    waiting.shift()?.()
  }
}
let fetched = 0
const have = (key: string) => existsSync(join(ORTHO_DIR, `${key}.bin`))
/** Photo tiles in use by the tiles in hand, so one is not dropped while another still needs it. */
const inUse = new Map<string, number>()

// ---- workers ----------------------------------------------------------------------------------------------
interface Job { key: string; bounds: Box; ways: unknown[]; nodes: unknown[]; corridor: string[]; owned: string[]; orthoDir: string }
type Answer = { key: string; fits?: Record<string, RoadFit>; error?: string }
const idle: Worker[] = []
const queued: [Job, (a: Answer) => void][] = []
const pending = new Map<Worker, (a: Answer) => void>()
function spawn() {
  const w = new Worker(new URL('./photo-fit-worker.mjs', import.meta.url))
  w.on('message', (a: Answer) => {
    const done = pending.get(w)!
    pending.delete(w)
    idle.push(w)
    next()
    done(a)
  })
  // A worker that dies (out of memory, say) fails its tile and is replaced, rather than ending or stalling the run.
  let dead = false
  const die = (why: string) => {
    if (dead) return
    dead = true
    const done = pending.get(w)
    pending.delete(w)
    const at = idle.indexOf(w)
    if (at >= 0) idle.splice(at, 1)
    spawn()
    next()
    done?.({ key: '', error: `worker died: ${why}` })
  }
  w.on('error', (err) => die(String(err?.stack ?? err)))
  w.on('exit', (code) => die(`exit ${code}`))
  idle.push(w)
}
for (let i = 0; i < WORKERS; i++) spawn()
function next() {
  while (idle.length && queued.length) {
    const w = idle.pop()!
    const [job, done] = queued.shift()!
    pending.set(w, done)
    w.postMessage(job)
  }
}
const measure = (job: Job) => new Promise<Answer>((r) => {
  queued.push([job, r])
  next()
})

// ---- a tile ------------------------------------------------------------------------------------------------
let tilesDone = 0, fitsFound = 0, failedNow = 0
async function tile(key: string): Promise<void> {
  const [x, y] = key.split('-').map(Number)
  const { bounds, ways, nodes } = await tileRoads(roadsDir!, 15, x, y)
  const mid: [number, number] = [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2]
  const classes = TOWN_BOXES.some((b) => inBox(mid, b)) ? FIT_CLASSES : MAIN_CLASSES
  // the pieces whose middles are in this tile: measured here, and only here
  const owned = roadPieces(ways).filter((p) => classes.test(p.highway) && ownerOf(p.coords) === key)
  if (!owned.length) {
    writeFits(photoDir, key, {}) // takes away fits kept from older roads, if any
    mark(progress, key, true)
    return
  }
  const corridor = [...corridorTiles(owned)]
  for (const k of corridor) inUse.set(k, (inUse.get(k) ?? 0) + 1)
  try {
    const got = await Promise.all(corridor.map(async (k) => (have(k) ? true : (fetched++, (await fetchTile(k)) != null))))
    // a tile measured on part of its photo would keep that part for good: tried again next time instead
    if (got.some((ok) => !ok)) {
      mark(progress, key, false)
      failedNow++
      log(`tile ${key}: ${got.filter((ok) => !ok).length} of ${corridor.length} photo tiles could not be had`)
      return
    }
    const a = await measure({ key, bounds, ways, nodes, corridor, owned: owned.map((p) => p.key), orthoDir: ORTHO_DIR })
    if (a.error) {
      mark(progress, key, false)
      failedNow++
      log(`tile ${key}: ${a.error}`)
      return
    }
    const n = Object.keys(a.fits ?? {}).length
    writeFits(photoDir, key, a.fits ?? {}) // none now: the old file, if any, is taken away
    fitsFound += n
    mark(progress, key, true)
  } finally {
    for (const k of corridor) {
      const left = inUse.get(k)! - 1
      if (left) inUse.set(k, left)
      else {
        inUse.delete(k)
        if (!KEEP) dropTile19(k)
      }
    }
  }
}

/**
 * meta.json: when the fits were last added to, the areas done, how many. For people: the server's tiles go
 * by the fit files round each (fitsStampIn), so they follow a run as its files are written.
 */
function writeMeta(done: string[]) {
  const metaFile = join(photoDir, 'meta.json')
  const old = existsSync(metaFile) ? (JSON.parse(readFileSync(metaFile, 'utf8')) as { areas?: string[] }) : {}
  const dir = join(photoDir, '15')
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json.gz')) : []
  let fits = 0
  for (const f of files) fits += Object.keys((JSON.parse(gunzipSync(readFileSync(join(dir, f))).toString('utf8')) as { fits: object }).fits).length
  writeFileSync(metaFile, JSON.stringify({ built: new Date().toISOString(), ortho: 'Orto_LKS (LĢIA, CC BY 4.0), z19', areas: [...new Set([...(old.areas ?? []), ...done])], tiles: files.length, fits }, null, 2))
}

let stopping = false
process.on('SIGINT', () => {
  if (stopping) process.exit(130)
  stopping = true
  log('stopping after the tiles in hand (Ctrl+C again to stop now)')
})

const t0 = Date.now()
const AHEAD = CONCURRENCY // tiles in hand at once: enough to keep the photo service and the workers busy
for (const [name, box] of areas) {
  const list = todo(tilesOut(box), progress, REDO)
  log(`${name}: ${list.length} z15 tiles to do (${CONCURRENCY} photo tiles at once, ${WORKERS} workers${KEEP ? '' : ', photo dropped'})`)
  const a0 = Date.now()
  let i = 0, inHand = 0, areaDone = 0
  await new Promise<void>((finish) => {
    const take = () => {
      while (!stopping && inHand < AHEAD && i < list.length) {
        const key = list[i++]
        inHand++
        tile(key)
          .catch((err) => {
            mark(progress, key, false)
            failedNow++
            log(`tile ${key}: ${String(err?.stack ?? err)}`)
          })
          .finally(() => {
            inHand--
            tilesDone++
            areaDone++
            if (tilesDone % 20 === 0) {
              save()
              const rate = areaDone / ((Date.now() - a0) / 1000)
              log(`${name}: ${areaDone}/${list.length} tiles, ${fitsFound} fits, ${fetched} photo tiles fetched, ${failedNow} failed, ${rate.toFixed(2)} tiles/s, ETA ${((list.length - areaDone) / rate / 60).toFixed(0)} min`)
            }
            take()
          })
      }
      if (!inHand) finish()
    }
    take()
  })
  save()
  // stopped part way: meta.json still counts what has been written, but the area is not done
  writeMeta(stopping ? [] : [name])
  if (stopping) break
  log(`${name}: done in ${((Date.now() - a0) / 60000).toFixed(1)} min`)
}
save()
log(`${tilesDone} tiles, ${fitsFound} fits, ${fetched} photo tiles fetched, ${failedNow} failed, in ${((Date.now() - t0) / 60000).toFixed(1)} min`)
process.exit(0)

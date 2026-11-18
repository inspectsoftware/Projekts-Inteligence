// One of scripts/roads/photo-fit.ts's workers: given a z15 tile's roads and the z19 photo tiles round the
// pieces it measures (already on disk), reads the paint off the photo and measures those pieces against it
// (server/streets/lanes.mjs, measureFits). Kept apart from the main thread, which goes on fetching photo
// tiles for the next tiles meanwhile: reading paint is the slow part.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parentPort } from 'node:worker_threads'
import { buildRoads } from '../../server/streets/lanes.mjs'
import { maskOf19, paintFrom } from '../../server/streets/photoFit.mjs'

/** Masks read lately (a tile's neighbour shares some of its photo): about 64 MB. */
const masks = new Map()
const HOLD = 2000
function maskAt(dir, key) {
  if (masks.has(key)) {
    const m = masks.get(key)
    masks.delete(key)
    masks.set(key, m)
    return m
  }
  let buf = null
  try {
    buf = readFileSync(join(dir, `${key}.bin`))
  } catch {}
  const m = maskOf19(buf)
  masks.set(key, m)
  while (masks.size > HOLD) masks.delete(masks.keys().next().value)
  return m
}

parentPort.on('message', ({ key, bounds, ways, nodes, corridor, owned, orthoDir }) => {
  try {
    const here = new Map(corridor.map((k) => [k, maskAt(orthoDir, k)]))
    const fc = buildRoads(ways, nodes, bounds, { paint: paintFrom(here) })
    // only the pieces this tile measures (their middles in it): the rest are measured, whole, by their own tiles
    const mine = new Set(owned)
    const fits = {}
    for (const [k, v] of Object.entries(fc.fits ?? {})) if (mine.has(k.slice(0, k.lastIndexOf(':')))) fits[k] = v
    parentPort.postMessage({ key, fits })
  } catch (err) {
    parentPort.postMessage({ key, error: String(err?.stack ?? err) })
  }
})

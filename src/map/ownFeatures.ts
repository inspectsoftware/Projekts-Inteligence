import type { GeoJSONFeature, Map as MapLibreMap } from 'maplibre-gl'
import { OWN_SOURCE } from './ownStyle'

/**
 * Our tiles' features of one layer, as querySourceFeatures gives them, the same ones kept while the
 * map holds the same tiles. Reading a feature's geometry out of its tile is what costs (25 ms for a
 * tilted view's roads), the feature keeping it once read; and the bridges, the street furniture and
 * the trees each read the same roads after every move.
 */
const kept = new Map<string, { key: string; features: GeoJSONFeature[] }>()
/** Counts the tiles of ours come in, so a tile replaced by another with as many features is noticed. */
let version = 0
let watched: MapLibreMap | null = null

export function ownFeatures(map: MapLibreMap, sourceLayer: string): GeoJSONFeature[] {
  if (watched !== map) {
    watched = map
    kept.clear()
    map.on('sourcedata', (e: { sourceId?: string; tile?: unknown }) => {
      if (e.sourceId === OWN_SOURCE && e.tile) version++
    })
  }
  // Asking which features there are costs a millisecond or so: their geometry is what is kept.
  const features = map.querySourceFeatures(OWN_SOURCE, { sourceLayer })
  // A tile taken back from the map's cache tells no sourcedata, so all the ids are summed in too.
  let sum = 0
  for (const f of features) sum = (sum + Number(f.id ?? 0)) % 2 ** 52
  const key = `${version}|${features.length}|${features[0]?.id}|${features.at(-1)?.id}|${sum}`
  const last = kept.get(sourceLayer)
  if (last?.key === key) return last.features
  kept.set(sourceLayer, { key, features })
  return features
}

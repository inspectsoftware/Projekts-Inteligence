import { MapLibreOverlay } from '@deck.gl/maplibre'
import type { Map as MapLibreMap } from 'maplibre-gl'
import { placeKey } from '../../shared/community'
import type { Entity } from '../../shared/entity'
import { lang, t } from '../i18n'
import { LAYERS } from '../layers/registry'
import type { LayerContext, StaticSelection } from '../layers/types'
import { formatLat, formatLon } from '../lib/coords'
import { startAlerts } from '../runtime/alertRunner'
import { fetchFeedList } from '../runtime/api'
import { serverNow } from '../runtime/clock'
import { vehiclesIn3d } from './threeD'
import { getEntity, subscribeEntities } from '../runtime/entityStore'
import { whatIsHere } from '../runtime/place'
import { startViewAircraft } from '../runtime/viewAircraft'
import { acquireFeed } from '../runtime/poller'
import { useFeeds } from '../state/feeds'
import { isLayerOn, useLayers } from '../state/layers'
import { useSelection } from '../state/selection'
import { showBuilding } from './city/building'
import { pickCity } from './city/layer'
import { positionAt } from './motion'
import { PLACE_LABEL_LEVEL } from './style'

const LABEL_FONT_PROBE = '500 11px "JetBrains Mono Variable"'

/** The names of shops, cafés and the like that the basemap draws (map/ownStyle.ts, map/style.ts). Named here only: those files belong to the basemap. */
const POI_LAYERS = ['own-label-poi', 'label-poi']
/** Kinds outside OpenStreetMap's "shop" that sell things too, where a deal can be added. */
const SELLS = new Set(['marketplace', 'pharmacy', 'fuel'])

/** Redraw rate for moving objects. At country scale a jet covers less than a pixel per second. */
function tickIntervalMs(zoom: number): number {
  if (zoom < 7) return 250
  if (zoom < 10) return 80
  return 33
}

/**
 * Starts polling the feeds of the layers that will be on, before the map has loaded, so their
 * data is on its way while the style and tiles are. The scene holds the feeds itself once it
 * starts; call the result then (or when the map is given up) to let go of these.
 */
export function prewarmFeeds(): () => void {
  const { visible } = useLayers.getState()
  const releases = LAYERS.filter((layer) => isLayerOn(visible, layer.id, layer.defaultOn)).flatMap((layer) => layer.feeds.map(acquireFeed))
  return () => {
    for (const release of releases.splice(0)) release()
  }
}

/**
 * Draws every live layer on a deck.gl canvas laid over the map, and keeps it moving.
 * Overlaid rather than interleaved: redrawing the moving objects many times a second
 * then never forces the basemap to repaint.
 */
export function startScene(map: MapLibreMap): () => void {
  let fontsReady = false
  let dirty = true
  let lastDraw = 0
  let frame = 0
  let stopped = false

  const overlay = new MapLibreOverlay({
    interleaved: false,
    // Everything here lies flat on the map or faces the camera, drawn in order: halo, then the
    // vehicle on it. With the depth test on, a halo and its vehicle at one height fought over each
    // pixel once the map tilted, and the vehicles flickered black.
    parameters: { depthCompare: 'always', depthWriteEnabled: false },
    layers: [],
    pickingRadius: 8,
    onClick: (info) => {
      const id = (info.object as Entity | undefined)?.id
      if (id) return useSelection.getState().select(id)
      // Nothing live under the cursor: maybe a fixed feature drawn by the map itself.
      const feature = pickStatic(info.x, info.y)
      if (feature) return useSelection.getState().selectFeature(feature)
      // Or a shop, a café or another place the basemap names close in.
      const poi = pickPoi(info.x, info.y)
      if (poi) return useSelection.getState().selectFeature(poi)
      // Or the name of a place, which is looked up.
      const label = pickLabel(info.x, info.y)
      if (label) return whatIsHere(map, label.lon, label.lat, label.level, label.name)
      // Or a building of Rīga's city model, which the map cannot query: its layer finds it itself.
      // Open map clears the selection as before.
      const building = pickCity(info.x, info.y)
      if (building) showBuilding(building)
      else useSelection.getState().select(null)
    },
    onHover: (info) => {
      const id = (info.object as Entity | undefined)?.id ?? null
      useSelection.getState().hover(id)
      map.getCanvas().style.cursor = id || pickStatic(info.x, info.y) || pickPoi(info.x, info.y) || pickLabel(info.x, info.y) ? 'pointer' : ''
    },
  })
  map.addControl(overlay)

  /** The topmost clickable feature of a visible native layer at this screen position, described for the inspector. */
  function pickStatic(x: number, y: number): StaticSelection | null {
    const { visible } = useLayers.getState()
    const shown = LAYERS.filter((layer) => layer.native?.pick && isLayerOn(visible, layer.id, layer.defaultOn))
    const ids = shown.flatMap((layer) => layer.native?.interactive ?? []).filter((id) => map.getLayer(id))
    if (ids.length === 0) return null
    const [hit] = map.queryRenderedFeatures(
      [
        [x - 4, y - 4],
        [x + 4, y + 4],
      ],
      { layers: ids },
    )
    if (!hit) return null
    const owner = shown.find((layer) => layer.native?.interactive?.includes(hit.layer.id))
    const { lng, lat } = map.unproject([x, y])
    // Points report their own position; for lines, where the user clicked is the useful answer.
    const [lon, la] = hit.geometry.type === 'Point' ? (hit.geometry.coordinates as [number, number]) : [lng, lat]
    return owner?.native?.pick?.(hit.properties ?? {}, lon, la) ?? null
  }

  /** A shop, café or other named place of the basemap at this screen position, as a card that deals can be added to. */
  function pickPoi(x: number, y: number): StaticSelection | null {
    const layers = POI_LAYERS.filter((id) => map.getLayer(id))
    if (layers.length === 0) return null
    const [hit] = map.queryRenderedFeatures(
      [
        [x - 3, y - 3],
        [x + 3, y + 3],
      ],
      { layers },
    )
    const properties = (hit?.properties ?? {}) as Record<string, string | undefined>
    if (!hit || hit.geometry.type !== 'Point' || !properties.name) return null
    const [lon, lat] = hit.geometry.coordinates as [number, number]
    const name = properties.name
    const kind = properties.subclass ?? properties.class ?? ''
    return {
      lon,
      lat,
      model: {
        // OpenStreetMap's own word for it, as a place card says "village": "supermarket", "cafe".
        kicker: kind.replaceAll('_', ' ') || t('Place'),
        title: name,
        badges: [],
        rows: [{ label: t('Position'), value: `${formatLat(lat)}  ${formatLon(lon)}` }],
        links: [],
        place: { key: placeKey({ name, lon, lat }), name, lon, lat, kind, shop: properties.class === 'shop' || SELLS.has(kind) },
      },
    }
  }

  /** The place name drawn at this screen position, with where its place is and the scale to look it up at. */
  function pickLabel(x: number, y: number): { lon: number; lat: number; level: number; name: string } | null {
    const layers = Object.keys(PLACE_LABEL_LEVEL).filter((id) => map.getLayer(id))
    const [hit] = map.queryRenderedFeatures([x, y], { layers })
    if (!hit || hit.geometry.type !== 'Point') return null
    const [lon, lat] = hit.geometry.coordinates as [number, number]
    const properties = hit.properties as Record<string, string | undefined>
    return { lon, lat, level: PLACE_LABEL_LEVEL[hit.layer.id], name: properties[`name:${lang}`] ?? properties['name:latin'] ?? properties.name ?? '' }
  }

  // Poll exactly the feeds that visible layers need.
  const held = new Map<string, (() => void)[]>()
  const syncFeeds = () => {
    const { visible } = useLayers.getState()
    for (const layer of LAYERS) {
      const on = isLayerOn(visible, layer.id, layer.defaultOn)
      const releases = held.get(layer.id)
      if (on && !releases) {
        held.set(layer.id, layer.feeds.map(acquireFeed))
        layer.native?.show(map)
      } else if (!on && releases) {
        for (const release of releases) release()
        held.delete(layer.id)
        layer.native?.hide()
        layer.dispose?.()
      }
    }
  }

  const draw = () => {
    const { visible } = useLayers.getState()
    const { selectedId, hoveredId, followId } = useSelection.getState()
    const ctx: LayerContext = { now: serverNow(), zoom: map.getZoom(), pitch: map.getPitch(), selectedId, hoveredId, fontsReady }

    const followed = followId ? getEntity(followId) : undefined
    if (followed && !map.isMoving()) map.setCenter(positionAt(followed, ctx.now))

    const shown = LAYERS.filter((layer) => isLayerOn(visible, layer.id, layer.defaultOn))
    for (const layer of shown) layer.update?.(ctx.now)
    overlay.setProps({ layers: shown.flatMap((layer) => layer.build(ctx)) })
    // The vehicles standing in 3D are drawn by the map itself, which must then redraw as they move.
    if (vehiclesIn3d(ctx.zoom, ctx.pitch) && shown.some((layer) => layer.id === 'transit' || layer.id === 'trains')) map.triggerRepaint()
  }

  const loop = (time: number) => {
    if (stopped) return
    frame = requestAnimationFrame(loop)
    if (document.hidden) return
    if (!dirty && time - lastDraw < tickIntervalMs(map.getZoom())) return
    dirty = false
    lastDraw = time
    draw()
  }
  const invalidate = () => {
    dirty = true
  }

  const unsubscribe = [
    useLayers.subscribe(() => {
      syncFeeds()
      invalidate()
    }),
    useSelection.subscribe(invalidate),
    subscribeEntities(invalidate),
  ]
  // The user taking the wheel ends "follow".
  const stopFollowing = () => useSelection.getState().follow(null)
  map.on('dragstart', stopFollowing)

  syncFeeds()
  const stopAlerts = startAlerts()
  const stopViewAircraft = startViewAircraft(map)
  frame = requestAnimationFrame(loop)

  void document.fonts.load(LABEL_FONT_PROBE).then(() => {
    fontsReady = true
    invalidate()
  })
  fetchFeedList()
    .then((list) => useFeeds.getState().seed(list.feeds))
    .catch(() => {
      // The layer list still works from per-feed polling; titles and credits arrive with the next try.
    })

  return () => {
    stopped = true
    cancelAnimationFrame(frame)
    stopAlerts()
    stopViewAircraft()
    for (const off of unsubscribe) off()
    map.off('dragstart', stopFollowing)
    for (const releases of held.values()) for (const release of releases) release()
    held.clear()
    for (const layer of LAYERS) {
      layer.native?.hide()
      layer.dispose?.()
    }
    map.removeControl(overlay)
  }
}

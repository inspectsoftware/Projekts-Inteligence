import type { FeatureCollection, MultiPolygon, Polygon } from 'geojson'
import { Map as MapLibreMap, type MapMovementEvent, addProtocol, setWorkerUrl } from 'maplibre-gl'
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url'
import 'maplibre-gl/dist/maplibre-gl.css'
import { useEffect, useRef } from 'react'
import { AOI_BBOX, inBBox } from '../../shared/region'
import { t } from '../i18n'
import { setBorder } from '../runtime/border'
import { useSelection } from '../state/selection'
import { currentMapTheme, useRecent, useTheme, useUi } from '../state/ui'
import { whatIsHere } from '../runtime/place'
import { finishBoot } from '../ui/boot'
import { applyBaseMode, applyZoomCeiling, rasterId } from './baseMode'
import { ORTHO_LITHUANIA, clampZoom, recentEnd, zoomCeiling } from './basemaps'
import { INTRO_START, runIntro } from './camera'
import { CITY_LAYER, addCity, setCityOpacity, setCityPhoto, setCityTheme } from './city/layer'
import { addBridges, setBridgesTheme } from './bridges'
import { addRailways, setRailwaysTheme } from './railways'
import { addFurniture, setFurnitureTheme } from './furniture'
import { addPower, setPowerTheme } from './power'
import { addVehicles3d, setVehicles3dTheme } from './vehicles3d'
import { addOsmTrees, setOsmTreesTheme } from './osmTrees'
import { addStreets, setStreetsOverPhoto, setStreetsTheme } from './streets'
import { setMap, setMapFailure, useMap, useMapFailure } from './instance'
import { CLIP_SCHEME, TRIM_SCHEME, loadEstoniaTile, loadLatviaTile, setClipBorder } from './orthoClip'
import { PATIENT_SCHEME, loadPatientTile } from './patientTiles'
import { applyRelief } from './relief'
import { prewarmFeeds, startScene } from './scene'
import { addSpotlight } from './spotlight'
import { addGlow } from './glow'
import { addStars } from './stars'
import { addDayNight, hideLabelsFarOut, keepGlobeFarOut, projectionAt, fitGlobeToBase, setDayNightTheme, spinGlobe } from './dayNight'
import { Protocol } from 'pmtiles'
import { addOwnTiles, applyMapTheme, buildStyle, ownTilesUrl } from './style'
import { WORLD_SCHEME, loadWorldOrthoTile } from './worldOrtho'
import { readUrlView, writeUrlView } from './urlView'
import { useWalk } from './walk'

// MapLibre 6 is ESM-only: under a bundler its worker has to be given as a URL.
setWorkerUrl(workerUrl)
// Latvia's orthophoto tiles are cut to the national border on their way in, and Estonia's lose
// the navy their service fills the edge of its coverage with.
addProtocol(CLIP_SCHEME, loadLatviaTile)
addProtocol(TRIM_SCHEME, loadEstoniaTile)
addProtocol(PATIENT_SCHEME, loadPatientTile)
addProtocol(WORLD_SCHEME, loadWorldOrthoTile)
// Our own vector tiles of the Baltic states, one PMTiles file read a few kilobytes at a time.
addProtocol('pmtiles', new Protocol().tile)

/** How far the drawn map (not Sat 3D) may tilt, degrees. */
const DRAWN_MAX_PITCH = 60

export function MapView() {
  const containerRef = useRef<HTMLDivElement>(null)
  const starsRef = useRef<HTMLDivElement>(null)
  const glowRef = useRef<HTMLDivElement>(null)
  const vision = useUi((s) => s.vision)
  const base = useUi((s) => s.base)
  const relief = useUi((s) => s.relief)
  const theme = useTheme()
  const back = useRecent((s) => s.back)
  const map = useMap()
  const error = useMapFailure()

  // Ahead of the effect that owns the map: cleanups run in this order, and this one may still
  // have a flight to stop, which a map already removed must not be asked to do.
  useEffect(() => {
    if (!map) return
    applyBaseMode(map, base, base === 'recent' ? recentEnd(new Date(), back) : new Date())
    fitGlobeToBase(map, base)
    // Walking holds its own, deeper limit, and puts the base's back when it ends.
    if (useWalk.getState().walking) return
    return applyZoomCeiling(map, zoomCeiling(base))
  }, [map, base, back])

  // After the one above, every time it runs: a new base hides the buildings and buries the shading.
  useEffect(() => {
    if (!map) return
    applyRelief(map, relief)
    // The 3D city stands on the dark map and on Sat 3D; over the other photos only with the relief,
    // since a photo's roofs lie flat. There it is see-through, so the roofs it shows still come
    // through; Sat 3D draws those roofs on the buildings themselves.
    const city = base === 'dark' || base === 'satellite3d'
    map.setLayoutProperty(CITY_LAYER, 'visibility', city || relief ? 'visible' : 'none')
    setCityOpacity(city ? 1 : 0.7)
    setCityPhoto(base === 'satellite3d')
    // The drawn map tilts no further than 60°: a road drawn as a line keeps its width in pixels however
    // far off it is, so steeper the far streets swell into one grey mass. Sat 3D's photographed
    // streets keep their size with distance, and it may tilt to the horizon.
    map.setMaxPitch(base === 'satellite3d' ? 85 : DRAWN_MAX_PITCH)
  }, [map, base, back, relief])

  // Last of the three: it colours what the two above have just put on the map. Over imagery the
  // map keeps its dark lettering whatever the theme, since that is what reads on a photo.
  useEffect(() => {
    if (!map) return
    applyMapTheme(map, base === 'dark' ? theme : 'dark', base !== 'dark')
    setCityTheme(base === 'dark' ? theme : 'dark')
    setFurnitureTheme(base === 'dark' ? theme : 'dark')
    setVehicles3dTheme(base === 'dark' ? theme : 'dark')
    setOsmTreesTheme(base === 'dark' ? theme : 'dark')
    setBridgesTheme(base === 'dark' ? theme : 'dark')
    setRailwaysTheme(base === 'dark' ? theme : 'dark')
    setPowerTheme(base === 'dark' ? theme : 'dark')
    setStreetsTheme(base === 'dark' ? theme : 'dark')
    setDayNightTheme(base === 'dark' ? theme : 'dark')
    // The streets lane by lane, over the photos only close in and see-through (map/streets.ts).
    setStreetsOverPhoto(base !== 'dark')
  }, [map, base, back, relief, theme])

  useEffect(() => {
    // Someone following a shared link wants that view, not the opening fly-in.
    const urlView = readUrlView()
    // The base the visitor left on decides how deep the map may open; a link from deeper is pulled back.
    const startBase = useUi.getState().base
    let created: MapLibreMap
    const startZoom = clampZoom(urlView?.zoom ?? INTRO_START.zoom, startBase)
    try {
      created = new MapLibreMap({
        container: containerRef.current!,
        // A globe far out from the first frame (map/dayNight.ts).
        style: { ...buildStyle(), projection: { type: projectionAt(startZoom) } },
        center: urlView?.center ?? INTRO_START.center,
        zoom: startZoom,
        bearing: urlView?.bearing ?? 0,
        pitch: urlView?.pitch ?? 0,
        minZoom: 1.5,
        maxZoom: zoomCeiling(startBase),
        // Far enough over to look along a street at the skyline.
        maxPitch: 85,
        attributionControl: false,
        renderWorldCopies: false,
        canvasContextAttributes: { antialias: true },
      })
    } catch (err) {
      // Thrown when the browser cannot give us WebGL2.
      setMapFailure(`${t('This browser could not start WebGL2.')} ${err instanceof Error ? err.message : String(err)}`)
      finishBoot()
      return () => setMapFailure(null)
    }

    // Lithuania's service answers 500 for tiles inside its box but past its border, where the layers
    // below simply show through. That is not worth a console line a tile; everything else still is.
    created.on('error', (event) => {
      if ((event as { sourceId?: string }).sourceId !== rasterId(ORTHO_LITHUANIA.id)) console.error(event.error)
    })

    let cancelled = false
    let stopScene: (() => void) | undefined
    let stopDayNight: (() => void) | undefined
    let stopGlobe: (() => void) | undefined
    // Both on their way while the style and the first tiles load, rather than after.
    const releaseWarm = prewarmFeeds()
    // The three Baltic states together, lit against the rest of the map (spotlight.ts).
    const borderRequest = fetch('/data/baltic-border.json').then((res) => res.json() as Promise<FeatureCollection<Polygon | MultiPolygon>>)
    borderRequest.catch(() => {})
    // Never leave the boot screen up if the style or tiles cannot be reached.
    const bootTimeout = setTimeout(finishBoot, 8000)

    // A link to another view opened in this same tab only changes the fragment: go there.
    const followLink = () => {
      const view = readUrlView()
      if (view) created.jumpTo(view)
    }
    window.addEventListener('hashchange', followLink)

    // A lost graphics context (driver reset, memory pressure) leaves the overlay canvas dead for
    // good. Starting over is the cure; a second loss within a minute means it would only loop.
    const container = containerRef.current!
    const onContextLost = () => {
      let recent = false
      try {
        recent = Date.now() - Number(sessionStorage.getItem('pwh-gl-lost')) < 60_000
        sessionStorage.setItem('pwh-gl-lost', String(Date.now()))
      } catch {
        // Storage can be switched off; then the page is simply not reloaded automatically.
        recent = true
      }
      if (recent) setMapFailure(t('The graphics context was lost. Reload the page to try again.'))
      else window.location.reload()
    }
    // The event does not bubble, so it is caught on its way down to whichever canvas lost it.
    container.addEventListener('webglcontextlost', onContextLost, true)

    created.once('load', () => {
      void (async () => {
        try {
          const border = await borderRequest
          if (cancelled) return
          addSpotlight(created, border)
          setBorder(border)
          setClipBorder(border)
        } catch (err) {
          console.error('[map] border overlay failed to load:', err)
        }
        if (cancelled) return
        // Far out, the globe with the night side in shadow, under the labels.
        // On the globe, borders without names, turning slowly while left alone.
        const stops = [keepGlobeFarOut(created), hideLabelsFarOut(created), spinGlobe(created, () => useSelection.getState().followId !== null)]
        // The stars in the space round the globe.
        if (starsRef.current) stops.push(addStars(created, starsRef.current))
        // The air round it: a thin blue rim along the Earth's edge.
        if (glowRef.current) stops.push(addGlow(created, glowRef.current))
        stopGlobe = () => stops.forEach((stop) => stop())
        // Under the borders too, so they show on the night side.
        stopDayNight = addDayNight(created, created.getLayer('boundary-country') ? 'boundary-country' : created.getStyle().layers.find((layer) => layer.type === 'symbol')?.id, 'road-path')
        // Before the map is published: the base and relief effects reach the city by its layer id.
        addCity(created, 'label-housenumber')
        // Buses, trams and trains standing in 3D close in, in the city's depth.
        addVehicles3d(created, 'label-housenumber')
        // Our own tiles, where the server has them: the Baltic states' streets lane by lane.
        void ownTilesUrl().then((url) => {
          if (!url || cancelled) return
          addOwnTiles(created, currentMapTheme(), url)
          // Close in, the streets lane by lane over the map's own lines, under the tracks (map/streets.ts).
          setStreetsTheme(useUi.getState().base === 'dark' ? currentMapTheme() : 'dark')
          addStreets(created, 'own-rail')
          setStreetsOverPhoto(useUi.getState().base !== 'dark')
          // The bridges under the streets' decks, in 3D: after the flat paint, before what stands on them (map/bridges.ts).
          addBridges(created, 'label-housenumber')
          setBridgesTheme(useUi.getState().base === 'dark' ? currentMapTheme() : 'dark')
          // The railways' track in 3D on the ground and the bridges' decks (map/railways.ts).
          addRailways(created, 'label-housenumber')
          setRailwaysTheme(useUi.getState().base === 'dark' ? currentMapTheme() : 'dark')
          // Traffic lights and stops standing in 3D, read from the same tiles.
          addFurniture(created, 'label-housenumber')
          // OpenStreetMap's trees where the city's own survey does not reach.
          addOsmTrees(created, 'label-housenumber')
          setOsmTreesTheme(useUi.getState().base === 'dark' ? currentMapTheme() : 'dark')
          // Pylons, poles and the wires between them (map/power.ts).
          addPower(created, 'label-housenumber')
          setPowerTheme(useUi.getState().base === 'dark' ? currentMapTheme() : 'dark')
          setFurnitureTheme(useUi.getState().base === 'dark' ? currentMapTheme() : 'dark')
          applyBaseMode(created, useUi.getState().base)
        })
        setMap(created)
        stopScene = startScene(created)
        releaseWarm()
        finishBoot()
        if (!urlView) runIntro(created)
        created.on('contextmenu', (event) => whatIsHere(created, event.lngLat.lng, event.lngLat.lat))
        created.on('moveend', (event: MapMovementEvent & { walk?: boolean }) => {
          // Walking moves the camera every frame; the link is written when the walk ends.
          if (event.walk) return
          const { lng, lat } = created.getCenter()
          // The shade that sets the Baltic states apart would only darken a map of somewhere else.
          if (created.getLayer('lv-mask')) created.setLayoutProperty('lv-mask', 'visibility', inBBox(lng, lat, AOI_BBOX) ? 'visible' : 'none')
          writeUrlView({ center: [lng, lat], zoom: created.getZoom(), bearing: created.getBearing(), pitch: created.getPitch() })
        })
      })()
    })

    return () => {
      cancelled = true
      clearTimeout(bootTimeout)
      releaseWarm()
      window.removeEventListener('hashchange', followLink)
      container.removeEventListener('webglcontextlost', onContextLost, true)
      stopScene?.()
      stopDayNight?.()
      stopGlobe?.()
      setMap(null)
      // Removing the map does not remove its custom layers: the city's workers would outlive it.
      if (created.getLayer(CITY_LAYER)) created.removeLayer(CITY_LAYER)
      created.remove()
    }
  }, [])

  return (
    <div className="map-stage" data-vision={vision}>
      <div ref={starsRef} className="map-stars" aria-hidden="true" />
      <div ref={containerRef} className="map-canvas" />
      <div ref={glowRef} className="map-glow" aria-hidden="true" />
      <div className="fx fx-noise" aria-hidden="true" />
      <div className="fx fx-scanlines" aria-hidden="true" />
      <div className="fx fx-vignette" aria-hidden="true" />
      {error && (
        <div className="absolute inset-0 grid place-items-center p-8 text-center font-mono text-xs tracking-widest text-danger uppercase">
          <p>
            {t('Map unavailable')}
            <span className="mt-2 block text-fg-mute normal-case">{error}</span>
          </p>
        </div>
      )}
    </div>
  )
}

import type { FeatureCollection } from 'geojson'
import type { GeoJSONSource, LayerSpecification, Map as MapLibreMap } from 'maplibre-gl'
import type { Deal, DealUnit } from '../../shared/community'
import type { BBox } from '../../shared/region'
import { t } from '../i18n'
import { UNIT_LABEL, boundsToBBox, discountPercent, fetchDealPoints, formatPrice } from '../runtime/community'
import { useDeals } from '../state/deals'
import { useWindows } from '../state/windows'
import type { InspectorModel, LayerDef, StaticSelection } from './types'

/**
 * Shops with deals that visitors (and, when switched on, Open Prices) have added: an orange dot by
 * the shop's door with the best discount beside it, from zoom 9. Asked of our own server for the
 * part of the map in view, again as the map moves, after a deal is added or removed, and every
 * five minutes.
 */
const SOURCE = 'deals'
const CIRCLE = 'deals-circle'
const LABEL = 'deals-label'
const SWATCH = '#dd861b'
const MIN_ZOOM = 9
const REFRESH_MS = 5 * 60_000
const EMPTY: FeatureCollection = { type: 'FeatureCollection', features: [] }

/** From zoom 16 the shop's own pictogram shows: the dot moves to its upper right, as a badge does, and leaves the pictogram clickable. */
const BESIDE = ['interpolate', ['linear'], ['zoom'], 15.9, ['literal', [0, 0]], 16, ['literal', [11, -11]]]

const SPECS = [
  {
    id: CIRCLE,
    type: 'circle',
    minzoom: MIN_ZOOM,
    paint: {
      'circle-color': SWATCH,
      'circle-radius': ['interpolate', ['linear'], ['zoom'], MIN_ZOOM, 4, 15, 6.5],
      'circle-stroke-color': '#ffffff',
      'circle-stroke-width': 1.5,
      'circle-translate': BESIDE,
    },
  },
  {
    id: LABEL,
    type: 'symbol',
    minzoom: 12,
    layout: {
      // "3 · −30 %": how many deals, and the best of them; just the count when no old price is known.
      'text-field': [
        'concat',
        ['case', ['>', ['get', 'count'], 1], ['concat', ['to-string', ['get', 'count']], ['case', ['>', ['get', 'best'], 0], ' · ', '']], ''],
        ['case', ['>', ['get', 'best'], 0], ['concat', '−', ['to-string', ['get', 'best']], ' %'], ''],
      ],
      'text-font': ['Noto Sans Bold'],
      'text-size': 11,
      'text-anchor': 'left',
      'text-offset': [0.8, 0],
      'text-optional': true,
    },
    paint: { 'text-color': '#9a5200', 'text-halo-color': '#ffffff', 'text-halo-width': 1.5, 'text-translate': BESIDE },
  },
] as const

/** One marker's deals as the inspector lists them. */
interface Item {
  product: string
  price: number
  oldPrice: number | null
  unit: DealUnit
}

export function priceLine(item: Pick<Item, 'price' | 'unit'>): string {
  return `${formatPrice(item.price)} / ${UNIT_LABEL[item.unit] ?? item.unit}`
}

/** A box a few metres across around a shop's door: what "the deals at this shop" is searched by. */
function doorBox(lon: number, lat: number): BBox {
  const d = 0.00002
  return [lon - d, lat - d, lon + d, lat + d]
}

/** The inspector's card for the deals at one shop. */
export function dealsSelection(shop: string, items: readonly Item[], count: number, place: string, lon: number, lat: number): StaticSelection {
  const best = Math.max(0, ...items.map((item) => discountPercent(item.price, item.oldPrice) ?? 0))
  const model: InspectorModel = {
    kicker: t('Deals'),
    title: shop,
    subtitle: t('Deals: {n}', { n: count }),
    badges: best > 0 ? [{ text: `−${best} %`, tone: 'warn' }] : [],
    rows: items.slice(0, 5).map((item) => ({ label: item.product, value: priceLine(item) })),
    links: [],
    actions: [
      {
        label: t('Show deals'),
        run: () => {
          useDeals.getState().set({ at: { label: shop, bbox: doorBox(lon, lat) }, query: '' })
          useWindows.getState().open('deals')
        },
      },
    ],
    place: place ? { key: place, name: shop, lon, lat, shop: true } : undefined,
  }
  return { lon, lat, model }
}

/** A deal from the list, shown as its marker would show it. */
export function dealSelection(deal: Deal): StaticSelection {
  return dealsSelection(deal.shop, [deal], 1, deal.place ?? '', deal.lon, deal.lat)
}

let shownOn: MapLibreMap | null = null
let stop: (() => void) | null = null

function start(map: MapLibreMap): () => void {
  let controller: AbortController | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  const load = () => {
    if (map.getZoom() < MIN_ZOOM) return
    controller?.abort()
    const asked = (controller = new AbortController())
    fetchDealPoints(boundsToBBox(map.getBounds()), useDeals.getState().version, asked.signal)
      .then((data) => {
        if (asked === controller) (map.getSource(SOURCE) as GeoJSONSource | undefined)?.setData(data)
      })
      .catch(() => {
        // The markers stay as they were; the next move or the next five minutes ask again.
      })
  }
  const soon = () => {
    clearTimeout(timer)
    timer = setTimeout(load, 400)
  }
  map.on('moveend', soon)
  const every = setInterval(load, REFRESH_MS)
  const unsubscribe = useDeals.subscribe((state, before) => {
    if (state.version !== before.version) load()
  })
  load()
  return () => {
    map.off('moveend', soon)
    clearTimeout(timer)
    clearInterval(every)
    unsubscribe()
    controller?.abort()
  }
}

export const dealsLayer: LayerDef = {
  id: 'deals',
  group: 'reference',
  label: t('Deals'),
  hint: t('Discounts in shops of Estonia, Latvia and Lithuania, added by visitors'),
  defaultOn: true,
  swatch: SWATCH,
  feeds: [],
  attribution: [{ label: t('Deals added by visitors'), href: 'https://github.com/inspectsoftware/Projekts-Inteligence#deals-where-the-data-could-come-from' }, { label: 'Open Prices (ODbL)', href: 'https://prices.openfoodfacts.org' }],
  build: () => [],
  native: {
    interactive: [CIRCLE],
    show(map) {
      shownOn = map
      if (!map.getSource(SOURCE)) map.addSource(SOURCE, { type: 'geojson', data: EMPTY })
      for (const spec of SPECS) {
        if (!map.getLayer(spec.id)) map.addLayer({ ...spec, source: SOURCE } as unknown as LayerSpecification)
      }
      stop?.()
      stop = start(map)
    },
    hide() {
      stop?.()
      stop = null
      for (const spec of SPECS) if (shownOn?.getLayer(spec.id)) shownOn.removeLayer(spec.id)
      shownOn = null
    },
    pick(p, lon, lat) {
      let items: Item[] = []
      try {
        items = JSON.parse(String(p.items)) as Item[]
      } catch {
        // A marker without its list still names the shop.
      }
      return dealsSelection(String(p.shop), items, Number(p.count) || items.length, String(p.place ?? ''), lon, lat)
    },
  },
}

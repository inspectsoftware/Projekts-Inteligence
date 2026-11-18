import { type DealUnit, addDays, checkDeal, isDate, todayIn } from '../../shared/community'
import { type FetchLike, createUpstream } from '../core/upstream'
import type { CommunityStore, ImportedDeal } from './store'

/**
 * Discounted shelf prices from Open Prices (Open Food Facts), photographed and typed in by its own
 * volunteers, ODbL. Off unless OPEN_PRICES_IMPORT=1. Sparse in the Baltic states: a few hundred
 * prices around Rīga and Tallinn, a handful around Vilnius. The API ignores its own country
 * filter, so it is asked around each big town in turn.
 */
const ORIGIN = 'https://prices.openfoodfacts.org'
export const OPEN_PRICES_EVERY_MS = 6 * 3600_000
const RADIUS_KM = 30
const SEEN_DAYS = 14
/** The source says when a price was seen, not until when it holds: a week is what we show. */
const HOLDS_DAYS = 7

const CENTRES = [
  { lon: 24.105, lat: 56.95 }, // Rīga
  { lon: 26.53, lat: 55.875 }, // Daugavpils
  { lon: 21.01, lat: 56.51 }, // Liepāja
  { lon: 24.745, lat: 59.437 }, // Tallinn
  { lon: 26.72, lat: 58.38 }, // Tartu
  { lon: 25.28, lat: 54.687 }, // Vilnius
  { lon: 23.903, lat: 54.898 }, // Kaunas
  { lon: 21.13, lat: 55.703 }, // Klaipėda
] as const

interface OpenPrice {
  id?: unknown
  product_name?: unknown
  category_tag?: unknown
  price?: unknown
  price_without_discount?: unknown
  price_per?: unknown
  currency?: unknown
  date?: unknown
  product?: { product_name?: unknown } | null
  location?: {
    osm_id?: unknown
    osm_type?: unknown
    osm_name?: unknown
    osm_address_country_code?: unknown
    osm_lat?: unknown
    osm_lon?: unknown
  } | null
}

const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null)

/** One Open Prices price as a deal of ours, or null when it is not one we can show (not in euro, not here, no shop, too old). */
export function fromOpenPrice(item: OpenPrice, today: string): ImportedDeal | null {
  const location = item.location
  if (!location || item.currency !== 'EUR' || !isDate(item.date) || typeof item.id !== 'number') return null
  const category = text(item.category_tag)?.replace(/^\w\w:/, '').replaceAll('-', ' ')
  const product = text(item.product_name) ?? text(item.product?.product_name) ?? category
  const country = text(location.osm_address_country_code)?.toUpperCase()
  const type = text(location.osm_type)?.toLowerCase()
  const unit: DealUnit = item.price_per === 'KILOGRAM' ? 'kg' : 'pc'
  const checked = checkDeal(
    {
      shop: text(location.osm_name)?.slice(0, 60),
      product: product?.slice(0, 120),
      price: item.price,
      oldPrice: typeof item.price_without_discount === 'number' && item.price_without_discount > Number(item.price) ? item.price_without_discount : null,
      unit,
      country,
      validFrom: item.date,
      validTo: addDays(item.date, HOLDS_DAYS),
      lon: location.osm_lon,
      lat: location.osm_lat,
      place: typeof location.osm_id === 'number' && (type === 'node' || type === 'way' || type === 'relation') ? `osm:${type}/${location.osm_id}` : null,
    },
    today,
  )
  return 'deal' in checked ? { ...checked.deal, sourceId: `op:${item.id}` } : null
}

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms))

/**
 * Asks Open Prices for the discounted prices seen lately around each centre, one request a second,
 * and keeps those it can. Only the place and the dates are sent; nothing about any visitor.
 */
export async function importOpenPrices(store: CommunityStore, now: () => number = Date.now, fetchImpl?: FetchLike, gapMs = 1000): Promise<number> {
  const upstream = createUpstream([ORIGIN], AbortSignal.timeout(5 * 60_000), fetchImpl)
  const today = todayIn(now())
  let taken = 0
  for (const [n, centre] of CENTRES.entries()) {
    if (n > 0) await pause(gapMs)
    const query = new URLSearchParams({
      lat: String(centre.lat),
      lon: String(centre.lon),
      radius_km: String(RADIUS_KM),
      price_is_discounted: 'true',
      date__gte: addDays(today, -SEEN_DAYS),
      order_by: '-date',
      size: '100',
    })
    try {
      const body = await upstream.json<{ items?: OpenPrice[] }>(`${ORIGIN}/api/v1/prices?${query}`, { timeoutMs: 20_000 })
      const deals = (body.items ?? []).map((item) => fromOpenPrice(item, today)).filter((deal) => deal !== null)
      taken += store.deals.upsertImported(deals)
    } catch (err) {
      console.warn('[pwh] Open Prices import:', err instanceof Error ? err.message : err)
    }
  }
  return taken
}

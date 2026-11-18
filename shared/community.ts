/**
 * What visitors add to the map themselves (shop deals and reviews of places), shared by
 * the server that keeps it and the client that checks a form before sending it. No DOM or Node
 * here: both sides run the same rules, so a form never passes in the browser and fails on the server.
 */
import { AOI_BBOX, BALTIC_BBOX, inBBox } from './region'
import { DIRECTION_MARKS } from './room'

export const LIMITS = {
  shop: { min: 2, max: 60 },
  product: { min: 2, max: 120 },
  link: 300,
  nick: { min: 2, max: 24 },
  reviewText: 1000,
  /** EUR. */
  price: { min: 0.01, max: 100_000 },
  /** Reports from this many different addresses hide a deal or a review until the owner looks. */
  REPORTS_TO_HIDE: 3,
  DEALS_PER_DAY: 20,
  REVIEWS_PER_DAY: 30,
  REVIEWS_PER_PLACE_PER_ADDRESS: 3,
  /** A deal ends at most this many days from today: a shop's offers run for weeks, not seasons. */
  MAX_DEAL_DAYS: 62,
  /** And began at most this many days ago. */
  DEAL_FROM_BACK_DAYS: 31,
  /** Ended deals are kept this long before the sweep deletes them. */
  KEEP_EXPIRED_DAYS: 30,
} as const

export const UNITS = ['pc', 'kg', '100g', 'l', 'pack'] as const
export type DealUnit = (typeof UNITS)[number]
export const DEAL_COUNTRIES = ['LV', 'LT', 'EE'] as const
export type DealCountry = (typeof DEAL_COUNTRIES)[number]
export const DEAL_SORTS = ['discount', 'new', 'ending'] as const
export type DealSort = (typeof DEAL_SORTS)[number]
/** How many deals one page of a list holds, at most, and how far down a list may be paged. */
export const DEALS_PAGE = { size: 20, max: 50, offsetMax: 500 } as const

/** One deal as the API sends it. Prices are in EUR. */
export interface Deal {
  id: number
  shop: string
  product: string
  price: number
  oldPrice: number | null
  unit: DealUnit
  country: DealCountry
  validFrom: string
  validTo: string
  lon: number
  lat: number
  /** The place on the map it was added at, by placeKey(). */
  place: string | null
  link: string | null
  source: 'user' | 'openprices'
  /** Where an imported deal came from. */
  sourceUrl: string | null
  createdAt: number
  /** Added by the browser asking. */
  mine?: true
}

/** What a visitor sends. The price may be typed the Baltic way, "1,99". */
export interface DealInput {
  shop: string
  product: string
  price: string | number
  oldPrice?: string | number | null
  unit: string
  country: string
  validFrom: string
  validTo: string
  lon: number
  lat: number
  place?: string | null
  link?: string | null
}

export interface DealsResponse {
  deals: Deal[]
  total: number
}

/** A place on the map that deals and reviews can be tied to. */
export interface PlaceRef {
  key: string
  name: string
  lon: number
  lat: number
}

export type CommunityRefusal = 'bad_request' | 'too_long' | 'too_many' | 'too_fast' | 'duplicate' | 'full' | 'unavailable' | 'own'

/** Control characters (C0, DEL, C1); the newline is let through only where it is asked for. */
// oxlint-disable-next-line no-control-regex -- finding them is the point
const CONTROLS = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/g

/**
 * Text as it is kept: one Unicode form, without control characters or the marks that reorder text
 * on screen, with runs of spaces made one. Newlines survive only in `multiline` text (a review),
 * at most one empty line in a row. Null when it is not a string or is longer than `max` once
 * cleaned; an empty string is the caller's to refuse or allow.
 */
export function cleanText(value: unknown, max: number, multiline = false): string | null {
  if (typeof value !== 'string') return null
  let text = value.normalize('NFC').replace(DIRECTION_MARKS, '').replace(/\r\n?/g, '\n').replace(CONTROLS, ' ')
  text = multiline
    ? text
        .split('\n')
        .map((line) => line.replace(/\s+/g, ' ').trim())
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
    : text.replace(/\s+/g, ' ').trim()
  return text.length > max ? null : text
}

/** A name to sign a review with: letters, digits, spaces and . _ - only, so it cannot pass for a link or a markup. */
export function cleanNick(value: unknown): string | null {
  const nick = cleanText(value, LIMITS.nick.max)
  return nick && /^[\p{L}\p{N} _.-]{2,24}$/u.test(nick) ? nick : null
}

/** A link to the offer: https only, with no name or password in it. */
export function cleanLink(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > LIMITS.link) return null
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null
  return url.href.length <= LIMITS.link ? url.href : null
}

/** Lower case and without diacritics, so "sokolade" finds "Šokolāde". The same as src/lib/search.ts, which shared code cannot import. */
export function fold(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
}

/**
 * The key a place is known by. A Wikidata landmark by its Q-id, a place OpenStreetMap answered
 * for by its element (a URL or "node/123"), and a name on the map, whose tiles carry no id, by
 * the name and where it stands to about ten metres.
 */
export function placeKey(ref: { wikidata?: string | null; osm?: string | null; name: string; lon: number; lat: number }): string {
  if (ref.wikidata && /^Q\d{1,12}$/.test(ref.wikidata)) return `wd:${ref.wikidata}`
  const osm = ref.osm?.match(/(node|way|relation)\/(\d{1,15})\/?$/)
  if (osm) return `osm:${osm[1]}/${osm[2]}`
  const name =
    fold(ref.name)
      .replace(/[^\p{L}\p{N} '.-]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60)
      .trim() || '-'
  return `pt:${name}@${ref.lat.toFixed(4)},${ref.lon.toFixed(4)}`
}

const PLACE_KEY = /^(wd:Q\d{1,12}|osm:(node|way|relation)\/\d{1,15}|pt:[\p{L}\p{N} '.-]{1,60}@-?\d{1,2}\.\d{4},-?\d{1,3}\.\d{4})$/u

export const isPlaceKey = (value: unknown): value is string => typeof value === 'string' && PLACE_KEY.test(value)

const RIGA_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Riga', year: 'numeric', month: '2-digit', day: '2-digit' })

/** Today as YYYY-MM-DD in Rīga. Tallinn and Vilnius turn the day within the same hour, close enough for when a deal runs. */
export function todayIn(now: number): string {
  return RIGA_DAY.format(now)
}

/** A YYYY-MM-DD date that really is one: no 31 February. */
export function isDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const at = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === value
}

/** The date this many days on (or back, when negative). */
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)
}

/** A price as typed, "1,99", "1.99" or 1.99, in cents; null when it is no price or out of bounds. */
export function parsePrice(value: unknown): number | null {
  let cents: number
  if (typeof value === 'number') cents = Math.round(value * 100)
  else if (typeof value === 'string' && /^\d{1,6}([.,]\d{1,2})?$/.test(value.trim())) cents = Math.round(Number(value.trim().replace(',', '.')) * 100)
  else return null
  return Number.isFinite(cents) && cents >= LIMITS.price.min * 100 && cents <= LIMITS.price.max * 100 ? cents : null
}

/** Which of the three countries a point most likely lies in, for a form's first guess. A guess: the borders are not straight. */
export function guessCountry(lon: number, lat: number): DealCountry {
  if (lat > 57.85 - Math.max(0, lon - 25.5) * 0.25) return 'EE'
  if (lat < 56.38 - Math.max(0, lon - 24.5) * 0.3) return 'LT'
  return 'LV'
}

/** A deal ready to keep: its texts cleaned and its price in cents. */
export interface CleanDeal {
  shop: string
  product: string
  priceCents: number
  oldCents: number | null
  unit: DealUnit
  country: DealCountry
  validFrom: string
  validTo: string
  lon: number
  lat: number
  place: string | null
  link: string | null
}

export type DealCheck = { deal: CleanDeal } | { refused: CommunityRefusal; field: keyof DealInput }

const isOneOf = <T extends string>(list: readonly T[], value: unknown): value is T => (list as readonly unknown[]).includes(value)

/** Whether a deal may be added today: the checks the form runs as it is filled in and the server runs again. */
export function checkDeal(input: unknown, today: string): DealCheck {
  if (!input || typeof input !== 'object') return { refused: 'bad_request', field: 'product' }
  const raw = input as Partial<Record<keyof DealInput, unknown>>
  const text = (field: 'shop' | 'product') => {
    const value = cleanText(raw[field], LIMITS[field].max)
    if (value === null) return { refused: typeof raw[field] === 'string' ? ('too_long' as const) : ('bad_request' as const), field }
    return value.length < LIMITS[field].min ? { refused: 'bad_request' as const, field } : value
  }
  const shop = text('shop')
  if (typeof shop !== 'string') return shop
  const product = text('product')
  if (typeof product !== 'string') return product
  const priceCents = parsePrice(raw.price)
  if (priceCents === null) return { refused: 'bad_request', field: 'price' }
  let oldCents: number | null = null
  if (raw.oldPrice !== undefined && raw.oldPrice !== null && raw.oldPrice !== '') {
    oldCents = parsePrice(raw.oldPrice)
    if (oldCents === null || oldCents <= priceCents) return { refused: 'bad_request', field: 'oldPrice' }
  }
  if (!isOneOf(UNITS, raw.unit)) return { refused: 'bad_request', field: 'unit' }
  if (!isOneOf(DEAL_COUNTRIES, raw.country)) return { refused: 'bad_request', field: 'country' }
  const { lon, lat } = raw
  if (typeof lon !== 'number' || typeof lat !== 'number' || !Number.isFinite(lon) || !Number.isFinite(lat) || !inBBox(lon, lat, BALTIC_BBOX)) {
    return { refused: 'bad_request', field: 'lon' }
  }
  const { validFrom, validTo } = raw
  if (!isDate(validFrom) || validFrom < addDays(today, -LIMITS.DEAL_FROM_BACK_DAYS)) return { refused: 'bad_request', field: 'validFrom' }
  if (!isDate(validTo) || validTo < validFrom || validTo < today || validTo > addDays(today, LIMITS.MAX_DEAL_DAYS)) {
    return { refused: 'bad_request', field: 'validTo' }
  }
  let place: string | null = null
  if (raw.place !== undefined && raw.place !== null && raw.place !== '') {
    if (!isPlaceKey(raw.place)) return { refused: 'bad_request', field: 'place' }
    place = raw.place
  }
  let link: string | null = null
  if (raw.link !== undefined && raw.link !== null && raw.link !== '') {
    link = cleanLink(raw.link)
    if (!link) return { refused: 'bad_request', field: 'link' }
  }
  return { deal: { shop, product, priceCents, oldCents, unit: raw.unit, country: raw.country, validFrom, validTo, lon, lat, place, link } }
}

/** One review as the API sends it. */
export interface Review {
  id: number
  nick: string
  stars: number
  text: string
  createdAt: number
  updatedAt: number
  /** Written from the browser asking. */
  mine?: true
  /** Hidden after reports: sent only to the one who wrote it, so they know why nobody else sees it. */
  hidden?: true
}

export interface ReviewSummary {
  count: number
  /** To one decimal; null with no reviews. */
  average: number | null
  /** How many gave one star, two, ... five. */
  stars: [number, number, number, number, number]
}

export interface ReviewsResponse {
  /** The key the reviews are kept under, which may be another key for the same venue. */
  place: string
  summary: ReviewSummary
  reviews: Review[]
  mine: Review | null
  more: boolean
}

/** A place visitors have rated, as the menu's list of places shows it. */
export interface RatedPlace extends PlaceRef {
  count: number
  /** To one decimal. */
  average: number
  /** When its newest review was written or changed. */
  lastAt: number
}

export interface RatedPlacesResponse {
  places: RatedPlace[]
  total: number
}

/** How many places one page of the rated list holds. */
export const RATED_PAGE = 20

/** What a visitor sends to write or change their review. */
export interface ReviewInput {
  place: PlaceRef
  stars: number
  nick: string
  text: string
}

/** How many reviews one page of a place's list holds. */
export const REVIEWS_PAGE = 20

/**
 * What OpenStreetMap calls an area or a street rather than a venue: a country, a town, a road. Nobody
 * rates a county, and a review there would only be a place to argue.
 */
const NOT_REVIEWED = new Set([
  'country',
  'state',
  'region',
  'county',
  'municipality',
  'state_district',
  'city',
  'town',
  'village',
  'hamlet',
  'suburb',
  'city_district',
  'neighbourhood',
  'quarter',
  'island',
  'continent',
  'postcode',
  'administrative',
  'province',
  'district',
  'borough',
  'locality',
  'isolated_dwelling',
  'city_block',
  // Streets, which Nominatim names by the kind of way when it gives no address type.
  'road',
  'street',
  'motorway',
  'trunk',
  'primary',
  'secondary',
  'tertiary',
  'unclassified',
  'residential',
  'living_street',
  'service',
  'pedestrian',
  'footway',
  'path',
  'cycleway',
  'steps',
  'track',
  'house_number',
  'place',
  // Homes, where a review would be about the people living there.
  'building',
  'house',
  'detached',
  'semidetached_house',
  'terrace',
  'apartments',
  'bungalow',
  'farm',
  'dormitory',
  'houseboat',
])

export const isReviewableKind = (kind: string): boolean => !NOT_REVIEWED.has(kind)

/** A place's name as it is compared with another's: folded, single-spaced. */
export const placeName = (name: string): string => fold(name).replace(/\s+/g, ' ').trim()

/** A place as a request names it, checked: a key we make, a name, and a spot inside the map's area. */
export function cleanPlace(value: unknown): PlaceRef | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Partial<Record<keyof PlaceRef, unknown>>
  const name = cleanText(raw.name, 120)
  const { lon, lat } = raw
  if (!isPlaceKey(raw.key) || !name || typeof lon !== 'number' || typeof lat !== 'number') return null
  if (!Number.isFinite(lon) || !Number.isFinite(lat) || !inBBox(lon, lat, AOI_BBOX)) return null
  return { key: raw.key, name, lon, lat }
}

export type ReviewField = 'stars' | 'nick' | 'text'
export type ReviewCheck = { review: { stars: number; nick: string; text: string } } | { refused: CommunityRefusal; field: ReviewField }

/** Whether a review may be kept: the checks the form runs as it is filled in and the server runs again. */
export function checkReview(input: { stars?: unknown; nick?: unknown; text?: unknown }): ReviewCheck {
  const { stars } = input
  if (typeof stars !== 'number' || !Number.isInteger(stars) || stars < 1 || stars > 5) return { refused: 'bad_request', field: 'stars' }
  const nick = cleanNick(input.nick)
  if (!nick) return { refused: 'bad_request', field: 'nick' }
  const raw = input.text ?? ''
  const text = cleanText(raw, LIMITS.reviewText, true)
  if (text === null) return { refused: typeof raw === 'string' ? 'too_long' : 'bad_request', field: 'text' }
  // A review is words about a place: a link in one is nearly always an advert.
  if (/https?:\/\/|www\./i.test(text)) return { refused: 'bad_request', field: 'text' }
  return { review: { stars, nick, text } }
}

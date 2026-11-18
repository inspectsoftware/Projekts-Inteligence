import { DEAL_COUNTRIES, type CommunityRefusal, type Deal, type DealCountry, type DealInput, type DealSort, type DealUnit, type DealsResponse, type PlaceRef, type RatedPlacesResponse, type Review, type ReviewInput, type ReviewSummary, type ReviewsResponse } from '../../shared/community'
import type { FeatureCollection } from 'geojson'
import type { BBox } from '../../shared/region'
import { locale, t } from '../i18n'
import { roomFetch } from './visitor'

/** What a deal list asks for. Empty fields are left out of the query. */
export interface DealsAsk {
  q?: string
  /** One country, several, or all of them ('all', or every one listed). */
  country?: DealCountry | 'all' | readonly DealCountry[]
  bbox?: BBox | null
  place?: string
  sort?: DealSort
  offset?: number
}

/** Four corners to five places: about a metre, and the same string for the same view. */
const corner = (value: number) => String(Math.round(value * 1e5) / 1e5)

export function bboxParam(bbox: BBox): string {
  return bbox.map(corner).join(',')
}

/** The query string of a deal list, without the "?". */
export function dealsQuery(ask: DealsAsk): string {
  const params = new URLSearchParams()
  if (ask.q?.trim()) params.set('q', ask.q.trim())
  const countries = ask.country === 'all' || ask.country === undefined ? [] : typeof ask.country === 'string' ? [ask.country] : ask.country
  if (countries.length > 0 && countries.length < DEAL_COUNTRIES.length) params.set('country', countries.join(','))
  if (ask.bbox) params.set('bbox', bboxParam(ask.bbox))
  if (ask.place) params.set('place', ask.place)
  if (ask.sort && ask.sort !== 'discount') params.set('sort', ask.sort)
  if (ask.offset) params.set('offset', String(ask.offset))
  return params.toString()
}

/** The map's bounds as [west, south, east, north], kept inside the world. */
export function boundsToBBox(bounds: { getWest(): number; getSouth(): number; getEast(): number; getNorth(): number }): BBox {
  return [Math.max(-180, bounds.getWest()), Math.max(-90, bounds.getSouth()), Math.min(180, bounds.getEast()), Math.min(90, bounds.getNorth())]
}

/** "1,99 €" as the reader's language writes euros. */
export function formatPrice(eur: number, at: string = locale): string {
  return new Intl.NumberFormat(at, { style: 'currency', currency: 'EUR' }).format(eur)
}

/** How much cheaper, in whole per cent; null when the old price is not known. */
export function discountPercent(price: number, oldPrice: number | null): number | null {
  return oldPrice && oldPrice > price ? Math.round(((oldPrice - price) / oldPrice) * 100) : null
}

/** "24.11." as the reader's language writes a day and month. */
export function formatDay(date: string, at: string = locale): string {
  return new Intl.DateTimeFormat(at, { day: '2-digit', month: '2-digit', timeZone: 'UTC' }).format(Date.parse(`${date}T00:00:00Z`))
}

export class CommunityError extends Error {
  readonly refused: CommunityRefusal | 'closed' | 'not_found' | 'forbidden'
  constructor(refused: CommunityError['refused']) {
    super(refused)
    this.refused = refused
  }
}

async function answer<T>(res: Response): Promise<T> {
  if (res.ok) return (res.status === 204 ? undefined : await res.json()) as T
  const body = (await res.json().catch(() => null)) as { error?: CommunityError['refused'] } | null
  throw new CommunityError(body?.error ?? (res.status === 429 ? 'too_many' : 'unavailable'))
}

const JSON_BODY = { 'Content-Type': 'application/json' }

export function fetchDeals(ask: DealsAsk, signal?: AbortSignal): Promise<DealsResponse> {
  return roomFetch(`/api/deals?${dealsQuery(ask)}`, { signal }).then((res) => answer<DealsResponse>(res))
}

/**
 * Markers for the map: the same for everyone, so asked for without the visitor header and kept a
 * moment. `version` changes the address after a deal is added or removed, so the browser does not
 * answer from what it kept.
 */
export function fetchDealPoints(bbox: BBox, version = 0, signal?: AbortSignal): Promise<FeatureCollection> {
  return fetch(`/api/deals/points?bbox=${bboxParam(bbox)}${version ? `&v=${version}` : ''}`, { signal }).then((res) => answer<FeatureCollection>(res))
}

export function postDeal(input: DealInput): Promise<Deal> {
  return roomFetch('/api/deals', { method: 'POST', headers: JSON_BODY, body: JSON.stringify(input) })
    .then((res) => answer<{ deal: Deal }>(res))
    .then((body) => body.deal)
}

export function reportDeal(id: number): Promise<{ hidden: boolean }> {
  return roomFetch(`/api/deals/${id}/report`, { method: 'POST' }).then((res) => answer<{ hidden: boolean }>(res))
}

export function deleteDeal(id: number): Promise<void> {
  return roomFetch(`/api/deals/${id}`, { method: 'DELETE' }).then((res) => answer<void>(res))
}

/** How a unit reads after a price: "/ kg". */
export const UNIT_LABEL: Record<DealUnit, string> = {
  pc: t('pc'),
  kg: t('kg'),
  '100g': t('100 g'),
  l: t('l'),
  pack: t('pack'),
}

/** The query string that names a place to the reviews route. */
export function placeQuery(place: PlaceRef, before?: number): string {
  const params = new URLSearchParams({ key: place.key, name: place.name, lon: String(place.lon), lat: String(place.lat) })
  if (before) params.set('before', String(before))
  return params.toString()
}

/** "4,3" as the reader's language writes an average of stars. */
export function formatAverage(average: number, at: string = locale): string {
  return new Intl.NumberFormat(at, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(average)
}

/** Each star count's share of the largest, 0 to 1, for the bars under the average. */
export function starBars(stars: ReviewSummary['stars']): number[] {
  const most = Math.max(...stars)
  return stars.map((n) => (most ? n / most : 0))
}

export function fetchReviews(place: PlaceRef, before?: number, signal?: AbortSignal): Promise<ReviewsResponse> {
  return roomFetch(`/api/reviews?${placeQuery(place, before)}`, { signal }).then((res) => answer<ReviewsResponse>(res))
}

/** The places visitors have rated, the most reviewed first: the same for everyone, so asked for without the visitor header. */
export function fetchRatedPlaces(q: string, offset = 0, signal?: AbortSignal): Promise<RatedPlacesResponse> {
  const params = new URLSearchParams()
  if (q.trim()) params.set('q', q.trim())
  if (offset) params.set('offset', String(offset))
  return fetch(`/api/reviews/places?${params}`, { signal }).then((res) => answer<RatedPlacesResponse>(res))
}

export function putReview(input: ReviewInput): Promise<{ review: Review; summary: ReviewSummary }> {
  return roomFetch('/api/reviews', { method: 'PUT', headers: JSON_BODY, body: JSON.stringify(input) }).then((res) => answer<{ review: Review; summary: ReviewSummary }>(res))
}

export function reportReview(id: number): Promise<{ hidden: boolean }> {
  return roomFetch(`/api/reviews/${id}/report`, { method: 'POST' }).then((res) => answer<{ hidden: boolean }>(res))
}

export function deleteReview(id: number): Promise<void> {
  return roomFetch(`/api/reviews/${id}`, { method: 'DELETE' }).then((res) => answer<void>(res))
}

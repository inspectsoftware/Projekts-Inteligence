import { type Context, Hono, type MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { type CommunityRefusal, DEALS_PAGE, DEAL_COUNTRIES, DEAL_SORTS, type DealCountry, type DealSort, cleanPlace, isPlaceKey } from '../../shared/community'
import type { BBox } from '../../shared/region'
import { OPEN_PRICES_EVERY_MS, importOpenPrices } from '../community/openPrices'
import type { CommunityStore, DealQuery } from '../community/store'
import type { Owner } from './room'

export interface CommunityDeps {
  /** Opens the store the first time it is needed; rejects when it cannot be opened. */
  store: () => Promise<CommunityStore>
  /** The visitor id from the request's header, or null. */
  visitor: (c: Context) => string | null
  /** Who is adding: the limits on how much one address adds go by it. */
  address: (c: Context) => string
  /** Who is reporting: an address the caller cannot make up, since enough distinct ones hide someone else's deal. */
  reporter: (c: Context) => string
  owner: Owner
  /** A rate limit of a route's own, per minute. */
  limit: (perMinute: number) => MiddlewareHandler
  env: NodeJS.ProcessEnv
}

const STATUS: Record<CommunityRefusal, 400 | 403 | 409 | 413 | 429 | 503> = {
  bad_request: 400,
  too_long: 413,
  too_many: 429,
  too_fast: 429,
  duplicate: 409,
  full: 503,
  unavailable: 503,
  own: 403,
}

const on = (value: string | undefined) => /^(1|true|yes|on)$/i.test(value ?? '')

/** "w,s,e,n" as four numbers in order, or null. */
export function parseBBox(value: string | undefined): BBox | null {
  const parts = (value ?? '').split(',').map(Number)
  if (parts.length !== 4 || !parts.every(Number.isFinite)) return null
  const [w, s, e, n] = parts
  return w < e && s < n && w >= -180 && e <= 180 && s >= -90 && n <= 90 ? [w, s, e, n] : null
}

/** A query string as a deal search, or null when any of it is not what the routes take. */
function dealQuery(c: Context): DealQuery | null {
  const { q = '', country = '', bbox, place = '', sort = 'discount', offset = '0', limit = String(DEALS_PAGE.size) } = c.req.query()
  const query: DealQuery = { q: q.trim() || undefined }
  if (q.length > 80) return null
  if (country) {
    // One, or several with commas between: "LV,EE".
    const codes = country.split(',')
    if (codes.length > DEAL_COUNTRIES.length || !codes.every((code) => (DEAL_COUNTRIES as readonly string[]).includes(code))) return null
    query.country = codes as DealCountry[]
  }
  if (bbox !== undefined) {
    const box = parseBBox(bbox)
    if (!box) return null
    query.bbox = box
  }
  if (place) {
    if (!isPlaceKey(place)) return null
    query.place = place
  }
  if (!(DEAL_SORTS as readonly string[]).includes(sort)) return null
  query.sort = sort as DealSort
  const [from, size] = [Number(offset), Number(limit)]
  if (!Number.isInteger(from) || from < 0 || from > DEALS_PAGE.offsetMax || !Number.isInteger(size) || size < 1 || size > DEALS_PAGE.max) return null
  query.offset = from
  query.limit = size
  return query
}

/**
 * Deals and reviews that visitors add: read by anyone, added, reported and deleted by a browser that names
 * itself in the visitor header. COMMUNITY_DISABLED shuts it all without a deploy, as CHAT_DISABLED
 * does the chat; a store that cannot open (an old Node without node:sqlite) answers 503 and the
 * rest of the site goes on.
 */
export function communityRoutes(deps: CommunityDeps): Hono {
  const api = new Hono()
  if (on(deps.env.COMMUNITY_DISABLED)) {
    const closed = (c: Context) => c.json({ error: 'closed' }, 503)
    api.all('/deals', closed)
    api.all('/deals/*', closed)
    api.all('/reviews', closed)
    api.all('/reviews/*', closed)
    return api
  }

  let importedAt = -Infinity
  /** Open Prices, when switched on: fetched in the background on the first list asked for, then every six hours. */
  function maybeImport(store: CommunityStore): void {
    if (!on(deps.env.OPEN_PRICES_IMPORT) || Date.now() - importedAt < OPEN_PRICES_EVERY_MS) return
    importedAt = Date.now()
    void importOpenPrices(store).catch(() => undefined)
  }

  /** The store, or a 503 that says it is not there. */
  async function withStore(c: Context, run: (store: CommunityStore) => Response | Promise<Response>): Promise<Response> {
    c.header('Cache-Control', 'no-store')
    let store: CommunityStore
    try {
      store = await deps.store()
    } catch {
      return c.json({ error: 'unavailable' }, 503)
    }
    return run(store)
  }

  const small = bodyLimit({ maxSize: 4096, onError: (c) => c.json({ error: 'too_long' }, 413) })
  const isOwner = (visitor: string) => deps.owner.ids.has(visitor)
  const rowId = (c: Context) => {
    const id = Number(c.req.param('id'))
    return Number.isInteger(id) && id > 0 ? id : null
  }

  api.get('/deals', deps.limit(60), (c) =>
    withStore(c, (store) => {
      const query = dealQuery(c)
      if (!query) return c.json({ error: 'bad_request' }, 400)
      maybeImport(store)
      const visitor = deps.visitor(c)
      // Without the visitor header the list is the same for everyone, and can be kept a moment;
      // Vary keeps that shared copy from answering a visitor whose own deals carry a Delete button.
      c.header('Vary', 'X-Visitor')
      if (!visitor) c.header('Cache-Control', 'public, max-age=30')
      return c.json(store.deals.search(query, visitor))
    }),
  )

  api.get('/deals/points', deps.limit(60), (c) =>
    withStore(c, (store) => {
      const bbox = parseBBox(c.req.query('bbox'))
      if (!bbox) return c.json({ error: 'bad_request' }, 400)
      maybeImport(store)
      c.header('Cache-Control', 'public, max-age=30')
      return c.json(store.deals.points(bbox))
    }),
  )

  api.post('/deals', deps.limit(6), small, (c) =>
    withStore(c, async (store) => {
      const visitor = deps.visitor(c)
      const body: unknown = await c.req.json().catch(() => null)
      if (!visitor || !body) return c.json({ error: 'bad_request' }, 400)
      const result = store.deals.add(body, visitor, deps.address(c))
      if ('refused' in result) return c.json({ error: result.refused }, STATUS[result.refused])
      return c.json(result, 201)
    }),
  )

  api.post('/deals/:id/report', deps.limit(20), small, (c) =>
    withStore(c, (store) => {
      const visitor = deps.visitor(c)
      const id = rowId(c)
      if (!visitor || !id) return c.json({ error: 'bad_request' }, 400)
      const result = store.deals.report(id, visitor, deps.reporter(c), isOwner(visitor))
      if (!result) return c.json({ error: 'not_found' }, 404)
      if ('refused' in result) return c.json({ error: result.refused }, STATUS[result.refused])
      return c.json(result)
    }),
  )

  api.delete('/deals/:id', deps.limit(20), (c) =>
    withStore(c, (store) => {
      const visitor = deps.visitor(c)
      const id = rowId(c)
      if (!visitor || !id) return c.json({ error: 'bad_request' }, 400)
      const result = store.deals.remove(id, visitor, isOwner(visitor))
      if (result === 'not_found') return c.json({ error: 'not_found' }, 404)
      if (result === 'forbidden') return c.json({ error: 'forbidden' }, 403)
      return c.body(null, 204)
    }),
  )

  // Reviews: a place is named by the key, name and spot the card has, so the server can find the
  // same venue under another key. Never kept by a cache: each visitor sees their own review in it.
  api.get('/reviews', deps.limit(60), (c) =>
    withStore(c, (store) => {
      const { key, name, lon, lat, before = '0' } = c.req.query()
      const place = cleanPlace({ key, name, lon: Number(lon), lat: Number(lat) })
      const from = Number(before)
      if (!place || !Number.isInteger(from) || from < 0) return c.json({ error: 'bad_request' }, 400)
      return c.json(store.reviews.get(place, deps.visitor(c), from || undefined))
    }),
  )

  // The places visitors have rated, for the menu's Places: the same for everyone, so kept a moment.
  api.get('/reviews/places', deps.limit(60), (c) =>
    withStore(c, (store) => {
      const { q = '', offset = '0' } = c.req.query()
      const from = Number(offset)
      if (q.length > 80 || !Number.isInteger(from) || from < 0 || from > DEALS_PAGE.offsetMax) return c.json({ error: 'bad_request' }, 400)
      c.header('Cache-Control', 'public, max-age=30')
      return c.json(store.reviews.places(q.trim() || undefined, from))
    }),
  )

  api.put('/reviews', deps.limit(10), small, (c) =>
    withStore(c, async (store) => {
      const visitor = deps.visitor(c)
      const body: unknown = await c.req.json().catch(() => null)
      if (!visitor || !body) return c.json({ error: 'bad_request' }, 400)
      const result = store.reviews.put(body, visitor, deps.address(c))
      if ('refused' in result) return c.json({ error: result.refused }, STATUS[result.refused])
      return c.json(result)
    }),
  )

  api.post('/reviews/:id/report', deps.limit(20), small, (c) =>
    withStore(c, (store) => {
      const visitor = deps.visitor(c)
      const id = rowId(c)
      if (!visitor || !id) return c.json({ error: 'bad_request' }, 400)
      const result = store.reviews.report(id, visitor, deps.reporter(c), isOwner(visitor))
      if (!result) return c.json({ error: 'not_found' }, 404)
      if ('refused' in result) return c.json({ error: result.refused }, STATUS[result.refused])
      return c.json(result)
    }),
  )

  api.delete('/reviews/:id', deps.limit(20), (c) =>
    withStore(c, (store) => {
      const visitor = deps.visitor(c)
      const id = rowId(c)
      if (!visitor || !id) return c.json({ error: 'bad_request' }, 400)
      const result = store.reviews.remove(id, visitor, isOwner(visitor))
      if (result === 'not_found') return c.json({ error: 'not_found' }, 404)
      if (result === 'forbidden') return c.json({ error: 'forbidden' }, 403)
      return c.body(null, 204)
    }),
  )

  return api
}

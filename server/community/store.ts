import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite'
import type { FeatureCollection, Point } from 'geojson'
import {
  type CleanDeal,
  type CommunityRefusal,
  DEALS_PAGE,
  type Deal,
  type DealCountry,
  type DealSort,
  type DealUnit,
  type DealsResponse,
  LIMITS,
  type PlaceRef,
  RATED_PAGE,
  type RatedPlacesResponse,
  REVIEWS_PAGE,
  type Review,
  type ReviewSummary,
  type ReviewsResponse,
  addDays,
  checkDeal,
  checkReview,
  cleanPlace,
  fold,
  placeName,
  todayIn,
} from '../../shared/community'
import type { BBox } from '../../shared/region'

const HOUR = 3600_000
const DAY = 24 * HOUR
/** Past this many running deals nothing more is taken: a flood fills a cap, not the disk. */
const MAX_ACTIVE_DEALS = 50_000
const MAX_REVIEWS = 100_000
const MAX_POINTS = 3000
const REPORTS_KEEP_MS = 90 * DAY
/** Two names for one venue (a map label, OpenStreetMap, Wikidata) are taken as one place this close together. */
const SAME_PLACE_M = 75

export interface DealQuery {
  q?: string
  /** One country, or several (any of them). */
  country?: DealCountry | readonly DealCountry[]
  bbox?: BBox
  place?: string
  sort?: DealSort
  limit?: number
  offset?: number
}

/** A deal from Open Prices, already in our terms. `sourceId` is its id there. */
export interface ImportedDeal extends CleanDeal {
  sourceId: string
}

/** Properties of one marker: the deals at one shop's door. `items` is JSON: up to five { product, price, oldPrice, unit }. */
export interface DealPointProps {
  shop: string
  count: number
  /** Largest discount there, whole per cent; 0 when no deal says its old price. */
  best: number
  items: string
  place: string
}

export interface CommunityStore {
  /** A fingerprint of a visitor id or an address, salted: the same for good, and no way back to what it was made from. */
  hash(value: string): string
  deals: {
    /** `visitor` and `address` are as the request carried them; only their hashes are kept. */
    add(input: unknown, visitor: string, address: string): { deal: Deal } | { refused: CommunityRefusal }
    search(query: DealQuery, visitor?: string | null): DealsResponse
    points(bbox: BBox): FeatureCollection<Point, DealPointProps>
    /** Any deal by id, running or not, or null. */
    get(id: number): Deal | null
    report(id: number, visitor: string, address: string, isOwner: boolean): { hidden: boolean } | { refused: 'own' } | null
    remove(id: number, visitor: string, isOwner: boolean): 'removed' | 'forbidden' | 'not_found'
    /** Adds or refreshes imported deals by their source id; returns how many were taken. */
    upsertImported(deals: readonly ImportedDeal[]): number
  }
  reviews: {
    /** A place's reviews, newest first, `before` an id for the page after; `place` is checked by the caller. */
    get(place: PlaceRef, visitor: string | null, before?: number): ReviewsResponse
    /** Writes the visitor's review of the place, or changes the one they wrote. */
    put(input: unknown, visitor: string, address: string): { review: Review; summary: ReviewSummary } | { refused: CommunityRefusal }
    report(id: number, visitor: string, address: string, isOwner: boolean): { hidden: boolean } | { refused: 'own' } | null
    remove(id: number, visitor: string, isOwner: boolean): 'removed' | 'forbidden' | 'not_found'
    /** The places with reviews anyone can see, the most reviewed first, `q` a part of the name. */
    places(q?: string, offset?: number): RatedPlacesResponse
  }
  close(): void
}

const V1 = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE deals (
  id INTEGER PRIMARY KEY,
  created_at INT NOT NULL,
  author TEXT NOT NULL,
  address TEXT NOT NULL,
  shop TEXT NOT NULL,
  product TEXT NOT NULL,
  price_cents INT NOT NULL,
  old_cents INT NULL,
  unit TEXT NOT NULL,
  country TEXT NOT NULL,
  valid_from TEXT NOT NULL,
  valid_to TEXT NOT NULL,
  lon REAL NOT NULL,
  lat REAL NOT NULL,
  place_key TEXT NULL,
  link TEXT NULL,
  source TEXT NOT NULL DEFAULT 'user',
  source_id TEXT NULL UNIQUE,
  reports INT NOT NULL DEFAULT 0,
  hidden INT NOT NULL DEFAULT 0
);
CREATE INDEX deals_valid_to ON deals (valid_to);
CREATE INDEX deals_address ON deals (address, created_at);
CREATE INDEX deals_place ON deals (place_key);
CREATE INDEX deals_position ON deals (lat, lon);
CREATE VIRTUAL TABLE deals_fts USING fts5(product, shop, content='deals', content_rowid='id', tokenize="unicode61 remove_diacritics 2");
CREATE TRIGGER deals_ai AFTER INSERT ON deals BEGIN
  INSERT INTO deals_fts (rowid, product, shop) VALUES (new.id, new.product, new.shop);
END;
CREATE TRIGGER deals_ad AFTER DELETE ON deals BEGIN
  INSERT INTO deals_fts (deals_fts, rowid, product, shop) VALUES ('delete', old.id, old.product, old.shop);
END;
CREATE TRIGGER deals_au AFTER UPDATE OF product, shop ON deals BEGIN
  INSERT INTO deals_fts (deals_fts, rowid, product, shop) VALUES ('delete', old.id, old.product, old.shop);
  INSERT INTO deals_fts (rowid, product, shop) VALUES (new.id, new.product, new.shop);
END;
CREATE TABLE places (key TEXT PRIMARY KEY, name TEXT NOT NULL, name_fold TEXT NOT NULL, lon REAL NOT NULL, lat REAL NOT NULL, created_at INT NOT NULL);
CREATE INDEX places_name ON places (name_fold);
CREATE TABLE reviews (
  id INTEGER PRIMARY KEY,
  place_key TEXT NOT NULL REFERENCES places (key),
  author TEXT NOT NULL,
  address TEXT NOT NULL,
  nick TEXT NOT NULL,
  stars INT NOT NULL CHECK (stars BETWEEN 1 AND 5),
  text TEXT NOT NULL,
  created_at INT NOT NULL,
  updated_at INT NOT NULL,
  reports INT NOT NULL DEFAULT 0,
  hidden INT NOT NULL DEFAULT 0,
  UNIQUE (place_key, author)
);
CREATE INDEX reviews_place ON reviews (place_key, hidden, id);
CREATE INDEX reviews_address ON reviews (address, created_at);
CREATE TABLE reports (kind TEXT NOT NULL, target INT NOT NULL, author TEXT NOT NULL, address TEXT NOT NULL, at INT NOT NULL, PRIMARY KEY (kind, target, author));
`

/**
 * A hidden review its author takes back keeps its row, emptied and marked withdrawn: deleting it
 * outright would let the same words come back as a fresh review with no reports against them.
 */
const V2 = 'ALTER TABLE reviews ADD COLUMN withdrawn INT NOT NULL DEFAULT 0;'

const MIGRATIONS = [V1, V2]

const ACTIVE = 'hidden = 0 AND valid_from <= :today AND valid_to >= :today'
const DISCOUNT = 'CASE WHEN old_cents IS NULL THEN NULL ELSE (old_cents - price_cents) * 1.0 / old_cents END'
const ORDER: Record<DealSort, string> = {
  discount: `${DISCOUNT} DESC NULLS LAST, id DESC`,
  new: 'created_at DESC, id DESC',
  ending: 'valid_to ASC, id DESC',
}

type Row = Record<string, unknown>

/** The words of a search, each as a quoted prefix: nothing typed is ever read as search syntax. */
export function ftsQuery(q: string): string | null {
  const words = (q.match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 8)
  return words.length ? words.map((word) => `"${word}"*`).join(' ') : null
}

/** Metres between two points, near enough for "the same venue". */
function metres(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const rad = Math.PI / 180
  const a = Math.sin(((lat2 - lat1) * rad) / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lon2 - lon1) * rad) / 2) ** 2
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(a)))
}

/**
 * Deals and reviews that visitors add, in one SQLite file. Neither a
 * visitor's address nor the id their browser made up is kept: only salted fingerprints of them,
 * enough to cap how much one address adds and to tell a visitor's own deals from others'.
 * Every call is synchronous: node:sqlite is, and these queries take microseconds.
 */
export function openCommunityStore(file: string, now: () => number = Date.now, random: (size: number) => Buffer = randomBytes, salt?: string): CommunityStore {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(file)
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA busy_timeout = 2000; PRAGMA foreign_keys = ON')
  db.function('fold', { deterministic: true }, (value) => fold(String(value ?? '')))

  const version = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
  for (let next = version; next < MIGRATIONS.length; next++) {
    db.exec('BEGIN')
    try {
      db.exec(MIGRATIONS[next])
      db.exec(`PRAGMA user_version = ${next + 1}`)
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  }

  // The salt is made once and kept with the data, unless COMMUNITY_SALT names one, so the
  // fingerprints still match when the file is moved to a new host.
  let pepper = salt
  if (!pepper) {
    const kept = db.prepare("SELECT value FROM meta WHERE key = 'salt'").get()?.value
    pepper = typeof kept === 'string' ? kept : random(32).toString('hex')
    if (typeof kept !== 'string') db.prepare("INSERT INTO meta (key, value) VALUES ('salt', ?)").run(pepper)
  }
  const hash = (value: string) => createHash('sha256').update(`${pepper}|${value}`).digest('hex').slice(0, 32)

  // Statements are prepared once each; a search's shape (which filters it has) picks its own.
  const statements = new Map<string, StatementSync>()
  const sql = (text: string) => {
    let statement = statements.get(text)
    if (!statement) statements.set(text, (statement = db.prepare(text)))
    return statement
  }

  const today = () => todayIn(now())

  const toDeal = (row: Row, author?: string | null): Deal => {
    const sourceId = row.source_id as string | null
    const deal: Deal = {
      id: Number(row.id),
      shop: String(row.shop),
      product: String(row.product),
      price: Number(row.price_cents) / 100,
      oldPrice: row.old_cents === null ? null : Number(row.old_cents) / 100,
      unit: row.unit as DealUnit,
      country: row.country as DealCountry,
      validFrom: String(row.valid_from),
      validTo: String(row.valid_to),
      lon: Number(row.lon),
      lat: Number(row.lat),
      place: (row.place_key as string | null) ?? null,
      link: (row.link as string | null) ?? null,
      source: row.source === 'openprices' ? 'openprices' : 'user',
      sourceUrl: sourceId?.startsWith('op:') ? `https://prices.openfoodfacts.org/prices/${sourceId.slice(3)}` : null,
      createdAt: Number(row.created_at),
    }
    if (author && row.author === author) deal.mine = true
    return deal
  }

  let sweptAt = -Infinity
  /** Old deals and reports go, at most once an hour, on the back of a write. */
  function sweep(): void {
    const at = now()
    if (at - sweptAt < HOUR) return
    sweptAt = at
    sql('DELETE FROM deals WHERE valid_to < ?').run(addDays(todayIn(at), -LIMITS.KEEP_EXPIRED_DAYS))
    sql('DELETE FROM reports WHERE at < ?').run(at - REPORTS_KEEP_MS)
    sql('DELETE FROM places WHERE created_at < ? AND NOT EXISTS (SELECT 1 FROM reviews WHERE reviews.place_key = places.key)').run(at - DAY)
  }

  function where(query: DealQuery): { clause: string; params: Record<string, SQLInputValue> } {
    const parts = [ACTIVE]
    const params: Record<string, SQLInputValue> = { today: today() }
    const match = query.q ? ftsQuery(query.q) : null
    if (match) {
      parts.push('id IN (SELECT rowid FROM deals_fts WHERE deals_fts MATCH :match)')
      params.match = match
    }
    const countries = typeof query.country === 'string' ? [query.country] : (query.country ?? [])
    if (countries.length > 0) {
      parts.push(`country IN (${countries.map((_, index) => `:country${index}`).join(', ')})`)
      countries.forEach((country, index) => (params[`country${index}`] = country))
    }
    if (query.place) {
      parts.push('place_key = :place')
      params.place = query.place
    }
    if (query.bbox) {
      parts.push('lon BETWEEN :w AND :e AND lat BETWEEN :s AND :n')
      ;[params.w, params.s, params.e, params.n] = query.bbox
    }
    return { clause: parts.join(' AND '), params }
  }

  const getRow = (id: number) => sql('SELECT * FROM deals WHERE id = ?').get(id) as Row | undefined

  const toReview = (row: Row, author?: string | null): Review => {
    const review: Review = {
      id: Number(row.id),
      nick: String(row.nick),
      stars: Number(row.stars),
      text: String(row.text),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }
    if (author && row.author === author) review.mine = true
    if (row.hidden === 1) review.hidden = true
    return review
  }

  /**
   * The key a venue's reviews are kept under. A map label, OpenStreetMap and Wikidata each name
   * the same café their own way, so a key we have not seen goes to a place of the same name close
   * by, if there is one: its reviews stay together whichever way the reader clicked on it.
   */
  function resolvePlace(place: PlaceRef): string | null {
    if (sql('SELECT 1 FROM places WHERE key = ?').get(place.key)) return place.key
    const dLat = SAME_PLACE_M / 111_320
    const dLon = dLat / Math.max(0.01, Math.cos((place.lat * Math.PI) / 180))
    const near = sql('SELECT key, lon, lat FROM places WHERE name_fold = ? AND lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?').all(
      placeName(place.name),
      place.lat - dLat,
      place.lat + dLat,
      place.lon - dLon,
      place.lon + dLon,
    )
    let best: { key: string; m: number } | null = null
    for (const row of near) {
      const m = metres(place.lon, place.lat, Number(row.lon), Number(row.lat))
      if (m <= SAME_PLACE_M && (!best || m < best.m)) best = { key: String(row.key), m }
    }
    return best?.key ?? null
  }

  function summaryOf(key: string): ReviewSummary {
    const stars: ReviewSummary['stars'] = [0, 0, 0, 0, 0]
    for (const row of sql('SELECT stars, COUNT(*) AS n FROM reviews WHERE place_key = ? AND hidden = 0 GROUP BY stars').all(key)) {
      stars[Number(row.stars) - 1] = Number(row.n)
    }
    const count = stars.reduce((sum, n) => sum + n, 0)
    const total = stars.reduce((sum, n, i) => sum + n * (i + 1), 0)
    return { count, average: count ? Math.round((total / count) * 10) / 10 : null, stars }
  }

  const getReview = (id: number) => sql('SELECT * FROM reviews WHERE id = ?').get(id) as Row | undefined

  /** Reports are counted by address, not by browser: a browser id is free to make up, an address is not. */
  function report(kind: 'deal' | 'review', id: number, row: Row, visitor: string, address: string, isOwner: boolean): { hidden: boolean } | { refused: 'own' } {
    const author = hash(visitor)
    if (row.author === author && !isOwner) return { refused: 'own' }
    sweep()
    sql('INSERT OR IGNORE INTO reports (kind, target, author, address, at) VALUES (?, ?, ?, ?, ?)').run(kind, id, author, hash(address), now())
    const from = Number(sql('SELECT COUNT(DISTINCT address) AS n FROM reports WHERE kind = ? AND target = ?').get(kind, id)?.n)
    const hidden = isOwner || from >= LIMITS.REPORTS_TO_HIDE || row.hidden === 1
    sql(`UPDATE ${kind === 'deal' ? 'deals' : 'reviews'} SET reports = ?, hidden = ? WHERE id = ?`).run(from, hidden ? 1 : 0, id)
    return { hidden }
  }

  return {
    hash,
    deals: {
      add(input, visitor, address) {
        const checked = checkDeal(input, today())
        if ('refused' in checked) return { refused: checked.refused }
        const deal = checked.deal
        sweep()
        const at = now()
        const [author, from] = [hash(visitor), hash(address)]
        const recent = Number(sql('SELECT COUNT(*) AS n FROM deals WHERE address = ? AND created_at > ?').get(from, at - DAY)?.n)
        if (recent >= LIMITS.DEALS_PER_DAY) return { refused: 'too_many' }
        const twin = sql('SELECT 1 FROM deals WHERE author = ? AND price_cents = ? AND valid_to = ? AND fold(product) = ? AND fold(shop) = ? LIMIT 1').get(
          author,
          deal.priceCents,
          deal.validTo,
          fold(deal.product),
          fold(deal.shop),
        )
        if (twin) return { refused: 'duplicate' }
        // Every stored visitor deal counts, future-dated and hidden ones too, or those would get round the cap.
        const stored = Number(sql("SELECT COUNT(*) AS n FROM deals WHERE source = 'user'").get()?.n)
        if (stored >= MAX_ACTIVE_DEALS) return { refused: 'full' }
        const { lastInsertRowid } = sql(
          `INSERT INTO deals (created_at, author, address, shop, product, price_cents, old_cents, unit, country, valid_from, valid_to, lon, lat, place_key, link)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(at, author, from, deal.shop, deal.product, deal.priceCents, deal.oldCents, deal.unit, deal.country, deal.validFrom, deal.validTo, deal.lon, deal.lat, deal.place, deal.link)
        return { deal: toDeal(getRow(Number(lastInsertRowid))!, author) }
      },

      search(query, visitor) {
        const { clause, params } = where(query)
        const limit = Math.min(DEALS_PAGE.max, Math.max(1, Math.trunc(query.limit ?? DEALS_PAGE.size) || DEALS_PAGE.size))
        const offset = Math.min(DEALS_PAGE.offsetMax, Math.max(0, Math.trunc(query.offset ?? 0) || 0))
        const rows = sql(`SELECT * FROM deals WHERE ${clause} ORDER BY ${ORDER[query.sort ?? 'discount']} LIMIT ${limit} OFFSET ${offset}`).all(params)
        const total = Number(sql(`SELECT COUNT(*) AS n FROM deals WHERE ${clause}`).get(params)?.n)
        const author = visitor ? hash(visitor) : null
        return { deals: rows.map((row) => toDeal(row, author)), total }
      },

      points(bbox) {
        const { clause, params } = where({ bbox })
        const rows = sql(`SELECT * FROM deals WHERE ${clause} ORDER BY ${ORDER.discount} LIMIT 20000`).all(params)
        // One marker per shop door: the same shop at the same spot to about a metre.
        const groups = new Map<string, Row[]>()
        for (const row of rows) {
          const key = `${Number(row.lon).toFixed(5)},${Number(row.lat).toFixed(5)},${fold(String(row.shop))}`
          const group = groups.get(key)
          if (group) group.push(row)
          else if (groups.size < MAX_POINTS) groups.set(key, [row])
        }
        return {
          type: 'FeatureCollection',
          features: [...groups.values()].map((group) => {
            const deals = group.map((row) => toDeal(row))
            const best = Math.max(0, ...deals.map((deal) => (deal.oldPrice ? Math.round(((deal.oldPrice - deal.price) / deal.oldPrice) * 100) : 0)))
            const items = deals.slice(0, 5).map(({ product, price, oldPrice, unit }) => ({ product, price, oldPrice, unit }))
            return {
              type: 'Feature',
              geometry: { type: 'Point', coordinates: [deals[0].lon, deals[0].lat] },
              properties: { shop: deals[0].shop, count: deals.length, best, items: JSON.stringify(items), place: deals.find((deal) => deal.place)?.place ?? '' },
            }
          }),
        }
      },

      get(id) {
        const row = getRow(id)
        return row ? toDeal(row) : null
      },

      report(id, visitor, address, isOwner) {
        const row = getRow(id)
        return row ? report('deal', id, row, visitor, address, isOwner) : null
      },

      remove(id, visitor, isOwner) {
        const row = getRow(id)
        if (!row) return 'not_found'
        if (!isOwner && row.author !== hash(visitor)) return 'forbidden'
        // An imported deal comes back on the next import unless its row stays, hidden, to say no.
        if (row.source === 'openprices') {
          sql('UPDATE deals SET hidden = 1 WHERE id = ?').run(id)
          return 'removed'
        }
        sql('DELETE FROM deals WHERE id = ?').run(id)
        sql("DELETE FROM reports WHERE kind = 'deal' AND target = ?").run(id)
        return 'removed'
      },

      upsertImported(deals) {
        sweep()
        const at = now()
        const upsert = sql(
          `INSERT INTO deals (created_at, author, address, shop, product, price_cents, old_cents, unit, country, valid_from, valid_to, lon, lat, place_key, source, source_id)
           VALUES (?, 'openprices', 'openprices', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'openprices', ?)
           ON CONFLICT (source_id) DO UPDATE SET shop = excluded.shop, product = excluded.product, price_cents = excluded.price_cents,
             old_cents = excluded.old_cents, valid_from = excluded.valid_from, valid_to = excluded.valid_to, lon = excluded.lon, lat = excluded.lat`,
        )
        db.exec('BEGIN')
        try {
          for (const deal of deals) {
            upsert.run(at, deal.shop, deal.product, deal.priceCents, deal.oldCents, deal.unit, deal.country, deal.validFrom, deal.validTo, deal.lon, deal.lat, deal.place, deal.sourceId)
          }
          db.exec('COMMIT')
        } catch (err) {
          db.exec('ROLLBACK')
          throw err
        }
        return deals.length
      },
    },

    reviews: {
      get(place, visitor, before) {
        const key = resolvePlace(place) ?? place.key
        const rows = sql(`SELECT * FROM reviews WHERE place_key = ? AND hidden = 0 AND id < ? ORDER BY id DESC LIMIT ${REVIEWS_PAGE + 1}`).all(
          key,
          before && before > 0 ? before : Number.MAX_SAFE_INTEGER,
        )
        const author = visitor ? hash(visitor) : null
        const own = author ? (sql('SELECT * FROM reviews WHERE place_key = ? AND author = ? AND withdrawn = 0').get(key, author) as Row | undefined) : undefined
        return {
          place: key,
          summary: summaryOf(key),
          reviews: rows.slice(0, REVIEWS_PAGE).map((row) => toReview(row, author)),
          mine: own ? toReview(own, author) : null,
          more: rows.length > REVIEWS_PAGE,
        }
      },

      put(input, visitor, address) {
        if (!input || typeof input !== 'object') return { refused: 'bad_request' }
        const raw = input as Record<string, unknown>
        const place = cleanPlace(raw.place)
        if (!place) return { refused: 'bad_request' }
        const checked = checkReview(raw)
        if ('refused' in checked) return { refused: checked.refused }
        const { stars, nick, text } = checked.review
        sweep()
        const at = now()
        const [author, from] = [hash(visitor), hash(address)]
        const key = resolvePlace(place) ?? place.key
        if (!sql('SELECT 1 FROM reviews WHERE place_key = ? AND author = ?').get(key, author)) {
          // A new review, not a change: one address writes so many a day, and so many of one place,
          // which a shared office line still gets while made-up browser ids do not stuff a place.
          const today = Number(sql('SELECT COUNT(*) AS n FROM reviews WHERE address = ? AND created_at > ?').get(from, at - DAY)?.n)
          if (today >= LIMITS.REVIEWS_PER_DAY) return { refused: 'too_many' }
          const here = Number(sql('SELECT COUNT(DISTINCT author) AS n FROM reviews WHERE place_key = ? AND address = ?').get(key, from)?.n)
          if (here >= LIMITS.REVIEWS_PER_PLACE_PER_ADDRESS) return { refused: 'too_many' }
          if (Number(sql('SELECT COUNT(*) AS n FROM reviews').get()?.n) >= MAX_REVIEWS) return { refused: 'full' }
        }
        sql('INSERT OR IGNORE INTO places (key, name, name_fold, lon, lat, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
          key,
          place.name,
          placeName(place.name),
          place.lon,
          place.lat,
          at,
        )
        // Writing again changes one's own review, a withdrawn one too; its reports and hiding stay, so neither undoes them.
        sql(
          `INSERT INTO reviews (place_key, author, address, nick, stars, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (place_key, author) DO UPDATE SET nick = excluded.nick, stars = excluded.stars, text = excluded.text, updated_at = excluded.updated_at, withdrawn = 0`,
        ).run(key, author, from, nick, stars, text, at, at)
        const row = sql('SELECT * FROM reviews WHERE place_key = ? AND author = ?').get(key, author) as Row
        return { review: toReview(row, author), summary: summaryOf(key) }
      },

      report(id, visitor, address, isOwner) {
        const row = getReview(id)
        return row ? report('review', id, row, visitor, address, isOwner) : null
      },

      remove(id, visitor, isOwner) {
        const row = getReview(id)
        if (!row || (!isOwner && row.withdrawn === 1)) return 'not_found'
        if (!isOwner && row.author !== hash(visitor)) return 'forbidden'
        if (!isOwner && row.hidden === 1) {
          // Its words go, its hiding stays: posted again at this place, it is still hidden.
          sql("UPDATE reviews SET text = '', withdrawn = 1 WHERE id = ?").run(id)
          return 'removed'
        }
        sql('DELETE FROM reviews WHERE id = ?').run(id)
        sql("DELETE FROM reports WHERE kind = 'review' AND target = ?").run(id)
        return 'removed'
      },

      places(q, offset = 0) {
        // instr, not LIKE: a "%" or "_" typed in the search is a letter, not a wildcard.
        const name = placeName(q ?? '')
        const where = name ? 'WHERE instr(p.name_fold, ?) > 0' : ''
        const args: SQLInputValue[] = name ? [name] : []
        const rated = `SELECT p.key, p.name, p.lon, p.lat, COUNT(*) AS n, AVG(r.stars) AS avg, MAX(r.updated_at) AS last
          FROM places p JOIN reviews r ON r.place_key = p.key AND r.hidden = 0 ${where} GROUP BY p.key`
        const total = Number(sql(`SELECT COUNT(*) AS n FROM (${rated})`).get(...args)?.n ?? 0)
        const rows = sql(`${rated} ORDER BY n DESC, avg DESC, last DESC LIMIT ${RATED_PAGE} OFFSET ?`).all(...args, Math.max(0, offset))
        return {
          total,
          places: rows.map((row) => ({
            key: String(row.key),
            name: String(row.name),
            lon: Number(row.lon),
            lat: Number(row.lat),
            count: Number(row.n),
            average: Math.round(Number(row.avg) * 10) / 10,
            lastAt: Number(row.last),
          })),
        }
      },
    },
    close: () => db.close(),
  }
}

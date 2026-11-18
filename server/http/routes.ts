import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { FEED_HEADERS, type FeedMeta, type FeedStatus, type FeedsResponse, isFeedId } from '../../shared/feeds'
import { isLang } from '../../shared/i18n'
import { APP } from '../../shared/meta'
import { type RadioResponse, isRadioBy } from '../../shared/radio'
import { type ChatResponse, type PresenceResponse, VISITOR_HEADER, isVisitorId } from '../../shared/room'
import type { BuildInfo } from '../buildInfo'
import { type FeedCache, type FeedState, FeedUnavailable } from '../core/cache'
import { History } from '../core/history'
import { HISTORY_FEEDS, HISTORY_SPAN_MS, type HistoryIndex, isHistoryFeed } from '../../shared/history'
import { camStill } from '../feeds/cams'
import type { FeedRegistry } from '../feeds/registry'
import { cameraFrame } from '../feeds/roads'
import type { FeedDef } from '../feeds/types'
import { PlaceBusy, createPlaceLookup } from './place'
import { RadioBusy, createRadioSearch } from './radio'
import { clientAddress, forwardedChain, forwardedShape, proxyHops, rateLimit, socketAddress } from './ratelimit'
import { type Room, bannedFrom, createRoom, ownerFrom } from './room'
import { ViewBusy, createViewAircraft } from './viewAircraft'
import type { VehicleFix } from '../transit/match'
import { tripService } from '../transit/service'
import { STREETS_TILE_ZOOM, streetTile, streetsVersion, tileBounds } from '../streets/detailed'
import { BALTIC_BBOX } from '../../shared/region'
import type { TransitVehicle } from '../../shared/adapters/transit'
import { parsePick, pickQuery, picked, servedCounts } from '../../shared/transitPick'
import type { CommunityStore } from '../community/store'
import { findDataDir } from '../paths'
import { communityRoutes } from './community'

export interface ApiDeps {
  build: BuildInfo
  feeds: FeedRegistry
  cache: FeedCache
  env: NodeJS.ProcessEnv
  /** The moving feeds' recent past. Overridable for tests. */
  history?: History
  /** Overridable for tests. */
  room?: Room
  /** The store of deals visitors add, or how to open it. Overridable for tests. */
  community?: CommunityStore | (() => Promise<CommunityStore>)
}

const RETRY_OPEN_MS = 60_000

/**
 * Opens the store the first time a deal is asked for, not at start-up: node:sqlite takes a moment
 * to load and warns that it is experimental, and the host starts the process on demand. A store
 * that would not open is tried again a minute later.
 */
export function lazyStore(open: () => Promise<CommunityStore>, now: () => number = Date.now): () => Promise<CommunityStore> {
  let pending: Promise<CommunityStore> | null = null
  let failedAt: number | null = null
  return () => {
    if (pending && failedAt !== null && now() - failedAt >= RETRY_OPEN_MS) pending = null
    if (!pending) {
      failedAt = null
      pending = open()
      pending.catch((err: unknown) => {
        failedAt = now()
        console.warn('[pwh] deals store unavailable:', err instanceof Error ? err.message : err)
      })
    }
    return pending
  }
}

function missingKey(def: FeedDef, env: NodeJS.ProcessEnv): boolean {
  return (def.requiresEnv ?? []).some((name) => !env[name])
}

function describe(def: FeedDef, state: FeedState, now: number, env: NodeJS.ProcessEnv): FeedMeta {
  let status: FeedStatus
  if (missingKey(def, env)) status = 'needs-key'
  else if (!state.snapshot) status = state.error ? 'error' : 'idle'
  else {
    const age = now - state.snapshot.updatedAt
    // Nobody may be watching this feed right now; an old copy is then "idle", not a fault.
    if (age < def.ttlMs * 2) status = 'ok'
    else if (state.error) status = 'error'
    else status = age < def.staleMs ? 'stale' : 'idle'
  }
  return {
    id: def.id,
    title: def.title,
    ttlMs: def.ttlMs,
    status,
    updatedAt: state.snapshot?.updatedAt ?? null,
    count: state.snapshot?.count ?? null,
    error: state.error,
    attribution: def.attribution,
  }
}

export function apiRoutes(deps: ApiDeps): Hono {
  const api = new Hono()
  const places = createPlaceLookup()
  const views = createViewAircraft()
  const room = deps.room ?? createRoom(Date.now, Math.random, ownerFrom(deps.env), bannedFrom(deps.env))
  const hops = proxyHops(deps.env)
  /** A limit of a route's own, on top of the one every request counts against. */
  const limit = (perMinute: number) => rateLimit(perMinute, Date.now, hops)
  const radio = createRadioSearch()
  const history = deps.history ?? new History()
  const trips = tripService

  /**
   * The timetable trip of one live bus, tram or train (?id=transit:vilnius:4509, ?id=train:874):
   * its stops with their times, how far along it is and the line it follows. 204 when its network
   * has no timetable here or no trip fits.
   */
  api.get('/trip', limit(60), async (c) => {
    const id = c.req.query('id') ?? ''
    const feed = id.startsWith('transit:') ? deps.feeds.transit : id.startsWith('train:') ? deps.feeds.trains : undefined
    if (!feed || id.length > 80) return c.json({ error: 'bad_request' }, 400)
    let entities
    try {
      const { payload } = (await deps.cache.get(feed)).snapshot
      entities = payload.shape === 'entities' ? payload.entities : []
    } catch {
      return c.json({ error: 'unavailable' }, 503)
    }
    const vehicle = entities.find((entity) => entity.id === id)
    if (!vehicle) return c.json({ error: 'not_found' }, 404)
    const props = vehicle.props as Record<string, unknown>
    // A train's timetable is its operator's: Elron's, LTG Link's (service.ts "ltg"), else Vivi's.
    const network = feed === deps.feeds.trains ? (props.operator === 'elron' || props.operator === 'ltg' ? props.operator : 'trains') : id.split(':')[1]
    const number = typeof props.number === 'string' ? props.number : undefined
    const fix: VehicleFix = {
      lon: vehicle.lon,
      lat: vehicle.lat,
      // A train's route is its line's name; Elron's line is its number (E35), which its timetable knows it by.
      route: network === 'elron' || network === 'ltg' ? (number ?? null) : typeof props.route === 'string' && network !== 'trains' ? props.route : null,
      mode: feed === deps.feeds.trains ? 'rail' : String(props.mode),
      trip: typeof props.trip === 'string' ? props.trip : number,
      start: typeof props.start === 'number' ? props.start : undefined,
    }
    let answer
    try {
      answer = await trips.answer(network, fix)
    } catch (err) {
      console.warn(`[pwh] timetable for ${network} unavailable:`, err instanceof Error ? err.message : err)
      return c.json({ error: 'unavailable' }, 503)
    }
    c.header('Cache-Control', 'no-store')
    return answer ? c.json(answer) : c.body(null, 204)
  })

  api.get('/health', (c) => {
    c.header('Cache-Control', 'no-store')
    return c.json({
      ok: true,
      name: APP.name,
      commit: deps.build.commit,
      builtAt: deps.build.builtAt,
      now: Date.now(),
      // How many addresses X-Forwarded-For carried on this request: asked without the header, it is what PROXY_HOPS should be.
      forwarded: forwardedChain(c).length,
      forwardedShape: forwardedShape(c),
    })
  })

  api.get('/feeds', (c) => {
    const now = Date.now()
    const body: FeedsResponse = {
      serverTime: now,
      feeds: Object.values(deps.feeds).map((def) => describe(def, deps.cache.peek(def.id), now, deps.env)),
    }
    c.header('Cache-Control', 'no-store')
    return c.json(body)
  })

  api.get('/feed/:id', async (c) => {
    const id = c.req.param('id')
    const def = isFeedId(id) ? deps.feeds[id] : undefined
    if (!def) return c.json({ error: 'unknown_feed' }, 404)

    c.header('Cache-Control', 'no-store')
    c.header(FEED_HEADERS.serverTime, String(Date.now()))
    if (missingKey(def, deps.env)) return c.json({ error: 'needs_key' }, 503)

    let hit
    try {
      hit = await deps.cache.get(def)
    } catch (err) {
      if (!(err instanceof FeedUnavailable)) throw err
      c.header('Retry-After', String(Math.ceil(err.retryAfterMs / 1000)))
      return c.json({ error: 'unavailable', message: err.message }, 503)
    }

    // Public transport cut down to the kinds and regions the client asked for (shared/transitPick.ts).
    const pickText = id === 'transit' ? c.req.query('pick') : undefined
    const pick = pickText === undefined ? null : parsePick(pickText)
    if (pickText !== undefined && !pick) return c.json({ error: 'bad_request' }, 400)
    const snapshot = pick
      ? hit.snapshot.derived(pickQuery(pick), (payload) =>
          payload.shape === 'entities'
            ? {
                ...payload,
                entities: payload.entities.filter((vehicle) => picked(vehicle as TransitVehicle, pick)),
                // How many of each kind each town runs, out of the whole feed: the menu offers a town only for a kind it has.
                served: servedCounts(payload.entities as TransitVehicle[]),
              }
            : payload,
        )
      : hit.snapshot
    c.header(FEED_HEADERS.serverTime, String(Date.now()))
    c.header(FEED_HEADERS.stale, hit.stale ? '1' : '0')
    c.header(FEED_HEADERS.nextPoll, String(Math.round(hit.nextPollMs)))
    c.header('ETag', snapshot.etag)
    c.header('Vary', 'Accept-Encoding')
    if (c.req.header('if-none-match') === snapshot.etag) return c.body(null, 304)

    const { body, encoding } = snapshot.encoded(c.req.header('accept-encoding') ?? '')
    if (encoding) c.header('Content-Encoding', encoding)
    c.header('Content-Type', 'application/json; charset=utf-8')
    return c.body(new Uint8Array(body))
  })

  /** When each moving feed has a frame from the last few hours. */
  api.get('/history', (c) => {
    const now = Date.now()
    const body: HistoryIndex = {
      serverTime: now,
      spanMs: HISTORY_SPAN_MS,
      feeds: Object.fromEntries(HISTORY_FEEDS.map((id) => [id, history.times(id)])) as HistoryIndex['feeds'],
      activity: Object.fromEntries(HISTORY_FEEDS.map((id) => [id, history.activity(id)])) as HistoryIndex['activity'],
    }
    c.header('Cache-Control', 'no-store')
    return c.json(body)
  })

  /** One feed as it was at ?at= (epoch ms): the newest frame made at or before then. */
  api.get('/history/:id', (c) => {
    const id = c.req.param('id')
    const at = Number(c.req.query('at'))
    if (!isHistoryFeed(id) || !Number.isFinite(at)) return c.json({ error: 'bad_request' }, 400)
    const frame = history.frame(id, at)
    if (!frame) return c.json({ error: 'not_found' }, 404)
    // Asked by its own time, a frame never changes; asked by any other, a newer one may yet answer.
    c.header('Cache-Control', frame.at === at ? 'public, max-age=86400, immutable' : 'no-store')
    c.header('Content-Type', 'application/json; charset=utf-8')
    c.header('Vary', 'Accept-Encoding')
    if (!/gzip/.test(c.req.header('accept-encoding') ?? '')) return c.body(new Uint8Array(gunzipSync(frame.gzip)))
    c.header('Content-Encoding', 'gzip')
    return c.body(new Uint8Array(frame.gzip))
  })

  /**
   * One tile of streets lane by lane (/streets/15/x/y; server/streets/detailed.ts), in the Baltic
   * states only: built from the roads in roads/ the first time it is asked for, then from disk.
   * 404 where those roads have not been built (the map's own street lines show instead).
   */
  api.get('/streets/:z/:x/:y', limit(120), async (c) => {
    const [z, x, y] = ['z', 'x', 'y'].map((k) => Number(c.req.param(k)))
    if (z !== STREETS_TILE_ZOOM || !Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= 2 ** z || y >= 2 ** z) return c.json({ error: 'bad_request' }, 400)
    const [w, s, e, n] = tileBounds(z, x, y)
    const [bw, bs, be, bn] = BALTIC_BBOX
    if (e < bw || w > be || n < bs || s > bn) return c.json({ error: 'not_found' }, 404)
    // A browser keeps a tile and asks whether it is still current: unchanged until the roads, the
    // fixes to them, the builder or the photo fits round this tile change, and then at once.
    const etag = `"${streetsVersion(undefined, undefined, [z, x, y])}"`
    if (c.req.header('if-none-match') === etag) return c.body(null, 304)
    let gz: Buffer | null
    try {
      gz = await streetTile(z, x, y)
    } catch {
      return c.json({ error: 'unavailable' }, 503)
    }
    if (!gz) return c.json({ error: 'not_found' }, 404)
    c.header('Cache-Control', 'public, no-cache')
    c.header('ETag', etag)
    c.header('Content-Type', 'application/json; charset=utf-8')
    c.header('Vary', 'Accept-Encoding')
    if (!/gzip/.test(c.req.header('accept-encoding') ?? '')) return c.body(new Uint8Array(gunzipSync(gz)))
    c.header('Content-Encoding', 'gzip')
    return c.body(new Uint8Array(gz))
  })

  /** Latest still from one road camera. The frames arrive inside the cameras feed and are kept in memory. */
  api.get('/camera/:id', async (c) => {
    const def = deps.feeds.cameras
    // After a restart nothing is held yet: loading the feed brings the frames back.
    if (def) await deps.cache.get(def).catch(() => undefined)
    const frame = cameraFrame(c.req.param('id'))
    if (!frame) return c.json({ error: 'not_found' }, 404)
    c.header('Content-Type', 'image/jpeg')
    c.header('Cache-Control', 'public, max-age=120')
    return c.body(new Uint8Array(frame))
  })

  /** Latest still of a live camera whose publisher only serves it to its own pages. Cameras on our own list only. */
  api.get('/cam/:id', async (c) => {
    let still
    try {
      still = await camStill(c.req.param('id'))
    } catch {
      return c.json({ error: 'unavailable' }, 503)
    }
    if (!still) return c.json({ error: 'not_found' }, 404)
    c.header('Content-Type', 'image/jpeg')
    c.header('Cache-Control', 'public, max-age=30')
    return c.body(new Uint8Array(still))
  })

  /** Aircraft around a point outside the region the aircraft feed covers, by grid cell (?lat=&lon=). */
  api.get('/aircraft', async (c) => {
    const [lat, lon] = [Number(c.req.query('lat')), Number(c.req.query('lon'))]
    if (!c.req.query('lat') || !c.req.query('lon') || !(Math.abs(lat) <= 90) || !(Math.abs(lon) <= 180)) return c.json({ error: 'bad_request' }, 400)
    try {
      const view = await views.around(lat, lon)
      c.header('Cache-Control', 'public, max-age=5')
      return c.json(view)
    } catch (err) {
      if (err instanceof ViewBusy) c.header('Retry-After', '10')
      return c.json({ error: 'unavailable' }, 503)
    }
  })

  /** What is known about a point on the map (?lon=&lat=&zoom=) or about a place by name (?q=). */
  api.get('/place', async (c) => {
    const { lon, lat, zoom, q } = c.req.query()
    const asked = c.req.query('lang') ?? ''
    const lang = isLang(asked) ? asked : 'en'
    const [x, y] = [Number(lon), Number(lat)]
    const byName = typeof q === 'string' && q.trim().length >= 2
    if (!byName && !(lon && lat && Math.abs(x) <= 180 && Math.abs(y) <= 90)) return c.json({ error: 'bad_request' }, 400)
    try {
      const place = byName ? await places.search(q, lang) : await places.at(x, y, Number(zoom) || 10, lang)
      if (!place) return c.json({ error: 'not_found' }, 404)
      c.header('Cache-Control', 'public, max-age=3600')
      return c.json(place)
    } catch (err) {
      if (err instanceof PlaceBusy) c.header('Retry-After', '5')
      return c.json({ error: 'unavailable' }, 503)
    }
  })

  /** Radio stations anywhere, by name, country or genre (?by=&q=). Each new search costs the directory a request, so it has a limit of its own. */
  api.get('/radio', limit(30), async (c) => {
    const by = c.req.query('by') ?? 'name'
    const q = (c.req.query('q') ?? '').trim()
    if (!isRadioBy(by) || q.length < 2 || q.length > 60) return c.json({ error: 'bad_request' }, 400)
    try {
      const stations = await radio.search(by, q)
      c.header('Cache-Control', 'public, max-age=600')
      return c.json({ stations } satisfies RadioResponse)
    } catch (err) {
      if (err instanceof RadioBusy) c.header('Retry-After', '5')
      return c.json({ error: 'unavailable' }, 503)
    }
  })

  /** The browser's own made-up id. Asking for it in a header keeps other sites from posting through a visitor's browser. */
  const visitor = (c: Context): string | null => {
    const id = c.req.header(VISITOR_HEADER)
    if (!isVisitorId(id)) return null
    // Every route that asks who is calling counts as being here, and tells the room where from.
    room.touch(id, clientAddress(c, hops) ?? undefined)
    return id
  }

  // CHAT_DISABLED shuts the room without a deploy of new code: nothing is read or written.
  if (/^(1|true|yes|on)$/i.test(deps.env.CHAT_DISABLED ?? '')) api.all('/chat', (c) => c.json({ error: 'closed' }, 503))

  /** How many browsers have been heard from in the last minute and a half. Asking counts as being here. */
  api.get('/presence', (c) => {
    const id = visitor(c)
    if (!id) return c.json({ error: 'bad_request' }, 400)
    c.header('Cache-Control', 'no-store')
    return c.json({ online: room.online(), pinged: room.pinged(id) } satisfies PresenceResponse)
  })

  /** Who this visitor is to everyone else: the public id that stays theirs, and the name they go by now. */
  api.get('/me', (c) => {
    const id = visitor(c)
    if (!id) return c.json({ error: 'bad_request' }, 400)
    c.header('Cache-Control', 'no-store')
    return c.json(room.me(id))
  })

  /** A new name: the one in the body, or a drawn one when the body names none. */
  api.post('/me', limit(20), bodyLimit({ maxSize: 2048, onError: (c) => c.json({ error: 'bad_request' }, 413) }), async (c) => {
    const id = visitor(c)
    const body: unknown = await c.req.json().catch(() => null)
    const name = (body as { name?: unknown } | null)?.name
    if (!id || !body || (name !== undefined && typeof name !== 'string')) return c.json({ error: 'bad_request' }, 400)
    const result = room.rename(id, name)
    c.header('Cache-Control', 'no-store')
    if ('refused' in result) return c.json({ error: result.refused }, result.refused === 'too_fast' ? 429 : 400)
    return c.json(result)
  })

  /** The chat room since a message (?after=), and who this visitor is in it. */
  api.get('/chat', (c) => {
    const id = visitor(c)
    if (!id) return c.json({ error: 'bad_request' }, 400)
    c.header('Cache-Control', 'no-store')
    return c.json({ ...room.me(id), messages: room.since(Number(c.req.query('after')) || 0) } satisfies ChatResponse)
  })

  api.post('/chat', limit(20), bodyLimit({ maxSize: 2048, onError: (c) => c.json({ error: 'too_long' }, 413) }), async (c) => {
    const id = visitor(c)
    const body: unknown = await c.req.json().catch(() => null)
    const { text, replyTo } = (body ?? {}) as { text?: unknown; replyTo?: unknown }
    if (!id || typeof text !== 'string') return c.json({ error: 'bad_request' }, 400)
    const result = room.post(id, text, typeof replyTo === 'number' ? replyTo : undefined)
    c.header('Cache-Control', 'no-store')
    if ('refused' in result) return c.json({ error: result.refused }, result.refused === 'too_fast' ? 429 : result.refused === 'banned' ? 403 : 400)
    return c.json(result)
  })

  const community = deps.community
  api.route(
    '/',
    communityRoutes({
      store:
        typeof community === 'function'
          ? lazyStore(community)
          : community
            ? () => Promise.resolve(community)
            : lazyStore(() => import('../community/store').then((m) => m.openCommunityStore(join(findDataDir(deps.env), 'community.sqlite'), Date.now, undefined, deps.env.COMMUNITY_SALT || undefined))),
      visitor,
      address: (c) => clientAddress(c, hops) ?? socketAddress(c) ?? 'direct',
      // Without PROXY_HOPS the forwarded header is the caller's own word, so reports go by the socket:
      // behind a proxy that is the proxy for everyone, and reports alone never hide a deal.
      reporter: (c) => (hops > 0 ? clientAddress(c, hops) : null) ?? socketAddress(c) ?? 'direct',
      owner: ownerFrom(deps.env),
      limit,
      env: deps.env,
    }),
  )

  api.all('*', (c) => c.json({ error: 'not_found' }, 404))

  return api
}

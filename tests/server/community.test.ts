import { describe, expect, it } from 'vitest'
import { createApp } from '../../server/app'
import { type CommunityStore, type ImportedDeal, openCommunityStore } from '../../server/community/store'
import { createRoom } from '../../server/http/room'
import { type DealInput, addDays, todayIn } from '../../shared/community'

const id = (n: number) => n.toString(16).padStart(32, '0')
const TODAY = '2026-11-18'

function clocked() {
  const clock = { at: Date.parse(`${TODAY}T10:00:00Z`) }
  return { clock, store: openCommunityStore(':memory:', () => clock.at, undefined, 'test-salt') }
}

const deal = (change: Partial<DealInput> = {}): DealInput => ({
  shop: 'Rimi Hanza',
  product: 'Piens 2,5%',
  price: '0,99',
  oldPrice: '1,29',
  unit: 'l',
  country: 'LV',
  validFrom: TODAY,
  validTo: addDays(TODAY, 7),
  lon: 24.11,
  lat: 56.96,
  ...change,
})

function added(store: CommunityStore, input: DealInput, visitor = id(1), address = '10.0.0.1') {
  const result = store.deals.add(input, visitor, address)
  if (!('deal' in result)) throw new Error(`refused: ${result.refused}`)
  return result.deal
}

describe('deals store', () => {
  it('finds deals whatever the case and the diacritics, and by the start of a word', () => {
    const { store } = clocked()
    added(store, deal())
    added(store, deal({ product: 'Šokolāde Laima', price: 2.49, oldPrice: null }))
    expect(store.deals.search({ q: 'piens' }).total).toBe(1)
    expect(store.deals.search({ q: 'sokolade' }).deals[0].product).toBe('Šokolāde Laima')
    expect(store.deals.search({ q: 'ŠOKO' }).total).toBe(1)
    expect(store.deals.search({ q: 'rimi' }).total).toBe(2)
    expect(store.deals.search({}).total).toBe(2)
  })

  it('never reads a search as search syntax', () => {
    const { store } = clocked()
    added(store, deal())
    for (const q of ['"', 'piens"', 'NEAR(piens rimi)', '*', '-piens', 'piens OR', 'a AND NOT b', '^(', ':']) {
      expect(() => store.deals.search({ q })).not.toThrow()
    }
    expect(store.deals.search({ q: '"piens' }).total).toBe(1)
  })

  it('filters by country and area, and sorts three ways', () => {
    const { clock, store } = clocked()
    const half = added(store, deal({ product: 'Maize', price: '1', oldPrice: '2' }))
    clock.at += 1000
    const tenth = added(store, deal({ product: 'Siers', price: '9', oldPrice: '10', validTo: addDays(TODAY, 2) }))
    clock.at += 1000
    const tallinn = added(store, deal({ product: 'Leib', price: '1', oldPrice: null, country: 'EE', lon: 24.75, lat: 59.44 }))
    expect(store.deals.search({ country: 'EE' }).deals.map((d) => d.id)).toEqual([tallinn.id])
    expect(store.deals.search({ country: ['EE', 'LT'] }).deals.map((d) => d.id)).toEqual([tallinn.id])
    expect(store.deals.search({ bbox: [24, 56.9, 24.2, 57] }).total).toBe(2)
    expect(store.deals.search({ sort: 'discount' }).deals.map((d) => d.id)).toEqual([half.id, tenth.id, tallinn.id])
    expect(store.deals.search({ sort: 'new' }).deals.map((d) => d.id)).toEqual([tallinn.id, tenth.id, half.id])
    expect(store.deals.search({ sort: 'ending' }).deals[0].id).toBe(tenth.id)
    expect(store.deals.search({ limit: 1, offset: 1, sort: 'new' }).deals.map((d) => d.id)).toEqual([tenth.id])
  })

  it('shows a deal only while it runs, and sweeps it away a month after', () => {
    const { clock, store } = clocked()
    const soon = added(store, deal({ product: 'Kefīrs', validTo: addDays(TODAY, 1) }))
    const later = added(store, deal({ product: 'Jogurts', validFrom: addDays(TODAY, 3), validTo: addDays(TODAY, 9) }))
    expect(store.deals.search({}).deals.map((d) => d.id)).toEqual([soon.id])
    clock.at += 3 * 86_400_000
    expect(store.deals.search({}).deals.map((d) => d.id)).toEqual([later.id])
    expect(store.deals.get(soon.id)).not.toBeNull()
    clock.at += 30 * 86_400_000
    added(store, deal({ product: 'Biezpiens', validFrom: todayIn(clock.at), validTo: addDays(todayIn(clock.at), 1) }))
    expect(store.deals.get(soon.id)).toBeNull()
  })

  it('refuses what does not check out', () => {
    const { store } = clocked()
    const refused = (input: unknown) => store.deals.add(input, id(1), '10.0.0.1')
    expect(refused(deal({ price: 'free' }))).toEqual({ refused: 'bad_request' })
    expect(refused(deal({ oldPrice: '0,50' }))).toEqual({ refused: 'bad_request' })
    expect(refused(deal({ unit: 'ton' }))).toEqual({ refused: 'bad_request' })
    expect(refused(deal({ country: 'PL' }))).toEqual({ refused: 'bad_request' })
    expect(refused(deal({ lon: 13.4, lat: 52.5 }))).toEqual({ refused: 'bad_request' })
    expect(refused(deal({ validTo: addDays(TODAY, 90) }))).toEqual({ refused: 'bad_request' })
    expect(refused(deal({ validTo: addDays(TODAY, -1) }))).toEqual({ refused: 'bad_request' })
    expect(refused(deal({ validFrom: '2026-02-31' }))).toEqual({ refused: 'bad_request' })
    expect(refused(deal({ link: 'http://example.com' }))).toEqual({ refused: 'bad_request' })
    expect(refused(deal({ place: 'drop table' }))).toEqual({ refused: 'bad_request' })
    expect(refused(deal({ product: 'x'.repeat(121) }))).toEqual({ refused: 'too_long' })
    expect(refused(null)).toEqual({ refused: 'bad_request' })
  })

  it('caps one address a day and turns away the same deal twice', () => {
    const { clock, store } = clocked()
    added(store, deal())
    expect(store.deals.add(deal({ shop: 'rimi  hanza', product: 'PIENS 2,5%' }), id(1), '10.0.0.1')).toEqual({ refused: 'duplicate' })
    for (let n = 1; n < 20; n++) added(store, deal({ product: `Prece ${n}` }), id(n + 1))
    expect(store.deals.add(deal({ product: 'One more' }), id(99), '10.0.0.1')).toEqual({ refused: 'too_many' })
    expect(store.deals.add(deal({ product: 'One more' }), id(99), '10.0.0.2')).toHaveProperty('deal')
    clock.at += 86_400_000
    expect(store.deals.add(deal({ product: 'Next day', validFrom: addDays(TODAY, 1) }), id(99), '10.0.0.1')).toHaveProperty('deal')
  })

  it('hides a deal on reports from three addresses, or the owner, and never on its author', () => {
    const { store } = clocked()
    const one = added(store, deal())
    expect(store.deals.report(one.id, id(1), '10.0.0.1', false)).toEqual({ refused: 'own' })
    for (const visitor of [id(2), id(3), id(4)]) expect(store.deals.report(one.id, visitor, '10.0.0.9', false)).toEqual({ hidden: false })
    expect(store.deals.report(one.id, id(5), '10.0.0.8', false)).toEqual({ hidden: false })
    expect(store.deals.report(one.id, id(6), '10.0.0.7', false)).toEqual({ hidden: true })
    expect(store.deals.search({}).total).toBe(0)

    const two = added(store, deal({ product: 'Cits' }))
    expect(store.deals.report(two.id, id(7), '10.0.0.6', true)).toEqual({ hidden: true })
    expect(store.deals.report(12345, id(7), '10.0.0.6', false)).toBeNull()
  })

  it('lets the author or the owner delete a deal, and nobody else', () => {
    const { store } = clocked()
    const one = added(store, deal())
    const two = added(store, deal({ product: 'Cits' }))
    expect(store.deals.remove(one.id, id(2), false)).toBe('forbidden')
    expect(store.deals.remove(one.id, id(1), false)).toBe('removed')
    expect(store.deals.remove(one.id, id(1), false)).toBe('not_found')
    expect(store.deals.remove(two.id, id(3), true)).toBe('removed')
  })

  it('marks a visitor own deals and groups the markers by shop door', () => {
    const { store } = clocked()
    added(store, deal())
    added(store, deal({ product: 'Maize', price: '1', oldPrice: '2' }), id(2))
    added(store, deal({ shop: 'Maxima', product: 'Sviests', lon: 24.12 }))
    expect(store.deals.search({}, id(2)).deals.filter((d) => d.mine).map((d) => d.product)).toEqual(['Maize'])
    const { features } = store.deals.points([24, 56.9, 24.2, 57])
    expect(features).toHaveLength(2)
    const rimi = features.find((f) => f.properties.shop === 'Rimi Hanza')!
    expect(rimi.properties).toMatchObject({ count: 2, best: 50 })
    expect(JSON.parse(rimi.properties.items)[0]).toEqual({ product: 'Maize', price: 1, oldPrice: 2, unit: 'l' })
  })

  it('keeps an imported deal the owner deleted from coming back on the next import', () => {
    const { store } = clocked()
    const imported: ImportedDeal = { shop: 'Rimi', product: 'Piens', priceCents: 99, oldCents: 129, unit: 'l', country: 'LV', validFrom: TODAY, validTo: addDays(TODAY, 3), lon: 24.1, lat: 56.95, place: null, link: null, sourceId: 'op-1' }
    store.deals.upsertImported([imported])
    const [found] = store.deals.search({}).deals
    expect(found).toBeTruthy()
    expect(store.deals.remove(found.id, id(9), true)).toBe('removed')
    store.deals.upsertImported([imported])
    expect(store.deals.search({}).total).toBe(0)
  })

  it('keeps only salted fingerprints of who added what', () => {
    const { store } = clocked()
    const fingerprint = store.hash('10.0.0.1')
    expect(fingerprint).toMatch(/^[0-9a-f]{32}$/)
    expect(fingerprint).not.toBe(openCommunityStore(':memory:', Date.now, undefined, 'another').hash('10.0.0.1'))
  })
})

describe('deals over HTTP', () => {
  /** A request, always as a promise: Hono's own answer may come back as a plain Response. */
  const call = async (app: ReturnType<typeof createApp>, path: string, init?: RequestInit) => app.request(path, init)

  const headers = (visitor: string | null, address = '203.0.113.5'): Record<string, string> => ({
    'content-type': 'application/json',
    'x-forwarded-for': address,
    ...(visitor ? { 'x-visitor': visitor } : {}),
  })

  function app(env: NodeJS.ProcessEnv = {}, community?: CommunityStore | (() => Promise<CommunityStore>)) {
    const { store } = clocked()
    return { store, app: createApp({ clientDir: null, community: community ?? store, room: createRoom(), env }) }
  }

  it('adds, lists, reports and deletes', async () => {
    const { app: server } = app()
    const body = JSON.stringify(deal())
    const posted = await call(server, '/api/deals', { method: 'POST', headers: headers(id(1)), body })
    expect(posted.status).toBe(201)
    const { deal: made } = (await posted.json()) as { deal: { id: number } }
    expect(await call(server, '/api/deals', { method: 'POST', headers: headers(id(1)), body }).then((r) => r.status)).toBe(409)

    const list = await call(server, '/api/deals?q=piens&country=LV', { headers: headers(id(1)) })
    expect(list.headers.get('cache-control')).toBe('no-store')
    expect(await list.json()).toMatchObject({ total: 1, deals: [{ id: made.id, mine: true }] })
    const open = await call(server, '/api/deals?sort=new')
    expect(open.headers.get('cache-control')).toBe('public, max-age=30')
    expect(await call(server, '/api/deals?sort=sideways').then((r) => r.status)).toBe(400)
    expect(await call(server, '/api/deals?country=LV,EE').then((r) => r.json())).toMatchObject({ total: 1 })
    expect(await call(server, '/api/deals?country=EE,LT').then((r) => r.json())).toMatchObject({ total: 0 })
    expect(await call(server, '/api/deals?country=LV,PL').then((r) => r.status)).toBe(400)
    expect(await call(server, '/api/deals?bbox=1,2,3').then((r) => r.status)).toBe(400)
    const points = (await call(server, '/api/deals/points?bbox=20,53,29,60').then((r) => r.json())) as { features: unknown[] }
    expect(points.features).toHaveLength(1)

    expect(await call(server, `/api/deals/${made.id}/report`, { method: 'POST', headers: headers(id(1)) }).then((r) => r.status)).toBe(403)
    expect(await call(server, `/api/deals/${made.id}/report`, { method: 'POST', headers: headers(id(2)) }).then((r) => r.json())).toEqual({ hidden: false })
    expect(await call(server, `/api/deals/${made.id}`, { method: 'DELETE', headers: headers(id(2)) }).then((r) => r.status)).toBe(403)
    expect(await call(server, `/api/deals/${made.id}`, { method: 'DELETE', headers: headers(id(1)) }).then((r) => r.status)).toBe(204)
    expect(await call(server, `/api/deals/${made.id}`, { method: 'DELETE', headers: headers(id(1)) }).then((r) => r.status)).toBe(404)
  })

  it('lets no made-up forwarded address hide a deal, and trusts the one PROXY_HOPS points at', async () => {
    const report = (server: ReturnType<typeof createApp>, target: number, n: number, address: string, socket?: string) =>
      server.request(`/api/deals/${target}/report`, { method: 'POST', headers: headers(id(n), address) }, socket ? { incoming: { socket: { remoteAddress: socket } } } : undefined)
    const open = app()
    const posted = (await call(open.app, '/api/deals', { method: 'POST', headers: headers(id(1)), body: JSON.stringify(deal()) }).then((r) => r.json())) as { deal: { id: number } }
    for (const [n, forged] of [[2, '198.51.100.1'], [3, '198.51.100.2'], [4, '198.51.100.3']] as const) await report(open.app, posted.deal.id, n, forged, '192.0.2.9')
    expect(open.store.deals.search({}).total).toBe(1)

    const proxied = app({ PROXY_HOPS: '1' })
    const made = (await call(proxied.app, '/api/deals', { method: 'POST', headers: headers(id(1)), body: JSON.stringify(deal()) }).then((r) => r.json())) as { deal: { id: number } }
    for (const n of [2, 3, 4]) await report(proxied.app, made.deal.id, n, `1.2.3.4, 203.0.113.${n}`)
    expect(proxied.store.deals.search({}).total).toBe(0)
  })

  it('keeps the list a visitor sees apart from the shared one', async () => {
    const { app: server } = app()
    expect((await server.request('/api/deals')).headers.get('vary')).toBe('X-Visitor')
  })

  it('asks who is writing, and how much', async () => {
    const { app: server } = app()
    const body = JSON.stringify(deal())
    expect(await call(server, '/api/deals', { method: 'POST', headers: headers(null), body }).then((r) => r.status)).toBe(400)
    const huge = JSON.stringify({ ...deal(), product: 'x'.repeat(5000) })
    const tooLong = await call(server, '/api/deals', { method: 'POST', headers: headers(id(1)), body: huge })
    expect(tooLong.status).toBe(413)
    expect(await tooLong.json()).toEqual({ error: 'too_long' })
  })

  it('limits how fast one address adds', async () => {
    const { app: server } = app()
    const statuses: number[] = []
    for (let n = 0; n < 7; n++) {
      const res = await call(server, '/api/deals', { method: 'POST', headers: headers(id(n + 1), '198.51.100.7'), body: '{}' })
      statuses.push(res.status)
    }
    expect(statuses.slice(0, 6).every((status) => status === 400)).toBe(true)
    expect(statuses[6]).toBe(429)
  })

  it('shuts on COMMUNITY_DISABLED, and says so when the store cannot open', async () => {
    const closed = app({ COMMUNITY_DISABLED: '1' }).app
    const res = await call(closed, '/api/deals')
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'closed' })
    expect(await call(closed, '/api/deals/1', { method: 'DELETE', headers: headers(id(1)) }).then((r) => r.status)).toBe(503)

    const broken = app({}, () => Promise.reject(new Error('no sqlite here'))).app
    const failed = await call(broken, '/api/deals')
    expect(failed.status).toBe(503)
    expect(await failed.json()).toEqual({ error: 'unavailable' })
  })
})

import { describe, expect, it } from 'vitest'
import { createApp } from '../../server/app'
import { type CommunityStore, openCommunityStore } from '../../server/community/store'
import { createRoom } from '../../server/http/room'
import type { PlaceRef, ReviewInput } from '../../shared/community'

const id = (n: number) => n.toString(16).padStart(32, '0')

function clocked() {
  const clock = { at: Date.parse('2026-11-18T10:00:00Z') }
  return { clock, store: openCommunityStore(':memory:', () => clock.at, undefined, 'test-salt') }
}

const DOM: PlaceRef = { key: 'osm:way/123', name: 'Rīgas Doms', lon: 24.1049, lat: 56.9491 }

const review = (change: Partial<ReviewInput> = {}): ReviewInput => ({ place: DOM, stars: 4, nick: 'Anna', text: 'Skaista ērģeļu skaņa.', ...change })

function put(store: CommunityStore, input: ReviewInput, visitor = id(1), address = '10.0.0.1') {
  const result = store.reviews.put(input, visitor, address)
  if (!('review' in result)) throw new Error(`refused: ${result.refused}`)
  return result
}

describe('reviews store', () => {
  it('averages the stars and counts each of them', () => {
    const { store } = clocked()
    put(store, review({ stars: 5 }), id(1), '10.0.0.1')
    put(store, review({ stars: 4 }), id(2), '10.0.0.2')
    const { summary } = put(store, review({ stars: 2 }), id(3), '10.0.0.3')
    expect(summary).toEqual({ count: 3, average: 3.7, stars: [0, 1, 0, 1, 1] })
    expect(store.reviews.get({ ...DOM, key: 'osm:node/999', name: 'Else' }, null).summary).toEqual({ count: 0, average: null, stars: [0, 0, 0, 0, 0] })
  })

  it('takes one review per visitor and place: writing again changes it', () => {
    const { clock, store } = clocked()
    const first = put(store, review())
    clock.at += 60_000
    const second = put(store, review({ stars: 2, text: 'Changed my mind' }))
    expect(second.review.id).toBe(first.review.id)
    const got = store.reviews.get(DOM, id(1))
    expect(got.reviews).toHaveLength(1)
    expect(got.mine).toMatchObject({ stars: 2, text: 'Changed my mind', mine: true, updatedAt: clock.at })
    expect(got.summary.count).toBe(1)
    expect(store.reviews.get(DOM, id(2)).mine).toBeNull()
  })

  it('lets one address write a place up to three times, under any number of browser ids', () => {
    const { store } = clocked()
    for (const n of [1, 2, 3]) put(store, review(), id(n), '10.0.0.9')
    expect(store.reviews.put(review(), id(4), '10.0.0.9')).toEqual({ refused: 'too_many' })
    // Changing one's own review is not a new one.
    expect('review' in store.reviews.put(review({ stars: 1 }), id(2), '10.0.0.9')).toBe(true)
    expect('review' in store.reviews.put(review(), id(4), '10.0.0.10')).toBe(true)
  })

  it('caps how many new reviews one address writes in a day', () => {
    const { clock, store } = clocked()
    for (let n = 0; n < 30; n++) put(store, review({ place: { ...DOM, key: `osm:node/${n + 1}`, lon: 24 + n / 100 } }), id(1), '10.0.0.1')
    expect(store.reviews.put(review({ place: { ...DOM, key: 'osm:node/500', lon: 25 } }), id(1), '10.0.0.1')).toEqual({ refused: 'too_many' })
    clock.at += 25 * 3600_000
    expect('review' in store.reviews.put(review({ place: { ...DOM, key: 'osm:node/500', lon: 25 } }), id(1), '10.0.0.1')).toBe(true)
  })

  it('refuses links, odd names and stars, and cleans the text', () => {
    const { store } = clocked()
    expect(store.reviews.put(review({ text: 'Cheap pills at https://spam.example' }), id(1), 'a')).toEqual({ refused: 'bad_request' })
    expect(store.reviews.put(review({ text: 'see www.spam.example' }), id(1), 'a')).toEqual({ refused: 'bad_request' })
    expect(store.reviews.put(review({ nick: '<script>' }), id(1), 'a')).toEqual({ refused: 'bad_request' })
    expect(store.reviews.put(review({ nick: 'A' }), id(1), 'a')).toEqual({ refused: 'bad_request' })
    expect(store.reviews.put(review({ stars: 6 }), id(1), 'a')).toEqual({ refused: 'bad_request' })
    expect(store.reviews.put(review({ stars: 3.5 }), id(1), 'a')).toEqual({ refused: 'bad_request' })
    expect(store.reviews.put(review({ text: 'x'.repeat(1001) }), id(1), 'a')).toEqual({ refused: 'too_long' })
    expect(store.reviews.put(review({ place: { ...DOM, key: 'nope' } }), id(1), 'a')).toEqual({ refused: 'bad_request' })
    expect(store.reviews.put(review({ place: { ...DOM, lon: 120 } }), id(1), 'a')).toEqual({ refused: 'bad_request' })
    const { review: kept } = put(store, review({ text: 'Good‮ evil\u0007   coffee\n\n\n\nreally', stars: 5 }))
    expect(kept.text).toBe('Good evil coffee\n\nreally')
    expect(put(store, review({ text: '' }), id(2), 'b').review.text).toBe('')
  })

  it('keeps one venue together under the names the map, OpenStreetMap and Wikidata give it', () => {
    const { store } = clocked()
    put(store, review())
    // The map's label for it, a few metres off, folded the same.
    const label: PlaceRef = { key: 'pt:rigas doms@56.9492,24.1050', name: 'RĪGAS DOMS', lon: 24.105, lat: 56.9492 }
    const got = store.reviews.get(label, null)
    expect(got.place).toBe('osm:way/123')
    expect(got.summary.count).toBe(1)
    put(store, review({ place: label }), id(2), '10.0.0.2')
    expect(store.reviews.get(DOM, null).summary.count).toBe(2)
    // The same name 200 m away is another place.
    const far: PlaceRef = { key: 'pt:rigas doms@56.9509,24.1049', name: 'Rīgas Doms', lon: 24.1049, lat: 56.9509 }
    expect(store.reviews.get(far, null)).toMatchObject({ place: far.key, summary: { count: 0 } })
  })

  it('hides a review on reports from three addresses, or the owner, and an edit does not bring it back', () => {
    const { store } = clocked()
    const { review: made } = put(store, review())
    expect(store.reviews.report(made.id, id(1), '10.0.0.1', false)).toEqual({ refused: 'own' })
    for (const n of [2, 3, 4]) expect(store.reviews.report(made.id, id(n), '10.0.0.50', false)).toEqual({ hidden: false })
    expect(store.reviews.report(made.id, id(5), '10.0.0.51', false)).toEqual({ hidden: false })
    expect(store.reviews.report(made.id, id(6), '10.0.0.52', false)).toEqual({ hidden: true })
    expect(store.reviews.get(DOM, null).reviews).toHaveLength(0)
    expect(store.reviews.get(DOM, null).summary.count).toBe(0)
    put(store, review({ stars: 5, text: 'Edited' }))
    const own = store.reviews.get(DOM, id(1))
    expect(own.reviews).toHaveLength(0)
    expect(own.mine).toMatchObject({ hidden: true, text: 'Edited' })

    const { review: other } = put(store, review(), id(7), '10.0.0.7')
    expect(store.reviews.report(other.id, id(8), '10.0.0.8', true)).toEqual({ hidden: true })
    expect(store.reviews.report(999, id(8), '10.0.0.8', false)).toBeNull()
  })

  it('lets the writer or the owner delete a review, nobody else', () => {
    const { store } = clocked()
    const { review: made } = put(store, review())
    expect(store.reviews.remove(made.id, id(2), false)).toBe('forbidden')
    expect(store.reviews.remove(made.id, id(1), false)).toBe('removed')
    expect(store.reviews.remove(made.id, id(1), false)).toBe('not_found')
    const { review: again } = put(store, review(), id(3), '10.0.0.3')
    expect(store.reviews.remove(again.id, id(9), true)).toBe('removed')
  })

  it('keeps a hidden review hidden when its writer deletes it and posts it again', () => {
    const { store } = clocked()
    const { review: made } = put(store, review())
    expect(store.reviews.report(made.id, id(9), '10.0.0.9', true)).toEqual({ hidden: true })
    expect(store.reviews.remove(made.id, id(1), false)).toBe('removed')
    expect(store.reviews.get(DOM, id(1)).mine).toBeNull()
    expect(store.reviews.remove(made.id, id(1), false)).toBe('not_found')
    const { review: back } = put(store, review())
    expect(back).toMatchObject({ id: made.id, hidden: true })
    expect(store.reviews.get(DOM, null).reviews).toHaveLength(0)
    expect(store.reviews.get(DOM, null).summary.count).toBe(0)
  })

  it('lists the rated places, the most reviewed first, and finds them by a part of the name', () => {
    const { store } = clocked()
    const PILS: PlaceRef = { key: 'osm:way/456', name: 'Rīgas pils', lon: 24.1009, lat: 56.9509 }
    put(store, review({ stars: 5 }), id(1), '10.0.0.1')
    put(store, review({ stars: 2 }), id(2), '10.0.0.2')
    put(store, review({ place: PILS, stars: 4 }), id(1), '10.0.0.1')
    const all = store.reviews.places()
    expect(all.total).toBe(2)
    expect(all.places.map((p) => [p.name, p.count, p.average])).toEqual([
      ['Rīgas Doms', 2, 3.5],
      ['Rīgas pils', 1, 4],
    ])
    expect(store.reviews.places('PILS').places.map((p) => p.key)).toEqual([PILS.key])
    expect(store.reviews.places('%').total).toBe(0)
    // A hidden review is not counted, and a place left with none is not listed.
    store.reviews.report(store.reviews.get(PILS, null).reviews[0].id, id(9), '10.0.0.9', true)
    expect(store.reviews.places().places.map((p) => p.key)).toEqual([DOM.key])
  })

  it('pages the list newest first', () => {
    const { store } = clocked()
    for (let n = 1; n <= 25; n++) put(store, review({ stars: (n % 5) + 1 }), id(n), `10.0.1.${n}`)
    const first = store.reviews.get(DOM, null)
    expect(first.reviews).toHaveLength(20)
    expect(first.more).toBe(true)
    const next = store.reviews.get(DOM, null, first.reviews.at(-1)!.id)
    expect(next.reviews).toHaveLength(5)
    expect(next.more).toBe(false)
    expect(next.reviews[0].id).toBeLessThan(first.reviews.at(-1)!.id)
  })
})

describe('reviews over HTTP', () => {
  const call = async (app: ReturnType<typeof createApp>, path: string, init?: RequestInit) => app.request(path, init)

  const headers = (visitor: string | null, address = '203.0.113.5'): Record<string, string> => ({
    'content-type': 'application/json',
    'x-forwarded-for': address,
    ...(visitor ? { 'x-visitor': visitor } : {}),
  })

  function app(env: NodeJS.ProcessEnv = {}) {
    const { store } = clocked()
    return createApp({ clientDir: null, community: store, room: createRoom(), env })
  }

  const query = `key=${encodeURIComponent(DOM.key)}&name=${encodeURIComponent(DOM.name)}&lon=${DOM.lon}&lat=${DOM.lat}`

  it('writes, reads, reports and deletes', async () => {
    const server = app()
    const sent = await call(server, '/api/reviews', { method: 'PUT', headers: headers(id(1)), body: JSON.stringify(review()) })
    expect(sent.status).toBe(200)
    const { review: made } = (await sent.json()) as { review: { id: number } }

    const read = await call(server, `/api/reviews?${query}`, { headers: headers(id(1)) })
    expect(read.headers.get('cache-control')).toBe('no-store')
    expect(await read.json()).toMatchObject({ place: DOM.key, summary: { count: 1, average: 4 }, mine: { id: made.id, mine: true } })
    expect(await call(server, '/api/reviews?key=nope&name=x&lon=24&lat=56').then((r) => r.status)).toBe(400)
    expect(await call(server, `/api/reviews?${query}&before=-1`).then((r) => r.status)).toBe(400)

    expect(await call(server, `/api/reviews/${made.id}/report`, { method: 'POST', headers: headers(id(1)) }).then((r) => r.status)).toBe(403)
    expect(await call(server, `/api/reviews/${made.id}/report`, { method: 'POST', headers: headers(id(2)) }).then((r) => r.json())).toEqual({ hidden: false })
    expect(await call(server, `/api/reviews/${made.id}`, { method: 'DELETE', headers: headers(id(2)) }).then((r) => r.status)).toBe(403)
    expect(await call(server, `/api/reviews/${made.id}`, { method: 'DELETE', headers: headers(id(1)) }).then((r) => r.status)).toBe(204)
    expect(await call(server, `/api/reviews/${made.id}`, { method: 'DELETE', headers: headers(id(1)) }).then((r) => r.status)).toBe(404)
  })

  it('lists the rated places', async () => {
    const server = app()
    await call(server, '/api/reviews', { method: 'PUT', headers: headers(id(1)), body: JSON.stringify(review()) })
    const res = await call(server, '/api/reviews/places?q=doms')
    expect(res.headers.get('cache-control')).toBe('public, max-age=30')
    expect(await res.json()).toMatchObject({ total: 1, places: [{ key: DOM.key, name: DOM.name, count: 1, average: 4 }] })
    expect(await call(server, '/api/reviews/places?offset=-1').then((r) => r.status)).toBe(400)
  })

  it('asks who is writing, and how much', async () => {
    const server = app()
    expect(await call(server, '/api/reviews', { method: 'PUT', headers: headers(null), body: JSON.stringify(review()) }).then((r) => r.status)).toBe(400)
    const huge = await call(server, '/api/reviews', { method: 'PUT', headers: headers(id(1)), body: JSON.stringify(review({ text: 'x'.repeat(5000) })) })
    expect(huge.status).toBe(413)
    expect(await huge.json()).toEqual({ error: 'too_long' })
  })

  it('limits how fast one address writes', async () => {
    const server = app()
    const statuses: number[] = []
    for (let n = 0; n < 11; n++) statuses.push(await call(server, '/api/reviews', { method: 'PUT', headers: headers(id(n + 1), '198.51.100.7'), body: '{}' }).then((r) => r.status))
    expect(statuses.slice(0, 10).every((status) => status === 400)).toBe(true)
    expect(statuses[10]).toBe(429)
  })

  it('shuts on COMMUNITY_DISABLED', async () => {
    const res = await call(app({ COMMUNITY_DISABLED: '1' }), `/api/reviews?${query}`)
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'closed' })
  })
})

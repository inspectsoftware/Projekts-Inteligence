import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { fromOpenPrice, importOpenPrices } from '../../server/community/openPrices'
import { openCommunityStore } from '../../server/community/store'

const fixture = readFileSync(new URL('../fixtures/openprices.riga.json', import.meta.url), 'utf8')
/** The day after the newest price in the fixture was seen. */
const NOW = Date.parse('2026-08-25T09:00:00Z')

describe('Open Prices import', () => {
  it('turns a discounted shelf price into a deal that says where it is from', () => {
    const [first] = JSON.parse(fixture).items
    expect(fromOpenPrice(first, '2026-08-25')).toMatchObject({
      shop: 'Rimi Hyper',
      product: 'Fanta Zero Sugar',
      priceCents: 69,
      oldCents: 99,
      country: 'LV',
      validFrom: '2026-08-24',
      validTo: '2026-08-31',
      place: 'osm:node/7356598853',
      sourceId: 'op:317122',
    })
    // Seen too long ago to still hold, not in euro, or not in the three countries: left out.
    expect(fromOpenPrice(first, '2026-09-10')).toBeNull()
    expect(fromOpenPrice({ ...first, currency: 'PLN' }, '2026-08-25')).toBeNull()
    expect(fromOpenPrice({ ...first, location: { ...first.location, osm_address_country_code: 'FI' } }, '2026-08-25')).toBeNull()
  })

  it('asks around each town, sends nothing but where and since when, and keeps each price once', async () => {
    const store = openCommunityStore(':memory:', () => NOW, undefined, 'salt')
    const fetchImpl = vi.fn(async () => new Response(fixture, { headers: { 'content-type': 'application/json' } }))
    await importOpenPrices(store, () => NOW, fetchImpl, 0)
    expect(fetchImpl).toHaveBeenCalledTimes(8)
    const url = new URL(String((fetchImpl.mock.calls[0] as unknown[])[0]))
    expect(url.origin).toBe('https://prices.openfoodfacts.org')
    expect([...url.searchParams.keys()].sort()).toEqual(['date__gte', 'lat', 'lon', 'order_by', 'price_is_discounted', 'radius_km', 'size'])
    const { deals, total } = store.deals.search({ sort: 'new' })
    // Eight answers, all the same: each price is kept once. Only the one seen yesterday still holds today.
    expect(total).toBe(1)
    expect(deals[0]).toMatchObject({ source: 'openprices', sourceUrl: 'https://prices.openfoodfacts.org/prices/317122' })
  })
})

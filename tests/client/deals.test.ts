import { describe, expect, it } from 'vitest'
import { boundsToBBox, dealsQuery, discountPercent, formatAverage, formatDay, formatPrice, placeQuery, starBars } from '../../src/runtime/community'

describe('deal helpers', () => {
  it('writes euros the way each language does', () => {
    expect(formatPrice(1.99, 'en-GB')).toBe('€1.99')
    expect(formatPrice(1.99, 'lv-LV').replace(/\s/g, ' ')).toBe('1,99 €')
    expect(formatDay('2026-11-24', 'lv-LV')).toMatch(/^24\.11\.?$/)
  })

  it('works out the discount in whole per cent, or none', () => {
    expect(discountPercent(0.99, 1.29)).toBe(23)
    expect(discountPercent(1, 2)).toBe(50)
    expect(discountPercent(1, null)).toBeNull()
    expect(discountPercent(2, 1)).toBeNull()
  })

  it('leaves the defaults out of the query', () => {
    expect(dealsQuery({ q: '  piens ', country: 'all', sort: 'discount' })).toBe('q=piens')
    expect(dealsQuery({ country: 'EE', sort: 'ending', offset: 20, place: 'osm:node/1' })).toBe('country=EE&place=osm%3Anode%2F1&sort=ending&offset=20')
    expect(dealsQuery({ country: ['LV', 'EE'] })).toBe('country=LV%2CEE')
    expect(dealsQuery({ country: ['LV', 'LT', 'EE'] })).toBe('')
    expect(dealsQuery({ bbox: [24.1234567, 56.9, 24.2, 57.0000001] })).toBe('bbox=24.12346%2C56.9%2C24.2%2C57')
  })

  it('turns the map bounds into a box inside the world', () => {
    const bounds = { getWest: () => -190, getSouth: () => 56.9, getEast: () => 24.2, getNorth: () => 95 }
    expect(boundsToBBox(bounds)).toEqual([-180, 56.9, 24.2, 90])
  })
})

describe('review helpers', () => {
  it('writes an average with one decimal, and scales the bars to the most given', () => {
    expect(formatAverage(4.3, 'lv-LV')).toBe('4,3')
    expect(formatAverage(4, 'en-GB')).toBe('4.0')
    expect(starBars([0, 1, 0, 2, 4])).toEqual([0, 0.25, 0, 0.5, 1])
    expect(starBars([0, 0, 0, 0, 0])).toEqual([0, 0, 0, 0, 0])
  })

  it('names the place in the query', () => {
    const query = new URLSearchParams(placeQuery({ key: 'pt:doms@56.9491,24.1049', name: 'Doms', lon: 24.1049, lat: 56.9491 }, 7))
    expect(Object.fromEntries(query)).toEqual({ key: 'pt:doms@56.9491,24.1049', name: 'Doms', lon: '24.1049', lat: '56.9491', before: '7' })
  })
})

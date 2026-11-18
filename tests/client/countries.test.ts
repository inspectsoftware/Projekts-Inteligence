import { describe, expect, it } from 'vitest'
import { allPicked, fromOldCountry, toggleCountry } from '../../src/lib/countries'

const EVERY = ['LV', 'EE', 'LT'] as const

describe('the country filter', () => {
  it('works like checkboxes under an "All" box', () => {
    // All off, then LV, then EE: Latvia and Estonia. LV again: Estonia alone.
    const none = toggleCountry(EVERY, 'all', EVERY)
    expect(none).toEqual([])
    const lv = toggleCountry(none, 'LV', EVERY)
    expect(lv).toEqual(['LV'])
    const both = toggleCountry(lv, 'EE', EVERY)
    expect(both).toEqual(['LV', 'EE'])
    expect(toggleCountry(both, 'LV', EVERY)).toEqual(['EE'])
  })

  it('turns every country on from part of them, and lights "All" once all are on', () => {
    expect(toggleCountry(['EE'], 'all', EVERY)).toEqual(['LV', 'EE', 'LT'])
    expect(allPicked(toggleCountry(['LT', 'LV'], 'EE', EVERY), EVERY)).toBe(true)
    // From all of them, one click takes one away.
    expect(toggleCountry(EVERY, 'EE', EVERY)).toEqual(['LV', 'LT'])
  })

  it('reads a filter remembered from the one-country days', () => {
    expect(fromOldCountry('all', EVERY)).toEqual(['LV', 'EE', 'LT'])
    expect(fromOldCountry('EE', EVERY)).toEqual(['EE'])
    expect(fromOldCountry(undefined, EVERY)).toEqual(['LV', 'EE', 'LT'])
    expect(fromOldCountry(['LT', 'XX'], EVERY)).toEqual(['LT'])
  })
})

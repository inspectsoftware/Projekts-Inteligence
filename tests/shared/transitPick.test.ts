import { describe, expect, it } from 'vitest'
import { AGGREGATED } from '../../shared/adapters/transit'
import { COUNTRIES, NETWORK_COUNTRY, TRAIN_COUNTRIES, canonical, inRegion, isTicked, parsePick, pickQuery, picked, servedCounts, toggleRegion, trainShown } from '../../shared/transitPick'
import { NETWORKS } from '../../server/feeds/transit'
import { SCHEDULED_NETWORKS } from '../../server/transit/scheduled'

describe('transit pick', () => {
  it('knows the country of every network the feed reads', () => {
    const names = [...NETWORKS, ...SCHEDULED_NETWORKS, ...Object.values(AGGREGATED)].map((network) => network.name)
    expect(names.filter((name) => !NETWORK_COUNTRY[name])).toEqual([])
  })

  it('reads back what it writes, in one order', () => {
    expect(pickQuery({ tram: ['LV'], bus: ['all'] })).toBe('bus:all,tram:LV')
    expect(parsePick('tram:Rīga,bus:all')).toEqual({ bus: ['all'], tram: ['Rīga'] })
    expect(parsePick('')).toEqual({})
    expect(parsePick('ship:LV')).toBeNull()
    expect(parsePick('bus')).toBeNull()
    expect(parsePick('bus:LV;zzz')).toBeNull()
    // Several places per kind, in one order whatever the order of the ticks: one copy on the server.
    expect(pickQuery({ bus: ['Kaunas', 'EE', 'Rīga', 'Tallinn'] })).toBe('bus:EE;Rīga;Kaunas')
    expect(parsePick('bus:Kaunas;EE;Rīga')).toEqual({ bus: ['EE', 'Rīga', 'Kaunas'] })
    expect(pickQuery({ bus: ['LV', 'EE', 'LT'], tram: [] })).toBe('bus:all')
    // Every town of every kind ticked alone still reads back.
    const towns = Object.keys(NETWORK_COUNTRY).filter((town) => town !== 'Rīga')
    expect(parsePick(pickQuery({ bus: towns, tram: towns, trolleybus: towns, minibus: towns }))?.minibus).toHaveLength(towns.length)
  })

  it('picks by kind, by country and by town', () => {
    const bus = { props: { network: 'Kaunas', mode: 'bus' as const } }
    expect(picked(bus, { bus: ['LT'] })).toBe(true)
    expect(picked(bus, { bus: ['LV'] })).toBe(false)
    expect(picked(bus, { tram: ['all'] })).toBe(false)
    expect(inRegion('Kaunas', undefined, 'Kaunas')).toBe(true)
    expect(inRegion('Kaunas', undefined, 'Vilnius')).toBe(false)
    expect(picked(bus, { bus: ['Vilnius', 'Kaunas'] })).toBe(true)
    expect(picked(bus, { bus: ['EE', 'Vilnius'] })).toBe(false)
    expect(picked(bus, { bus: [] })).toBe(false)
  })

  it('ticks places as a checklist, by the rule of the country filters', () => {
    const towns = { LV: ['Liepāja', 'Rīga'], LT: ['Kaunas', 'Vilnius'], EE: ['Tallinn'] } as const
    const click = (regions: string[], region: string) => toggleRegion(regions, region, COUNTRIES, (country) => towns[country])
    // All off, then Latvia, then Estonia: both. Latvia again: Estonia alone. All: every country.
    expect(click(['all'], 'all')).toEqual([])
    expect(click(click([], 'LV'), 'EE')).toEqual(['LV', 'EE'])
    expect(click(['LV', 'EE'], 'LV')).toEqual(['EE'])
    expect(click(['EE', 'Kaunas'], 'all')).toEqual(['all'])
    // Towns add up and come off again; one more town does not untick another.
    expect(click(click([], 'Kaunas'), 'Rīga')).toEqual(['Rīga', 'Kaunas'])
    expect(click(['Rīga', 'Kaunas'], 'Kaunas')).toEqual(['Rīga'])
    // A country ticked takes its towns in; a town of it unticked leaves the rest of the country's towns.
    expect(click(['Kaunas', 'EE'], 'LT')).toEqual(['LT', 'EE'])
    expect(click(['LV'], 'Rīga')).toEqual(['Liepāja'])
    expect(click(['all'], 'Tallinn')).toEqual(['LV', 'LT'])
    // The last of a country's towns ticked ticks the country.
    expect(click(['Liepāja'], 'Rīga')).toEqual(['LV'])
    expect(click(['LV', 'LT'], 'EE')).toEqual(['all'])
    expect(isTicked(['LV'], 'Rīga')).toBe(true)
    expect(isTicked(['Rīga'], 'LV')).toBe(false)
    expect(isTicked(['LV', 'LT', 'EE'], 'all')).toBe(true)
    expect(canonical(['LV', 'Rīga', 'Kaunas'])).toEqual(['LV', 'Kaunas'])
  })

  it('ticks trains by country', () => {
    const elron = { props: { operator: 'elron' } }
    const vivi = { props: { operator: 'vivi' } }
    expect(toggleRegion(['all'], 'LV', TRAIN_COUNTRIES, () => [])).toEqual(TRAIN_COUNTRIES.filter((country) => country !== 'LV'))
    expect(trainShown(elron, ['EE'])).toBe(true)
    expect(trainShown(vivi, ['EE'])).toBe(false)
    expect(trainShown(vivi, ['all'])).toBe(true)
    expect(trainShown(vivi, [])).toBe(false)
  })

  it('counts each kind of each town', () => {
    const vehicle = (network: string, mode: 'bus' | 'tram') => ({ props: { network, mode } })
    expect(servedCounts([vehicle('Rīga', 'tram'), vehicle('Rīga', 'bus'), vehicle('Rīga', 'tram')])).toEqual({ 'bus|Rīga': 1, 'tram|Rīga': 2 })
  })
})

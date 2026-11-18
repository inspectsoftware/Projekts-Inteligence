/*
 * Which public transport a visitor asked to see: per kind, the countries and towns' networks ticked
 * in the menu's checklist. The client sends it with each poll of the transit feed (?pick=), so the server
 * leaves out the kinds and towns nobody asked for, and the map draws only those.
 */
import type { TransitMode } from './adapters/transit'

export type Country = 'LV' | 'LT' | 'EE'
export const COUNTRIES: readonly Country[] = ['LV', 'LT', 'EE']

/** "all", a country code, or one network by its name ("Rīga"). */
export type Region = string

export const TRANSIT_MODES: readonly TransitMode[] = ['bus', 'tram', 'trolleybus', 'minibus']

/** The country of each network the transit feed reads (server/feeds/transit.ts, server/transit/scheduled.ts, AGGREGATED). */
export const NETWORK_COUNTRY: Readonly<Record<string, Country>> = {
  'Rīga': 'LV',
  'Liepāja': 'LV',
  'Rēzekne': 'LV',
  'Regional buses': 'LV',
  'Jūrmala': 'LV',
  'Daugavpils': 'LV',
  'Jelgava': 'LV',
  'Valmiera': 'LV',
  'Ventspils': 'LV',
  'Jēkabpils': 'LV',
  'Tallinn': 'EE',
  'Tartu': 'EE',
  'Harju County': 'EE',
  'Läänemaa and Saaremaa': 'EE',
  'Pärnu': 'EE',
  'Narva': 'EE',
  'Kohtla-Järve': 'EE',
  'Rakvere': 'EE',
  'Vilnius': 'LT',
  'Kaunas': 'LT',
  'Klaipėda': 'LT',
  'Panevėžys': 'LT',
  'Šiauliai': 'LT',
  'Alytus': 'LT',
  'Druskininkai': 'LT',
  'Druskininkai and Alytus region': 'LT',
  'Tauragė region': 'LT',
  'Marijampolė': 'LT',
  'Palanga': 'LT',
  'Visaginas': 'LT',
  'Neringa': 'LT',
  'Elektrėnai': 'LT',
  'Kėdainiai district': 'LT',
  'Jonava district': 'LT',
  'Plungė district': 'LT',
  'Telšiai district': 'LT',
  'Vilnius district': 'LT',
  'Varėna district': 'LT',
  'Lazdijai district': 'LT',
  'Mažeikiai district': 'LT',
  'Ukmergė district': 'LT',
  'Utena district': 'LT',
  'Rokiškis district': 'LT',
  'Biržai district': 'LT',
  'Kretinga district': 'LT',
  'Radviliškis district': 'LT',
  'Anykščiai district': 'LT',
  'Lithuanian intercity buses': 'LT',
  'Kaunas district': 'LT',
  'Birštonas': 'LT',
  'BBus': 'LT',
}

/** Whether a network lies in a region. */
export function inRegion(network: string, country: Country | undefined, region: Region): boolean {
  if (region === 'all') return true
  if ((COUNTRIES as readonly string[]).includes(region)) return (country ?? NETWORK_COUNTRY[network]) === region
  return network === region
}

/** Where one kind is shown: the countries and towns ticked in the menu, "all" for every country. */
export type Regions = readonly Region[]

/** The kinds shown, each with its ticked regions. A kind left out, or with none ticked, is not shown. */
export type TransitPick = Partial<Record<TransitMode, Regions>>

/** The countries trains are told apart in (trainCountry). */
export const TRAIN_COUNTRIES: readonly Country[] = ['LV', 'LT', 'EE']

const isTown = (region: string) => Object.hasOwn(NETWORK_COUNTRY, region)
const isCountry = (region: string, every: readonly Country[]) => (every as readonly string[]).includes(region)

/** Ticks in one order: the countries, then the towns outside them in NETWORK_COUNTRY's order; "all" alone when every country is. */
function ordered(countries: readonly Country[], towns: Regions, every: readonly Country[]): Region[] {
  if (every.every((country) => countries.includes(country))) return ['all']
  return [...every.filter((country) => countries.includes(country)), ...Object.keys(NETWORK_COUNTRY).filter((town) => towns.includes(town) && !countries.includes(NETWORK_COUNTRY[town]))]
}

const tickedCountries = (regions: Regions, every: readonly Country[]) => every.filter((country) => regions.includes('all') || regions.includes(country))

/** The ticks in their one order, so one choice is one copy on the server (server/core/cache.ts). */
export const canonical = (regions: Regions, every: readonly Country[] = COUNTRIES): Region[] => ordered(tickedCountries(regions, every), regions.filter(isTown), every)

/** Whether every country is ticked: nothing is left out. */
export const wholeBaltic = (regions: Regions | undefined, every: readonly Country[] = COUNTRIES): boolean => canonical(regions ?? [], every)[0] === 'all'

/** Whether a row of the checklist is ticked: "all", a country, or a town (ticked with its country too). */
export function isTicked(regions: Regions, region: Region, every: readonly Country[] = COUNTRIES): boolean {
  const countries = tickedCountries(regions, every)
  if (region === 'all') return countries.length === every.length
  if (isCountry(region, every)) return countries.includes(region as Country)
  return regions.includes(region) || countries.includes(NETWORK_COUNTRY[region])
}

/**
 * What a click on a row of the checklist makes of the ticks, by the rule of the country filters
 * (src/lib/countries.ts): "All" ticks every country, or none when they all are; a country ticks or
 * unticks itself with its towns; a town ticks itself alone. A town of a ticked country unticks
 * itself and leaves the rest of `townsIn` ticked, and the last of `townsIn` ticked ticks its country.
 */
export function toggleRegion(regions: Regions, region: Region, every: readonly Country[], townsIn: (country: Country) => readonly string[]): Region[] {
  const countries = tickedCountries(regions, every)
  const towns = regions.filter(isTown)
  if (region === 'all') return countries.length === every.length ? [] : ['all']
  if (isCountry(region, every)) {
    const on = countries.includes(region as Country)
    return ordered(
      on ? countries.filter((each) => each !== region) : [...countries, region as Country],
      towns.filter((town) => NETWORK_COUNTRY[town] !== region),
      every,
    )
  }
  const country = NETWORK_COUNTRY[region]
  if (!country || !every.includes(country)) return [...regions]
  if (countries.includes(country)) {
    return ordered(
      countries.filter((each) => each !== country),
      [...towns, ...townsIn(country).filter((town) => town !== region)],
      every,
    )
  }
  const next = towns.includes(region) ? towns.filter((town) => town !== region) : [...towns, region]
  const all = townsIn(country)
  return ordered(all.length > 1 && all.every((town) => next.includes(town)) ? [...countries, country] : countries, next, every)
}

/** As ?pick= carries it: "bus:all,tram:LV;Rīga". A kind with nothing ticked is left out; empty: nothing at all. */
export const pickQuery = (pick: TransitPick): string =>
  TRANSIT_MODES.map((mode) => [mode, canonical(pick[mode] ?? [])] as const)
    .filter(([, regions]) => regions.length > 0)
    .map(([mode, regions]) => `${mode}:${regions.join(';')}`)
    .join(',')

const isRegion = (region: string) => region === 'all' || isCountry(region, COUNTRIES) || isTown(region)

/** ?pick= read back, each kind's ticks in their one order; null when it is not one. */
export function parsePick(text: string): TransitPick | null {
  // Every network of every kind, each ticked alone, is some 2700 characters.
  if (text.length > 4000) return null
  const pick: TransitPick = {}
  for (const part of text ? text.split(',') : []) {
    const cut = part.indexOf(':')
    const mode = part.slice(0, cut) as TransitMode
    const regions = part.slice(cut + 1).split(';')
    // Only regions there are: each other string would be one more copy of the feed to keep (server/core/cache.ts).
    if (cut < 0 || !TRANSIT_MODES.includes(mode) || !regions.every(isRegion)) return null
    pick[mode] = canonical(regions)
  }
  return pick
}

/** Whether a vehicle is among those picked. */
export function picked(vehicle: { props: { network: string; mode: TransitMode } }, pick: TransitPick): boolean {
  return (pick[vehicle.props.mode] ?? []).some((region) => inRegion(vehicle.props.network, undefined, region))
}

/** How many of each kind each network has on the road, by "mode|network", in one order. */
export function servedCounts(vehicles: readonly { props: { network: string; mode: TransitMode } }[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const { props } of vehicles) counts[`${props.mode}|${props.network}`] = (counts[`${props.mode}|${props.network}`] ?? 0) + 1
  return Object.fromEntries(Object.entries(counts).toSorted(([a], [b]) => (a < b ? -1 : 1)))
}

/** North of this, LTG Link's Vilnius–Rīga train is in Latvia (the border on its line is by Meitene, Joniškis 56.23° N is Lithuania's last station). */
const LTG_IN_LATVIA_LAT = 56.4

/** A train's country: Elron's are Estonia's, LTG Link's Lithuania's until they cross into Latvia, every other one Vivi's in Latvia. */
export const trainCountry = (train: { lat?: number; props: { operator?: string } }): Country =>
  train.props.operator === 'elron' ? 'EE' : train.props.operator === 'ltg' && !((train.lat ?? 0) > LTG_IN_LATVIA_LAT) ? 'LT' : 'LV'

/** Whether a train is in a country ticked for trains. */
export const trainShown = (train: { lat?: number; props: { operator?: string } }, regions: Regions): boolean => isTicked(regions, trainCountry(train), TRAIN_COUNTRIES)

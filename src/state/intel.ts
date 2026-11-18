import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { EscalationLevel } from '../../shared/feeds'
import { fromOldCountry } from '../lib/countries'

export type IntelSort = 'importance' | 'latest'
export type IntelCountry = 'LV' | 'LT' | 'EE'
export const INTEL_COUNTRIES: readonly IntelCountry[] = ['LV', 'LT', 'EE']

interface IntelState {
  sort: IntelSort
  /** The countries whose headlines are shown; all three is no filter (src/lib/countries.ts). */
  countries: readonly IntelCountry[]
  /** Headlines below this level are left out. */
  minLevel: EscalationLevel
  setSort(sort: IntelSort): void
  setCountries(countries: readonly IntelCountry[]): void
  setMinLevel(minLevel: EscalationLevel): void
}

/** How the Security news list is ordered and narrowed down. Kept across reloads. */
export const useIntel = create<IntelState>()(
  persist(
    (set) => ({
      sort: 'importance',
      countries: INTEL_COUNTRIES,
      minLevel: 0,
      setSort: (sort) => set({ sort }),
      setCountries: (countries) => set({ countries }),
      setMinLevel: (minLevel) => set({ minLevel }),
    }),
    {
      name: 'pwh-intel',
      version: 2,
      // Version 1 had one country or 'all'.
      migrate: (old, version) => {
        const kept = (old ?? {}) as Record<string, unknown>
        return (version >= 2 ? kept : { ...kept, countries: fromOldCountry(kept.country, INTEL_COUNTRIES) }) as unknown as IntelState
      },
    },
  ),
)

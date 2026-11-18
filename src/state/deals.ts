import { create } from 'zustand'
import { DEAL_COUNTRIES, type DealCountry, type DealInput, type DealSort } from '../../shared/community'
import type { BBox } from '../../shared/region'

/** A deal being written: what the place card or the form has filled in so far, and the place's name to show. */
export type DealDraft = Partial<DealInput> & { placeName?: string }

interface DealsState {
  query: string
  /** The countries shown; all three is no filter (src/lib/countries.ts). */
  countries: readonly DealCountry[]
  sort: DealSort
  /** Only the deals inside the map's view. */
  inView: boolean
  /** Only the deals at one shop, as picked on the map: its name, and a box around its door. */
  at: { label: string; bbox: BBox } | null
  /** The form is open while there is one. */
  draft: DealDraft | null
  /** Changes after every add, report or delete, so the list and the markers ask again. A time, not a count: a count starts over on reload and would hit a marker address the browser still has cached. */
  version: number
  set(change: Partial<Pick<DealsState, 'query' | 'countries' | 'sort' | 'inView' | 'at'>>): void
  startDraft(prefill?: DealDraft): void
  closeDraft(): void
  bump(): void
}

export const useDeals = create<DealsState>()((set) => ({
  query: '',
  countries: DEAL_COUNTRIES,
  sort: 'discount',
  inView: false,
  at: null,
  draft: null,
  version: 0,
  set: (change) => set(change),
  startDraft: (prefill = {}) => set({ draft: prefill }),
  closeDraft: () => set({ draft: null }),
  bump: () => set((state) => ({ version: Math.max(Date.now(), state.version + 1) })),
}))

import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { LayerGroup } from '../layers/types'

/** One group folded or unfolded: the rest stay as they were. */
export function toggleFold(folded: readonly LayerGroup[], group: LayerGroup): LayerGroup[] {
  return folded.includes(group) ? folded.filter((g) => g !== group) : [...folded, group]
}

interface LayerFoldState {
  /** The groups of the Layers window folded away. Every group is open on a first visit. */
  folded: LayerGroup[]
  toggle(group: LayerGroup): void
}

/** Which groups of the Layers window are folded, kept for the next visit. */
export const useLayerFolds = create<LayerFoldState>()(
  persist(
    (set) => ({
      folded: [],
      toggle: (group) => set((s) => ({ folded: toggleFold(s.folded, group) })),
    }),
    { name: 'pwh-layer-folds', version: 1, partialize: (s) => ({ folded: s.folded }) },
  ),
)

import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { Region, Regions, TransitPick } from '../../shared/transitPick'
import { TRANSIT_MODES } from '../../shared/transitPick'

interface LayersState {
  /** Explicit choices only; a layer the user never touched follows its own default. */
  visible: Record<string, boolean>
  toggle(id: string, defaultOn: boolean): void
  /** Kinds of public transport (bus, tram…) left out of their layer. */
  hiddenModes: Record<string, boolean>
  setModeHidden(mode: string, hidden: boolean): void
  /** Where each kind (bus, tram… and train) is shown: the countries and towns ticked; "all" where not set. */
  modeRegion: Record<string, Regions>
  setModeRegion(mode: string, regions: Regions): void
}

export const useLayers = create<LayersState>()(
  persist(
    (set) => ({
      visible: {},
      hiddenModes: {},
      modeRegion: {},
      setModeRegion: (mode, regions) => set((state) => ({ modeRegion: { ...state.modeRegion, [mode]: regions } })),
      setModeHidden: (mode, hidden) => set((state) => ({ hiddenModes: { ...state.hiddenModes, [mode]: hidden } })),
      toggle: (id, defaultOn) =>
        set((state) => ({ visible: { ...state.visible, [id]: !(state.visible[id] ?? defaultOn) } })),
    }),
    {
      name: 'pwh-layers',
      version: 2,
      // Version 1 held one region per kind ("all", a country or a town): the same, ticked alone.
      migrate: (old, version) => {
        const state = old as Partial<LayersState> & { modeRegion?: Record<string, Region | Regions> }
        if (version < 2 && state.modeRegion) state.modeRegion = Object.fromEntries(Object.entries(state.modeRegion).map(([mode, region]) => [mode, typeof region === 'string' ? [region] : region]))
        return state as LayersState
      },
    },
  ),
)

export function isLayerOn(visible: Record<string, boolean>, id: string, defaultOn: boolean): boolean {
  return visible[id] ?? defaultOn
}

/** The kinds of public transport shown and where, as the transit feed is asked for them. */
export function transitPick({ hiddenModes, modeRegion }: Pick<LayersState, 'hiddenModes' | 'modeRegion'>): TransitPick {
  return Object.fromEntries(TRANSIT_MODES.filter((mode) => !hiddenModes[mode]).map((mode) => [mode, regionsOf(modeRegion, mode)]))
}

const EVERYWHERE: Regions = ['all']

/** The countries and towns ticked for one kind: every country where nothing was ticked yet. One array, so a store selector can return it. */
export const regionsOf = (modeRegion: Record<string, Regions>, mode: string): Regions => modeRegion[mode] ?? EVERYWHERE

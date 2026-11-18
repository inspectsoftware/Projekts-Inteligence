import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Map as MapLibreMap } from 'maplibre-gl'
import { ownFeatures } from '../../src/map/ownFeatures'
import { OWN_SOURCE } from '../../src/map/ownStyle'
import { runSliced } from '../../src/map/sliced'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('work done a slice at a time', () => {
  function* counting(into: number[], n: number): Generator<unknown, void> {
    for (let i = 0; i < n; i++) {
      into.push(i)
      // Each step longer than a slice: one step to a slice.
      vi.advanceTimersByTime(5)
      yield
    }
  }

  it('goes on in later tasks until the work is done', () => {
    vi.useFakeTimers()
    vi.stubGlobal('window', globalThis)
    const done: number[] = []
    runSliced(counting(done, 5))
    expect(done.length).toBeLessThan(5)
    vi.runAllTimers()
    expect(done).toEqual([0, 1, 2, 3, 4])
  })

  it('does no more once stopped', () => {
    vi.useFakeTimers()
    vi.stubGlobal('window', globalThis)
    const done: number[] = []
    const stop = runSliced(counting(done, 5))
    const before = done.length
    stop()
    vi.runAllTimers()
    expect(done.length).toBe(before)
  })
})

describe('our tiles features kept between moves', () => {
  function fakeMap(): { map: MapLibreMap; features: { id: number }[]; tile: () => void } {
    let onData: ((e: { sourceId?: string; tile?: unknown }) => void) | undefined
    const state = { features: [{ id: 1 }, { id: 2 }, { id: 3 }] }
    const map = {
      on: (_: string, fn: typeof onData) => (onData = fn),
      querySourceFeatures: () => state.features.map((f) => ({ ...f })),
    } as unknown as MapLibreMap
    return {
      map,
      get features() {
        return state.features
      },
      set features(next) {
        state.features = next
      },
      tile: () => onData?.({ sourceId: OWN_SOURCE, tile: {} }),
    }
  }

  it('gives the same features while the tiles are the same', () => {
    const m = fakeMap()
    const first = ownFeatures(m.map, 'road')
    expect(ownFeatures(m.map, 'road')).toBe(first)
  })

  it('reads them again once a tile comes in', () => {
    const m = fakeMap()
    const first = ownFeatures(m.map, 'road')
    m.tile()
    expect(ownFeatures(m.map, 'road')).not.toBe(first)
  })

  it('reads them again when a middle feature differs, with no tile told of', () => {
    const m = fakeMap()
    const first = ownFeatures(m.map, 'road')
    m.features = [{ id: 1 }, { id: 7 }, { id: 3 }]
    expect(ownFeatures(m.map, 'road')).not.toBe(first)
  })
})

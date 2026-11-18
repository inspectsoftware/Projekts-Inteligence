import { afterEach, describe, expect, it, vi } from 'vitest'
import { toggleFold } from '../../src/state/layerFolds'

describe('folding the groups of the Layers window', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('folds and unfolds one group, leaving the others as they were', () => {
    expect(toggleFold([], 'air')).toEqual(['air'])
    expect(toggleFold(['air'], 'sea')).toEqual(['air', 'sea'])
    expect(toggleFold(['air', 'sea'], 'air')).toEqual(['sea'])
  })

  it('keeps the folds for the next visit', async () => {
    const kept = new Map<string, string>()
    const localStorage = {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
      removeItem: (key: string) => void kept.delete(key),
    }
    // zustand's persist looks for the storage on window.
    vi.stubGlobal('window', { localStorage })
    const nextVisit = async () => {
      vi.resetModules()
      return (await import('../../src/state/layerFolds')).useLayerFolds.getState()
    }
    const first = await nextVisit()
    expect(first.folded).toEqual([])
    first.toggle('space')
    first.toggle('reference')
    expect((await nextVisit()).folded).toEqual(['space', 'reference'])
  })
})

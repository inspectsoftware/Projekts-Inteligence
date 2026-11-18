import { mkdtempSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { corridorTiles, fitsIn, fitsStampIn, mark, maskOf19, orthoTile19, ownerOf, paintFrom, readProgress, tilesOut, todo, writeFits, writeProgress } from '../../server/streets/photoFit.mjs'

const require = createRequire(import.meta.url)
const { PNG } = require('pngjs') as { PNG: { new (o: { width: number; height: number }): { data: Buffer }; sync: { write(p: unknown): Buffer } } }

const T19 = 256 * 2 ** 19
const tx = (lon: number) => Math.floor(((lon + 180) / 360) * T19 / 256)
const ty = (lat: number) => Math.floor(((1 - Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) / Math.PI) / 2) * T19 / 256)

describe('the photo, read for the roads', () => {
  it('finds the z19 tiles along a road and 12 m either side of it, and none away from it', () => {
    // 200 m east-west through Rīga: a z19 tile is about 42 m there
    const road = { coords: [[24.1, 56.95], [24.1033, 56.95]] as [number, number][] }
    const got = corridorTiles([road])
    for (let x = tx(24.1); x <= tx(24.1033); x++) expect(got.has(`${x}-${ty(56.95)}`)).toBe(true)
    // 12 m north and south (about 0.00011 degrees) of the line
    expect(got.has(`${tx(24.101)}-${ty(56.95011)}`)).toBe(true)
    expect(got.has(`${tx(24.101)}-${ty(56.94989)}`)).toBe(true)
    expect(got.has(`${tx(24.101)}-${ty(56.951)}`)).toBe(false)
    expect(got.has(`${tx(24.11)}-${ty(56.95)}`)).toBe(false)
  })

  it('reads a thin light line on dark asphalt as paint, at z20’s scale', () => {
    const png = new PNG({ width: 256, height: 256 })
    for (let i = 0; i < 256 * 256; i++) {
      const x = i % 256
      const v = x === 100 ? 230 : 60
      png.data[i * 4] = png.data[i * 4 + 1] = png.data[i * 4 + 2] = v
      png.data[i * 4 + 3] = 255
    }
    const mask = maskOf19(PNG.sync.write(png))!
    expect(mask.width).toBe(512)
    const at = (x: number, y: number) => (mask.bits[(y * 512 + x) >> 3] >> ((y * 512 + x) & 7)) & 1
    // the line at z19 x = 100 is z20 x = 200-201
    expect(at(200, 256) || at(201, 256)).toBe(1)
    expect(at(150, 256)).toBe(0)
    expect(at(260, 256)).toBe(0)
    expect(maskOf19(Buffer.alloc(0))).toBeNull()

    // looked up by lon/lat through paintFrom, with covers saying where there is a photo at all
    const paint = paintFrom(new Map([['0-0', mask]]))
    const lon = ((200.5 / (2 * T19)) * 360) - 180
    const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * 256.5) / (2 * T19)))) * 180) / Math.PI
    expect(paint(lon, lat)).toBe(true)
    expect(paint.covers(lon, lat)).toBe(true)
    expect(paint.covers(24.1, 56.95)).toBe(false)
  })

  it('asks the service again when it is busy, and takes no photo as an answer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pwh-ortho-'))
    let asked = 0
    const busy = (async () => {
      asked++
      return new Response('', { status: asked < 2 ? 503 : 200 })
    }) as unknown as typeof fetch
    expect(await orthoTile19(1, 2, { dir, fetchImpl: busy, wait: 1 })).not.toBeNull()
    expect(asked).toBe(2)
    const none = (async () => new Response('', { status: 400 })) as unknown as typeof fetch
    expect((await orthoTile19(3, 4, { dir, fetchImpl: none, wait: 1 }))?.length).toBe(0)
    const down = (async () => {
      throw new Error('down')
    }) as unknown as typeof fetch
    expect(await orthoTile19(5, 6, { dir, fetchImpl: down, wait: 1 })).toBeNull()
  }, 20000)

  it('keeps a run’s progress: done tiles skipped, failed ones tried again, a tile one or the other', () => {
    const p = readProgress('')
    mark(p, 'a', true)
    mark(p, 'b', false)
    const again = readProgress(writeProgress(p))
    expect(todo(['a', 'b', 'c'], again)).toEqual(['b', 'c'])
    expect(todo(['a', 'b', 'c'], again, true)).toEqual(['a', 'b', 'c'])
    mark(again, 'b', true)
    expect([...again.failed]).toEqual([])
    mark(again, 'a', false)
    expect(again.done.has('a')).toBe(false)
    expect(readProgress('not json').done.size).toBe(0)
  })

  it('goes over an area from its middle out', () => {
    const tiles = tilesOut([24.0, 56.9, 24.2, 57.0])
    const x = (k: string) => Number(k.split('-')[0]), y = (k: string) => Number(k.split('-')[1])
    const cx = (x(tiles[0]) + x(tiles.at(-1)!)) / 2
    expect(Math.abs(x(tiles[0]) - Math.round((Math.min(...tiles.map(x)) + Math.max(...tiles.map(x))) / 2))).toBeLessThanOrEqual(1)
    expect(new Set(tiles).size).toBe(tiles.length)
    expect(Math.abs(x(tiles.at(-1)!) - cx)).toBeGreaterThan(2)
    expect(y(tiles[0])).toBeGreaterThan(0)
  })

  it('keeps each piece’s fit in the tile its middle is in, and reads them back with the tiles round', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pwh-photo-'))
    expect(fitsStampIn(dir, [24.1, 56.95, 24.101, 56.951])).toBe('')
    expect(fitsIn(dir, [24.1, 56.95, 24.101, 56.951])).toBeNull()
    const piece: [number, number][] = [[24.1, 56.95], [24.1005, 56.95], [24.104, 56.95]]
    const owner = ownerOf(piece)
    const z15 = (lon: number) => Math.floor(((lon + 180) / 360) * 2 ** 15)
    expect(owner.split('-')[0]).toBe(String(z15(24.102)))
    writeFits(dir, owner, { '1:1-3:f': { k: 'plain', d: 0.5, l0: 0, n: 3, of: 3, m: 0.1 } })
    // a box over the piece's west end only: found, by its tile or the one beside it
    const box: [number, number, number, number] = [24.1, 56.95, 24.1001, 56.9501]
    const found = fitsIn(dir, box)
    expect(found?.['1:1-3:f']).toMatchObject({ d: 0.5 })
    const stamp = fitsStampIn(dir, box)
    expect(stamp).not.toBe('')
    // a box far off reads no files, so it has no stamp
    expect(fitsStampIn(dir, [26.5, 55.87, 26.501, 55.871])).toBe('')
    // rewritten: read afresh, and stamped anew
    writeFits(dir, owner, { '1:1-3:f': { k: 'plain', d: 0.25, l0: 0, n: 3, of: 3, m: 0.1 }, '2:1-2:f': { k: 'plain', d: 0.1, l0: 0, n: 3, of: 3, m: 0.1 } })
    expect(fitsIn(dir, box)?.['1:1-3:f']).toMatchObject({ d: 0.25 })
    expect(fitsStampIn(dir, box)).not.toBe(stamp)
    // none now: the file is taken away, not kept from before
    writeFits(dir, owner, {})
    expect(fitsIn(dir, box)).toBeNull()
    expect(fitsStampIn(dir, box)).toBe('')
  })
})

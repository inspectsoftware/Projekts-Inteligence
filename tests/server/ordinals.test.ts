import { describe, expect, it } from 'vitest'
import { RowNames } from '../../server/transit/ordinals'

/** A bus of Rēzekne's route 15 named by its row, this many metres east of the town's centre. */
function bus(row: number, east: number, vehicle: string | null = null) {
  return { id: `transit:rezekne:2-15-${row}`, lon: 27.33 + east / (111_320 * Math.cos((56.5 * Math.PI) / 180)), lat: 56.5, props: { vehicle } }
}

describe('vehicles named by their row', () => {
  it('keeps each name with its bus when the rows change order', () => {
    const names = new RowNames()
    names.keep([bus(1, 0), bus(2, 2000)], 0)
    // Ten seconds on, the file lists them the other way round.
    const later = [bus(1, 2050), bus(2, 60)]
    names.keep(later, 10_000)
    expect(later.map((vehicle) => vehicle.id)).toEqual(['transit:rezekne:2-15-2', 'transit:rezekne:2-15-1'])
  })

  it('keeps two standing side by side at a stop two', () => {
    const names = new RowNames()
    names.keep([bus(1, 0), bus(2, 15)], 0)
    const later = [bus(1, 16), bus(2, 1)]
    names.keep(later, 5000)
    expect(later.map((vehicle) => vehicle.id)).toEqual(['transit:rezekne:2-15-2', 'transit:rezekne:2-15-1'])
  })

  it('keeps two buses close behind each other apart, by where each was heading', () => {
    const names = new RowNames()
    names.keep([bus(1, 0), bus(2, 200)], 0)
    names.keep([bus(1, 80), bus(2, 280)], 10_000)
    // Each 150 m on: the one behind is nearer where the one ahead was, but not where it would be now.
    const later = [bus(1, 230), bus(2, 430)]
    names.keep(later, 20_000)
    expect(later.map((vehicle) => vehicle.id)).toEqual(['transit:rezekne:2-15-1', 'transit:rezekne:2-15-2'])
  })

  it('names a bus that cannot be any of those before it anew, and leaves fleet numbers alone', () => {
    const names = new RowNames()
    names.keep([bus(1, 0)], 0)
    const later = [bus(1, 30_000), { ...bus(2, 10), id: 'transit:rezekne:77', props: { vehicle: '77' } }]
    names.keep(later, 10_000)
    expect(later.map((vehicle) => vehicle.id)).toEqual(['transit:rezekne:2-15-2', 'transit:rezekne:77'])
  })
})

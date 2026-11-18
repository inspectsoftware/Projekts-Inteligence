import type { Cam, CamCountry } from '../../../../shared/feeds'
import { countryShown } from '../../../lib/countries'
import { fold } from '../../../lib/search'

export const CAM_COUNTRIES: readonly CamCountry[] = ['LV', 'EE', 'LT']

/** Which cameras: the hand-picked views, the roadside and junction ones, or both. */
export type CamKind = 'all' | 'views' | 'roads'

export interface CamFilter {
  kind: CamKind
  /** The countries shown; all three is no filter (src/lib/countries.ts). */
  countries: readonly CamCountry[]
  query: string
}

/** The cameras a filter lets through, in the order the grid shows them. */
export function pickCams(cams: readonly Cam[], { kind, countries, query }: CamFilter): Cam[] {
  const needle = fold(query.trim())
  return (
    cams
      .filter((cam) => (kind === 'all' || Boolean(cam.road) === (kind === 'roads')) && countryShown(countries, cam.country))
      .filter((cam) => !needle || fold(`${cam.name} ${cam.place}`).includes(needle))
      // Pictures first: a wall of stills says more at a glance than a wall of play buttons. Among
      // all of them, the views before the hundreds of road cameras, which would bury them.
      .sort(
        (a, b) =>
          Number(Boolean(a.road)) - Number(Boolean(b.road)) ||
          Number(Boolean(b.kind === 'still' || b.poster)) - Number(Boolean(a.kind === 'still' || a.poster)),
      )
  )
}

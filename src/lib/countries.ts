/**
 * A filter by country that lets several through at once, the same everywhere in the app. It works
 * like a row of checkboxes with "All" as the box over them: "All" turns every country on, or every
 * one off when they all are; a country turns itself on or off. So All off, then LV, then EE shows
 * Latvia and Estonia, and LV once more leaves Estonia.
 */

/** What a click on `code` makes of `picked`, kept in the order of `every`. */
export function toggleCountry<T extends string>(picked: readonly T[], code: T | 'all', every: readonly T[]): T[] {
  if (code === 'all') return allPicked(picked, every) ? [] : [...every]
  return every.filter((each) => (each === code ? !picked.includes(each) : picked.includes(each)))
}

/** Whether every country is on: "All" is lit, and nothing is filtered out. */
export const allPicked = <T extends string>(picked: readonly T[], every: readonly T[]): boolean => every.every((each) => picked.includes(each))

/** Whether a thing of `country` passes. */
export const countryShown = <T extends string>(picked: readonly T[], country: T): boolean => picked.includes(country)

/** A remembered filter of the old one-of-many kind ('all' or one code) as the new one. Anything else is all of them. */
export function fromOldCountry<T extends string>(old: unknown, every: readonly T[]): T[] {
  if (Array.isArray(old)) return every.filter((each) => old.includes(each))
  return typeof old === 'string' && (every as readonly string[]).includes(old) ? [old as T] : [...every]
}

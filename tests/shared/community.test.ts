import { describe, expect, it } from 'vitest'
import { checkDeal, checkReview, cleanLink, cleanNick, cleanPlace, cleanText, fold, guessCountry, isPlaceKey, isReviewableKind, parsePrice, placeKey, todayIn } from '../../shared/community'

describe('community text', () => {
  it('strips control characters and direction marks, and makes runs of space one', () => {
    expect(cleanText('  Piens\u0000 \t‮garš‏  \u0085x ', 60)).toBe('Piens garš x')
    expect(cleanText('one\n\n\n\ntwo\r\nthree', 100)).toBe('one two three')
    expect(cleanText('one\n\n\n\ntwo\r\n  three ', 100, true)).toBe('one\n\ntwo\nthree')
    expect(cleanText('Šokolāde', 60)).toBe('Šokolāde')
    expect(cleanText('x'.repeat(61), 60)).toBeNull()
    expect(cleanText(' '.repeat(100) + 'x', 60)).toBe('x')
    expect(cleanText(42, 60)).toBeNull()
    expect(cleanText('   ', 60)).toBe('')
  })

  it('takes https links only, without a name or password in them', () => {
    expect(cleanLink('https://www.rimi.lv/akcijas')).toBe('https://www.rimi.lv/akcijas')
    expect(cleanLink('http://www.rimi.lv/')).toBeNull()
    expect(cleanLink('javascript:alert(1)')).toBeNull()
    expect(cleanLink('https://user:pass@example.com/')).toBeNull()
    expect(cleanLink(`https://example.com/${'a'.repeat(300)}`)).toBeNull()
    expect(cleanLink('not a link')).toBeNull()
  })

  it('takes a nick of letters, digits, spaces and . _ -', () => {
    expect(cleanNick('  Jānis_B. ')).toBe('Jānis_B.')
    expect(cleanNick('Аня-7')).toBe('Аня-7')
    expect(cleanNick('a')).toBeNull()
    expect(cleanNick('<b>x</b>')).toBeNull()
    expect(cleanNick('x'.repeat(25))).toBeNull()
  })

  it('folds case and diacritics', () => {
    expect(fold('Šokolāde ĢIRTS Ąžuolas')).toBe('sokolade girts azuolas')
  })
})

describe('place keys', () => {
  it('keys a place by Wikidata, OpenStreetMap or its name and position, and knows its own keys', () => {
    const at = { name: 'Rimi Hanza (Rīga)!', lon: 24.1123456, lat: 56.9612345 }
    expect(placeKey({ ...at, wikidata: 'Q1234' })).toBe('wd:Q1234')
    expect(placeKey({ ...at, osm: 'https://www.openstreetmap.org/way/987654' })).toBe('osm:way/987654')
    expect(placeKey({ ...at, osm: 'node/5' })).toBe('osm:node/5')
    const key = placeKey(at)
    expect(key).toBe('pt:rimi hanza riga@56.9612,24.1123')
    for (const good of [key, 'wd:Q1', 'osm:relation/1', placeKey({ name: '!!!', lon: -1, lat: -1 })]) expect(isPlaceKey(good), good).toBe(true)
    for (const bad of ['', 'wd:1', 'osm:area/1', "pt:x'; drop@1,2", 'pt:x@56.96,24.11', `pt:${'a'.repeat(61)}@56.9612,24.1123`]) expect(isPlaceKey(bad), bad).toBe(false)
  })
})

describe('deal rules', () => {
  it('reads prices typed either way', () => {
    expect(parsePrice('1,99')).toBe(199)
    expect(parsePrice('1.5')).toBe(150)
    expect(parsePrice(2.49)).toBe(249)
    expect(parsePrice('0')).toBeNull()
    expect(parsePrice('1,999')).toBeNull()
    expect(parsePrice('100001')).toBeNull()
    expect(parsePrice('-1')).toBeNull()
  })

  it('turns the day at midnight in Rīga, not in Greenwich', () => {
    expect(todayIn(Date.parse('2026-11-18T21:59:00Z'))).toBe('2026-11-18')
    expect(todayIn(Date.parse('2026-11-18T22:01:00Z'))).toBe('2026-11-19')
    expect(todayIn(Date.parse('2026-07-01T21:01:00Z'))).toBe('2026-07-02')
  })

  it('guesses the country of the three capitals and the border towns', () => {
    expect([guessCountry(24.11, 56.95), guessCountry(24.75, 59.44), guessCountry(25.28, 54.69)]).toEqual(['LV', 'EE', 'LT'])
    expect([guessCountry(26.53, 55.87), guessCountry(26.72, 58.38), guessCountry(21.13, 55.7)]).toEqual(['LV', 'EE', 'LT'])
  })

  it('names the field a refused deal fails on', () => {
    const base = { shop: 'Rimi', product: 'Piens', price: '1', unit: 'l', country: 'LV', validFrom: '2026-11-18', validTo: '2026-11-20', lon: 24.1, lat: 56.9 }
    expect(checkDeal(base, '2026-11-18')).toHaveProperty('deal')
    expect(checkDeal({ ...base, shop: 'R' }, '2026-11-18')).toEqual({ refused: 'bad_request', field: 'shop' })
    expect(checkDeal({ ...base, validTo: '2026-11-17' }, '2026-11-18')).toEqual({ refused: 'bad_request', field: 'validTo' })
  })
})

describe('reviews', () => {
  it('reviews venues, not towns or countries', () => {
    for (const kind of ['country', 'city', 'town', 'village', 'suburb', 'county', 'island', 'postcode', 'road', 'pedestrian', 'residential', 'house_number', 'building', 'house', 'apartments']) expect(isReviewableKind(kind), kind).toBe(false)
    for (const kind of ['cafe', 'restaurant', 'supermarket', 'museum', 'place_of_worship', 'attraction']) expect(isReviewableKind(kind), kind).toBe(true)
  })

  it('keys a place OpenStreetMap answered for by its element', () => {
    const key = placeKey({ osm: 'https://www.openstreetmap.org/node/2466839563', name: 'Café', lon: 24.1, lat: 56.9 })
    expect(key).toBe('osm:node/2466839563')
    expect(cleanPlace({ key, name: ' Café ', lon: 24.1, lat: 56.9 })).toEqual({ key, name: 'Café', lon: 24.1, lat: 56.9 })
    expect(cleanPlace({ key: 'osm:way/x', name: 'Café', lon: 24.1, lat: 56.9 })).toBeNull()
    expect(cleanPlace({ key, name: '', lon: 24.1, lat: 56.9 })).toBeNull()
    expect(cleanPlace({ key, name: 'Café', lon: 140, lat: 56.9 })).toBeNull()
  })

  it('checks a review as the form and the server both do', () => {
    expect(checkReview({ stars: 4, nick: 'Anna', text: '' })).toEqual({ review: { stars: 4, nick: 'Anna', text: '' } })
    expect(checkReview({ stars: 0, nick: 'Anna' })).toMatchObject({ field: 'stars' })
    expect(checkReview({ stars: 4, nick: 'a@b' })).toMatchObject({ field: 'nick' })
    expect(checkReview({ stars: 4, nick: 'Anna', text: 'go to https://x.example' })).toMatchObject({ refused: 'bad_request', field: 'text' })
    expect(checkReview({ stars: 4, nick: 'Anna', text: 'y'.repeat(1001) })).toMatchObject({ refused: 'too_long', field: 'text' })
  })
})

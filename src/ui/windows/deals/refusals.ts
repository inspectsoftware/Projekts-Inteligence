import type { DealInput } from '../../../../shared/community'
import { t } from '../../../i18n'
import type { CommunityError } from '../../../runtime/community'

const REFUSED: Record<CommunityError['refused'], string> = {
  bad_request: t('Something in the deal is not right'),
  too_long: t('Too long'),
  too_many: t('That is all the deals one address may add in a day'),
  too_fast: t('Too fast: wait a moment'),
  duplicate: t('You have added this deal already'),
  full: t('The list of deals is full right now'),
  unavailable: t('Not available right now'),
  own: t('You cannot report your own deal'),
  closed: t('Deals are switched off for now'),
  not_found: t('This deal is gone'),
  forbidden: t('Only the one who added it can delete it'),
}

/** Why the server would not take it, in the reader's language. */
export const refusalText = (refused: CommunityError['refused']): string => REFUSED[refused] ?? REFUSED.unavailable

/** What is wrong with a field of the form, as the shared checks name it. */
export const FIELD_PROBLEM: Record<keyof DealInput, string> = {
  shop: t('Shop: 2 to 60 characters'),
  product: t('Product: 2 to 120 characters'),
  price: t('Price: a number such as 1,99'),
  oldPrice: t('Old price: higher than the price, or empty'),
  unit: t('Pick a unit'),
  country: t('Pick a country'),
  lon: t('The place must be in Estonia, Latvia or Lithuania'),
  lat: t('The place must be in Estonia, Latvia or Lithuania'),
  validFrom: t('Valid from: today, or up to a month back'),
  validTo: t('Valid until: from today, at most two months ahead'),
  place: t('This place cannot be used'),
  link: t('Link: an https:// address, or empty'),
}

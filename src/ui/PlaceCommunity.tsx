import { type KeyboardEvent, useEffect, useState } from 'react'
import { type Deal, LIMITS, type PlaceRef, type Review, type ReviewField, type ReviewsResponse, checkReview } from '../../shared/community'
import { locale, t } from '../i18n'
import { priceLine } from '../layers/deals'
import {
  CommunityError,
  deleteReview,
  discountPercent,
  fetchDeals,
  fetchReviews,
  formatAverage,
  formatDay,
  putReview,
  reportReview,
  starBars,
} from '../runtime/community'
import { useDeals } from '../state/deals'

const HEADING = 'mb-1 text-[10px] tracking-[0.22em] text-fg-mute uppercase'
const SMALL_BUTTON = 'text-[10px] tracking-[0.12em] text-fg-mute uppercase transition-colors hover:text-accent'
const INPUT = 'min-w-0 w-full border border-line bg-ink-850 px-2 py-1 text-[11px] text-fg placeholder:text-fg-mute focus:border-accent focus:outline-none'
const BUTTON = 'border border-line bg-ink-850 py-1.5 text-[10px] tracking-[0.16em] text-fg-dim uppercase transition-colors hover:bg-ink-700 hover:text-accent disabled:opacity-40'
const NICK_KEY = 'pwh-review-nick'

const REFUSED: Record<CommunityError['refused'], string> = {
  bad_request: t('Something in the review is not right'),
  too_long: t('Too long'),
  too_many: t('That is all the reviews one address may write for now'),
  too_fast: t('Too fast: wait a moment'),
  duplicate: t('Something in the review is not right'),
  full: t('Not available right now'),
  unavailable: t('Not available right now'),
  own: t('You cannot report your own review'),
  closed: t('Reviews are switched off for now'),
  not_found: t('This review is gone'),
  forbidden: t('Only the one who wrote it can delete it'),
}
const refusalText = (err: unknown) => REFUSED[err instanceof CommunityError ? err.refused : 'unavailable'] ?? REFUSED.unavailable

const FIELD_PROBLEM: Record<ReviewField, string> = {
  stars: t('Pick one to five stars'),
  nick: t('Name: 2 to 24 letters, digits, spaces or . _ -'),
  text: t('Text: up to 1000 characters, without links'),
}

function storedNick(): string {
  try {
    return localStorage.getItem(NICK_KEY) ?? ''
  } catch {
    // Storage can be switched off; the name is then typed each time.
    return ''
  }
}

function keepNick(nick: string): void {
  try {
    localStorage.setItem(NICK_KEY, nick)
  } catch {
    // As above.
  }
}

/** Five stars, the first `stars` of them filled. */
function Stars({ stars, className = '' }: { stars: number; className?: string }) {
  return (
    <span role="img" aria-label={t('{n} of 5 stars', { n: stars })} className={`tracking-[0.1em] text-warn ${className}`}>
      {'★'.repeat(stars)}
      <span className="text-fg-mute/50">{'★'.repeat(5 - stars)}</span>
    </span>
  )
}

/** The deals running at the place, when there are any. */
function PlaceDeals({ place }: { place: PlaceRef }) {
  const version = useDeals((s) => s.version)
  // The answer and the place it is for: one that arrives after the card has moved on is not shown.
  const [answer, setAnswer] = useState<{ key: string; deals: Deal[] } | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    fetchDeals({ place: place.key, sort: 'discount' }, controller.signal)
      .then((body) => setAnswer({ key: place.key, deals: body.deals }))
      .catch(() => undefined)
    return () => controller.abort()
  }, [place.key, version])

  const deals = answer?.key === place.key ? answer.deals : []
  if (deals.length === 0) return null
  return (
    <section className="border-t border-line px-3 py-2 text-[11px]">
      <h3 className={HEADING}>{t('Deals here')}</h3>
      <ul className="grid gap-1">
        {deals.slice(0, 8).map((deal) => {
          const off = discountPercent(deal.price, deal.oldPrice)
          return (
            <li key={deal.id} className="flex items-baseline justify-between gap-2">
              <span className="min-w-0 truncate font-sans text-xs text-fg">{deal.product}</span>
              <span className="shrink-0 text-right tabular-nums">
                <span className="text-fg-strong">{priceLine(deal)}</span>
                {off !== null && <span className="ml-1.5 text-warn">−{off} %</span>}
                <span className="ml-1.5 text-[10px] text-fg-mute">{t('until {date}', { date: formatDay(deal.validTo) })}</span>
              </span>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

const DATE = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric' })

function ReviewRow({ review, onChange }: { review: Review; onChange(message: string | null): void }) {
  const act = (run: () => Promise<unknown>) =>
    run()
      .then(() => onChange(null))
      .catch((err: unknown) => onChange(refusalText(err)))
  return (
    <li className="grid gap-0.5 border-b border-line/50 py-1.5 last:border-0">
      <span className="flex items-baseline justify-between gap-2">
        <span className="min-w-0 truncate font-sans text-xs text-fg-strong">{review.nick}</span>
        <Stars stars={review.stars} className="shrink-0 text-[11px]" />
      </span>
      <span className="text-[10px] text-fg-mute">{DATE.format(review.updatedAt)}</span>
      {review.text && <p className="font-sans text-xs leading-relaxed break-words whitespace-pre-line text-fg-dim">{review.text}</p>}
      <span className="flex gap-3">
        {!review.mine && (
          <button type="button" className={SMALL_BUTTON} onClick={() => window.confirm(t('Report this review as false or abusive?')) && void act(() => reportReview(review.id))}>
            {t('Report')}
          </button>
        )}
        {review.mine && (
          <button type="button" className={SMALL_BUTTON} onClick={() => window.confirm(t('Delete your review?')) && void act(() => deleteReview(review.id))}>
            {t('Delete')}
          </button>
        )}
      </span>
    </li>
  )
}

/** One to five stars as radio buttons: arrows move between them, as in any radio group. */
function StarPicker({ value, onChange }: { value: number; onChange(stars: number): void }) {
  const onKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    const step = event.key === 'ArrowRight' || event.key === 'ArrowUp' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowDown' ? -1 : 0
    if (!step) return
    event.preventDefault()
    const next = Math.min(5, Math.max(1, (value || 0) + step))
    onChange(next)
    const group = event.currentTarget.parentElement
    ;(group?.children[next - 1] as HTMLElement | undefined)?.focus()
  }
  return (
    <div role="radiogroup" aria-label={t('Your rating')} className="flex gap-0.5">
      {[1, 2, 3, 4, 5].map((n) => (
        <button
          key={n}
          type="button"
          role="radio"
          aria-checked={value === n}
          aria-label={t('{n} of 5 stars', { n })}
          tabIndex={value === n || (!value && n === 1) ? 0 : -1}
          onClick={() => onChange(n)}
          onKeyDown={onKey}
          className={`px-0.5 text-lg leading-none transition-colors focus-visible:outline focus-visible:outline-accent ${n <= value ? 'text-warn' : 'text-fg-mute/50 hover:text-warn/70'}`}
        >
          ★
        </button>
      ))}
    </div>
  )
}

function ReviewForm({ place, mine, onSent }: { place: PlaceRef; mine: Review | null; onSent(): void }) {
  const [stars, setStars] = useState(mine?.stars ?? 0)
  const [nick, setNick] = useState(mine?.nick ?? storedNick())
  const [text, setText] = useState(mine?.text ?? '')
  const [touched, setTouched] = useState(false)
  const [sending, setSending] = useState(false)
  const [refused, setRefused] = useState<string | null>(null)

  const checked = checkReview({ stars, nick, text })
  const problem = 'refused' in checked ? FIELD_PROBLEM[checked.field] : null

  const send = () => {
    setTouched(true)
    if (problem || sending) return
    setSending(true)
    setRefused(null)
    keepNick(nick.trim())
    putReview({ place: { key: place.key, name: place.name, lon: place.lon, lat: place.lat }, stars, nick, text })
      .then(onSent)
      .catch((err: unknown) => setRefused(refusalText(err)))
      .finally(() => setSending(false))
  }

  return (
    <form
      className="grid gap-1.5 border-t border-line pt-2"
      onSubmit={(event) => {
        event.preventDefault()
        send()
      }}
    >
      <h4 className={HEADING}>{t('Your review')}</h4>
      {mine?.hidden && (
        // A hidden review is not in the list, so its Delete lives here.
        <p className="flex items-baseline justify-between gap-2 text-[10px] text-warn">
          {t('Hidden after reports: only you see it')}
          <button
            type="button"
            className={SMALL_BUTTON}
            onClick={() =>
              window.confirm(t('Delete your review?')) &&
              void deleteReview(mine.id)
                .then(onSent)
                .catch((err: unknown) => setRefused(refusalText(err)))
            }
          >
            {t('Delete')}
          </button>
        </p>
      )}
      <StarPicker value={stars} onChange={setStars} />
      <input value={nick} onChange={(e) => setNick(e.target.value)} maxLength={LIMITS.nick.max} placeholder={t('Your name')} aria-label={t('Your name')} className={INPUT} />
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        maxLength={LIMITS.reviewText}
        rows={3}
        placeholder={t('What was it like? (optional)')}
        aria-label={t('Your review')}
        className={`${INPUT} resize-y font-sans text-xs`}
      />
      <span className="text-right text-[10px] text-fg-mute tabular-nums">
        {text.length} / {LIMITS.reviewText}
      </span>
      {(refused || (touched && problem)) && (
        <p role="alert" className="text-[10px] text-warn">
          {refused ?? problem}
        </p>
      )}
      <button type="submit" disabled={sending || (touched && !!problem)} className={BUTTON}>
        {sending ? t('Sending…') : mine ? t('Update the review') : t('Post the review')}
      </button>
      <p className="text-[10px] text-fg-mute">{t('Everyone sees what you add. Only a salted fingerprint of your address is kept, to stop floods.')}</p>
    </form>
  )
}

type Found = { key: string; state: 'loading' } | { key: string; state: 'failed'; message: string } | { key: string; state: 'done'; body: ReviewsResponse }

/** Stars and words visitors left about the place, and the form to add one's own. */
function PlaceReviews({ place }: { place: PlaceRef }) {
  const [version, setVersion] = useState(0)
  const [found, setFound] = useState<Found>({ key: place.key, state: 'loading' })
  const [message, setMessage] = useState<string | null>(null)

  const { key, name, lon, lat } = place
  useEffect(() => {
    const controller = new AbortController()
    fetchReviews({ key, name, lon, lat }, undefined, controller.signal)
      .then((body) => setFound({ key, state: 'done', body }))
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setFound({ key, state: 'failed', message: refusalText(err) })
      })
    return () => controller.abort()
  }, [key, name, lon, lat, version])

  const more = () => {
    if (found.state !== 'done') return
    const last = found.body.reviews.at(-1)
    if (!last) return
    fetchReviews(place, last.id)
      // Reviews already shown are dropped: a second click before the first page came would add the same page twice.
      .then((page) =>
        setFound((now) =>
          now.key === place.key && now.state === 'done'
            ? { ...now, body: { ...page, reviews: [...now.body.reviews, ...page.reviews.filter((review) => !now.body.reviews.some((had) => had.id === review.id))] } }
            : now,
        ),
      )
      .catch((err: unknown) => setMessage(refusalText(err)))
  }
  const changed = (note: string | null) => {
    setMessage(note)
    setVersion((n) => n + 1)
  }

  if (found.key !== place.key) return null
  if (found.state === 'loading') return <p className="border-t border-line px-3 py-2 text-[11px] text-fg-mute">{t('Loading…')}</p>
  if (found.state === 'failed') return <p className="border-t border-line px-3 py-2 text-[11px] text-fg-mute">{found.message}</p>

  const { summary, reviews, mine } = found.body
  const bars = starBars(summary.stars)
  return (
    <section className="grid gap-2 border-t border-line px-3 py-2 text-[11px]" aria-label={t('Reviews')}>
      <h3 className={HEADING}>{t('Reviews')}</h3>
      {summary.average === null ? (
        <p className="text-fg-mute">{t('No reviews yet')}</p>
      ) : (
        <div className="grid grid-cols-[auto_1fr] items-center gap-x-3">
          <p className="text-fg-strong">
            <span className="text-2xl font-semibold tabular-nums">{formatAverage(summary.average)}</span>
            <span className="ml-1 text-warn">★</span>
            <span className="block text-[10px] text-fg-mute">{t('Reviews: {n}', { n: summary.count })}</span>
          </p>
          <ul className="grid gap-px" aria-hidden>
            {[5, 4, 3, 2, 1].map((n) => (
              <li key={n} className="flex items-center gap-1.5 text-[9.5px] text-fg-mute tabular-nums">
                <span className="w-2 text-right">{n}</span>
                <span className="h-1 flex-1 bg-ink-850">
                  <span className="block h-full bg-warn/80" style={{ width: `${bars[n - 1] * 100}%` }} />
                </span>
                <span className="w-5 text-right">{summary.stars[n - 1]}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {message && (
        <p role="status" className="text-[10px] text-warn">
          {message}
        </p>
      )}
      {reviews.length > 0 && (
        <ul className="grid">
          {reviews.map((review) => (
            <ReviewRow key={review.id} review={review} onChange={changed} />
          ))}
        </ul>
      )}
      {found.body.more && (
        <button type="button" onClick={more} className={SMALL_BUTTON}>
          {t('Load more')}
        </button>
      )}
      <ReviewForm key={`${mine?.id ?? 'new'}-${mine?.updatedAt ?? 0}`} place={place} mine={mine} onSent={() => changed(null)} />
    </section>
  )
}

/**
 * What visitors have added about the place on the card: the deals running there, and reviews.
 * Keyed by the place where it is drawn, so it starts over when another place is picked.
 */
export function PlaceCommunity({ place }: { place: PlaceRef }) {
  return (
    <>
      <PlaceDeals place={place} />
      <PlaceReviews place={place} />
    </>
  )
}

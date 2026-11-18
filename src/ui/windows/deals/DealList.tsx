import { useEffect, useState } from 'react'
import { DEAL_COUNTRIES, type Deal, type DealCountry, type DealSort } from '../../../../shared/community'
import type { BBox } from '../../../../shared/region'
import { t } from '../../../i18n'
import { dealSelection, priceLine } from '../../../layers/deals'
import { flyThere } from '../../../map/camera'
import { useMap } from '../../../map/instance'
import { CommunityError, type DealsAsk, boundsToBBox, deleteDeal, discountPercent, fetchDeals, formatDay, formatPrice, reportDeal } from '../../../runtime/community'
import { useDeals } from '../../../state/deals'
import { useSelection } from '../../../state/selection'
import { CountryPicker, Segmented } from '../../kit'
import { refusalText } from './refusals'

const COUNTRY_NAMES: Record<DealCountry, string> = { LV: t('Latvia'), LT: t('Lithuania'), EE: t('Estonia') }
const COUNTRIES = DEAL_COUNTRIES.map((code) => ({ id: code, label: code, hint: COUNTRY_NAMES[code] }))

const SORTS = [
  { id: 'discount', label: t('Biggest discount'), hint: t('The largest discounts first') },
  { id: 'new', label: t('Newest'), hint: t('Most recently added first') },
  { id: 'ending', label: t('Ending soon'), hint: t('Deals that end soonest first') },
] as const satisfies readonly { id: DealSort; label: string; hint: string }[]

type Found = { state: 'loading' | 'failed'; refused?: CommunityError['refused'] } | { state: 'done'; deals: Deal[]; total: number }

/** The map's view while `on`, followed as it moves. */
function useViewBBox(on: boolean): BBox | null {
  const map = useMap()
  const [bbox, setBBox] = useState<BBox | null>(null)
  useEffect(() => {
    if (!on || !map) return
    const update = () => setBBox(boundsToBBox(map.getBounds()))
    update()
    map.on('moveend', update)
    return () => {
      map.off('moveend', update)
    }
  }, [on, map])
  return on ? bbox : null
}

/** Asks for the list a moment after the typing stops, and for more on request. */
export function useDealList(ask: DealsAsk, version: number): { found: Found; more(): void } {
  // The answer and the list it answers: one for an earlier search is not shown.
  const asked = JSON.stringify(ask)
  const key = `${asked}#${version}`
  const [answer, setAnswer] = useState<{ key: string; found: Found } | null>(null)
  // No country chosen: nothing to ask for (the server would answer with every country).
  const none = Array.isArray(ask.country) && ask.country.length === 0

  useEffect(() => {
    if (none) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      fetchDeals(JSON.parse(asked) as DealsAsk, controller.signal)
        .then((body) => setAnswer({ key, found: { state: 'done', deals: body.deals, total: body.total } }))
        .catch((err: unknown) => {
          if (!controller.signal.aborted) setAnswer({ key, found: { state: 'failed', refused: err instanceof CommunityError ? err.refused : undefined } })
        })
    }, 300)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [asked, key, none])

  const found: Found = none ? { state: 'done', deals: [], total: 0 } : answer?.key === key ? answer.found : { state: 'loading' }
  const more = () => {
    if (found.state !== 'done') return
    fetchDeals({ ...ask, offset: found.deals.length })
      // Rows already shown are dropped: a second click before the first page came would add the same page twice.
      .then((body) =>
        setAnswer((now) => {
          if (now?.key !== key || now.found.state !== 'done') return now
          const shown = now.found.deals
          return { key, found: { ...now.found, deals: [...shown, ...body.deals.filter((deal) => !shown.some((had) => had.id === deal.id))] } }
        }),
      )
      .catch(() => undefined)
  }
  return { found, more }
}

const SMALL_BUTTON = 'text-[10px] tracking-[0.12em] text-fg-mute uppercase transition-colors hover:text-accent'

function DealRow({ deal, onChange }: { deal: Deal; onChange(message: string | null): void }) {
  const map = useMap()
  const off = discountPercent(deal.price, deal.oldPrice)
  const imported = deal.source === 'openprices'
  const act = (run: () => Promise<unknown>) =>
    run()
      .then(() => {
        onChange(null)
        useDeals.getState().bump()
      })
      .catch((err: unknown) => onChange(refusalText(err instanceof CommunityError ? err.refused : 'unavailable')))

  return (
    <li className="grid gap-0.5 px-3 py-1.5 hover:bg-ink-700/60">
      <button
        type="button"
        onClick={() => {
          if (map) flyThere(map, [deal.lon, deal.lat], Math.max(map.getZoom(), 17))
          useSelection.getState().selectFeature(dealSelection(deal))
        }}
        className="grid gap-0.5 text-left"
      >
        <span className="flex items-baseline justify-between gap-2">
          <span className="min-w-0 truncate font-sans text-xs text-fg">{deal.product}</span>
          <span className="shrink-0 font-sans text-xs font-semibold text-fg-strong tabular-nums">{priceLine(deal)}</span>
        </span>
        <span className="flex items-baseline justify-between gap-2 text-[10px] text-fg-mute">
          <span className="min-w-0 truncate tracking-[0.08em]">
            {deal.shop} · {imported ? t('seen on {date}', { date: formatDay(deal.validFrom) }) : t('until {date}', { date: formatDay(deal.validTo) })}
          </span>
          <span className="flex shrink-0 items-baseline gap-1.5 tabular-nums">
            {deal.oldPrice !== null && <s>{formatPrice(deal.oldPrice)}</s>}
            {off !== null && <span className="border border-warn/60 px-1 text-warn">−{off} %</span>}
          </span>
        </span>
      </button>
      <span className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
        {deal.link && (
          <a href={deal.link} target="_blank" rel="noreferrer noopener" className={SMALL_BUTTON}>
            {t('Offer')} ↗
          </a>
        )}
        {imported && deal.sourceUrl && (
          <a href={deal.sourceUrl} target="_blank" rel="noreferrer noopener" className={SMALL_BUTTON}>
            Open Prices ↗
          </a>
        )}
        {!imported && !deal.mine && (
          <button type="button" className={SMALL_BUTTON} onClick={() => window.confirm(t('Report this deal as wrong or abusive?')) && void act(() => reportDeal(deal.id))}>
            {t('Report')}
          </button>
        )}
        {deal.mine && (
          <button type="button" className={SMALL_BUTTON} onClick={() => window.confirm(t('Delete this deal?')) && void act(() => deleteDeal(deal.id))}>
            {t('Delete')}
          </button>
        )}
      </span>
    </li>
  )
}

/** The deals, searched and sorted, with the way to add one. */
export function DealList() {
  const { query, countries, sort, inView, at, version, set, startDraft } = useDeals()
  const view = useViewBBox(inView)
  const [message, setMessage] = useState<string | null>(null)
  const ask: DealsAsk = { q: query, country: countries, sort, bbox: at?.bbox ?? view }
  const { found, more } = useDealList(ask, version)

  return (
    <div className="flex min-h-0 flex-1 flex-col text-[11px]">
      <div className="grid shrink-0 gap-1.5 border-b border-line p-2">
        <div className="flex items-center gap-2">
          <input
            type="search"
            value={query}
            onChange={(event) => set({ query: event.target.value })}
            maxLength={80}
            placeholder={t('Search deals: product or shop')}
            aria-label={t('Search deals: product or shop')}
            autoComplete="off"
            spellCheck={false}
            className="min-w-0 flex-1 border border-line bg-ink-850 px-2 py-1 text-[11px] text-fg placeholder:text-fg-mute focus:border-accent focus:outline-none"
          />
          <button
            type="button"
            onClick={() => startDraft()}
            className="shrink-0 border border-line bg-ink-850 px-2 py-1 text-[10px] tracking-[0.16em] text-fg-dim uppercase transition-colors hover:bg-ink-700 hover:text-accent"
          >
            {t('Add a deal')}
          </button>
        </div>
        <CountryPicker label={t('Country')} value={countries} options={COUNTRIES} allHint={t('Deals in all three countries')} onChange={(next) => set({ countries: next })} />
        <Segmented<DealSort> label={t('Order')} value={sort} options={SORTS} onChange={(next) => set({ sort: next })} />
        <div className="flex items-center justify-between gap-2">
          {at ? (
            <button type="button" onClick={() => set({ at: null })} className={`${SMALL_BUTTON} truncate text-accent`} title={t('Show all deals again')}>
              {t('At {shop}', { shop: at.label })} ×
            </button>
          ) : (
            <label className="flex items-center gap-1.5 text-[10px] tracking-[0.12em] text-fg-dim uppercase">
              <input type="checkbox" checked={inView} onChange={(event) => set({ inView: event.target.checked })} className="accent-accent" />
              {t('In view')}
            </label>
          )}
          {found.state === 'done' && (
            <span role="status" className="shrink-0 text-[10px] tracking-[0.12em] text-fg-mute uppercase tabular-nums">
              {t('Deals: {n}', { n: found.total })}
            </span>
          )}
        </div>
        {message && (
          <p role="alert" className="text-[10px] text-warn">
            {message}
          </p>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {found.state !== 'done' ? (
          <p className="p-3 text-fg-mute">{found.state === 'loading' ? t('Loading…') : refusalText(found.refused ?? 'unavailable')}</p>
        ) : countries.length === 0 ? (
          <p className="p-3 text-fg-mute">{t('No country chosen: pick one or more above')}</p>
        ) : found.deals.length === 0 ? (
          <p className="p-3 text-fg-mute">{query.trim() || at || inView || countries.length < DEAL_COUNTRIES.length ? t('No deal matches') : t('No deals yet. Seen one in a shop? Add it.')}</p>
        ) : (
          <ul className="divide-y divide-line/50">
            {found.deals.map((deal) => (
              <DealRow key={deal.id} deal={deal} onChange={setMessage} />
            ))}
          </ul>
        )}
        {found.state === 'done' && found.deals.length < found.total && (
          <button type="button" onClick={more} className={`${SMALL_BUTTON} block w-full py-2`}>
            {t('Load more')}
          </button>
        )}
        <p className="p-3 text-[10px] text-fg-mute">
          {t('Deals are added by visitors and checked by nobody: look at the price in the shop.')} Open Prices:{' '}
          <a href="https://prices.openfoodfacts.org" target="_blank" rel="noreferrer noopener" className="underline decoration-line-strong underline-offset-2 hover:text-accent">
            Open Food Facts (ODbL)
          </a>
        </p>
      </div>
    </div>
  )
}

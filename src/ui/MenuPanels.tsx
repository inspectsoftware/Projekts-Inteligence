/*
 * What three of the menu's categories hold in the menu itself, not behind a window: the deals, with
 * their search, the places visitors have rated, each with its stars and its reviews as a list, and
 * the kinds of public transport, each switched and placed by itself, with a search across them.
 * The first two ask the server only while they are on screen: a folded category, or a closed menu,
 * asks nothing. Transport reads what the map already holds, and asks for nothing of its own.
 */
import { type CSSProperties, useEffect, useState, useSyncExternalStore } from 'react'
import type { Train } from '../../shared/adapters/trains'
import type { TransitMode, TransitVehicle } from '../../shared/adapters/transit'
import { DEAL_COUNTRIES, type RatedPlace, type Review } from '../../shared/community'
import { haversine } from '../../shared/geo/sphere'
import { COUNTRIES, type Country, NETWORK_COUNTRY, TRAIN_COUNTRIES, canonical, isTicked, picked, toggleRegion, trainCountry, trainShown } from '../../shared/transitPick'
import { locale, t } from '../i18n'
import { dealSelection, priceLine } from '../layers/deals'
import { GLYPH, KIND_COLORS, type PinKind } from '../layers/pins'
import { trainsLayer } from '../layers/trains'
import { MODE_LABEL, transitLayer } from '../layers/transit'
import { flyThere } from '../map/camera'
import { goToEntity } from '../map/goToEntity'
import { getMap, useMap } from '../map/instance'
import { getPayload, subscribeEntities } from '../runtime/entityStore'
import { isLayerOn, regionsOf, transitPick, useLayers } from '../state/layers'
import { CommunityError, discountPercent, fetchRatedPlaces, fetchReviews, formatAverage, formatDay } from '../runtime/community'
import { useDeals } from '../state/deals'
import { useSelection } from '../state/selection'
import { useWindows } from '../state/windows'
import { Icon } from './NavBar'
import { useDealList } from './windows/deals/DealList'
import { refusalText } from './windows/deals/refusals'

/** How many deals the menu shows before "All deals" opens the window. */
const DEALS_SHOWN = 5
const REVIEWS_SHOWN = 3

const SEARCH_ICON = 'M7 12A5 5 0 107 2a5 5 0 000 10zM10.6 10.6L14 14'
const STAR = 'M8 1.6l1.95 4 4.4.55-3.25 3 .85 4.35L8 11.35 4.05 13.5l.85-4.35-3.25-3 4.4-.55z'

/** The search field of a category, in the menu's own look. */
function PanelSearch({ value, onChange, label, short = label }: { value: string; onChange(value: string): void; label: string; short?: string }) {
  return (
    <label className="flex h-8 items-center gap-2 rounded-lg bg-ink-800 px-2.5 text-fg-mute focus-within:outline-2 focus-within:outline-(--cat)">
      <Icon path={SEARCH_ICON} className="h-3.5 w-3.5" />
      <input
        type="search"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        maxLength={80}
        placeholder={short}
        aria-label={label}
        title={label}
        autoComplete="off"
        spellCheck={false}
        className="min-w-0 flex-1 bg-transparent text-[13px] text-fg placeholder:text-fg-mute focus:outline-none"
      />
    </label>
  )
}

function Note({ children }: { children: string }) {
  return <p className="px-1 py-1.5 text-xs leading-snug text-fg-mute">{children}</p>
}

/** A text button at the foot of a panel, in the category's colour. */
function PanelLink({ label, onClick }: { label: string; onClick(): void }) {
  return (
    <button type="button" onClick={onClick} className="rounded-md px-1 py-0.5 text-xs font-medium text-(--cat) transition-colors hover:bg-ink-800 focus-visible:outline-2 focus-visible:outline-(--cat)">
      {label}
    </button>
  )
}

const ITEM = 'grid w-full grid-cols-[minmax(0,1fr)] gap-0.5 rounded-lg px-1.5 py-1 text-left transition-colors hover:bg-ink-800 focus-visible:outline-2 focus-visible:outline-fg-strong'

/**
 * The deals with the biggest discounts, searched by product or shop; the window has the rest and the form.
 * The search is the window's, but not its order or its map filters: the count matches the window's only
 * while it has neither, so only then is it shown.
 */
export function DealsPanel({ onPicked }: { onPicked(): void }) {
  const map = useMap()
  const { query, countries, inView, at, version, set } = useDeals()
  const { found } = useDealList({ q: query, country: countries, sort: 'discount' }, version)
  const openWindow = () => {
    useWindows.getState().open('deals')
    onPicked()
  }

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-1 pt-1 pb-2">
      <PanelSearch value={query} onChange={(next) => set({ query: next })} label={t('Search deals: product or shop')} short={t('Search deals')} />
      {found.state !== 'done' ? (
        <Note>{found.state === 'loading' ? t('Loading…') : refusalText(found.refused ?? 'unavailable')}</Note>
      ) : countries.length === 0 ? (
        <Note>{t('No country chosen: pick them under All deals')}</Note>
      ) : found.deals.length === 0 ? (
        <Note>{query.trim() || countries.length < DEAL_COUNTRIES.length ? t('No deal matches') : t('No deals yet. Seen one in a shop? Add it.')}</Note>
      ) : (
        <ul className="-ml-1.5 grid grid-cols-[minmax(0,1fr)]">
          {found.deals.slice(0, DEALS_SHOWN).map((deal) => {
            const off = discountPercent(deal.price, deal.oldPrice)
            return (
              <li key={deal.id}>
                <button
                  type="button"
                  className={ITEM}
                  onClick={() => {
                    if (map) flyThere(map, [deal.lon, deal.lat], Math.max(map.getZoom(), 17))
                    useSelection.getState().selectFeature(dealSelection(deal))
                    onPicked()
                  }}
                >
                  <span className="flex items-baseline gap-2">
                    <span className="min-w-0 flex-1 truncate text-[13px] text-fg">{deal.product}</span>
                    {off !== null && <span className="shrink-0 rounded bg-(--cat)/15 px-1 text-[11px] font-semibold text-(--cat) tabular-nums">−{off}%</span>}
                  </span>
                  <span className="flex items-baseline gap-2 text-[11px] text-fg-mute">
                    <span className="min-w-0 flex-1 truncate">
                      {deal.shop} · {deal.source === 'openprices' ? t('seen on {date}', { date: formatDay(deal.validFrom) }) : t('until {date}', { date: formatDay(deal.validTo) })}
                    </span>
                    <span className="shrink-0 text-fg-dim tabular-nums">{priceLine(deal)}</span>
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
      <div className="flex items-center justify-between gap-2">
        <PanelLink label={found.state === 'done' && found.total > 0 && !inView && !at ? `${t('All deals')} · ${found.total}` : t('All deals')} onClick={openWindow} />
        <PanelLink
          label={t('Add a deal')}
          onClick={() => {
            useDeals.getState().startDraft()
            openWindow()
          }}
        />
      </div>
    </div>
  )
}

/** Five stars filled to the average, drawn, so a half shows as a half. */
function StarRow({ value, label }: { value: number; label: string }) {
  return (
    <span role="img" aria-label={label} className="relative inline-flex shrink-0 text-fg-mute/40">
      {[0, 1, 2, 3, 4].map((n) => (
        <svg key={n} viewBox="0 0 16 16" className="h-3 w-3" fill="currentColor" aria-hidden="true">
          <path d={STAR} />
        </svg>
      ))}
      <span className="absolute inset-y-0 left-0 inline-flex overflow-hidden text-warn" style={{ width: `${(value / 5) * 100}%` }}>
        {[0, 1, 2, 3, 4].map((n) => (
          <svg key={n} viewBox="0 0 16 16" className="h-3 w-3 shrink-0" fill="currentColor" aria-hidden="true">
            <path d={STAR} />
          </svg>
        ))}
      </span>
    </span>
  )
}

/** Why the reviews could not be read: switched off, or not there just now. */
const reviewsFailed = (err: unknown): string => (err instanceof CommunityError && err.refused === 'closed' ? t('Reviews are switched off for now') : t('Not available right now'))

const DATE = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric' })

/** The inspector's card for a rated place: the reviews and the form to add one are on it. */
function showPlace(map: ReturnType<typeof useMap>, place: RatedPlace): void {
  if (map) flyThere(map, [place.lon, place.lat], Math.max(map.getZoom(), 16))
  useSelection.getState().selectFeature({
    lon: place.lon,
    lat: place.lat,
    model: { kicker: t('Rated place'), title: place.name, badges: [], rows: [], links: [], place: { key: place.key, name: place.name, lon: place.lon, lat: place.lat } },
  })
}

/** A place's newest reviews, asked for as it is unfolded. */
function PlaceReviewList({ place, onOpen }: { place: RatedPlace; onOpen(): void }) {
  const [found, setFound] = useState<{ reviews: Review[] } | { failed: string } | null>(null)
  const { key, name, lon, lat } = place
  useEffect(() => {
    const controller = new AbortController()
    fetchReviews({ key, name, lon, lat }, undefined, controller.signal)
      .then((body) => setFound({ reviews: body.reviews }))
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setFound({ failed: reviewsFailed(err) })
      })
    return () => controller.abort()
  }, [key, name, lon, lat])

  if (!found) return <Note>{t('Loading…')}</Note>
  if ('failed' in found) return <Note>{found.failed}</Note>
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-1 pb-1 pl-1.5">
      <ul className="grid grid-cols-[minmax(0,1fr)] gap-1.5 border-l border-line pl-2.5">
        {found.reviews.slice(0, REVIEWS_SHOWN).map((review) => (
          <li key={review.id} className="grid grid-cols-[minmax(0,1fr)] gap-0.5">
            <span className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-xs font-medium text-fg">{review.nick}</span>
              <StarRow value={review.stars} label={t('{n} of 5 stars', { n: review.stars })} />
            </span>
            {review.text && <p className="line-clamp-3 text-xs leading-snug break-words text-fg-dim">{review.text}</p>}
            <span className="text-[11px] text-fg-mute">{DATE.format(review.updatedAt)}</span>
          </li>
        ))}
      </ul>
      <span>
        <PanelLink label={place.count > REVIEWS_SHOWN ? t('All reviews: {n}', { n: place.count }) : t('Show on map')} onClick={onOpen} />
      </span>
    </div>
  )
}

/** The places visitors have rated, the most reviewed first, each unfolding to its reviews. */
export function PlacesPanel({ onPicked }: { onPicked(): void }) {
  const map = useMap()
  const [query, setQuery] = useState('')
  const [unfolded, setUnfolded] = useState<string | null>(null)
  const [found, setFound] = useState<{ q: string; places: RatedPlace[]; total: number } | { q: string; failed: string } | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    // A moment after the typing stops.
    const timer = setTimeout(() => {
      fetchRatedPlaces(query, 0, controller.signal)
        .then((body) => setFound({ q: query, ...body }))
        .catch((err: unknown) => {
          if (!controller.signal.aborted) setFound({ q: query, failed: reviewsFailed(err) })
        })
    }, 300)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [query])

  const current = found?.q === query ? found : null
  // The next page under the ones shown, for the same search.
  const more = () => {
    if (!current || 'failed' in current) return
    fetchRatedPlaces(query, current.places.length)
      // Places already shown are dropped: a second click before the first page came would add the same page twice.
      .then((body) =>
        setFound((now) =>
          now?.q === query && 'places' in now ? { ...now, places: [...now.places, ...body.places.filter((place) => !now.places.some((had) => had.key === place.key))] } : now,
        ),
      )
      .catch(() => undefined)
  }
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-1 pt-1 pb-2">
      <PanelSearch value={query} onChange={setQuery} label={t('Search rated places')} />
      {!current ? (
        <Note>{t('Loading…')}</Note>
      ) : 'failed' in current ? (
        <Note>{current.failed}</Note>
      ) : current.places.length === 0 ? (
        <Note>{query.trim() ? t('No place matches') : t('No rated places yet. Pick a place on the map to rate it.')}</Note>
      ) : (
        <ul className="-ml-1.5 grid grid-cols-[minmax(0,1fr)]">
          {current.places.map((place) => {
            const open = unfolded === place.key
            return (
              <li key={place.key}>
                <button type="button" aria-expanded={open} className={ITEM} onClick={() => setUnfolded(open ? null : place.key)}>
                  <span className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-[13px] text-fg">{place.name}</span>
                    <Icon path="M4.5 6.5L8 10l3.5-3.5" className={`h-3.5 w-3.5 text-fg-mute transition-transform ${open ? '' : '-rotate-90'}`} />
                  </span>
                  <span className="flex items-center gap-1.5 text-[11px] text-fg-mute tabular-nums">
                    <span className="font-semibold text-fg">{formatAverage(place.average)}</span>
                    <StarRow value={place.average} label={t('{n} of 5 stars', { n: formatAverage(place.average) })} />
                    <span>{t('Reviews: {n}', { n: place.count })}</span>
                  </span>
                </button>
                {open && (
                  <PlaceReviewList
                    place={place}
                    onOpen={() => {
                      showPlace(map, place)
                      onPicked()
                    }}
                  />
                )}
              </li>
            )
          })}
        </ul>
      )}
      {current && 'places' in current && current.total > current.places.length && (
        <span>
          <PanelLink label={`${t('Load more')} · ${current.total - current.places.length}`} onClick={more} />
        </span>
      )}
    </div>
  )
}

const KINDS: readonly { id: PinKind; label: string }[] = [
  { id: 'train', label: t('Trains') },
  { id: 'bus', label: t('Buses') },
  { id: 'tram', label: t('Trams') },
  { id: 'trolleybus', label: t('Trolleybuses') },
  { id: 'minibus', label: t('Minibuses') },
]

const COUNTRY_NAME: Record<Country, string> = { LV: t('Latvia'), LT: t('Lithuania'), EE: t('Estonia') }
/** Each country's networks, by name, for the checklist of places. */
const TOWNS = Object.fromEntries(
  COUNTRIES.map((country) => [
    country,
    Object.keys(NETWORK_COUNTRY)
      .filter((name) => NETWORK_COUNTRY[name] === country)
      .toSorted((a, b) => t(a).localeCompare(t(b), locale)),
  ]),
) as Record<Country, string[]>

/** How many results the search lists. */
const FOUND_SHOWN = 8

/** What the map holds now of one feed: re-read as each refresh comes in, never asked for from here. */
function useHeld(id: 'transit' | 'trains') {
  return useSyncExternalStore(subscribeEntities, () => getPayload(id, 'entities'))
}

/** A tick box of the places checklist: ticked, half ticked (some of a country's towns), or not. */
function Tick({ state, label, count, strong, onClick }: { state: boolean | 'mixed'; label: string; count: number | null; strong?: boolean; onClick(): void }) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={state}
      onClick={onClick}
      title={label}
      className="flex h-6 w-full min-w-0 items-center gap-1.5 rounded px-1 text-left transition-colors hover:bg-ink-700 focus-visible:outline-2 focus-visible:outline-(--cat)"
    >
      <span className={`grid h-3.5 w-3.5 shrink-0 place-items-center rounded-[3px] border ${state ? 'border-(--cat) bg-(--cat) text-ink-950' : 'border-fg-mute/60'}`}>
        {state && (
          <svg viewBox="0 0 12 12" className="h-2.5 w-2.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d={state === 'mixed' ? 'M3 6h6' : 'M2.5 6.2l2.4 2.3L9.5 3.6'} />
          </svg>
        )}
      </span>
      <span className={`min-w-0 flex-1 truncate ${strong ? 'text-xs font-medium text-fg' : 'text-[11px] text-fg-dim'}`}>{label}</span>
      {count !== null && <span className="shrink-0 text-[10px] text-fg-mute tabular-nums">{count}</span>}
    </button>
  )
}

/**
 * Where one kind is shown, as a checklist: "All", each country, and under it the towns that run the
 * kind now (when the server has said which; a frame from the past does not), with how many are out.
 * Ticks add up, by the rule of the country filters (shared/transitPick.ts, toggleRegion).
 */
function PlaceChecklist({ id, served, trainCounts }: { id: PinKind; served: Readonly<Record<string, number>> | null; trainCounts: ReadonlyMap<Country, number> }) {
  const regions = useLayers((s) => regionsOf(s.modeRegion, id))
  const train = id === 'train'
  const every = train ? TRAIN_COUNTRIES : COUNTRIES
  const townCount = (name: string) => served?.[`${id}|${name}`] ?? 0
  // A train runs between towns: it has no town of its own to be shown in.
  const allTowns = (country: Country) => (train ? [] : TOWNS[country])
  // Listed: the towns running the kind now. Ticks still go by every town, so one quiet tonight is not left out tomorrow.
  const townsIn = (country: Country) => allTowns(country).filter((name) => !served || townCount(name) > 0 || regions.includes(name))
  const countryCount = (country: Country): number | null =>
    train ? (trainCounts.get(country) ?? 0) : served ? TOWNS[country].reduce((sum, name) => sum + townCount(name), 0) : null
  const counts = every.map(countryCount)
  const total = counts.includes(null) ? null : counts.reduce<number>((sum, n) => sum + (n ?? 0), 0)
  const click = (region: string) => useLayers.getState().setModeRegion(id, toggleRegion(regions, region, every, allTowns))
  return (
    <div className="@container mx-0.5 mb-1 max-h-64 overflow-y-auto overscroll-contain rounded-lg border border-line bg-ink-850 p-1">
      <Tick state={isTicked(regions, 'all', every) || (canonical(regions, every).length > 0 && 'mixed')} label={t('All')} count={total} strong onClick={() => click('all')} />
      {every.map((country, i) => {
        const towns = townsIn(country)
        const on = isTicked(regions, country, every)
        return (
          <div key={country} className="mt-0.5 border-t border-line/60 pt-0.5">
            <Tick state={on || (towns.some((town) => regions.includes(town)) && 'mixed')} label={COUNTRY_NAME[country]} count={counts[i]} strong onClick={() => click(country)} />
            {towns.length > 0 && (
              <div className="grid grid-cols-1 gap-x-0.5 pl-2.5 @[19rem]:grid-cols-2">
                {towns.map((town) => (
                  <Tick key={town} state={isTicked(regions, town, every)} label={t(town)} count={served ? townCount(town) : null} onClick={() => click(town)} />
                ))}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

/** A tick's name: a country's, or a town's in the reader's language. */
const placeName = (tick: string) => COUNTRY_NAME[tick as Country] ?? t(tick)

/** What the folded checklist shows: "All", "None", the place ticked, or the first and how many more. */
function ticksLabel(regions: readonly string[], every: readonly Country[]): string {
  const ticks = canonical(regions, every)
  if (ticks[0] === 'all') return t('All')
  if (ticks.length === 0) return t('None')
  return ticks.length === 1 ? placeName(ticks[0]) : `${placeName(ticks[0])} +${ticks.length - 1}`
}

/** One kind of transport: a switch with its map pin, how many are out, and where it is shown. */
function KindRow({ id, label, count, served, trainCounts }: { id: PinKind; label: string; count: number | null; served: Readonly<Record<string, number>> | null; trainCounts: ReadonlyMap<Country, number> }) {
  const visible = useLayers((s) => s.visible)
  const hidden = useLayers((s) => s.hiddenModes)
  const regions = useLayers((s) => regionsOf(s.modeRegion, id))
  const [open, setOpen] = useState(false)
  const train = id === 'train'
  const layer = train ? trainsLayer : transitLayer
  const layerOn = isLayerOn(visible, layer.id, layer.defaultOn)
  const every = train ? TRAIN_COUNTRIES : COUNTRIES
  // Nothing ticked shows nothing, so the kind reads as off too.
  const none = canonical(regions, every).length === 0
  const shown = layerOn && (train || !hidden[id])
  const on = shown && !none
  const toggle = () => {
    const { toggle: toggleLayer, setModeHidden, setModeRegion } = useLayers.getState()
    // Switched on with nothing ticked: shown everywhere again.
    if (none) {
      setModeRegion(id, ['all'])
      if (!train) setModeHidden(id, false)
      if (!layerOn) toggleLayer(layer.id, layer.defaultOn)
      return
    }
    if (train) return toggleLayer(layer.id, layer.defaultOn)
    setModeHidden(id, on)
    // Showing a kind while the whole layer is off has to switch the layer on as well.
    if (!on && !layerOn) toggleLayer(layer.id, layer.defaultOn)
  }
  const [r, g, b] = KIND_COLORS[id]
  const where = t('Where to show: {kind}', { kind: label })
  const shownAt = ticksLabel(regions, every)
  const ticks = canonical(regions, every)
  const shownAll = ticks[0] === 'all' || ticks.length === 0 ? shownAt : ticks.map(placeName).join(', ')
  return (
    <li>
     <div className="flex items-center gap-1">
      <button type="button" role="switch" aria-checked={on} onClick={toggle} className={`${ITEM} !flex min-w-0 flex-1 items-center gap-2`}>
        {/* The kind's own pin, as the map draws it: in its colour while shown, grey while not. */}
        <span
          className={`grid h-6 w-6 shrink-0 place-items-center rounded-full ${on ? 'text-[#111]' : 'bg-ink-800 text-fg-mute'}`}
          style={on ? ({ background: `rgb(${r} ${g} ${b})` } as CSSProperties) : undefined}
        >
          <svg viewBox="0 0 24 24" className="h-3.5 w-3.5" fill="currentColor" fillRule="evenodd" aria-hidden="true">
            <path d={GLYPH[id]} />
          </svg>
        </span>
        <span className={`min-w-0 flex-1 truncate text-[13px] ${on ? 'text-fg' : 'text-fg-mute'}`}>{label}</span>
        {on && count !== null && <span className="shrink-0 text-[11px] text-fg-dim tabular-nums">{count}</span>}
      </button>
      <button
        type="button"
        disabled={!shown}
        aria-expanded={shown && open}
        aria-label={`${where}: ${shownAll}`}
        title={`${where}: ${shownAll}`}
        onClick={() => setOpen(!open)}
        className="flex h-7 w-[6.25rem] shrink-0 items-center gap-1 rounded-md bg-ink-800 px-1.5 text-xs text-fg-dim hover:text-fg focus-visible:outline-2 focus-visible:outline-(--cat) disabled:opacity-40"
      >
        <span className="min-w-0 flex-1 truncate text-left">{shownAt}</span>
        <Icon path="M4.5 6.5L8 10l3.5-3.5" className={`h-3 w-3 shrink-0 transition-transform ${shown && open ? '' : '-rotate-90'}`} />
      </button>
     </div>
      {/* Stays open with nothing ticked, so places can be ticked one by one from there. */}
      {shown && open && <PlaceChecklist id={id} served={served} trainCounts={trainCounts} />}
    </li>
  )
}

interface Found {
  key: string
  kind: PinKind
  title: string
  detail: string
  /** The vehicles it stands for: going to it picks the one nearest the view. */
  vehicles: (TransitVehicle | Train)[]
}

/** Routes and trains on the road now that match the search, across the kinds being shown. */
function search(query: string, vehicles: readonly TransitVehicle[], trains: readonly Train[]): Found[] {
  const q = query.trim().toLocaleLowerCase(locale)
  if (!q) return []
  const has = (...texts: (string | null | undefined)[]) => texts.some((text) => text?.toLocaleLowerCase(locale).includes(q))
  const routes = new Map<string, Found>()
  for (const vehicle of vehicles) {
    const { route, mode, network } = vehicle.props
    // A route number has to start with what was typed ("3" is not 13); a town's name may hold it anywhere.
    if (!route || !(route.toLocaleLowerCase(locale).startsWith(q) || has(network))) continue
    const key = `${network}|${mode}|${route}`
    const found = routes.get(key)
    if (found) found.vehicles.push(vehicle)
    else routes.set(key, { key, kind: mode, title: `${MODE_LABEL[mode]} ${route}`, detail: network, vehicles: [vehicle] })
  }
  const out = [...routes.values()]
  for (const train of trains) {
    const { number, route, nextStop, destination } = train.props
    if (!(number.toLocaleLowerCase(locale).startsWith(q) || has(route, nextStop, destination))) continue
    out.push({ key: train.id, kind: 'train', title: t('Train {number}', { number }), detail: [route, nextStop && `→ ${nextStop}`].filter(Boolean).join(' · '), vehicles: [train] })
  }
  // An exact route number first, then the others as a timetable lists them.
  const exact = (found: Found) => Number(found.title.toLocaleLowerCase(locale).endsWith(` ${q}`))
  return out.toSorted((a, b) => exact(b) - exact(a) || a.title.localeCompare(b.title, locale, { numeric: true }))
}

/**
 * Each kind of public transport switched on and off by itself, and shown in the countries and towns
 * ticked in its checklist: the server sends only what is picked (shared/transitPick.ts). The search finds routes by number or town, and trains by number, line or next stop, among those.
 */
export function TransportPanel({ onPicked }: { onPicked(): void }) {
  const [query, setQuery] = useState('')
  const visible = useLayers((s) => s.visible)
  const held = useHeld('transit')
  const hiddenModes = useLayers((s) => s.hiddenModes)
  const modeRegion = useLayers((s) => s.modeRegion)
  // A frame from the past comes whole: cut down to the pick, as the map draws it.
  const pick = transitPick({ hiddenModes, modeRegion })
  const vehicles = ((held?.entities ?? []) as TransitVehicle[]).filter((vehicle) => picked(vehicle, pick))
  const served = held?.served ?? null
  const trains = (useHeld('trains')?.entities ?? []) as Train[]
  const trainRegions = useLayers((s) => regionsOf(s.modeRegion, 'train'))
  // The trains feed is small and comes whole: cut down here, as the map does.
  const shownTrains = trains.filter((train) => trainShown(train, trainRegions))
  const trainCounts = new Map<Country, number>()
  for (const train of trains) trainCounts.set(trainCountry(train), (trainCounts.get(trainCountry(train)) ?? 0) + 1)
  const counts = new Map<PinKind, number>()
  for (const vehicle of vehicles) counts.set(vehicle.props.mode, (counts.get(vehicle.props.mode) ?? 0) + 1)
  const transitOn = isLayerOn(visible, transitLayer.id, transitLayer.defaultOn)
  const trainsOn = isLayerOn(visible, trainsLayer.id, trainsLayer.defaultOn)
  const found = search(query, transitOn ? vehicles : [], trainsOn ? shownTrains : [])

  const go = (item: Found) => {
    const centre = getMap()?.getCenter()
    const away = (vehicle: TransitVehicle | Train) => (centre ? haversine(centre.lng, centre.lat, vehicle.lon, vehicle.lat) : 0)
    goToEntity(item.vehicles.reduce((best, vehicle) => (away(vehicle) < away(best) ? vehicle : best)))
    onPicked()
  }

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-1 pt-1 pb-2">
      <PanelSearch value={query} onChange={setQuery} label={t('Search a route, town, train or its next stop')} short={t('Route, town or train')} />
      {query.trim() &&
        (!transitOn && !trainsOn ? (
          <Note>{t('Switch a kind on to search it')}</Note>
        ) : found.length === 0 ? (
          <Note>{t('Nothing on the road matches')}</Note>
        ) : (
          <ul className="-ml-1.5 grid grid-cols-[minmax(0,1fr)]">
            {found.slice(0, FOUND_SHOWN).map((item) => (
              <li key={item.key}>
                <button type="button" className={ITEM} onClick={() => go(item)}>
                  <span className="flex items-baseline gap-2">
                    <span className="min-w-0 flex-1 truncate text-[13px] text-fg">{item.title}</span>
                    {item.kind !== 'train' && <span className="shrink-0 text-[11px] text-fg-mute tabular-nums">{t('{n} on the road', { n: item.vehicles.length })}</span>}
                  </span>
                  {item.detail && <span className="truncate text-[11px] text-fg-mute">{item.detail}</span>}
                </button>
              </li>
            ))}
          </ul>
        ))}
      {/* Out to the menu's edge, each kind's pin under the category's tile: room for the name and the place. */}
      <ul className="-ml-[2.75rem] grid grid-cols-[minmax(0,1fr)] gap-px">
        {KINDS.map((kind) => (
          <KindRow
            key={kind.id}
            id={kind.id}
            label={kind.label}
            count={kind.id === 'train' ? (trainsOn ? shownTrains.length : null) : transitOn ? (counts.get(kind.id as TransitMode) ?? 0) : null}
            served={served}
            trainCounts={trainCounts}
          />
        ))}
      </ul>
      <Note>{t('Only the kinds and places switched on are loaded.')}</Note>
      <span>
        <PanelLink
          label={t('All vehicles, as a list')}
          onClick={() => {
            useWindows.getState().open('transport')
            onPicked()
          }}
        />
      </span>
    </div>
  )
}

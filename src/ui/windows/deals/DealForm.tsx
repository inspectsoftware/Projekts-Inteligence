import { type ReactNode, useEffect, useState } from 'react'
import { DEAL_COUNTRIES, type DealCountry, type DealInput, LIMITS, UNITS, addDays, checkDeal, guessCountry, todayIn } from '../../../../shared/community'
import { t } from '../../../i18n'
import { formatLat, formatLon } from '../../../lib/coords'
import { useMap } from '../../../map/instance'
import { CommunityError, UNIT_LABEL, postDeal } from '../../../runtime/community'
import { type DealDraft, useDeals } from '../../../state/deals'
import { Segmented } from '../../kit'
import { FIELD_PROBLEM, refusalText } from './refusals'

const INPUT = 'min-w-0 w-full border border-line bg-ink-850 px-2 py-1 text-[11px] text-fg placeholder:text-fg-mute focus:border-accent focus:outline-none'
const BUTTON = 'border border-line bg-ink-850 py-1.5 text-[10px] tracking-[0.16em] text-fg-dim uppercase transition-colors hover:bg-ink-700 hover:text-accent disabled:opacity-40'

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="grid gap-0.5">
      <span className="text-[10px] tracking-[0.12em] text-fg-mute uppercase">{label}</span>
      {children}
    </label>
  )
}

type Where = 'place' | 'centre'

/** A new deal: what the shop asks, until when, and where. Checked as it is typed by the same rules the server uses. */
export function DealForm({ draft }: { draft: DealDraft }) {
  const map = useMap()
  const [today] = useState(() => todayIn(Date.now()))
  const hasPlace = typeof draft.lon === 'number' && typeof draft.lat === 'number'
  const [where, setWhere] = useState<Where>(hasPlace ? 'place' : 'centre')
  // The map centre is read as it is drawn: moving the map draws the form again.
  const [, setMoved] = useState(0)
  useEffect(() => {
    if (!map || where !== 'centre') return
    const moved = () => setMoved((n) => n + 1)
    map.on('moveend', moved)
    return () => {
      map.off('moveend', moved)
    }
  }, [map, where])
  const centre = map?.getCenter()
  const spot = where === 'place' && hasPlace ? { lon: draft.lon!, lat: draft.lat! } : centre ? { lon: centre.lng, lat: centre.lat } : null
  const [form, setForm] = useState(() => ({
    shop: draft.shop ?? '',
    product: draft.product ?? '',
    price: draft.price === undefined ? '' : String(draft.price),
    oldPrice: draft.oldPrice ? String(draft.oldPrice) : '',
    unit: draft.unit ?? 'pc',
    // Null until picked: guessed from the spot as it moves, so a shop found by moving the map gets its own country.
    country: (draft.country ?? null) as DealCountry | null,
    validFrom: draft.validFrom ?? today,
    validTo: draft.validTo ?? addDays(today, 7),
    link: draft.link ?? '',
  }))
  const [touched, setTouched] = useState(false)
  const [sending, setSending] = useState(false)
  const [refused, setRefused] = useState<string | null>(null)
  const edit = (change: Partial<typeof form>) => {
    setForm((now) => ({ ...now, ...change }))
    setTouched(true)
    setRefused(null)
  }

  const country = form.country ?? (spot ? guessCountry(spot.lon, spot.lat) : 'LV')
  const input: DealInput = {
    ...form,
    country,
    oldPrice: form.oldPrice.trim() || null,
    link: form.link.trim() || null,
    lon: spot?.lon ?? NaN,
    lat: spot?.lat ?? NaN,
    place: where === 'place' ? (draft.place ?? null) : null,
  }
  const checked = checkDeal(input, today)
  const problem = 'refused' in checked ? FIELD_PROBLEM[checked.field] : null
  const { closeDraft, bump } = useDeals.getState()

  const submit = () => {
    if (problem || sending) return setTouched(true)
    setSending(true)
    postDeal(input)
      .then(() => {
        bump()
        closeDraft()
      })
      .catch((err: unknown) => setRefused(refusalText(err instanceof CommunityError ? err.refused : 'unavailable')))
      .finally(() => setSending(false))
  }

  return (
    <form
      className="flex min-h-0 flex-1 flex-col text-[11px]"
      onSubmit={(event) => {
        event.preventDefault()
        submit()
      }}
    >
      <div className="grid min-h-0 flex-1 content-start gap-2 overflow-y-auto p-3">
        <Field label={t('Shop')}>
          <input value={form.shop} onChange={(e) => edit({ shop: e.target.value })} maxLength={LIMITS.shop.max} placeholder="Rimi, Maxima, Selver…" className={INPUT} />
        </Field>
        <Field label={t('Product')}>
          <input value={form.product} onChange={(e) => edit({ product: e.target.value })} maxLength={LIMITS.product.max} placeholder={t('Milk 2.5%, 1 l')} className={INPUT} />
        </Field>
        <div className="grid grid-cols-3 gap-2">
          <Field label={t('Price, €')}>
            <input value={form.price} onChange={(e) => edit({ price: e.target.value })} inputMode="decimal" maxLength={9} placeholder="1,99" className={INPUT} />
          </Field>
          <Field label={t('Old price, €')}>
            <input value={form.oldPrice} onChange={(e) => edit({ oldPrice: e.target.value })} inputMode="decimal" maxLength={9} placeholder="2,49" className={INPUT} />
          </Field>
          <Field label={t('Per')}>
            <select value={form.unit} onChange={(e) => edit({ unit: e.target.value })} className={INPUT}>
              {UNITS.map((unit) => (
                <option key={unit} value={unit}>
                  {UNIT_LABEL[unit]}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <div className="grid grid-cols-2 gap-2">
          <Field label={t('Valid from')}>
            <input type="date" value={form.validFrom} min={addDays(today, -LIMITS.DEAL_FROM_BACK_DAYS)} max={addDays(today, LIMITS.MAX_DEAL_DAYS)} onChange={(e) => edit({ validFrom: e.target.value })} className={`${INPUT} scheme-dark`} />
          </Field>
          <Field label={t('Valid until')}>
            <input type="date" value={form.validTo} min={today} max={addDays(today, LIMITS.MAX_DEAL_DAYS)} onChange={(e) => edit({ validTo: e.target.value })} className={`${INPUT} scheme-dark`} />
          </Field>
        </div>
        <Segmented<DealCountry>
          label={t('Country')}
          value={country}
          options={DEAL_COUNTRIES.map((code) => ({ id: code, label: code, hint: code }))}
          onChange={(country) => edit({ country })}
        />
        <Field label={t('Link to the offer (optional)')}>
          <input type="url" value={form.link} onChange={(e) => edit({ link: e.target.value })} maxLength={LIMITS.link} placeholder="https://" className={INPUT} />
        </Field>
        <div className="grid gap-1">
          <span className="text-[10px] tracking-[0.12em] text-fg-mute uppercase">{t('Where')}</span>
          {hasPlace && (
            <Segmented<Where>
              label={t('Where')}
              value={where}
              options={[
                { id: 'place', label: t('The selected place'), hint: draft.placeName ?? t('The selected place') },
                { id: 'centre', label: t('Map centre'), hint: t('The middle of the map as it is now') },
              ]}
              onChange={setWhere}
            />
          )}
          <p className="text-[10px] text-fg-dim tabular-nums">
            {where === 'place' && draft.placeName ? `${draft.placeName} · ` : ''}
            {spot ? `${formatLat(spot.lat)}  ${formatLon(spot.lon)}` : t('Not available right now')}
            {where === 'centre' && ` · ${t('Move the map to put the shop in the middle')}`}
          </p>
        </div>
      </div>

      <footer className="grid shrink-0 gap-2 border-t border-line p-3">
        {(refused || (touched && problem)) && (
          <p role="alert" className="text-[10px] text-warn">
            {refused ?? problem}
          </p>
        )}
        <div className="grid grid-cols-2 gap-px bg-line p-px">
          <button type="button" onClick={closeDraft} className={BUTTON}>
            {t('Cancel')}
          </button>
          <button type="submit" disabled={sending || (touched && !!problem)} className={BUTTON}>
            {sending ? t('Sending…') : t('Add the deal')}
          </button>
        </div>
        <p className="text-[10px] text-fg-mute">{t('Everyone sees what you add. Only a salted fingerprint of your address is kept, to stop floods.')}</p>
      </footer>
    </form>
  )
}

import { useEffect, useRef, useState } from 'react'
import { t } from '../i18n'
import { BASE_MODES, type BaseMode, RASTER_BASES, recentEnd, zoomCeiling } from '../map/basemaps'
import { PATIENT_SCHEME, patientUrl } from '../map/patientTiles'
import { useRewind } from '../state/rewind'
import { THEMES, VISION_MODES, useRecent, useUi } from '../state/ui'
import { useWindows } from '../state/windows'
import { SectionTitle, Segmented } from './kit'
import { FLOAT_SHADOW, Icon } from './NavBar'
import { WINDOWS, toggleWindow } from './windows/registry'

/** Rīga, which every preview shows, and the level each base is shown at: the whole gulf, or for the 3D base the city itself. */
const RIGA = { lon: 24.105, lat: 56.949 }
const PREVIEW_ZOOM: Record<Exclude<BaseMode, 'dark'>, number> = { imagery: 7, satellite3d: 12, recent: 8, daily: 6, night: 6 }

function tileOf(z: number): { x: number; y: number } {
  const n = 2 ** z
  const lat = (RIGA.lat * Math.PI) / 180
  return {
    x: Math.floor(((RIGA.lon + 180) / 360) * n),
    y: Math.floor(((1 - Math.log(Math.tan(lat) + 1 / Math.cos(lat)) / Math.PI) / 2) * n),
  }
}

/**
 * The tiles a base's preview is made of, bottom first: one real tile of the base over Rīga, taken from
 * the same services the map draws it from (they are in the page's img-src already). The recent base is
 * the yearly mosaic with the newest pass laid over it, as on the map, so a cloudy or missing pass leaves no hole.
 */
function previewTiles(mode: Exclude<BaseMode, 'dark'>, now: Date, back: number): string[] {
  const { sources } = RASTER_BASES[mode]
  const picked = mode === 'recent' ? [sources[0], sources.at(-1)!] : [sources[0]]
  const z = PREVIEW_ZOOM[mode]
  const { x, y } = tileOf(z)
  return picked.map((source) => {
    const template = source.tiles(mode === 'recent' ? recentEnd(now, back) : now)
    const url = template.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y))
    return url.startsWith(`${PATIENT_SCHEME}://`) ? patientUrl(url) : url
  })
}

/** The drawn map has no picture to borrow: a small drawing of a coast, a river and roads, in the page's own greys. */
function DrawnPreview() {
  return (
    <svg viewBox="0 0 96 64" preserveAspectRatio="xMidYMid slice" className="h-full w-full" aria-hidden="true">
      <rect width="96" height="64" className="fill-ink-800" />
      <path d="M0 0h44c-6 8-4 16 4 20s10 12 2 18-22 4-30 14L0 56z" className="fill-ink-950" />
      <path d="M50 38c10 4 18 2 26 10s14 10 20 10" className="fill-none stroke-ink-950" strokeWidth="2.5" />
      <path d="M30 64L58 30l38-6M58 30L64 0M40 44l40 20" className="fill-none stroke-fg-mute" strokeWidth="1.2" />
      <path d="M66 14l20 6M70 40l-8 24" className="fill-none stroke-line-strong" strokeWidth="0.8" />
      <circle cx="58" cy="30" r="2" className="fill-fg" />
    </svg>
  )
}

function BasePreview({ mode }: { mode: BaseMode }) {
  const back = useRecent((s) => s.back)
  // The day it was first drawn: the daily pass is yesterday's, and a preview need not follow midnight.
  const [now] = useState(() => new Date())
  if (mode === 'dark') return <DrawnPreview />
  return (
    <span className="relative block h-full w-full overflow-hidden bg-ink-950">
      {previewTiles(mode, now, back).map((src) => (
        <img
          key={src}
          src={src}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          // The 3D base leans back, as the map does when it is chosen.
          className={`absolute inset-0 h-full w-full object-cover ${mode === 'satellite3d' ? 'origin-bottom scale-[1.6] [transform:perspective(90px)_rotateX(28deg)]' : ''}`}
        />
      ))}
    </span>
  )
}

/** The bases as pictures, then the filter, the theme and a way to the rest of the settings. On a phone it sits in the drawer. */
export function ViewPanel({ onDone }: { onDone?(): void }) {
  const base = useUi((s) => s.base)
  const setBase = useUi((s) => s.setBase)
  const vision = useUi((s) => s.vision)
  const setVision = useUi((s) => s.setVision)
  const theme = useUi((s) => s.theme)
  const setTheme = useUi((s) => s.setTheme)
  const display = WINDOWS.find((def) => def.id === 'display')!
  const chosen = BASE_MODES.find((mode) => mode.id === base)

  return (
    <div className="grid gap-3">
      <div role="radiogroup" aria-label={t('Basemap')} className="grid grid-cols-3 gap-2">
        {BASE_MODES.map((mode) => {
          const active = mode.id === base
          return (
            <button
              key={mode.id}
              type="button"
              role="radio"
              aria-checked={active}
              title={mode.hint}
              onClick={() => setBase(mode.id)}
              className="group grid gap-1 text-left"
            >
              <span
                className={`block aspect-[3/2] overflow-hidden rounded-lg ring-1 transition-shadow ${active ? 'ring-2 ring-fg-strong' : 'ring-line group-hover:ring-line-strong'}`}
              >
                <BasePreview mode={mode.id} />
              </span>
              <span className={`truncate text-xs font-medium ${active ? 'text-fg-strong' : 'text-fg-dim group-hover:text-fg'}`}>{mode.label}</span>
            </button>
          )
        })}
      </div>
      {chosen && (
        <p className="text-[11px] leading-snug text-fg-mute">
          {chosen.detail} {t('Zoom limit {zoom}.', { zoom: zoomCeiling(base) })}
        </p>
      )}
      <div>
        <SectionTitle>{t('Vision')}</SectionTitle>
        <Segmented label={t('Vision mode')} value={vision} options={VISION_MODES} onChange={setVision} />
      </div>
      <div>
        <SectionTitle>{t('Theme')}</SectionTitle>
        <Segmented label={t('Theme')} value={theme} options={THEMES} onChange={setTheme} />
      </div>
      <button
        type="button"
        onClick={() => {
          if (!useWindows.getState().windows.display?.open) toggleWindow(display)
          else useWindows.getState().focus('display')
          onDone?.()
        }}
        className="flex items-center justify-between rounded-xl px-2 py-1.5 text-left text-xs text-fg-dim transition-colors hover:bg-ink-700 hover:text-fg-strong"
      >
        {t('More view settings')}
        <Icon path="M6 3.5L10.5 8 6 12.5" className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}

/**
 * The look of the map, in its own corner: bottom left, over the coordinates line. A small picture of
 * the base in use opens the bases as pictures. While the side menu is open it moves out to the menu's right.
 */
export function ViewDock() {
  const base = useUi((s) => s.base)
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const label = BASE_MODES.find((mode) => mode.id === base)?.label
  // Above the rewind bar while it is open along the bottom.
  const rewindOpen = useRewind((s) => s.open)

  useEffect(() => {
    if (!open) return
    const onPointer = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && setOpen(false)
    document.addEventListener('pointerdown', onPointer)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onPointer)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  return (
    <div
      ref={ref}
      className={`side-follow pointer-events-auto absolute ${rewindOpen ? 'bottom-14' : 'bottom-10'} left-[calc(var(--menu-inset,0px)+0.75rem)] z-20 max-md:hidden`}
    >
      {open && (
        <div
          role="dialog"
          aria-label={t('View')}
          className={`absolute bottom-full left-0 mb-2 w-[22rem] rounded-2xl border border-line bg-ink-900 p-3 ${FLOAT_SHADOW}`}
        >
          <ViewPanel onDone={() => setOpen(false)} />
        </div>
      )}
      <button
        type="button"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen(!open)}
        className={`flex h-11 items-center gap-2.5 rounded-xl border border-line bg-ink-900 p-1 pr-3 text-left transition-colors hover:bg-ink-800 ${FLOAT_SHADOW}`}
      >
        <span className="block h-9 w-12 overflow-hidden rounded-lg ring-1 ring-line">
          <BasePreview mode={base} />
        </span>
        <span className="grid leading-tight">
          <span className="text-sm font-medium text-fg-strong">{t('View')}</span>
          <span className="text-[11px] text-fg-mute">{label}</span>
        </span>
      </button>
    </div>
  )
}

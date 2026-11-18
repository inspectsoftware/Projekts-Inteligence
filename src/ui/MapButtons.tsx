import type { Map } from 'maplibre-gl'
import type { ReactNode } from 'react'
import { t } from '../i18n'
import { flyHome } from '../map/camera'
import { spinStepUnderWay } from '../map/dayNight'
import { useMap } from '../map/instance'
import { useUi } from '../state/ui'
import { HoverName } from './NavBar'

/** Every button not in the zoom pill is a circle of its own on a wide screen. */
const ROUND = 'md:[&>button]:rounded-full md:[&>button]:border md:[&>button]:border-line md:[&>button]:shadow-[0_2px_12px_rgb(0_0_0/0.12)]'

function MapButton({ title, onClick, pressed, children }: { title: string; onClick(): void; pressed?: boolean; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={title}
      aria-pressed={pressed}
      onClick={onClick}
      className={`group relative grid h-8 w-8 place-items-center select-none [-webkit-touch-callout:none] bg-ink-850 transition-colors hover:bg-ink-700 hover:text-accent md:h-10 md:w-10 md:bg-ink-900 ${pressed ? 'text-accent' : 'text-fg-dim'}`}
    >
      <svg viewBox="0 0 16 16" className="h-4 w-4 md:h-[18px] md:w-[18px]" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {children}
      </svg>
      {/* The buttons stand on the right edge: their names slide out to the left, over the map. */}
      <HoverName side="left">{title}</HoverName>
    </button>
  )
}

/**
 * Turns or tilts the camera once a move under way has ended: a flight to a place (or home, or a link) lands
 * first, where pressed mid-air it used to stop short of it, and a tilt of these buttons' own ends before the
 * next one reads the pitch. The globe's slow turn is not waited for: it gives way, and starts again later
 * as after the zoom buttons (byHand, map/dayNight.ts).
 */
function afterFlight(map: Map, go: () => void): void {
  // The moveend may be that of a flight cut short by a new one (a search result, an alert, flyHome, or
  // the zoom ceiling's stop-then-ease): look again once that tick is over and wait for the new flight.
  if (map.isMoving() && !spinStepUnderWay()) map.once('moveend', () => setTimeout(() => afterFlight(map, go), 0))
  else go()
}

/** Zoom, north-up and home, for mouse users without a wheel, and on a phone the one way home. */
export function MapButtons() {
  const map = useMap()
  const relief = useUi((s) => s.relief)
  const setRelief = useUi((s) => s.setRelief)
  if (!map) return null

  const toggleRelief = () => {
    setRelief(!relief)
    afterFlight(map, () => {
      // Relief seen from straight above is only shading: tilt the first look at it. Turning it off
      // lays the map flat again, or the tilted buildings would still look like 3D left on. Read when
      // the camera is free, so pressed twice while it tilts it still ends where the relief now is.
      const on = useUi.getState().relief
      if (on && map.getPitch() < 30) map.easeTo({ pitch: 55, duration: 800 }, { byHand: true })
      if (!on && map.getPitch() > 0) map.easeTo({ pitch: 0, duration: 800 }, { byHand: true })
    })
  }

  return (
    // data-snap: a dragged window is drawn to these edges as it is to another window's.
    // On a wide screen: round buttons at mid-height on the right, zoom in and out sharing one pill.
    <div
      data-snap
      className={`pointer-events-auto absolute top-13 right-3 z-10 grid gap-px border border-line bg-line md:top-1/2 md:-translate-y-1/2 md:gap-2 md:border-0 md:bg-transparent ${ROUND}`}
    >
      {/* Rounded at its ends rather than clipped, so the buttons' names can slide out past its edge. */}
      <div className="grid gap-px bg-line md:rounded-full md:[&>button:first-child]:rounded-t-full md:[&>button:last-child]:rounded-b-full md:border md:border-line md:shadow-[0_2px_12px_rgb(0_0_0/0.12)]">
        {/* byHand: zoomed out onto the globe by these, it starts turning as after the wheel (map/dayNight.ts). */}
        <MapButton title={t('Zoom in')} onClick={() => map.zoomIn(undefined, { byHand: true })}>
          <path d="M8 3v10M3 8h10" />
        </MapButton>
        <MapButton title={t('Zoom out')} onClick={() => map.zoomOut(undefined, { byHand: true })}>
          <path d="M3 8h10" />
        </MapButton>
      </div>
      <MapButton title={t('North up, flat')} onClick={() => afterFlight(map, () => map.easeTo({ bearing: 0, pitch: 0, duration: 600 }, { byHand: true }))}>
        <path d="M8 2l3.5 11L8 10.5 4.5 13 8 2z" />
      </MapButton>
      <MapButton title={t('3D terrain and buildings')} onClick={toggleRelief} pressed={relief}>
        <path d="M1.5 13l4.5-8 3 5 2-3 3.5 6z" />
      </MapButton>
      {/* Street level (map/walk.ts) is set aside for now: its button comes back here when it is ready. */}
      <MapButton title={t('Baltic overview')} onClick={() => flyHome(map)}>
        <path d="M2.5 8L8 3l5.5 5M4 7v6h8V7" />
      </MapButton>
    </div>
  )
}

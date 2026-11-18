import { type KeyboardEvent, type ReactNode, type RefObject, useEffect, useRef, useState } from 'react'
import { pictureOf } from '../../../../shared/adapters/cams'
import type { Cam } from '../../../../shared/feeds'
import { t } from '../../../i18n'
import { useMap } from '../../../map/instance'
import { getEntity } from '../../../runtime/entityStore'
import { useSelection } from '../../../state/selection'
import { EmbedFrame } from '../../media/EmbedFrame'
import { HlsVideo } from '../../media/HlsVideo'
import { Icon } from '../../NavBar'
import { useOnScreen, useTicker } from './hooks'
import { useCctv } from './store'

const ICON_BUTTON =
  'grid h-8 w-8 shrink-0 place-items-center rounded-full text-fg-dim transition-colors hover:bg-ink-700 hover:text-fg-strong focus-visible:outline-2 focus-visible:outline-fg-strong disabled:opacity-35 disabled:hover:bg-transparent'
const TEXT_BUTTON = 'rounded-full bg-ink-800 px-3 py-1.5 font-sans text-xs font-medium text-fg transition-colors hover:bg-ink-700 hover:text-fg-strong disabled:opacity-40'

const BACK = 'M10 3.5L5.5 8l4.5 4.5'
const PREV = 'M9.5 4L5.5 8l4 4'
const NEXT = 'M6.5 4l4 4-4 4'
const FULL = 'M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10'
const SHRINK = 'M6 2.5V6H2.5M13.5 6H10V2.5M10 13.5V10h3.5M2.5 10H6v3.5'
const PIN = 'M8 14s4.5-4.2 4.5-7.5a4.5 4.5 0 10-9 0C3.5 9.8 8 14 8 14zM8 8a1.5 1.5 0 100-3 1.5 1.5 0 000 3z'

/** "10 s", "5 min": how often a still is replaced. */
const pace = (seconds: number) => (seconds < 90 ? `${seconds} s` : `${Math.round(seconds / 60)} min`)

type Load = 'loading' | 'ready' | 'failed'

/**
 * Whether the picture inside `ref` has shown up: its first frame, the first still, or the other
 * site's page. Read in the capture phase, where media events that do not bubble still pass by.
 * A still's later frames are not waited for again, so the picture never blinks as it renews.
 */
function useLoad(ref: RefObject<HTMLElement | null>, key: string): [Load, () => void] {
  const [load, setLoad] = useState<{ key: string; load: Load }>({ key, load: 'loading' })
  // A video is out only if it never started, as the player says the rest itself. hls.js says so here, not with an 'error' event.
  const videoFailed = () => setLoad((now) => (now.key === key && now.load === 'ready' ? now : { key, load: 'failed' }))
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const ready = () => setLoad({ key, load: 'ready' })
    const failed = (event: Event) => {
      // A still that fails is out, whenever it happens.
      if (event.target instanceof HTMLImageElement) setLoad({ key, load: 'failed' })
      else if (event.target instanceof HTMLVideoElement) setLoad((now) => (now.key === key && now.load === 'ready' ? now : { key, load: 'failed' }))
    }
    const events = ['load', 'loadeddata', 'playing']
    for (const name of events) el.addEventListener(name, ready, true)
    el.addEventListener('error', failed, true)
    return () => {
      for (const name of events) el.removeEventListener(name, ready, true)
      el.removeEventListener('error', failed, true)
    }
  }, [ref, key])
  return [load.key === key ? load.load : 'loading', videoFailed]
}

/** Whether `ref` is the page's full-screen element, followed as the browser or Escape changes it. */
function useFullscreen(ref: RefObject<HTMLElement | null>): [boolean, () => void] {
  const [full, setFull] = useState(false)
  useEffect(() => {
    const onChange = () => setFull(document.fullscreenElement === ref.current && ref.current !== null)
    document.addEventListener('fullscreenchange', onChange)
    return () => document.removeEventListener('fullscreenchange', onChange)
  }, [ref])
  const toggle = () => {
    if (document.fullscreenElement) void document.exitFullscreen()
    else void ref.current?.requestFullscreen?.().catch(() => {})
  }
  return [full, toggle]
}

/** An endless video file. It is let go of when the element leaves the page: otherwise the download runs on until the element is collected. */
function EndlessVideo({ src, title }: { src: string; title: string }) {
  const ref = useRef<HTMLVideoElement>(null)
  useEffect(() => {
    const video = ref.current!
    video.src = src
    return () => {
      video.removeAttribute('src')
      video.load()
    }
  }, [src])
  return <video ref={ref} muted autoPlay playsInline controls aria-label={title} className="h-full w-full object-contain" />
}

/** Beside the name: red and pulsing for a stream, quiet with its pace for a still. Not on the picture: a publisher's player keeps its frame to itself. */
function OnAir({ cam }: { cam: Cam }) {
  const live = cam.kind !== 'still'
  return (
    <span className={`flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 font-sans text-[11px] font-semibold ${live ? 'bg-danger/15 text-danger' : 'bg-ink-800 text-fg-dim'}`}>
      {live && <i aria-hidden="true" className="h-1.5 w-1.5 animate-pulse rounded-full bg-danger" />}
      {live ? t('Live') : cam.refreshS ? t('Every {pace}', { pace: pace(cam.refreshS) }) : t('Still')}
    </span>
  )
}

/**
 * One camera, large: a clean frame with nothing of ours drawn on it, the camera's name, place and
 * live mark above it, and whose it is below. A still renews itself in place; a stream starts once the visitor has asked
 * for it. While the first picture is on its way it says so, and if it never comes it says that and
 * offers to try again. Keys, with the player in focus: ← and → step through the list the grid
 * showed, F fills the screen, Escape goes back to the grid.
 */
export function CamView({ cam, list }: { cam: Cam; list: readonly Cam[] }) {
  const map = useMap()
  const armed = useCctv((s) => s.armed)
  const arm = useCctv((s) => s.arm)
  const back = useCctv((s) => s.back)
  const open = useCctv((s) => s.open)
  const select = useSelection((s) => s.select)
  const root = useRef<HTMLDivElement>(null)
  const frame = useRef<HTMLDivElement>(null)
  const onScreen = useOnScreen(frame)
  const [full, toggleFull] = useFullscreen(root)
  const still = cam.kind === 'still'
  // A poster stops renewing once its player runs: nobody sees it any more.
  const picture = pictureOf(cam, useTicker(still || !armed ? cam.refreshS : undefined, onScreen))
  // Another try mounts the picture afresh.
  const [attempt, setAttempt] = useState(0)
  const [load, videoFailed] = useLoad(frame, `${cam.id}#${attempt}#${armed}`)
  const label = `${cam.name}, ${t(cam.place)}`

  const at = list.findIndex((each) => each.id === cam.id)
  const prev = at > 0 ? list[at - 1] : undefined
  const next = at >= 0 ? list[at + 1] : undefined

  // The keys work from the start: the player takes the focus as it opens.
  useEffect(() => root.current?.focus({ preventScroll: true }), [cam.id])

  const onKey = (event: KeyboardEvent) => {
    if (event.target instanceof HTMLInputElement || event.altKey || event.ctrlKey || event.metaKey) return
    const run = { Escape: full ? undefined : back, ArrowLeft: prev && (() => open(prev.id)), ArrowRight: next && (() => open(next.id)), f: toggleFull, F: toggleFull }[event.key]
    if (!run) return
    event.preventDefault()
    // Escape here is the player's: the map's own Escape would drop the selection as well.
    event.stopPropagation()
    run()
  }

  const showOnMap = () => {
    if (!map || cam.lon === undefined || cam.lat === undefined) return
    // Selects its dot too, if the layer that draws it is on. Road cameras are dots of their own layer.
    const dot = cam.id.startsWith('camera:') ? cam.id : `webcam:${cam.id}`
    if (getEntity(dot)) select(dot)
    map.flyTo({ center: [cam.lon, cam.lat], zoom: Math.max(map.getZoom(), 12), duration: 1400 })
  }

  let media: ReactNode
  let waits = true
  if (still) {
    media = picture && <img src={picture} alt={label} className="h-full w-full object-contain" />
    if (!picture) waits = false
  } else if (!armed) {
    waits = false
    media = (
      <button type="button" onClick={arm} aria-label={t('Play {name}', { name: label })} className="group relative grid h-full w-full place-items-center">
        {picture && <img src={picture} alt="" className="absolute inset-0 h-full w-full object-contain opacity-70" />}
        <span className="relative grid h-14 w-14 place-items-center rounded-full bg-ink-950/70 text-fg-strong backdrop-blur-sm transition-transform group-hover:scale-105 group-focus-visible:outline-2 group-focus-visible:outline-fg-strong">
          <svg viewBox="0 0 16 16" aria-hidden="true" className="ml-0.5 h-6 w-6 fill-current">
            <path d="M5 3.2v9.6L12.6 8z" />
          </svg>
        </span>
      </button>
    )
  } else if (!onScreen) {
    // No player in a hidden tab or out of view: a stream left running would download all afternoon. It starts again when looked at.
    media = null
  } else if (cam.kind === 'hls') {
    media = <HlsVideo src={cam.src} title={label} poster={picture ?? undefined} onFatal={videoFailed} />
  } else if (cam.kind === 'video') {
    media = <EndlessVideo src={cam.src} title={label} />
  } else {
    // The click that armed the player was the visitor asking for it.
    media = <EmbedFrame src={cam.src} title={label} eager />
  }

  const failed = (waits && load === 'failed') || (still && !picture)
  const page = /^https?:\/\//.test(cam.page)

  return (
    <div
      ref={root}
      tabIndex={-1}
      onKeyDown={onKey}
      aria-label={t('Camera player: {name}', { name: label })}
      className={`flex min-h-0 flex-1 flex-col bg-ink-900 outline-none ${full ? '' : 'max-md:flex-none'}`}
    >
      <header className="flex shrink-0 items-center gap-1 border-b border-line py-1 pr-1 pl-1">
        <button type="button" onClick={back} title={t('Back to all cameras (Esc)')} aria-label={t('Back to all cameras')} className={ICON_BUTTON}>
          <Icon path={BACK} className="h-4 w-4" />
        </button>
        <div className="grid min-w-0 flex-1 leading-tight">
          <h3 className="truncate font-sans text-sm font-medium text-fg-strong" title={cam.name}>
            {cam.name}
          </h3>
          <p className="truncate font-sans text-xs text-fg-mute">
            {t(cam.place)} · {cam.country}
            {cam.approx && <span className="text-warn"> · {t('Approximate position')}</span>}
          </p>
        </div>
        <OnAir cam={cam} />
        {list.length > 1 && at >= 0 && (
          <span className="shrink-0 px-1 font-sans text-xs text-fg-mute tabular-nums" aria-hidden="true">
            {at + 1}/{list.length}
          </span>
        )}
        <button type="button" disabled={!prev} onClick={() => prev && open(prev.id)} title={t('Previous camera (←)')} aria-label={t('Previous camera')} className={ICON_BUTTON}>
          <Icon path={PREV} className="h-4 w-4" />
        </button>
        <button type="button" disabled={!next} onClick={() => next && open(next.id)} title={t('Next camera (→)')} aria-label={t('Next camera')} className={ICON_BUTTON}>
          <Icon path={NEXT} className="h-4 w-4" />
        </button>
        <button
          type="button"
          onClick={toggleFull}
          title={full ? t('Leave full screen (F)') : t('Full screen (F)')}
          aria-label={full ? t('Leave full screen') : t('Full screen')}
          aria-pressed={full}
          className={ICON_BUTTON}
        >
          <Icon path={full ? SHRINK : FULL} className="h-4 w-4" />
        </button>
      </header>

      {/* In a window, or full screen, the frame takes the room that is left; in the phone sheet, which has no height of its own, a 16:9 box. */}
      <div ref={frame} className={`relative min-h-0 flex-1 bg-ink-950 ${full ? '' : 'max-md:aspect-video max-md:flex-none'}`}>
        {!failed && (
          <div key={attempt} className="absolute inset-0">
            {media}
          </div>
        )}
        {failed ? (
          <div role="alert" className="absolute inset-0 grid place-items-center p-4 text-center">
            <div className="grid justify-items-center gap-2">
              <p className="font-sans text-sm text-fg">{t('No picture right now')}</p>
              <p className="max-w-64 font-sans text-xs text-fg-mute">{t('The camera or its publisher is not answering. It is often back within minutes.')}</p>
              <button type="button" onClick={() => setAttempt(attempt + 1)} className={TEXT_BUTTON}>
                {t('Try again')}
              </button>
            </div>
          </div>
        ) : (
          waits &&
          load === 'loading' &&
          onScreen && (
            <p role="status" className="pointer-events-none absolute inset-0 grid place-items-center">
              <span className="flex items-center gap-2 rounded-full bg-ink-950/70 px-3 py-1.5 font-sans text-xs text-fg backdrop-blur-sm">
                <i aria-hidden="true" className="h-3 w-3 animate-spin rounded-full border-2 border-fg-mute border-t-fg-strong" />
                {t('Loading…')}
              </span>
            </p>
          )
        )}
      </div>

      <footer className="flex shrink-0 items-center gap-2 border-t border-line py-1 pr-1 pl-3 font-sans text-xs">
        <span className="min-w-0 flex-1 truncate text-fg-mute">
          {t('Source')}:{' '}
          {page ? (
            <a href={cam.page} target="_blank" rel="noreferrer noopener" className="text-fg-dim underline decoration-line-strong underline-offset-2 hover:text-fg-strong">
              {cam.credit} ↗
            </a>
          ) : (
            <span className="text-fg-dim">{cam.credit}</span>
          )}
        </span>
        <button
          type="button"
          disabled={!map || cam.lon === undefined}
          title={cam.lon === undefined ? t('Its publisher gives no position') : t('Fly the map to this camera')}
          onClick={showOnMap}
          className="flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1.5 font-medium text-fg-dim transition-colors hover:bg-ink-700 hover:text-fg-strong disabled:opacity-40 disabled:hover:bg-transparent"
        >
          <Icon path={PIN} className="h-3.5 w-3.5" />
          {t('Show on map')}
        </button>
      </footer>
    </div>
  )
}

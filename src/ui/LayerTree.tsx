import type { CSSProperties } from 'react'
import type { FeedStatus } from '../../shared/feeds'
import { t } from '../i18n'
import { GROUP_ORDER, LAYERS } from '../layers/registry'
import { GROUP_LABELS, type LayerDef, type LayerGroup } from '../layers/types'
import { type FeedView, useFeeds } from '../state/feeds'
import { useLayerFolds } from '../state/layerFolds'
import { isLayerOn, useLayers } from '../state/layers'
import { STATUS_DOT, STATUS_TEXT } from './feedStatus'
import { Icon } from './NavBar'

const TONE_TEXT = { info: 'text-accent', warn: 'text-warn', danger: 'text-danger', mil: 'text-mil' } as const

function LayerRow({ layer, on, feed, onToggle }: { layer: LayerDef; on: boolean; feed?: FeedView; onToggle(): void }) {
  const status: FeedStatus = feed?.status ?? 'idle'
  const stats = on ? (feed?.stats.filter((stat) => stat.value > 0) ?? []) : []

  return (
    <li>
      <button
        type="button"
        role="switch"
        aria-checked={on}
        title={layer.hint}
        onClick={onToggle}
        className="group flex w-full items-center gap-2 px-1 py-1 text-left text-[11px] tracking-[0.12em] uppercase transition-colors hover:bg-ink-700"
      >
        <span
          className="h-2.5 w-2.5 shrink-0 border"
          style={{ borderColor: layer.swatch, background: on ? layer.swatch : 'transparent' }}
        />
        <span className={on ? 'text-fg' : 'text-fg-mute group-hover:text-fg-dim'}>{layer.label}</span>
        {on && layer.feeds.length > 0 && (
          <span className="ml-auto flex items-center gap-2">
            <span className="text-fg tabular-nums">{feed?.count ?? '–'}</span>
            <span
              className={`h-1.5 w-1.5 rounded-full ${STATUS_DOT[status]} ${status === 'idle' ? 'animate-pulse' : ''}`}
              title={feed?.error ?? STATUS_TEXT[status]}
            />
          </span>
        )}
      </button>
      {stats.length > 0 && (
        <p className="flex flex-wrap gap-x-3 pb-1 pl-[1.4rem] text-[9.5px] tracking-[0.14em] uppercase">
          {stats.map((stat) => (
            <span key={stat.label} className={TONE_TEXT[stat.tone]}>
              {stat.value} {stat.label}
            </span>
          ))}
        </p>
      )}
    </li>
  )
}

/** Each group's hue (the side menu's .menu-cat colours; null is grey) and its 16x16 stroked icon. */
const GROUP_LOOK: Record<LayerGroup, { hue: number | null; icon: string }> = {
  air: { hue: 235, icon: 'M8 1.5v13M2 9l6-3 6 3M5.5 14.5h5' },
  sea: { hue: 200, icon: 'M2 6c2-1.5 4 1.5 6 0s4 1.5 6 0M2 10c2-1.5 4 1.5 6 0s4 1.5 6 0' },
  land: { hue: 45, icon: 'M1.5 13l4.5-8 3 5 2-3 3.5 6z' },
  space: { hue: 290, icon: 'M8 5.5a2.5 2.5 0 100 5 2.5 2.5 0 000-5zM2 11.5c2.5 2 9.5-1.5 12-7' },
  signals: { hue: 340, icon: 'M8 9.5v5M5.2 6.7a4 4 0 005.6 0M3.2 4.7a6.8 6.8 0 009.6 0M8 7.5h.01' },
  environment: { hue: 140, icon: 'M13.5 2.5C6 2.5 2.5 6 2.5 13.5 9 13.5 13.5 10 13.5 2.5zM2.5 13.5l6-6' },
  reference: { hue: null, icon: 'M3 2.5h7.5l2.5 2.5v8.5H3zM5.5 7h5M5.5 9.5h5M5.5 12h3' },
}

/**
 * One group under a header that folds it away, the way the side menu folds a category: the tile in
 * the group's colour, how many of its layers are on, and a chevron. The fold is kept for the next visit.
 */
function LayerGroupSection({ group, layers }: { group: LayerGroup; layers: readonly LayerDef[] }) {
  const visible = useLayers((s) => s.visible)
  const toggle = useLayers((s) => s.toggle)
  const feeds = useFeeds((s) => s.feeds)
  const folded = useLayerFolds((s) => s.folded.includes(group))
  const look = GROUP_LOOK[group]
  const on = layers.filter((layer) => isLayerOn(visible, layer.id, layer.defaultOn)).length
  const style = { '--hue': look.hue ?? 0, '--chroma': look.hue === null ? 0 : undefined } as CSSProperties
  const body = `layer-group-${group}`

  return (
    <section className="menu-cat" style={style}>
      <button
        type="button"
        aria-expanded={!folded}
        aria-controls={body}
        onClick={() => useLayerFolds.getState().toggle(group)}
        className="flex w-full items-center gap-2 rounded-md px-1 py-1 text-left transition-colors hover:bg-ink-700 focus-visible:outline-2 focus-visible:outline-fg-strong"
      >
        <span className="cat-tile grid h-6 w-6 shrink-0 place-items-center rounded-md">
          <Icon path={look.icon} className="h-3.5 w-3.5" />
        </span>
        <span className="flex-1 truncate text-[10px] font-medium tracking-[0.22em] text-fg-dim uppercase sm:text-[13px] sm:text-fg">{GROUP_LABELS[group]}</span>
        <span
          className={`text-[10px] tabular-nums ${on > 0 ? 'text-fg' : 'text-fg-mute'}`}
          title={t('{on} of {total} layers on', { on, total: layers.length })}
        >
          {on}/{layers.length}
        </span>
        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${on > 0 ? 'cat-dot' : 'bg-line'}`} />
        <Icon path="M4.5 6.5L8 10l3.5-3.5" className={`fold-chevron h-3.5 w-3.5 text-fg-mute ${folded ? '-rotate-90' : ''}`} />
      </button>
      {/* Folded, the rows stay in the page (so the height can slide) but out of reach of the keyboard. */}
      <div id={body} className="fold-body" data-folded={folded || undefined} inert={folded}>
        <ul className="min-h-0 overflow-hidden pl-7">
          {layers.map((layer) => (
            <LayerRow
              key={layer.id}
              layer={layer}
              on={isLayerOn(visible, layer.id, layer.defaultOn)}
              feed={feeds[layer.feeds[0]]}
              onToggle={() => toggle(layer.id, layer.defaultOn)}
            />
          ))}
        </ul>
      </div>
    </section>
  )
}

/** Every toggleable layer, grouped, with its live count and feed health. */
export function LayerTree() {
  return (
    <div className="grid gap-1 p-3">
      {GROUP_ORDER.map((group) => {
        const layers = LAYERS.filter((layer) => layer.group === group)
        return layers.length > 0 && <LayerGroupSection key={group} group={group} layers={layers} />
      })}
    </div>
  )
}

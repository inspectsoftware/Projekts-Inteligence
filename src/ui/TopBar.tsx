import { APP } from '../../shared/meta'
import { usePalette } from '../state/palette'
import { t } from '../i18n'
import { useOnline } from '../runtime/presence'
import { Clock } from './Clock'
import { MenuButton } from './SideMenu'
import { useUplink } from './uplink'

/** The phone's top bar: the menu, the name and the search, then the time and whether the server answers. The language is in the menu. */
export function TopBar() {
  const uplink = useUplink()
  const online = useOnline()
  const openSearch = usePalette((s) => s.setOpen)

  return (
    <header className="pointer-events-auto absolute inset-x-0 top-0 z-20 flex h-10 md:hidden items-center gap-3 border-b border-line bg-ink-900/90 px-3 font-mono text-[11px] tracking-[0.14em] text-fg-dim uppercase backdrop-blur-md">
      <MenuButton />
      <img src="/favicon.svg" alt="" aria-hidden="true" className="h-6 w-6 shrink-0" />
      <h1 className="min-w-0 truncate font-semibold tracking-[0.3em] text-fg-strong">{APP.codename}</h1>

      <button
        type="button"
        onClick={() => openSearch(true)}
        title={t('Search places, callsigns, trains, satellites and layers')}
        className="ml-2 flex items-center gap-2 border border-line px-2 py-0.5 text-[10px] tracking-[0.16em] text-fg-mute transition-colors hover:border-line-strong hover:text-fg max-sm:hidden"
      >
        {t('Search')}
        <kbd className="font-mono text-[9px] text-fg-mute">Ctrl K</kbd>
      </button>

      <div className="ml-auto flex shrink-0 items-center gap-4">
        <Clock />
        {online !== null && (
          <span className="hidden whitespace-nowrap tabular-nums sm:inline" title={t('Visitors on the site right now')}>
            {t('{n} online', { n: online })}
          </span>
        )}
        <span
          className="flex items-center gap-1.5"
          title={uplink.state === 'up' ? t('Server build {commit}', { commit: uplink.commit }) : undefined}
        >
          <span
            className={`h-1.5 w-1.5 rounded-full ${
              uplink.state === 'up' ? 'bg-ok' : uplink.state === 'down' ? 'bg-danger' : 'animate-pulse bg-warn'
            }`}
          />
          <span className="hidden sm:inline">
            {uplink.state === 'up' ? t('Uplink') : uplink.state === 'down' ? t('Uplink down') : t('Linking')}
          </span>
        </span>
      </div>
    </header>
  )
}

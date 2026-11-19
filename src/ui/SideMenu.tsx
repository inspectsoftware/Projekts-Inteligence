/*
 * The side menu: everything the page can show, in one wide panel on the left, the way an app's
 * side menu is laid out. It replaces the old pill of icons along the top.
 *
 * - Categories, one per row: a tile in the category's own colour with its own icon, the name, and a
 *   line on what is inside. A category is either a window (one click opens it, and the row stays lit
 *   while it is on screen) or a folder of sub-items, open by default, that fold away under a chevron.
 * - Chat stands apart from the categories, at the foot, over the status line (time, visitors, server),
 *   the language, the contacts and the window layout.
 * - The look of the map is not in here: it has its own corner, bottom left (ViewDock), and slides
 *   right as the menu opens. Windows move out from under the menu too (setMenuInset).
 * - Wide screen: the panel floats along the left edge, opened and closed from its own button and kept
 *   as it was left. Phone: the same list in a drawer over a dimmed map, with the View settings at its
 *   end; picking a window closes it, since a window there is a sheet over the map.
 * - Colours are hues only (--hue): .menu-cat in index.css turns them into one lightness per theme, so
 *   every category reads the same on the dark panels and on the light ones.
 */
import { type CSSProperties, type ReactNode, type RefObject, useEffect, useRef, useState } from 'react'
import { APP } from '../../shared/meta'
import { LANGS, LANG_NAMES, type Lang } from '../../shared/i18n'
import { lang, setLang, t } from '../i18n'
import { landmarksLayer } from '../layers/landmarks'
import { useOnline } from '../runtime/presence'
import { isLayerOn, useLayers } from '../state/layers'
import { MENU_GAP, MENU_WIDTH, useMenu } from '../state/menu'
import { usePalette } from '../state/palette'
import { useRewind } from '../state/rewind'
import { useUi } from '../state/ui'
import { useWindows } from '../state/windows'
import { Clock } from './Clock'
import { FLOAT_SHADOW, Icon } from './NavBar'
import { DealsPanel, PlacesPanel, TransportPanel } from './MenuPanels'
import { POLITICS_HREF } from './politics'
import { useUplink } from './uplink'
import { ViewPanel } from './ViewDock'
import { setMenuInset } from './windows/geometry'
import { BADGE_TEXT, WINDOWS, type WindowDef, toggleWindow, useNarrow, useShownWindows, useWindowBadge } from './windows/registry'

/** What a row does: open a window, switch a map layer, open the rewind bar, or go to another page. */
type Action = { window: string } | { layer: string; defaultOn: boolean } | { rewind: true } | { href: string }

interface Sub {
  label: string
  icon: string
  act: Action
}

interface Category {
  id: string
  label: string
  /** One line on what is inside. */
  hint: string
  /** The category's colour, as an OKLCH hue; null for the grey of the developer's tools. */
  hue: number | null
  icon: string
  /** A window, or a folder of sub-items, or of what the category holds in the menu itself (MenuPanels), or both. */
  act?: Action
  subs?: Sub[]
  panel?: (onPicked: () => void) => ReactNode
  developer?: boolean
}

const win = (id: string): WindowDef => WINDOWS.find((def) => def.id === id)!
const winSub = (id: string): Sub => ({ label: win(id).title, icon: win(id).icon, act: { window: id } })

const REWIND_ICON = 'M8 3.5a4.5 4.5 0 11-4.5 4.5M3.5 4v4h4M8 5.5V8l2 1.5'
const POLITICS_ICON = 'M2 13.5h12M3.5 13.5v-6M6.5 13.5v-6M9.5 13.5v-6M12.5 13.5v-6M2 7.5l6-5 6 5z'

const CATEGORIES: readonly Category[] = [
  {
    id: 'map',
    label: t('Map'),
    hint: t('Layers, alerts and the last six hours'),
    hue: 245,
    icon: 'M2 4l4-1.5 4 1.5 4-1.5v9.5l-4 1.5-4-1.5-4 1.5zM6 2.5V12M10 4v9.5',
    subs: [winSub('layers'), winSub('situation'), winSub('alerts'), winSub('notices'), { label: t('Rewind'), icon: REWIND_ICON, act: { rewind: true } }],
  },
  { id: 'transport', label: win('transport').title, hint: t('Trains, buses and trams on the move'), hue: 145, icon: win('transport').icon, panel: (onPicked) => <TransportPanel onPicked={onPicked} /> },
  {
    id: 'places',
    label: t('Places'),
    hint: t('Landmarks, with stars and reviews'),
    hue: 45,
    icon: 'M8 14s4.5-4.2 4.5-7.5a4.5 4.5 0 10-9 0C3.5 9.8 8 14 8 14zM8 8a1.5 1.5 0 100-3 1.5 1.5 0 000 3z',
    subs: [{ label: landmarksLayer.label, icon: 'M3 13.5V6l5-3.5L13 6v7.5zM6.5 13.5v-4h3v4', act: { layer: landmarksLayer.id, defaultOn: landmarksLayer.defaultOn } }],
    panel: (onPicked) => <PlacesPanel onPicked={onPicked} />,
  },
  { id: 'deals', label: win('deals').title, hint: t('Shop discounts added by visitors'), hue: 340, icon: win('deals').icon, panel: (onPicked) => <DealsPanel onPicked={onPicked} /> },
  { id: 'cctv', label: win('cctv').title, hint: t('Public cameras: views and roads'), hue: 205, icon: win('cctv').icon, act: { window: 'cctv' } },
  { id: 'tv', label: win('tv').title, hint: t('Live channels of the Baltic states and the world'), hue: 300, icon: win('tv').icon, act: { window: 'tv' } },
  { id: 'radio', label: win('radio').title, hint: t('Radio from anywhere, home stations first'), hue: 80, icon: win('radio').icon, act: { window: 'radio' } },
  { id: 'intel', label: win('intel').title, hint: t('Security and defence headlines, rated'), hue: 270, icon: win('intel').icon, act: { window: 'intel' } },
  {
    id: 'briefs',
    label: t('Briefings'),
    hint: t('Countries, armed forces and politics'),
    hue: 20,
    icon: win('countries').icon,
    subs: [winSub('countries'), winSub('military'), { label: t('Baltic politics, as published'), icon: POLITICS_ICON, act: { href: POLITICS_HREF } }],
  },
  {
    id: 'developer',
    label: t('Developer mode'),
    hint: t('Feed updates and the console'),
    hue: null,
    icon: win('console').icon,
    subs: [winSub('sync'), winSub('console')],
    developer: true,
  },
]

const CHAT: Category = { id: 'chat', label: win('chat').title, hint: t('Talk to whoever is on the map'), hue: 175, icon: win('chat').icon, act: { window: 'chat' } }

/** Whether a row's thing is on screen now, and what clicking it does. */
function useAction(act: Action | undefined, onPicked: () => void): { on: boolean; run(): void } {
  const shown = useShownWindows()
  const order = useWindows((s) => s.order)
  const visible = useLayers((s) => s.visible)
  const rewindOpen = useRewind((s) => s.open)
  if (!act) return { on: false, run: () => {} }
  if ('window' in act) {
    const def = win(act.window)
    const on = shown.includes(def)
    const front = shown.toSorted((a, b) => order.indexOf(a.id) - order.indexOf(b.id)).at(-1) === def
    return {
      on,
      run: () => {
        // As on a taskbar: an open window behind others comes to the front, and only the one in front closes.
        if (on && !front) useWindows.getState().focus(def.id)
        else toggleWindow(def)
        if (!on) onPicked()
      },
    }
  }
  if ('layer' in act) {
    return { on: isLayerOn(visible, act.layer, act.defaultOn), run: () => useLayers.getState().toggle(act.layer, act.defaultOn) }
  }
  if ('rewind' in act) {
    return {
      on: rewindOpen,
      run: () => {
        useRewind.getState().setOpen(!rewindOpen)
        onPicked()
      },
    }
  }
  return { on: false, run: () => window.location.assign(act.href) }
}

function Badge({ id }: { id: string }) {
  const badge = useWindowBadge(win(id))
  if (!badge) return null
  return (
    <span className={`min-w-5 rounded-full bg-ink-800 px-1.5 text-center text-[11px] leading-5 font-semibold tabular-nums ${badge.tone ? BADGE_TEXT[badge.tone] : 'text-fg-dim'}`}>
      {badge.text}
    </span>
  )
}

const ROW = 'flex w-full items-center gap-3 rounded-xl text-left transition-colors hover:bg-ink-800 focus-visible:outline-2 focus-visible:outline-fg-strong'

function SubRow({ sub, onPicked }: { sub: Sub; onPicked(): void }) {
  const { on, run } = useAction(sub.act, onPicked)
  const switches = 'layer' in sub.act
  return (
    <li>
      <button
        type="button"
        onClick={run}
        role={switches ? 'switch' : undefined}
        aria-checked={switches ? on : undefined}
        aria-pressed={switches || 'href' in sub.act ? undefined : on}
        className={`${ROW} cat-row py-1.5 pr-2 pl-[3.25rem] text-sm ${on ? 'text-fg-strong' : 'text-fg-dim hover:text-fg'}`}
      >
        <Icon path={sub.icon} className="h-4 w-4 opacity-80" />
        <span className="min-w-0 flex-1 truncate">{sub.label}</span>
        {'window' in sub.act && <Badge id={sub.act.window} />}
        {on && <span className="cat-dot h-1.5 w-1.5 rounded-full" />}
      </button>
    </li>
  )
}

/** `shown`: whether the menu is on screen; a panel that asks the server is not drawn while it is not. */
function CategoryRow({ cat, shown = true, onPicked }: { cat: Category; shown?: boolean; onPicked(): void }) {
  const [folded, setFolded] = useState(false)
  const { on, run } = useAction(cat.act, onPicked)
  const style = { '--hue': cat.hue ?? 0, '--chroma': cat.hue === null ? 0 : undefined } as CSSProperties
  const folder = Boolean(cat.subs || cat.panel)

  return (
    <li className="menu-cat" style={style}>
      <button
        type="button"
        onClick={folder ? () => setFolded(!folded) : run}
        // The line under the name is cut short on a narrow menu: whole on hover.
        title={cat.hint}
        aria-expanded={folder ? !folded : undefined}
        aria-pressed={folder ? undefined : on}
        className={`${ROW} cat-row p-1.5 pr-2`}
      >
        <span className="cat-tile grid h-9 w-9 shrink-0 place-items-center rounded-[10px]">
          <Icon path={cat.icon} />
        </span>
        <span className="grid min-w-0 flex-1 leading-tight">
          <span className={`truncate text-sm font-medium ${on ? 'text-fg-strong' : 'text-fg'}`}>{cat.label}</span>
          <span className="truncate text-xs text-fg-mute">{cat.hint}</span>
        </span>
        {cat.act && 'window' in cat.act && <Badge id={cat.act.window} />}
        {on && <span className="cat-dot h-2 w-2 shrink-0 rounded-full" />}
        {folder && <Icon path="M4.5 6.5L8 10l3.5-3.5" className={`h-4 w-4 text-fg-mute transition-transform ${folded ? '-rotate-90' : ''}`} />}
      </button>
      {folder && !folded && cat.subs && (
        <ul className="mt-0.5 mb-1 grid gap-px">
          {cat.subs.map((sub) => (
            <SubRow key={sub.label} sub={sub} onPicked={onPicked} />
          ))}
        </ul>
      )}
      {!folded && shown && cat.panel && <div className="pr-2 pl-[3.25rem]">{cat.panel(onPicked)}</div>}
    </li>
  )
}

/** The quiet pills of the footer: the language and the contacts. */
const pill = (open: boolean) =>
  `flex h-8 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium transition-colors hover:bg-ink-800 hover:text-fg-strong ${open ? 'bg-ink-800 text-fg-strong' : 'text-fg-dim'}`

const GLOBE = 'M8 1.75a6.25 6.25 0 100 12.5 6.25 6.25 0 000-12.5zM1.75 8h12.5M8 1.75c-2 2-2 10.5 0 12.5M8 1.75c2 2 2 10.5 0 12.5'

/** Each language under its own name, with its code beside it (ET for Estonian: EE is the country). Choosing one reloads the page. */
function LanguageMenu() {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useDismiss(open, ref, () => setOpen(false))
  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${t('Language')}: ${LANG_NAMES[lang]}`}
        onClick={() => setOpen(!open)}
        className={pill(open)}
      >
        <Icon path={GLOBE} className="h-4 w-4" />
        {LANG_NAMES[lang]}
      </button>
      {open && (
        <div role="menu" aria-label={t('Language')} className={`absolute bottom-full left-0 mb-2 w-52 rounded-2xl border border-line bg-ink-900 p-1.5 ${FLOAT_SHADOW}`}>
          {LANGS.map((code: Lang) => (
            <button
              key={code}
              type="button"
              role="menuitemradio"
              aria-checked={code === lang}
              lang={code}
              onClick={() => (code === lang ? setOpen(false) : setLang(code))}
              className={`flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-sm transition-colors hover:bg-ink-800 ${code === lang ? 'text-fg-strong' : 'text-fg'}`}
            >
              <span className="flex-1">{LANG_NAMES[code]}</span>
              <span className="font-mono text-[11px] text-fg-mute uppercase">{code}</span>
              <span className="w-4">{code === lang && <Icon path="M3.5 8.5l3 3 6-7" className="h-4 w-4" />}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

const AT_SIGN = 'M10.5 8a2.5 2.5 0 11-5 0 2.5 2.5 0 015 0zM10.5 5.5v3.13a1.87 1.87 0 003.75 0V8a6.25 6.25 0 10-2.45 4.96'

/** Who made the site, and where to find and write to them. */
const CONTACTS: readonly { label: string; text: string; href: string }[] = [
  { label: t('Made by'), text: 'Atoma Labs · atomalabs.org', href: 'https://atomalabs.org' },
  { label: t('On X'), text: '@AtomaLabs', href: 'https://x.com/AtomaLabs' },
  { label: t('The author on X'), text: '@1nspectsoftware', href: 'https://x.com/1nspectsoftware' },
  { label: t('Email'), text: 'contact@inteligence.lv', href: 'mailto:contact@inteligence.lv' },
]

/** A pill beside the language: there for whoever looks, and no louder than that. Its list opens over the footer row, from the row's own edge. */
function ContactMenu() {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useDismiss(open, ref, () => setOpen(false))
  return (
    <div ref={ref}>
      <button type="button" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)} className={pill(open)}>
        <Icon path={AT_SIGN} className="h-4 w-4" />
        {t('Contacts')}
      </button>
      {open && (
        <div role="menu" aria-label={t('Contacts')} className={`absolute bottom-full left-1 mb-2 w-60 rounded-2xl border border-line bg-ink-900 p-1.5 ${FLOAT_SHADOW}`}>
          {CONTACTS.map((item) => (
            <a
              key={item.href}
              role="menuitem"
              href={item.href}
              // A letter opens the mail program; the rest open beside the map, not in place of it.
              target={item.href.startsWith('mailto:') ? undefined : '_blank'}
              rel="noreferrer noopener"
              onClick={() => setOpen(false)}
              className="grid rounded-xl px-3 py-1.5 leading-tight transition-colors hover:bg-ink-800"
            >
              <span className="text-xs text-fg-mute">{item.label}</span>
              <span className="text-sm text-fg">{item.text}</span>
            </a>
          ))}
        </div>
      )}
    </div>
  )
}

/** Closes a popover on a click outside it or on Escape. */
function useDismiss(open: boolean, ref: RefObject<HTMLElement | null>, close: () => void): void {
  useEffect(() => {
    if (!open) return
    const onPointer = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) close()
    }
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && close()
    document.addEventListener('pointerdown', onPointer)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onPointer)
      document.removeEventListener('keydown', onKey)
    }
  }, [open, ref, close])
}

function IconButton({ label, path, onClick, tone = 'text-fg-dim' }: { label: string; path: string; onClick(): void; tone?: string }) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      className={`grid h-8 w-8 place-items-center rounded-full transition-colors hover:bg-ink-800 hover:text-fg-strong ${tone}`}
    >
      <Icon path={path} className="h-4 w-4" />
    </button>
  )
}

const MENU_ICON = 'M2.5 4h11M2.5 8h11M2.5 12h11'
const SEARCH_ICON = 'M7 12A5 5 0 107 2a5 5 0 000 10zM10.6 10.6L14 14'

function SearchButton({ onPicked }: { onPicked(): void }) {
  return (
    <button
      type="button"
      onClick={() => {
        onPicked()
        usePalette.getState().setOpen(true)
      }}
      title={t('Search places, callsigns, trains, satellites and layers')}
      className="flex h-10 w-full items-center gap-2.5 rounded-xl bg-ink-800 px-3 text-sm text-fg-mute transition-colors hover:bg-ink-700 hover:text-fg"
    >
      <Icon path={SEARCH_ICON} className="h-4 w-4" />
      <span className="flex-1 text-left">{t('Search')}</span>
      <kbd className="rounded-md border border-line px-1.5 py-0.5 font-sans text-[10px] text-fg-mute max-md:hidden">Ctrl K</kbd>
    </button>
  )
}

/** The whole list, the same on a wide screen and in the phone's drawer. */
function MenuBody({ narrow, shown, onClose, onPicked }: { narrow: boolean; shown: boolean; onClose(): void; onPicked(): void }) {
  const developer = useUi((s) => s.developer)
  const uplink = useUplink()
  const online = useOnline()
  const [saved, setSaved] = useState(false)
  const [viewOpen, setViewOpen] = useState(false)
  const status = uplink.state === 'up' ? t('Server build {commit}', { commit: uplink.commit }) : uplink.state === 'down' ? t('Uplink down') : t('Linking')

  return (
    <>
      <header className="flex items-center gap-2 px-3 pt-3 pb-2">
        <a href="/" className="flex min-w-0 flex-1 items-center gap-2 rounded-full">
          <img src="/favicon.svg" alt="" className="h-8 w-8" />
          <span className="truncate text-sm font-semibold text-fg-strong">{APP.name}</span>
        </a>
        <IconButton label={t('Close menu')} path={narrow ? 'M4 4l8 8M12 4l-8 8' : 'M10 3.5L5.5 8l4.5 4.5'} onClick={onClose} />
      </header>
      <div className="px-3 pb-2">
        <SearchButton onPicked={onPicked} />
      </div>
      <nav aria-label={t('Menu')} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-1.5 pb-2">
        <ul className="grid gap-0.5">
          {CATEGORIES.filter((cat) => !cat.developer || developer).map((cat) => (
            <CategoryRow key={cat.id} cat={cat} shown={shown} onPicked={onPicked} />
          ))}
        </ul>
        {/* The phone has no corner for the View settings: they fold out at the end of the list. */}
        {narrow && (
          <div className="mt-2 border-t border-line pt-2">
            <button type="button" aria-expanded={viewOpen} onClick={() => setViewOpen(!viewOpen)} className={`${ROW} p-1.5 pr-2`}>
              <span className="grid h-9 w-9 shrink-0 place-items-center rounded-[10px] bg-ink-800 text-fg-dim">
                <Icon path="M8 2.5a5.5 5.5 0 100 11 5.5 5.5 0 000-11zM8 2.5v11" />
              </span>
              <span className="grid min-w-0 flex-1 leading-tight">
                <span className="text-sm font-medium text-fg">{t('View')}</span>
                <span className="truncate text-xs text-fg-mute">{t('Base map, vision and theme')}</span>
              </span>
              <Icon path="M4.5 6.5L8 10l3.5-3.5" className={`h-4 w-4 text-fg-mute transition-transform ${viewOpen ? '' : '-rotate-90'}`} />
            </button>
            {viewOpen && (
              <div className="px-1.5 pt-2 pb-1">
                <ViewPanel onDone={onPicked} />
              </div>
            )}
          </div>
        )}
      </nav>
      {/* Chat, apart from the categories: it is people, not data. */}
      <div className="border-t border-line px-1.5 py-1.5">
        <ul>
          <CategoryRow cat={CHAT} onPicked={onPicked} />
        </ul>
      </div>
      <footer className="grid gap-1 border-t border-line px-3 py-2">
        <div className="flex items-center gap-3 text-xs text-fg-dim">
          <Clock compact />
          {online !== null && (
            <span className="whitespace-nowrap tabular-nums" title={t('Visitors on the site right now')}>
              {t('{n} online', { n: online })}
            </span>
          )}
          <span className="ml-auto flex items-center gap-1.5" title={status}>
            <span className={`h-2 w-2 rounded-full ${uplink.state === 'up' ? 'bg-ok' : uplink.state === 'down' ? 'bg-danger' : 'animate-pulse bg-warn'}`} />
            <span className="sr-only">{status}</span>
          </span>
        </div>
        <div className="relative -mx-1 flex items-center">
          <LanguageMenu />
          <ContactMenu />
          <span className="ml-auto flex">
            <IconButton
              label={saved ? t('Saved') : t('Save window layout')}
              path={saved ? 'M3.5 8.5l3 3 6-7' : 'M3 2.5h8l2 2v9H3zM5.5 2.5v4h5v-4M5.5 13.5v-4h5v4'}
              tone={saved ? 'text-ok' : 'text-fg-dim'}
              onClick={() => {
                useWindows.getState().saveLayout()
                setSaved(true)
                setTimeout(() => setSaved(false), 1600)
              }}
            />
            <IconButton label={t('Reset window layout')} path="M13 8a5 5 0 11-1.5-3.5M13 2.5V5h-2.5" onClick={() => useWindows.getState().resetLayout()} />
          </span>
        </div>
      </footer>
    </>
  )
}

/** The button that opens the menu, where the menu's own header is while it is closed: top left, with the name and the search. */
function Launcher({ onOpen }: { onOpen(): void }) {
  return (
    <div className={`pointer-events-auto absolute top-2 left-3 z-20 flex h-11 items-center gap-1 rounded-full border border-line bg-ink-900 p-1 max-md:hidden ${FLOAT_SHADOW}`}>
      <button
        type="button"
        aria-label={t('Open menu')}
        title={t('Open menu')}
        data-menu-opener
        onClick={onOpen}
        className="grid h-9 w-9 place-items-center rounded-full text-fg-dim transition-colors hover:bg-ink-700 hover:text-fg-strong"
      >
        <Icon path={MENU_ICON} />
      </button>
      <a href="/" title={APP.name} className="flex h-9 items-center rounded-full px-0.5 hover:bg-ink-700">
        <img src="/favicon.svg" alt="" className="h-7 w-7" />
      </a>
      <button
        type="button"
        onClick={() => usePalette.getState().setOpen(true)}
        title={t('Search places, callsigns, trains, satellites and layers')}
        aria-label={t('Search')}
        className="grid h-9 w-9 place-items-center rounded-full text-fg-dim transition-colors hover:bg-ink-700 hover:text-fg-strong"
      >
        <Icon path={SEARCH_ICON} />
      </button>
    </div>
  )
}

/** The menu's opener on a phone, at the start of the top bar. */
export function MenuButton() {
  return (
    <button
      type="button"
      aria-label={t('Open menu')}
      data-menu-opener
      onClick={() => useMenu.getState().setDrawer(true)}
      className="-ml-1.5 grid h-8 w-8 shrink-0 place-items-center text-fg-dim hover:text-fg-strong"
    >
      <Icon path={MENU_ICON} />
    </button>
  )
}

export function SideMenu(): ReactNode {
  const narrow = useNarrow()
  const open = useMenu((s) => s.open)
  const setOpen = useMenu((s) => s.setOpen)
  const drawer = useMenu((s) => s.drawer)
  const setDrawer = useMenu((s) => s.setDrawer)

  const shown = narrow ? drawer : open
  const close = () => (narrow ? setDrawer(false) : setOpen(false))

  // Windows and the corners at the bottom left make room for the menu while it is open on a wide screen.
  useEffect(() => {
    const inset = !narrow && open ? MENU_WIDTH + MENU_GAP : 0
    setMenuInset(inset)
    document.documentElement.style.setProperty('--menu-inset', `${inset}px`)
  }, [narrow, open])

  // Focus follows the menu: into it as it opens, back to its opener as it closes (an inert menu cannot hold it).
  const aside = useRef<HTMLElement>(null)
  const was = useRef(shown)
  useEffect(() => {
    if (was.current === shown) return
    was.current = shown
    if (shown) aside.current?.querySelector<HTMLElement>('header button')?.focus()
    else if (aside.current?.contains(document.activeElement)) {
      const openers = document.querySelectorAll<HTMLElement>('[data-menu-opener]')
      ;[...openers].find((el) => el.offsetParent !== null)?.focus()
    }
  }, [shown])

  useEffect(() => {
    if (!narrow || !drawer) return
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && setDrawer(false)
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [narrow, drawer, setDrawer])

  return (
    <>
      {!narrow && !open && <Launcher onOpen={() => setOpen(true)} />}
      {narrow && drawer && <div aria-hidden="true" onClick={() => setDrawer(false)} className="pointer-events-auto absolute inset-0 z-30 bg-ink-950/50" />}
      <aside
        ref={aside}
        aria-label={t('Menu')}
        inert={!shown}
        style={narrow ? undefined : { width: MENU_WIDTH, left: MENU_GAP }}
        className={`side-menu pointer-events-auto absolute flex flex-col border border-line bg-ink-900 ${FLOAT_SHADOW} ${
          narrow ? 'inset-y-0 left-0 z-40 w-[min(20rem,88vw)] border-y-0 border-l-0' : 'top-2 bottom-2 z-20 rounded-2xl'
        } ${shown ? 'translate-x-0' : '-translate-x-[calc(100%+1rem)]'}`}
      >
        <MenuBody narrow={narrow} shown={shown} onClose={close} onPicked={() => narrow && setDrawer(false)} />
      </aside>
    </>
  )
}

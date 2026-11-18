import type { ReactNode } from 'react'

// The floating bar of windows that stood here gave way to the side menu (SideMenu.tsx); what it shared with the rest of the chrome stays.

/** Shadow shared by everything that floats over the map. */
export const FLOAT_SHADOW = 'shadow-[0_4px_20px_rgb(0_0_0/0.14)]'

export function Icon({ path, className = 'h-[18px] w-[18px]' }: { path: string; className?: string }) {
  return (
    <svg viewBox="0 0 16 16" className={`${className} shrink-0`} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={path} />
    </svg>
  )
}

/**
 * A button's name, sliding out to its right (or left, for buttons on the right edge) while the pointer is on it
 * (the button carries `group`). On a touch screen, which has no hover, it shows while the finger holds the button.
 */
export function HoverName({ children, side = 'right' }: { children: ReactNode; side?: 'left' | 'right' }) {
  const place = side === 'right' ? 'left-full ml-1.5 -translate-x-2' : 'right-full mr-1.5 translate-x-2'
  return (
    <span
      aria-hidden="true"
      className={`pointer-events-none absolute top-1/2 z-30 ${place} -translate-y-1/2 rounded-full border border-line bg-ink-900 px-3 py-1.5 text-sm font-medium whitespace-nowrap text-fg-strong opacity-0 transition-all duration-200 ease-out group-hover:translate-x-0 group-hover:opacity-100 group-focus-visible:translate-x-0 group-focus-visible:opacity-100 group-active:translate-x-0 group-active:opacity-100 ${FLOAT_SHADOW}`}
    >
      {children}
    </span>
  )
}

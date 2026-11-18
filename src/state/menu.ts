import { create } from 'zustand'
import { persist } from 'zustand/middleware'

/** How wide the side menu is on a wide screen, and how far from the left edge it floats. */
export const MENU_WIDTH = 304
export const MENU_GAP = 8

interface MenuState {
  /** On a wide screen the menu stays as it was left; a phone has the drawer below instead. */
  open: boolean
  /** The phone's drawer, opened from the top bar. Not kept: it never greets a visit open. */
  drawer: boolean
  setOpen(open: boolean): void
  setDrawer(drawer: boolean): void
}

export const useMenu = create<MenuState>()(
  persist(
    (set) => ({
      open: true,
      drawer: false,
      setOpen: (open) => set({ open }),
      setDrawer: (drawer) => set({ drawer }),
    }),
    { name: 'pwh-menu', version: 1, partialize: (s) => ({ open: s.open }) },
  ),
)

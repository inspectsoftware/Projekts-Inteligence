import { useEffect } from 'react'
import { MapView } from './map/MapView'
import { useTheme } from './state/ui'
import { Attribution } from './ui/Attribution'
import { CommandPalette } from './ui/CommandPalette'
import { Dock } from './ui/Dock'
import { Hud } from './ui/Hud'
import { MapButtons } from './ui/MapButtons'
import { PoliticsPage } from './ui/PoliticsPage'
import { RewindBar } from './ui/RewindBar'
import { onPoliticsPage } from './ui/politics'
import { SideMenu } from './ui/SideMenu'
import { TopBar } from './ui/TopBar'
import { ViewDock } from './ui/ViewDock'
import { WalkPanel } from './ui/WalkPanel'
import { WindowLayer } from './ui/windows/WindowLayer'

export default function App() {
  const theme = useTheme()
  // On the root element, so the palette in index.css changes for every page and panel at once.
  useEffect(() => {
    document.documentElement.dataset.theme = theme
  }, [theme])

  // A page of its own, without the map: light enough to leave open all day.
  if (onPoliticsPage()) return <PoliticsPage />
  return (
    <div className="relative h-full w-full overflow-hidden">
      <MapView />
      {/* Phones get the top bar and the taskbar; a wide screen the side menu and the View corner instead. */}
      <TopBar />
      <Dock />
      <RewindBar />
      <MapButtons />
      <Hud />
      <ViewDock />
      <WalkPanel />
      <WindowLayer />
      {/* After the windows, so the credits the licences ask for are never covered by one. */}
      <Attribution />
      {/* Over the windows: the menu floats beside them, and a phone's drawer covers the sheet. */}
      <SideMenu />
      <CommandPalette />
    </div>
  )
}

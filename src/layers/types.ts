import type { Layer } from '@deck.gl/core'
import type { Map as MapLibreMap } from 'maplibre-gl'
import type { Entity } from '../../shared/entity'
import type { FeedId } from '../../shared/feeds'
import type { PlaceRef } from '../../shared/community'
import type { Attribution } from '../../shared/origins'
import { t } from '../i18n'
import type { Stat } from '../state/feeds'

export type LayerGroup = 'air' | 'sea' | 'land' | 'space' | 'signals' | 'environment' | 'reference'

export const GROUP_LABELS: Record<LayerGroup, string> = {
  air: t('Air'),
  sea: t('Sea'),
  land: t('Land'),
  space: t('Space'),
  signals: t('Signals'),
  environment: t('Environment'),
  reference: t('Reference'),
}

/** What a layer needs to know to draw one frame. */
export interface LayerContext {
  /** Server-corrected time for this frame. Changes on every animation tick. */
  now: number
  zoom: number
  /** How far the map is tilted, degrees: tilted close in, vehicles stand in 3D (map/threeD.ts). */
  pitch: number
  selectedId: string | null
  hoveredId: string | null
  /** False until the label font has loaded; text drawn earlier would bake in a fallback font. */
  fontsReady: boolean
}

export type Tone = 'info' | 'ok' | 'warn' | 'danger' | 'mil'

/** Everything the inspector panel shows about one selected object. */
export interface InspectorModel {
  kicker: string
  title: string
  subtitle?: string
  /** A few sentences of running text, such as the opening of an encyclopaedia article. */
  note?: string
  /** A picture of the thing itself, such as a camera's latest frame. */
  image?: { src: string; alt: string }
  badges: { text: string; tone: Tone }[]
  rows: { label: string; value: string }[]
  links: { label: string; href: string }[]
  /** Things to do with it inside the app, such as opening the window that says more. */
  actions?: { label: string; run(): void }[]
  /**
   * A place visitors can add to: deals now, reviews later. `kind` is what the map calls it
   * (supermarket, cafe); `shop` marks one that sells things, where a deal can be added.
   */
  place?: PlaceRef & { kind?: string; shop?: boolean }
}

/** A fixed feature on the map (an airfield, a substation) picked for the inspector. */
export interface StaticSelection {
  model: InspectorModel
  lon: number
  lat: number
}

export interface NativeLayer {
  show(map: MapLibreMap): void
  hide(): void
  /** Map style layers whose features can be clicked. */
  interactive?: readonly string[]
  /** Describes a clicked feature from one of the interactive layers. */
  pick?(properties: Record<string, unknown>, lon: number, lat: number): StaticSelection | null
}

/**
 * One toggleable layer. Adding a layer to the product means writing one of these
 * and listing it in registry.ts; the scene, layer list and inspector pick it up from there.
 */
export interface LayerDef {
  id: string
  group: LayerGroup
  label: string
  hint: string
  defaultOn: boolean
  /** Legend swatch (CSS colour). */
  swatch: string
  /** Polled while the layer is visible. */
  feeds: readonly FeedId[]
  /** Credits for data the browser loads directly, which no feed lists. */
  attribution?: readonly Attribution[]
  /** For layers the map draws itself (raster tiles, baked GeoJSON) instead of deck.gl. */
  native?: NativeLayer
  /**
   * Called before every frame while the layer is visible, for layers that work out
   * their own entities (satellite positions). Must throttle itself.
   */
  update?(now: number): void
  /** Called when the layer is switched off, to drop whatever update() published. */
  dispose?(): void
  /** deck.gl layers for this frame. Must be cheap: it runs on every animation tick. */
  build(ctx: LayerContext): Layer[]
  /** Entity kinds this layer can describe in the inspector. */
  describes?: readonly Entity['kind'][]
  describe?(entity: Entity, now: number): InspectorModel
  /** Headline numbers for the layer list, recomputed once per snapshot. */
  stats?(entities: readonly Entity[]): Stat[]
}

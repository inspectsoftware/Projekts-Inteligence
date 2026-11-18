import type { FeatureCollection } from 'geojson'

/** A road as scripts/extract-roads.mjs keeps it. */
export interface RoadWay {
  id: number
  tags: Record<string, string>
  nodes: number[]
  coords: [number, number][]
}
/** A node with tags worth keeping: signals, crossings. */
export interface RoadNode {
  node: number
  tags: Record<string, string>
  coord?: [number, number]
}

/**
 * What the orthophoto says of one road piece, metres: a plain street's shift onto its middle line, a two-way
 * road's shift and lane width, a one-way road's shift at its start and end and lane width. l0 is the mean
 * offset of its line when it was measured, so a later change of the rules does not move it twice. n of the
 * `of` 30 m stretches looked at agreed on it, their shifts m from it (median): how sure it is.
 */
export type RoadFit = { l0: number; n: number; of: number; m: number } & (
  | { k: 'plain'; d: number }
  | { k: 'two'; d: number; w: number }
  | { k: 'one'; d0: number; d1: number; w: number }
)

/** The roads of a region, lane by lane, as GeoJSON features in lon/lat. */
/** With paint(lon, lat): each road put on the lines painted on it (and what was found returned as fits); with fits, the same from what was found before. */
export function buildRoads(
  ways: RoadWay[],
  nodes: RoadNode[],
  bbox: [number, number, number, number],
  opts?: { paint?: (lon: number, lat: number) => boolean; fits?: Record<string, RoadFit>; laneGraph?: boolean },
): FeatureCollection & { fits?: Record<string, RoadFit> }
/** The pieces buildRoads cuts the ways into, by the name their fits go by (way:firstNode-lastNode), in lon/lat. */
export function roadPieces(ways: RoadWay[]): { key: string; highway: string; coords: [number, number][] }[]
/** The arrow image name for a lane's turn:lanes directions. */
export function arrowIcon(dirs: string[]): string | null

import type { RoadFit } from './lanes.mjs'

export const ORTHO_DIR: string
export const Z: number
export const FIT_ZOOM: number
/** The road classes measured in town, and out of it. */
export const FIT_CLASSES: RegExp
export const MAIN_CLASSES: RegExp

/** A z19 orthophoto tile's bytes (empty where the service has none), from the cache or the service; null when it cannot be had. */
export function orthoTile19(tx: number, ty: number, opts?: { dir?: string; fetchImpl?: typeof fetch; wait?: number }): Promise<Buffer | null>
export function dropTile19(key: string, dir?: string): void
/** Where a z19 tile shows paint, at z20's scale: 512 x 512, a bit a pixel. */
export function maskOf19(buf: Uint8Array | null): { width: number; bits: Uint8Array } | null
/** The z19 tiles ("x-y") within bufferM of the ways. */
export function corridorTiles(ways: { coords: [number, number][] }[], bufferM?: number): Set<string>
export type Paint = ((lon: number, lat: number) => boolean) & { covers: (lon: number, lat: number) => boolean }
export function paintFrom(masks: Map<string, { width: number; bits: Uint8Array } | null>): Paint

export interface Progress {
  done: Set<string>
  failed: Set<string>
}
export function readProgress(text: string): Progress
export function writeProgress(p: Progress): string
export function todo(tiles: string[], p: Progress, redo?: boolean): string[]
export function mark(p: Progress, tile: string, ok: boolean): void
/** z15 tiles ("x-y") over a box, nearest its middle first. */
export function tilesOut(bbox: [number, number, number, number], z?: number): string[]

export function midpoint(coords: [number, number][]): [number, number]
/** The z15 tile ("x-y") a piece's fit is kept in. */
export function ownerOf(coords: [number, number][]): string
/** A short stamp of the fit files the box reads (their times and sizes); '' where there are none. */
export function fitsStampIn(dir: string, bbox: [number, number, number, number]): string
/** The fits kept for pieces within reach of the box; null where there are none. */
export function fitsIn(dir: string, bbox: [number, number, number, number]): Record<string, RoadFit> | null
export function writeFits(dir: string, key: string, fits: Record<string, RoadFit>, at?: string): void

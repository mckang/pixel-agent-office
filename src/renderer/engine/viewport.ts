// Integer scaling of the world buffer into the available area (ADR-003 §1). Pure.
import { WORLD_HEIGHT, WORLD_WIDTH } from './layout'

export interface Viewport {
  /** Device pixels per world pixel: always a whole number ≥ 1. */
  scale: number
  /** Backing size of the visible world canvas in device pixels (world × scale). */
  deviceWidth: number
  deviceHeight: number
  /** The same size in CSS pixels (device / dpr). */
  cssWidth: number
  cssHeight: number
  /** Letterbox offset of the world canvas inside the area, CSS pixels. */
  left: number
  top: number
}

/**
 * Largest whole-number scale (in device pixels, so every world pixel is an exact block of
 * physical pixels) at which the world fits into `cssWidth × cssHeight`; at least 1.
 */
export function fitViewport(
  cssWidth: number,
  cssHeight: number,
  devicePixelRatio = 1,
  worldWidth = WORLD_WIDTH,
  worldHeight = WORLD_HEIGHT
): Viewport {
  const dpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1
  const finite = (value: number): number => (Number.isFinite(value) ? Math.max(0, value) : 0)
  cssWidth = finite(cssWidth)
  cssHeight = finite(cssHeight)
  const width = cssWidth * dpr
  const height = cssHeight * dpr
  // A tiny epsilon keeps exact fits (e.g. 960 / 480) from rounding down to the next step.
  const scale = Math.max(1, Math.floor(Math.min(width / worldWidth, height / worldHeight) + 1e-9))
  const deviceWidth = worldWidth * scale
  const deviceHeight = worldHeight * scale
  const viewCssWidth = deviceWidth / dpr
  const viewCssHeight = deviceHeight / dpr
  return {
    scale,
    deviceWidth,
    deviceHeight,
    cssWidth: viewCssWidth,
    cssHeight: viewCssHeight,
    // Snapped to whole device pixels so the browser never resamples the canvas.
    left: Math.max(0, Math.floor(((cssWidth - viewCssWidth) / 2) * dpr) / dpr),
    top: Math.max(0, Math.floor(((cssHeight - viewCssHeight) / 2) * dpr) / dpr)
  }
}

/** Where the world sits in its area: integer scale (device px per world px), letterbox, DPR. */
export interface WorldPlacement {
  scale: number
  /** CSS px offset of the world's top-left inside the area. */
  left: number
  top: number
  dpr: number
}

/**
 * World pixel under the CSS point (`cssX`, `cssY`) of the area (glanceability US-005 hit test),
 * or undefined in the letterbox / outside the world. Works at every integer scale and DPR: one
 * world px is `scale / dpr` CSS px.
 */
export function cssToWorld(
  placement: WorldPlacement,
  cssX: number,
  cssY: number,
  worldWidth = WORLD_WIDTH,
  worldHeight = WORLD_HEIGHT
): { x: number; y: number } | undefined {
  const dpr = Number.isFinite(placement.dpr) && placement.dpr > 0 ? placement.dpr : 1
  const scale = Number.isFinite(placement.scale) && placement.scale > 0 ? placement.scale : 1
  const x = Math.floor(((cssX - placement.left) * dpr) / scale)
  const y = Math.floor(((cssY - placement.top) * dpr) / scale)
  if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined
  if (x < 0 || y < 0 || x >= worldWidth || y >= worldHeight) return undefined
  return { x, y }
}

// office-life US-006 helper for the independent world references of the layering specs
// (actions-qa, walking-qa): the monitor glow of every PC that is on, blended into the reference
// under the monitors and characters, as the renderer does. The canvas's 8-bit source-over can
// round differently from this float blend, so glow pixels are compared with a small tolerance
// (`glowTolerance`); every other pixel stays exact.
import { CLUSTERS } from '../src/renderer/engine/layout'
import { GLOW_LIGHT, glowAlpha, lightingAt, monitorGlowPool } from '../src/renderer/engine/lighting'
import type { PixelBuffer } from '../src/renderer/engine/room'
import type { SceneSummary } from '../src/renderer/engine/scene'
import { WORLD_WIDTH } from '../src/renderer/engine/layout'

/** Per-channel tolerance for glow pixels (canvas rounding). */
export const GLOW_TOLERANCE = 2

const masks = new WeakMap<PixelBuffer, Set<number>>()

/**
 * Blends the glow of every seat whose character has its screen on into `out` (call after the
 * room and the floor tint, before screens / characters / props), at the lighting of
 * `localMinutes` (E2E default noon).
 */
export function applyGlow(
  out: PixelBuffer,
  summary: Pick<SceneSummary, 'characters'>,
  localMinutes = 12 * 60
): void {
  const alpha = glowAlpha(lightingAt(localMinutes))
  const mask = masks.get(out) ?? new Set<number>()
  masks.set(out, mask)
  const done = new Set<string>()
  for (const c of summary.characters) {
    const [kind, index] = c.seat.split(':')
    if (!c.screenOn || kind !== 'seat' || !CLUSTERS[c.cluster]) continue
    const id = `${c.cluster}:${index}`
    if (done.has(id)) continue
    done.add(id)
    const pool = monitorGlowPool(c.cluster, Number(index))
    if (!pool) continue
    for (let y = 0; y < pool.h; y++) {
      for (let x = 0; x < pool.w; x++) {
        const a = pool.weights[y * pool.w + x]! * alpha
        if (a <= 0) continue
        const i = (pool.y + y) * WORLD_WIDTH + pool.x + x
        for (let k = 0; k < 3; k++) {
          out.data[i * 4 + k] = Math.round(out.data[i * 4 + k]! * (1 - a) + GLOW_LIGHT[k]! * a)
        }
        mask.add(i)
      }
    }
  }
}

/** Allowed per-channel difference at world pixel `i` of reference `ref`. */
export function glowTolerance(ref: PixelBuffer, i: number): number {
  return masks.get(ref)?.has(i) ? GLOW_TOLERANCE : 0
}

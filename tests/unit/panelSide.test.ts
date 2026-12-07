// glanceability integration e2e-m1: the detail panel docks away from the selected character in
// normal (non-compact) windows too. Geometry model: the panel CSS (styles.css `.detail-panel`,
// `.detail-panel-left`, `.detail-panel-compact`) against every resting place of a character
// (seats, overflow spots with their sharing offsets, rack and bookshelf), at normal window sizes
// and DPR 1 / 2. Horizontal ranges only, so the marker and the head above the sprite are covered.
import { describe, expect, it } from 'vitest'
import { CHARACTER_WIDTH } from '../../src/renderer/engine/characters'
import {
  CLUSTERS,
  PLACES,
  POSITION_OFFSETS,
  TILE,
  allSeats
} from '../../src/renderer/engine/layout'
import { fitViewport } from '../../src/renderer/engine/viewport'
import { panelSideFor, type PanelSide } from '../../src/renderer/ui/panelSide'

const REM = 16

/** Panel x range in CSS px for a stage `stageWidth` wide (mirrors styles.css). */
function panelRange(side: PanelSide, stageWidth: number, compact = false): [number, number] {
  const width = Math.min((compact ? 12 : 20) * REM, stageWidth / 2 - REM)
  const margin = REM / 2
  return side === 'left'
    ? [margin, margin + width]
    : [stageWidth - margin - width, stageWidth - margin]
}

/** World x of every place a character rests at. */
function restingXs(): number[] {
  const xs = new Set<number>()
  for (const seat of allSeats()) xs.add(seat.tile.x * TILE)
  for (const cluster of CLUSTERS) {
    for (const spot of cluster.overflow) {
      for (const [dx] of POSITION_OFFSETS) xs.add(spot.x * TILE + dx)
    }
  }
  for (const place of PLACES) xs.add(place.tile.x * TILE)
  return [...xs].sort((a, b) => a - b)
}

// Stage = window content minus the 30 px status bar.
const NORMAL_STAGES: Array<[number, number]> = [
  [1100, 658], // default window (e2e-m1 was measured here)
  [1000, 610],
  [800, 470],
  [700, 490],
  [640, 400],
  [496, 290] // MIN_CONTENT_SIZE
]

describe('detail panel side in normal windows (e2e-m1)', () => {
  it('a rack character (Bash) gets a left panel; a left-half character a right panel', () => {
    for (const place of PLACES.filter((p) => p.kind === 'RACK')) {
      expect(panelSideFor(place.tile.x * TILE)).toBe('left')
    }
    for (const place of PLACES.filter((p) => p.kind === 'BOOKSHELF')) {
      expect(panelSideFor(place.tile.x * TILE)).toBe('right')
    }
  })

  for (const dpr of [1, 2]) {
    for (const [w, h] of NORMAL_STAGES) {
      it(`never covers the selected character at ${w}x${h}, DPR ${dpr}`, () => {
        const fit = fitViewport(w, h, dpr)
        const cssPerWorld = fit.scale / dpr
        const problems: string[] = []
        for (const x of restingXs()) {
          const side = panelSideFor(x)
          const [p0, p1] = panelRange(side, w)
          const c0 = fit.left + x * cssPerWorld
          const c1 = c0 + CHARACTER_WIDTH * cssPerWorld
          if (p0 < c1 && c0 < p1)
            problems.push(`x=${x} (${side}): panel ${p0}-${p1} vs ${c0}-${c1}`)
        }
        expect(problems).toEqual([])
      })
    }
  }

  it('keeps the normal width (20rem) wherever half the stage allows it', () => {
    const width = (w: number): number => panelRange('left', w)[1] - panelRange('left', w)[0]
    expect(width(1100)).toBe(320)
    expect(width(672)).toBe(320)
    expect(width(496)).toBe(232)
    // Compact keeps its narrower panel.
    expect(panelRange('right', 960, true)).toEqual([760, 952])
  })
})

// office-renderer US-002 AC1: nameplate text (re-sanitized, truncated with …) and overlay layout.
import { describe, expect, it } from 'vitest'
import {
  CHARACTER_HEIGHT,
  CHARACTER_WIDTH,
  POSE_OFFSET
} from '../../src/renderer/engine/characters'
import { CLUSTERS, PLACES, TILE } from '../../src/renderer/engine/layout'
import {
  NAMEPLATE_MAX_WORLD_WIDTH,
  drawOverlay,
  fontSize,
  layoutLabels,
  overflowText,
  type OverlayContext,
  type OverlayView
} from '../../src/renderer/engine/render/overlay'
import { seatPosition } from '../../src/renderer/engine/seating'
import type { Nameplate } from '../../src/renderer/engine/sim'
import {
  ELLIPSIS,
  MAX_LABEL_CHARS,
  graphemes,
  nameplateText,
  sanitizeLabel,
  truncateToWidth
} from '../../src/renderer/engine/text'

/** Monospace stand-in: every grapheme is `w` px wide. */
const mono =
  (w: number) =>
  (text: string): number =>
    graphemes(text).length * w

describe('sanitizeLabel', () => {
  it('strips controls, format and bidi characters and collapses whitespace', () => {
    expect(sanitizeLabel('a\u0000b\u0007c')).toBe('abc')
    expect(sanitizeLabel('evil‮gnp.exe')).toBe('evilgnp.exe')
    expect(sanitizeLabel('⁦x⁩​‍﻿y')).toBe('xy')
    expect(sanitizeLabel('  many   \n\t spaces  ')).toBe('many spaces')
    expect(sanitizeLabel('ㅤᅟ')).toBe('')
    expect(sanitizeLabel('\ud800lone')).toBe('lone')
  })

  it('keeps ordinary Unicode (Korean, emoji, accents)', () => {
    expect(sanitizeLabel('픽셀-오피스')).toBe('픽셀-오피스')
    expect(sanitizeLabel('café 🚀')).toBe('café 🚀')
  })

  it('treats markup as plain text (drawn with fillText, never parsed)', () => {
    expect(sanitizeLabel('<img src=x onerror=alert(1)>')).toBe('<img src=x onerror=alert(1)>')
  })

  it('caps very long input and handles non-strings', () => {
    expect(Array.from(sanitizeLabel('x'.repeat(10_000)))).toHaveLength(MAX_LABEL_CHARS)
    expect(sanitizeLabel(undefined)).toBe('')
    expect(sanitizeLabel(42)).toBe('')
  })
})

describe('truncateToWidth', () => {
  it('returns text that fits unchanged', () => {
    expect(truncateToWidth('abc', 30, mono(10))).toBe('abc')
  })

  it('cuts to the longest prefix that fits with an ellipsis', () => {
    expect(truncateToWidth('abcdefgh', 50, mono(10))).toBe(`abcd${ELLIPSIS}`)
    expect(mono(10)(truncateToWidth('abcdefgh', 50, mono(10)))).toBeLessThanOrEqual(50)
    expect(truncateToWidth('ab cdef', 40, mono(10))).toBe(`ab${ELLIPSIS}`)
  })

  it('never splits a grapheme cluster', () => {
    const family = '👨‍👩‍👧'
    const out = truncateToWidth(`${family}${family}${family}`, 25, mono(10))
    expect(out).toBe(`${family}${ELLIPSIS}`)
    expect(truncateToWidth('한국어프로젝트', 40, mono(10))).toBe(`한국어${ELLIPSIS}`)
  })

  it('degrades to … or nothing when there is no room', () => {
    expect(truncateToWidth('abcdef', 10, mono(10))).toBe(ELLIPSIS)
    expect(truncateToWidth('abcdef', 5, mono(10))).toBe('')
  })
})

describe('nameplateText', () => {
  it('uses the project, else a short session id', () => {
    expect(nameplateText('pixel', 'abc')).toBe('pixel')
    expect(nameplateText('​', '8f2c1a7e-3b4d-4e5f')).toBe('session 8f2c1a7e')
    expect(nameplateText(undefined, undefined)).toBe('session')
  })
})

const VIEW: OverlayView = { scale: 2, left: 10, top: 5, dpr: 1, width: 1000, height: 600 }

function plate(cluster: number, text: string): Nameplate {
  const { x, y } = CLUSTERS[cluster].nameplatePx
  return { cluster, sessionId: `s${cluster}`, text, x, y }
}

describe('layoutLabels', () => {
  it('places nameplates centred on the anchor at world × scale + letterbox offset', () => {
    const [label] = layoutLabels([plate(0, 'pixel')], 0, VIEW, mono(8))
    const anchor = CLUSTERS[0].nameplatePx
    expect(label.kind).toBe('nameplate')
    expect(label.text).toBe('pixel')
    expect(label.x + label.w / 2).toBeCloseTo(10 + anchor.x * 2, 0)
    expect(label.y).toBe(Math.round(5 + anchor.y * 2 - label.h / 2))
    expect(label.textX).toBeGreaterThan(label.x)
  })

  it('truncates long names so neighbouring nameplates never overlap', () => {
    const labels = layoutLabels(
      CLUSTERS.map((c) => plate(c.index, `a-very-long-project-name-${c.index}-xxxxxxxxxxxxxxxx`)),
      0,
      VIEW,
      mono(8)
    )
    expect(labels).toHaveLength(8)
    for (const label of labels) {
      expect(label.text.endsWith(ELLIPSIS)).toBe(true)
      expect(label.w).toBeLessThanOrEqual(NAMEPLATE_MAX_WORLD_WIDTH * VIEW.scale)
    }
    for (const a of labels) {
      for (const b of labels) {
        if (a === b) continue
        const overlap = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
        expect(overlap).toBe(false)
      }
    }
  })

  it('re-sanitizes text before drawing and skips empty labels', () => {
    const labels = layoutLabels([plate(0, 'a‮b'), plate(1, '​')], 0, VIEW, mono(8))
    expect(labels.map((l) => l.text)).toEqual(['ab'])
  })

  it('adds a "+N" marker near the door', () => {
    const labels = layoutLabels([], 3, VIEW, mono(8))
    expect(labels).toEqual([expect.objectContaining({ kind: 'overflow', text: '+3' })])
    const [more] = labels
    // Bottom-left of the world.
    expect(more.x).toBeLessThan(10 + 120 * 2)
    expect(more.y).toBeGreaterThan(5 + 240 * 2)
    expect(overflowText(0)).toBe('')
    expect(overflowText(Number.NaN)).toBe('')
  })

  it('keeps labels inside the overlay and scales the font with the view', () => {
    const tiny: OverlayView = { scale: 1, left: 0, top: 0, dpr: 1, width: 480, height: 272 }
    for (const label of layoutLabels(
      CLUSTERS.map((c) => plate(c.index, 'p')),
      9,
      tiny,
      mono(6)
    )) {
      expect(label.x).toBeGreaterThanOrEqual(0)
      expect(label.y).toBeGreaterThanOrEqual(0)
      expect(label.x + label.w).toBeLessThanOrEqual(480)
      expect(label.y + label.h).toBeLessThanOrEqual(272)
    }
    expect(fontSize({ scale: 1, dpr: 1 })).toBe(11)
    expect(fontSize({ scale: 1, dpr: 2 })).toBe(22)
    expect(fontSize({ scale: 6, dpr: 2 })).toBe(36)
  })
})

describe('drawOverlay', () => {
  it('clears and draws every label with fillText only', () => {
    const calls: string[] = []
    const ctx = {
      canvas: { width: 1000, height: 600 },
      font: '',
      fillStyle: '' as string | CanvasGradient | CanvasPattern,
      textBaseline: 'alphabetic' as CanvasTextBaseline,
      clearRect: (...args: number[]) => calls.push(`clear ${args.join(',')}`),
      fillRect: () => calls.push('rect'),
      fillText: (text: string) => calls.push(`text ${text}`),
      measureText: (text: string) => ({ width: text.length * 8 }) as TextMetrics
    } satisfies OverlayContext
    const labels = drawOverlay(ctx, [plate(0, 'pixel'), plate(1, '픽셀')], 2, VIEW)
    expect(labels).toHaveLength(3)
    expect(calls[0]).toBe('clear 0,0,1000,600')
    expect(calls.filter((c) => c.startsWith('text '))).toEqual([
      'text pixel',
      'text 픽셀',
      'text +2'
    ])
    expect(ctx.font).toMatch(/^\d+px /)
    expect(ctx.textBaseline).toBe('middle')
  })
})

describe('nameplates never cover characters at places or seats (US-004 m15)', () => {
  /** World px boxes of the 16 × 24 frames of everyone standing or sitting still. */
  const sprites: { what: string; x: number; y: number; w: number; h: number }[] = [
    ...PLACES.map((p) => ({
      what: `${p.kind} spot ${p.tile.x},${p.tile.y}`,
      x: p.tile.x * TILE + POSE_OFFSET.standUp.x,
      y: p.tile.y * TILE + POSE_OFFSET.standUp.y,
      w: CHARACTER_WIDTH,
      h: CHARACTER_HEIGHT
    })),
    ...CLUSTERS.flatMap((cluster) =>
      [
        ...cluster.seats.map((s) => ({ kind: 'seat' as const, index: s.index })),
        ...cluster.overflow.map((_, i) => ({ kind: 'overflow' as const, index: i }))
      ].map((ref) => {
        const pos = seatPosition(cluster.index, ref)
        return {
          what: `cluster ${cluster.index} ${ref.kind} ${ref.index}`,
          x: pos.x + POSE_OFFSET[pos.pose].x,
          y: pos.y + POSE_OFFSET[pos.pose].y,
          w: CHARACTER_WIDTH,
          h: CHARACTER_HEIGHT
        }
      })
    )
  ]
  const plates = CLUSTERS.map((c) => plate(c.index, 'W'.repeat(64)))

  for (const [scale, dpr] of [
    [1, 1],
    [2, 1],
    [3, 1],
    [1, 1.5],
    [2, 2],
    [3, 2],
    [4, 2],
    [6, 2]
  ]) {
    it(`scale ${scale} dpr ${dpr}: no max-width label box intersects a standing / seated sprite`, () => {
      const view: OverlayView = {
        scale,
        left: 0,
        top: 0,
        dpr,
        width: 480 * scale,
        height: 272 * scale
      }
      const labels = layoutLabels(plates, 0, view, mono(fontSize(view) * 0.62))
      expect(labels).toHaveLength(8)
      for (const label of labels) {
        // Back to world px.
        const lx = label.x / scale
        const ly = label.y / scale
        const lw = label.w / scale
        const lh = label.h / scale
        for (const s of sprites) {
          const hit = lx < s.x + s.w && s.x < lx + lw && ly < s.y + s.h && s.y < ly + lh
          expect(hit, `${label.sessionId} label over ${s.what}`).toBe(false)
        }
      }
    })
  }
})

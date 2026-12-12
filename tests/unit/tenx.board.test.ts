// tenx-board US-001 T2: the whiteboard — wall re-layout (windows cols 8 / 20, clock col 7, board
// cols 11–18), board model / chips / sprite memo, row texts at scale 1 and ≥ 2, overlay layout and
// signature, the world item (no redraw while idle, lit at night), probe privacy and the fail-safe.
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { TenxBoard, TenxProject } from '../../src/shared/types'
import {
  BOARD_ROW_CAP,
  BOARD_TEXT_WIDTH,
  CHIP_KEYS,
  boardBox,
  boardKindsSignature,
  boardModel,
  boardProbe,
  boardRowCap,
  boardRowText,
  boardSprite,
  boardTextSignature,
  createBoardGuard,
  layoutBoardText,
  phaseKind,
  type BoardRow
} from '../../src/renderer/engine/board'
import { ambientDisabledMessage } from '../../src/renderer/engine/ambientFailure'
import {
  BOOKSHELF,
  TILE,
  TOP_WALL_ROWS,
  WALL_CLOCK,
  WALL_WINDOW_XS,
  WALL_WINDOW_Y,
  WHITEBOARD_RECT,
  WORLD_WIDTH
} from '../../src/renderer/engine/layout'
import { WINDOW_POOLS, lightingAt, multiplied } from '../../src/renderer/engine/lighting'
import { blit, createBuffer, hexToRgb, paintRoom } from '../../src/renderer/engine/room'
import {
  CLOCK,
  PALETTE,
  WHITEBOARD_BLANK,
  WHITEBOARD_CHIP,
  WHITEBOARD_CHIP_X,
  WHITEBOARD_H,
  WHITEBOARD_TEXT_X,
  WHITEBOARD_W,
  WINDOW,
  whiteboard,
  whiteboardRow
} from '../../src/renderer/engine/sprites'
import { overlaySignature, drawBoardText } from '../../src/renderer/engine/render/overlay'
import { WorldRenderer } from '../../src/renderer/engine/render/world'
import { fakeCanvasFactory, fakeTarget, installImageData } from './fakeCanvas'

beforeAll(installImageData)

function project(over: Partial<TenxProject> = {}): TenxProject {
  return {
    key: 'p1',
    project: 'pixel',
    status: 'ok',
    epic: 'tenx-board',
    phase: '4',
    phaseLabel: 'P4 build',
    story: 'US-001',
    ...over
  }
}

const board = (...projects: TenxProject[]): TenxBoard => ({ projects })

function rgbAt(data: Uint8ClampedArray, width: number, x: number, y: number): number[] {
  const i = (y * width + x) * 4
  return [data[i], data[i + 1], data[i + 2]]
}

describe('wall re-layout (design §3)', () => {
  const room = paintRoom()

  it('windows at cols 8 and 20, light pools follow them', () => {
    expect(WALL_WINDOW_XS).toEqual([128, 320])
    for (const x of WALL_WINDOW_XS) {
      const probe = createBuffer(WINDOW.w, WINDOW.h)
      blit(probe, WINDOW, 0, 0)
      for (const [sx, sy] of [
        [0, 0],
        [5, 10],
        [31, 17]
      ] as const) {
        expect(rgbAt(room.data, WORLD_WIDTH, x + sx, WALL_WINDOW_Y + sy)).toEqual(
          rgbAt(probe.data, WINDOW.w, sx, sy)
        )
      }
    }
    expect(WINDOW_POOLS.map((p) => p.x + p.w / 2)).toEqual(WALL_WINDOW_XS.map((x) => x + 16))
    for (const pool of WINDOW_POOLS) expect(pool.y).toBe(TOP_WALL_ROWS * TILE)
  })

  it('clock in col 7, at least 1 px clear of the bookshelf and the left window', () => {
    const shelfRight = (BOOKSHELF.x + BOOKSHELF.w) * TILE
    expect(WALL_CLOCK.x).toBeGreaterThanOrEqual(7 * TILE)
    expect(WALL_CLOCK.x - shelfRight).toBeGreaterThanOrEqual(1)
    expect(WALL_WINDOW_XS[0] - (WALL_CLOCK.x + CLOCK.w)).toBeGreaterThanOrEqual(1)
    expect(rgbAt(room.data, WORLD_WIDTH, WALL_CLOCK.x + 4, WALL_CLOCK.y + 4)).toEqual(
      hexToRgb(PALETTE.H)
    )
  })

  it('whiteboard spans cols 11–18 on the wall face, clear of both windows', () => {
    expect(WHITEBOARD_RECT).toEqual({ x: 176, y: 4, w: 128, h: 26 })
    expect([WHITEBOARD_W, WHITEBOARD_H]).toEqual([WHITEBOARD_RECT.w, WHITEBOARD_RECT.h])
    expect(WHITEBOARD_RECT.x).toBeGreaterThan(WALL_WINDOW_XS[0] + 32)
    expect(WHITEBOARD_RECT.x + WHITEBOARD_RECT.w).toBeLessThan(WALL_WINDOW_XS[1])
    expect(WHITEBOARD_RECT.y + WHITEBOARD_RECT.h).toBeLessThanOrEqual(TOP_WALL_ROWS * TILE)
    // The blank board is painted into the room (furniture): white surface in the middle.
    const mid = rgbAt(room.data, WORLD_WIDTH, WHITEBOARD_RECT.x + 64, WHITEBOARD_RECT.y + 12)
    expect(mid).toEqual(hexToRgb(PALETTE.q))
  })
})

describe('board model', () => {
  it('maps phase codes to chip groups; unknown status / phase → grey', () => {
    expect(['0', '1', '2', '3'].map((p) => phaseKind(p))).toEqual(Array(4).fill('design'))
    expect(phaseKind('4')).toBe('build')
    expect([phaseKind('5'), phaseKind('integration')]).toEqual(['verify', 'verify'])
    expect([phaseKind('6'), phaseKind('closing')]).toEqual(['deliver', 'deliver'])
    expect([phaseKind('roadmap'), phaseKind('?'), phaseKind('4', 'unknown')]).toEqual([
      'unknown',
      'unknown',
      'unknown'
    ])
  })

  it('no projects → no model (blank board); up to the cap one row each; more → cap−1 + "+N"', () => {
    expect(boardModel(undefined)).toBeUndefined()
    expect(boardModel(board())).toBeUndefined()
    expect(boardModel({} as TenxBoard)).toBeUndefined()
    expect(boardModel(board(project()))?.rows.map((r) => r.kind)).toEqual(['build'])
    const three = [project({ key: 'a' }), project({ key: 'b', phase: '2' }), project({ key: 'c' })]
    expect(boardModel(board(...three))?.rows).toHaveLength(BOARD_ROW_CAP)
    const five = boardModel(board(...three, project({ key: 'd' }), project({ key: 'e' })))
    expect(five?.rows.map((r) => r.kind)).toEqual(['build', 'design', 'more'])
    expect(five?.rows[2].more).toBe(3)
  })

  it('sprite is memoised per row-kind list and only changes with the kinds', () => {
    const a = boardSprite(boardModel(board(project())))
    const b = boardSprite(boardModel(board(project({ story: 'US-002', epic: 'other' }))))
    expect(a).toBeDefined()
    expect(b).toBe(a)
    expect(boardSprite(boardModel(board(project({ phase: '5' }))))).not.toBe(a)
    expect(boardSprite(undefined)).toBeUndefined()
    expect(boardKindsSignature(boardModel(board(project())))).toBe('build')
  })

  it('draws one chip per row in its group colour inside the surface', () => {
    const s = whiteboard([CHIP_KEYS.design, CHIP_KEYS.build, undefined])
    expect([s.w, s.h]).toEqual([WHITEBOARD_W, WHITEBOARD_H])
    for (let i = 0; i < 3; i++) {
      const row = whiteboardRow(i, 3)
      const y = Math.round(row.y + (row.h - WHITEBOARD_CHIP) / 2) + 1
      const key = s.rows[y][WHITEBOARD_CHIP_X + 1]
      expect(key).toBe([CHIP_KEYS.design, CHIP_KEYS.build, 'q'][i])
    }
    // Same frame as the blank board everywhere outside the chips.
    expect(s.rows[0]).toBe(WHITEBOARD_BLANK.rows[0])
    expect(s.rows[WHITEBOARD_H - 1]).toBe(WHITEBOARD_BLANK.rows[WHITEBOARD_H - 1])
    // Transparent outer corners and around the tray: the wall shows through.
    expect(s.rows[0][0]).toBe('.')
    expect(s.rows[WHITEBOARD_H - 1][0]).toBe('.')
  })
})

describe('row text', () => {
  const row = (p: Partial<TenxProject>): BoardRow => boardModel(board(project(p)))!.rows[0]

  it('scale ≥ 2: project · epic · phase · story; scale 1: project phase', () => {
    expect(boardRowText(row({}), 2)).toBe('pixel · tenx-board · P4 build · US-001')
    expect(boardRowText(row({ story: '—' }), 3)).toBe('pixel · tenx-board · P4 build · —')
    expect(boardRowText(row({}), 1)).toBe('pixel P4 build')
  })

  it('unknown → "project ?"; "+N" row; control chars stripped', () => {
    expect(boardRowText(row({ status: 'unknown', phaseLabel: '?' }), 2)).toBe('pixel ?')
    expect(boardRowText({ kind: 'more', more: 4 }, 1)).toBe('+4')
    expect(boardRowText(row({ project: 'a‮b\u0007c' }), 1)).toBe('abc P4 build')
  })

  it('signature covers every displayed field', () => {
    const base = boardTextSignature(boardModel(board(project())))
    for (const change of [
      { project: 'x' },
      { epic: 'x' },
      { phaseLabel: 'x' },
      { story: 'x' },
      { status: 'unknown' as const }
    ]) {
      expect(boardTextSignature(boardModel(board(project(change))))).not.toBe(base)
    }
    expect(boardTextSignature(undefined)).toBe('')
    expect(overlaySignature([], 0, boardModel(board(project())))).not.toBe(overlaySignature([], 0))
  })
})

describe('overlay layout', () => {
  const view = { scale: 2, left: 10, top: 5, dpr: 1 }
  const measure = (text: string, size: number): number => text.length * size * 0.6

  it('places each row inside the board after the chip, centred in its slot', () => {
    const box = boardBox(view)
    expect(box).toEqual({ x: 10 + 176 * 2, y: 5 + 4 * 2, w: 256, h: 52 })
    const labels = layoutBoardText(boardModel(board(project())), view, 12, measure)
    expect(labels).toHaveLength(1)
    const [l] = labels
    expect(l.x).toBe(box.x + WHITEBOARD_TEXT_X * 2)
    expect(l.y).toBeGreaterThan(box.y)
    expect(l.y).toBeLessThan(box.y + box.h)
    expect(l.size).toBeLessThanOrEqual(12)
    expect(l.x + measure(l.text, l.size)).toBeLessThanOrEqual(box.x + box.w)
  })

  it('shrinks a long row by up to a third, then uses a shorter form before truncating', () => {
    // 38 chars × 0.6 × 12 px = 274 > 226 px; at 10 px 228 still does not fit, at 9 px 205 does.
    const [l] = layoutBoardText(boardModel(board(project())), view, 12, measure)
    expect(l.text).toBe('pixel · tenx-board · P4 build · US-001')
    expect(l.size).toBe(9)
    // Beyond a third (US-002): the story is dropped rather than truncated, at full size.
    const [t] = layoutBoardText(
      boardModel(board(project({ story: 'US-001-and-a-lot-more' }))),
      view,
      12,
      measure
    )
    expect(t.text).toBe('pixel · tenx-board · P4 build')
    expect(t.size).toBe(12)
  })

  it('truncates the project (keeping the phase) only when no form fits; rows stay legible', () => {
    const long = project({ project: 'a-very-long-project-name-'.repeat(4) })
    const [l] = layoutBoardText(boardModel(board(long)), view, 12, measure)
    expect(l.text).toMatch(/^a-very-long-.*… P4 build$/)
    expect(measure(l.text, l.size)).toBeLessThanOrEqual(BOARD_TEXT_WIDTH * 2)
    // Scale 1 (dpr 1): the cap drops to 2 rows, so no row is written below the 8 px floor.
    const v1 = { ...view, scale: 1 }
    const many = [1, 2, 3].map((i) => project({ key: `k${i}` }))
    const rows = layoutBoardText(boardModel(board(...many), boardRowCap(v1)), v1, 11, measure)
    expect(rows.map((r) => r.text)).toEqual(['pixel P4 build', '+2'])
    for (const r of rows) expect(r.size).toBe(8)
    expect(new Set(rows.map((r) => r.y)).size).toBe(2)
  })

  it('no board → nothing drawn', () => {
    expect(layoutBoardText(undefined, view, 12, measure)).toEqual([])
    const ctx = {
      font: '',
      fillStyle: '',
      textBaseline: '',
      fillText: vi.fn(),
      measureText(t: string) {
        return { width: t.length * Number.parseInt(this.font, 10) * 0.6 }
      }
    }
    expect(drawBoardText(ctx as never, undefined, { ...view, width: 1000, height: 600 })).toEqual(
      []
    )
    expect(ctx.fillText).not.toHaveBeenCalled()
    const drawn = drawBoardText(ctx as never, boardModel(board(project())), {
      ...view,
      width: 1000,
      height: 600
    })
    expect(drawn.map((d) => d.text)).toEqual(['pixel · tenx-board · P4 build · US-001'])
    expect(ctx.fillText).toHaveBeenCalledTimes(1)
  })
})

describe('probe and fail-safe', () => {
  it('probe rows are display strings only (no "+N" row, no key, no path)', () => {
    const many = [1, 2, 3, 4].map((i) => project({ key: `k${i}`, project: `p${i}` }))
    const probe = boardProbe(boardModel(board(...many)))
    expect(probe?.rows.map((r) => r.project)).toEqual(['p1', 'p2'])
    expect(Object.keys(probe!.rows[0]).sort()).toEqual([
      'epic',
      'phaseLabel',
      'project',
      'status',
      'story'
    ])
    expect(boardProbe(undefined)).toBeNull()
  })

  it('first throw turns the board off for the run, logs once, never rethrows', () => {
    const log = vi.fn()
    const onDisable = vi.fn(() => {
      throw new Error('ignored')
    })
    const guard = createBoardGuard(log, onDisable)
    expect(guard.run(() => 1, 0)).toBe(1)
    expect(
      guard.run(() => {
        throw new Error('boom')
      }, 0)
    ).toBe(0)
    expect(guard.off()).toBe(true)
    const fn = vi.fn(() => 2)
    expect(guard.run(fn, 0)).toBe(0)
    expect(fn).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledTimes(1)
    expect(log.mock.calls[0][0]).toBe('board')
    expect(onDisable).toHaveBeenCalledTimes(1)
    expect(ambientDisabledMessage('board')).toBe(
      '[pixel-office] ambient board disabled after error'
    )
  })
})

describe('world item `board`', () => {
  function setup(): {
    renderer: WorldRenderer
    target: CanvasRenderingContext2D
    data: Uint8ClampedArray
  } {
    const renderer = new WorldRenderer(fakeCanvasFactory, { now: () => 0 })
    const { ctx, target } = fakeTarget(WORLD_WIDTH, 272)
    return { renderer, target, data: ctx.data }
  }

  it('drawn over the blank board with its chip; unchanged board → nothing redrawn', () => {
    const { renderer, target, data } = setup()
    const model = boardModel(board(project()))
    renderer.draw(target, [], [], undefined, undefined, boardSprite(model))
    const row = whiteboardRow(0, 1)
    const cy = WHITEBOARD_RECT.y + Math.round(row.y + (row.h - WHITEBOARD_CHIP) / 2) + 1
    const cx = WHITEBOARD_RECT.x + WHITEBOARD_CHIP_X + 1
    expect(rgbAt(data, WORLD_WIDTH, cx, cy)).toEqual(hexToRgb(PALETTE[CHIP_KEYS.build]))
    // Same kinds (other text) → same sprite → 0 px redrawn.
    const same = boardModel(board(project({ story: 'US-009' })))
    renderer.draw(target, [], [], undefined, undefined, boardSprite(same))
    expect(renderer.drawStats().last).toEqual({ full: false, rects: 0, redrawnRatio: 0 })
    // Board gone → only its box redrawn, back to the blank board.
    renderer.draw(target, [])
    const last = renderer.drawStats().last!
    expect(last.full).toBe(false)
    expect(last.rects).toBe(1)
    expect(rgbAt(data, WORLD_WIDTH, cx, cy)).toEqual(hexToRgb(PALETTE.q))
  })

  it('is lit like the wall at night', () => {
    const { renderer, target, data } = setup()
    const night = lightingAt(23 * 60)
    renderer.setLighting(night)
    renderer.draw(target, [], [], undefined, undefined, boardSprite(boardModel(board(project()))))
    const surface = createBuffer(1, 1)
    surface.data.set([...hexToRgb(PALETTE.q), 255])
    const lit = multiplied(surface, night.tint)
    expect(rgbAt(data, WORLD_WIDTH, WHITEBOARD_RECT.x + 100, WHITEBOARD_RECT.y + 12)).toEqual([
      lit.data[0],
      lit.data[1],
      lit.data[2]
    ])
  })
})

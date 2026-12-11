// tenx-board US-002 T1: several projects on the board — first-seen order, `+N`, the paused marker
// (`maint ⏸ <epic>`), one row per project root (main side), the legibility floor / row cap per
// scale and dpr, text forms that shorten before truncating, text never leaving the writing area,
// and no overlap with nameplates, bubbles, approval cues, the bookshelf / rack, windows or clock.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Logger } from '../../src/main/logger'
import { createSessionCwdRegistry } from '../../src/main/tenx/registry'
import { createTenxBoardService } from '../../src/main/tenx/service'
import type { TenxBoard, TenxProject } from '../../src/shared/types'
import {
  BOARD_MIN_FONT_CSS,
  BOARD_ROW_CAP,
  BOARD_TEXT_WIDTH,
  PAUSED_MARK,
  boardBox,
  boardLabelBox,
  boardMinFont,
  boardModel,
  boardProbe,
  boardRowCap,
  boardRowForms,
  boardRowText,
  boardTextSignature,
  layoutBoardText,
  type BoardLabel
} from '../../src/renderer/engine/board'
import { headObstacles, layoutBubbles, type Box } from '../../src/renderer/engine/bubbles'
import { markerPosition, MARKER_HEIGHT, MARKER_WIDTH } from '../../src/renderer/engine/cues'
import {
  BOOKSHELF,
  CLUSTERS,
  RACK,
  TILE,
  WALL_CLOCK,
  WALL_WINDOW_XS,
  WALL_WINDOW_Y,
  WHITEBOARD_RECT,
  allSeats
} from '../../src/renderer/engine/layout'
import { drawBoardText, fontSize, layoutLabels } from '../../src/renderer/engine/render/overlay'
import type { Nameplate } from '../../src/renderer/engine/sim'
import {
  CLOCK,
  WHITEBOARD_ROWS_H,
  WHITEBOARD_ROWS_Y,
  WHITEBOARD_TEXT_X,
  WINDOW
} from '../../src/renderer/engine/sprites'

function project(over: Partial<TenxProject> = {}): TenxProject {
  return {
    key: 'p1',
    project: 'pixel',
    status: 'ok',
    epic: 'tenx-board',
    phase: '4',
    phaseLabel: 'P4 build',
    story: 'US-002',
    ...over
  }
}

const board = (...projects: TenxProject[]): TenxBoard => ({ projects })
const PAUSED = {
  epic: 'tenx-board',
  phaseLabel: 'P4 build',
  story: 'US-002'
}
const maint = (over: Partial<TenxProject> = {}): TenxProject =>
  project({ epic: 'maintenance', phaseLabel: 'P4 build', story: 'M-003', paused: PAUSED, ...over })

/**
 * A monospace-like measure: 0.6 em per character, 1 em for wide glyphs (CJK, emoji, the pause
 * sign, which comes from a fallback font in Electron and is wider than a monospace cell).
 */
const measure = (text: string, size: number): number =>
  Array.from(text).reduce(
    (w, ch) => w + (/[⺀-￿]|\p{Extended_Pictographic}/u.test(ch) ? 1 : 0.6) * size,
    0
  )

const intersects = (a: Box, b: Box): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

/** Reachable views: dpr 1 at scale 1–3, dpr 2 at scale 2–4 (the window is ≥ 496 CSS px wide). */
const VIEWS = [
  ...[1, 2, 3].map((scale) => ({ scale, dpr: 1 })),
  ...[2, 3, 4].map((scale) => ({ scale, dpr: 2 }))
].map((v) => ({ ...v, left: 7, top: 3 }))

const NAMES = [
  'pixel',
  'a-really-quite-long-project-directory-name-that-goes-on',
  '一个很长的项目名称一个很长的项目名称',
  'x'
]

function projectsFor(count: number, name: string): TenxProject[] {
  return Array.from({ length: count }, (_, i) => {
    const kind = i % 3
    const base = { key: `k${i}`, project: `${name}${i}` }
    if (kind === 1) return maint({ ...base, paused: { ...PAUSED, epic: `${name}-epic` } })
    if (kind === 2) return project({ ...base, status: 'unknown', phaseLabel: '?' })
    return project({ ...base, epic: `${name}-epic`, story: 'US-123' })
  })
}

describe('row cap and legibility floor (AC5)', () => {
  it('floor is 8 CSS px; the cap keeps every row at least that tall', () => {
    expect(BOARD_MIN_FONT_CSS).toBe(8)
    expect([
      boardMinFont({ dpr: 1 }),
      boardMinFont({ dpr: 2 }),
      boardMinFont({ dpr: 1.5 })
    ]).toEqual([8, 16, 12])
    const caps = VIEWS.map((v) => `${v.dpr}x${v.scale}:${boardRowCap(v)}`)
    expect(caps).toEqual(['1x1:2', '1x2:3', '1x3:3', '2x2:2', '2x3:3', '2x4:3'])
    expect(boardRowCap(undefined)).toBe(BOARD_ROW_CAP)
    for (const v of VIEWS) {
      expect((WHITEBOARD_ROWS_H * v.scale) / boardRowCap(v)).toBeGreaterThanOrEqual(boardMinFont(v))
    }
  })

  it('with the scale-1 cap: 2 projects → both rows; 3 → one row + "+2"', () => {
    const v = VIEWS[0]
    const two = boardModel(board(project({ key: 'a' }), project({ key: 'b' })), boardRowCap(v))
    expect(two?.rows.map((r) => r.kind)).toEqual(['build', 'build'])
    const three = boardModel(
      board(project({ key: 'a' }), project({ key: 'b' }), project({ key: 'c' })),
      boardRowCap(v)
    )
    expect(three?.rows.map((r) => r.kind)).toEqual(['build', 'more'])
    expect(three?.rows[1].more).toBe(2)
  })
})

describe('several projects (AC1, AC2)', () => {
  it('rows keep the snapshot order (main: first seen); > cap → cap−1 rows + "+N"', () => {
    const names = ['zeta', 'alpha', 'mid', 'beta', 'omega']
    const all = names.map((name, i) => project({ key: `k${i}`, project: name }))
    for (const n of [2, 3]) {
      const model = boardModel(board(...all.slice(0, n)))
      expect(model?.rows.map((r) => r.project?.project)).toEqual(names.slice(0, n))
    }
    const four = boardModel(board(...all.slice(0, 4)))!
    expect(four.rows.map((r) => r.project?.project ?? `+${r.more}`)).toEqual([
      'zeta',
      'alpha',
      '+2'
    ])
    const five = boardModel(board(...all))!
    expect(five.rows.map((r) => boardRowText(r, 2))).toEqual([
      'zeta · tenx-board · P4 build · US-002',
      'alpha · tenx-board · P4 build · US-002',
      '+3'
    ])
    const probe = boardProbe(five)!
    expect(probe.more).toBe(3)
    expect(probe.rows.map((r) => r.project)).toEqual(['zeta', 'alpha'])
    expect(boardProbe(boardModel(board(...all.slice(0, 3))))!.more).toBe(0)
  })

  it('every label stays inside the writing area, legible, one per row, at every scale / dpr', () => {
    for (const v of VIEWS) {
      const box = boardBox(v)
      const area = {
        x: box.x + WHITEBOARD_TEXT_X * v.scale,
        y: box.y + WHITEBOARD_ROWS_Y * v.scale,
        right: box.x + (WHITEBOARD_TEXT_X + BOARD_TEXT_WIDTH) * v.scale,
        bottom: box.y + (WHITEBOARD_ROWS_Y + WHITEBOARD_ROWS_H) * v.scale
      }
      const base = fontSize(v)
      for (const name of NAMES) {
        for (let count = 1; count <= 6; count++) {
          const model = boardModel(board(...projectsFor(count, name)), boardRowCap(v))!
          const labels = layoutBoardText(model, v, base, measure)
          const where = `${v.dpr}x${v.scale} ${name} ${count}`
          expect(labels, where).toHaveLength(model.rows.length)
          labels.forEach((l, i) => {
            const b = boardLabelBox(l, measure(l.text, l.size))
            expect(b.x, where).toBeGreaterThanOrEqual(area.x)
            expect(b.x + b.w, where).toBeLessThanOrEqual(area.right + 1e-9)
            expect(b.y, where).toBeGreaterThanOrEqual(area.y - 0.5)
            expect(b.y + b.h, where).toBeLessThanOrEqual(area.bottom + 0.5)
            expect(l.size, where).toBeGreaterThanOrEqual(boardMinFont(v))
            expect(l.size, where).toBeLessThanOrEqual(base)
            if (i > 0) {
              const prev = labels[i - 1]
              expect(prev.y + prev.size / 2, where).toBeLessThanOrEqual(l.y - l.size / 2 + 0.5)
            }
            // Shorter rather than unreadable: the phase (or the maintenance mark) always shows.
            const row = model.rows[i]
            if (row.kind === 'more') expect(l.text).toBe(`+${row.more}`)
            else if (row.project?.status !== 'ok') expect(l.text.endsWith(' ?'), where).toBe(true)
            else if (row.project.paused) expect(l.text, where).toContain(`maint ${PAUSED_MARK}`)
            else expect(l.text, where).toContain('P4 build')
          })
        }
      }
    }
  })

  it('a long row drops the story, then the epic, then truncates the project — never the phase', () => {
    const v = { scale: 2, dpr: 1, left: 0, top: 0 }
    const text = (p: TenxProject): string =>
      layoutBoardText(boardModel(board(p)), v, 12, measure)[0].text
    expect(text(project({ story: 'US-002-with-a-very-long-suffix' }))).toBe(
      'pixel · tenx-board · P4 build'
    )
    expect(text(project({ epic: 'an-epic-with-a-very-long-name-indeed-yes' }))).toBe(
      'pixel P4 build'
    )
    const long = text(project({ project: 'p'.repeat(80) }))
    expect(long.endsWith('… P4 build')).toBe(true)
    expect(measure(long, 8)).toBeLessThanOrEqual(BOARD_TEXT_WIDTH * 2)
  })
})

describe('paused epic (AC3)', () => {
  it('forms: maint ⏸ <paused epic>, longest first; the shortest keeps the mark', () => {
    const [row] = boardModel(board(maint()))!.rows
    expect(boardRowForms(row).forms).toEqual([
      'pixel · maint ⏸ tenx-board · P4 build · M-003',
      'pixel · maint ⏸ tenx-board · P4 build',
      'pixel · maint ⏸ tenx-board',
      'pixel maint ⏸'
    ])
    expect(boardRowText(row, 3)).toBe('pixel · maint ⏸ tenx-board · P4 build · M-003')
    expect(boardRowText(row, 1)).toBe('pixel maint ⏸')
    // Control / bidi characters in the paused epic never reach the board.
    const [dirty] = boardModel(board(maint({ paused: { ...PAUSED, epic: 'te‮nx\u0007' } })))!.rows
    expect(boardRowForms(dirty).forms[2]).toBe('pixel · maint ⏸ tenx')
  })

  it('per scale: what fits is written; scale 1 keeps "maint ⏸" and the project', () => {
    const at = (scale: number, dpr = 1, name = 'proj-alpha'): BoardLabel =>
      layoutBoardText(
        boardModel(board(maint({ project: name }))),
        { scale, dpr, left: 0, top: 0 },
        fontSize({ scale, dpr }),
        measure
      )[0]
    expect(at(1).text).toBe('proj-alpha maint ⏸')
    expect(at(2).text).toBe('proj-alpha · maint ⏸ tenx-board · P4 build')
    expect(at(3).text).toBe('proj-alpha · maint ⏸ tenx-board · P4 build')
    expect(at(3, 1, 'alpha').text).toBe('alpha · maint ⏸ tenx-board · P4 build · M-003')
    expect(at(2, 2).text).toBe('proj-alpha maint ⏸')
  })

  it('signature and probe carry the paused epic', () => {
    const plain = boardModel(board(project({ epic: 'maintenance', story: 'M-003' })))
    const paused = boardModel(board(maint()))
    expect(boardTextSignature(paused)).not.toBe(boardTextSignature(plain))
    expect(
      boardTextSignature(boardModel(board(maint({ paused: { ...PAUSED, epic: 'other' } }))))
    ).not.toBe(boardTextSignature(paused))
    expect(boardProbe(paused)!.rows[0].paused).toBe('tenx-board')
    expect('paused' in boardProbe(plain)!.rows[0]).toBe(false)
  })
})

describe('no overlap (AC5)', () => {
  const plates = (): Nameplate[] =>
    CLUSTERS.map((c) => ({
      cluster: c.index,
      sessionId: `s${c.index}`,
      text: 'a-very-long-project-name-for-the-nameplate',
      x: c.nameplatePx.x,
      y: c.nameplatePx.y,
      wait: '12m stale?'
    }))

  it('nameplates and "+N" never touch the board, at every scale / dpr', () => {
    for (const v of VIEWS) {
      const view = { ...v, width: 480 * v.scale + 14, height: 272 * v.scale + 6 }
      const labels = layoutLabels(plates(), 9, view, (t) => measure(t, fontSize(v)))
      expect(labels.length).toBeGreaterThan(8)
      for (const l of labels) expect(intersects(l, boardBox(v)), `${v.dpr}x${v.scale}`).toBe(false)
    }
  })

  it('the board is clear of the bookshelf, rack, windows and clock (world px)', () => {
    const r = WHITEBOARD_RECT
    const others: Box[] = [
      { x: BOOKSHELF.x * TILE, y: 0, w: BOOKSHELF.w * TILE, h: BOOKSHELF.h * TILE },
      { x: RACK.x * TILE, y: 0, w: RACK.w * TILE, h: RACK.h * TILE },
      ...WALL_WINDOW_XS.map((x) => ({ x, y: WALL_WINDOW_Y, w: WINDOW.w, h: WINDOW.h })),
      { x: WALL_CLOCK.x, y: WALL_CLOCK.y, w: CLOCK.w, h: CLOCK.h }
    ]
    for (const o of others) expect(intersects(r, o)).toBe(false)
  })

  it('seated characters with approval cues never reach the writing area', () => {
    const area = {
      x: WHITEBOARD_RECT.x,
      y: WHITEBOARD_RECT.y + WHITEBOARD_ROWS_Y,
      w: WHITEBOARD_RECT.w,
      h: WHITEBOARD_ROWS_H
    }
    const heads = headObstacles(
      allSeats().map((s, i) => ({
        key: `c${i}`,
        x: s.tile.x * TILE,
        y: s.tile.y * TILE,
        pose: s.facing === 'down' ? ('sitDown' as const) : ('sitUp' as const),
        state: 'seated',
        present: true,
        raisedHand: i % 2 === 0,
        attention: i % 2 === 1 ? 'waiting' : null
      }))
    )
    for (const h of heads) expect(intersects(h, area)).toBe(false)
  })

  it('a waiting character walking below the board: the row its marker would cover is left out', () => {
    const v = { scale: 2, dpr: 1, left: 0, top: 0, width: 960, height: 544 }
    const walker = {
      key: 'w',
      x: 12 * TILE,
      y: 2 * TILE,
      pose: 'standDown' as const,
      state: 'walking',
      present: true,
      raisedHand: false,
      attention: 'waiting'
    }
    // The marker really reaches into the bottom row of a 3-row board.
    const m = markerPosition(walker, 1)
    const marker = { x: m.x, y: m.y, w: MARKER_WIDTH, h: MARKER_HEIGHT }
    expect(m.y).toBeLessThan(WHITEBOARD_RECT.y + WHITEBOARD_ROWS_Y + WHITEBOARD_ROWS_H)
    expect(intersects(marker, WHITEBOARD_RECT)).toBe(true)
    const model = boardModel(
      board(project({ key: 'a' }), project({ key: 'b' }), project({ key: 'c' }))
    )
    const ctx = {
      font: '',
      fillStyle: '',
      textBaseline: '',
      fillText: () => undefined,
      measureText(t: string) {
        return { width: measure(t, Number.parseInt(this.font, 10)) }
      }
    }
    const all = drawBoardText(ctx as never, model, v)
    const heads = headObstacles([walker])
    const kept = drawBoardText(ctx as never, model, v, heads)
    expect(all).toHaveLength(3)
    expect(kept.length).toBeLessThan(3)
    expect(kept[0]).toEqual(all[0])
    for (const l of kept) {
      const b = boardLabelBox(l, measure(l.text, l.size))
      for (const h of heads)
        expect(intersects(b, { x: h.x * 2, y: h.y * 2, w: h.w * 2, h: h.h * 2 })).toBe(false)
    }
    // Far from the board (another column): every row is written.
    const away = headObstacles([{ ...walker, x: 2 * TILE }])
    expect(drawBoardText(ctx as never, model, v, away)).toHaveLength(3)
  })

  it('bubbles of characters seated below the board never cover it (hard obstacle)', () => {
    const v = { scale: 2, dpr: 1, left: 0, top: 0, width: 960, height: 544 }
    const north = allSeats().filter(
      (s) => s.facing === 'down' && s.tile.x * TILE >= 160 && s.tile.x * TILE < 320
    )
    expect(north.length).toBeGreaterThan(0)
    const requests = north.map((s, i) => ({
      key: `b${i}`,
      kind: 'tool' as const,
      text: 'Edit src/renderer/engine/board.ts',
      x: s.tile.x * TILE,
      y: s.tile.y * TILE,
      pose: 'sitDown' as const,
      isMain: true
    }))
    const bubbles = layoutBubbles(requests, [boardBox(v)], v, (t) => measure(t, 12))
    expect(bubbles.length).toBeGreaterThan(0)
    for (const b of bubbles) expect(intersects(b, boardBox(v))).toBe(false)
  })
})

describe('main side: one row per project root, paused carried (AC3, AC4)', () => {
  let root = ''
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true })
    root = ''
  })

  const logger: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined
  }

  it('two sessions in one project (same dir and subfolders) → one row; order = first seen', async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'tenx-us002-')))
    const alpha = join(root, 'alpha')
    const beta = join(root, 'beta')
    for (const dir of [alpha, beta]) mkdirSync(join(dir, '.10x'), { recursive: true })
    mkdirSync(join(alpha, 'src'), { recursive: true })
    writeFileSync(
      join(alpha, '.10x', 'state.json'),
      JSON.stringify({
        active_epic: 'maintenance',
        phase: '4',
        active_story: 'M-003',
        paused: { epic: 'tenx-board', phase: '5', story: 'US-002' }
      })
    )
    writeFileSync(
      join(beta, '.10x', 'state.json'),
      JSON.stringify({ active_epic: 'other', phase: '2', active_story: null, paused: null })
    )
    const registry = createSessionCwdRegistry()
    registry.note('s1', beta)
    registry.note('s2', alpha)
    registry.note('s3', alpha)
    registry.note('s4', join(alpha, 'src'))
    const service = createTenxBoardService({ projects: () => registry.projects(), logger })
    try {
      service.setVisible(true)
      await service.refreshNow()
      const projects = service.board()?.projects ?? []
      expect(projects.map((p) => p.project)).toEqual(['beta', 'alpha'])
      expect(projects[1]).toMatchObject({
        epic: 'maintenance',
        story: 'M-003',
        paused: { epic: 'tenx-board', phaseLabel: 'P5 verify', story: 'US-002' }
      })
      expect(projects[0].paused).toBeUndefined()
      const [, row] = boardModel(service.board())!.rows
      expect(boardRowText(row, 2)).toBe('alpha · maint ⏸ tenx-board · P4 build · M-003')
    } finally {
      service.stop()
    }
  })
})

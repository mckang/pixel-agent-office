// tenx-board US-003 T2: click the whiteboard → board detail. hitBoard (board rect, only with rows,
// at every view through cssToWorld), the selection's board kind (existing agent callers unchanged),
// the keyboard "10x board" entry, the board detail model (heading, paused in full, active story,
// unavailable / unknown notes, caps, control characters) and its markup rendered with
// react-dom/server (text nodes only: markup in story text is escaped), close rules, and the
// US-002 QA F1 row cap at zoomed views.
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { OfficeState, TenxBoard, TenxProject } from '../../src/shared/types'
import { boardModel, boardRowCap, boardMinFont } from '../../src/renderer/engine/board'
import { hitBoard, hitTest } from '../../src/renderer/engine/hit'
import { WHITEBOARD_RECT } from '../../src/renderer/engine/layout'
import { createWorld, reconcile } from '../../src/renderer/engine/sim'
import { WHITEBOARD_ROWS_H } from '../../src/renderer/engine/sprites'
import { cssToWorld, fitViewport } from '../../src/renderer/engine/viewport'
import { BoardDetailView } from '../../src/renderer/ui/BoardDetailView'
import {
  BOARD_DETAIL_CAPS,
  BOARD_DETAIL_MAX_STORIES,
  boardDetailModel
} from '../../src/renderer/ui/boardDetailModel'
import {
  BOARD_TARGET_LABEL,
  hasBoardTarget,
  sameTarget
} from '../../src/renderer/ui/characterTargets'
import {
  agentSelection,
  BOARD_SELECTION,
  createSelectionStore,
  isBoardSelection,
  outlinedKeys
} from '../../src/renderer/ui/selection'

function project(over: Partial<TenxProject> = {}): TenxProject {
  return {
    key: 'p1',
    project: 'pixel',
    status: 'ok',
    epic: 'tenx-board',
    phase: '4',
    phaseLabel: 'P4 build',
    story: 'US-003',
    ...over
  }
}
const board = (...projects: TenxProject[]): TenxBoard => ({ projects })
const withTenx = (tenx?: TenxBoard): OfficeState => ({
  sessions: {},
  updatedAt: 1,
  ...(tenx && { tenx })
})
const STORIES = [
  { id: 'US-001', title: 'Whiteboard shows the phase', status: 'done' },
  { id: 'US-002', title: 'Several projects', status: 'done' },
  { id: 'US-003', title: 'Board detail', status: 'in-progress' }
]

const render = (tenx: TenxBoard): string => {
  const model = boardDetailModel(withTenx(tenx))
  if (!model) throw new Error('no model')
  return renderToStaticMarkup(createElement(BoardDetailView, { model, onClose: () => undefined }))
}

describe('hitBoard', () => {
  const rows = { rows: [1] }
  const r = WHITEBOARD_RECT

  it('hits the board rect only while it has rows', () => {
    expect(hitBoard(r.x, r.y, rows)).toBe(true)
    expect(hitBoard(r.x + r.w - 1, r.y + r.h - 1, rows)).toBe(true)
    expect(hitBoard(r.x + r.w / 2, r.y + r.h / 2, rows)).toBe(true)
    expect(hitBoard(r.x - 1, r.y, rows)).toBe(false)
    expect(hitBoard(r.x + r.w, r.y, rows)).toBe(false)
    expect(hitBoard(r.x, r.y - 1, rows)).toBe(false)
    expect(hitBoard(r.x, r.y + r.h, rows)).toBe(false)
    expect(hitBoard(r.x + 4, r.y + 4, undefined)).toBe(false)
    expect(hitBoard(r.x + 4, r.y + 4, { rows: [] })).toBe(false)
    expect(hitBoard(Number.NaN, r.y + 4, rows)).toBe(false)
    expect(hitBoard(r.x + 4, Number.POSITIVE_INFINITY, rows)).toBe(false)
  })

  it('a board model from a snapshot is clickable; no projects → not', () => {
    expect(hitBoard(r.x + 8, r.y + 8, boardModel(board(project())))).toBe(true)
    expect(hitBoard(r.x + 8, r.y + 8, boardModel(board()))).toBe(false)
    expect(hitBoard(r.x + 8, r.y + 8, boardModel(undefined))).toBe(false)
  })

  for (const dpr of [1, 1.25, 1.5, 2, 2.5, 3]) {
    for (const [w, h] of [
      [496, 292],
      [1000, 640],
      [1440, 900]
    ]) {
      it(`CSS points over the board centre and corners hit it at ${w}×${h} DPR ${dpr}`, () => {
        const fit = fitViewport(w, h, dpr)
        const at = { scale: fit.scale, left: fit.left, top: fit.top, dpr }
        // The centre of the world pixel on screen (left / top are CSS px).
        const css = (wx: number, wy: number): [number, number] => [
          fit.left + ((wx + 0.5) * fit.scale) / dpr,
          fit.top + ((wy + 0.5) * fit.scale) / dpr
        ]
        for (const [wx, wy, inside] of [
          [r.x + r.w / 2, r.y + r.h / 2, true],
          [r.x, r.y, true],
          [r.x + r.w - 1, r.y + r.h - 1, true],
          [r.x - 1, r.y + 5, false],
          [r.x + 5, r.y + r.h, false]
        ] as const) {
          const [cx, cy] = css(wx, wy)
          const world = cssToWorld(at, cx, cy)
          expect(world).toBeDefined()
          expect(hitBoard(world!.x, world!.y, { rows: [1] })).toBe(inside)
        }
      })
    }
  }

  it('characters are tested first: none overlaps the board in an empty office', () => {
    const world = createWorld()
    reconcile(world, withTenx(board(project())))
    expect(hitTest(world, r.x + 8, r.y + 8)).toBeUndefined()
  })
})

describe('selection kinds', () => {
  it('selects the board, compares kinds, clears; the board is never outlined', () => {
    const store = createSelectionStore()
    const listener = vi.fn()
    store.subscribe(listener)
    store.select(BOARD_SELECTION)
    expect(store.get().selected).toEqual({ kind: 'board' })
    expect(isBoardSelection(store.get().selected)).toBe(true)
    expect(agentSelection(store.get().selected)).toBeNull()
    store.select({ kind: 'board' })
    expect(listener).toHaveBeenCalledTimes(1)
    expect(outlinedKeys(store.get()).size).toBe(0)
    store.focus(BOARD_SELECTION)
    expect(outlinedKeys(store.get()).size).toBe(0)
    store.select({ sessionId: 's', agentId: 'main' })
    expect(store.get().selected).toEqual({ sessionId: 's', agentId: 'main' })
    expect(outlinedKeys(store.get())).toEqual(new Set(['s/main']))
    store.select(BOARD_SELECTION)
    expect(listener).toHaveBeenCalledTimes(4)
    store.clear()
    expect(store.get().selected).toBeNull()
  })

  it('agent selections keep their old shape; an explicit agent kind is accepted', () => {
    const store = createSelectionStore()
    store.select({ kind: 'agent', sessionId: 's', agentId: 'a' })
    expect(store.get().selected).toEqual({ sessionId: 's', agentId: 'a' })
    expect(agentSelection(store.get().selected)).toEqual({ sessionId: 's', agentId: 'a' })
    store.selectSession('x')
    expect(store.get().selected).toEqual({ sessionId: 'x', agentId: 'main' })
  })

  it('ignores unknown kinds and malformed values', () => {
    const store = createSelectionStore()
    for (const bad of [
      { kind: 'desk' },
      { kind: 'agent' },
      { kind: 'agent', sessionId: '', agentId: 'a' },
      'board',
      42
    ]) {
      store.select(bad as never)
      expect(store.get().selected).toBeNull()
    }
  })

  it('sameTarget distinguishes the board from characters', () => {
    expect(sameTarget(BOARD_SELECTION, { kind: 'board' })).toBe(true)
    expect(sameTarget(BOARD_SELECTION, { sessionId: 's', agentId: 'main' })).toBe(false)
    expect(sameTarget({ sessionId: 's', agentId: 'main' }, BOARD_SELECTION)).toBe(false)
    expect(
      sameTarget({ sessionId: 's', agentId: 'main' }, { sessionId: 's', agentId: 'main' })
    ).toBe(true)
  })
})

describe('keyboard board entry', () => {
  it('is present only while the board has projects', () => {
    expect(BOARD_TARGET_LABEL).toBe('10x board')
    expect(hasBoardTarget(undefined)).toBe(false)
    expect(hasBoardTarget(withTenx())).toBe(false)
    expect(hasBoardTarget(withTenx(board()))).toBe(false)
    expect(hasBoardTarget(withTenx(board(project())))).toBe(true)
  })
})

describe('board detail model', () => {
  it('no board / no projects → undefined (the panel closes)', () => {
    expect(boardDetailModel(undefined)).toBeUndefined()
    expect(boardDetailModel(withTenx())).toBeUndefined()
    expect(boardDetailModel(withTenx(board()))).toBeUndefined()
  })

  it('heading, active story, stories with the active one marked, first-seen order', () => {
    const model = boardDetailModel(
      withTenx(
        board(
          project({ stories: STORIES, activeStory: 'US-003' }),
          project({ key: 'p2', project: 'beta', epic: 'auth', phaseLabel: 'P2 design', story: '—' })
        )
      )
    )!
    expect(model.projects.map((p) => p.heading)).toEqual([
      'pixel — tenx-board · P4 build',
      'beta — auth · P2 design'
    ])
    const [a, b] = model.projects
    expect(a.story).toBe('US-003')
    expect(a.stories!.map((s) => [s.id, s.active])).toEqual([
      ['US-001', false],
      ['US-002', false],
      ['US-003', true]
    ])
    expect(b.stories).toBeUndefined()
    expect(a.unknown).toBe(false)
  })

  it('activeStory absent → the state.json story is highlighted; none → nothing', () => {
    const one = boardDetailModel(withTenx(board(project({ stories: STORIES }))))!
    expect(one.projects[0].stories!.filter((s) => s.active).map((s) => s.id)).toEqual(['US-003'])
    const none = boardDetailModel(
      withTenx(board(project({ story: '—', stories: [{ id: '—', title: 'x', status: 'y' }] })))
    )!
    expect(none.projects[0].stories!.some((s) => s.active)).toBe(false)
  })

  it('paused epic shown in full (US-002 F2)', () => {
    const model = boardDetailModel(
      withTenx(
        board(
          project({
            epic: 'maintenance',
            phaseLabel: 'P4 build',
            story: 'US-007',
            paused: { epic: 'tenx-board', phaseLabel: 'P5 verify', story: 'US-003' }
          })
        )
      )
    )!
    expect(model.projects[0].heading).toBe('pixel — maintenance · P4 build')
    expect(model.projects[0].paused).toBe('maintenance active, paused: tenx-board P5 verify US-003')
  })

  it('unknown status is flagged; empty story list is kept (not "unavailable")', () => {
    const model = boardDetailModel(
      withTenx(
        board(
          project({ status: 'unknown', epic: '—', phase: '?', phaseLabel: '?', story: '—' }),
          project({ key: 'p2', stories: [] })
        )
      )
    )!
    expect(model.projects[0].unknown).toBe(true)
    expect(model.projects[0].heading).toBe('pixel — — · ?')
    expect(model.projects[1].stories).toEqual([])
  })

  it('caps lengths, removes control characters, caps the row count', () => {
    const long = 'x'.repeat(500)
    const model = boardDetailModel(
      withTenx(
        board(
          project({
            project: long,
            epic: long,
            story: long,
            stories: Array.from({ length: 60 }, (_, i) => ({
              id: `US-${i}\u0007\u001b[31m`,
              title: `${long}‮`,
              status: `${long}\r\n`
            }))
          })
        )
      )
    )!
    const p = model.projects[0]
    expect(p.project.length).toBe(BOARD_DETAIL_CAPS.project)
    expect(p.epic.length).toBe(BOARD_DETAIL_CAPS.epic)
    expect(p.story.length).toBe(BOARD_DETAIL_CAPS.story)
    expect(p.stories!.length).toBe(BOARD_DETAIL_MAX_STORIES)
    for (const s of p.stories!) {
      // eslint-disable-next-line no-control-regex
      expect(`${s.id}${s.title}${s.status}`).not.toMatch(/[\u0000-\u001f\u007f‮]/)
      expect(s.title.length).toBeLessThanOrEqual(BOARD_DETAIL_CAPS.title)
      expect(s.status.length).toBeLessThanOrEqual(BOARD_DETAIL_CAPS.status)
    }
    expect(new Set(p.stories!.map((s) => s.key)).size).toBe(BOARD_DETAIL_MAX_STORIES)
  })

  it('wrong-typed rows from a corrupt snapshot never throw', () => {
    const bad = project({
      stories: [null, { id: 3, title: {}, status: [] }] as unknown as TenxProject['stories']
    })
    const model = boardDetailModel(withTenx(board(bad)))!
    expect(model.projects[0].stories!.map((s) => [s.id, s.title, s.status])).toEqual([
      ['—', '—', '—'],
      ['—', '—', '—']
    ])
  })
})

describe('board detail markup (react-dom/server)', () => {
  it('lists each project with the active story marked by a marker and aria-current', () => {
    const html = render(board(project({ stories: STORIES, activeStory: 'US-003' })))
    expect(html).toContain('data-testid="board-detail"')
    expect(html).toContain('pixel — tenx-board · P4 build')
    expect(html).toMatch(
      /<tr class="board-story-active" aria-current="true" data-story-id="US-003"/
    )
    expect(html.match(/aria-current/g)).toHaveLength(1)
    expect(html).toContain('▶')
    expect(html).toContain('Board detail')
    expect(html).toContain('in-progress')
    expect(html).not.toContain('Story board unavailable')
  })

  it('shows "Story board unavailable" and the unknown note', () => {
    const html = render(
      board(
        project(),
        project({ key: 'p2', project: 'gone', status: 'unknown', epic: '—', phaseLabel: '?' })
      )
    )
    expect(html.match(/Story board unavailable\./g)).toHaveLength(2)
    expect(html).toContain('data-field="unknown"')
    expect(html).toContain('data-status="unknown"')
  })

  it('renders markup in story / project text as text (no HTML injection)', () => {
    const evil = '<img src=x onerror="alert(1)">'
    const html = render(
      board(
        project({
          project: '<script>alert(1)</script>',
          epic: '<b>e</b>',
          stories: [{ id: 'US-1<i>', title: evil, status: '<a href="javascript:x">s</a>' }],
          activeStory: 'US-1<i>',
          paused: { epic: '<svg onload=1>', phaseLabel: 'P4 build', story: 'US-9' }
        })
      )
    )
    expect(html).not.toMatch(/<img|<script|<svg|<b>|<a /)
    expect(html).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).toContain('&lt;svg onload=1&gt;')
  })

  it('compact and side classes follow the props; close button is labelled', () => {
    const model = boardDetailModel(withTenx(board(project())))!
    const html = renderToStaticMarkup(
      createElement(BoardDetailView, {
        model,
        onClose: () => undefined,
        compact: true,
        side: 'left'
      })
    )
    expect(html).toMatch(/class="detail-panel detail-board detail-panel-left detail-panel-compact"/)
    expect(html).toContain('aria-label="Close details"')
  })
})

describe('US-002 QA F1: row cap at zoomed views', () => {
  it('drops to one row where two would be below the floor; integer dprs unchanged', () => {
    expect(boardRowCap({ scale: 1, dpr: 1.25 })).toBe(1)
    expect(boardRowCap({ scale: 1, dpr: 1.5 })).toBe(1)
    expect(boardRowCap({ scale: 2, dpr: 2.5 })).toBe(1)
    expect(boardRowCap({ scale: 1, dpr: 1 })).toBe(2)
    expect(boardRowCap({ scale: 2, dpr: 1 })).toBe(3)
    expect(boardRowCap({ scale: 2, dpr: 2 })).toBe(2)
    expect(boardRowCap({ scale: 3, dpr: 2 })).toBe(3)
    for (const v of [
      { scale: 1, dpr: 1.25 },
      { scale: 1, dpr: 1.5 },
      { scale: 2, dpr: 2.5 },
      { scale: 3, dpr: 2.5 }
    ]) {
      expect((WHITEBOARD_ROWS_H * v.scale) / boardRowCap(v)).toBeGreaterThanOrEqual(boardMinFont(v))
    }
  })

  it('one row: a single project is shown, 2+ projects become "+N"', () => {
    expect(boardModel(board(project()), 1)!.rows.map((r) => r.kind)).toEqual(['build'])
    const two = boardModel(board(project(), project({ key: 'p2' })), 1)!
    expect(two.rows).toEqual([{ kind: 'more', more: 2 }])
  })
})

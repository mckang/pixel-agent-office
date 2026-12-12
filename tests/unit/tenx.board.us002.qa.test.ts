// QA (tenx-board US-002, STORY): independent checks beyond the SDE's tests.
// - Approval cue is never covered: a waiting walker swept over every position below the board, every
//   standing pose and both marker frames, at every reachable view and 1–3 rows: no written row's
//   text box touches the actual `!` marker box (markerPosition / MARKER_WIDTH / MARKER_HEIGHT), and
//   a row comes back once the walker has left.
// - Idle: the same snapshot and view give the same model / signatures (no redraw while idle); the
//   row cap change on a view change is the only thing that changes them.
// - Extremes: empty / whitespace names, a huge `+N`, 1 000-char fields stay inside the writing area.
// - Page zoom (appMenu zoomIn/zoomOut, fractional dpr): rows must not overlap (finding F1, fixed in US-003: cap 1).
import { describe, expect, it } from 'vitest'
import type { TenxBoard, TenxProject } from '../../src/shared/types'
import {
  BOARD_TEXT_WIDTH,
  boardBox,
  boardKindsSignature,
  boardLabelBox,
  boardMinFont,
  boardModel,
  boardRowCap,
  boardTextSignature,
  layoutBoardText,
  type BoardLabel
} from '../../src/renderer/engine/board'
import { headObstacles, type Box } from '../../src/renderer/engine/bubbles'
import { markerPosition, MARKER_HEIGHT, MARKER_WIDTH } from '../../src/renderer/engine/cues'
import { drawBoardText, fontSize } from '../../src/renderer/engine/render/overlay'
import {
  WHITEBOARD_ROWS_H,
  WHITEBOARD_ROWS_Y,
  WHITEBOARD_TEXT_X
} from '../../src/renderer/engine/sprites'

const project = (over: Partial<TenxProject> = {}): TenxProject => ({
  key: 'p',
  project: 'pixel',
  status: 'ok',
  epic: 'tenx-board',
  phase: '4',
  phaseLabel: 'P4 build',
  story: 'US-002',
  ...over
})
const board = (...projects: TenxProject[]): TenxBoard => ({ projects })
const many = (n: number): TenxProject[] =>
  Array.from({ length: n }, (_, i) => project({ key: `k${i}`, project: `proj-${i}` }))

const measure = (text: string, size: number): number =>
  Array.from(text).reduce(
    (w, ch) => w + (/[⺀-￿]|\p{Extended_Pictographic}/u.test(ch) ? 1 : 0.6) * size,
    0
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
const intersects = (a: Box, b: Box): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

const VIEWS = [
  ...[1, 2, 3].map((scale) => ({ scale, dpr: 1 })),
  ...[2, 3, 4].map((scale) => ({ scale, dpr: 2 }))
].map((v) => ({ ...v, left: 5, top: 3, width: 480 * v.scale, height: 272 * v.scale }))

describe('QA: an approval cue below the board is never covered by board text', () => {
  it('sweep: every walker position / pose / marker frame, every view, 1–3 rows', () => {
    let skipped = 0
    const covered: string[] = []
    for (const v of VIEWS) {
      const o = { x: Math.round(v.left * v.dpr), y: Math.round(v.top * v.dpr) }
      for (const n of [1, 2, 3]) {
        const model = boardModel(board(...many(n)), boardRowCap(v))
        for (const pose of ['standDown', 'standUp', 'standSide'] as const) {
          for (let x = 150; x <= 310; x += 1) {
            for (let y = 24; y <= 48; y += 1) {
              const walker = {
                key: 'w',
                x,
                y,
                pose,
                state: 'walking',
                present: true,
                raisedHand: false,
                attention: 'waiting'
              }
              const labels = drawBoardText(ctx as never, model, v, headObstacles([walker]))
              if (labels.length < (model?.rows.length ?? 0)) skipped++
              for (const frame of [0, 1]) {
                const m = markerPosition(walker, frame)
                const marker = {
                  x: o.x + m.x * v.scale,
                  y: o.y + m.y * v.scale,
                  w: MARKER_WIDTH * v.scale,
                  h: MARKER_HEIGHT * v.scale
                }
                for (const l of labels) {
                  const box = boardLabelBox(l, measure(l.text, l.size))
                  if (intersects(box, marker))
                    covered.push(
                      `${v.dpr}x${v.scale} n${n} ${pose} (${x},${y}) f${frame} "${l.text}"`
                    )
                }
              }
            }
          }
        }
      }
    }
    expect(covered.slice(0, 5)).toEqual([])
    // The sweep really exercises the skip path.
    expect(skipped).toBeGreaterThan(0)
  }, 60_000)

  it('the skipped row returns as soon as the walker has passed (pure: same inputs, all rows)', () => {
    const v = VIEWS[1]
    const model = boardModel(board(...many(3)), boardRowCap(v))
    const at = (x: number): BoardLabel[] =>
      drawBoardText(
        ctx as never,
        model,
        v,
        headObstacles([
          {
            key: 'w',
            x,
            y: 32,
            pose: 'standDown',
            state: 'walking',
            present: true,
            raisedHand: false,
            attention: 'waiting'
          }
        ])
      )
    expect(at(190).length).toBeLessThan(3)
    expect(at(40)).toHaveLength(3)
    expect(drawBoardText(ctx as never, model, v, [])).toEqual(at(40))
  })

  it('a non-waiting walker under the board does not hide any row', () => {
    const v = VIEWS[1]
    const model = boardModel(board(...many(3)), boardRowCap(v))
    const heads = headObstacles([
      {
        key: 'w',
        x: 190,
        y: 32,
        pose: 'standDown',
        state: 'walking',
        present: true,
        raisedHand: false,
        attention: null
      }
    ])
    expect(drawBoardText(ctx as never, model, v, heads)).toHaveLength(3)
  })
})

describe('QA: idle board is stable (no redraw without a change)', () => {
  it('same snapshot + same view → identical model, kinds and text signatures', () => {
    const tenx = board(...many(5))
    for (const v of VIEWS) {
      const a = boardModel(structuredClone(tenx), boardRowCap(v))
      const b = boardModel(structuredClone(tenx), boardRowCap(v))
      expect(boardKindsSignature(a)).toBe(boardKindsSignature(b))
      expect(boardTextSignature(a)).toBe(boardTextSignature(b))
      expect(layoutBoardText(a, v, fontSize(v), measure)).toEqual(
        layoutBoardText(b, v, fontSize(v), measure)
      )
    }
  })

  it('the cap only changes the model when the view crosses a cap boundary', () => {
    const tenx = board(...many(3))
    const s1 = boardTextSignature(boardModel(tenx, boardRowCap({ scale: 1, dpr: 1 })))
    const s2 = boardTextSignature(boardModel(tenx, boardRowCap({ scale: 2, dpr: 1 })))
    const s3 = boardTextSignature(boardModel(tenx, boardRowCap({ scale: 3, dpr: 1 })))
    expect(s1).not.toBe(s2)
    expect(s2).toBe(s3)
  })
})

describe('QA: extreme row contents stay inside the writing area', () => {
  const cases: [string, TenxProject[]][] = [
    ['empty names', [project({ project: '', epic: '', story: '', phaseLabel: '' })]],
    ['whitespace names', [project({ project: '   ', epic: '\t', story: ' ' })]],
    ['1000-char fields', [project({ project: 'p'.repeat(1000), epic: 'e'.repeat(1000) })]],
    [
      'paused 1000-char epic',
      [
        project({
          project: 'q'.repeat(1000),
          paused: { epic: 'z'.repeat(1000), phaseLabel: 'P5 verify', story: 'US-1' }
        })
      ]
    ],
    ['unknown long', [project({ project: 'u'.repeat(500), status: 'unknown' })]],
    ['huge +N', many(1002)]
  ]
  for (const [name, projects] of cases) {
    it(name, () => {
      for (const v of VIEWS) {
        const model = boardModel(board(...projects), boardRowCap(v))
        const labels = layoutBoardText(model, v, fontSize(v), measure)
        const b = boardBox(v)
        const right = b.x + (WHITEBOARD_TEXT_X + BOARD_TEXT_WIDTH) * v.scale
        expect(labels.length, `${name} ${v.dpr}x${v.scale}`).toBe(model!.rows.length)
        for (const l of labels) {
          expect(l.text.length).toBeGreaterThan(0)
          expect(l.x + measure(l.text, l.size), `${name} ${v.dpr}x${v.scale}`).toBeLessThanOrEqual(
            right + 1e-9
          )
          expect(l.size).toBeGreaterThanOrEqual(boardMinFont(v))
        }
        if (name === 'huge +N')
          expect(labels.at(-1)!.text).toBe(`+${1002 - (model!.rows.length - 1)}`)
      }
    })
  }
})

describe('QA: page zoom (View > Zoom In/Out → fractional dpr)', () => {
  // appMenu.ts exposes zoomIn / zoomOut; characters-qa already treats DPR 1.5 as a supported
  // view. At dpr 1.25 / 1.5 scale 1 and dpr 2.5 scale 2 the clamped cap (2) gives rows shorter
  // than the 8 CSS px floor, so the two rows overlapped and left the 17 px writing area. Fixed in
  // US-003: the cap drops to 1 row there.
  const ZOOMED = [
    { scale: 1, dpr: 1.25 },
    { scale: 1, dpr: 1.5 },
    { scale: 2, dpr: 2.5 }
  ].map((v) => ({ ...v, left: 0, top: 0 }))

  it('rows never overlap and stay in the writing area at zoomed views', () => {
    for (const v of ZOOMED) {
      const model = boardModel(board(...many(3)), boardRowCap(v))
      const labels = layoutBoardText(model, v, fontSize(v), measure)
      const top = boardBox(v).y + WHITEBOARD_ROWS_Y * v.scale
      const bottom = top + WHITEBOARD_ROWS_H * v.scale
      for (const [i, l] of labels.entries()) {
        expect(l.y - l.size / 2).toBeGreaterThanOrEqual(top - 0.5)
        expect(l.y + l.size / 2).toBeLessThanOrEqual(bottom + 0.5)
        if (i > 0)
          expect(labels[i - 1].y + labels[i - 1].size / 2).toBeLessThanOrEqual(
            l.y - l.size / 2 + 0.5
          )
      }
    }
  })
})

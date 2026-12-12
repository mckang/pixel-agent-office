// The 10x whiteboard (tenx-board US-001, design §3). Pure: no DOM.
// The board itself is furniture painted into the room (blank). When the snapshot carries a 10x
// board (`OfficeState.tenx`), the world renderer draws the board sprite again with one coloured
// phase chip per row (lit like the wall), and the overlay writes the row texts on it (never
// tinted). The sprite is memoised per row-kind list, so the world item only changes when a row
// appears / disappears or changes phase group: an idle board causes no redraw.
// US-002: several projects (first-seen order from main), a paused epic (`maint ⏸ <epic>`), a row
// cap that depends on the view (rows are never written below `boardMinFont`) and text forms
// that shorten before they truncate; a row whose text would cover an approval cue is skipped.
import type { TenxBoard, TenxProject } from '../../shared/types'
import type { AmbientFeature } from './ambientFailure'
import type { Box } from './bubbles'
import { WHITEBOARD_RECT } from './layout'
import {
  WHITEBOARD_ROWS_H,
  WHITEBOARD_TEXT_X,
  WHITEBOARD_W,
  whiteboard,
  whiteboardRow,
  type Sprite
} from './sprites'
import { ELLIPSIS, sanitizeLabel, truncateToWidth } from './text'

/** Rows the board holds (wall height); more projects → `BOARD_ROW_CAP − 1` rows + a `+N` row. */
export const BOARD_ROW_CAP = 3

/**
 * Legibility floor of the board text, CSS px (× dpr device px): the smallest monospace size
 * whose glyphs stay distinct. A row is never written smaller; a view whose rows would be shorter
 * shows fewer rows (`boardRowCap`) instead.
 */
export const BOARD_MIN_FONT_CSS = 8

/** Smallest board font in device px for `view`. */
export function boardMinFont(view: { dpr: number }): number {
  const dpr = Number.isFinite(view.dpr) && view.dpr > 0 ? view.dpr : 1
  return Math.round(BOARD_MIN_FONT_CSS * dpr)
}

/**
 * Row cap for `view`: as many rows as fit the writing area at the legibility floor, between 1
 * and `BOARD_ROW_CAP`. dpr 1: scale 1 → 2, scale ≥ 2 → 3; dpr 2: scale 2 (the smallest window)
 * → 2, scale ≥ 3 → 3. Zoomed (fractional dpr, US-002 QA F1): dpr 1.25 / 1.5 at scale 1 and
 * dpr 2.5 at scale 2 fit only one row (the project, or `+N` for 2+), so rows never overlap or
 * leave the writing area. Without a view (before the first layout): the cap.
 */
export function boardRowCap(view?: { scale: number; dpr: number }): number {
  if (!view) return BOARD_ROW_CAP
  const scale = Number.isFinite(view.scale) && view.scale > 0 ? view.scale : 1
  const fit = Math.floor((WHITEBOARD_ROWS_H * scale) / boardMinFont(view))
  return Math.min(BOARD_ROW_CAP, Math.max(1, fit))
}

/** Phase group shown by a row's chip colour; `more` is the `+N` row (no chip). */
export type BoardRowKind = 'design' | 'build' | 'verify' | 'deliver' | 'unknown' | 'more'

/** Chip palette keys (sprites.ts PALETTE): blue, orange, purple, green, grey. */
export const CHIP_KEYS: Readonly<Record<Exclude<BoardRowKind, 'more'>, string>> = {
  design: 'b',
  build: 'P',
  verify: 'U',
  deliver: 'L',
  unknown: 'h'
}

export interface BoardRow {
  kind: BoardRowKind
  /** Undefined for the `+N` row. */
  project?: TenxProject
  /** Hidden projects (the `+N` row only). */
  more?: number
}

export interface BoardModel {
  rows: BoardRow[]
}

/** Phase group of a phase code (design P0–P3, build P4, verify P5 / integration, deliver P6 / closing). */
export function phaseKind(phase: string, status: TenxProject['status'] = 'ok'): BoardRowKind {
  if (status !== 'ok') return 'unknown'
  switch (phase) {
    case '0':
    case '1':
    case '2':
    case '3':
      return 'design'
    case '4':
      return 'build'
    case '5':
    case 'integration':
      return 'verify'
    case '6':
    case 'closing':
      return 'deliver'
    default:
      return 'unknown'
  }
}

/** Projects main counted but did not send (`TenxBoard.more`, security TX-EPIC-L1); 0 if invalid. */
export function unsentProjects(tenx: Pick<TenxBoard, 'more'> | undefined): number {
  const more = tenx?.more
  return typeof more === 'number' && Number.isInteger(more) && more > 0 ? more : 0
}

/**
 * The rows for `tenx`: every project up to the cap, else the first `cap − 1` and a `+N` row.
 * N counts the projects main did not send (`more`) too, so it is always the true remainder.
 * Undefined (no rows: the blank board) when there is no 10x project.
 */
export function boardModel(
  tenx: TenxBoard | undefined,
  cap = BOARD_ROW_CAP
): BoardModel | undefined {
  const projects = Array.isArray(tenx?.projects) ? tenx.projects : []
  if (projects.length === 0) return undefined
  const total = projects.length + unsentProjects(tenx)
  const shown = total > cap ? projects.slice(0, Math.max(0, cap - 1)) : projects
  const rows: BoardRow[] = shown.map((project) => ({
    kind: phaseKind(String(project.phase), project.status),
    project
  }))
  if (shown.length < total) rows.push({ kind: 'more', more: total - shown.length })
  return { rows }
}

/** What the world item draws: the row kinds (same signature → same sprite). */
export function boardKindsSignature(model: BoardModel | undefined): string {
  return model ? model.rows.map((r) => r.kind).join(',') : ''
}

const spriteCache = new Map<string, Sprite>()

/** The board sprite with chips for `model` (memoised per kind list; undefined → no item). */
export function boardSprite(model: BoardModel | undefined): Sprite | undefined {
  if (!model || model.rows.length === 0) return undefined
  const key = boardKindsSignature(model)
  let image = spriteCache.get(key)
  if (!image) {
    image = whiteboard(model.rows.map((r) => (r.kind === 'more' ? undefined : CHIP_KEYS[r.kind])))
    spriteCache.set(key, image)
  }
  return image
}

/** Marks the paused epic on a row whose project runs a maintenance story (US-002 AC3). */
export const PAUSED_MARK = '⏸'

/** Separator between the fields of a row. */
const SEP = ' · '

/**
 * Text forms of a row, longest first; the overlay writes the first one that fits at a legible
 * size. The last form is `[head, tail]`: when even that does not fit, `head` (the project) is
 * truncated and `tail` (phase / maintenance mark) kept.
 * - ok: `project · epic · phase · story`, `project · epic · phase`, `project phase`
 * - paused: `project · maint ⏸ epic · phase · story`, `project · maint ⏸ epic · phase`,
 *   `project · maint ⏸ epic`, `project maint ⏸`
 * - unknown: `project ?`; `+N`: `+N`.
 */
export interface BoardRowForms {
  forms: string[]
  head: string
  tail: string
}

export function boardRowForms(row: BoardRow): BoardRowForms {
  if (row.kind === 'more') {
    const text = `+${row.more ?? 0}`
    return { forms: [text], head: text, tail: '' }
  }
  const p = row.project
  if (!p) return { forms: [''], head: '', tail: '' }
  const project = sanitizeLabel(p.project) || '?'
  if (p.status !== 'ok') return { forms: [`${project} ?`], head: project, tail: ' ?' }
  const phase = sanitizeLabel(p.phaseLabel) || '?'
  const story = sanitizeLabel(p.story) || '—'
  if (p.paused) {
    const paused = `maint ${PAUSED_MARK} ${sanitizeLabel(p.paused.epic) || '—'}`
    const tail = ` maint ${PAUSED_MARK}`
    return {
      forms: [
        [project, paused, phase, story].join(SEP),
        [project, paused, phase].join(SEP),
        [project, paused].join(SEP),
        project + tail
      ],
      head: project,
      tail
    }
  }
  const epic = sanitizeLabel(p.epic) || '—'
  return {
    forms: [
      [project, epic, phase, story].join(SEP),
      [project, epic, phase].join(SEP),
      `${project} ${phase}`
    ],
    head: project,
    tail: ` ${phase}`
  }
}

/**
 * Preferred text of a row at `scale`: the longest form from scale 2, the shortest at scale 1
 * (what fits is decided by `layoutBoardText`).
 */
export function boardRowText(row: BoardRow, scale: number): string {
  const { forms } = boardRowForms(row)
  return scale < 2 ? forms[forms.length - 1] : forms[0]
}

/** Overlay content of the board (part of the overlay signature). */
export function boardTextSignature(model: BoardModel | undefined): string {
  if (!model) return ''
  return model.rows
    .map((r) =>
      r.kind === 'more'
        ? `+${r.more}`
        : [
            r.kind,
            r.project?.project,
            r.project?.status,
            r.project?.epic,
            r.project?.phaseLabel,
            r.project?.story,
            r.project?.paused?.epic ?? ''
          ].join('\u0000')
    )
    .join('\u0001')
}

export interface BoardTextView {
  scale: number
  left: number
  top: number
  dpr: number
}

export interface BoardLabel {
  text: string
  /** Text origin (left, middle baseline), device px. */
  x: number
  y: number
  /** Font size, device px. */
  size: number
}

const origin = (view: BoardTextView): { x: number; y: number } => ({
  x: Math.round(view.left * view.dpr),
  y: Math.round(view.top * view.dpr)
})

/** The board's box in device px (overlay coordinates): a hard obstacle for bubbles. */
export function boardBox(view: BoardTextView): Box {
  const o = origin(view)
  const r = WHITEBOARD_RECT
  return {
    x: o.x + r.x * view.scale,
    y: o.y + r.y * view.scale,
    w: r.w * view.scale,
    h: r.h * view.scale
  }
}

/**
 * World-px boxes (character heads with their approval cues) in device px: what the board text
 * keeps clear of (a cue drawn under overlay text would be hidden by it).
 */
export function boardAvoidBoxes(boxes: readonly Box[], view: BoardTextView): Box[] {
  const o = origin(view)
  return boxes.map((b) => ({
    x: o.x + b.x * view.scale,
    y: o.y + b.y * view.scale,
    w: b.w * view.scale,
    h: b.h * view.scale
  }))
}

/** Text after the chip, up to the right edge of the writing area (world px). */
export const BOARD_TEXT_WIDTH = WHITEBOARD_W - WHITEBOARD_TEXT_X - 4

/** Box of a placed label in device px (text extent: left, middle baseline ± half the size). */
export function boardLabelBox(label: BoardLabel, width: number): Box {
  return { x: label.x, y: label.y - label.size / 2, w: width, h: label.size }
}

const intersects = (a: Box, b: Box): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

/**
 * Placed row texts for `model`. Per row the font is the base size capped by the row height and
 * never below the legibility floor (`boardMinFont`); the longest text form that fits the writing
 * area at a size down to 2/3 of that (not below the floor) is used, else the shortest form with
 * the project truncated (`…`), so text never leaves the board. A row whose text box would cover
 * one of `avoid` (device px: approval cues of characters passing below the board) is skipped.
 */
export function layoutBoardText(
  model: BoardModel | undefined,
  view: BoardTextView,
  baseSize: number,
  measure: (text: string, size: number) => number,
  avoid: readonly Box[] = []
): BoardLabel[] {
  if (!model) return []
  const o = origin(view)
  const r = WHITEBOARD_RECT
  const n = model.rows.length
  const maxWidth = BOARD_TEXT_WIDTH * view.scale
  const min = boardMinFont(view)
  const labels: BoardLabel[] = []
  model.rows.forEach((row, i) => {
    const slot = whiteboardRow(i, n)
    const { forms, head, tail } = boardRowForms(row)
    // Largest size up to the base font and the row height (not below the floor while the row
    // cap keeps rows tall enough); a long text may shrink to 2/3 of that, never below the floor.
    const top = Math.max(min, Math.min(baseSize, Math.floor(slot.h * view.scale)))
    const floor = Math.min(top, Math.max(min, Math.ceil((top * 2) / 3)))
    let text = ''
    let size = floor
    for (const form of forms) {
      let s = top
      while (s > floor && measure(form, s) > maxWidth) s--
      if (measure(form, s) <= maxWidth) {
        text = form
        size = s
        break
      }
    }
    if (!text) {
      const fit = (t: string): number => measure(t, size)
      const room = maxWidth - fit(tail)
      const kept = tail && room > fit(ELLIPSIS) ? truncateToWidth(head, room, fit) : ''
      text = kept ? kept + tail : truncateToWidth(forms[forms.length - 1], maxWidth, fit)
    }
    if (!text) return
    const label: BoardLabel = {
      text,
      x: o.x + (r.x + WHITEBOARD_TEXT_X) * view.scale,
      y: Math.round(o.y + (r.y + slot.y + slot.h / 2) * view.scale),
      size
    }
    if (avoid.length > 0) {
      const box = boardLabelBox(label, measure(text, size))
      if (avoid.some((b) => intersects(box, b))) return
    }
    labels.push(label)
  })
  return labels
}

/** One scene-probe row (E2E): display strings only, never a path. */
export interface BoardProbeRow {
  project: string
  phaseLabel: string
  epic: string
  story: string
  status: string
  /** The paused epic while a maintenance story runs (US-002). */
  paused?: string
}

export interface BoardProbe {
  rows: BoardProbeRow[]
  /** Projects behind the `+N` row (0: none). */
  more: number
  /** Texts last written on the board (device px font size), in row order. */
  labels: { text: string; size: number }[]
}

/**
 * The board rows shown (the `+N` row excluded) and the texts last drawn, for the scene probe;
 * null without a board.
 */
export function boardProbe(
  model: BoardModel | undefined,
  labels: readonly BoardLabel[] = []
): BoardProbe | null {
  if (!model) return null
  return {
    more: model.rows.find((r) => r.kind === 'more')?.more ?? 0,
    labels: labels.map((l) => ({ text: l.text, size: l.size })),
    rows: model.rows.flatMap((r) =>
      r.project
        ? [
            {
              project: r.project.project,
              phaseLabel: r.project.phaseLabel,
              epic: r.project.epic,
              story: r.project.story,
              status: r.project.status,
              ...(r.project.paused && { paused: r.project.paused.epic })
            }
          ]
        : []
    )
  }
}

/**
 * Fail-safe for the board (design §6): the first throw turns the board off for the run and logs
 * `[pixel-office] ambient board disabled after error` once; the office goes on.
 */
export interface BoardGuard {
  off(): boolean
  /** `fn()`, or `fallback` once the board is off (or when `fn` throws: then it turns off). */
  run<T>(fn: () => T, fallback: T): T
}

export function createBoardGuard(
  log: (feature: AmbientFeature, error: unknown) => void,
  onDisable?: () => void
): BoardGuard {
  let disabled = false
  return {
    off: () => disabled,
    run<T>(fn: () => T, fallback: T): T {
      if (disabled) return fallback
      try {
        return fn()
      } catch (error) {
        disabled = true
        log('board', error)
        try {
          onDisable?.()
        } catch {
          // The fail-safe itself must not throw.
        }
        return fallback
      }
    }
  }
}

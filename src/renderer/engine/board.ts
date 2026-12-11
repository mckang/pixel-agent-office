// The 10x whiteboard (tenx-board US-001, design §3). Pure: no DOM.
// The board itself is furniture painted into the room (blank). When the snapshot carries a 10x
// board (`OfficeState.tenx`), the world renderer draws the board sprite again with one coloured
// phase chip per row (lit like the wall), and the overlay writes the row texts on it (never
// tinted). The sprite is memoised per row-kind list, so the world item only changes when a row
// appears / disappears or changes phase group: an idle board causes no redraw.
import type { TenxBoard, TenxProject } from '../../shared/types'
import type { AmbientFeature } from './ambientFailure'
import type { Box } from './bubbles'
import { WHITEBOARD_RECT } from './layout'
import { WHITEBOARD_TEXT_X, WHITEBOARD_W, whiteboard, whiteboardRow, type Sprite } from './sprites'
import { sanitizeLabel, truncateToWidth } from './text'

/** Rows the board holds (wall height); more projects → `BOARD_ROW_CAP − 1` rows + a `+N` row. */
export const BOARD_ROW_CAP = 3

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

/**
 * The rows for `tenx`: every project up to the cap, else the first `cap − 1` and a `+N` row.
 * Undefined (no rows: the blank board) when there is no 10x project.
 */
export function boardModel(
  tenx: TenxBoard | undefined,
  cap = BOARD_ROW_CAP
): BoardModel | undefined {
  const projects = Array.isArray(tenx?.projects) ? tenx.projects : []
  if (projects.length === 0) return undefined
  const shown = projects.length > cap ? projects.slice(0, Math.max(0, cap - 1)) : projects
  const rows: BoardRow[] = shown.map((project) => ({
    kind: phaseKind(String(project.phase), project.status),
    project
  }))
  if (shown.length < projects.length)
    rows.push({ kind: 'more', more: projects.length - shown.length })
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

/**
 * Text of a row at `scale` device px per world px: `project · epic · phase · story` from scale 2,
 * the short `project phase` at scale 1; `project ?` when the state could not be read; `+N`.
 */
export function boardRowText(row: BoardRow, scale: number): string {
  if (row.kind === 'more') return `+${row.more ?? 0}`
  const p = row.project
  if (!p) return ''
  const project = sanitizeLabel(p.project) || '?'
  if (p.status !== 'ok') return `${project} ?`
  const phase = sanitizeLabel(p.phaseLabel) || '?'
  if (scale < 2) return `${project} ${phase}`
  return [project, sanitizeLabel(p.epic) || '—', phase, sanitizeLabel(p.story) || '—'].join(' · ')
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
            r.project?.story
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

/** Text after the chip, up to the right edge of the writing area (world px). */
export const BOARD_TEXT_WIDTH = WHITEBOARD_W - WHITEBOARD_TEXT_X - 4

/**
 * Placed row texts for `model` (font `baseSize` device px, shrunk to the row height and, for a
 * long row, by up to a third), truncated to the writing area with `measure(text, size)`.
 */
export function layoutBoardText(
  model: BoardModel | undefined,
  view: BoardTextView,
  baseSize: number,
  measure: (text: string, size: number) => number
): BoardLabel[] {
  if (!model) return []
  const o = origin(view)
  const r = WHITEBOARD_RECT
  const n = model.rows.length
  const maxWidth = BOARD_TEXT_WIDTH * view.scale
  const labels: BoardLabel[] = []
  model.rows.forEach((row, i) => {
    const slot = whiteboardRow(i, n)
    const full = boardRowText(row, view.scale)
    // Largest size up to the base font and the row height; a row that is too wide may shrink to
    // 2/3 of that before it is truncated (a typical row fits at scale 2: 43 chars at 8 px).
    const top = Math.max(6, Math.min(baseSize, Math.floor(slot.h * view.scale)))
    const floor = Math.max(6, Math.ceil((top * 2) / 3))
    let size = top
    while (size > floor && measure(full, size) > maxWidth) size--
    const text = truncateToWidth(full, maxWidth, (t) => measure(t, size))
    if (!text) return
    labels.push({
      text,
      x: o.x + (r.x + WHITEBOARD_TEXT_X) * view.scale,
      y: Math.round(o.y + (r.y + slot.y + slot.h / 2) * view.scale),
      size
    })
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
}

/** The board rows shown (the `+N` row excluded), for the scene probe; null without a board. */
export function boardProbe(model: BoardModel | undefined): { rows: BoardProbeRow[] } | null {
  if (!model) return null
  return {
    rows: model.rows.flatMap((r) =>
      r.project
        ? [
            {
              project: r.project.project,
              phaseLabel: r.project.phaseLabel,
              epic: r.project.epic,
              story: r.project.story,
              status: r.project.status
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

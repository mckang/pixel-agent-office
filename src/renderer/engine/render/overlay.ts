// Text overlay (ADR-003 §1): nameplates, the "+N" marker and speech bubbles (US-005) drawn with
// fillText on a canvas at device-pixel resolution, positioned from world coordinates × scale.
// Never DOM/HTML. `layoutLabels` / `layoutBubbles` are pure (measure injected) so placement and
// truncation are unit-tested.
// tenx-board US-001: the whiteboard's row texts (`drawBoardText`), drawn on the board after the
// labels; part of the overlay signature, and the board is a hard obstacle for bubbles. US-002:
// rows that would cover an approval cue passing below the board are left out.
import {
  boardAvoidBoxes,
  boardTextSignature,
  layoutBoardText,
  type BoardLabel,
  type BoardModel
} from '../board'
import {
  bubbleFontSize,
  layoutBubbles,
  type Box,
  type Bubble,
  type BubbleRequest,
  type HeadObstacle
} from '../bubbles'
import { DOOR, TILE, WORLD_WIDTH } from '../layout'
import { HIGHLIGHT } from '../palette'
import type { Nameplate } from '../sim'
import { CHAT_SPRITES, PALETTE, TRANSPARENT, type Sprite } from '../sprites'
import { ELLIPSIS, sanitizeLabel, truncateToWidth } from '../text'

export interface OverlayView {
  /** Device pixels per world pixel. */
  scale: number
  /** World canvas offset inside the overlay, CSS px. */
  left: number
  top: number
  dpr: number
  /** Overlay canvas size, device px. */
  width: number
  height: number
}

export interface Label {
  kind: 'nameplate' | 'overflow'
  text: string
  /** Box in device px. */
  x: number
  y: number
  w: number
  h: number
  /** Text origin (left, middle baseline), device px. */
  textX: number
  textY: number
  /** Session id (nameplates) for tests/debugging. */
  sessionId?: string
  /** The nameplate's session is quiet: drawn at `QUIET_ALPHA` (glanceability US-002). */
  quiet?: true
  /**
   * Wait age drawn after the project in the highlight colour (glanceability US-001), e.g.
   * `· 0:42` or `· 12m stale?` (shortened when the label is narrow); `waitX` is its left edge.
   */
  wait?: string
  waitX?: number
  /**
   * The session was started from the app (command-center US-001 AC2): a small "▶" plaque drawn
   * at the label's left edge, before the project; `cue` is its box (device px).
   */
  appRun?: true
  cue?: Box
}

/** Separator between the project and the wait age on a nameplate. */
export const WAIT_SEPARATOR = '·'

/**
 * Wait age texts to try after a nameplate, longest first: `· 12m stale?`, `12m stale?`,
 * `stale?`, `12m` (a stale wait); `· 0:42`, `0:42` (a fresh one).
 */
export function waitSuffixes(wait: string): string[] {
  const stale = wait.endsWith(' stale?')
  const age = stale ? wait.slice(0, -' stale?'.length) : wait
  const out = [`${WAIT_SEPARATOR} ${wait}`, wait]
  if (stale) out.push('stale?', age)
  return out
}

/** Colour of the app-started run plaque on a nameplate (command-center US-001; untinted). */
export const APP_RUN_CUE = '#8fd694'

/**
 * Height (device px, odd) of the app-run plaque for a nameplate font `size`; the plaque is a
 * right-pointing stepped triangle, `appRunCueWidth` wide.
 */
export function appRunCueHeight(size: number): number {
  const h = Math.max(5, Math.round(size * 0.7))
  return h % 2 === 1 ? h : h + 1
}

export function appRunCueWidth(height: number): number {
  return Math.ceil(height / 2)
}

/** Opacity of quiet sessions' characters and nameplates (glanceability design §3). */
export const QUIET_ALPHA = 0.5

/** Widest nameplate in world px: clusters are 112 px apart, so neighbours never overlap. */
export const NAMEPLATE_MAX_WORLD_WIDTH = 92

export function fontSize(view: Pick<OverlayView, 'scale' | 'dpr'>): number {
  return Math.max(Math.round(11 * view.dpr), Math.round(6 * view.scale))
}

export function overlayFont(size: number): string {
  return `${size}px ui-monospace, 'SF Mono', Menlo, monospace`
}

/** "+N" for N sessions without a desk, or '' for none. */
export function overflowText(count: number): string {
  return Number.isFinite(count) && count > 0 ? `+${Math.floor(count)}` : ''
}

const clamp = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, value))

/**
 * Boxes and (truncated) text of every label for the current view. `measure` returns the width
 * of a string in device px in the overlay font of `fontSize(view)`.
 */
export function layoutLabels(
  nameplates: readonly Nameplate[],
  overflow: number,
  view: OverlayView,
  measure: (text: string) => number
): Label[] {
  const size = fontSize(view)
  const padX = Math.round(size * 0.35)
  const h = Math.round(size * 1.4)
  const originX = Math.round(view.left * view.dpr)
  const originY = Math.round(view.top * view.dpr)
  const toX = (wx: number): number => originX + wx * view.scale
  const toY = (wy: number): number => originY + wy * view.scale
  const maxLabel = Math.max(0, NAMEPLATE_MAX_WORLD_WIDTH * view.scale - 2 * padX)
  const labels: Label[] = []
  // Whole device px for every part of a label (glyph widths can be fractional): the room left for
  // the project is computed with the same rounded widths the box is built from, so a label never
  // ends past NAMEPLATE_MAX_WORLD_WIDTH (command-center QA F3).
  const space = Math.ceil(measure(' '))
  // The project keeps at least a letter and the ellipsis next to the wait age, if it can.
  const minProject = measure(`M${ELLIPSIS}`)

  const cueH = appRunCueHeight(size)
  const cueW = appRunCueWidth(cueH)
  const cueGap = space
  for (const plate of nameplates) {
    const name = sanitizeLabel(plate.text)
    // App-started run (command-center US-001): the plaque takes room from the text, so the label
    // never grows past NAMEPLATE_MAX_WORLD_WIDTH either.
    const cueRoom = plate.appRun === true ? cueW + cueGap : 0
    const maxText = Math.max(0, maxLabel - cueRoom)
    // Wait age (US-001): the longest form that leaves room for some of the project; else the
    // longest that fits alone (the project is dropped: the nameplate's place still tells which
    // cluster). The whole label never grows past NAMEPLATE_MAX_WORLD_WIDTH, so nameplates
    // keep clear of each other and bubbles avoid them as before.
    let wait = ''
    if (plate.wait) {
      const options = waitSuffixes(sanitizeLabel(plate.wait))
      wait =
        options.find((o) => Math.ceil(measure(o)) + space + minProject <= maxText) ??
        options.find((o) => Math.ceil(measure(o)) <= maxText) ??
        ''
    }
    const waitWidth = wait ? Math.ceil(measure(wait)) : 0
    const room = Math.floor(wait ? maxText - waitWidth - space : maxText)
    const text = room >= minProject || !wait ? truncateToWidth(name, room, measure) : ''
    if (!text && !wait && !cueRoom) continue
    const textWidth = Math.ceil(measure(text))
    const gap = text && wait ? space : 0
    const lead = text || wait ? cueRoom : cueW
    const w = lead + textWidth + gap + waitWidth + 2 * padX
    const x = clamp(Math.round(toX(plate.x) - w / 2), 0, Math.max(0, view.width - w))
    const y = clamp(Math.round(toY(plate.y) - h / 2), 0, Math.max(0, view.height - h))
    const textX = x + padX + lead
    labels.push({
      kind: 'nameplate',
      text,
      x,
      y,
      w,
      h,
      textX,
      textY: y + h / 2,
      sessionId: plate.sessionId,
      ...(plate.quiet === true && { quiet: true as const }),
      ...(wait && { wait, waitX: textX + textWidth + gap }),
      ...(cueRoom > 0 && {
        appRun: true as const,
        cue: { x: x + padX, y: Math.round(y + (h - cueH) / 2), w: cueW, h: cueH }
      })
    })
  }

  const more = overflowText(overflow)
  if (more) {
    // On the bottom wall, just right of the door.
    const w = Math.ceil(measure(more)) + 2 * padX
    const wx = Math.min((DOOR.x + DOOR.w) * TILE + 6, WORLD_WIDTH - 1)
    const x = clamp(Math.round(toX(wx)), 0, Math.max(0, view.width - w))
    const y = clamp(Math.round(toY((DOOR.y + 0.5) * TILE) - h / 2), 0, Math.max(0, view.height - h))
    labels.push({ kind: 'overflow', text: more, x, y, w, h, textX: x + padX, textY: y + h / 2 })
  }
  return labels
}

/**
 * The small notch on top of a nameplate, pointing up at its own cluster (US-004 QA m18: at
 * scale 1 a label in the middle of the aisle read as belonging to either row). Device px.
 */
export function nameplateTick(label: Pick<Label, 'x' | 'y' | 'w' | 'h'>): Box {
  const h = Math.max(2, Math.round(label.h * 0.2))
  const w = 2 * h
  return { x: Math.round(label.x + label.w / 2 - h), y: label.y - h, w, h }
}

/** A client rect (as `getBoundingClientRect` returns it), CSS px. */
export interface ElementRect {
  left: number
  top: number
  right: number
  bottom: number
}

/**
 * Device-px box (overlay coordinates) of a DOM element drawn over the overlay, e.g. the drawer
 * toggle (US-005 QA m20): bubbles avoid it like a nameplate. Rounded outwards so the box always
 * covers the element; `undefined` when it has no area (hidden) or lies outside the overlay.
 */
export function domObstacle(
  element: ElementRect,
  overlay: ElementRect,
  view: Pick<OverlayView, 'dpr' | 'width' | 'height'>
): Box | undefined {
  if (!(element.right > element.left && element.bottom > element.top)) return undefined
  const x0 = Math.max(0, Math.floor((element.left - overlay.left) * view.dpr))
  const y0 = Math.max(0, Math.floor((element.top - overlay.top) * view.dpr))
  const x1 = Math.min(view.width, Math.ceil((element.right - overlay.left) * view.dpr))
  const y1 = Math.min(view.height, Math.ceil((element.bottom - overlay.top) * view.dpr))
  if (!(x1 > x0 && y1 > y0)) return undefined
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

/** The subset of CanvasRenderingContext2D the overlay uses. */
export type OverlayContext = Pick<
  CanvasRenderingContext2D,
  'clearRect' | 'fillRect' | 'fillText' | 'measureText' | 'font' | 'fillStyle' | 'textBaseline'
> &
  Partial<Pick<CanvasRenderingContext2D, 'globalAlpha'>> & {
    canvas: { width: number; height: number }
  }

/**
 * What `drawOverlay` draws for these nameplates and "+N" at a fixed view: equal signatures draw
 * equal labels (office-life US-001: unchanged overlays are not redrawn).
 */
export function overlaySignature(
  nameplates: readonly Nameplate[],
  overflow: number,
  board?: BoardModel
): string {
  const plates = nameplates
    .map(
      (p) =>
        `${p.sessionId}\u0000${p.text}\u0000${p.x},${p.y}\u0000${p.quiet === true ? 1 : 0}\u0000${p.wait ?? ''}\u0000${p.appRun === true ? 1 : 0}`
    )
    .join('\u0001')
  return `${plates}\u0002${overflowText(overflow)}\u0002${boardTextSignature(board)}`
}

/** Marker ink of the whiteboard texts (overlay: never tinted). */
export const BOARD_INK = '#1c1826'

/**
 * Writes the whiteboard rows (tenx-board US-001) for `model` over what `drawOverlay` drew (no
 * clear); returns what was drawn. Nothing without a board. A row that would cover one of `avoid`
 * (world px: heads with approval cues) is left out (US-002).
 */
export function drawBoardText(
  ctx: OverlayContext,
  model: BoardModel | undefined,
  view: OverlayView,
  avoid: readonly Box[] = []
): BoardLabel[] {
  if (!model) return []
  const base = fontSize(view)
  const measure = (text: string, size: number): number => {
    ctx.font = overlayFont(size)
    return ctx.measureText(text).width
  }
  const labels = layoutBoardText(model, view, base, measure, boardAvoidBoxes(avoid, view))
  ctx.textBaseline = 'middle'
  ctx.fillStyle = BOARD_INK
  for (const label of labels) {
    ctx.font = overlayFont(label.size)
    ctx.fillText(label.text, label.x, label.y)
  }
  return labels
}

const COLOURS = {
  nameplate: { box: 'rgba(20, 16, 28, 0.82)', text: '#f0ecf8', edge: '#5b6ee1' },
  overflow: { box: 'rgba(118, 66, 138, 0.92)', text: '#ffffff', edge: '#cbd2ea' }
} as const

/** Clears the overlay and draws the labels for `view`; returns what was drawn. */
export function drawOverlay(
  ctx: OverlayContext,
  nameplates: readonly Nameplate[],
  overflow: number,
  view: OverlayView
): Label[] {
  ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height)
  const size = fontSize(view)
  ctx.font = overlayFont(size)
  ctx.textBaseline = 'middle'
  const labels = layoutLabels(nameplates, overflow, view, (text) => ctx.measureText(text).width)
  const edge = Math.max(1, Math.round(view.dpr))
  for (const label of labels) {
    const colours = COLOURS[label.kind]
    ctx.globalAlpha = label.quiet ? QUIET_ALPHA : 1
    ctx.fillStyle = colours.box
    ctx.fillRect(label.x, label.y, label.w, label.h)
    ctx.fillStyle = colours.edge
    ctx.fillRect(label.x, label.y + label.h - edge, label.w, edge)
    if (label.kind === 'nameplate') {
      // A stepped triangle, one row per device px: widest on the label's top edge.
      const tick = nameplateTick(label)
      for (let row = 0; row < tick.h; row++) {
        const inset = tick.h - 1 - row
        ctx.fillRect(tick.x + inset, tick.y + row, tick.w - 2 * inset, 1)
      }
    }
    if (label.cue) {
      // "▶" as a stepped triangle, one column pair per row: widest in the middle row.
      const { x: cx, y: cy, w: cw, h: ch } = label.cue
      ctx.fillStyle = APP_RUN_CUE
      for (let row = 0; row < ch; row++) {
        const width = Math.min(row + 1, ch - row, cw)
        ctx.fillRect(cx, cy + row, width, 1)
      }
    }
    ctx.fillStyle = colours.text
    if (label.text) ctx.fillText(label.text, label.textX, label.textY)
    if (label.wait && label.waitX !== undefined) {
      ctx.fillStyle = HIGHLIGHT
      ctx.fillText(label.wait, label.waitX, label.textY)
    }
  }
  ctx.globalAlpha = 1
  return labels
}

const BUBBLE_COLOURS = {
  tool: { box: '#f4f1ea', text: '#1c1826', edge: '#3a3450' },
  approval: { box: '#fbd34d', text: '#2a1a00', edge: '#a85a00' },
  // Chat symbols (office-life US-004): a softer, smaller-looking bubble than real ones; the
  // symbol itself is a pixel sprite in its own palette colours (`text` unused).
  chat: { box: '#e4eef8', text: '#3a3450', edge: '#7c8aa8' }
} as const

/**
 * Lays out and draws the speech bubbles over what `drawOverlay` drew (call it after, with the
 * labels it returned as obstacles; `heads`: soft obstacles, `keepOut`: areas chat bubbles never
 * enter, see `layoutBubbles`). `measured` caches text widths for the current font (clear
 * it when the view changes); `previous` holds the slots drawn last time (see `layoutBubbles`).
 */
export function drawBubbles(
  ctx: OverlayContext,
  requests: readonly BubbleRequest[],
  obstacles: readonly Box[],
  view: OverlayView,
  previous?: ReadonlyMap<string, number>,
  measured: Map<string, number> = new Map(),
  heads: readonly HeadObstacle[] = [],
  keepOut: readonly Box[] = []
): Bubble[] {
  if (requests.length === 0) return []
  const size = bubbleFontSize(view)
  const font = overlayFont(size)
  ctx.font = font
  ctx.textBaseline = 'middle'
  if (measured.size > 2048) measured.clear()
  const measure = (text: string): number => {
    const key = `${size}\u0000${text}`
    let width = measured.get(key)
    if (width === undefined) {
      width = ctx.measureText(text).width
      measured.set(key, width)
    }
    return width
  }
  const bubbles = layoutBubbles(requests, obstacles, view, measure, previous, heads, keepOut)
  const edge = Math.max(1, Math.round(view.dpr))
  for (const b of bubbles) {
    const colours = BUBBLE_COLOURS[b.kind]
    const bottom = b.y + b.h
    // Outline, then the body inset by one edge.
    ctx.fillStyle = colours.edge
    ctx.fillRect(b.x, b.y, b.w, b.h)
    if (b.tail > 0) {
      // Stepped tail under the box towards the head; a thin stem if the box was lifted.
      for (let row = 0; row < b.tail; row++) {
        const half = b.tail - row
        ctx.fillRect(b.tailX - half, bottom + row, 2 * half, 1)
      }
      const stem = b.tipY - (bottom + b.tail)
      if (stem > 0) ctx.fillRect(b.tailX - Math.floor(edge / 2), bottom + b.tail, edge, stem)
    }
    ctx.fillStyle = colours.box
    ctx.fillRect(b.x + edge, b.y + edge, b.w - 2 * edge, b.h - 2 * edge)
    if (b.tail > 1) {
      for (let row = 0; row < b.tail - 1; row++) {
        const half = b.tail - row - 1
        if (half > 0) ctx.fillRect(b.tailX - half, bottom - edge + row, 2 * half, 1)
      }
    }
    const icon = b.kind === 'chat' ? CHAT_SPRITES[b.text] : undefined
    if (icon) {
      drawIcon(ctx, icon, b.textX, b.textY, b.iconScale ?? 1)
    } else if (b.kind !== 'chat') {
      ctx.fillStyle = colours.text
      ctx.fillText(b.text, b.textX, b.textY)
    }
  }
  return bubbles
}

/**
 * A chat symbol sprite (US-004 T2) as solid `scale` × `scale` device-px blocks, one fillRect per
 * run of equal colour in a row: nearest-neighbour by construction, crisp at every scale / DPR.
 */
function drawIcon(ctx: OverlayContext, icon: Sprite, x: number, y: number, scale: number): void {
  icon.rows.forEach((row, ry) => {
    let start = 0
    for (let rx = 1; rx <= row.length; rx++) {
      if (rx < row.length && row[rx] === row[start]) continue
      const key = row[start]
      if (key !== TRANSPARENT) {
        ctx.fillStyle = PALETTE[key]
        ctx.fillRect(x + start * scale, y + ry * scale, (rx - start) * scale, scale)
      }
      start = rx
    }
  })
}

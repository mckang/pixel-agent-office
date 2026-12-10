// Damage tracking for partial redraws (office-life ADR-005 §2, design §3). Pure: no DOM.
// Every image the world renderer composes is a `DrawItem` with a world-px box. Per draw, the
// boxes of items that appeared, disappeared or changed (image, position, alpha, sort key) are
// damaged — the previous and the current box — plus any explicit damage. The rects are padded,
// clipped to the frame and merged; too many or too large → one full redraw instead.
import type { Rect } from '../layout'

/** Every damaged rect grows by this many world px on each side. */
export const DAMAGE_PAD = 1
/** More rects than this after merging → full redraw. */
export const MAX_DAMAGE_RECTS = 12
/** Damaged area above this fraction of the frame → full redraw. */
export const MAX_DAMAGE_RATIO = 0.4
/** While anything animates, a full redraw at least this often (stale-pixel safety net, AC7). */
export const SAFETY_NET_MS = 2000

/** One image composed into the frame, in compose order. */
export interface DrawItem<I = unknown> {
  /** Stable identity across draws (e.g. `c<characterKey>`). */
  id: string
  /** Compared by reference: the renderer's cached images are shared per sprite / frame. */
  image: I
  /** World px box of the image. */
  x: number
  y: number
  w: number
  h: number
  alpha: number
  /** Sort key: a change can reorder overlapping items, so it damages the item too. */
  z: number
}

const sameItem = (a: DrawItem, b: DrawItem): boolean =>
  a.image === b.image &&
  a.x === b.x &&
  a.y === b.y &&
  a.w === b.w &&
  a.h === b.h &&
  a.alpha === b.alpha &&
  a.z === b.z

const boxOf = (item: DrawItem): Rect => ({ x: item.x, y: item.y, w: item.w, h: item.h })

/**
 * Pushes onto `damage` the boxes of every item that changed between `previous` (by id) and
 * `next`: both boxes of a changed item, the box of a new one and of one that is gone. Returns
 * `next` by id (the `previous` of the next draw).
 */
export function diffItems<I>(
  previous: ReadonlyMap<string, DrawItem<I>>,
  next: readonly DrawItem<I>[],
  damage: Rect[]
): Map<string, DrawItem<I>> {
  const current = new Map<string, DrawItem<I>>()
  for (const item of next) {
    current.set(item.id, item)
    const before = previous.get(item.id)
    if (before && sameItem(before, item)) continue
    if (before) damage.push(boxOf(before))
    damage.push(boxOf(item))
  }
  for (const [id, before] of previous) {
    if (!current.has(id)) damage.push(boxOf(before))
  }
  return current
}

export const area = (r: Rect): number => r.w * r.h

/** Smallest rect containing both. */
export function union(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x)
  const y = Math.min(a.y, b.y)
  return {
    x,
    y,
    w: Math.max(a.x + a.w, b.x + b.w) - x,
    h: Math.max(a.y + a.h, b.y + b.h) - y
  }
}

/** The rects share at least one pixel. */
export const intersects = (a: Rect, b: Rect): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

/** `rect` grown by `pad` px, snapped outwards to whole px and clipped to `width × height`. */
export function padRect(rect: Rect, pad: number, width: number, height: number): Rect | undefined {
  const x0 = Math.max(0, Math.floor(rect.x) - pad)
  const y0 = Math.max(0, Math.floor(rect.y) - pad)
  const x1 = Math.min(width, Math.ceil(rect.x + rect.w) + pad)
  const y1 = Math.min(height, Math.ceil(rect.y + rect.h) + pad)
  if (!(x1 > x0 && y1 > y0)) return undefined
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

/**
 * Merges rects that overlap, or whose bounding rect is no larger than the two together (touching
 * or nearly so), until no pair qualifies. The result never has two overlapping rects.
 */
export function mergeRects(rects: readonly Rect[]): Rect[] {
  const list = rects.slice()
  let changed = true
  while (changed) {
    changed = false
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i]
        const b = list[j]
        const u = union(a, b)
        if (!intersects(a, b) && area(u) > area(a) + area(b)) continue
        list[i] = u
        list.splice(j, 1)
        changed = true
        // The grown rect may now reach earlier ones too: rescan its partners from the start.
        j = i
      }
    }
  }
  return list
}

export interface DamagePlan {
  /** Redraw the whole frame instead of `rects`. */
  full: boolean
  /** Disjoint whole-px rects inside the frame (empty when `full`). */
  rects: Rect[]
  /** Redrawn px / frame px (1 when `full`). */
  ratio: number
}

/**
 * The rects to redraw for `damage` in a `width × height` frame: padded by `DAMAGE_PAD`, clipped,
 * merged; full when more than `MAX_DAMAGE_RECTS` remain or they cover more than
 * `MAX_DAMAGE_RATIO` of the frame.
 */
export function planDamage(damage: readonly Rect[], width: number, height: number): DamagePlan {
  const padded: Rect[] = []
  for (const rect of damage) {
    const r = padRect(rect, DAMAGE_PAD, width, height)
    if (r) padded.push(r)
  }
  const rects = mergeRects(padded)
  const frame = width * height
  let total = 0
  for (const r of rects) total += area(r)
  if (rects.length > MAX_DAMAGE_RECTS || total > MAX_DAMAGE_RATIO * frame) {
    return { full: true, rects: [], ratio: 1 }
  }
  return { full: false, rects, ratio: frame > 0 ? total / frame : 0 }
}

/**
 * Stale-pixel safety net (US-001 AC7): a draw is full when the last full one was at least
 * `intervalMs` ago. Draws only happen while something changes, so while anything animates the
 * whole frame is recomposed at least every `intervalMs`.
 */
export class SafetyNet {
  private lastFull = -Infinity

  constructor(private readonly intervalMs = SAFETY_NET_MS) {}

  /** A full redraw is due at `now` (ms). */
  due(now: number): boolean {
    return now - this.lastFull >= this.intervalMs
  }

  /** A full redraw happened at `now`. */
  reset(now: number): void {
    this.lastFull = now
  }
}

/** Redraw counters of a renderer, or their difference between two reads. */
export interface RedrawCounts {
  draws: number
  fullDraws: number
  ratioSum: number
}

/**
 * Mean redrawn ratio over all draws, and over the partial draws only (perf probe, US-001
 * AC1/AC5). A full draw counts as ratio 1, so the partial-only mean is
 * `(ratioSum − fullDraws) / (draws − fullDraws)`; the safety net's full draws (one per 2 s)
 * would otherwise dominate the mean at a few draws per second. 0 when there were no such draws.
 */
export function redrawRatios(counts: RedrawCounts): { redrawnRatio: number; partialRatio: number } {
  const partial = counts.draws - counts.fullDraws
  return {
    redrawnRatio: counts.draws > 0 ? counts.ratioSum / counts.draws : 0,
    partialRatio: partial > 0 ? Math.max(0, counts.ratioSum - counts.fullDraws) / partial : 0
  }
}

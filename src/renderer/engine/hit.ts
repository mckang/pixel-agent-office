// Hit test for the office (glanceability US-005, ADR-004 §7, design §3). Pure: no DOM.
// A click picks the top-most character whose 16 × 24 sprite box (incl. the head) contains the
// world pixel: characters are drawn y-sorted, so the last one in draw order wins.
import { CHARACTER_HEIGHT, CHARACTER_WIDTH, POSE_OFFSET } from './characters'
import { WHITEBOARD_RECT, type Rect } from './layout'
import type { Character, World } from './sim'

/** World px box of a character's sprite frame (where `render/world.ts` draws it). */
export function characterBox(c: Pick<Character, 'x' | 'y' | 'pose'>): Rect {
  const offset = POSE_OFFSET[c.pose] ?? { x: 0, y: 0 }
  return { x: c.x + offset.x, y: c.y + offset.y, w: CHARACTER_WIDTH, h: CHARACTER_HEIGHT }
}

/** Same order as the renderer: back to front (sortY, then x). */
function frontFirst(a: Character, b: Character): number {
  return b.sortY - a.sortY || b.x - a.x
}

/**
 * Key of the top-most present character whose sprite box contains world pixel (`wx`, `wy`), or
 * undefined (empty floor, outside the world, or only characters walking out of the door).
 */
export function hitTest(
  world: Pick<World, 'characters'>,
  wx: number,
  wy: number
): string | undefined {
  if (!Number.isFinite(wx) || !Number.isFinite(wy)) return undefined
  const candidates = [...world.characters.values()].filter((c) => c.present).sort(frontFirst)
  for (const c of candidates) {
    const box = characterBox(c)
    if (wx >= box.x && wx < box.x + box.w && wy >= box.y && wy < box.y + box.h) return c.key
  }
  return undefined
}

/**
 * Whether world pixel (`wx`, `wy`) is on the whiteboard (tenx-board US-003, design §4) while it
 * shows rows: a blank board is furniture and not clickable. Characters are tested first by the
 * caller (a character in front of the board wins).
 */
export function hitBoard(
  wx: number,
  wy: number,
  board: { rows: readonly unknown[] } | undefined
): boolean {
  if (!board || board.rows.length === 0) return false
  if (!Number.isFinite(wx) || !Number.isFinite(wy)) return false
  const r = WHITEBOARD_RECT
  return wx >= r.x && wx < r.x + r.w && wy >= r.y && wy < r.y + r.h
}

// 10x role tags (tenx-board US-004, design §5). Pure: no DOM.
// A subagent whose type is one of the 10x execution / review roles gets a small coloured pill
// with a short tag (SDE, DBA, QA, E2E, SEC, SRE) beside its head, on the right. The tag text
// carries the role, so the colour is never the only cue. The match is exact and case-sensitive,
// optionally behind a plugin prefix (`<prefix>:<role>`); every other type (and the main agent)
// gets no tag. The tag is drawn untinted (identity, like the cues), after its character and
// before the approval markers (render/world.ts), so markers always win; bubbles (overlay
// canvas) are drawn over it and treat it as a soft obstacle (bubbles.ts headObstacles).
// Crowded spots (integration fix, US-004 QA m1 / E2E F1): `placeTags` moves a tag that would
// cover any character's approval cue (raised arm, `!` marker) or an already placed tag to the
// left of the frame or beside the torso, and leaves it out for that frame when no spot is free.
import { CHARACTER_WIDTH, POSE_OFFSET, type Pose } from './characters'
import { MARKER_HEIGHT, MARKER_WIDTH, markerPosition } from './cues'
import { WORLD_WIDTH, type Rect } from './layout'
import { tagPill, type Sprite } from './sprites'

export type RoleKey = 'sde' | 'dba' | 'qa-engineer' | 'e2e-tester' | 'security-engineer' | 'sre'

/** Short tag per 10x role. */
export const ROLE_TAGS: Readonly<Record<RoleKey, string>> = {
  sde: 'SDE',
  dba: 'DBA',
  'qa-engineer': 'QA',
  'e2e-tester': 'E2E',
  'security-engineer': 'SEC',
  sre: 'SRE'
}

/** Pill colour per role: a palette key of sprites.ts (dark, distinct hues; white text). */
export const ROLE_COLOUR_KEYS: Readonly<Record<RoleKey, string>> = {
  sde: '1',
  dba: '2',
  'qa-engineer': '3',
  'e2e-tester': '4',
  'security-engineer': '5',
  sre: '6'
}

export const ROLE_KEYS = Object.keys(ROLE_TAGS) as RoleKey[]

const isRole = (value: string): value is RoleKey => Object.hasOwn(ROLE_TAGS, value)

/**
 * The 10x role of an agent type: an exact, case-sensitive role name (`sde`), or one behind a
 * non-empty plugin prefix (`10x-team:sde`, split at the last `:`). Anything else → undefined.
 */
export function roleOf(type: unknown): RoleKey | undefined {
  if (typeof type !== 'string' || type.length === 0 || type.length > 128) return undefined
  if (isRole(type)) return type
  const colon = type.lastIndexOf(':')
  if (colon <= 0) return undefined
  const name = type.slice(colon + 1)
  return isRole(name) ? name : undefined
}

const pills = new Map<RoleKey, Sprite>()

/** The tag pill of `role` (one shared sprite per role, so the renderer caches one image). */
export function roleTagSprite(role: RoleKey): Sprite {
  let pill = pills.get(role)
  if (!pill) {
    pill = tagPill(ROLE_TAGS[role], ROLE_COLOUR_KEYS[role])
    pills.set(role, pill)
  }
  return pill
}

/**
 * Frame row of the tag's top: beside the face (the head spans rows 4/5 – 12 of the 16 × 24
 * frame), so the tag never reaches the `!` marker above the head.
 */
export const TAG_ROW = 5

/**
 * World px box of `role`'s tag for a character at (`x`, `y`) in `pose`: just right of the 16 px
 * frame (clear of the raised arm in columns 12–15), or just left of it when that would leave
 * the world.
 */
export function tagBox(c: { x: number; y: number; pose: Pose }, role: RoleKey): Rect {
  const pill = roleTagSprite(role)
  const offset = POSE_OFFSET[c.pose] ?? { x: 0, y: 0 }
  const left = c.x + offset.x
  const right = left + CHARACTER_WIDTH
  const x = right + pill.w > WORLD_WIDTH ? left - pill.w : right
  return { x, y: c.y + offset.y + TAG_ROW, w: pill.w, h: pill.h }
}

/** Frame row of the lower spot (beside the torso), used when the one beside the face is taken. */
export const TAG_ROW_LOW = 13

/** What `placeTags` needs of a character (sim `Character` fits). */
export interface TagSubject {
  key: string
  x: number
  y: number
  pose: Pose
  flip?: boolean
  /** Draw order key (render order: sortY, then x); `y` when absent. */
  sortY?: number
  role?: string | null
  attention?: string | null
  raisedHand?: boolean
}

const overlaps = (a: Rect, b: Rect): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

/**
 * World px boxes of `c`'s approval cues: the raised arm above the shoulder (frame columns 12–15,
 * the waving hand reaching column 11; mirrored when flipped) and, while waiting, the `!` marker
 * in both pulse frames. Empty for a character without a cue.
 */
export function cueBoxes(c: TagSubject): Rect[] {
  const waiting = c.attention === 'waiting'
  if (!waiting && !c.raisedHand) return []
  const offset = POSE_OFFSET[c.pose] ?? { x: 0, y: 0 }
  const fx = c.x + offset.x
  const fy = c.y + offset.y
  const boxes: Rect[] = c.flip
    ? [
        { x: fx, y: fy, w: 4, h: 13 },
        { x: fx, y: fy, w: 5, h: 5 }
      ]
    : [
        { x: fx + 12, y: fy, w: 4, h: 13 },
        { x: fx + 11, y: fy, w: 5, h: 5 }
      ]
  if (waiting) {
    const up = markerPosition(c, 1)
    boxes.push({
      x: up.x,
      y: up.y,
      w: MARKER_WIDTH,
      h: MARKER_HEIGHT + (markerPosition(c, 0).y - up.y)
    })
  }
  return boxes
}

/**
 * Where each tagged character's tag goes this frame, by key (absent: no tag this frame). In
 * draw order, each tag takes the first spot of: beside the face on the right (`tagBox`, the
 * accepted place), on the left, then beside the torso right / left, that stays in the world and
 * meets no character's approval cue and no tag placed before it. With no free spot the tag is
 * left out until the crowd thins, so a tag never covers a cue or another tag's text.
 */
export function placeTags(characters: Iterable<TagSubject>): Map<string, Rect> {
  const list = [...characters]
  const placed = new Map<string, Rect>()
  const tagged = list.filter((c) => roleOf(c.role) !== undefined)
  if (tagged.length === 0) return placed
  const cues = list.flatMap(cueBoxes)
  tagged.sort((a, b) => (a.sortY ?? a.y) - (b.sortY ?? b.y) || a.x - b.x)
  const taken: Rect[] = []
  for (const c of tagged) {
    const pill = roleTagSprite(roleOf(c.role)!)
    const offset = POSE_OFFSET[c.pose] ?? { x: 0, y: 0 }
    const left = c.x + offset.x
    const right = left + CHARACTER_WIDTH
    const preferRight = right + pill.w <= WORLD_WIDTH
    const xs = preferRight ? [right, left - pill.w] : [left - pill.w, right]
    for (const row of [TAG_ROW, TAG_ROW_LOW]) {
      const box = xs
        .map((x) => ({ x, y: c.y + offset.y + row, w: pill.w, h: pill.h }))
        .find(
          (b) =>
            b.x >= 0 &&
            b.x + b.w <= WORLD_WIDTH &&
            !cues.some((q) => overlaps(b, q)) &&
            !taken.some((t) => overlaps(b, t))
        )
      if (box) {
        placed.set(c.key, box)
        taken.push(box)
        break
      }
    }
  }
  return placed
}

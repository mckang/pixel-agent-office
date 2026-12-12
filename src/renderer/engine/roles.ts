// 10x role tags (tenx-board US-004, design §5). Pure: no DOM.
// A subagent whose type is one of the 10x execution / review roles gets a small coloured pill
// with a short tag (SDE, DBA, QA, E2E, SEC, SRE) beside its head, on the right. The tag text
// carries the role, so the colour is never the only cue. The match is exact and case-sensitive,
// optionally behind a plugin prefix (`<prefix>:<role>`); every other type (and the main agent)
// gets no tag. The tag is drawn untinted (identity, like the cues), after its character and
// before the approval markers (render/world.ts), so markers always win; bubbles (overlay
// canvas) are drawn over it and treat it as a soft obstacle (bubbles.ts headObstacles).
import { CHARACTER_WIDTH, POSE_OFFSET, type Pose } from './characters'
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

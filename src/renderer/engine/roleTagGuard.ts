// Fail-safe for the 10x role tags (tenx-board Phase 6, TX-SRE-3). Both users of the tag spots
// (the world renderer and the bubble obstacles) go through `shownTagSpots`: the first throw from
// `placeTags` turns the tags off for the rest of the run (no tags drawn, no tag obstacles), logs
// `[pixel-office] ambient roles disabled after error` once, and everything else draws on.
// Module state on purpose: one switch for both call sites, so one log line per run.
import { logAmbientDisabled } from './ambientFailure'
import type { Rect } from './layout'
import { placeTags, type TagSubject } from './roles'

const NO_TAG_SPOTS: ReadonlyMap<string, Rect> = new Map()

let disabled = false

/** `placeTags(list)` while the tags are on and someone has a role; empty otherwise. Never throws. */
export function shownTagSpots(list: readonly TagSubject[]): ReadonlyMap<string, Rect> {
  if (disabled || !list.some((c) => c.role)) return NO_TAG_SPOTS
  try {
    return placeTags(list)
  } catch (error) {
    disabled = true
    logAmbientDisabled('roles', error)
    return NO_TAG_SPOTS
  }
}

/** True once a throw turned the role tags off for the run. */
export function roleTagsOff(): boolean {
  return disabled
}

/** Tests only: turn the tags back on. */
export function resetRoleTagGuard(): void {
  disabled = false
}

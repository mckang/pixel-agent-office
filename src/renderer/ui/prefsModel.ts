import type { UiPrefs } from '../../shared/types'

/**
 * Whether targets are hidden (glanceability US-008). Fails closed: until the first prefs value
 * arrives (reload, crash auto-reload, re-created window) targets count as hidden, so no frame or
 * DOM node can show one before the persisted choice is known (QA US-008 M1 / security
 * G-US008-L1). If `getPrefs` fails and no push ever comes, targets stay hidden: a missing tool
 * target is a lesser harm than leaking file names on a screen share.
 */
export function targetsHidden(prefs: UiPrefs | undefined): boolean {
  return prefs?.hideTargets !== false
}

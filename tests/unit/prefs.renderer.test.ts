// glanceability US-008 fix round 1 (QA M1 / security G-US008-L1): targets fail closed.
import { describe, expect, it } from 'vitest'
import type { UiPrefs } from '../../src/shared/types'
import { targetsHidden } from '../../src/renderer/ui/prefsModel'

const prefs = (hideTargets: boolean): UiPrefs => ({
  alwaysOnTop: false,
  notifications: true,
  compact: false,
  hideTargets,
  ambientLife: true,
  dayNight: true,
  sound: false,
  recordSessions: true
})

describe('targetsHidden', () => {
  it('hides targets while prefs are not yet known (reload, getPrefs failure)', () => {
    expect(targetsHidden(undefined)).toBe(true)
  })

  it('follows the preference once known: toggle-off users see targets', () => {
    expect(targetsHidden(prefs(true))).toBe(true)
    expect(targetsHidden(prefs(false))).toBe(false)
  })
})

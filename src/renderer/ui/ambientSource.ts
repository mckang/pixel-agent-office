// Ambient settings source (office-life US-007, design §9): the `ambientLife` / `dayNight` /
// `sound` preferences (`getPrefs` + `pixel:prefs` pushes) combined with
// `prefers-reduced-motion` (live `change` listener) into the effective `AmbientSettings` the
// engine reads. Dependencies are injected so it runs in unit tests without a window.
import type { PixelOfficeApi, UiPrefs } from '../../shared/types'
import { effectiveAmbient, sameAmbient, type AmbientSettings } from '../engine/ambient'

export const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)'

/** The part of a `MediaQueryList` the source uses. */
export interface MotionQuery {
  readonly matches: boolean
  addEventListener: (type: 'change', listener: () => void) => void
  removeEventListener: (type: 'change', listener: () => void) => void
}

export interface AmbientState {
  settings: AmbientSettings
  /** The OS asks for reduced motion (shown in the E2E scene summary). */
  reducedMotion: boolean
  /** The preferences have arrived (until then the settings are the defaults). */
  prefsKnown: boolean
}

export interface AmbientSourceDeps {
  api: Pick<PixelOfficeApi, 'getPrefs' | 'onPrefs'>
  matchMedia: (query: string) => MotionQuery
}

export interface AmbientSource {
  current: () => AmbientState
  dispose: () => void
}

/**
 * Starts listening at once. `onChange` runs after every change of the effective settings or of
 * Reduce motion (not for prefs pushes that change neither). A push is newer than whatever the
 * initial `getPrefs` returns.
 */
export function createAmbientSource(
  { api, matchMedia }: AmbientSourceDeps,
  onChange: (state: AmbientState) => void
): AmbientSource {
  let prefs: UiPrefs | undefined
  let pushed = false
  let disposed = false
  let query: MotionQuery | undefined
  try {
    query = matchMedia(REDUCED_MOTION_QUERY)
  } catch (error) {
    console.error('[pixel-office] reduced-motion query failed', error)
  }
  const reduced = (): boolean => query?.matches === true
  let state: AmbientState = {
    settings: effectiveAmbient(undefined, reduced()),
    reducedMotion: reduced(),
    prefsKnown: false
  }

  const update = (): void => {
    if (disposed) return
    const reducedMotion = reduced()
    const next: AmbientState = {
      settings: effectiveAmbient(prefs, reducedMotion),
      reducedMotion,
      prefsKnown: prefs !== undefined
    }
    const changed =
      !sameAmbient(next.settings, state.settings) ||
      next.reducedMotion !== state.reducedMotion ||
      next.prefsKnown !== state.prefsKnown
    state = next
    if (changed) onChange(state)
  }

  const onMotion = (): void => update()
  query?.addEventListener('change', onMotion)
  const unsubscribe = api.onPrefs((next) => {
    pushed = true
    prefs = next
    update()
  })
  api
    .getPrefs()
    .then((current) => {
      if (pushed) return
      prefs = current
      update()
    })
    .catch((error: unknown) => console.error('[pixel-office] getPrefs failed', error))

  return {
    current: () => state,
    dispose: () => {
      disposed = true
      unsubscribe()
      query?.removeEventListener('change', onMotion)
    }
  }
}

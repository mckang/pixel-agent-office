// Ambient settings (office-life US-007, ADR-005 §6, design §2/§9): what the ambient features may
// do, from the preferences and the OS Reduce motion setting. Pure; the engine stores the
// effective value on the world (`setAmbient` in sim.ts) for the routines, particles, lighting
// and sound of later stories to read.
import type { UiPrefs } from '../../shared/types'

export interface AmbientSettings {
  /** Idle routines, chat and particles may run (`ambientLife` and not Reduce motion). */
  life: boolean
  /** Lighting follows the time of day; false → always day. */
  dayNight: boolean
  /** Sound effects may play (US-008). */
  sound: boolean
}

/** Before the preferences are known: the preference defaults (sound off). */
export const DEFAULT_AMBIENT: Readonly<AmbientSettings> = Object.freeze({
  life: true,
  dayNight: true,
  sound: false
})

/**
 * The effective settings: Reduce motion turns ambient life off whatever the preference says
 * (AC3); unknown preferences give the defaults.
 */
export function effectiveAmbient(
  prefs: Pick<UiPrefs, 'ambientLife' | 'dayNight' | 'sound'> | undefined,
  reducedMotion: boolean
): AmbientSettings {
  const base = prefs
    ? { life: prefs.ambientLife, dayNight: prefs.dayNight, sound: prefs.sound }
    : DEFAULT_AMBIENT
  return { life: base.life && !reducedMotion, dayNight: base.dayNight, sound: base.sound }
}

export function sameAmbient(a: AmbientSettings, b: AmbientSettings): boolean {
  return a.life === b.life && a.dayNight === b.dayNight && a.sound === b.sound
}

// office-life US-007: ambient settings — app menu toggles, effective settings (prefs + Reduce
// motion), the renderer source (getPrefs / pushes / live media query) and the engine entry point.
import { describe, expect, it, vi } from 'vitest'
import type { UiPrefs } from '../../src/shared/types'
import { appMenuTemplate, isAppMenuKey, MENU_IDS, MENU_LABELS } from '../../src/main/appMenu'
import {
  DEFAULT_AMBIENT,
  effectiveAmbient,
  type AmbientSettings
} from '../../src/renderer/engine/ambient'
import { createWorld, setAmbient } from '../../src/renderer/engine/sim'
import {
  createAmbientSource,
  REDUCED_MOTION_QUERY,
  type AmbientState,
  type MotionQuery
} from '../../src/renderer/ui/ambientSource'

const PREFS: UiPrefs = {
  notifications: true,
  alwaysOnTop: false,
  compact: false,
  hideTargets: false,
  ambientLife: true,
  dayNight: true,
  sound: false,
  recordSessions: true
}

describe('app menu: View › office toggles', () => {
  type Item = Exclude<ReturnType<typeof appMenuTemplate>[number], undefined>
  const view = (template: Item[]): Item[] => template[3]!.submenu as Item[]
  const base = {
    compact: false,
    alwaysOnTop: false,
    ambientLife: true,
    dayNight: false,
    sound: false,
    recordSessions: true
  }

  it('Ambient Life and Day/Night checkboxes after the window options; Sound hidden', () => {
    const toggled: string[] = []
    const items = view(appMenuTemplate({ ...base, onToggle: (key) => toggled.push(key) }))
    const ids = items.map((i) => i.id ?? i.role ?? i.type)
    expect(ids.slice(0, 6)).toEqual([
      MENU_IDS.compact,
      MENU_IDS.alwaysOnTop,
      'separator',
      MENU_IDS.ambientLife,
      MENU_IDS.dayNight,
      'separator'
    ])
    expect(ids).not.toContain(MENU_IDS.sound)
    const life = items.find((i) => i.id === MENU_IDS.ambientLife)!
    const dayNight = items.find((i) => i.id === MENU_IDS.dayNight)!
    expect(life).toMatchObject({ type: 'checkbox', checked: true, label: 'Ambient Life' })
    expect(dayNight).toMatchObject({ type: 'checkbox', checked: false, label: 'Day/Night' })
    expect(life.accelerator).toBeUndefined()
    ;(life.click as () => void)()
    ;(dayNight.click as () => void)()
    expect(toggled).toEqual(['ambientLife', 'dayNight'])
  })

  it('Reduce motion at build: Ambient Life says it is paused and still toggles', () => {
    const toggled: string[] = []
    const items = view(
      appMenuTemplate({ ...base, reducedMotion: true, onToggle: (key) => toggled.push(key) })
    )
    const life = items.find((i) => i.id === MENU_IDS.ambientLife)!
    expect(life.label).toBe(MENU_LABELS.ambientLifeReducedMotion)
    expect(life.label).toBe('Ambient Life (paused: Reduce motion)')
    ;(life.click as () => void)()
    expect(toggled).toEqual(['ambientLife'])
  })

  it('Sound appears when enabled (US-008)', () => {
    const items = view(
      appMenuTemplate({ ...base, sound: true, soundVisible: true, onToggle: () => undefined })
    )
    expect(items.find((i) => i.id === MENU_IDS.sound)).toMatchObject({
      type: 'checkbox',
      checked: true,
      label: 'Sound'
    })
  })

  it('isAppMenuKey: the menu checkboxes only', () => {
    for (const key of ['compact', 'alwaysOnTop', 'ambientLife', 'dayNight', 'sound']) {
      expect(isAppMenuKey(key)).toBe(true)
    }
    for (const key of ['notifications', 'hideTargets', 'bounds', '__proto__', 'toString', 1]) {
      expect(isAppMenuKey(key)).toBe(false)
    }
  })
})

describe('effectiveAmbient', () => {
  it('unknown prefs → defaults (life, day/night on; sound off)', () => {
    expect(effectiveAmbient(undefined, false)).toEqual({ life: true, dayNight: true, sound: false })
    expect(DEFAULT_AMBIENT).toEqual({ life: true, dayNight: true, sound: false })
  })

  it('follows the prefs', () => {
    expect(effectiveAmbient({ ambientLife: false, dayNight: false, sound: true }, false)).toEqual({
      life: false,
      dayNight: false,
      sound: true
    })
  })

  it('Reduce motion turns life off only', () => {
    expect(effectiveAmbient(PREFS, true)).toEqual({ life: false, dayNight: true, sound: false })
    expect(effectiveAmbient(undefined, true)).toEqual({ life: false, dayNight: true, sound: false })
    expect(effectiveAmbient({ ...PREFS, sound: true }, true).sound).toBe(true)
  })
})

describe('setAmbient', () => {
  it('stores a copy on the world; true only when something changed; no visible change', () => {
    const world = createWorld()
    expect(world.ambient).toEqual(DEFAULT_AMBIENT)
    const version = world.version
    const next: AmbientSettings = { life: false, dayNight: true, sound: false }
    expect(setAmbient(world, next)).toBe(true)
    expect(world.ambient).toEqual(next)
    expect(world.ambient).not.toBe(next)
    expect(setAmbient(world, { ...next })).toBe(false)
    expect(world.version).toBe(version)
  })
})

/** A fake `prefers-reduced-motion` query whose value the test flips. */
function fakeQuery(
  initial: boolean
): MotionQuery & { set: (v: boolean) => void; count: () => number } {
  let matches = initial
  const listeners = new Set<() => void>()
  return {
    get matches() {
      return matches
    },
    addEventListener: (_type, listener) => listeners.add(listener),
    removeEventListener: (_type, listener) => listeners.delete(listener),
    set: (v) => {
      matches = v
      for (const l of [...listeners]) l()
    },
    count: () => listeners.size
  }
}

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function fakeApi(initial: UiPrefs | Error = PREFS) {
  let push: ((prefs: UiPrefs) => void) | undefined
  let resolve: (prefs: UiPrefs) => void = () => undefined
  let reject: (error: Error) => void = () => undefined
  const pending = new Promise<UiPrefs>((ok, fail) => {
    resolve = ok
    reject = fail
  })
  const unsubscribe = vi.fn(() => {
    push = undefined
  })
  return {
    api: {
      getPrefs: () => pending,
      onPrefs: (callback: (prefs: UiPrefs) => void) => {
        push = callback
        return unsubscribe
      }
    },
    answer: async () => {
      if (initial instanceof Error) reject(initial)
      else resolve(initial)
      await pending.catch(() => undefined)
      await Promise.resolve()
    },
    push: (prefs: UiPrefs) => push?.(prefs),
    unsubscribe
  }
}

describe('createAmbientSource', () => {
  it('queries prefers-reduced-motion; defaults until prefs arrive, then the prefs', async () => {
    const api = fakeApi({ ...PREFS, dayNight: false })
    const query = fakeQuery(false)
    const queries: string[] = []
    const seen: AmbientState[] = []
    const source = createAmbientSource(
      {
        api: api.api,
        matchMedia: (q) => {
          queries.push(q)
          return query
        }
      },
      (s) => seen.push(s)
    )
    expect(queries).toEqual([REDUCED_MOTION_QUERY])
    expect(REDUCED_MOTION_QUERY).toBe('(prefers-reduced-motion: reduce)')
    expect(source.current()).toEqual({
      settings: DEFAULT_AMBIENT,
      reducedMotion: false,
      prefsKnown: false
    })
    await api.answer()
    expect(source.current()).toEqual({
      settings: { life: true, dayNight: false, sound: false },
      reducedMotion: false,
      prefsKnown: true
    })
    expect(seen).toHaveLength(1)
  })

  it('a push is newer than the initial answer; unrelated pushes do not notify', async () => {
    const api = fakeApi({ ...PREFS, ambientLife: true })
    const seen: AmbientState[] = []
    const source = createAmbientSource({ api: api.api, matchMedia: () => fakeQuery(false) }, (s) =>
      seen.push(s)
    )
    api.push({ ...PREFS, ambientLife: false })
    await api.answer()
    expect(source.current().settings.life).toBe(false)
    expect(seen).toHaveLength(1)
    api.push({ ...PREFS, ambientLife: false, compact: true, hideTargets: true })
    expect(seen).toHaveLength(1)
    api.push({ ...PREFS, ambientLife: false, sound: true })
    expect(seen.at(-1)!.settings).toEqual({ life: false, dayNight: true, sound: true })
  })

  it('Reduce motion turns life off and back on live (change listener)', async () => {
    const api = fakeApi(PREFS)
    const query = fakeQuery(true)
    const seen: AmbientState[] = []
    const source = createAmbientSource({ api: api.api, matchMedia: () => query }, (s) =>
      seen.push(s)
    )
    expect(source.current()).toMatchObject({ settings: { life: false }, reducedMotion: true })
    await api.answer()
    expect(source.current().settings.life).toBe(false)
    query.set(false)
    expect(seen.at(-1)).toEqual({
      settings: { life: true, dayNight: true, sound: false },
      reducedMotion: false,
      prefsKnown: true
    })
    query.set(true)
    expect(seen.at(-1)).toMatchObject({ settings: { life: false }, reducedMotion: true })
    // With Ambient life off, Reduce motion changes only the reported flag.
    api.push({ ...PREFS, ambientLife: false })
    query.set(false)
    expect(seen.at(-1)).toMatchObject({ settings: { life: false }, reducedMotion: false })
  })

  it('a failed getPrefs keeps the defaults (logged); a later push still applies', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const api = fakeApi(new Error('ipc down'))
    const source = createAmbientSource(
      { api: api.api, matchMedia: () => fakeQuery(false) },
      () => undefined
    )
    await api.answer()
    expect(source.current()).toMatchObject({ settings: DEFAULT_AMBIENT, prefsKnown: false })
    expect(error).toHaveBeenCalledTimes(1)
    api.push({ ...PREFS, dayNight: false })
    expect(source.current().settings.dayNight).toBe(false)
    error.mockRestore()
  })

  it('a throwing matchMedia counts as no Reduce motion (logged)', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const source = createAmbientSource(
      {
        api: fakeApi().api,
        matchMedia: () => {
          throw new Error('no matchMedia')
        }
      },
      () => undefined
    )
    expect(source.current().reducedMotion).toBe(false)
    expect(error).toHaveBeenCalledTimes(1)
    source.dispose()
    error.mockRestore()
  })

  it('dispose removes both listeners and ignores later answers', async () => {
    const api = fakeApi({ ...PREFS, ambientLife: false })
    const query = fakeQuery(false)
    const seen: AmbientState[] = []
    const source = createAmbientSource({ api: api.api, matchMedia: () => query }, (s) =>
      seen.push(s)
    )
    expect(query.count()).toBe(1)
    source.dispose()
    expect(query.count()).toBe(0)
    expect(api.unsubscribe).toHaveBeenCalledTimes(1)
    await api.answer()
    expect(seen).toEqual([])
    expect(source.current().settings).toEqual(DEFAULT_AMBIENT)
  })
})

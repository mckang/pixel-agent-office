// office-life US-007 QA: gaps around the ambience settings not covered by the sde tests —
// upgrading a pre-US-007 preferences file, duplicate / odd keys, Sound absent from both menus
// while the flag is off (even with sound stored on), and the renderer source starting under
// Reduce motion.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Logger } from '../../src/main/logger'
import { appMenuTemplate, MENU_IDS } from '../../src/main/appMenu'
import { createPrefsStore, DEFAULT_PREFS, PREFS_FILE_NAME } from '../../src/main/prefs'
import { TRAY_LABELS, trayModel } from '../../src/main/tray'
import { attentionOf } from '../../src/shared/attention'
import { SOUND_TOGGLE_VISIBLE, type UiPrefs } from '../../src/shared/types'
import { createAmbientSource, type MotionQuery } from '../../src/renderer/ui/ambientSource'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pixel-qa-ambient-'))
  dirs.push(dir)
  return dir
}

function fakeLogger(): Logger & { lines: string[] } {
  const lines: string[] = []
  const log =
    (level: string) =>
    (message: string, meta?: unknown): void => {
      lines.push(`${level} ${message}${meta === undefined ? '' : ` ${JSON.stringify(meta)}`}`)
    }
  return { lines, debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') }
}

const PREFS: UiPrefs = { ...DEFAULT_PREFS }

describe('QA US-007 AC4: loading the new keys', () => {
  it('a pre-US-007 file (no new keys) upgrades silently: defaults on/on/off, old values and bounds kept', () => {
    const dir = tempDir()
    const old = {
      notifications: false,
      alwaysOnTop: true,
      compact: true,
      hideTargets: true,
      bounds: { x: 10, y: 20, width: 800, height: 600 }
    }
    const text = JSON.stringify(old)
    writeFileSync(join(dir, PREFS_FILE_NAME), text, { mode: 0o600 })
    const logger = fakeLogger()
    const prefs = createPrefsStore({ dir, logger }).get()
    expect(prefs).toEqual({
      ...old,
      ambientLife: true,
      dayNight: true,
      sound: false,
      recordSessions: true
    })
    expect(logger.lines).toEqual([])
    expect(readFileSync(join(dir, PREFS_FILE_NAME), 'utf8')).toBe(text)
  })

  it('a duplicate key whose last value is invalid → default (JSON last-wins), one warning', () => {
    const dir = tempDir()
    writeFileSync(
      join(dir, PREFS_FILE_NAME),
      '{"sound": true, "sound": "loud", "dayNight": false}',
      {
        mode: 0o600
      }
    )
    const logger = fakeLogger()
    const prefs = createPrefsStore({ dir, logger }).get()
    expect(prefs).toMatchObject({ sound: false, dayNight: false, ambientLife: true })
    expect(prefs.hideTargets).toBe(false)
    expect(logger.lines).toHaveLength(1)
    expect(logger.lines[0]).toContain('"dropped":["sound"]')
    expect(logger.lines[0]).not.toContain('loud')
  })

  it('case variants of the new keys are unknown keys, not aliases', () => {
    const dir = tempDir()
    writeFileSync(
      join(dir, PREFS_FILE_NAME),
      JSON.stringify({ AmbientLife: false, daynight: false, Sound: true }),
      { mode: 0o600 }
    )
    const logger = fakeLogger()
    const prefs = createPrefsStore({ dir, logger }).get()
    expect(prefs).toEqual({ ...DEFAULT_PREFS })
    expect(logger.lines).toHaveLength(1)
  })

  it('a stored sound=true from a hostile file is honoured only as a boolean (no truthy coercion)', () => {
    for (const value of ['true', 'yes', 1, [true], { on: true }]) {
      const dir = tempDir()
      writeFileSync(join(dir, PREFS_FILE_NAME), JSON.stringify({ sound: value }), { mode: 0o600 })
      expect(createPrefsStore({ dir, logger: fakeLogger() }).get().sound).toBe(false)
    }
  })
})

describe('QA US-007 AC1: Sound is absent everywhere while SOUND_TOGGLE_VISIBLE is false', () => {
  it('the flag is off in this build', () => {
    expect(SOUND_TOGGLE_VISIBLE).toBe(false)
  })

  it('tray: no Sound item even when the sound preference is stored on', () => {
    const model = trayModel(attentionOf({ sessions: {} }, 0), { ...PREFS, sound: true }, {})
    const labels = model.items.map((i) => (i.type === 'item' ? i.label : '---'))
    expect(labels).not.toContain(TRAY_LABELS.sound)
    expect(labels.filter((l) => /sound/i.test(l))).toEqual([])
    // Reduce motion variant too.
    const reduced = trayModel(
      attentionOf({ sessions: {} }, 0),
      { ...PREFS, sound: true },
      {},
      () => false,
      false,
      true
    )
    expect(reduced.items.map((i) => (i.type === 'item' ? i.label : '')).join('|')).not.toMatch(
      /sound/i
    )
  })

  it('app menu: no Sound item (by id or label) even when the sound preference is on', () => {
    const template = appMenuTemplate({
      compact: false,
      alwaysOnTop: false,
      ambientLife: true,
      dayNight: true,
      sound: true,
      recordSessions: true,
      onToggle: () => undefined
    })
    const all: string[] = []
    const walk = (items: unknown): void => {
      if (!Array.isArray(items)) return
      for (const item of items as Array<{ id?: string; label?: string; submenu?: unknown }>) {
        all.push(`${item.id ?? ''}:${item.label ?? ''}`)
        walk(item.submenu)
      }
    }
    walk(template)
    expect(all.some((s) => s.startsWith(`${MENU_IDS.sound}:`))).toBe(false)
    expect(all.some((s) => /sound/i.test(s))).toBe(false)
  })
})

describe('QA US-007 AC3: renderer source started under Reduce motion', () => {
  function motion(initial: boolean): MotionQuery & { set: (v: boolean) => void } {
    let matches = initial
    const listeners = new Set<() => void>()
    return {
      get matches() {
        return matches
      },
      addEventListener: (_t, l) => listeners.add(l),
      removeEventListener: (_t, l) => listeners.delete(l),
      set: (v) => {
        matches = v
        for (const l of [...listeners]) l()
      }
    }
  }

  it('life is off from the first answer, then restored live when Reduce motion turns off', async () => {
    const query = motion(true)
    const seen: boolean[] = []
    const source = createAmbientSource(
      {
        api: { getPrefs: () => Promise.resolve({ ...PREFS }), onPrefs: () => () => undefined },
        matchMedia: () => query
      },
      (state) => seen.push(state.settings.life)
    )
    // Before prefs: defaults, but Reduce motion already wins.
    expect(source.current().settings.life).toBe(false)
    expect(source.current().reducedMotion).toBe(true)
    await Promise.resolve()
    await Promise.resolve()
    expect(source.current()).toMatchObject({ prefsKnown: true, settings: { life: false } })
    query.set(false)
    expect(source.current().settings.life).toBe(true)
    query.set(true)
    expect(source.current().settings.life).toBe(false)
    expect(seen.at(-1)).toBe(false)
    source.dispose()
  })

  it('Reduce motion never changes dayNight or sound', async () => {
    const query = motion(false)
    const source = createAmbientSource(
      {
        api: {
          getPrefs: () => Promise.resolve({ ...PREFS, dayNight: false, sound: true }),
          onPrefs: () => () => undefined
        },
        matchMedia: () => query
      },
      () => undefined
    )
    await Promise.resolve()
    await Promise.resolve()
    query.set(true)
    expect(source.current().settings).toEqual({ life: false, dayNight: false, sound: true })
    query.set(false)
    expect(source.current().settings).toEqual({ life: true, dayNight: false, sound: true })
    source.dispose()
  })
})

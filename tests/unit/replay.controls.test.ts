// replay US-005: recording controls — the `recordSessions` preference, the app menu / tray items,
// writer `reset()`, Delete All Recordings (confirm, allow-listed unlink, store checks) and the
// confirm test override gate.
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  appMenuTemplate,
  DELETE_RECORDINGS_MENU_ID,
  MENU_IDS,
  MENU_LABELS
} from '../../src/main/appMenu'
import { TEST_CONFIRM_DELETE_ENV, testConfirmDeleteFor } from '../../src/main/demo/gate'
import type { Logger } from '../../src/main/logger'
import {
  createPrefsStore,
  DEFAULT_PREFS,
  isUiPrefKey,
  PREFS_FILE_NAME,
  PREFS_MAX_BYTES,
  REFUSED_PREFS,
  uiPrefsOf
} from '../../src/main/prefs'
import {
  createRecordingsControl,
  deleteDayFiles,
  DELETED_MESSAGE
} from '../../src/main/replay/control'
import type { ReplayRecord } from '../../src/main/replay/record'
import { localDay } from '../../src/main/replay/retention'
import {
  createRecorder,
  createRecordingIo,
  createRecordingWriter,
  DISABLED_MESSAGE,
  type DayHandle,
  type RecordingIo
} from '../../src/main/replay/writer'
import { attentionOf } from '../../src/shared/attention'
import { officeToggles, TRAY_LABELS, trayModel } from '../../src/main/tray'
import type { IngestEvent } from '../../src/shared/types'

const T0 = new Date(2026, 11, 14, 12, 0, 0).getTime()
const DAY = localDay(T0)

function spyLogger(): Logger & { calls: Array<[string, string, unknown]> } {
  const calls: Array<[string, string, unknown]> = []
  const at =
    (level: string) =>
    (message: string, meta?: unknown): void => {
      calls.push([level, message, meta])
    }
  return { calls, debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') }
}

const rec = (i: number, t = T0 + i): ReplayRecord => ({ t, k: 'Stop', s: `s-${i}`, p: 'proj' })

const event = (i: number): IngestEvent => ({
  kind: 'Stop',
  name: 'Stop',
  sessionId: `s-${i}`,
  project: 'proj',
  receivedAt: T0 + i
})

let base: string
let dir: string

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'pixel-replay-ctl-'))
  dir = join(base, 'recordings')
})

afterEach(() => {
  vi.useRealTimers()
  rmSync(base, { recursive: true, force: true })
})

const dayLines = (file: string): string[] =>
  existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => line !== '')
    : []

/** A day handle whose writes wait until released; records every write and the close. */
function gatedIo(): {
  io: RecordingIo
  writes: Buffer[]
  closed: () => boolean
  release: () => void
  writeStarted: () => boolean
} {
  const writes: Buffer[] = []
  let closed = false
  let started = false
  let release: () => void = () => {}
  const handle: DayHandle = {
    size: 0,
    write: (data) => {
      started = true
      return new Promise<void>((resolve, reject) => {
        release = () => {
          // Like a real fd: a write on a closed handle fails.
          if (closed) reject(Object.assign(new Error('closed'), { code: 'EBADF' }))
          else {
            writes.push(data)
            resolve()
          }
        }
      })
    },
    close: async () => {
      closed = true
    }
  }
  return {
    io: { ensureDir: async () => {}, openDay: async () => handle },
    writes,
    closed: () => closed,
    release: () => release(),
    writeStarted: () => started
  }
}

describe('preference recordSessions (AC1, AC3)', () => {
  it('is a renderer-visible boolean, on by default', () => {
    expect(isUiPrefKey('recordSessions')).toBe(true)
    expect(DEFAULT_PREFS.recordSessions).toBe(true)
    expect(uiPrefsOf({ ...DEFAULT_PREFS, recordSessions: false }).recordSessions).toBe(false)
  })

  it('persists across a reload; set validates a boolean', () => {
    const first = createPrefsStore({ dir: base })
    expect(first.get().recordSessions).toBe(true)
    first.set('recordSessions', false)
    expect(createPrefsStore({ dir: base }).get().recordSessions).toBe(false)
    const stored = JSON.parse(readFileSync(join(base, PREFS_FILE_NAME), 'utf8')) as unknown
    expect(stored).toMatchObject({ recordSessions: false })
    expect(() => first.set('recordSessions', 'no' as unknown as boolean)).toThrow(TypeError)
  })
})

describe('preference recordSessions fails closed (T2)', () => {
  const file = (): string => join(base, PREFS_FILE_NAME)
  const load = (): {
    prefs: ReturnType<ReturnType<typeof createPrefsStore>['get']>
    lines: string[]
  } => {
    const logger = spyLogger()
    const prefs = createPrefsStore({ dir: base, logger }).get()
    return { prefs, lines: logger.calls.map(([level, message]) => `${level} ${message}`) }
  }

  it('a missing file (first run) → on, nothing logged', () => {
    const { prefs, lines } = load()
    expect(prefs.recordSessions).toBe(true)
    expect(lines).toEqual([])
  })

  it('a valid file without the key (0.7.0 and older) → on, nothing logged', () => {
    writeFileSync(file(), JSON.stringify({ compact: true, hideTargets: false }), { mode: 0o600 })
    const { prefs, lines } = load()
    expect(prefs).toMatchObject({ compact: true, recordSessions: true })
    expect(lines).toEqual([])
  })

  for (const [name, arrange] of [
    ['bad JSON', () => writeFileSync(file(), '{"recordSessions": true, SECRET')],
    ['not a JSON object', () => writeFileSync(file(), '[true]')],
    [
      'a symlink',
      () => {
        const target = join(base, 'target.json')
        writeFileSync(target, JSON.stringify({ recordSessions: true }))
        symlinkSync(target, file())
      }
    ],
    [
      'too large',
      () =>
        writeFileSync(
          file(),
          JSON.stringify({ recordSessions: true, pad: 'x'.repeat(PREFS_MAX_BYTES) })
        )
    ],
    [
      'unreadable (EACCES)',
      () => writeFileSync(file(), JSON.stringify({ recordSessions: true }), { mode: 0o000 })
    ]
  ] as const) {
    it(`a refused file (${name}) → off, with Hide targets on, one warn line naming both`, () => {
      arrange()
      const { prefs, lines } = load()
      expect(prefs).toEqual(REFUSED_PREFS)
      expect(prefs).toMatchObject({ recordSessions: false, hideTargets: true })
      expect(lines).toHaveLength(1)
      expect(lines[0]).toMatch(/^warn .*; using defaults, Hide targets on, recording off$/)
      expect(lines[0]).not.toContain('SECRET')
    })
  }

  it('a refused file owned by another uid → off', () => {
    writeFileSync(file(), JSON.stringify({ recordSessions: true }), { mode: 0o600 })
    const spy = vi.spyOn(process, 'getuid').mockReturnValue(process.getuid!() + 1)
    try {
      expect(load().prefs.recordSessions).toBe(false)
    } finally {
      spy.mockRestore()
    }
  })

  for (const [name, value] of [
    ['"off"', 'off'],
    ['"true"', 'true'],
    ['1', 1],
    ['null', null],
    ['{}', {}]
  ] as const) {
    it(`a readable file with an invalid value (${name}) → off, other keys kept, not rewritten`, () => {
      const text = JSON.stringify({ compact: true, recordSessions: value })
      writeFileSync(file(), text, { mode: 0o600 })
      const { prefs, lines } = load()
      expect(prefs).toEqual({ ...DEFAULT_PREFS, compact: true, recordSessions: false })
      // hideTargets is not affected by an invalid recordSessions.
      expect(prefs.hideTargets).toBe(false)
      expect(lines).toEqual([
        'warn preferences: dropped unknown or invalid keys',
        'warn preferences: recordSessions invalid; recording off'
      ])
      expect(readFileSync(file(), 'utf8')).toBe(text)
    })
  }

  it('the user can turn recording back on after a refusal; the next run reads it', () => {
    writeFileSync(file(), 'not json', { mode: 0o600 })
    const store = createPrefsStore({ dir: base })
    expect(store.get().recordSessions).toBe(false)
    store.set('recordSessions', true)
    expect(load().prefs.recordSessions).toBe(true)
  })
})

describe('app menu and tray items (AC1, AC2)', () => {
  type Item = Exclude<ReturnType<typeof appMenuTemplate>[number], undefined>
  const view = (template: Item[]): Item[] => template[3]!.submenu as Item[]
  const base = {
    compact: false,
    alwaysOnTop: false,
    ambientLife: true,
    dayNight: true,
    sound: false,
    recordSessions: true
  }

  it('View: Record Sessions checkbox and Delete All Recordings… after the office toggles', () => {
    const toggled: string[] = []
    const onDeleteRecordings = vi.fn()
    const items = view(
      appMenuTemplate({ ...base, onToggle: (key) => toggled.push(key), onDeleteRecordings })
    )
    const ids = items.map((i) => i.id ?? i.role ?? i.type)
    const at = ids.indexOf(MENU_IDS.recordSessions)
    expect(ids.slice(at - 3, at + 3)).toEqual([
      MENU_IDS.ambientLife,
      MENU_IDS.dayNight,
      'separator',
      MENU_IDS.recordSessions,
      DELETE_RECORDINGS_MENU_ID,
      'separator'
    ])
    const record = items[at]!
    const remove = items[at + 1]!
    expect(record).toMatchObject({ type: 'checkbox', checked: true, label: 'Record Sessions' })
    expect(remove.label).toBe(MENU_LABELS.deleteRecordings)
    expect(remove.type).toBeUndefined()
    ;(record.click as () => void)()
    ;(remove.click as () => void)()
    expect(toggled).toEqual(['recordSessions'])
    expect(onDeleteRecordings).toHaveBeenCalledTimes(1)
    const off = view(appMenuTemplate({ ...base, recordSessions: false, onToggle: () => {} }))
    expect(off.find((i) => i.id === MENU_IDS.recordSessions)!.checked).toBe(false)
  })

  it('tray: Record sessions toggles the pref; Delete all recordings… is an action', () => {
    expect(officeToggles(false).at(-1)).toEqual(['recordSessions', 'Record sessions'])
    const prefs = { ...DEFAULT_PREFS, recordSessions: false }
    const model = trayModel(attentionOf({ sessions: {} }, 0), prefs, {})
    const items = model.items.filter((i) => i.type === 'item')
    expect(items.find((i) => i.label === TRAY_LABELS.recordSessions)).toMatchObject({
      checked: false,
      action: { type: 'toggle', key: 'recordSessions' }
    })
    expect(items.find((i) => i.label === TRAY_LABELS.deleteRecordings)).toMatchObject({
      enabled: true,
      action: { type: 'deleteRecordings' }
    })
  })
})

describe('writer reset()', () => {
  it('drops queued records at once and closes the open day file (awaited)', async () => {
    const writer = createRecordingWriter({ dir, logger: spyLogger(), flushMs: 10_000 })
    writer.push(rec(1))
    await writer.flush()
    expect(writer.currentDay).toBe(DAY)
    writer.push(rec(2))
    writer.push(rec(3))
    const resetting = writer.reset()
    expect(writer.queued).toBe(0)
    await resetting
    expect(writer.currentDay).toBeUndefined()
    await writer.flush()
    expect(dayLines(join(dir, `${DAY}.ndjson`))).toHaveLength(1)
    // Still usable: records pushed later are written (recording turned back on, no backfill).
    writer.push(rec(4))
    await writer.close()
    expect(dayLines(join(dir, `${DAY}.ndjson`)).map((l) => JSON.parse(l).s)).toEqual(['s-1', 's-4'])
  })

  it('an in-flight batch stops before its next write; its error does not turn recording off', async () => {
    const gate = gatedIo()
    const logger = spyLogger()
    const midnight = new Date(2026, 11, 15, 0, 0, 0).getTime()
    const writer = createRecordingWriter({ dir, logger, io: gate.io })
    // Two day groups in one batch: the second must never be written after the reset.
    writer.push(rec(1, midnight - 1))
    writer.push(rec(2, midnight + 1))
    const flushing = writer.flush()
    await vi.waitFor(() => expect(gate.writeStarted()).toBe(true))
    const resetting = writer.reset(50)
    await resetting // the guard lets reset return while the write still hangs
    gate.release() // the hung write now fails on the closed handle (or completes)
    await flushing
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(gate.writes.length).toBeLessThanOrEqual(1)
    expect(writer.enabled).toBe(true)
    expect(logger.calls.filter(([, m]) => m === DISABLED_MESSAGE)).toEqual([])
    await writer.close(20)
    expect(gate.closed()).toBe(true)
  })

  it('a batch whose day file is still opening is dropped and its handle released', async () => {
    let openDay: (() => void) | undefined
    const close = vi.fn(async () => {})
    const write = vi.fn(async () => {})
    const io: RecordingIo = {
      ensureDir: async () => {},
      openDay: () =>
        new Promise<DayHandle>((resolve) => {
          openDay = () => resolve({ size: 0, write, close })
        })
    }
    const writer = createRecordingWriter({ dir, logger: spyLogger(), io })
    writer.push(rec(1))
    const flushing = writer.flush()
    await vi.waitFor(() => expect(openDay).toBeDefined())
    const resetting = writer.reset()
    openDay!()
    await Promise.all([flushing, resetting])
    expect(write).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledTimes(1)
    expect(writer.currentDay).toBeUndefined()
  })

  it('a dir check that finishes after reset() does not count for the next batch', async () => {
    let finishCheck: (() => void) | undefined
    const ensureDir = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishCheck = resolve
        })
    )
    const handle: DayHandle = { size: 0, write: async () => {}, close: async () => {} }
    const io: RecordingIo = { ensureDir, openDay: async () => handle }
    const writer = createRecordingWriter({ dir, logger: spyLogger(), io })
    writer.push(rec(1))
    const flushing = writer.flush()
    await vi.waitFor(() => expect(finishCheck).toBeDefined())
    await writer.reset(20) // the guard gives up; the check is still pending
    const first = finishCheck!
    finishCheck = undefined
    first() // the stale check completes for the old generation
    await flushing
    writer.push(rec(2))
    const next = writer.flush()
    // The store dir is checked again for the new generation.
    await vi.waitFor(() => expect(ensureDir).toHaveBeenCalledTimes(2))
    finishCheck!()
    await next
    await writer.close(20)
  })

  it('an abandoned open that created an empty file discards it; a non-empty one is only closed', async () => {
    const discard = vi.fn(async () => {})
    const close = vi.fn(async () => {})
    for (const size of [0, 10]) {
      discard.mockClear()
      close.mockClear()
      let resolveOpen: (() => void) | undefined
      const io: RecordingIo = {
        ensureDir: async () => {},
        openDay: () =>
          new Promise<DayHandle>((resolve) => {
            resolveOpen = () => resolve({ size, write: async () => {}, close, discard })
          })
      }
      const writer = createRecordingWriter({ dir, logger: spyLogger(), io })
      writer.push(rec(1))
      const flushing = writer.flush()
      await vi.waitFor(() => expect(resolveOpen).toBeDefined())
      await writer.reset(20)
      resolveOpen!()
      await flushing
      expect(writer.currentDay).toBeUndefined()
      if (size === 0) {
        expect(discard).toHaveBeenCalledTimes(1)
        expect(close).not.toHaveBeenCalled()
      } else {
        expect(discard).not.toHaveBeenCalled()
        expect(close).toHaveBeenCalledTimes(1)
      }
    }
  })

  it('real io discard(): removes only an empty regular file of ours that is still at its path', async () => {
    const io = createRecordingIo()
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const file = join(dir, `${DAY}.ndjson`)

    // Empty and still there: removed.
    await (
      await io.openDay(file)
    ).discard!()
    expect(existsSync(file)).toBe(false)

    // Not empty (something was written): kept.
    const written = await io.openDay(file)
    await written.write(Buffer.from('x\n'))
    await written.discard!()
    expect(readFileSync(file, 'utf8')).toBe('x\n')
    rmSync(file)

    // Replaced at its path after the open: the other file is kept.
    const swapped = await io.openDay(file)
    rmSync(file)
    writeFileSync(file, '')
    await swapped.discard!()
    expect(existsSync(file)).toBe(true)
    rmSync(file)

    // A second hard link appeared: kept.
    const linked = await io.openDay(file)
    linkSync(file, join(dir, 'other'))
    await linked.discard!()
    expect(existsSync(file)).toBe(true)
  })

  it('clears the daily-cap pause; a writer turned off by an error stays off', async () => {
    const writer = createRecordingWriter({ dir, logger: spyLogger(), dayCapBytes: 60 })
    for (let i = 0; i < 5; i++) writer.push(rec(i))
    await writer.flush()
    expect(writer.pausedDay).toBe(DAY)
    await writer.reset()
    expect(writer.pausedDay).toBeUndefined()

    const failing = createRecordingWriter({ dir, logger: spyLogger() })
    failing.disable('EIO')
    await failing.reset()
    expect(failing.enabled).toBe(false)
    failing.push(rec(9))
    expect(failing.queued).toBe(0)
  })
})

describe('recorder: Record sessions off (AC1) and back on (AC3)', () => {
  it('off: nothing more is written from that moment, queued records included; on: only new ones', async () => {
    let on = true
    const recorder = createRecorder({
      dir,
      logger: spyLogger(),
      enabled: () => on,
      flushMs: 10_000
    })
    recorder.record(event(1))
    await recorder.writer.flush()
    recorder.record(event(2)) // queued, not yet written
    on = false
    await recorder.reset()
    recorder.record(event(3))
    expect(recorder.writer.queued).toBe(0)
    await recorder.writer.flush()
    on = true
    recorder.record(event(4))
    await recorder.stop()
    expect(dayLines(join(dir, `${DAY}.ndjson`)).map((l) => JSON.parse(l).s)).toEqual(['s-1', 's-4'])
  })
})

describe('deleteDayFiles', () => {
  it('removes only allow-listed regular files of ours; everything else stays', async () => {
    mkdirSync(dir, { mode: 0o700 })
    writeFileSync(join(dir, '2026-12-13.ndjson'), 'a\n')
    writeFileSync(join(dir, '2026-12-14.ndjson'), 'b\n')
    writeFileSync(join(dir, 'notes.txt'), 'keep')
    writeFileSync(join(dir, '2026-12-14.ndjson.bak'), 'keep')
    mkdirSync(join(dir, '2026-01-01.ndjson'))
    const outside = join(base, 'outside.txt')
    writeFileSync(outside, 'outside')
    symlinkSync(outside, join(dir, '2026-01-02.ndjson'))
    expect(await deleteDayFiles(dir)).toEqual({ deleted: 2 })
    expect(readdirSync(dir).sort()).toEqual([
      '2026-01-01.ndjson',
      '2026-01-02.ndjson',
      '2026-12-14.ndjson.bak',
      'notes.txt'
    ])
    expect(readFileSync(outside, 'utf8')).toBe('outside')
  })

  it('a missing store has nothing to delete', async () => {
    expect(await deleteDayFiles(dir)).toEqual({ deleted: 0 })
  })

  it('refuses a symlinked store dir: nothing in its target is deleted', async () => {
    const target = join(base, 'elsewhere')
    mkdirSync(target)
    writeFileSync(join(target, '2026-12-14.ndjson'), 'x\n')
    symlinkSync(target, dir)
    expect(await deleteDayFiles(dir)).toEqual({ deleted: 0, error: 'ESYMLINK', refused: true })
    expect(readdirSync(target)).toEqual(['2026-12-14.ndjson'])
  })

  it('refuses a store dir of another uid', async () => {
    mkdirSync(dir)
    writeFileSync(join(dir, '2026-12-14.ndjson'), 'x\n')
    const other = (process.getuid?.() ?? 0) + 1
    expect(await deleteDayFiles(dir, other)).toMatchObject({ deleted: 0, error: 'EOWNER' })
    expect(readdirSync(dir)).toEqual(['2026-12-14.ndjson'])
  })
})

describe('Delete All Recordings (AC2)', () => {
  const seed = (): void => {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, '2026-12-13.ndjson'), 'a\n')
    writeFileSync(join(dir, '2026-12-14.ndjson'), 'b\n')
    writeFileSync(join(dir, 'other.txt'), 'keep')
  }

  it('cancel deletes nothing and does not touch the writer', async () => {
    seed()
    const reset = vi.fn(async () => {})
    const before = vi.fn()
    const logger = spyLogger()
    const control = createRecordingsControl({
      dir,
      recorder: { reset },
      confirm: async () => false,
      logger
    })
    control.onBeforeDelete(before)
    expect(await control.deleteAll()).toEqual({ cancelled: true })
    expect(readdirSync(dir).sort()).toEqual(['2026-12-13.ndjson', '2026-12-14.ndjson', 'other.txt'])
    expect(reset).not.toHaveBeenCalled()
    expect(before).not.toHaveBeenCalled()
    expect(logger.calls).toEqual([])
  })

  it('confirmed: listeners first, then reset, then the allow-listed files go; one info line with the count', async () => {
    seed()
    const order: string[] = []
    const logger = spyLogger()
    let deletingDuringReset: boolean | undefined
    const control = createRecordingsControl<string>({
      dir,
      recorder: {
        reset: async () => {
          order.push('reset')
          deletingDuringReset = control.deleting
          expect(readdirSync(dir)).toContain('2026-12-14.ndjson')
        }
      },
      confirm: async (context) => {
        order.push(`confirm:${context}`)
        return true
      },
      logger
    })
    control.onBeforeDelete(() => order.push('before'))
    control.onDeleted((result) => order.push(`after:${JSON.stringify(result)}`))
    expect(await control.deleteAll('win')).toEqual({ deleted: 2 })
    expect(order).toEqual(['confirm:win', 'before', 'reset', 'after:{"deleted":2}'])
    expect(deletingDuringReset).toBe(true)
    expect(control.deleting).toBe(false)
    expect(readdirSync(dir)).toEqual(['other.txt'])
    expect(logger.calls).toEqual([['info', DELETED_MESSAGE, { deleted: 2 }]])
  })

  it('a second request while one runs shares it (one dialog)', async () => {
    seed()
    let answer: ((yes: boolean) => void) | undefined
    const confirm = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          answer = resolve
        })
    )
    const control = createRecordingsControl({
      dir,
      recorder: { reset: async () => {} },
      confirm,
      logger: spyLogger()
    })
    const first = control.deleteAll()
    const second = control.deleteAll()
    await vi.waitFor(() => expect(answer).toBeDefined())
    answer!(true)
    expect(await first).toEqual({ deleted: 2 })
    expect(await second).toEqual({ deleted: 2 })
    expect(confirm).toHaveBeenCalledTimes(1)
    // Done: a later request asks again.
    const third = control.deleteAll()
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(2))
    answer!(false)
    expect(await third).toEqual({ cancelled: true })
  })

  it('a failing dialog or a refused store reports a fixed reason, no path', async () => {
    const logger = spyLogger()
    const failing = createRecordingsControl({
      dir,
      recorder: { reset: async () => {} },
      confirm: async () => {
        throw new Error(`dialog broke at ${dir}`)
      },
      logger
    })
    expect(await failing.deleteAll()).toEqual({ error: 'dialog-failed' })

    const target = join(base, 'elsewhere')
    mkdirSync(target)
    writeFileSync(join(target, '2026-12-14.ndjson'), 'x\n')
    symlinkSync(target, dir)
    const refused = createRecordingsControl({
      dir,
      recorder: { reset: async () => {} },
      confirm: async () => true,
      logger
    })
    expect(await refused.deleteAll()).toEqual({ error: 'store-refused' })
    expect(readdirSync(target)).toEqual(['2026-12-14.ndjson'])
    expect(JSON.stringify(logger.calls)).not.toContain(base)
  })

  it('end to end with a real recorder: queued records are not written after the delete; recording continues if on', async () => {
    const recorder = createRecorder({ dir, logger: spyLogger(), flushMs: 10_000 })
    const control = createRecordingsControl({
      dir,
      recorder,
      confirm: async () => true,
      logger: spyLogger()
    })
    recorder.record(event(1))
    await recorder.writer.flush()
    recorder.record(event(2)) // queued when the delete starts
    expect(await control.deleteAll()).toEqual({ deleted: 1 })
    expect(existsSync(join(dir, `${DAY}.ndjson`))).toBe(false)
    recorder.record(event(3))
    await recorder.stop()
    expect(dayLines(join(dir, `${DAY}.ndjson`)).map((l) => JSON.parse(l).s)).toEqual(['s-3'])
  })
})

describe('testConfirmDeleteFor', () => {
  it('applies only unpackaged with the scene probe; yes / no only', () => {
    const env = (value: string): Record<string, string> => ({ [TEST_CONFIRM_DELETE_ENV]: value })
    expect(testConfirmDeleteFor(env('yes'), false, { scene: true })).toBe(true)
    expect(testConfirmDeleteFor(env('no'), false, { scene: true })).toBe(false)
    expect(testConfirmDeleteFor(env('yes'), true, { scene: true })).toBeUndefined()
    expect(testConfirmDeleteFor(env('yes'), false, { scene: false })).toBeUndefined()
    expect(testConfirmDeleteFor(env('1'), false, { scene: true })).toBeUndefined()
    expect(testConfirmDeleteFor({}, false, { scene: true })).toBeUndefined()
  })
})

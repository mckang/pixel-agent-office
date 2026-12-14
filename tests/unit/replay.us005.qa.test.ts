// QA (replay US-005): recording controls at the risky edges — delete during a flush (in flight,
// hung past reset's guard), records arriving while deleting, partial unlink failure, listener
// order / failures / unsubscribe, delete while recording is off, toggle off mid-flush with the
// real file system, the IPC channel (trusted sender only, renderer arguments ignored), and the
// fail-closed / rollback rules of the `recordSessions` preference.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '../../src/main/logger'
import { createPrefsStore, PREFS_FILE_NAME, PREFS_MAX_BYTES } from '../../src/main/prefs'
import { createRecordingsControl } from '../../src/main/replay/control'
import { localDay } from '../../src/main/replay/retention'
import {
  createRecorder,
  createRecordingIo,
  DISABLED_MESSAGE,
  type DayHandle,
  type RecordingIo
} from '../../src/main/replay/writer'
import { IPC_CHANNELS, UI_PREF_KEYS, type IngestEvent } from '../../src/shared/types'

const mock = vi.hoisted(() => ({
  ipcHandlers: new Map<string, (...args: unknown[]) => unknown>()
}))

vi.mock('electron', () => ({
  app: { on: () => {} },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      mock.ipcHandlers.set(channel, handler)
    }
  }
}))

const { registerIpc } = await import('../../src/main/ipc')

const T0 = new Date(2026, 11, 14, 12, 0, 0).getTime()
const DAY = localDay(T0)
const APP_URL = 'app://pixel-office/index.html'

function spyLogger(): Logger & { calls: Array<[string, string, unknown]> } {
  const calls: Array<[string, string, unknown]> = []
  const at =
    (level: string) =>
    (message: string, meta?: unknown): void => {
      calls.push([level, message, meta])
    }
  return { calls, debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') }
}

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
  base = mkdtempSync(join(tmpdir(), 'pixel-us005-qa-'))
  dir = join(base, 'recordings')
})

afterEach(() => {
  try {
    chmodSync(dir, 0o700)
  } catch {
    // not created
  }
  rmSync(base, { recursive: true, force: true })
})

const dayFile = (): string => join(dir, `${DAY}.ndjson`)
const recordedIds = (): string[] =>
  existsSync(dayFile())
    ? readFileSync(dayFile(), 'utf8')
        .split('\n')
        .filter((l) => l !== '')
        .map((l) => (JSON.parse(l) as { s: string }).s)
    : []

/** Real file system I/O whose openDay / write can be held until released. */
function heldIo(): {
  io: RecordingIo
  holdOpen: () => void
  holdWrite: () => void
  releaseOpen: () => void
  releaseWrite: () => void
  openPending: () => boolean
  writePending: () => boolean
} {
  const real = createRecordingIo()
  let openGate: Promise<void> | undefined
  let openRelease: (() => void) | undefined
  let openWaiting = false
  let writeGate: Promise<void> | undefined
  let writeRelease: (() => void) | undefined
  let writeWaiting = false
  const io: RecordingIo = {
    ensureDir: (d) => real.ensureDir(d),
    openDay: async (path) => {
      if (openGate) {
        openWaiting = true
        await openGate
        openWaiting = false
      }
      const handle = await real.openDay(path)
      const wrapped: DayHandle = {
        get size() {
          return handle.size
        },
        set size(v) {
          handle.size = v
        },
        write: async (data) => {
          if (writeGate) {
            writeWaiting = true
            await writeGate
            writeWaiting = false
          }
          return handle.write(data)
        },
        close: () => handle.close(),
        discard: () => handle.discard!()
      }
      return wrapped
    }
  }
  return {
    io,
    holdOpen: () => {
      openGate = new Promise((r) => (openRelease = r))
    },
    holdWrite: () => {
      writeGate = new Promise((r) => (writeRelease = r))
    },
    releaseOpen: () => {
      openGate = undefined
      openRelease?.()
    },
    releaseWrite: () => {
      writeGate = undefined
      writeRelease?.()
    },
    openPending: () => openWaiting,
    writePending: () => writeWaiting
  }
}

describe('QA: Record sessions off mid-flush (AC1) with the real file system', () => {
  it('records queued behind an in-flight write are never written after the toggle', async () => {
    const held = heldIo()
    let on = true
    const logger = spyLogger()
    const recorder = createRecorder({
      dir,
      logger,
      io: held.io,
      enabled: () => on,
      flushMs: 10_000
    })
    recorder.record(event(1))
    held.holdWrite()
    const flushing = recorder.writer.flush()
    await vi.waitFor(() => expect(held.writePending()).toBe(true))
    recorder.record(event(2)) // queued while the first batch is being written
    recorder.record(event(3))
    on = false
    const resetting = recorder.reset()
    recorder.record(event(4)) // after the toggle: dropped at once
    expect(recorder.writer.queued).toBe(0)
    held.releaseWrite()
    await Promise.all([flushing, resetting])
    await recorder.writer.flush()
    await new Promise((r) => setTimeout(r, 20))
    // s-1 was already being written at the toggle; nothing queued at or after it lands.
    expect(recordedIds()).toEqual(['s-1'])
    expect(recorder.writer.enabled).toBe(true)
    expect(logger.calls.filter(([, m]) => m === DISABLED_MESSAGE)).toEqual([])
    on = true
    recorder.record(event(5))
    await recorder.stop()
    expect(recordedIds()).toEqual(['s-1', 's-5'])
  })

  it('off then on quickly: nothing from the off window is backfilled (AC3)', async () => {
    let on = true
    const recorder = createRecorder({ dir, logger: spyLogger(), enabled: () => on, flushMs: 5 })
    recorder.record(event(1))
    await recorder.writer.flush()
    on = false
    void recorder.reset()
    for (let i = 2; i < 10; i++) recorder.record(event(i))
    on = true
    recorder.record(event(10))
    await recorder.stop()
    expect(recordedIds()).toEqual(['s-1', 's-10'])
  })
})

describe('QA: Delete All Recordings during a flush (AC2)', () => {
  it('a write in flight when the user confirms: the day file is gone afterwards, nothing written into a new one', async () => {
    const held = heldIo()
    const recorder = createRecorder({
      dir,
      logger: spyLogger(),
      io: held.io,
      enabled: () => !control.deleting,
      flushMs: 10_000
    })
    const control = createRecordingsControl({
      dir,
      recorder,
      confirm: async () => true,
      logger: spyLogger()
    })
    recorder.record(event(1))
    await recorder.writer.flush()
    recorder.record(event(2))
    held.holdWrite()
    const flushing = recorder.writer.flush()
    await vi.waitFor(() => expect(held.writePending()).toBe(true))
    recorder.record(event(3)) // queued behind the in-flight write
    const deleting = control.deleteAll()
    await vi.waitFor(() => expect(control.deleting).toBe(true))
    recorder.record(event(4)) // while deleting: dropped (the recorder's enabled() is false)
    expect(recorder.writer.queued).toBe(0)
    held.releaseWrite()
    expect(await deleting).toEqual({ deleted: 1 })
    await flushing
    await recorder.writer.flush()
    expect(existsSync(dayFile())).toBe(false)
    // Recording continues afterwards (it is on): only new events.
    recorder.record(event(5))
    await recorder.stop()
    expect(recordedIds()).toEqual(['s-5'])
  })

  // QA-US005-m1 (MINOR): reset() gives up waiting after 1 s, the delete runs, then the stale
  // open (O_CREAT) re-creates today's day file; the abandoned batch closes it without writing, so
  // an empty 0-byte day file survives a "successful" delete. No record is written (checked first).
  it('a day file still opening when the user confirms, hung past reset’s 1 s guard: no recording file is left behind', async () => {
    const held = heldIo()
    const recorder = createRecorder({
      dir,
      logger: spyLogger(),
      io: held.io,
      enabled: () => !control.deleting,
      flushMs: 10_000
    })
    const control = createRecordingsControl({
      dir,
      recorder,
      confirm: async () => true,
      logger: spyLogger()
    })
    // An older day file exists; today's file is about to be opened.
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, '2026-12-13.ndjson'), '{"old":1}\n', { mode: 0o600 })
    recorder.record(event(1))
    held.holdOpen()
    const flushing = recorder.writer.flush()
    await vi.waitFor(() => expect(held.openPending()).toBe(true))
    const result = await control.deleteAll() // reset waits at most 1 s, then deletes
    expect(result).toEqual({ deleted: 1 })
    held.releaseOpen() // the open finally completes, after the delete
    await flushing
    await recorder.writer.flush()
    // Nothing recorded, and the stale open must not leave a (re-created) day file.
    expect(recordedIds()).toEqual([])
    expect(readdirSync(dir).filter((n) => n.endsWith('.ndjson'))).toEqual([])
    await recorder.stop()
  }, 10_000)

  it('delete while Record sessions is off: files go, and recording stays off afterwards', async () => {
    let on = true
    const recorder = createRecorder({
      dir,
      logger: spyLogger(),
      enabled: () => on && !control.deleting,
      flushMs: 10_000
    })
    const control = createRecordingsControl({
      dir,
      recorder,
      confirm: async () => true,
      logger: spyLogger()
    })
    recorder.record(event(1))
    await recorder.writer.flush()
    on = false
    await recorder.reset()
    expect(await control.deleteAll()).toEqual({ deleted: 1 })
    recorder.record(event(2))
    await recorder.writer.flush()
    await recorder.stop()
    expect(existsSync(dayFile())).toBe(false)
  })

  it('an unlink that fails: keeps going, reports delete-failed with the count, no path in the log', async () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, '2026-12-13.ndjson'), 'a\n')
    writeFileSync(join(dir, '2026-12-14.ndjson'), 'b\n')
    chmodSync(dir, 0o500) // r-x: unlink fails with EACCES
    const logger = spyLogger()
    const after = vi.fn()
    const control = createRecordingsControl({
      dir,
      recorder: { reset: async () => {} },
      confirm: async () => true,
      logger
    })
    control.onDeleted(after)
    const result = await control.deleteAll()
    chmodSync(dir, 0o700)
    expect(result).toEqual({ error: 'delete-failed' })
    expect(after).toHaveBeenCalledWith({ error: 'delete-failed' })
    expect(logger.calls).toEqual([
      ['warn', 'recordings not deleted', { reason: 'EACCES', deleted: 0 }]
    ])
    expect(JSON.stringify(logger.calls)).not.toContain(base)
    expect(control.deleting).toBe(false)
  })

  it('listeners: before fires before reset/unlink, after with the result; a throwing listener does not stop it; unsubscribe works', async () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, '2026-12-14.ndjson'), 'b\n')
    const order: string[] = []
    const control = createRecordingsControl({
      dir,
      recorder: {
        reset: async () => {
          order.push(`reset:${existsSync(join(dir, '2026-12-14.ndjson'))}`)
        }
      },
      confirm: async () => true,
      logger: spyLogger()
    })
    control.onBeforeDelete(() => {
      order.push('before-throws')
      throw new Error('controller broke')
    })
    control.onBeforeDelete(() => order.push(`before:${existsSync(join(dir, '2026-12-14.ndjson'))}`))
    const gone = vi.fn()
    const unsubscribe = control.onDeleted(gone)
    control.onDeleted((r) => {
      order.push(`after:${JSON.stringify(r)}`)
      throw new Error('index broke')
    })
    unsubscribe()
    expect(await control.deleteAll()).toEqual({ deleted: 1 })
    expect(order).toEqual(['before-throws', 'before:true', 'reset:true', 'after:{"deleted":1}'])
    expect(gone).not.toHaveBeenCalled()
  })

  it('a second request during the deletion phase (after confirm) shares the run', async () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, '2026-12-14.ndjson'), 'b\n')
    let releaseReset: (() => void) | undefined
    const confirm = vi.fn(async () => true)
    const control = createRecordingsControl({
      dir,
      recorder: { reset: () => new Promise<void>((r) => (releaseReset = r)) },
      confirm,
      logger: spyLogger()
    })
    const first = control.deleteAll()
    await vi.waitFor(() => expect(releaseReset).toBeDefined())
    const second = control.deleteAll()
    releaseReset!()
    expect(await first).toEqual({ deleted: 1 })
    expect(await second).toEqual({ deleted: 1 })
    expect(confirm).toHaveBeenCalledTimes(1)
  })

  it('a confirm answering something other than true (e.g. "yes") cancels', async () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, '2026-12-14.ndjson'), 'b\n')
    const control = createRecordingsControl({
      dir,
      recorder: { reset: async () => {} },
      confirm: async () => 'yes' as unknown as boolean,
      logger: spyLogger()
    })
    expect(await control.deleteAll()).toEqual({ cancelled: true })
    expect(readdirSync(dir)).toEqual(['2026-12-14.ndjson'])
  })
})

describe('QA: pixel:recordings-delete IPC', () => {
  const setup = (): { deleteAll: ReturnType<typeof vi.fn>; warns: unknown[] } => {
    mock.ipcHandlers.clear()
    const warns: unknown[] = []
    const deleteAll = vi.fn(async () => ({ deleted: 3 }))
    registerIpc({
      bus: { on: () => {} } as never,
      getStatus: async () => ({}) as never,
      appUrl: () => APP_URL,
      logger: {
        debug: () => {},
        info: () => {},
        warn: (m: string, meta?: unknown) => warns.push([m, meta]),
        error: () => {}
      },
      hooks: {} as never,
      state: { getState: () => ({}) as never, subscribe: () => () => {} },
      counters: { snapshot: () => ({}) as never },
      prefs: { get: () => ({}) as never, set: () => ({}) as never, onChange: () => () => {} },
      mutes: { set: () => true as never, isMuted: () => false, onChange: () => () => {} },
      recordings: { deleteAll }
    } as never)
    return { deleteAll, warns }
  }

  it('the app page gets the result; its sender is passed, renderer arguments are ignored', async () => {
    const { deleteAll } = setup()
    const handler = mock.ipcHandlers.get(IPC_CHANNELS.recordingsDelete)
    expect(handler).toBeDefined()
    const sender = { id: 1 }
    const result = await handler!(
      { sender, senderFrame: { url: APP_URL } },
      { confirmed: true },
      '/etc'
    )
    expect(result).toEqual({ deleted: 3 })
    expect(deleteAll).toHaveBeenCalledTimes(1)
    expect(deleteAll).toHaveBeenCalledWith(sender)
  })

  it('an untrusted sender is refused before anything is asked or deleted', () => {
    const { deleteAll, warns } = setup()
    const handler = mock.ipcHandlers.get(IPC_CHANNELS.recordingsDelete)!
    for (const url of ['https://evil.example/', 'file:///tmp/x.html', undefined]) {
      expect(() => handler({ sender: {}, senderFrame: url ? { url } : undefined })).toThrow(
        'forbidden sender'
      )
    }
    expect(deleteAll).not.toHaveBeenCalled()
    expect(warns).toHaveLength(3)
  })
})

describe('QA: recordSessions preference edges (AC1, AC4, fail closed)', () => {
  const prefsFile = (): string => join(base, PREFS_FILE_NAME)

  it('a refused file followed by an unrelated toggle persists recording off (like Hide targets)', () => {
    writeFileSync(prefsFile(), '{ not json')
    const store = createPrefsStore({ dir: base, logger: spyLogger() })
    expect(store.get().recordSessions).toBe(false)
    store.set('sound', true)
    const raw = JSON.parse(readFileSync(prefsFile(), 'utf8')) as Record<string, unknown>
    expect(raw.recordSessions).toBe(false)
    expect(createPrefsStore({ dir: base, logger: spyLogger() }).get().recordSessions).toBe(false)
  })

  it('an invalid value with an unrelated toggle: the rewritten file keeps recording off', () => {
    writeFileSync(prefsFile(), JSON.stringify({ recordSessions: 'false', sound: false }))
    const store = createPrefsStore({ dir: base, logger: spyLogger() })
    expect(store.get().recordSessions).toBe(false)
    store.set('sound', true)
    expect(createPrefsStore({ dir: base, logger: spyLogger() }).get()).toMatchObject({
      recordSessions: false,
      sound: true
    })
  })

  it('onChange reports recordSessions with the new value (what index.ts reset() follows)', () => {
    const store = createPrefsStore({ dir: base, logger: spyLogger() })
    const seen: Array<[string, boolean]> = []
    store.onChange((next, changed) => seen.push([changed, next.recordSessions]))
    store.set('recordSessions', false)
    store.set('recordSessions', true)
    expect(seen).toEqual([
      ['recordSessions', false],
      ['recordSessions', true]
    ])
  })

  it('AC4: the file this version writes holds only boolean UI keys, recordSessions included, far below the size limit', () => {
    const store = createPrefsStore({ dir: base, logger: spyLogger() })
    for (const key of UI_PREF_KEYS) store.set(key, true)
    store.set('recordSessions', false)
    const text = readFileSync(prefsFile(), 'utf8')
    const raw = JSON.parse(text) as Record<string, unknown>
    expect(raw.recordSessions).toBe(false)
    expect(Buffer.byteLength(text)).toBeLessThan(PREFS_MAX_BYTES / 100)
  })
})

// replay US-002: the session index (row rules, caps, lazy build, incremental updates, merge of
// records written during a build, reset on delete, pruned / corrupt files), the opaque listing
// handles, the writer's `onWritten` offsets, and the `pixel:recordings-list` IPC channel.
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '../../src/main/logger'
import { encodeRecord, type ReplayRecord } from '../../src/main/replay/record'
import { localDay } from '../../src/main/replay/retention'
import {
  createRecordingsListing,
  createSessionIndex,
  LIST_MAX_ROWS,
  QUIET_AFTER_MS,
  type RecordingsListing,
  type SessionIndex
} from '../../src/main/replay/sessionIndex'
import { createRecordingWriter } from '../../src/main/replay/writer'
import { IPC_CHANNELS } from '../../src/shared/types'

const mock = vi.hoisted(() => ({
  ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
  windows: [] as unknown[]
}))

vi.mock('electron', () => ({
  app: { on: () => {} },
  BrowserWindow: { getAllWindows: () => mock.windows },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      mock.ipcHandlers.set(channel, handler)
    }
  }
}))

const { registerIpc } = await import('../../src/main/ipc')

const T0 = new Date(2026, 11, 14, 12, 0, 0).getTime()
const DAY = localDay(T0)
const PREV = localDay(T0 - 86_400_000)
const MIN = 60_000

let base: string
let dir: string

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'pixel-index-'))
  dir = join(base, 'recordings')
  mkdirSync(dir, { mode: 0o700 })
})

afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

const rec = (
  s: string,
  t: number,
  k: ReplayRecord['k'],
  extra: Partial<ReplayRecord> = {}
): ReplayRecord => ({ t, k, s, p: 'alpha', ...extra })

function writeDay(day: string, records: ReplayRecord[], extra = ''): void {
  writeFileSync(join(dir, `${day}.ndjson`), records.map(encodeRecord).join('') + extra, {
    mode: 0o600
  })
}

function index(
  options: { live?: string[]; now?: number; maxSessions?: number } = {}
): SessionIndex {
  return createSessionIndex({
    dir,
    isLive: (id) => (options.live ?? []).includes(id),
    now: () => options.now ?? T0 + 60 * MIN,
    ...(options.maxSessions !== undefined && { maxSessions: options.maxSessions })
  })
}

describe('session rows (AC1)', () => {
  it('ended, live and quiet sessions with agents, waits, events and days; newest first', async () => {
    writeDay(PREV, [rec('s-old', T0 - 86_400_000 + 1000, 'SessionStart', { p: '' })])
    writeDay(DAY, [
      rec('s-old', T0 - 30 * MIN, 'UserPromptSubmit', { p: 'old-project' }),
      rec('s-old', T0 - 29 * MIN, 'SessionEnd', { p: '' }),
      rec('s-live', T0, 'SessionStart'),
      rec('s-live', T0 + MIN, 'SubagentStart', { a: 'a1' }),
      rec('s-live', T0 + 2 * MIN, 'PreToolUse', { a: 'a2', tool: 'Bash' }),
      rec('s-live', T0 + 3 * MIN, 'SubagentStop', { a: 'a1' }),
      rec('s-live', T0 + 4 * MIN, 'SubagentStart', { a: 'a3' }),
      rec('s-live', T0 + 5 * MIN, 'Notification', { n: 'permission_prompt' }),
      rec('s-live', T0 + 6 * MIN, 'Notification', { n: 'idle_prompt' }),
      rec('s-live', T0 + 7 * MIN, 'Notification', { n: 'permission_prompt', a: 'a2' }),
      rec('s-quiet', T0 + 10 * MIN, 'UserPromptSubmit', { p: 'beta' }),
      rec('s-recent', T0 + 55 * MIN, 'UserPromptSubmit', { p: 'gamma' })
    ])
    const listing = await index({ live: ['s-live', 's-old'] }).list()
    expect(listing.error).toBeUndefined()
    expect(listing.total).toBe(4)
    expect(listing.sessions.map((s) => s.sessionId)).toEqual([
      's-recent',
      's-quiet',
      's-live',
      's-old'
    ])
    const [recent, quiet, live, old] = listing.sessions
    expect(live).toMatchObject({
      project: 'alpha',
      first: T0,
      last: T0 + 7 * MIN,
      ended: false,
      live: true,
      quiet: false,
      // main + a1 + a2 at once, then a3 joined after a1 left: never more than 3.
      agents: 3,
      waits: 2,
      events: 8,
      days: [DAY],
      partial: false
    })
    // SessionEnd wins over the live store; the project is the latest non-empty one.
    expect(old).toMatchObject({
      project: 'old-project',
      ended: true,
      live: false,
      quiet: false,
      agents: 1,
      events: 3,
      days: [PREV, DAY]
    })
    expect(quiet).toMatchObject({ project: 'beta', ended: false, live: false, quiet: true })
    // Not live, not ended and < 10 min: no flag (the listing shows it as "quiet" without "live").
    expect(recent).toMatchObject({ ended: false, live: false, quiet: false })
    expect(T0 + 60 * MIN - (T0 + 10 * MIN)).toBeGreaterThanOrEqual(QUIET_AFTER_MS)
  })

  it('activity after a SessionEnd (a resumed id) un-ends the session', async () => {
    writeDay(DAY, [
      rec('s1', T0, 'SessionStart'),
      rec('s1', T0 + MIN, 'SessionEnd'),
      rec('s1', T0 + 2 * MIN, 'UserPromptSubmit')
    ])
    const [session] = (await index({ live: ['s1'] }).list()).sessions
    expect(session).toMatchObject({ ended: false, live: true, events: 3 })
  })

  it('subagents at once are capped like the live reducer (32 + main)', async () => {
    const records = Array.from({ length: 60 }, (_, i) =>
      rec('s1', T0 + i, 'SubagentStart', { a: `a${i}` })
    )
    writeDay(DAY, records)
    const [session] = (await index().list()).sessions
    expect(session!.agents).toBe(33)
  })

  it('caps the list at 200 newest and reports the total', async () => {
    writeDay(
      DAY,
      Array.from({ length: 230 }, (_, i) => rec(`s${i}`, T0 + i * 1000, 'UserPromptSubmit'))
    )
    const listing = await index().list()
    expect(listing.total).toBe(230)
    expect(listing.sessions).toHaveLength(LIST_MAX_ROWS)
    expect(listing.sessions[0]!.sessionId).toBe('s229')
    expect(listing.sessions[199]!.sessionId).toBe('s30')
  })

  it('keeps at most maxSessions (+ slack) in memory, dropping the least recently active', async () => {
    writeDay(
      DAY,
      Array.from({ length: 100 }, (_, i) => rec(`s${i}`, T0 + i * 1000, 'UserPromptSubmit'))
    )
    const listing = await index({ maxSessions: 10 }).list()
    expect(listing.total).toBeLessThanOrEqual(12)
    expect(listing.sessions[0]!.sessionId).toBe('s99')
    expect(listing.sessions.map((s) => s.sessionId)).not.toContain('s0')
  })
})

describe('corrupt, pruned and refused stores (AC5)', () => {
  it('skips corrupt and oversize lines; a session with only bad lines is omitted', async () => {
    const good = encodeRecord(rec('s1', T0, 'UserPromptSubmit'))
    const bad = [
      '{"t":1,"k":"Nope","s":"bad","p":""}',
      '{"t":1765000000000,"k":"Stop","s":"../etc/passwd","p":""}',
      `{"t":1765000000000,"k":"Stop","s":"big","p":"${'x'.repeat(3000)}"}`,
      'not json',
      '{"t":1765000000000,"k":"Sto'
    ].join('\n')
    writeFileSync(join(dir, `${DAY}.ndjson`), `${good}${bad}`, { mode: 0o600 })
    const listing = await index().list()
    expect(listing.sessions.map((s) => s.sessionId)).toEqual(['s1'])
    expect(listing.error).toBeUndefined()
  })

  it('a session whose files were all pruned is omitted; one partly pruned is marked partial', async () => {
    writeDay(PREV, [rec('s-gone', T0 - 86_400_000, 'Stop'), rec('s-span', T0 - 86_400_000, 'Stop')])
    writeDay(DAY, [rec('s-span', T0, 'Stop'), rec('s-here', T0, 'Stop')])
    const idx = index()
    expect((await idx.list()).total).toBe(3)
    unlinkSync(join(dir, `${PREV}.ndjson`))
    const listing = await idx.list()
    expect(listing.sessions.map((s) => [s.sessionId, s.partial])).toEqual([
      ['s-here', false],
      ['s-span', true]
    ])
    expect(listing.total).toBe(2)
  })

  it('a missing store lists nothing; a symlinked store is refused with a fixed error', async () => {
    rmSync(dir, { recursive: true })
    expect(await index().list()).toEqual({ sessions: [], total: 0 })
    const elsewhere = join(base, 'elsewhere')
    mkdirSync(elsewhere)
    writeFileSync(join(elsewhere, `${DAY}.ndjson`), encodeRecord(rec('s1', T0, 'Stop')))
    symlinkSync(elsewhere, dir)
    expect(await index().list()).toEqual({ sessions: [], total: 0, error: 'store-refused' })
  })
})

describe('lazy build and incremental updates', () => {
  it('builds on the first listing only; written records are added afterwards', async () => {
    writeDay(DAY, [rec('s1', T0, 'SessionStart')])
    const idx = index()
    // Before the first listing: nothing kept (the build reads them from disk).
    idx.add([rec('s1', T0 + 1, 'Stop')], DAY, [1])
    expect(idx.built).toBe(false)
    expect((await idx.list()).sessions[0]!.events).toBe(1)
    expect(idx.built).toBe(true)
    idx.add([rec('s1', T0 + MIN, 'Stop'), rec('s2', T0 + 2 * MIN, 'SessionStart')], DAY, [0, 0])
    const listing = await idx.list()
    expect(listing.sessions.map((s) => [s.sessionId, s.events])).toEqual([
      ['s2', 1],
      ['s1', 2]
    ])
  })

  it('records written during a build are merged once: those the build read are not doubled', async () => {
    const onDisk = [rec('s1', T0, 'SessionStart'), rec('s1', T0 + 1, 'UserPromptSubmit')]
    writeDay(DAY, onDisk)
    const size = statSync(join(dir, `${DAY}.ndjson`)).size
    const ends = [encodeRecord(onDisk[0]!).length - 1, size - 1]
    const idx = index()
    const listing = idx.list()
    // Reported by the writer while the build runs: the two above (already in the file the
    // build reads) and one appended after the build's size check.
    idx.add(onDisk, DAY, ends)
    idx.add([rec('s1', T0 + 2, 'Stop')], DAY, [size + 40])
    idx.add([rec('s2', T0 + 3, 'Stop')], PREV, [40])
    const result = await listing
    expect(result.sessions.find((s) => s.sessionId === 's1')!.events).toBe(3)
    // s2's day file does not exist (pruned, or the build listed before it was created).
    expect(result.sessions.find((s) => s.sessionId === 's2')).toBeUndefined()
  })

  it('too many records written during a build: the next listing rebuilds from disk', async () => {
    writeDay(DAY, [rec('s1', T0, 'SessionStart')])
    const idx = createSessionIndex({ dir, isLive: () => false, pendingMax: 2 })
    const listing = idx.list()
    idx.add(
      [rec('s1', T0 + 1, 'Stop'), rec('s1', T0 + 2, 'Stop'), rec('s1', T0 + 3, 'Stop')],
      DAY,
      [1000, 1001, 1002]
    )
    appendFileSync(join(dir, `${DAY}.ndjson`), encodeRecord(rec('s1', T0 + 1, 'Stop')))
    const result = await listing
    // Retried within the same listing: the second build reads the appended record from disk.
    expect(result.sessions[0]!.events).toBe(2)
    expect(idx.built).toBe(true)
  })

  it('reset (all recordings deleted) abandons a running build and starts afresh', async () => {
    writeDay(DAY, [rec('s1', T0, 'SessionStart')])
    const idx = index()
    const listing = idx.list()
    idx.reset()
    rmSync(join(dir, `${DAY}.ndjson`))
    writeDay(DAY, [rec('s2', T0, 'SessionStart')])
    expect((await listing).sessions.map((s) => s.sessionId)).toEqual(['s2'])
    // After a built index is reset, the next listing rebuilds from what is on disk.
    rmSync(join(dir, `${DAY}.ndjson`))
    idx.reset()
    expect(idx.built).toBe(false)
    idx.add([rec('s3', T0, 'Stop')], DAY, [0])
    expect(await idx.list()).toEqual({ sessions: [], total: 0 })
  })

  it('does not block the event loop between files', async () => {
    for (let d = 0; d < 5; d++) {
      const day = localDay(T0 - d * 86_400_000)
      writeDay(
        day,
        Array.from({ length: 3000 }, (_, i) => rec(`s${d}-${i % 9}`, T0 + i, 'PreToolUse'))
      )
    }
    let ticks = 0
    const timer = setInterval(() => ticks++, 0)
    await index().list()
    clearInterval(timer)
    expect(ticks).toBeGreaterThan(2)
  })
})

describe('writer onWritten (the index follows the store)', () => {
  const quiet: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }

  it('reports each record with its end offset in the day file', async () => {
    writeFileSync(join(dir, `${DAY}.ndjson`), 'torn-tail', { mode: 0o600 })
    const seen: Array<[ReplayRecord, string, number]> = []
    const writer = createRecordingWriter({
      dir,
      logger: quiet,
      flushMs: 60_000,
      onWritten: (records, day, ends) => records.forEach((r, i) => seen.push([r, day, ends[i]!]))
    })
    writer.push(rec('s1', T0, 'SessionStart'))
    writer.push(rec('s1', T0 + 1, 'Stop', { p: 'ünïcødé' }))
    await writer.flush()
    writer.push(rec('s2', T0 + 2, 'Stop'))
    await writer.flush()
    await writer.close()
    const file = readFileSync(join(dir, `${DAY}.ndjson`))
    expect(seen.map(([r]) => r.s)).toEqual(['s1', 's1', 's2'])
    for (const [record, day, end] of seen) {
      expect(day).toBe(DAY)
      expect(file[end - 1]).toBe(0x7d) // '}'
      expect(file[end]).toBe(0x0a) // its newline
      const start = file.lastIndexOf(0x0a, end - 1) + 1
      expect(JSON.parse(file.subarray(start, end).toString('utf8'))).toMatchObject({
        s: record.s,
        t: record.t
      })
    }
    // The index merge rule: a record counts as read when its end ≤ the size read.
    expect(seen.at(-1)![2]).toBe(file.length - 1)
  })

  it('is not called for a batch abandoned by reset()', async () => {
    const onWritten = vi.fn()
    let release: () => void = () => {}
    const writer = createRecordingWriter({
      dir,
      logger: quiet,
      flushMs: 60_000,
      onWritten,
      io: {
        ensureDir: async () => {},
        openDay: async () => ({
          size: 0,
          write: () => new Promise<void>((resolve) => (release = resolve)),
          close: async () => {}
        })
      }
    })
    writer.push(rec('s1', T0, 'Stop'))
    const flushing = writer.flush()
    await new Promise((r) => setTimeout(r, 5))
    const reset = writer.reset(50)
    release()
    await flushing
    await reset
    expect(onWritten).not.toHaveBeenCalled()
  })

  it('a throwing callback never breaks the writer', async () => {
    const writer = createRecordingWriter({
      dir,
      logger: quiet,
      flushMs: 60_000,
      onWritten: () => {
        throw new Error('boom')
      }
    })
    writer.push(rec('s1', T0, 'Stop'))
    await writer.flush()
    expect(writer.enabled).toBe(true)
    expect(writer.stats().written).toBe(1)
    await writer.close()
  })
})

describe('listing handles (AC4)', () => {
  const listingOf = (idx: SessionIndex, recording = true): RecordingsListing =>
    createRecordingsListing({ index: idx, recording: () => recording })

  it('rows carry handles, display text and no session id or day name', async () => {
    writeDay(DAY, [
      rec('secret-session-id', T0, 'SessionStart', { p: 'proj‮\u0007name' }),
      rec('secret-session-id', T0 + 5 * MIN, 'Notification', { n: 'permission_prompt', p: '' }),
      rec('other', T0 + 6 * MIN, 'SessionEnd')
    ])
    const listing = listingOf(index({ live: ['secret-session-id'] }))
    const result = await listing.list()
    expect(result.recording).toBe(true)
    expect(result.total).toBe(2)
    expect(result.rows[0]).toEqual({
      handle: expect.any(Number),
      project: 'alpha',
      startedAt: T0 + 6 * MIN,
      durationMs: 0,
      agents: 1,
      waits: 0,
      state: 'ended',
      events: 1
    })
    expect(result.rows[1]).toMatchObject({
      project: 'projname',
      durationMs: 5 * MIN,
      waits: 1,
      state: 'live',
      events: 2
    })
    const json = JSON.stringify(result)
    expect(json).not.toContain('secret-session-id')
    expect(json).not.toContain(DAY)
    expect(json).not.toContain(dir)
    expect(Object.keys(result).sort()).toEqual(['recording', 'recordingState', 'rows', 'total'])
    for (const row of result.rows) {
      expect(Object.keys(row).sort()).toEqual(
        [
          'agents',
          'durationMs',
          'events',
          'handle',
          'project',
          'startedAt',
          'state',
          'waits'
        ].sort()
      )
    }
    // Main maps a handle back for the replay controller.
    expect(listing.resolve(result.rows[1]!.handle)).toMatchObject({
      sessionId: 'secret-session-id',
      days: [DAY],
      live: true
    })
  })

  it('old handles stop resolving after a new listing or a delete; junk never resolves', async () => {
    writeDay(DAY, [rec('s1', T0, 'Stop')])
    const listing = listingOf(index())
    const first = (await listing.list()).rows[0]!.handle
    const second = (await listing.list()).rows[0]!.handle
    expect(second).not.toBe(first)
    expect(listing.resolve(first)).toBeUndefined()
    expect(listing.resolve(second)?.sessionId).toBe('s1')
    for (const junk of [String(second), second + 0.5, -1, 0, NaN, null, undefined, {}, [second]]) {
      expect(listing.resolve(junk)).toBeUndefined()
    }
    listing.reset()
    expect(listing.resolve(second)).toBeUndefined()
  })

  it('marks partial sessions unavailable, reports recording off and fixed errors', async () => {
    writeDay(PREV, [rec('s1', T0 - 86_400_000, 'Stop')])
    writeDay(DAY, [rec('s1', T0, 'Stop')])
    const idx = index()
    const listing = listingOf(idx, false)
    await listing.list()
    unlinkSync(join(dir, `${PREV}.ndjson`))
    const result = await listing.list()
    expect(result.recording).toBe(false)
    expect(result.rows[0]!.unavailable).toBe(true)
    rmSync(dir, { recursive: true })
    symlinkSync(base, dir)
    expect(await listing.list()).toEqual({
      rows: [],
      total: 0,
      recording: false,
      recordingState: 'off',
      error: 'store-refused'
    })
  })

  it('a throwing recording getter reads as off', async () => {
    const listing = createRecordingsListing({
      index: index(),
      recording: () => {
        throw new Error('x')
      }
    })
    expect((await listing.list()).recording).toBe(false)
  })
})

describe('pixel:recordings-list IPC (AC4)', () => {
  const APP_URL = 'app://pixel-office/index.html'
  const setup = (): { list: ReturnType<typeof vi.fn>; warns: unknown[] } => {
    mock.ipcHandlers.clear()
    const warns: unknown[] = []
    const list = vi.fn(async () => ({ rows: [], total: 0, recording: true }))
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
      recordings: { deleteAll: async () => ({ deleted: 0 }), list }
    } as never)
    return { list, warns }
  }

  it('answers the app page; renderer arguments are ignored', async () => {
    const { list } = setup()
    const handler = mock.ipcHandlers.get(IPC_CHANNELS.recordingsList)!
    expect(handler).toBeDefined()
    const result = await handler({ sender: {}, senderFrame: { url: APP_URL } }, '../../etc', 5)
    expect(result).toEqual({ rows: [], total: 0, recording: true })
    expect(list).toHaveBeenCalledWith()
  })

  it('refuses an untrusted sender before listing', () => {
    const { list, warns } = setup()
    const handler = mock.ipcHandlers.get(IPC_CHANNELS.recordingsList)!
    for (const url of ['https://evil.example/', 'file:///tmp/x.html', undefined]) {
      expect(() => handler({ sender: {}, senderFrame: url ? { url } : undefined })).toThrow(
        'forbidden sender'
      )
    }
    expect(list).not.toHaveBeenCalled()
    expect(warns).toEqual(
      Array(3).fill(['rejected IPC from untrusted sender', { channel: 'pixel:recordings-list' }])
    )
  })

  it('is not served without a list function', () => {
    mock.ipcHandlers.clear()
    registerIpc({
      bus: { on: () => {} } as never,
      getStatus: async () => ({}) as never,
      appUrl: () => APP_URL,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      hooks: {} as never,
      state: { getState: () => ({}) as never, subscribe: () => () => {} },
      counters: { snapshot: () => ({}) as never },
      prefs: { get: () => ({}) as never, set: () => ({}) as never, onChange: () => () => {} },
      mutes: { set: () => true as never, isMuted: () => false, onChange: () => () => {} },
      recordings: { deleteAll: async () => ({ deleted: 0 }) }
    } as never)
    expect(mock.ipcHandlers.has(IPC_CHANNELS.recordingsList)).toBe(false)
  })
})

describe('pixel:recordings-changed push (QA-US002-M1)', () => {
  const APP_URL = 'app://pixel-office/index.html'
  const windowAt = (url: string, destroyed = false): { sent: unknown[][]; webContents: object } => {
    const sent: unknown[][] = []
    return {
      sent,
      webContents: {
        isDestroyed: () => destroyed,
        getURL: () => url,
        send: (...args: unknown[]) => sent.push(args)
      }
    }
  }
  const setup = (onChange?: (listener: () => void) => void): void => {
    mock.ipcHandlers.clear()
    registerIpc({
      bus: { on: () => {} } as never,
      getStatus: async () => ({}) as never,
      appUrl: () => APP_URL,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      hooks: {} as never,
      state: { getState: () => ({}) as never, subscribe: () => () => {} },
      counters: { snapshot: () => ({}) as never },
      prefs: { get: () => ({}) as never, set: () => ({}) as never, onChange: () => () => {} },
      mutes: { set: () => true as never, isMuted: () => false, onChange: () => () => {} },
      recordings: {
        deleteAll: async () => ({ deleted: 0 }),
        list: async () => ({ rows: [], total: 0, recording: true }),
        ...(onChange && { onChange })
      }
    } as never)
  }
  afterEach(() => {
    mock.windows.length = 0
  })

  it('sends the channel without a payload to app windows only, once per change', () => {
    let fire: (() => void) | undefined
    setup((listener) => {
      fire = listener
    })
    const app = windowAt(APP_URL)
    const foreign = windowAt('https://evil.example/')
    const gone = windowAt(APP_URL, true)
    mock.windows.push(app, foreign, gone)
    expect(fire).toBeDefined()
    fire!()
    fire!()
    expect(app.sent).toEqual([
      [IPC_CHANNELS.recordingsChanged, undefined],
      [IPC_CHANNELS.recordingsChanged, undefined]
    ])
    expect(foreign.sent).toEqual([])
    expect(gone.sent).toEqual([])
  })

  it('registers nothing without an onChange source', () => {
    expect(() => setup()).not.toThrow()
  })
})

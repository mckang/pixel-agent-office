// replay US-003 T1 (+ US-004 T1 seek, at the end): the main ReplayController — loading a listed session through readDays only
// (session filter, 50k cap, (t, seq) order, pruned days), the virtual clock (1×/4×/16×, gap
// cap, play / pause / end), endings (user, delete, window gone, quit, invalid, error), push rate,
// isolation from the live store / bus / tray / notifications / recorder, determinism against the
// live store, and CPU at 16× on a 10k-event session.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEMO_PRELUDE_MS, demoCycle, demoPrelude, toDemoEvent } from '../../src/main/demo/scenario'
import { EventBus } from '../../src/main/eventBus'
import {
  buildTimeline,
  createReplayController,
  positionAt,
  prepareTimeline,
  recordTimeAt,
  REPLAY_CHECKPOINT_EVERY,
  REPLAY_GAP_CAP_MS,
  REPLAY_MAX_MARKS,
  REPLAY_PREPARE_CHUNK,
  REPLAY_PUSH_INTERVAL_MS,
  thinMarks,
  type ReplayController,
  type ReplayTimers
} from '../../src/main/replay/controller'
import { readDays, type ReadOptions } from '../../src/main/replay/read'
import { encodeRecord, recordFields, type ReplayRecord } from '../../src/main/replay/record'
import { localDay } from '../../src/main/replay/retention'
import type { ListedSession } from '../../src/main/replay/sessionIndex'
import { createStateStore } from '../../src/main/state/store'
import {
  MAIN_AGENT_ID,
  type IngestEvent,
  type OfficeState,
  type ReplayEndReason,
  type ReplayStatePush
} from '../../src/shared/types'

const T0 = new Date(2026, 11, 14, 12, 0, 0).getTime()
const DAY = localDay(T0)
const NEXT = localDay(T0 + 86_400_000)
const PREV = localDay(T0 - 86_400_000)

let base: string
let dir: string

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'pixel-replay-'))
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

function writeDay(day: string, records: ReplayRecord[]): void {
  writeFileSync(join(dir, `${day}.ndjson`), records.map(encodeRecord).join(''), { mode: 0o600 })
}

/** A manual clock + timers: `advance` runs due callbacks in time order. */
function fakeClock(start = 1_000_000): {
  now: () => number
  timers: ReplayTimers
  advance: (ms: number) => void
  /** Moves the clock without running timers (a stalled main thread). */
  jump: (ms: number) => void
  /**
   * Steps the wall clock back by `ms` (an OS clock change). Timers are monotonic (as Node's are),
   * so pending ones still fire after the delay they were set with.
   */
  stepBack: (ms: number) => void
  pending: () => number
} {
  let now = start
  let seq = 0
  const pending = new Map<number, { at: number; callback: () => void }>()
  return {
    now: () => now,
    timers: {
      setTimeout: (callback, ms) => {
        const id = ++seq
        pending.set(id, { at: now + Math.max(0, ms), callback })
        return id
      },
      clearTimeout: (handle) => {
        pending.delete(handle as number)
      }
    },
    advance(ms) {
      const target = now + ms
      for (;;) {
        let next: [number, { at: number; callback: () => void }] | undefined
        for (const entry of pending) {
          if (entry[1].at > target) continue
          if (!next || entry[1].at < next[1].at) next = entry
        }
        if (!next) break
        pending.delete(next[0])
        now = Math.max(now, next[1].at)
        next[1].callback()
      }
      now = Math.max(now, target)
    },
    jump(ms) {
      now += ms
    },
    stepBack(ms) {
      now -= ms
      for (const entry of pending.values()) entry.at -= ms
    },
    pending: () => pending.size
  }
}

interface Owner {
  name: string
}

interface Harness {
  controller: ReplayController<Owner>
  clock: ReturnType<typeof fakeClock>
  frames: { owner: Owner; push: ReplayStatePush; at: number }[]
  ended: { owner: Owner; reason: ReplayEndReason }[]
  errors: unknown[]
  listed: Map<number, ListedSession>
  read: ReturnType<typeof vi.fn>
}

function harness(options: { maxEvents?: number; dir?: string } = {}): Harness {
  const clock = fakeClock()
  const frames: Harness['frames'] = []
  const ended: Harness['ended'] = []
  const errors: unknown[] = []
  const listed = new Map<number, ListedSession>()
  const read = vi.fn(readDays)
  const controller = createReplayController<Owner>({
    dir: options.dir ?? dir,
    resolve: (handle) =>
      typeof handle === 'number' && Number.isSafeInteger(handle) && handle > 0
        ? listed.get(handle)
        : undefined,
    output: {
      state: (owner, push) => frames.push({ owner, push, at: clock.now() }),
      ended: (owner, reason) => ended.push({ owner, reason })
    },
    read,
    now: clock.now,
    timers: clock.timers,
    ...(options.maxEvents !== undefined && { maxEvents: options.maxEvents }),
    onError: (error) => errors.push(error)
  })
  return { controller, clock, frames, ended, errors, listed, read }
}

const listing = (
  sessionId: string,
  days: string[],
  extra: Partial<ListedSession> = {}
): ListedSession => ({ sessionId, days, first: T0, last: T0, live: false, ...extra })

const owner = (name = 'win-1'): Owner => ({ name })
const last = (h: Harness): ReplayStatePush => h.frames.at(-1)!.push
const agentIds = (state: OfficeState, sessionId: string): string[] =>
  Object.keys(state.sessions[sessionId]?.agents ?? {}).sort()

describe('timeline (pure)', () => {
  it('sorts by (t, seq), caps gaps for playback and keeps the record clock linear', async () => {
    const records = [
      rec('s', T0 + 1_000, 'PreToolUse', { tool: 'Read', u: 'u1' }),
      rec('s', T0, 'SessionStart'),
      rec('s', T0 + 1_000, 'PostToolUse', { tool: 'Read', u: 'u1' }),
      rec('s', T0 + 61_000, 'Notification', { n: 'permission_prompt' }),
      rec('s', T0 + 62_000, 'Stop')
    ]
    const timeline = buildTimeline(records, false)
    expect(timeline.events.map((e) => e.kind)).toEqual([
      'SessionStart',
      'PreToolUse',
      'PostToolUse',
      'Notification',
      'Stop'
    ])
    expect(timeline.offsets).toEqual([0, 1_000, 1_000, 1_000 + REPLAY_GAP_CAP_MS, 12_000])
    expect(timeline.start).toBe(T0)
    expect(timeline.end).toBe(T0 + 62_000)
    expect('marks' in timeline).toBe(false)
    // Halfway through the compressed 60 s gap (5 s of playback) = 30 s of record time.
    expect(recordTimeAt(timeline, 1_000 + REPLAY_GAP_CAP_MS / 2)).toBe(T0 + 31_000)
    expect(recordTimeAt(timeline, 500)).toBe(T0 + 500)
    expect(recordTimeAt(timeline, 99_999)).toBe(T0 + 62_000)
    // The events never carry a target (never recorded).
    expect(timeline.events.every((e) => !('target' in e))).toBe(true)
    // Marks come from the fold (US-004): the reducer's approval-wait start.
    expect((await prepareTimeline(timeline))!.marks).toEqual([61_000])
  })
})

describe('load (readDays only, session filter, cap, pruned days)', () => {
  it('replays only the session, across days, in (t, seq) order; a pruned day is skipped', async () => {
    writeDay(DAY, [
      rec('other', T0, 'SessionStart'),
      rec('s1', T0 + 2_000, 'PreToolUse', { tool: 'Bash', u: 'b' }),
      rec('s1', T0, 'SessionStart'),
      rec('other', T0 + 1, 'PreToolUse', { tool: 'Edit', u: 'x' })
    ])
    writeDay(NEXT, [rec('s1', T0 + 3_000, 'SubagentStart', { a: 'sub-1', at: 'Explore' })])
    const h = harness()
    h.listed.set(1, listing('s1', [PREV, DAY, NEXT]))
    const result = await h.controller.start(1, owner())
    expect(result).toEqual({
      ok: true,
      start: T0,
      end: T0 + 3_000,
      events: 3,
      truncated: false
    })
    // Read went through readDays with the listing's days (PREV is pruned: just missing).
    expect(h.read).toHaveBeenCalledTimes(1)
    expect(h.read.mock.calls[0]![1]).toEqual([PREV, DAY, NEXT])
    expect(h.frames).toHaveLength(1)
    expect(Object.keys(last(h).state.sessions)).toEqual(['s1'])
    h.clock.advance(3_000)
    const end = last(h)
    expect(Object.keys(end.state.sessions)).toEqual(['s1'])
    expect(agentIds(end.state, 's1')).toEqual([MAIN_AGENT_ID, 'sub-1'])
    expect(end.state.sessions['s1']!.agents[MAIN_AGENT_ID]!.activities?.[0]?.tool).toBe('Bash')
    // Sessions only: no 10x board, runs or mutes ride along.
    expect(end.state.tenx).toBeUndefined()
    expect(end.state.runs).toBeUndefined()
    expect(end.state.sessions['s1']!.muted).toBeUndefined()
    expect(h.ended).toEqual([])
  })

  it('caps the events (first N) and flags truncated', async () => {
    writeDay(
      DAY,
      Array.from({ length: 12 }, (_, i) => rec('s1', T0 + i * 100, 'PreToolUse', { tool: 'Read' }))
    )
    const h = harness({ maxEvents: 5 })
    h.listed.set(1, listing('s1', [DAY]))
    const result = await h.controller.start(1, owner())
    expect(result).toMatchObject({ ok: true, events: 5, truncated: true, end: T0 + 400 })
    expect(last(h).truncated).toBe(true)
  })

  it('an invalid or stale handle is a fixed refusal; nothing is read', async () => {
    const h = harness()
    h.listed.set(1, listing('s1', [DAY]))
    for (const handle of [0, -1, 1.5, '1', null, undefined, {}, 2, Number.NaN]) {
      expect(await h.controller.start(handle, owner())).toEqual({ ok: false, error: 'invalid' })
    }
    expect(h.read).not.toHaveBeenCalled()
    expect(h.ended.every((e) => e.reason === 'invalid')).toBe(true)
    expect(h.controller.active()).toBe(false)
  })

  it('a session whose days are all pruned is "invalid", never an error', async () => {
    const h = harness()
    h.listed.set(1, listing('s1', [PREV]))
    expect(await h.controller.start(1, owner())).toEqual({ ok: false, error: 'invalid' })
    expect(h.ended).toEqual([{ owner: expect.anything(), reason: 'invalid' }])
    expect(h.errors).toEqual([])
  })

  it('a refused store (symlinked dir) is a fixed "error"', async () => {
    const target = join(base, 'elsewhere')
    mkdirSync(target, { mode: 0o700 })
    writeFileSync(join(target, `${DAY}.ndjson`), encodeRecord(rec('s1', T0, 'SessionStart')))
    const link = join(base, 'linked')
    symlinkSync(target, link)
    const h = harness({ dir: link })
    h.listed.set(1, listing('s1', [DAY]))
    expect(await h.controller.start(1, owner())).toEqual({ ok: false, error: 'error' })
    expect(h.ended.map((e) => e.reason)).toEqual(['error'])
  })

  it('a reader that throws ends with "error"', async () => {
    const h = harness()
    h.read.mockRejectedValueOnce(new Error('boom'))
    h.listed.set(1, listing('s1', [DAY]))
    expect(await h.controller.start(1, owner())).toEqual({ ok: false, error: 'error' })
    expect(h.errors).toHaveLength(1)
  })
})

describe('virtual clock', () => {
  const records = [
    rec('s1', T0, 'SessionStart'),
    rec('s1', T0 + 1_000, 'PreToolUse', { tool: 'Read', u: 'r' }),
    rec('s1', T0 + 2_000, 'PostToolUse', { tool: 'Read', u: 'r' }),
    // A 10-minute gap: plays as 10 s.
    rec('s1', T0 + 602_000, 'Notification', { n: 'permission_prompt' }),
    rec('s1', T0 + 603_000, 'Stop')
  ]
  // Playback: 0, 1000, 2000, 12000, 13000.
  const start = async (): Promise<Harness> => {
    writeDay(DAY, records)
    const h = harness()
    h.listed.set(7, listing('s1', [DAY]))
    await h.controller.start(7, owner())
    return h
  }

  it('1×: relative timing matches the recording; the gap is capped at 10 s', async () => {
    const h = await start()
    expect(last(h)).toMatchObject({ handle: 7, t: T0, start: T0, end: T0 + 603_000 })
    expect(last(h).playing).toBe(true)
    expect(last(h).speed).toBe(1)
    expect(last(h).marks).toEqual([602_000])
    h.clock.advance(900)
    expect(last(h).state.sessions['s1']!.agents[MAIN_AGENT_ID]!.activities).toBeUndefined()
    h.clock.advance(100)
    expect(last(h).t).toBe(T0 + 1_000)
    expect(last(h).state.sessions['s1']!.agents[MAIN_AGENT_ID]!.activities?.[0]?.tool).toBe('Read')
    h.clock.advance(1_000)
    expect(last(h).state.sessions['s1']!.agents[MAIN_AGENT_ID]!.activities).toBeUndefined()
    // 5 s into the compressed gap = 5 minutes of record time; no wait yet.
    h.clock.advance(5_000)
    expect(last(h).t).toBe(T0 + 2_000 + 300_000)
    expect(last(h).state.sessions['s1']!.waiting).toBeUndefined()
    h.clock.advance(5_000)
    expect(last(h).t).toBe(T0 + 602_000)
    expect(last(h).state.sessions['s1']!.waiting).toBe('approval')
    // Ends 1 s later; paused at the end, the renderer decides what to do.
    h.clock.advance(1_000)
    expect(last(h)).toMatchObject({ t: T0 + 603_000, playing: false })
    expect(last(h).state.sessions['s1']!.waiting).toBeUndefined()
    expect(h.ended).toEqual([])
    expect(h.controller.active()).toBe(true)
    // Nothing runs once at the end.
    const count = h.frames.length
    expect(h.clock.pending()).toBe(0)
    h.clock.advance(60_000)
    expect(h.frames).toHaveLength(count)
  })

  it.each([
    [4, 13_000 / 4],
    [16, 13_000 / 16]
  ] as const)('%i× plays the whole session in %f ms', async (speed, ms) => {
    const h = await start()
    expect(h.controller.setSpeed(owner(), speed)).toBe(false) // not the owner object
    const me = h.frames[0]!.owner
    expect(h.controller.setSpeed(me, speed)).toBe(true)
    h.clock.advance(ms - 100)
    expect(last(h).playing).toBe(true)
    expect(last(h).speed).toBe(speed)
    // Frames are 100 ms apart: the end shows on the first frame past it.
    h.clock.advance(200)
    expect(last(h)).toMatchObject({ playing: false, t: T0 + 603_000 })
  })

  it('a speed change mid-play keeps what already played at the old speed', async () => {
    const h = await start()
    const me = h.frames[0]!.owner
    h.clock.advance(1_000) // position 1000
    h.controller.setSpeed(me, 4)
    h.clock.advance(200) // 2 frames × 100 ms × 4 = +800
    expect(h.controller.current()!.t).toBe(T0 + 1_800)
  })

  it('pause holds the position; play resumes; play at the end restarts from the start', async () => {
    const h = await start()
    const me = h.frames[0]!.owner
    h.clock.advance(1_000)
    expect(h.controller.pause(me)).toBe(true)
    // The pause frame goes out once the 100 ms push interval allows.
    h.clock.advance(100)
    expect(last(h)).toMatchObject({ playing: false, t: T0 + 1_000 })
    const paused = h.frames.length
    h.clock.advance(30_000)
    expect(h.frames).toHaveLength(paused)
    expect(h.clock.pending()).toBe(0)
    expect(h.controller.play(me)).toBe(true)
    h.clock.advance(1_000)
    expect(last(h)).toMatchObject({ playing: true, t: T0 + 2_000 })
    h.controller.setSpeed(me, 16)
    h.clock.advance(5_000)
    expect(last(h)).toMatchObject({ playing: false, t: T0 + 603_000 })
    expect(h.controller.play(me)).toBe(true)
    h.clock.advance(100)
    expect(last(h).playing).toBe(true)
    expect(last(h).t).toBeLessThan(T0 + 2_000)
  })

  it('a stalled main thread does not jump more than 1 s of real time per frame', async () => {
    const h = await start()
    // The next frame runs 5 s late: only 1 s is played.
    h.clock.jump(5_000)
    h.clock.advance(0)
    expect(h.controller.current()!.t).toBe(T0 + 1_000)
  })

  it('stateAt folds from the nearest checkpoint without moving the replay', async () => {
    const many = Array.from({ length: REPLAY_CHECKPOINT_EVERY * 3 + 7 }, (_, i) =>
      rec('s1', T0 + i * 10, i % 2 ? 'PostToolUse' : 'PreToolUse', {
        tool: 'Read',
        u: `u${i >> 1}`
      })
    )
    writeDay(DAY, many)
    const h = harness()
    h.listed.set(1, listing('s1', [DAY]))
    await h.controller.start(1, owner())
    h.controller.setSpeed(h.frames[0]!.owner, 16)
    h.clock.advance(2_000)
    const before = last(h).t
    const at = T0 + 1_234 * 10
    const fromCheckpoint = h.controller.stateAt(at)!
    // Reference: a fresh fold of the same events.
    const reference = h.controller.stateAt(T0 - 1) // nothing applied
    expect(reference?.sessions).toEqual({})
    const tl = buildTimeline(many, false)
    const { foldEvent } = await import('../../src/main/replay/controller')
    const { initialState, tick } = await import('../../src/main/state/reducer')
    let s = initialState()
    for (const event of tl.events.slice(0, 1_235)) s = foldEvent(s, event)
    expect(fromCheckpoint).toEqual(tick(s, at))
    expect(h.controller.current()!.t).toBe(before)
  })
})

describe('endings and ownership', () => {
  const setup = async (): Promise<{ h: Harness; me: Owner }> => {
    writeDay(DAY, [rec('s1', T0, 'SessionStart'), rec('s1', T0 + 60_000, 'Stop')])
    const h = harness()
    h.listed.set(1, listing('s1', [DAY]))
    h.listed.set(2, listing('s1', [DAY]))
    const me = owner()
    await h.controller.start(1, me)
    return { h, me }
  }

  it('stop by the owner ends with "user"; another window cannot control it', async () => {
    const { h, me } = await setup()
    const other = owner('win-2')
    expect(h.controller.stop(other)).toBe(false)
    expect(h.controller.play(other)).toBe(false)
    expect(h.controller.pause(other)).toBe(false)
    expect(h.controller.setSpeed(other, 4)).toBe(false)
    expect(h.controller.stop(me)).toBe(true)
    expect(h.ended).toEqual([{ owner: me, reason: 'user' }])
    expect(h.controller.active()).toBe(false)
    expect(h.clock.pending()).toBe(0)
    expect(h.controller.stop(me)).toBe(false)
  })

  it.each(['deleted', 'quit'] as const)('end(%s) ends it for the owner', async (reason) => {
    const { h, me } = await setup()
    h.controller.end(reason)
    expect(h.ended).toEqual([{ owner: me, reason }])
    expect(h.controller.active()).toBe(false)
    const count = h.frames.length
    h.clock.advance(10_000)
    expect(h.frames).toHaveLength(count)
    h.controller.end(reason) // nothing to end: silent
    expect(h.ended).toHaveLength(1)
  })

  it('the owner window gone ends it with "window-closed"; another window gone does not', async () => {
    const { h, me } = await setup()
    h.controller.ownerGone(owner('win-2'))
    expect(h.controller.active()).toBe(true)
    h.controller.ownerGone(me)
    expect(h.ended).toEqual([{ owner: me, reason: 'window-closed' }])
    expect(h.controller.active()).toBe(false)
  })

  it('one replay at a time: the same window replaces silently, another window is told "user"', async () => {
    const { h, me } = await setup()
    await h.controller.start(2, me)
    expect(h.ended).toEqual([])
    expect(last(h).handle).toBe(2)
    const other = owner('win-2')
    await h.controller.start(1, other)
    expect(h.ended).toEqual([{ owner: me, reason: 'user' }])
    expect(h.frames.at(-1)!.owner).toBe(other)
    expect(h.controller.play(me)).toBe(false)
  })

  it('a delete while the session is loading drops the start', async () => {
    writeDay(DAY, [rec('s1', T0, 'SessionStart')])
    const h = harness()
    h.listed.set(1, listing('s1', [DAY]))
    const me = owner()
    const starting = h.controller.start(1, me)
    h.controller.end('deleted')
    expect(await starting).toEqual({ ok: false, error: 'invalid' })
    expect(h.ended).toEqual([{ owner: me, reason: 'deleted' }])
    expect(h.controller.active()).toBe(false)
    expect(h.frames).toEqual([])
  })

  it('a later start supersedes a loading one', async () => {
    writeDay(DAY, [rec('s1', T0, 'SessionStart'), rec('s2', T0, 'SessionStart')])
    const h = harness()
    h.listed.set(1, listing('s1', [DAY]))
    h.listed.set(2, listing('s2', [DAY]))
    const me = owner()
    const first = h.controller.start(1, me)
    const second = h.controller.start(2, me)
    expect(await first).toEqual({ ok: false, error: 'invalid' })
    expect(await second).toMatchObject({ ok: true })
    expect(h.frames.map((f) => Object.keys(f.push.state.sessions))).toEqual([['s2']])
    expect(h.ended).toEqual([])
  })

  it('a superseded or ended start stops reading at once (RP-US003-L1)', async () => {
    const TOTAL = 1_000
    const h = harness()
    h.listed.set(1, listing('s1', [DAY]))
    const counts: number[] = []
    // A slow reader: one record per microtask, stops when the callback returns false.
    h.read.mockImplementation(async (_dir: string, _days: readonly string[], opts: ReadOptions) => {
      const slot = counts.push(0) - 1
      for (let i = 0; i < TOTAL; i++) {
        await Promise.resolve()
        counts[slot]!++
        if (opts.onRecord(rec('s1', T0 + i, 'PreToolUse'), DAY) === false) break
      }
      return { files: 1, records: counts[slot]!, skipped: 0, refused: 0 }
    })
    const me = owner()
    const first = h.controller.start(1, me)
    for (let i = 0; i < 10; i++) await Promise.resolve()
    const second = h.controller.start(1, me)
    expect(await first).toEqual({ ok: false, error: 'invalid' })
    expect(await second).toMatchObject({ ok: true, events: TOTAL })
    // The first read saw only a handful of records, then stopped on its next one.
    expect(counts[0]).toBeLessThan(20)
    expect(counts[1]).toBe(TOTAL)

    // Same for a start ended meanwhile (delete-all).
    const third = h.controller.start(1, me)
    for (let i = 0; i < 10; i++) await Promise.resolve()
    h.controller.end('deleted')
    expect(await third).toEqual({ ok: false, error: 'invalid' })
    expect(counts[2]).toBeLessThan(20)
  })

  it('an output that throws ends the replay with "error"', async () => {
    writeDay(DAY, [rec('s1', T0, 'SessionStart'), rec('s1', T0 + 5_000, 'Stop')])
    const ended: ReplayEndReason[] = []
    const errors: unknown[] = []
    const clock = fakeClock()
    let calls = 0
    const controller = createReplayController<Owner>({
      dir,
      resolve: () => listing('s1', [DAY]),
      output: {
        state: () => {
          if (++calls === 2) throw new Error('send failed')
        },
        ended: (_owner, reason) => ended.push(reason)
      },
      now: clock.now,
      timers: clock.timers,
      onError: (error) => errors.push(error)
    })
    await controller.start(1, owner())
    clock.advance(1_000)
    expect(ended).toEqual(['error'])
    expect(errors).toHaveLength(1)
    expect(controller.active()).toBe(false)
    expect(clock.pending()).toBe(0)
  })
})

describe('push rate (≤ 10/s)', () => {
  it('frames are ≥ 100 ms apart while playing and under control spam', async () => {
    writeDay(
      DAY,
      Array.from({ length: 400 }, (_, i) =>
        rec('s1', T0 + i * 50, i % 2 ? 'PostToolUse' : 'PreToolUse', {
          tool: 'Read',
          u: `u${i >> 1}`
        })
      )
    )
    const h = harness()
    h.listed.set(1, listing('s1', [DAY]))
    const me = owner()
    await h.controller.start(1, me)
    h.controller.setSpeed(me, 16)
    for (let i = 0; i < 200; i++) {
      h.clock.advance(7)
      if (i % 3 === 0) h.controller.pause(me)
      else if (i % 3 === 1) h.controller.play(me)
      else h.controller.setSpeed(me, i % 2 ? 4 : 16)
    }
    h.clock.advance(5_000)
    const times = h.frames.map((f) => f.at)
    for (let i = 1; i < times.length; i++) {
      expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(REPLAY_PUSH_INTERVAL_MS)
    }
    // The latest state always goes out (trailing push).
    expect(last(h)).toEqual(h.controller.current())
  })
})

describe('isolation from live state (AC3, AC5)', () => {
  it('a replay never reaches the live store, bus, tray/notification listeners; live events are still recorded', async () => {
    writeDay(DAY, [
      rec('recorded', T0, 'SessionStart'),
      rec('recorded', T0 + 500, 'Notification', { n: 'permission_prompt' }),
      rec('recorded', T0 + 1_000, 'SubagentStart', { a: 'sub', at: 'Explore' })
    ])
    const bus = new EventBus()
    const emit = vi.spyOn(bus, 'emit')
    const store = createStateStore({ emitDelayMs: 0 })
    bus.on('event', (event) => store.apply(event))
    const recorded: IngestEvent[] = []
    bus.on('event', (event) => recorded.push(event)) // the recorder's subscription
    // Tray and notifications follow the store (index.ts subscribeAttention).
    const tray = vi.fn()
    const notify = vi.fn()
    store.subscribe(tray)
    store.subscribe(notify)

    const h = harness()
    h.listed.set(1, listing('recorded', [DAY]))
    await h.controller.start(1, owner())
    h.clock.advance(400)
    // A live event during the replay.
    const live: IngestEvent = {
      kind: 'Notification',
      name: 'Notification',
      sessionId: 'live-session',
      project: 'live',
      notificationType: 'permission_prompt',
      receivedAt: Date.now()
    }
    bus.emit('event', live)
    h.clock.advance(2_000)
    await new Promise((resolve) => setTimeout(resolve, 5))

    // The bus saw only the live event; the store holds only live state.
    expect(emit.mock.calls).toEqual([['event', live]])
    expect(Object.keys(store.getState().sessions)).toEqual(['live-session'])
    expect(recorded).toEqual([live])
    // Attention listeners heard the live change only (once, coalesced) — never the replay.
    expect(tray).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledTimes(1)
    for (const call of tray.mock.calls) {
      expect(Object.keys((call[0] as OfficeState).sessions)).toEqual(['live-session'])
    }
    // Replay frames never contain the live session.
    for (const { push } of h.frames) {
      expect(Object.keys(push.state.sessions)).toEqual(['recorded'])
    }
    expect(last(h).state.sessions['recorded']!.waiting).toBe('approval')
  })

  it('the controller module imports no live-state, bus, tray, notification or recorder module', async () => {
    const { readFileSync } = await import('node:fs')
    const source = readFileSync(join(__dirname, '../../src/main/replay/controller.ts'), 'utf8')
    const imports = [...source.matchAll(/from '([^']+)'/g)].map((m) => m[1])
    expect(imports.sort()).toEqual(
      [
        '../../shared/types',
        '../state/reducer',
        '../state/snapshot',
        './read',
        './record',
        './sessionIndex'
      ].sort()
    )
  })
})

describe('determinism (same reducer as live)', () => {
  /** What the office shows per session: running agents, their tools, and the wait. */
  const signature = (state: OfficeState): string =>
    JSON.stringify(
      Object.keys(state.sessions)
        .sort()
        .map((id) => {
          const session = state.sessions[id]!
          return [
            id,
            session.status,
            session.waiting ?? null,
            session.approval?.agentIds ?? null,
            Object.keys(session.agents)
              .sort()
              .filter((key) => session.agents[key]!.done === undefined)
              .map((key) => [
                key,
                session.agents[key]!.type,
                (session.agents[key]!.activities ?? []).map((a) => a.tool)
              ])
          ]
        })
    )

  /** The demo prelude + two cycles as accepted events, one every 150 ms (unique times). */
  const demoEvents = (): IngestEvent[] => {
    const steps = [
      ...demoPrelude(),
      ...demoCycle(0).map((s) => ({ ...s, at: DEMO_PRELUDE_MS + s.at })),
      ...demoCycle(1).map((s) => ({ ...s, at: DEMO_PRELUDE_MS + 20_000 + s.at }))
    ].sort((a, b) => a.at - b.at)
    const events: IngestEvent[] = []
    for (const [i, step] of steps.entries()) {
      const result = toDemoEvent(step.payload, T0 + i * 150)
      if (result.ok) events.push(result.event)
    }
    return events
  }

  it('a recorded session replayed at 1× shows the same agent/tool/wait states as live', async () => {
    const events = demoEvents()
    expect(events.length).toBeGreaterThan(200)
    // One recorded session out of the demo's six: the one with the approval wait.
    const waiting = events.find(
      (e) => e.kind === 'Notification' && e.notificationType === 'permission_prompt'
    )!
    const sessionId = waiting.sessionId

    // Live: the real store, applying each event when it arrived (no expiry tick in between).
    let clock = 0
    const store = createStateStore({ now: () => clock })
    const liveSigs: string[] = []
    for (const event of events) {
      clock = event.receivedAt
      store.apply(event)
      if (event.sessionId !== sessionId) continue
      const only = { ...store.getState(), sessions: {} as OfficeState['sessions'] }
      if (Object.hasOwn(store.getState().sessions, sessionId)) {
        only.sessions[sessionId] = store.getState().sessions[sessionId]!
      }
      liveSigs.push(signature(only))
    }

    // Recorded the way the recorder does it, then replayed at 1×.
    const records = events.map(recordFields).filter((r) => r !== undefined)
    writeDay(DAY, records)
    const h = harness()
    h.listed.set(1, listing(sessionId, [DAY]))
    await h.controller.start(1, owner())
    h.clock.advance(events.length * 150 + 1_000)
    const replaySigs = h.frames.map((f) => signature(f.push.state))

    const distinct = (list: string[]): string[] =>
      list.filter((v, i) => i === 0 || v !== list[i - 1])
    expect(distinct(replaySigs)).toEqual(distinct(liveSigs))
    expect(liveSigs.some((s) => s.includes('"approval"'))).toBe(true)
  })
})

describe('perf (AC6): 10k-event session at 16×', () => {
  it('controller CPU is negligible and pushes stay ≤ 10/s', async () => {
    const records: ReplayRecord[] = []
    for (let i = 0; i < 10_000; i++) {
      const agent = i % 7 === 0 ? undefined : `sub-${i % 6}`
      records.push(
        rec('s1', T0 + i * 400, i % 2 ? 'PostToolUse' : 'PreToolUse', {
          tool: 'Read',
          u: `u${i >> 1}`,
          ...(agent && { a: agent, at: 'Explore' })
        })
      )
    }
    writeDay(DAY, records)
    const h = harness()
    h.listed.set(1, listing('s1', [DAY]))
    const me = owner()
    await h.controller.start(1, me)
    h.controller.setSpeed(me, 16)
    // 4000 s of recording at 16× = 250 s of real time = 2500 frames.
    const realMs = (10_000 * 400) / 16
    const started = performance.now()
    h.clock.advance(realMs + 1_000)
    const spent = performance.now() - started
    expect(last(h).playing).toBe(false)
    const pushes = h.frames.length
    expect(pushes).toBeLessThanOrEqual(Math.ceil(realMs / REPLAY_PUSH_INTERVAL_MS) + 3)
    // CPU per frame (fold + tick + snapshot): far below a frame budget; total < 1% of real time.
    expect(spent / pushes).toBeLessThan(2)
    expect(spent).toBeLessThan(realMs * 0.01)
  })
})

// ---------------------------------------------------------------------------------------------
// replay US-004 T1: seek — checkpoints prepared at start, seek == straight play, play / pause
// kept, clamp, owner only, push, approval-wait marks (reducer rule, capped), perf (2 h / 10k).
// ---------------------------------------------------------------------------------------------

/**
 * A busy session: tools on the main agent and subagents, approval prompts, stops, prompts,
 * same-time ties, 45 s gaps (compressed to 10 s) and 7 min gaps (sessions go stale on tick).
 */
function busySession(n: number, step = 300): ReplayRecord[] {
  const out: ReplayRecord[] = [rec('s1', T0, 'SessionStart')]
  let t = T0
  for (let i = 1; i < n; i++) {
    t += i % 401 === 0 ? 420_000 : i % 97 === 0 ? 45_000 : i % 13 === 0 ? 0 : step
    const a = i % 5 === 0 ? `sub-${i % 3}` : undefined
    const sub = a ? { a, at: 'Explore' } : {}
    const tool = i % 3 ? 'Read' : 'Bash'
    switch (i % 8) {
      case 0:
        out.push(rec('s1', t, 'SubagentStart', { a: `sub-${i % 3}`, at: 'Explore' }))
        break
      case 1:
      case 4:
        out.push(rec('s1', t, 'PreToolUse', { tool, u: `u${i}`, ...sub }))
        break
      case 2:
        out.push(rec('s1', t, 'Notification', { n: 'permission_prompt', ...sub }))
        break
      case 3:
      case 5:
        out.push(rec('s1', t, 'PostToolUse', { tool, u: `u${i - 2}`, ...sub }))
        break
      case 6:
        out.push(rec('s1', t, i % 3 ? 'Stop' : 'SubagentStop', i % 3 ? {} : { a: `sub-${i % 3}` }))
        break
      default:
        out.push(rec('s1', t, 'UserPromptSubmit'))
    }
  }
  return out
}

/** The office at record time `time` after a straight fold from the start (no checkpoints). */
async function straightAt(records: ReplayRecord[], time: number): Promise<OfficeState> {
  const { foldEvent } = await import('../../src/main/replay/controller')
  const { initialState, tick } = await import('../../src/main/state/reducer')
  const { toSnapshot } = await import('../../src/main/state/snapshot')
  let state = initialState()
  for (const event of buildTimeline(records, false).events) {
    if (event.receivedAt > time) break
    state = foldEvent(state, event)
  }
  return toSnapshot(tick(state, time))
}

async function started(records: ReplayRecord[]): Promise<{ h: Harness; me: Owner }> {
  writeDay(DAY, records)
  const h = harness()
  h.listed.set(1, listing('s1', [DAY]))
  const me = owner()
  expect(await h.controller.start(1, me)).toMatchObject({ ok: true })
  return { h, me }
}

describe('seek (US-004): pure helpers', () => {
  it('positionAt inverts recordTimeAt, also inside a compressed gap', () => {
    const tl = buildTimeline(
      [
        rec('s', T0, 'SessionStart'),
        rec('s', T0 + 1_000, 'Stop'),
        rec('s', T0 + 61_000, 'UserPromptSubmit'),
        rec('s', T0 + 61_000, 'Stop')
      ],
      false
    )
    expect(positionAt(tl, T0 - 5)).toBe(0)
    expect(positionAt(tl, T0 + 500)).toBe(500)
    expect(positionAt(tl, T0 + 31_000)).toBe(1_000 + REPLAY_GAP_CAP_MS / 2)
    expect(positionAt(tl, T0 + 61_000)).toBe(11_000)
    expect(positionAt(tl, T0 + 99_000)).toBe(11_000)
    for (const p of [0, 250, 1_000, 3_333, 10_999, 11_000]) {
      expect(positionAt(tl, recordTimeAt(tl, p))).toBeCloseTo(p, 9)
    }
  })

  it('thinMarks keeps ≤ cap values, evenly, first and last kept, ascending', () => {
    expect(thinMarks([1, 2, 3], 5)).toEqual([1, 2, 3])
    const many = Array.from({ length: 1_000 }, (_, i) => i * 10)
    const thin = thinMarks(many)
    expect(thin).toHaveLength(REPLAY_MAX_MARKS)
    expect(thin[0]).toBe(0)
    expect(thin.at(-1)).toBe(9_990)
    expect(thin.every((v, i) => i === 0 || v > thin[i - 1]!)).toBe(true)
  })

  it('prepareTimeline: a checkpoint every 500 events equal to the straight fold', async () => {
    const records = busySession(REPLAY_CHECKPOINT_EVERY * 3 + 17)
    const tl = buildTimeline(records, false)
    const prepared = (await prepareTimeline(tl))!
    expect(prepared.checkpoints.map((c) => c.applied)).toEqual([0, 500, 1_000, 1_500])
    const { foldEvent } = await import('../../src/main/replay/controller')
    const { initialState } = await import('../../src/main/state/reducer')
    let state = initialState()
    for (let i = 0; i < 1_000; i++) state = foldEvent(state, tl.events[i]!)
    expect(prepared.checkpoints[2]!.state).toEqual(state)
    // A pause answering false abandons the fold.
    const big = buildTimeline(busySession(REPLAY_PREPARE_CHUNK + 10), false)
    expect(await prepareTimeline(big, async () => false)).toBeUndefined()
  })
})

describe('seek (US-004): marks', () => {
  it('one mark per approval wait (the reducer rule), not per prompt', async () => {
    const tl = buildTimeline(
      [
        rec('s1', T0, 'SessionStart'),
        rec('s1', T0 + 1_000, 'PreToolUse', { tool: 'Bash', u: 'b1' }),
        rec('s1', T0 + 2_000, 'Notification', { n: 'permission_prompt' }),
        // A second prompt during the same wait merges into it: no mark.
        rec('s1', T0 + 3_000, 'Notification', { n: 'permission_prompt' }),
        rec('s1', T0 + 4_000, 'Stop'),
        rec('s1', T0 + 5_000, 'UserPromptSubmit'),
        rec('s1', T0 + 6_000, 'PreToolUse', { tool: 'Bash', u: 'b2' }),
        rec('s1', T0 + 7_000, 'Notification', { n: 'permission_prompt' }),
        // Not an approval wait.
        rec('s1', T0 + 8_000, 'Notification', { n: 'idle_prompt' }),
        rec('s1', T0 + 9_000, 'Stop')
      ],
      false
    )
    expect((await prepareTimeline(tl))!.marks).toEqual([2_000, 7_000])
  })

  it('marks are capped at REPLAY_MAX_MARKS, spread over the whole session, same in every frame', async () => {
    const records: ReplayRecord[] = [rec('s1', T0, 'SessionStart')]
    for (let i = 0; i < 600; i++) {
      const t = T0 + 1_000 + i * 3_000
      records.push(rec('s1', t, 'Notification', { n: 'permission_prompt' }))
      records.push(rec('s1', t + 1_000, 'Stop'))
    }
    const { h, me } = await started(records)
    const marks = last(h).marks
    expect(marks).toHaveLength(REPLAY_MAX_MARKS)
    expect(marks[0]).toBe(1_000)
    expect(marks.at(-1)).toBe(1_000 + 599 * 3_000)
    expect(marks.every((v, i) => i === 0 || v > marks[i - 1]!)).toBe(true)
    h.controller.seek(me, 900_000)
    h.clock.advance(100)
    expect(last(h).marks).toEqual(marks)
  })
})

describe('seek (US-004): controller', () => {
  const records = busySession(REPLAY_CHECKPOINT_EVERY * 4 + 123)
  const tl = buildTimeline(records, false)
  const duration = tl.end - tl.start

  it('the state after a seek equals a straight play to that time (0, end, checkpoint edges, gaps)', async () => {
    const { h, me } = await started(records)
    h.controller.pause(me)
    const at = (i: number): number => tl.times[i]! - tl.start
    const offsets = [
      0,
      duration,
      at(499),
      at(500),
      at(500) - 1,
      at(999),
      at(1_000),
      at(1_500) + 1,
      at(1_999),
      at(2_000),
      duration - 1,
      // Inside a 45 s gap (compressed) and inside a 7 min gap (stale on tick).
      at(97) - 20_000,
      at(401) - 100_000,
      duration / 3,
      // Backwards after forwards, and a short forward step from the replay's own fold.
      at(12),
      at(12) + 2_000
    ]
    for (const offset of offsets) {
      // Seeks are applied at most once per push interval (RP-US004-L1).
      h.clock.advance(REPLAY_PUSH_INTERVAL_MS)
      expect(h.controller.seek(me, offset)).toBe(true)
      const frame = h.controller.current()!
      expect(frame.t).toBeCloseTo(tl.start + offset, 6)
      expect(frame.state).toEqual(await straightAt(records, frame.t))
      expect(frame.playing).toBe(false)
    }
  })

  it('a seek equals what playback showed at the same point', async () => {
    const played = await started(records)
    played.h.controller.setSpeed(played.me, 16)
    const sought = await started(records)
    sought.h.controller.pause(sought.me)
    for (let k = 0; k < 6; k++) {
      played.h.clock.advance(7_300)
      const frame = played.h.controller.current()!
      sought.h.clock.advance(REPLAY_PUSH_INTERVAL_MS)
      sought.h.controller.seek(sought.me, frame.t - frame.start)
      const after = sought.h.controller.current()!
      expect(after.t).toBeCloseTo(frame.t, 6)
      expect(after.state).toEqual(frame.state)
    }
  })

  it('clamps to [0, end - start]', async () => {
    const { h, me } = await started(records)
    h.controller.pause(me)
    h.controller.seek(me, -1e12)
    expect(h.controller.current()!.t).toBe(tl.start)
    h.clock.advance(REPLAY_PUSH_INTERVAL_MS)
    h.controller.seek(me, Number.MAX_VALUE)
    expect(h.controller.current()!.t).toBe(tl.end)
    expect(h.controller.current()!.playing).toBe(false)
  })

  it('paused stays paused (no frames after the seek frame)', async () => {
    const { h, me } = await started(records)
    h.clock.advance(1_000)
    h.controller.pause(me)
    h.clock.advance(500)
    const before = h.frames.length
    expect(h.controller.seek(me, 60_000)).toBe(true)
    // Idle long enough: the frame goes out at once.
    expect(h.frames).toHaveLength(before + 1)
    expect(last(h)).toMatchObject({ playing: false })
    expect(last(h).t).toBeCloseTo(tl.start + 60_000, 6)
    expect(h.clock.pending()).toBe(0)
    h.clock.advance(10_000)
    expect(h.frames).toHaveLength(before + 1)
  })

  it('playing keeps playing from the new point; the seek frame comes within one push interval', async () => {
    const { h, me } = await started(records)
    h.clock.advance(1_050)
    const target = tl.times[600]! - tl.start
    expect(h.controller.seek(me, target)).toBe(true)
    h.clock.advance(REPLAY_PUSH_INTERVAL_MS - 1)
    // The pushed frame is the seek's (the next playback frame is 100 ms after the seek).
    expect(last(h).t).toBeCloseTo(tl.start + target, 6)
    expect(last(h).playing).toBe(true)
    h.clock.advance(1_001)
    const frame = h.controller.current()!
    expect(frame.playing).toBe(true)
    expect(frame.t).toBeGreaterThan(tl.start + target)
    expect(frame.state).toEqual(await straightAt(records, frame.t))
  })

  it('seeking to (or past) the end while playing ends as a normal end; play then restarts', async () => {
    const { h, me } = await started(records)
    h.clock.advance(300)
    h.controller.seek(me, duration + 5_000)
    h.clock.advance(100)
    expect(last(h)).toMatchObject({ playing: false, t: tl.end })
    expect(h.clock.pending()).toBe(0)
    expect(h.ended).toEqual([])
    expect(h.controller.active()).toBe(true)
    expect(h.controller.play(me)).toBe(true)
    h.clock.advance(100)
    expect(last(h).playing).toBe(true)
    expect(last(h).t).toBeLessThan(tl.start + 1_000)
  })

  it('owner only; false with no replay', async () => {
    const { h, me } = await started(records)
    h.controller.pause(me)
    const t = h.controller.current()!.t
    expect(h.controller.seek(owner('other'), 60_000)).toBe(false)
    expect(h.controller.current()!.t).toBe(t)
    h.controller.stop(me)
    expect(h.controller.seek(me, 60_000)).toBe(false)
  })

  it('a start ended while its checkpoints are prepared is dropped', async () => {
    writeDay(DAY, busySession(REPLAY_PREPARE_CHUNK * 2 + 10))
    const ended: ReplayEndReason[] = []
    let controller: ReplayController<Owner> | undefined
    let yields = 0
    controller = createReplayController<Owner>({
      dir,
      resolve: () => listing('s1', [DAY]),
      output: { state: () => {}, ended: (_o, reason) => ended.push(reason) },
      yieldToLoop: async () => {
        yields++
        controller!.end('deleted')
      }
    })
    expect(await controller.start(1, owner())).toEqual({ ok: false, error: 'invalid' })
    expect(yields).toBe(1)
    expect(ended).toEqual(['deleted'])
    expect(controller.active()).toBe(false)
    controller = undefined
  })
})

describe('seek (US-004 T3): play intent at the end (QA-US004-m2), coalescing (RP-US004-L1)', () => {
  const records = busySession(REPLAY_CHECKPOINT_EVERY * 2 + 7)
  const tl = buildTimeline(records, false)
  const duration = tl.end - tl.start

  it('playing: a seek to the end shows the normal end frame; a seek back plays on from there', async () => {
    const { h, me } = await started(records)
    h.clock.advance(300)
    h.controller.seek(me, duration)
    h.clock.advance(REPLAY_PUSH_INTERVAL_MS)
    expect(last(h)).toMatchObject({ playing: false, t: tl.end })
    // Held there: no frames, no timers (the end frame stays).
    h.clock.advance(5_000)
    expect(last(h)).toMatchObject({ playing: false, t: tl.end })
    const target = tl.times[300]! - tl.start
    h.controller.seek(me, target)
    expect(h.controller.current()!).toMatchObject({ playing: true })
    h.clock.advance(1_000)
    const frame = h.controller.current()!
    expect(frame.playing).toBe(true)
    expect(frame.t).toBeGreaterThan(tl.start + target)
    expect(frame.state).toEqual(await straightAt(records, frame.t))
  })

  it('pause or play drop the intent; a natural end keeps none', async () => {
    const target = tl.times[300]! - tl.start
    // Pause at the end (what the renderer sends when the user seeks from the end hold).
    const a = await started(records)
    a.h.controller.seek(a.me, duration)
    a.h.clock.advance(REPLAY_PUSH_INTERVAL_MS)
    expect(a.h.controller.pause(a.me)).toBe(true)
    a.h.controller.seek(a.me, target)
    a.h.clock.advance(1_000)
    expect(a.h.controller.current()!).toMatchObject({ playing: false })
    expect(a.h.controller.current()!.t).toBeCloseTo(tl.start + target, 6)
    // Paused from the start: a seek to the end and back stays paused.
    const b = await started(records)
    b.h.controller.pause(b.me)
    b.h.controller.seek(b.me, duration)
    b.h.clock.advance(REPLAY_PUSH_INTERVAL_MS)
    b.h.controller.seek(b.me, target)
    b.h.clock.advance(1_000)
    expect(b.h.controller.current()!).toMatchObject({ playing: false })
    // Played to the end at 16×: a seek back stays paused (the replay ended).
    const c = await started(records)
    c.h.controller.setSpeed(c.me, 16)
    for (let i = 0; i < 400 && c.h.controller.current()!.playing; i++) c.h.clock.advance(1_000)
    expect(c.h.controller.current()!).toMatchObject({ playing: false, t: tl.end })
    c.h.controller.seek(c.me, target)
    c.h.clock.advance(1_000)
    expect(c.h.controller.current()!).toMatchObject({ playing: false })
  })

  it('a tight loop of 1000 seeks applies the first at once and the last after the interval', async () => {
    const { h, me } = await started(records)
    h.controller.pause(me)
    h.clock.advance(REPLAY_PUSH_INTERVAL_MS)
    const before = h.frames.length
    const at = (i: number): number => tl.times[i]! - tl.start
    // Alternating between two points 499 events past a checkpoint (the costliest folds).
    const targets = Array.from({ length: 1_000 }, (_, i) => at(i % 2 ? 499 : 999))
    targets[999] = at(777)
    let applied = 0
    let lastT = h.controller.current()!.t
    for (const target of targets) {
      expect(h.controller.seek(me, target)).toBe(true)
      const t = h.controller.current()!.t
      if (t !== lastT) applied++
      lastT = t
    }
    // Only the first moved the replay; the latest waits for the interval.
    expect(applied).toBe(1)
    expect(h.controller.current()!.t).toBeCloseTo(tl.start + targets[0]!, 6)
    h.clock.advance(REPLAY_PUSH_INTERVAL_MS)
    const frame = h.controller.current()!
    expect(frame.t).toBeCloseTo(tl.start + at(777), 6)
    expect(frame.state).toEqual(await straightAt(records, frame.t))
    expect(last(h).t).toBe(frame.t)
    // Two frames for 1000 seeks (the first, then the last).
    expect(h.frames.length - before).toBeLessThanOrEqual(2)
    expect(h.clock.pending()).toBe(0)
  })

  it("while a seek waits, playback frames are held: the next frame is the seek's", async () => {
    const { h, me } = await started(records)
    h.clock.advance(1_000)
    const first = at0(tl, 200)
    const second = at0(tl, 800)
    h.controller.seek(me, first)
    h.clock.advance(10)
    h.controller.seek(me, second)
    const before = h.frames.length
    h.clock.advance(REPLAY_PUSH_INTERVAL_MS - 10)
    const pushed = h.frames.slice(before).map((f) => f.push)
    expect(pushed.length).toBeGreaterThan(0)
    expect(pushed[0]!.t).toBeCloseTo(tl.start + second, 6)
    expect(pushed[0]!.playing).toBe(true)
  })

  it('a wall clock stepped backwards delays a seek or a push by at most one interval (RP-US004-I1)', async () => {
    const { h, me } = await started(records)
    h.controller.pause(me)
    h.clock.advance(REPLAY_PUSH_INTERVAL_MS)
    const first = at0(tl, 200)
    const second = at0(tl, 800)
    expect(h.controller.seek(me, first)).toBe(true)
    expect(h.controller.current()!.t).toBeCloseTo(tl.start + first, 6)
    // The OS clock steps back a minute right after the seek.
    h.clock.stepBack(60_000)
    const before = h.frames.length
    expect(h.controller.seek(me, second)).toBe(true)
    h.clock.advance(REPLAY_PUSH_INTERVAL_MS)
    expect(h.controller.current()!.t).toBeCloseTo(tl.start + second, 6)
    expect(h.frames.slice(before).map((f) => f.push.t)).toContain(h.controller.current()!.t)
    // Same for a plain push request (speed change) right after a push and another step back.
    h.clock.advance(REPLAY_PUSH_INTERVAL_MS)
    h.controller.setSpeed(me, 4)
    h.clock.stepBack(60_000)
    const pushes = h.frames.length
    h.controller.setSpeed(me, 16)
    h.clock.advance(REPLAY_PUSH_INTERVAL_MS)
    expect(h.frames.length).toBeGreaterThan(pushes)
    expect(last(h).speed).toBe(16)
    expect(h.clock.pending()).toBe(0)
  })

  it('a seek waiting when the replay ends or is replaced is dropped', async () => {
    const { h, me } = await started(records)
    h.controller.pause(me)
    h.controller.seek(me, 1_000)
    h.controller.seek(me, 2_000)
    h.controller.stop(me)
    expect(h.clock.pending()).toBe(0)
    h.clock.advance(1_000)
    expect(h.errors).toEqual([])
  })
})

const at0 = (tl: ReturnType<typeof buildTimeline>, i: number): number => tl.times[i]! - tl.start

describe('seek perf (AC2): 2 h / 10k-event session', () => {
  it('a seek (fold from the nearest checkpoint + frame) stays far below 200 ms', async () => {
    // 10 000 events, 720 ms apart = 2 h.
    const records = busySession(10_000, 720).map((r, i) => ({ ...r, t: T0 + i * 720 }))
    writeDay(DAY, records)
    const h = harness()
    h.listed.set(1, listing('s1', [DAY]))
    const me = owner()
    const startedAt = performance.now()
    await h.controller.start(1, me)
    const startMs = performance.now() - startedAt
    h.controller.pause(me)
    const tl = buildTimeline(records, false)
    expect(tl.end - tl.start).toBe(9_999 * 720)
    // The worst case folds 499 events from a checkpoint; plus random points, back and forth.
    const targets = [
      ...Array.from({ length: 19 }, (_, k) => tl.times[k * 500 + 499]! - tl.start),
      ...Array.from({ length: 60 }, (_, k) => ((k * 7_919) % 100) / 100).map(
        (f) => f * (tl.end - tl.start)
      )
    ]
    let max = 0
    let total = 0
    for (const target of targets) {
      const t0 = performance.now()
      h.controller.seek(me, target)
      // The frame the seek pushes (built here so the cost includes it).
      const frame = h.controller.current()!
      const spent = performance.now() - t0
      max = Math.max(max, spent)
      total += spent
      expect(frame.t).toBeCloseTo(tl.start + target, 6)
      h.clock.advance(REPLAY_PUSH_INTERVAL_MS)
      expect(last(h).t).toBe(frame.t)
    }
    // Measured on the dev machine: see .10x/decisions/sde/replay.md (US-004 T1).
    if (process.env.PIXEL_REPORT_PERF) {
      console.log(
        `seek: max ${max.toFixed(2)} ms, mean ${(total / targets.length).toFixed(2)} ms, start ${startMs.toFixed(1)} ms`
      )
    }
    expect(max).toBeLessThan(50)
    expect(startMs).toBeLessThan(2_000)
  })
})

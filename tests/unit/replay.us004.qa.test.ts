// replay US-004 QA (independent of the SDE's tests): seek on the main ReplayController and the
// renderer's seek store.
// - Random walk: random seeks (exact event offsets, ±1 ms, inside capped gaps, out of range),
//   play at random speeds, pause — after every step the frame equals a fold of every event up to
//   the frame's time from the initial state (no checkpoints), and playback after a seek stays so.
// - A playing seek continues at the speed from the new point (virtual clock re-anchored).
// - Marks: ascending, one per new reducer wait, every mark is a frame where a wait starts.
// - Edge sessions: a single event (zero length), a seek while the start is still loading.
// - Renderer: the main process sends the seek's frame BEFORE the invoke reply (the push is
//   synchronous inside `seek` when ≥ 100 ms since the last one); the store must still show the
//   right position, and a slow click (hold > 100 ms) is documented.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  buildTimeline,
  createReplayController,
  foldEvent,
  REPLAY_GAP_CAP_MS,
  REPLAY_PUSH_INTERVAL_MS,
  type ReplayController,
  type ReplayTimers
} from '../../src/main/replay/controller'
import { encodeRecord, type ReplayRecord } from '../../src/main/replay/record'
import { localDay } from '../../src/main/replay/retention'
import type { ListedSession } from '../../src/main/replay/sessionIndex'
import { initialState, tick } from '../../src/main/state/reducer'
import { toSnapshot } from '../../src/main/state/snapshot'
import type { OfficeState, ReplayStartResult, ReplayStatePush } from '../../src/shared/types'
import {
  createReplaySession,
  shownOffset,
  type ReplayApi
} from '../../src/renderer/ui/replaySession'

const T0 = new Date(2026, 11, 14, 12, 0, 0).getTime()
const DAY = localDay(T0)

let base: string
let dir: string

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'pixel-replay-qa4-'))
  dir = join(base, 'recordings')
  mkdirSync(dir, { mode: 0o700 })
})

afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

/** Deterministic PRNG (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const rec = (t: number, k: ReplayRecord['k'], extra: Partial<ReplayRecord> = {}): ReplayRecord => ({
  t,
  k,
  s: 'qa-s',
  p: 'qa-project',
  ...extra
})

/**
 * A random session: ties, 0.1–3 s steps, capped gaps (15 s – 9 min, some long enough to go
 * stale), subagents, tools, approval prompts (several per wait sometimes), idle prompts, stops.
 */
function randomSession(n: number, seed: number): ReplayRecord[] {
  const r = rng(seed)
  const out: ReplayRecord[] = [rec(T0, 'SessionStart')]
  let t = T0
  for (let i = 1; i < n; i++) {
    const g = r()
    t +=
      g < 0.08 ? 0 : g < 0.12 ? 15_000 + Math.floor(r() * 540_000) : 100 + Math.floor(r() * 2_900)
    const sub = r() < 0.3 ? { a: `sub-${Math.floor(r() * 3)}`, at: 'Explore' } : {}
    const tool = r() < 0.5 ? 'Bash' : 'Read'
    const pick = r()
    if (pick < 0.12)
      out.push(rec(t, 'SubagentStart', { a: `sub-${Math.floor(r() * 3)}`, at: 'Explore' }))
    else if (pick < 0.3)
      out.push(rec(t, 'PreToolUse', { tool, u: `u${Math.floor(r() * 8)}`, ...sub }))
    else if (pick < 0.45)
      out.push(rec(t, 'PostToolUse', { tool, u: `u${Math.floor(r() * 8)}`, ...sub }))
    else if (pick < 0.6) out.push(rec(t, 'Notification', { n: 'permission_prompt', ...sub }))
    else if (pick < 0.65) out.push(rec(t, 'Notification', { n: 'idle_prompt' }))
    else if (pick < 0.73) out.push(rec(t, 'SubagentStop', { a: `sub-${Math.floor(r() * 3)}` }))
    else if (pick < 0.85) out.push(rec(t, 'Stop'))
    else out.push(rec(t, 'UserPromptSubmit'))
  }
  return out
}

/** Straight fold from the initial state (no checkpoints): every event with time ≤ `time`. */
function reference(records: ReplayRecord[], time: number): OfficeState {
  let state = initialState()
  for (const event of buildTimeline(records, false).events) {
    if (event.receivedAt > time) break
    state = foldEvent(state, event)
  }
  return toSnapshot(tick(state, time))
}

function fakeClock(start = 5_000_000): {
  now: () => number
  timers: ReplayTimers
  advance: (ms: number) => void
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
    }
  }
}

interface Owner {
  name: string
}

async function startedOn(records: ReplayRecord[]): Promise<{
  c: ReplayController<Owner>
  clock: ReturnType<typeof fakeClock>
  frames: ReplayStatePush[]
  me: Owner
}> {
  writeFileSync(join(dir, `${DAY}.ndjson`), records.map(encodeRecord).join(''), { mode: 0o600 })
  const clock = fakeClock()
  const frames: ReplayStatePush[] = []
  const listed: ListedSession = { sessionId: 'qa-s', days: [DAY], first: T0, last: T0, live: false }
  const c = createReplayController<Owner>({
    dir,
    resolve: (handle) => (handle === 1 ? listed : undefined),
    output: { state: (_o, push) => frames.push(push), ended: () => undefined },
    now: clock.now,
    timers: clock.timers,
    yieldToLoop: async () => undefined
  })
  const me = { name: 'win' }
  expect(await c.start(1, me)).toMatchObject({ ok: true })
  return { c, clock, frames, me }
}

describe('QA US-004 seek == straight play (random walk)', () => {
  for (const seed of [1, 7, 42]) {
    it(`seed ${seed}: random seeks / play / pause / speed always show the straight-play state`, async () => {
      const records = randomSession(2_600, seed)
      const tl = buildTimeline(records, false)
      const total = tl.end - tl.start
      const r = rng(seed * 31 + 5)
      const { c, clock, me } = await startedOn(records)
      c.pause(me)
      let checked = 0
      for (let step = 0; step < 120; step++) {
        const op = r()
        if (op < 0.55) {
          // Exact event offsets, ±1 ms, anywhere, and out of range.
          const i = Math.floor(r() * tl.times.length)
          const kind = r()
          const offset =
            kind < 0.3
              ? tl.times[i]! - tl.start
              : kind < 0.45
                ? tl.times[i]! - tl.start - 1
                : kind < 0.6
                  ? tl.times[i]! - tl.start + 1
                  : kind < 0.95
                    ? r() * total
                    : r() < 0.5
                      ? -r() * 1e6
                      : total + r() * 1e6
          expect(c.seek(me, offset)).toBe(true)
        } else if (op < 0.75) {
          c.play(me)
          c.setSpeed(me, ([1, 4, 16] as const)[Math.floor(r() * 3)]!)
          clock.advance(100 + Math.floor(r() * 3_000))
        } else if (op < 0.85) {
          c.pause(me)
        } else {
          clock.advance(50 + Math.floor(r() * 500))
        }
        const frame = c.current()!
        expect(frame.t).toBeGreaterThanOrEqual(tl.start)
        expect(frame.t).toBeLessThanOrEqual(tl.end)
        expect(frame.state).toEqual(reference(records, frame.t))
        checked++
      }
      expect(checked).toBe(120)
    })
  }
})

describe('QA US-004 seek while playing continues at speed from the new point (AC4)', () => {
  it('4×: one real second after a seek the replay is 4 s further (no gap in between)', async () => {
    // Uniform 300 ms steps, no gaps: playback time == record time.
    const records = [rec(T0, 'SessionStart')]
    for (let i = 1; i < 1_200; i++)
      records.push(
        rec(T0 + i * 300, i % 2 ? 'PreToolUse' : 'PostToolUse', {
          tool: 'Read',
          u: `u${i - (i % 2 ? 0 : 1)}`
        })
      )
    const { c, clock, me } = await startedOn(records)
    c.setSpeed(me, 4)
    clock.advance(2_000)
    expect(c.seek(me, 200_000)).toBe(true)
    expect(c.current()!.playing).toBe(true)
    expect(c.current()!.t - T0).toBeCloseTo(200_000, 3)
    clock.advance(1_000)
    const after = c.current()!
    expect(after.playing).toBe(true)
    expect(after.t - T0).toBeCloseTo(204_000, -2)
    expect(after.state).toEqual(reference(records, after.t))
    // A seek backwards while playing, then play on.
    c.seek(me, 10_000)
    clock.advance(500)
    expect(c.current()!.t - T0).toBeCloseTo(12_000, -2)
    expect(c.current()!.state).toEqual(reference(records, c.current()!.t))
  })

  it('a seek into a capped gap while playing: the gap then plays in the remaining capped time', async () => {
    // 0 s, 1 s, then a 100 s gap (plays as 10 s), then 102 s.
    const records = [
      rec(T0, 'SessionStart'),
      rec(T0 + 1_000, 'UserPromptSubmit'),
      rec(T0 + 101_000, 'PreToolUse', { tool: 'Bash', u: 'u1' }),
      rec(T0 + 102_000, 'PostToolUse', { tool: 'Bash', u: 'u1' })
    ]
    const { c, clock, me } = await startedOn(records)
    // Middle of the gap (record 51 s = playback 6 s): 5 s of playback remain until 101 s.
    c.seek(me, 51_000)
    expect(c.current()!.t - T0).toBeCloseTo(51_000, 3)
    expect(c.current()!.state).toEqual(reference(records, c.current()!.t))
    clock.advance(4_000)
    expect(c.current()!.t - T0).toBeLessThan(101_000)
    expect(c.current()!.playing).toBe(true)
    clock.advance(1_500)
    expect(c.current()!.t - T0).toBeGreaterThanOrEqual(101_000)
    expect(c.current()!.state).toEqual(reference(records, c.current()!.t))
    expect(REPLAY_GAP_CAP_MS).toBe(10_000)
  })
})

describe('QA US-004 marks (AC3)', () => {
  it('ascending, unique, each at an approval prompt; a wait visible on straight play has its mark', async () => {
    const records = randomSession(1_500, 99)
    const { c, me, frames } = await startedOn(records)
    c.pause(me)
    const { marks, start } = frames.at(-1)!
    expect(marks.length).toBeGreaterThan(0)
    expect(marks.length).toBeLessThanOrEqual(200)
    for (let i = 1; i < marks.length; i++) expect(marks[i]!).toBeGreaterThan(marks[i - 1]!)
    // A wait starts only at a permission prompt (a tie at the same ms may end it at once, so
    // the straight-play picture at that ms need not show it).
    const promptTimes = new Set(
      records
        .filter((r) => r.k === 'Notification' && r.n === 'permission_prompt')
        .map((r) => r.t - start)
    )
    for (const mark of marks) expect(promptTimes.has(mark), `mark ${mark}`).toBe(true)
    // Conversely: every approval wait seen at any event time on straight play has a mark at its start.
    const markSet = new Set(marks)
    const seen = new Set<number>()
    for (const r of records.slice(0, 600)) {
      for (const s of Object.values(reference(records, r.t).sessions)) {
        if (s.waitingSince !== undefined) seen.add(s.waitingSince - start)
      }
    }
    expect(seen.size).toBeGreaterThan(0)
    for (const since of seen) expect(markSet.has(since), `wait at ${since}`).toBe(true)
  })
})

describe('QA US-004 edge sessions', () => {
  it('a one-event session (zero length): any seek lands on it, paused or playing', async () => {
    const records = [rec(T0, 'SessionStart')]
    const { c, me } = await startedOn(records)
    for (const offset of [0, -5, 5, 1e9]) {
      expect(c.seek(me, offset)).toBe(true)
      expect(c.current()!.t).toBe(T0)
      expect(c.current()!.state).toEqual(reference(records, T0))
    }
  })

  it('another window and a window without a replay cannot seek', async () => {
    const records = randomSession(50, 3)
    const { c, me } = await startedOn(records)
    const before = c.current()!.t
    expect(c.seek({ name: 'other' }, 1_000)).toBe(false)
    expect(c.current()!.t).toBe(before)
    c.stop(me)
    expect(c.seek(me, 1_000)).toBe(false)
  })
})

// ---------- renderer store ----------

function fakeTimers(): {
  timers: { set: (cb: () => void, ms: number) => unknown; clear: (id: unknown) => void }
  fire: (ms: number) => void
} {
  let now = 0
  let next = 1
  const queue = new Map<number, { at: number; cb: () => void }>()
  return {
    timers: {
      set: (cb, ms) => {
        const id = next++
        queue.set(id, { at: now + ms, cb })
        return id
      },
      clear: (id) => {
        queue.delete(id as number)
      }
    },
    fire: (ms) => {
      now += ms
      for (const [id, t] of [...queue]) {
        if (t.at <= now && queue.has(id)) {
          queue.delete(id)
          t.cb()
        }
      }
    }
  }
}

function frameAt(t: number, extra: Partial<ReplayStatePush> = {}): ReplayStatePush {
  return {
    handle: 7,
    state: { sessions: {}, updatedAt: 1 },
    t,
    start: 1_000,
    end: 61_000,
    playing: false,
    speed: 1,
    truncated: false,
    marks: [],
    ...extra
  }
}

/**
 * A fake main that behaves like the real one: a seek pushes its frame synchronously (before the
 * invoke reply), then the reply resolves.
 */
function electronLikeApi(): {
  api: ReplayApi
  seeks: number[]
  playing: { value: boolean }
  push: (p: ReplayStatePush) => void
} {
  let onState: ((p: ReplayStatePush) => void) | undefined
  const seeks: number[] = []
  const playing = { value: false }
  const api: ReplayApi = {
    seekReplay: async (offset) => {
      seeks.push(offset)
      onState?.(frameAt(1_000 + offset, { playing: playing.value }))
      return true
    },
    startReplay: async (): Promise<ReplayStartResult> => ({
      ok: true,
      start: 1_000,
      end: 61_000,
      events: 3,
      truncated: false
    }),
    stopReplay: async () => true,
    playReplay: async () => true,
    pauseReplay: async () => true,
    setReplaySpeed: async () => true,
    onReplayState: (cb) => {
      onState = cb
      return () => undefined
    },
    onReplayEnded: () => () => undefined
  }
  return { api, seeks, playing, push: (p) => onState?.(p) }
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

describe('QA US-004 renderer store with main ordering (frame before reply)', () => {
  it('paused: the shown position is the frame after a seek; ←/→ keep stepping from it', async () => {
    const m = electronLikeApi()
    const t = fakeTimers()
    const s = createReplaySession(m.api, t.timers)
    const p = s.start(7)
    m.push(frameAt(1_000))
    await p
    s.seek(30_000, true)
    await flush()
    expect(shownOffset(s.get())).toBe(30_000)
    t.fire(200)
    s.step(10_000)
    await flush()
    t.fire(200)
    s.step(10_000)
    await flush()
    expect(m.seeks).toEqual([30_000, 40_000, 50_000])
    expect(shownOffset(s.get())).toBe(50_000)
    // The frame position agrees with what is shown.
    expect(s.get().frame!.t - 1_000).toBe(50_000)
  })

  it('a frame not caused by a seek (e.g. play) replaces a seek that main already answered', async () => {
    const m = electronLikeApi()
    const t = fakeTimers()
    const s = createReplaySession(m.api, t.timers)
    const p = s.start(7)
    m.push(frameAt(1_000))
    await p
    s.seek(30_000, true)
    await flush()
    // Main now plays on: frames move on and the bar must follow them, not the old seek.
    m.push(frameAt(31_100, { playing: true }))
    expect(shownOffset(s.get())).toBe(30_100)
    expect(s.get().seekTo).toBeUndefined()
  })

  it('a slow click (press held > 100 ms, no move) sends the same offset twice (documented)', async () => {
    const m = electronLikeApi()
    const t = fakeTimers()
    const s = createReplaySession(m.api, t.timers)
    const p = s.start(7)
    m.push(frameAt(1_000))
    await p
    // pointerdown → seek(x), hold 300 ms, pointerup at the same x → seek(x, final).
    s.seek(20_000)
    await flush()
    t.fire(300)
    s.seek(20_000, true)
    await flush()
    expect(m.seeks).toEqual([20_000, 20_000])
  })
})

describe('QA US-004 findings (fixed in US-004 T3)', () => {
  // QA-US004-M1: AC4 "seeking while paused stays paused" — a paused seek to the very end (End,
  // → near the end, drag to the right edge) produces a frame paused at the end, and the US-003
  // end hold treated it like a played-out recording: 2 s later the office was back to live.
  // Fixed: the hold arms only when playback reached the end.
  it('M1: paused, a seek to the end keeps the replay (no end hold → live)', async () => {
    const m = electronLikeApi()
    const t = fakeTimers()
    const s = createReplaySession(m.api, t.timers)
    const p = s.start(7)
    m.push(frameAt(1_000))
    await p
    s.seek(60_000, true)
    await flush()
    expect(s.get().frame!.t).toBe(61_000)
    t.fire(5_000)
    expect(s.get().phase).toBe('replaying')
  })

  // QA-US004-m2: a drag while playing that passes over the end (the throttled seek reaches main
  // at the end) and is released back mid-track left the replay paused. Fixed: main keeps the
  // play intent after a seek to the end, so the seek back plays on.
  it('m2: playing, a drag over the end and back keeps playing (AC4)', async () => {
    const records = [rec(T0, 'SessionStart')]
    for (let i = 1; i < 400; i++) records.push(rec(T0 + i * 300, 'UserPromptSubmit'))
    const { c, clock, me } = await startedOn(records)
    expect(c.current()!.playing).toBe(true)
    c.seek(me, 1e9) // the drag's throttled seek at the right edge
    c.seek(me, 50_000) // the release mid-track
    // Seeks are coalesced (RP-US004-L1): the release is applied when the interval is over.
    clock.advance(REPLAY_PUSH_INTERVAL_MS)
    expect(c.current()!.playing).toBe(true)
    expect(c.current()!.t - T0).toBeGreaterThanOrEqual(50_000)
    expect(c.current()!.t - T0).toBeLessThan(51_000)
  })
})

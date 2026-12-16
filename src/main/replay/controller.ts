// Replay controller (replay US-003, ADR-012 decision 5). Electron-free.
//
// Loads one recorded session (a handle of the latest History listing, resolved in main only),
// reading the store through `readDays` alone and keeping that session's records only (at most
// REPLAY_MAX_EVENTS). It then rebuilds the office with the live reducer — `reduce(s, e, e.t)` at
// record time, `tick(s, t)` at the replay's position — on a virtual clock (1×/4×/16×; a gap
// longer than REPLAY_GAP_CAP_MS plays as REPLAY_GAP_CAP_MS) and hands frames to `output`, at most
// one per REPLAY_PUSH_INTERVAL_MS.
//
// Isolation (AC3/AC5): this module never sees the live store, the event bus, the push gate's
// buffers, the tray, notifications, mutes or the recorder. Its state is its own; frames leave
// only through `output`, to the window that started the replay.
//
// Seek (US-004): the fold of events ("folded") is kept apart from the frame state (folded plus
// `tick` at the position). At start the whole session is folded once (in chunks, yielding to the
// event loop) into a checkpoint every REPLAY_CHECKPOINT_EVERY events and the approval-wait marks;
// `seek` and `stateAt` then fold at most REPLAY_CHECKPOINT_EVERY - 1 events from the nearest
// checkpoint, never from the start.
// Seeks are coalesced (RP-US004-L1): at most one is applied per REPLAY_PUSH_INTERVAL_MS — the
// first at once, the latest of the rest when the interval is over — so a flood of seeks costs
// main at most ~10 folds per second. Play intent (QA-US004-m2): a seek that lands at the end of
// a playing replay stops there like a normal end (frame `playing: false`, `t === end`) but keeps
// the intent to play, so a later seek back (a drag that touched the end and came back) plays on
// from there. play / pause / a natural end drop that intent.
import type {
  IngestEvent,
  OfficeState,
  RecordingsListError,
  ReplayEndReason,
  ReplaySpeed,
  ReplayStartResult,
  ReplayStatePush
} from '../../shared/types'
import { initialState, reduce, tick } from '../state/reducer'
import { toSnapshot } from '../state/snapshot'
import { readDays, type ReadOptions, type ReadSummary } from './read'
import type { ReplayRecord } from './record'
import type { ListedSession } from './sessionIndex'

/** Events of one session that are replayed; past it the replay is `truncated`. */
export const REPLAY_MAX_EVENTS = 50_000
/** A quiet stretch between two events longer than this plays as this long (at 1×). */
export const REPLAY_GAP_CAP_MS = 10_000
/** Frames (and pushes) are at least this far apart: ≤ 10/s. */
export const REPLAY_PUSH_INTERVAL_MS = 100
/** A checkpoint of the fold every this many events (US-004 seek). */
export const REPLAY_CHECKPOINT_EVERY = 500
/** Approval-wait marks sent with each frame; more are thinned evenly (first and last kept). */
export const REPLAY_MAX_MARKS = 200
/** Events folded between two yields to the event loop while preparing checkpoints at start. */
export const REPLAY_PREPARE_CHUNK = 5_000
/** Real time one frame may advance at most (a stalled main thread or sleep does not jump). */
export const REPLAY_MAX_FRAME_MS = 1_000

export interface ReplayTimers {
  setTimeout: (callback: () => void, ms: number) => unknown
  clearTimeout: (handle: unknown) => void
}

/** Where frames and the end notice go (ipc.ts: the owning window, through the replay gate). */
export interface ReplayOutput<C> {
  state: (owner: C, push: ReplayStatePush) => void
  ended: (owner: C, reason: ReplayEndReason) => void
}

export interface ReplayControllerOptions<C> {
  /** The store dir (`<userData>/recordings`). */
  dir: string
  /** `listing.resolve`: the session behind a handle of the latest listing. */
  resolve: (handle: unknown) => ListedSession | undefined
  output: ReplayOutput<C>
  /** Tests: the reader (default `readDays`). */
  read?: (dir: string, days: readonly string[], options: ReadOptions) => Promise<ReadSummary>
  /** Real clock driving the virtual one (default `Date.now`). */
  now?: () => number
  timers?: ReplayTimers
  maxEvents?: number
  /** Called when a frame or a load throws (the replay then ends with `error`). */
  onError?: (error: unknown) => void
  /**
   * Called when a replay's read fails (maintenance US-008, `createListFailureLog`): the store dir
   * was refused (`store-refused`) or the read threw (`read-failed`). Must not throw.
   */
  onReadFailed?: (reason: RecordingsListError) => void
  /** Tests: how the checkpoint fold at start yields to the event loop (default setImmediate). */
  yieldToLoop?: () => Promise<void>
}

export interface ReplayController<C> {
  /** Loads and starts playing a listed session for `owner`; replaces any current replay. */
  start: (handle: unknown, owner: C) => Promise<ReplayStartResult>
  /** Ends `owner`'s replay (reason `user`). False when `owner` has none. */
  stop: (owner: C) => boolean
  play: (owner: C) => boolean
  pause: (owner: C) => boolean
  /** The caller validates `speed` (`isReplaySpeed`). */
  setSpeed: (owner: C, speed: ReplaySpeed) => boolean
  /**
   * Moves `owner`'s replay to `offset` ms after the session's first event (record time, the
   * same base as `marks`; elapsed = `t - start` in frames), clamped to [0, end - start]. Keeps
   * play / pause; a playing replay continues from there (at the end it stops, as at a normal
   * end, but a later seek back before any play / pause plays on). Pushes the new frame (through
   * the push throttle). Coalesced: at most one seek is applied per REPLAY_PUSH_INTERVAL_MS (the
   * first at once, the latest at the end of the interval); true at once either way. The caller
   * validates `offset` (finite number). False when `owner` has no replay.
   */
  seek: (owner: C, offset: number) => boolean
  /** Ends the replay whoever owns it (delete-all, quit). */
  end: (reason: ReplayEndReason) => void
  /** `owner`'s window closed or its page navigated: its replay (or pending start) ends. */
  ownerGone: (owner: C) => void
  /** True while a replay is loaded (playing or paused). */
  active: () => boolean
  /** The replay's current frame (tests, diagnostics). */
  current: () => ReplayStatePush | undefined
  /**
   * The replayed state at record time `t` (clamped to the session), folded from the nearest
   * checkpoint; does not move the replay. US-004's seek builds on it.
   */
  stateAt: (t: number) => OfficeState | undefined
}

/** A record back as the IngestEvent the live reducer saw (minus `target`, never recorded). */
export function recordToEvent(record: ReplayRecord): IngestEvent {
  const event: IngestEvent = {
    kind: record.k,
    name: record.k,
    sessionId: record.s,
    project: record.p,
    receivedAt: record.t
  }
  if (record.a !== undefined) event.agentId = record.a
  if (record.at !== undefined) event.agentType = record.at
  if (record.tool !== undefined) event.tool = record.tool
  if (record.u !== undefined) event.toolUseId = record.u
  if (record.n !== undefined) event.notificationType = record.n
  if (record.pm !== undefined) event.permissionMode = record.pm
  return event
}

/** One reducer step: expiry up to the event's time first (as the live 1 s tick would), then the event. */
export function foldEvent(state: OfficeState, event: IngestEvent): OfficeState {
  return reduce(tick(state, event.receivedAt), event, event.receivedAt)
}

/** A loaded session, immutable once built. */
export interface ReplayTimeline {
  events: IngestEvent[]
  /** Record times (ms since the epoch), ascending. */
  times: number[]
  /** Playback offsets (ms at 1× from the first event), gaps capped. */
  offsets: number[]
  start: number
  end: number
  truncated: boolean
}

/**
 * Builds the timeline from a session's records in read order: stable sort by time (ties keep
 * read order: (t, seq)), gaps capped for playback.
 */
export function buildTimeline(records: ReplayRecord[], truncated: boolean): ReplayTimeline {
  const sorted = records
    .map((record, seq) => ({ record, seq }))
    .sort((a, b) => a.record.t - b.record.t || a.seq - b.seq)
  const events = sorted.map(({ record }) => recordToEvent(record))
  const times = events.map((event) => event.receivedAt)
  const offsets: number[] = []
  let offset = 0
  for (let i = 0; i < times.length; i++) {
    if (i > 0) offset += Math.min(times[i]! - times[i - 1]!, REPLAY_GAP_CAP_MS)
    offsets.push(offset)
  }
  return { events, times, offsets, start: times[0] ?? 0, end: times.at(-1) ?? 0, truncated }
}

/** At most `cap` values, evenly spread over `values` (first and last kept). */
export function thinMarks(values: readonly number[], cap = REPLAY_MAX_MARKS): number[] {
  if (values.length <= cap) return [...values]
  if (cap <= 1) return values.slice(0, cap)
  const out: number[] = []
  for (let k = 0; k < cap; k++) {
    const value = values[Math.round((k * (values.length - 1)) / (cap - 1))]!
    if (out.at(-1) !== value) out.push(value)
  }
  return out
}

/** Index of the last offset ≤ `position` (-1 when none). */
function lastAtOrBefore(values: number[], position: number): number {
  let lo = 0
  let hi = values.length - 1
  let found = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (values[mid]! <= position) {
      found = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return found
}

/**
 * Record time at a playback position: inside a (possibly compressed) gap the record clock moves
 * linearly from one event to the next, so the timeline still shows real time.
 */
export function recordTimeAt(timeline: ReplayTimeline, position: number): number {
  const { offsets, times } = timeline
  const i = lastAtOrBefore(offsets, position)
  if (i < 0) return timeline.start
  if (i >= offsets.length - 1) return timeline.end
  const span = offsets[i + 1]! - offsets[i]!
  if (span <= 0) return times[i]!
  return times[i]! + ((position - offsets[i]!) * (times[i + 1]! - times[i]!)) / span
}

/**
 * Playback position of record time `time` (the inverse of `recordTimeAt`): linear inside a
 * (possibly compressed) gap, 0 before the first event, the duration at or after the last.
 */
export function positionAt(timeline: ReplayTimeline, time: number): number {
  const { offsets, times } = timeline
  const i = lastAtOrBefore(times, time)
  if (i < 0) return 0
  if (i >= times.length - 1) return offsets.at(-1) ?? 0
  // times[i] ≤ time < times[i + 1], so the span is positive.
  const span = times[i + 1]! - times[i]!
  return offsets[i]! + ((time - times[i]!) * (offsets[i + 1]! - offsets[i]!)) / span
}

export interface Checkpoint {
  /** Events applied. */
  applied: number
  state: OfficeState
}

/** A session folded once: a checkpoint every REPLAY_CHECKPOINT_EVERY events, and the marks. */
export interface PreparedTimeline {
  /** `checkpoints[k].applied === k * REPLAY_CHECKPOINT_EVERY`; the first is the initial state. */
  checkpoints: Checkpoint[]
  /**
   * Approval-wait starts, ms after `start`, ascending, deduped, at most REPLAY_MAX_MARKS
   * (thinned evenly): wherever the reducer gives a session a new `waitingSince` (a wait for
   * approval begins; a second prompt during the same wait merges into it, as live).
   */
  marks: number[]
}

/** Adds a mark for each approval wait `next` holds that `previous` did not (a new `waitingSince`). */
function waitStarts(previous: OfficeState, next: OfficeState, start: number, out: number[]): void {
  if (next === previous) return
  for (const id of Object.keys(next.sessions)) {
    const since = next.sessions[id]!.waitingSince
    if (since === undefined || previous.sessions[id]?.waitingSince === since) continue
    const mark = since - start
    if (out.at(-1) !== mark) out.push(mark)
  }
}

/**
 * Folds the whole timeline once with `foldEvent` (the same steps playback takes), keeping a
 * checkpoint every REPLAY_CHECKPOINT_EVERY events and the approval-wait marks. `pause` is
 * awaited every REPLAY_PREPARE_CHUNK events; it returning false abandons the fold (undefined).
 */
export async function prepareTimeline(
  timeline: ReplayTimeline,
  pause: () => Promise<boolean> = async () => true
): Promise<PreparedTimeline | undefined> {
  const { events, start } = timeline
  let state = initialState()
  const checkpoints: Checkpoint[] = [{ applied: 0, state }]
  const marks: number[] = []
  for (let i = 0; i < events.length; i++) {
    if (i > 0 && i % REPLAY_PREPARE_CHUNK === 0 && !(await pause())) return undefined
    const next = foldEvent(state, events[i]!)
    waitStarts(state, next, start, marks)
    state = next
    if ((i + 1) % REPLAY_CHECKPOINT_EVERY === 0) checkpoints.push({ applied: i + 1, state })
  }
  return { checkpoints, marks: thinMarks(marks) }
}

interface Replay<C> {
  owner: C
  handle: number
  timeline: ReplayTimeline
  /** Playback position (ms at 1× from the first event). */
  position: number
  /** Events folded into `folded`. */
  applied: number
  folded: OfficeState
  checkpoints: Checkpoint[]
  marks: number[]
  playing: boolean
  speed: ReplaySpeed
  /** Real time of the last advance (while playing). */
  lastReal: number
  /**
   * Stopped at the end by a seek while playing: a seek back before the end plays on
   * (QA-US004-m2). Dropped by play / pause.
   */
  resumeOnSeek: boolean
}

const defaultTimers: ReplayTimers = {
  setTimeout: (callback, ms) => {
    const handle = setTimeout(callback, ms)
    handle.unref?.()
    return handle
  },
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout)
}

export function createReplayController<C>(
  options: ReplayControllerOptions<C>
): ReplayController<C> {
  const read = options.read ?? readDays
  const now = options.now ?? (() => Date.now())
  const timers = options.timers ?? defaultTimers
  const maxEvents = options.maxEvents ?? REPLAY_MAX_EVENTS
  const { output } = options
  const onError = options.onError ?? (() => {})
  const readFailed = (reason: RecordingsListError): void => {
    try {
      options.onReadFailed?.(reason)
    } catch {
      // Logging must never break the replay.
    }
  }
  const yieldToLoop =
    options.yieldToLoop ?? (() => new Promise<void>((resolve) => setImmediate(resolve)))

  let replay: Replay<C> | undefined
  /** A start whose load is running: superseded by a later start, or dropped by end/ownerGone. */
  let pending: { owner: C; generation: number } | undefined
  let generation = 0
  let frameTimer: unknown
  let pushTimer: unknown
  let lastPushAt = -Infinity
  /** RP-US004-L1: the latest seek waiting for the interval to pass, and when one was applied. */
  let seekTimer: unknown
  let pendingSeek: number | undefined
  let lastSeekAt = -Infinity

  const clearTimers = (): void => {
    if (frameTimer !== undefined) timers.clearTimeout(frameTimer)
    if (pushTimer !== undefined) timers.clearTimeout(pushTimer)
    if (seekTimer !== undefined) timers.clearTimeout(seekTimer)
    frameTimer = undefined
    pushTimer = undefined
    seekTimer = undefined
    pendingSeek = undefined
  }

  const safeEnded = (owner: C, reason: ReplayEndReason): void => {
    try {
      output.ended(owner, reason)
    } catch (error) {
      onError(error)
    }
  }

  /** Drops the current replay (and a pending start) without telling anyone. */
  const drop = (): void => {
    clearTimers()
    replay = undefined
    pending = undefined
    generation++
  }

  /** Ends the current replay and/or pending start; each owner hears `reason` once. */
  const finish = (reason: ReplayEndReason, notify = true): void => {
    const owners = new Set<C>()
    if (replay) owners.add(replay.owner)
    if (pending) owners.add(pending.owner)
    drop()
    if (notify) for (const owner of owners) safeEnded(owner, reason)
  }

  const fail = (error: unknown): void => {
    onError(error)
    finish('error')
  }

  /** Folds events up to playback `position` into the current replay (forward only). */
  const foldTo = (current: Replay<C>, position: number): void => {
    const { events, offsets } = current.timeline
    while (current.applied < events.length && offsets[current.applied]! <= position) {
      current.folded = foldEvent(current.folded, events[current.applied]!)
      current.applied++
    }
    current.position = position
  }

  /**
   * The fold of the first `count` events: from the nearest checkpoint ≤ count, or from the
   * replay's own fold when that is nearer (a short seek forward).
   */
  const foldedAt = (current: Replay<C>, count: number): OfficeState => {
    const { checkpoints, timeline } = current
    const checkpoint =
      checkpoints[Math.min(Math.floor(count / REPLAY_CHECKPOINT_EVERY), checkpoints.length - 1)]!
    let applied = checkpoint.applied
    let state = checkpoint.state
    if (current.applied <= count && current.applied > applied) {
      applied = current.applied
      state = current.folded
    }
    for (let i = applied; i < count; i++) state = foldEvent(state, timeline.events[i]!)
    return state
  }

  /** Moves the replay to playback `position`, as if it had played there. */
  const moveTo = (current: Replay<C>, position: number): void => {
    const count = lastAtOrBefore(current.timeline.offsets, position) + 1
    current.folded = foldedAt(current, count)
    current.applied = count
    current.position = position
  }

  const durationOf = (timeline: ReplayTimeline): number => timeline.offsets.at(-1) ?? 0

  const frameOf = (current: Replay<C>): ReplayStatePush => {
    const t = recordTimeAt(current.timeline, current.position)
    return {
      handle: current.handle,
      // Sessions only: no mutes, no 10x board, no runs.
      state: toSnapshot(tick(current.folded, t)),
      t,
      start: current.timeline.start,
      end: current.timeline.end,
      playing: current.playing,
      speed: current.speed,
      truncated: current.timeline.truncated,
      marks: [...current.marks]
    }
  }

  const pushNow = (): void => {
    pushTimer = undefined
    const current = replay
    // A seek is waiting: its own push follows, so the renderer's next frame is the seek's.
    if (!current || seekTimer !== undefined) return
    lastPushAt = now()
    try {
      output.state(current.owner, frameOf(current))
    } catch (error) {
      fail(error)
    }
  }

  /**
   * Time left until REPLAY_PUSH_INTERVAL_MS has passed since `last`, within [0, interval]
   * (RP-US004-I1): if the wall clock stepped backwards past `last`, the interval counts as passed,
   * so a clock step never holds a seek or a frame longer than one interval.
   */
  const waitAfter = (last: number): number => {
    const elapsed = now() - last
    return elapsed < 0 ? 0 : Math.max(0, REPLAY_PUSH_INTERVAL_MS - elapsed)
  }

  /** Sends the current frame now, or as soon as REPLAY_PUSH_INTERVAL_MS has passed (coalesced). */
  const requestPush = (): void => {
    if (pushTimer !== undefined) return
    const wait = waitAfter(lastPushAt)
    if (wait <= 0) pushNow()
    else pushTimer = timers.setTimeout(pushNow, wait)
  }

  /** Moves a playing replay to the real clock's now; stops it at the end of the session. */
  const advance = (current: Replay<C>): void => {
    if (!current.playing) return
    const real = now()
    const elapsed = Math.min(Math.max(0, real - current.lastReal), REPLAY_MAX_FRAME_MS)
    current.lastReal = real
    const duration = durationOf(current.timeline)
    const position = Math.min(duration, current.position + elapsed * current.speed)
    foldTo(current, position)
    // The end of the session: paused there; the renderer decides to hold or exit.
    if (position >= duration) current.playing = false
  }

  const scheduleFrame = (): void => {
    if (frameTimer !== undefined) timers.clearTimeout(frameTimer)
    frameTimer = undefined
    if (!replay?.playing) return
    frameTimer = timers.setTimeout(frame, REPLAY_PUSH_INTERVAL_MS)
  }

  function frame(): void {
    frameTimer = undefined
    const current = replay
    if (!current) return
    try {
      advance(current)
    } catch (error) {
      fail(error)
      return
    }
    requestPush()
    scheduleFrame()
  }

  /** Moves `current` to `offset` (ms after start) now and pushes; false if the fold failed. */
  const applySeek = (current: Replay<C>, offset: number): boolean => {
    lastSeekAt = now()
    const { timeline } = current
    const time = timeline.start + Math.min(Math.max(offset, 0), timeline.end - timeline.start)
    const duration = durationOf(timeline)
    try {
      moveTo(current, Math.min(duration, positionAt(timeline, time)))
    } catch (error) {
      fail(error)
      return false
    }
    if (current.playing || current.resumeOnSeek) {
      // The virtual clock continues from here; at the end it stops, as a normal end would, but
      // keeps the intent to play for a seek back.
      current.lastReal = now()
      current.playing = current.position < duration
      current.resumeOnSeek = !current.playing && duration > 0
    }
    scheduleFrame()
    requestPush()
    return true
  }

  function seekLater(): void {
    seekTimer = undefined
    const current = replay
    const offset = pendingSeek
    pendingSeek = undefined
    if (current && offset !== undefined) applySeek(current, offset)
  }

  const owned = (owner: C): Replay<C> | undefined =>
    replay && replay.owner === owner ? replay : undefined

  const load = async (
    listed: ListedSession,
    mine: number
  ): Promise<{ records: ReplayRecord[]; truncated: boolean; refused: boolean }> => {
    const records: ReplayRecord[] = []
    let truncated = false
    // Only through the bounded reader; days that were pruned are simply missing (skipped).
    const summary = await read(options.dir, listed.days, {
      onRecord: (record) => {
        // Superseded or ended meanwhile: stop reading (the result is discarded anyway).
        if (pending?.generation !== mine) return false
        if (record.s !== listed.sessionId) return true
        if (records.length >= maxEvents) {
          truncated = true
          return false
        }
        records.push(record)
        return true
      }
    })
    return { records, truncated, refused: summary.error !== undefined }
  }

  return {
    async start(handle, owner) {
      // Starting another replaces the current one; another window's replay ends ("user").
      const previous = new Set<C>()
      if (replay) previous.add(replay.owner)
      if (pending) previous.add(pending.owner)
      previous.delete(owner)
      drop()
      for (const other of previous) safeEnded(other, 'user')

      const listed = options.resolve(handle)
      if (!listed || typeof handle !== 'number') {
        safeEnded(owner, 'invalid')
        return { ok: false, error: 'invalid' }
      }
      const mine = ++generation
      pending = { owner, generation: mine }
      let loaded: Awaited<ReturnType<typeof load>>
      try {
        loaded = await load(listed, mine)
        if (loaded.refused) readFailed('store-refused')
      } catch (error) {
        onError(error)
        readFailed('read-failed')
        loaded = { records: [], truncated: false, refused: true }
      }
      // Superseded by a later start, or ended meanwhile (delete, quit, window gone).
      if (pending?.generation !== mine) return { ok: false, error: 'invalid' }
      if (loaded.refused || loaded.records.length === 0) {
        pending = undefined
        const error = loaded.refused ? 'error' : 'invalid'
        safeEnded(owner, error)
        return { ok: false, error }
      }
      let timeline: ReplayTimeline
      let prepared: PreparedTimeline | undefined
      try {
        timeline = buildTimeline(loaded.records, loaded.truncated)
        // Checkpoints and marks for the whole session; a superseded start stops at its next yield.
        prepared = await prepareTimeline(timeline, async () => {
          await yieldToLoop()
          return pending?.generation === mine
        })
      } catch (error) {
        if (pending?.generation !== mine) return { ok: false, error: 'invalid' }
        pending = undefined
        onError(error)
        safeEnded(owner, 'error')
        return { ok: false, error: 'error' }
      }
      if (!prepared || pending?.generation !== mine) return { ok: false, error: 'invalid' }
      pending = undefined
      const current: Replay<C> = {
        owner,
        handle,
        timeline,
        position: 0,
        applied: 0,
        folded: initialState(),
        checkpoints: prepared.checkpoints,
        marks: prepared.marks,
        playing: true,
        speed: 1,
        lastReal: now(),
        resumeOnSeek: false
      }
      replay = current
      try {
        foldTo(current, 0)
      } catch (error) {
        fail(error)
        return { ok: false, error: 'error' }
      }
      if (durationOf(timeline) <= 0) current.playing = false
      lastPushAt = -Infinity
      lastSeekAt = -Infinity
      requestPush()
      scheduleFrame()
      return {
        ok: true,
        start: timeline.start,
        end: timeline.end,
        events: timeline.events.length,
        truncated: timeline.truncated
      }
    },

    stop(owner) {
      if (!owned(owner)) {
        // A start still loading for this window is dropped too.
        if (pending?.owner !== owner) return false
      }
      finish('user')
      return true
    },

    play(owner) {
      const current = owned(owner)
      if (!current) return false
      current.resumeOnSeek = false
      if (current.playing) return true
      try {
        // At the end: play again from the start.
        if (current.position >= durationOf(current.timeline)) {
          current.position = 0
          current.applied = 0
          current.folded = initialState()
          foldTo(current, 0)
        }
      } catch (error) {
        fail(error)
        return false
      }
      current.playing = durationOf(current.timeline) > 0
      current.lastReal = now()
      requestPush()
      scheduleFrame()
      return true
    },

    pause(owner) {
      const current = owned(owner)
      if (!current) return false
      current.resumeOnSeek = false
      if (!current.playing) return true
      try {
        advance(current)
      } catch (error) {
        fail(error)
        return false
      }
      current.playing = false
      scheduleFrame()
      requestPush()
      return true
    },

    setSpeed(owner, speed) {
      const current = owned(owner)
      if (!current) return false
      if (current.speed === speed) return true
      try {
        // What played so far played at the old speed.
        advance(current)
      } catch (error) {
        fail(error)
        return false
      }
      current.speed = speed
      scheduleFrame()
      requestPush()
      return true
    },

    seek(owner, offset) {
      const current = owned(owner)
      if (!current) return false
      // RP-US004-L1: within the interval only the latest target is kept (applied when it ends).
      const wait = waitAfter(lastSeekAt)
      if (seekTimer === undefined && wait <= 0) return applySeek(current, offset)
      pendingSeek = offset
      if (seekTimer === undefined) seekTimer = timers.setTimeout(seekLater, wait)
      return true
    },

    end(reason) {
      if (!replay && !pending) return
      finish(reason)
    },

    ownerGone(owner) {
      if (replay?.owner !== owner && pending?.owner !== owner) return
      finish('window-closed')
    },

    active: () => replay !== undefined,

    current: () => (replay ? frameOf(replay) : undefined),

    stateAt(t) {
      const current = replay
      if (!current) return undefined
      // Events at or before t (clamped to the session).
      const count = lastAtOrBefore(current.timeline.times, t) + 1
      const at = Math.min(Math.max(t, current.timeline.start), current.timeline.end)
      return tick(foldedAt(current, count), at)
    }
  }
}

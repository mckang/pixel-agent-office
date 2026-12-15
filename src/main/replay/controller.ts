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
// Seek-ready (US-004): the fold of events ("folded") is kept apart from the frame state (folded
// plus `tick` at the position), and a checkpoint of the fold is kept every REPLAY_CHECKPOINT_EVERY
// events, so `stateAt(t)` (and a later seek) folds from the nearest checkpoint.
import type {
  IngestEvent,
  OfficeState,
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
/** Approval marks sent with each frame (the first ones). */
export const REPLAY_MAX_MARKS = 1_000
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
  marks: number[]
}

/**
 * Builds the timeline from a session's records in read order: stable sort by time (ties keep
 * read order: (t, seq)), gaps capped for playback, approval marks.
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
  const start = times[0] ?? 0
  const marks: number[] = []
  for (const event of events) {
    if (marks.length >= REPLAY_MAX_MARKS) break
    if (event.kind === 'Notification' && event.notificationType === 'permission_prompt') {
      const mark = event.receivedAt - start
      if (marks.at(-1) !== mark) marks.push(mark)
    }
  }
  return { events, times, offsets, start, end: times.at(-1) ?? 0, truncated, marks }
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

interface Checkpoint {
  /** Events applied. */
  applied: number
  state: OfficeState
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
  playing: boolean
  speed: ReplaySpeed
  /** Real time of the last advance (while playing). */
  lastReal: number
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

  let replay: Replay<C> | undefined
  /** A start whose load is running: superseded by a later start, or dropped by end/ownerGone. */
  let pending: { owner: C; generation: number } | undefined
  let generation = 0
  let frameTimer: unknown
  let pushTimer: unknown
  let lastPushAt = -Infinity

  const clearTimers = (): void => {
    if (frameTimer !== undefined) timers.clearTimeout(frameTimer)
    if (pushTimer !== undefined) timers.clearTimeout(pushTimer)
    frameTimer = undefined
    pushTimer = undefined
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

  /** Folds events up to playback `position` into the current replay. */
  const foldTo = (current: Replay<C>, position: number): void => {
    const { events, offsets } = current.timeline
    while (current.applied < events.length && offsets[current.applied]! <= position) {
      current.folded = foldEvent(current.folded, events[current.applied]!)
      current.applied++
      if (current.applied % REPLAY_CHECKPOINT_EVERY === 0) {
        const last = current.checkpoints.at(-1)
        if (!last || last.applied < current.applied) {
          current.checkpoints.push({ applied: current.applied, state: current.folded })
        }
      }
    }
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
      marks: [...current.timeline.marks]
    }
  }

  const pushNow = (): void => {
    pushTimer = undefined
    const current = replay
    if (!current) return
    lastPushAt = now()
    try {
      output.state(current.owner, frameOf(current))
    } catch (error) {
      fail(error)
    }
  }

  /** Sends the current frame now, or as soon as REPLAY_PUSH_INTERVAL_MS has passed (coalesced). */
  const requestPush = (): void => {
    if (pushTimer !== undefined) return
    const wait = lastPushAt + REPLAY_PUSH_INTERVAL_MS - now()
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
      } catch (error) {
        onError(error)
        loaded = { records: [], truncated: false, refused: true }
      }
      // Superseded by a later start, or ended meanwhile (delete, quit, window gone).
      if (pending?.generation !== mine) return { ok: false, error: 'invalid' }
      pending = undefined
      if (loaded.refused || loaded.records.length === 0) {
        const error = loaded.refused ? 'error' : 'invalid'
        safeEnded(owner, error)
        return { ok: false, error }
      }
      let timeline: ReplayTimeline
      try {
        timeline = buildTimeline(loaded.records, loaded.truncated)
      } catch (error) {
        onError(error)
        safeEnded(owner, 'error')
        return { ok: false, error: 'error' }
      }
      const current: Replay<C> = {
        owner,
        handle,
        timeline,
        position: 0,
        applied: 0,
        folded: initialState(),
        checkpoints: [{ applied: 0, state: initialState() }],
        playing: true,
        speed: 1,
        lastReal: now()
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
      const { events, times } = current.timeline
      // Events at or before t (clamped to the session).
      const count = lastAtOrBefore(times, t) + 1
      let checkpoint = current.checkpoints[0]!
      for (const candidate of current.checkpoints) {
        if (candidate.applied <= count) checkpoint = candidate
      }
      let state = checkpoint.state
      for (let i = checkpoint.applied; i < count; i++) state = foldEvent(state, events[i]!)
      const at = Math.min(Math.max(t, current.timeline.start), current.timeline.end)
      return tick(state, at)
    }
  }
}

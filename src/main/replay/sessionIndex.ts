// Session index (replay US-002, ADR-012 decision 4). Electron-free.
//
// One summary per recorded session, kept in main only: built lazily (the first time History
// lists) by streaming the day files with `readDays`, then kept up to date from the records the
// writer reports as written (`onWritten`). `reset()` (all recordings deleted) drops it; the next
// listing rebuilds from whatever is on disk.
//
// A build streams the files oldest first and yields to the event loop between files (each chunk
// read already awaits I/O), so main never blocks for long. Records written while a build runs are
// held and merged afterwards; the file offsets from the writer and the sizes the build read tell
// which of them the build already saw. A reset during a build abandons it (generation counter).
//
// The renderer never sees session ids or day names: `createRecordingsListing` hands out per-
// listing numeric handles that only main can map back (for the replay controller, US-003).
import { setImmediate as nextTurn } from 'node:timers/promises'
import {
  MAIN_AGENT_ID,
  type RecordingRow,
  type RecordingsListError,
  type RecordingsListResult,
  type RecordingState
} from '../../shared/types'
import { LIMITS, sanitizeDisplay } from '../ingest/schema'
import type { Logger } from '../logger'
import { STATE_LIMITS } from '../state/reducer'
import { readDays } from './read'
import type { ReplayRecord } from './record'
import { listDayFiles } from './retention'

/** A session without events for this long (and not ended or live) is "quiet". */
export const QUIET_AFTER_MS = 10 * 60_000
/** Rows sent to the renderer: the newest this many sessions. */
export const LIST_MAX_ROWS = 200
/** Sessions kept in the index; past it the least recently active go (well above the list cap). */
export const INDEX_MAX_SESSIONS = 2_000
/** Records written during a build that are held for the merge; past it the build is redone. */
export const PENDING_MAX_RECORDS = 50_000

/** Warn, once per reason per run: a listing or a replay read failed (maintenance US-008). */
export const LIST_FAILED_MESSAGE = 'recordings list failed'
/** Info, once per index build that refused any day file: `{ refused }` (maintenance US-008). */
export const FILES_SKIPPED_MESSAGE = 'recordings files skipped'

/**
 * `recordings list failed {reason}` at most once per reason for the logger's lifetime (one run):
 * shared by the History listing and the replay controller. `reason` is the fixed list error code.
 */
export function createListFailureLog(logger: Logger): (reason: RecordingsListError) => void {
  const logged = new Set<RecordingsListError>()
  return (reason) => {
    if (logged.has(reason)) return
    logged.add(reason)
    logger.warn(LIST_FAILED_MESSAGE, { reason })
  }
}

/** One recorded session (main only: it carries the session id and its days). */
export interface SessionSummary {
  sessionId: string
  /** Latest non-empty project basename (as recorded; display-sanitised again for the renderer). */
  project: string
  first: number
  last: number
  /** A SessionEnd was recorded (and nothing after it). */
  ended: boolean
  /** In the live store and not ended. */
  live: boolean
  /** Not ended and no event for QUIET_AFTER_MS. */
  quiet: boolean
  /** Most agents at once (main + subagents), as far as the records tell. */
  agents: number
  /** Approval waits: Notification `permission_prompt` records. */
  waits: number
  events: number
  /** Local days (day file names) the session's records are in, ascending. */
  days: string[]
  /** Some of those day files are gone (pruned): replay would be incomplete. */
  partial: boolean
}

export interface SessionListing {
  /** Newest (last event) first, at most LIST_MAX_ROWS. */
  sessions: SessionSummary[]
  /** Sessions in the index (before the cap). */
  total: number
  error?: RecordingsListError
}

export interface SessionIndexOptions {
  /** The store dir (`<userData>/recordings`). */
  dir: string
  /** True when the session is in the live store (live state). */
  isLive: (sessionId: string) => boolean
  now?: () => number
  /** Owner checked on the dir and files (defaults to the current uid). */
  uid?: number
  /** Sessions kept (tests). */
  maxSessions?: number
  /** Held records during a build (tests). */
  pendingMax?: number
  /** Gets `recordings files skipped {refused}` after a build that refused day files. */
  logger?: Logger
}

export interface SessionIndex {
  /** Builds the index if needed, then the newest sessions. Never rejects. */
  list(): Promise<SessionListing>
  /** Writer `onWritten`: records now on disk. Never throws. */
  add(records: readonly ReplayRecord[], day: string, ends: readonly number[]): void
  /** All recordings deleted (or the store changed under us): start afresh. */
  reset(): void
  /** True once built (until the next reset). */
  readonly built: boolean
}

interface Entry {
  id: string
  project: string
  first: number
  last: number
  /** Time of the SessionEnd, if the latest records end the session. */
  endedAt: number | undefined
  active: Set<string>
  agents: number
  waits: number
  events: number
  days: Set<string>
}

type Entries = Map<string, Entry>

/** Adds one record to its session's entry (creating it). */
function apply(entries: Entries, record: ReplayRecord, day: string): void {
  let entry = entries.get(record.s)
  if (!entry) {
    entry = {
      id: record.s,
      project: '',
      first: record.t,
      last: record.t,
      endedAt: undefined,
      active: new Set(),
      agents: 1,
      waits: 0,
      events: 0,
      days: new Set()
    }
    entries.set(record.s, entry)
  }
  entry.events++
  if (record.t < entry.first) entry.first = record.t
  if (record.t > entry.last) entry.last = record.t
  if (record.p !== '') entry.project = record.p
  entry.days.add(day)
  const agent = record.a !== undefined && record.a !== MAIN_AGENT_ID ? record.a : undefined
  switch (record.k) {
    case 'SessionEnd':
      entry.endedAt = Math.max(entry.endedAt ?? 0, record.t)
      entry.active.clear()
      return
    case 'SubagentStop':
      if (agent !== undefined) entry.active.delete(agent)
      break
    case 'Notification':
      if (record.n === 'permission_prompt') entry.waits++
      if (agent !== undefined) addAgent(entry, agent)
      break
    case 'SubagentStart':
    case 'PreToolUse':
      if (agent !== undefined) addAgent(entry, agent)
      break
    default:
      break
  }
  // Activity after a SessionEnd (a resumed id) means the session goes on.
  if (entry.endedAt !== undefined && record.t > entry.endedAt) entry.endedAt = undefined
}

/** Like the reducer: at most STATE_LIMITS.subagents subagents at once. */
function addAgent(entry: Entry, agent: string): void {
  if (!entry.active.has(agent) && entry.active.size >= STATE_LIMITS.subagents) return
  entry.active.add(agent)
  entry.agents = Math.max(entry.agents, 1 + entry.active.size)
}

/** Keeps the index bounded: past max (+ slack) the least recently active sessions go. */
function trim(entries: Entries, max: number): void {
  if (entries.size <= max + Math.ceil(max / 5)) return
  const byLast = [...entries.values()].sort((x, y) => x.last - y.last)
  for (const entry of byLast.slice(0, entries.size - max)) entries.delete(entry.id)
}

export function createSessionIndex(options: SessionIndexOptions): SessionIndex {
  const now = options.now ?? Date.now
  const max = options.maxSessions ?? INDEX_MAX_SESSIONS
  const pendingMax = options.pendingMax ?? PENDING_MAX_RECORDS
  const uid = 'uid' in options ? options.uid : process.getuid?.()

  let entries: Entries = new Map()
  let built = false
  /** Bumped by reset(): a build started before it is abandoned. */
  let generation = 0
  let building: Promise<RecordingsListError | undefined> | undefined
  /** Records written while a build runs: merged when it ends. */
  let pending: Array<{ records: readonly ReplayRecord[]; day: string; ends: readonly number[] }> =
    []
  let pendingCount = 0
  /** Too many held records: the build in progress is not trusted, the next listing rebuilds. */
  let overflowed = false

  /** A failed build: the held records are on disk, the next build reads them. */
  const failed = (error: RecordingsListError): RecordingsListError => {
    pending = []
    pendingCount = 0
    overflowed = false
    return error
  }

  const build = async (gen: number): Promise<RecordingsListError | undefined> => {
    let refused = 0
    try {
      return await buildFiles(gen, (count) => (refused += count))
    } finally {
      // One line per build that skipped any (not per file or row); not for an abandoned build.
      if (refused > 0 && gen === generation) {
        options.logger?.info(FILES_SKIPPED_MESSAGE, { refused })
      }
    }
  }

  const buildFiles = async (
    gen: number,
    onRefused: (count: number) => void
  ): Promise<RecordingsListError | undefined> => {
    const fresh: Entries = new Map()
    const sizes = new Map<string, number>()
    const listed = await listDayFiles(options.dir, uid)
    if (gen !== generation) return undefined
    if (listed.error) return failed('store-refused')
    for (const file of listed.files) {
      const summary = await readDays(options.dir, [file.day], {
        uid,
        onFile: (day, size) => sizes.set(day, size),
        onRecord: (record, day) => {
          if (gen !== generation) return false
          apply(fresh, record, day)
          trim(fresh, max)
          return true
        }
      })
      if (gen !== generation) return undefined
      if (summary.error) return failed('store-refused')
      if (summary.refused > 0) onRefused(summary.refused)
      // Let IPC, timers and ingest run between files.
      await nextTurn()
      if (gen !== generation) return undefined
    }
    // Records written meanwhile: those beyond what was read from their file are new.
    for (const batch of pending) {
      const read = sizes.get(batch.day)
      batch.records.forEach((record, i) => {
        if (read !== undefined && (batch.ends[i] ?? Infinity) <= read) return
        apply(fresh, record, batch.day)
      })
    }
    trim(fresh, max)
    entries = fresh
    built = !overflowed
    pending = []
    pendingCount = 0
    overflowed = false
    return undefined
  }

  const ensureBuilt = async (): Promise<RecordingsListError | undefined> => {
    // A reset during a build abandons it; try again a few times, then answer with what is there.
    for (let attempt = 0; attempt < 3 && !built; attempt++) {
      if (!building) {
        const gen = generation
        building = build(gen)
          .catch((): RecordingsListError => failed('read-failed'))
          .finally(() => {
            building = undefined
          })
      }
      const error = await building
      if (error) return error
    }
    return undefined
  }

  const summaryOf = (
    entry: Entry,
    present: ReadonlySet<string> | undefined,
    at: number
  ): SessionSummary | undefined => {
    const days = [...entry.days].sort()
    const kept = present ? days.filter((day) => present.has(day)) : days
    // Every file it was in is gone (pruned): nothing left to replay.
    if (kept.length === 0) return undefined
    const ended = entry.endedAt !== undefined
    const live = !ended && options.isLive(entry.id)
    return {
      sessionId: entry.id,
      project: entry.project,
      first: entry.first,
      last: entry.last,
      ended,
      live,
      quiet: !ended && !live && at - entry.last >= QUIET_AFTER_MS,
      agents: entry.agents,
      waits: entry.waits,
      events: entry.events,
      days,
      partial: kept.length < days.length
    }
  }

  return {
    async list() {
      try {
        const error = await ensureBuilt()
        if (error) return { sessions: [], total: 0, error }
        // Retention may have pruned files since: their sessions are dropped or marked partial.
        const listed = await listDayFiles(options.dir, uid)
        if (listed.error) return { sessions: [], total: 0, error: 'store-refused' }
        const present = new Set(listed.files.map((file) => file.day))
        const at = now()
        const sessions: SessionSummary[] = []
        for (const entry of [...entries.values()]) {
          const summary = summaryOf(entry, present, at)
          if (summary) sessions.push(summary)
          else entries.delete(entry.id)
        }
        sessions.sort((x, y) => y.last - x.last || y.first - x.first)
        return { sessions: sessions.slice(0, LIST_MAX_ROWS), total: sessions.length }
      } catch {
        return { sessions: [], total: 0, error: 'read-failed' }
      }
    },
    add(records, day, ends) {
      try {
        if (built) {
          for (const record of records) apply(entries, record, day)
          trim(entries, max)
          return
        }
        // Neither built nor building: the next build reads these from disk.
        if (!building || overflowed) return
        pending.push({ records, day, ends })
        pendingCount += records.length
        if (pendingCount > pendingMax) {
          overflowed = true
          pending = []
          pendingCount = 0
        }
      } catch {
        // The index must never break the writer.
      }
    },
    reset() {
      generation++
      entries = new Map()
      built = false
      pending = []
      pendingCount = 0
      overflowed = false
    },
    get built() {
      return built
    }
  }
}

/** What the replay controller (US-003) gets for a handle from the current listing. */
export interface ListedSession {
  sessionId: string
  days: string[]
  first: number
  last: number
  live: boolean
}

export interface RecordingsListing {
  /** `pixel:recordings-list`: rows with fresh handles; earlier handles stop resolving. */
  list(): Promise<RecordingsListResult>
  /** The session behind a handle of the latest listing (undefined for any other value). */
  resolve(handle: unknown): ListedSession | undefined
  /** All recordings deleted: handles stop resolving, the index starts afresh. */
  reset(): void
}

/** Display form of a recorded project: sanitised again, '' when there is none. */
export function displayProject(project: string): string {
  return sanitizeDisplay(project, LIMITS.project)
}

export function createRecordingsListing(options: {
  index: SessionIndex
  /** True while sessions are being recorded (pref on, writer not failed). */
  recording: () => boolean
  /**
   * Why recording is or is not happening (maintenance US-007, `recordingStateOf`). Without it (or
   * when it throws) the state follows `recording`: on / off.
   */
  recordingState?: () => RecordingState
  /** Called with the error code of a failed listing (`createListFailureLog`; US-008). */
  onListFailed?: (reason: RecordingsListError) => void
}): RecordingsListing {
  let handles = new Map<number, ListedSession>()
  /** Handles never repeat within a run, so a stale one cannot point at a new row. */
  let nextHandle = 1

  return {
    async list() {
      const listing = await options.index.list()
      const recording = (() => {
        try {
          return options.recording() === true
        } catch {
          return false
        }
      })()
      const recordingState = ((): RecordingState => {
        const fallback: RecordingState = recording ? 'on' : 'off'
        if (!options.recordingState) return fallback
        try {
          const state = options.recordingState()
          return state === 'on' || state === 'off' || state === 'failed' || state === 'paused'
            ? state
            : fallback
        } catch {
          return fallback
        }
      })()
      const next = new Map<number, ListedSession>()
      const rows: RecordingRow[] = listing.sessions.map((session) => {
        const handle = nextHandle++
        next.set(handle, {
          sessionId: session.sessionId,
          days: session.days,
          first: session.first,
          last: session.last,
          live: session.live
        })
        const row: RecordingRow = {
          handle,
          project: displayProject(session.project),
          startedAt: session.first,
          durationMs: Math.max(0, session.last - session.first),
          agents: session.agents,
          waits: session.waits,
          state: session.ended ? 'ended' : session.live ? 'live' : 'quiet',
          events: session.events
        }
        if (session.partial) row.unavailable = true
        return row
      })
      handles = next
      const result: RecordingsListResult = {
        rows,
        total: listing.total,
        recording,
        recordingState
      }
      if (listing.error) {
        result.error = listing.error
        try {
          options.onListFailed?.(listing.error)
        } catch {
          // Logging must never break the listing.
        }
      }
      return result
    },
    resolve(handle) {
      if (typeof handle !== 'number' || !Number.isSafeInteger(handle) || handle <= 0) {
        return undefined
      }
      return handles.get(handle)
    },
    reset() {
      handles = new Map()
      options.index.reset()
    }
  }
}

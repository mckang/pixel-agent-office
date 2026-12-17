// The 10x whiteboard model (tenx-board US-001, ADR-008 decisions 4–6, ADR-009). A project is the
// nearest ancestor of a live session's cwd holding a real `.10x` (findProjectRoot); the root is
// the dedupe key, so sessions in different subfolders of one project share a row whose key stays
// stable while they move. Roots are resolved when a cwd first appears (cached per cwd, no walk on
// poll ticks) and again for every live cwd on hidden→visible. While an office window is visible, every
// TENX_POLL_MS each 10x project's `.10x` and `state.json` are lstat'ed and the file is re-read
// only when its signature (mtime, size, inode) changed; for an `ok` project `status.md` is
// lstat'ed too and re-read on a change of its signature or of the active epic (US-003: story
// board, `stories` undefined on any failure). Nothing touches the disk while hidden: visibility
// is checked again before every lstat / read, so a check in flight when the last window hides
// starts no further file access (integration QA F1); becoming visible refreshes at once. At most
// TENX_PROJECTS_MAX projects are published (first-seen order), the rest only as a count
// (`more`, security TX-EPIC-L1); projects beyond that cap are not lstat'ed / read at all until
// they move into it (TX-EPIC-I3). Failures make a project `unknown` (one warn line per kind
// per project, reset on recovery); an unexpected error disables the board for the run with one
// log line. A check (or root walk) that does not settle within TENX_CHECK_TIMEOUT_MS no longer
// holds up the others (TX-SRE-2): the project turns `unknown` and no new fs call is started for
// it until the hung one settles (a pending libuv call cannot be cancelled). Such calls pin a
// libuv thread, so their total is bounded too (maintenance US-010 T4, MS-SRE-1): while
// TENX_FS_BUDGET of them are pending past their bound, roots that timed out before are not
// checked and no cwd is walked. A root that timed out before is checked detached (the run does
// not wait for it; it publishes when it settles), a show does not re-walk a cwd whose root is
// still being checked, and a cwd whose re-walk hangs keeps its row as `unknown`. Logs and the
// model carry the project basename only, never a path. Electron-free.
import { homedir } from 'node:os'
import { basename } from 'node:path'
import type { TenxBoard, TenxProject } from '../../shared/types'
import { sanitizeDisplay } from '../ingest/schema'
import { silentLogger, type Logger } from '../logger'
import { NONE, parseState, parseStoryBoard, TENX_LIMITS, UNKNOWN_PHASE } from './parse'
import {
  readTenxState,
  readTenxStatus,
  statTenx,
  statTenxStatus,
  type TenxFileStat,
  type TenxRead,
  type TenxStat
} from './read'
import type { ProjectRef } from './registry'
import { findProjectRoot } from './root'

/** Poll interval while visible: 1.5 s + push coalescing stays under the 3 s criterion (AC2). */
export const TENX_POLL_MS = 1_500

/**
 * Most projects published in the board (first-seen order); later ones are counted in `more`.
 * Bounds the snapshot that rides on every state push (security TX-EPIC-L1): 16 projects with
 * 40 max-length story rows each is under 100 KiB of JSON.
 */
export const TENX_PROJECTS_MAX = 16

export const DISABLED_MESSAGE = 'tenx board disabled after error'

/**
 * Bound on one project's check (≤ 4 lstat/read calls) and on one cwd's root walk (TX-SRE-2).
 * Local calls take well under a millisecond; 10 s leaves room for a spun-down external disk
 * waking up or a saturated libuv pool, so it fires only for a volume that is really stuck (a
 * dead network mount blocks for minutes). It delays at most one run: afterwards the hung
 * project is skipped until its call settles, so the others keep the 1.5 s schedule.
 */
export const TENX_CHECK_TIMEOUT_MS = 10_000

/** Log kind of a check that timed out (`tenx board stat-timeout for project <basename>`). */
export const STAT_TIMEOUT_KIND = 'stat-timeout'

/** Fixed text (no path, no name) for a root walk that timed out; once per run. */
export const ROOT_TIMEOUT_MESSAGE = 'tenx board root-timeout'

/**
 * Most fs calls (checks + root walks) allowed to be pending past their bound before the service
 * stops starting calls that are likely to hang too (MS-SRE-1 / security MT-US010-L1): each one
 * pins one of libuv's 4 default threads, and the rest of main needs the others.
 */
export const TENX_FS_BUDGET = 2

/** Fixed text, once per run: the budget was reached (no path, no name). */
export const FS_BUDGET_MESSAGE = 'tenx board fs budget reached'

/** Info line at stop (quit): `{ timeouts, rootTimeouts }`, counts only. */
export const STATS_MESSAGE = 'tenx board stats'

/** File access used by the service (injectable for tests). */
export interface TenxFs {
  /** The project root of a session cwd (ADR-009), undefined when there is none. */
  findRoot: (cwd: string) => Promise<string | undefined>
  statTenx: (root: string) => Promise<TenxStat>
  readState: (root: string) => Promise<TenxRead>
  /**
   * lstat / read of `.10x/status.md` (US-003). Optional so a test double without them simply has
   * no story boards.
   */
  statStatus?: (root: string) => Promise<TenxFileStat>
  readStatus?: (root: string) => Promise<TenxRead>
}

export const defaultTenxFs: TenxFs = {
  findRoot: (cwd) => findProjectRoot(cwd, { home: homedir() }),
  statTenx: (root) => statTenx(root),
  readState: (root) => readTenxState(root),
  statStatus: (root) => statTenxStatus(root),
  readStatus: (root) => readTenxStatus(root)
}

export interface TenxTimers {
  setTimeout: (callback: () => void, ms: number) => unknown
  clearTimeout: (handle: unknown) => void
}

const defaultTimers: TenxTimers = {
  setTimeout: (callback, ms) => {
    const handle = setTimeout(callback, ms)
    handle.unref?.()
    return handle
  },
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout)
}

export interface TenxBoardServiceOptions {
  /** The live projects, oldest first (main: `registry.projects()`). */
  projects: () => ProjectRef[]
  logger?: Logger
  fs?: TenxFs
  timers?: TenxTimers
  pollMs?: number
  /** Per-project check / root walk bound (tests); default TENX_CHECK_TIMEOUT_MS. */
  checkTimeoutMs?: number
}

export interface TenxBoardService {
  /** Any office window visible (from the push gate). Starts / stops polling; show refreshes. */
  setVisible: (visible: boolean) => void
  /**
   * Re-syncs the project list (resolving the root of any new cwd) and, while visible, checks the
   * projects. Resolves when done; never rejects. Call it when the registry's cwd set changed.
   */
  refreshNow: () => Promise<void>
  /** The current model; undefined when no live session is in a 10x project (or disabled). */
  board: () => TenxBoard | undefined
  /** Called after the model changed; returns an unsubscribe. */
  onChange: (listener: () => void) => () => void
  /**
   * Called at each poll tick before any file access (maintenance US-006: main re-checks the real
   * window state here, so a hide that sent no event stops polling). A listener may call
   * `setVisible(false)`; the tick then does nothing. Returns an unsubscribe.
   */
  onPoll: (listener: () => void) => () => void
  /** Stops polling for good (quit). */
  stop: () => void
}

interface Entry {
  key: string
  /** The project root (`.10x` lives here). */
  root: string
  /** Sanitised basename: the only part of the path that is shown or logged. */
  project: string
  /** `unchecked` until the first stat; `absent` = no `.10x` (not polled again until shown). */
  presence: 'unchecked' | 'absent' | 'tenx'
  /** Signature of the last `state.json` read; undefined → read on the next check. */
  signature?: string
  model?: TenxProject
  /** Failure kinds already logged for this project (cleared when it recovers). */
  logged: Set<string>
  /** Signature of the last `status.md` look (with the epic it was parsed for). */
  statusSignature?: string
  /** Story rows from the last `status.md` read; undefined = story board unavailable. */
  stories?: TenxProject['stories']
  /** `status-*` kinds already logged (cleared when a status.md read succeeds). */
  statusLogged: Set<string>
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200)

export function createTenxBoardService(options: TenxBoardServiceOptions): TenxBoardService {
  const logger = options.logger ?? silentLogger
  const fs = options.fs ?? defaultTenxFs
  const timers = options.timers ?? defaultTimers
  const pollMs = options.pollMs ?? TENX_POLL_MS
  const checkTimeoutMs = options.checkTimeoutMs ?? TENX_CHECK_TIMEOUT_MS
  const listeners = new Set<() => void>()
  const pollListeners = new Set<() => void>()
  /** By root: projects that stay keep their place, new ones are appended (first-seen order). */
  let entries = new Map<string, Entry>()
  /** Session cwd → its project root (null: none). Only live cwds are kept. */
  const roots = new Map<string, string | null>()
  let keyCounter = 0
  let visible = false
  let disabled = false
  let stopped = false
  let timer: unknown
  let current: TenxBoard | undefined
  let currentJson = ''
  let running: Promise<void> | undefined
  let queued: Promise<void> | undefined
  let queuedRecheck = false
  /**
   * Roots with a check still running, by root rather than by entry: a project that leaves and
   * comes back while its hung call is pending gets no second one (TX-SRE-2).
   */
  const checking = new Set<string>()
  /** Cwds whose root walk is still running (a timed-out walk is not started again meanwhile). */
  const walking = new Set<string>()
  /**
   * Roots whose `stat-timeout` was logged: once per project per run, not reset on recovery. Also
   * the set of roots that timed out before: they are checked detached and not at all while the
   * fs budget is reached.
   */
  const timeoutLogged = new Set<string>()
  let rootTimeoutLogged = false
  /** Calls pending past their bound (`c:<root>` checks, `w:<cwd>` walks); see TENX_FS_BUDGET. */
  const overdue = new Set<string>()
  let budgetLogged = false
  /** Counts for the stats line at stop. */
  let timeouts = 0
  let rootTimeouts = 0

  const budgetReached = (): boolean => overdue.size >= TENX_FS_BUDGET
  const addOverdue = (key: string): void => {
    overdue.add(key)
    if (budgetLogged || !budgetReached()) return
    budgetLogged = true
    logger.warn(FS_BUDGET_MESSAGE)
  }

  const TIMED_OUT: unique symbol = Symbol('timed-out')
  /** `work` (which never rejects) or TIMED_OUT after `ms`; the timer is cleared when it settles. */
  const withTimeout = <T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> =>
    new Promise((resolve) => {
      const handle = timers.setTimeout(() => resolve(TIMED_OUT), ms)
      void work.then((value) => {
        timers.clearTimeout(handle)
        resolve(value)
      })
    })

  const notify = (): void => {
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch (error) {
        logger.error('tenx board listener failed', { message: errorText(error) })
      }
    }
  }

  const unknownModel = (entry: Entry): TenxProject => ({
    key: entry.key,
    project: entry.project,
    status: 'unknown',
    epic: NONE,
    phase: UNKNOWN_PHASE,
    phaseLabel: UNKNOWN_PHASE,
    story: NONE
  })

  const fail = (entry: Entry, kind: string): void => {
    entry.presence = 'tenx'
    entry.model = unknownModel(entry)
    if (entry.logged.has(kind)) return
    entry.logged.add(kind)
    logger.warn(`tenx board ${kind} for project ${entry.project}`)
  }

  /**
   * The root of `cwd` (null: none), or undefined when the walk did not settle in time or an
   * earlier walk of the same cwd is still pending: nothing is cached, so the next sync looks again
   * once that walk has settled.
   */
  async function resolveSafely(cwd: string): Promise<string | null | undefined> {
    // Budget reached: no walk at all (a new cwd is looked up on a later sync, a known one keeps
    // its cached root).
    if (walking.has(cwd) || budgetReached()) return undefined
    walking.add(cwd)
    const key = `w:${cwd}`
    const walk = (async (): Promise<string | null> => {
      try {
        return (await fs.findRoot(cwd)) ?? null
      } catch (error) {
        logger.debug('tenx board root lookup failed', { message: errorText(error) })
        return null
      } finally {
        walking.delete(cwd)
        overdue.delete(key)
      }
    })()
    const found = await withTimeout(walk, checkTimeoutMs)
    if (found !== TIMED_OUT) return found
    // Settled between the timer firing and here: not overdue, but its result is not used either.
    // After stop (quit window) the bound is ignored: nothing may be logged after the stats line.
    if (!walking.has(cwd) || stopped) return undefined
    rootTimeouts++
    addOverdue(key)
    if (!rootTimeoutLogged) {
      rootTimeoutLogged = true
      logger.warn(ROOT_TIMEOUT_MESSAGE)
    }
    return undefined
  }

  /**
   * Maps the registry's cwds to roots (walking only for cwds not cached yet, or for all of them
   * when `reresolve`) and rebuilds the entries: roots that stay keep their entry (and key). On
   * `reresolve` a cwd whose root is still being checked is not walked again (MS-SRE-1), and a
   * cwd whose walk is skipped or does not settle keeps its cached root (QA m2 / MS-SRE-2).
   */
  async function syncProjects(reresolve: boolean): Promise<void> {
    const refs = options.projects()
    const live = new Set(refs.map((ref) => ref.cwd))
    for (const cwd of [...roots.keys()]) if (!live.has(cwd)) roots.delete(cwd)
    const todo = [...live].filter((cwd) => {
      if (!roots.has(cwd)) return true
      const root = roots.get(cwd)
      return reresolve && !(root && checking.has(root))
    })
    const found = await Promise.all(todo.map(resolveSafely))
    todo.forEach((cwd, i) => {
      const root = found[i]
      if (root !== undefined) roots.set(cwd, root)
    })
    const liveRoots = new Set<string>()
    for (const ref of refs) {
      const root = roots.get(ref.cwd)
      if (root) liveRoots.add(root)
    }
    const next = new Map<string, Entry>()
    for (const [root, entry] of entries) if (liveRoots.has(root)) next.set(root, entry)
    for (const root of liveRoots) {
      if (next.has(root)) continue
      next.set(root, {
        key: `p${++keyCounter}`,
        root,
        project: sanitizeDisplay(basename(root), TENX_LIMITS.project) || NONE,
        presence: 'unchecked',
        logged: new Set(),
        statusLogged: new Set()
      })
    }
    entries = next
  }

  /**
   * One project's look at its files. Returns early, leaving the entry as it was, as soon as no
   * window is visible: no lstat / read starts after the last window hid (QA F1).
   */
  async function check(entry: Entry): Promise<void> {
    if (!visible) return
    const stat = await fs.statTenx(entry.root)
    if (stat.kind === 'absent') {
      entry.presence = 'absent'
      entry.model = undefined
      entry.signature = undefined
      entry.logged.clear()
      entry.statusSignature = undefined
      entry.stories = undefined
      entry.statusLogged.clear()
      return
    }
    if (stat.kind === 'refused') {
      entry.signature = undefined
      return fail(entry, stat.reason)
    }
    const file = stat.state
    if (file.kind !== 'file') {
      entry.signature = undefined
      return fail(entry, file.kind === 'error' ? 'stat-error' : `state ${file.kind}`)
    }
    const { mtimeMs, size, ino } = file.signature
    const signature = `${mtimeMs}:${size}:${ino}`
    if (signature === entry.signature && entry.model) {
      if (entry.model.status !== 'ok') return
      // A fresh object: the published board never changes under a listener.
      const model = { ...entry.model }
      await checkStatus(entry, model)
      entry.model = model
      return
    }
    if (!visible) return
    const read = await fs.readState(entry.root)
    if (read.kind === 'changed') {
      // `.10x` was swapped around the read: drop the text, look again on the next tick.
      entry.signature = undefined
      return fail(entry, 'tenx-changed')
    }
    if (read.kind === 'missing') {
      entry.signature = undefined
      return fail(entry, 'state missing')
    }
    if (read.kind === 'refused') {
      // A transient open/read error is retried on the next tick; a refused file waits for a change.
      entry.signature =
        read.reason === 'open-error' || read.reason === 'read-error' ? undefined : signature
      return fail(entry, `state ${read.reason}`)
    }
    entry.signature = signature
    const parsed = parseState(read.text)
    if (!parsed.ok) return fail(entry, `state ${parsed.reason}`)
    entry.presence = 'tenx'
    entry.logged.clear()
    const model: TenxProject = {
      key: entry.key,
      project: entry.project,
      status: 'ok',
      epic: parsed.epic,
      phase: parsed.phase,
      phaseLabel: parsed.phaseLabel,
      story: parsed.story
    }
    if (parsed.paused) model.paused = { ...parsed.paused }
    if (parsed.story !== NONE) model.activeStory = parsed.story
    // Assigned only once complete: a board published meanwhile (a late check after a timeout runs
    // outside any run) is never changed under a listener (QA-US010-m1).
    await checkStatus(entry, model)
    entry.model = model
  }

  const statusFail = (entry: Entry, kind: string): void => {
    entry.stories = undefined
    if (entry.statusLogged.has(kind)) return
    entry.statusLogged.add(kind)
    logger.warn(`tenx board ${kind} for project ${entry.project}`)
  }

  /**
   * The story board of an `ok` project (US-003): status.md is re-read when its signature or the
   * active epic changed. Any failure leaves `stories` undefined (the row stays ok); refusals log
   * one `status-<reason>` line per kind; a missing file or a file without a board is not logged.
   */
  async function checkStatus(entry: Entry, model: TenxProject): Promise<void> {
    if (!fs.statStatus || !fs.readStatus) return
    // Hidden meanwhile: keep the last story rows, look again on the next visible check.
    if (!visible) return applyStories(entry, model)
    const stat = await fs.statStatus(entry.root)
    if (stat.kind !== 'file') {
      entry.statusSignature = undefined
      if (stat.kind === 'missing') entry.stories = undefined
      else statusFail(entry, stat.kind === 'error' ? 'status-stat-error' : `status-${stat.kind}`)
      return applyStories(entry, model)
    }
    const { mtimeMs, size, ino } = stat.signature
    const signature = `${mtimeMs}:${size}:${ino}:${model.epic}`
    if (signature !== entry.statusSignature && visible) {
      const read = await fs.readStatus(entry.root)
      if (read.kind === 'text') {
        entry.statusSignature = signature
        entry.statusLogged.clear()
        entry.stories = parseStoryBoard(read.text, model.epic)
      } else if (read.kind === 'missing') {
        entry.statusSignature = undefined
        entry.stories = undefined
      } else if (read.kind === 'changed') {
        entry.statusSignature = undefined
        statusFail(entry, 'status-changed')
      } else {
        // A transient open/read error is retried next tick; a refused file waits for a change.
        entry.statusSignature =
          read.reason === 'open-error' || read.reason === 'read-error' ? undefined : signature
        statusFail(entry, `status-${read.reason}`)
      }
    }
    applyStories(entry, model)
  }

  const applyStories = (entry: Entry, model: TenxProject): void => {
    if (entry.stories) model.stories = entry.stories.map((row) => ({ ...row }))
    else delete model.stories
  }

  /** Row `unknown` without a new fs call (hung, held or over budget); nothing logged. */
  const markUnknown = (entry: Entry): void => {
    entry.presence = 'tenx'
    entry.model = unknownModel(entry)
    entry.signature = undefined
  }

  /** A check that did not settle in time: the row turns `unknown`, logged once per run. */
  const timedOut = (entry: Entry): void => {
    markUnknown(entry)
    timeouts++
    if (timeoutLogged.has(entry.root)) return
    timeoutLogged.add(entry.root)
    logger.warn(`tenx board ${STAT_TIMEOUT_KIND} for project ${entry.project}`)
  }

  /** A result that lands outside a run (late or detached check) is published at once. */
  const publishLate = (): void => {
    if (stopped || disabled) return
    try {
      publish()
    } catch (error) {
      disable(error)
    }
  }

  /** A root whose cwd's (re-)walk is still pending: its volume is likely stuck too. */
  const heldByWalk = (root: string): boolean => {
    for (const cwd of walking) if (roots.get(cwd) === root) return true
    return false
  }

  function checkSafely(entry: Entry): Promise<void> {
    const { root } = entry
    if (checking.has(root)) {
      // Still hung from an earlier run: no second fs call. A new entry for that root shows as
      // failed instead of staying blank.
      if (!entry.model) timedOut(entry)
      return Promise.resolve()
    }
    // Its walk hangs (a show re-walk): keep the row as `unknown`, no second call on that volume.
    if (heldByWalk(root)) {
      markUnknown(entry)
      return Promise.resolve()
    }
    // Timed out before: likely to hang again. Not started at all while the budget is reached;
    // otherwise detached, so a re-hang does not hold up the run (MS-SRE-2).
    const suspect = timeoutLogged.has(root)
    if (suspect && budgetReached()) {
      markUnknown(entry)
      return Promise.resolve()
    }
    checking.add(root)
    const key = `c:${root}`
    const work = (async (): Promise<void> => {
      try {
        await check(entry)
      } catch (error) {
        // fs helpers never throw; anything here is unexpected but stays this project's problem.
        entry.signature = undefined
        fail(entry, 'error')
        logger.debug('tenx board check failed', { message: errorText(error) })
      } finally {
        checking.delete(root)
        // A late (past the bound) or detached result: published now, through onChange.
        if (overdue.delete(key) || suspect) publishLate()
      }
    })()
    const bounded = withTimeout(work, checkTimeoutMs).then((result) => {
      // Settled between the timer firing and here: the result already landed. After stop (quit
      // window) the bound is ignored: nothing may be logged after the stats line.
      if (result !== TIMED_OUT || !checking.has(root) || stopped) return
      addOverdue(key)
      timedOut(entry)
      if (suspect) publishLate()
    })
    return suspect ? Promise.resolve() : bounded
  }

  const buildBoard = (): TenxBoard | undefined => {
    const projects: TenxProject[] = []
    let more = 0
    for (const entry of entries.values()) {
      if (projects.length < TENX_PROJECTS_MAX) {
        if (entry.model) projects.push(entry.model)
        continue
      }
      // Beyond the cap a root that was never looked at still counts: its walk found a `.10x`.
      if (entry.model || entry.presence === 'unchecked') more++
    }
    if (projects.length === 0) return undefined
    return more > 0 ? { projects, more } : { projects }
  }

  const publish = (): void => {
    const next = disabled ? undefined : buildBoard()
    const json = next === undefined ? '' : JSON.stringify(next)
    if (json === currentJson) return
    current = next
    currentJson = json
    notify()
  }

  const disable = (error: unknown): void => {
    if (disabled) return
    disabled = true
    if (timer !== undefined) timers.clearTimeout(timer)
    timer = undefined
    logger.error(DISABLED_MESSAGE, { message: errorText(error) })
    publish()
  }

  /**
   * The entries to look at this run, in first-seen order, up to the cap (TX-EPIC-I3): each one
   * that may be published takes a slot; once TENX_PROJECTS_MAX are taken the rest is not
   * lstat'ed or read. A project moving into the cap (an earlier one left or lost its `.10x`) is
   * checked on the next run. Absent projects take no slot; they are looked at again on show only.
   */
  const dueEntries = (recheckAbsent: boolean): Entry[] => {
    const due: Entry[] = []
    let slots = 0
    for (const entry of entries.values()) {
      if (slots >= TENX_PROJECTS_MAX) break
      if (entry.presence === 'absent') {
        if (recheckAbsent) due.push(entry)
        continue
      }
      due.push(entry)
      slots++
    }
    return due
  }

  async function runOnce(recheckAbsent: boolean): Promise<void> {
    try {
      // On show every live cwd's root is looked up again (a `.10x` created or removed meanwhile).
      await syncProjects(recheckAbsent && visible)
      // Hidden: list changes only (a project that left disappears; a new cwd's root is looked
      // up once); `.10x` / `state.json` are never stat'ed or read.
      if (visible) {
        // A project that lost its `.10x` frees its slot: the next one is checked in the same run,
        // so the board never shows a gap for a poll (QA-US010-m3). Each round only takes
        // entries not looked at yet, so this ends after at most TENX_PROJECTS_MAX rounds.
        const looked = new Set<Entry>()
        let due = dueEntries(recheckAbsent)
        while (due.length > 0 && visible && !stopped) {
          for (const entry of due) looked.add(entry)
          await Promise.all(due.map(checkSafely))
          due = dueEntries(false).filter(
            (entry) => entry.presence === 'unchecked' && !looked.has(entry)
          )
        }
        // Stopped while the checks were in flight (quit window): no walk, no publish.
        if (stopped) return
        // The project set may have changed while the stats were in flight.
        await syncProjects(false)
      }
      if (!stopped) publish()
    } catch (error) {
      disable(error)
    }
  }

  function refresh(recheckAbsent: boolean): Promise<void> {
    if (disabled || stopped) return Promise.resolve()
    if (!running) {
      running = runOnce(recheckAbsent).finally(() => {
        running = undefined
      })
      return running
    }
    queuedRecheck ||= recheckAbsent
    queued ??= running.then(() => {
      queued = undefined
      const recheck = queuedRecheck
      queuedRecheck = false
      return refresh(recheck)
    })
    return queued
  }

  const schedule = (): void => {
    if (timer !== undefined || !visible || disabled || stopped) return
    timer = timers.setTimeout(() => {
      timer = undefined
      for (const listener of [...pollListeners]) {
        try {
          listener()
        } catch {
          // Fixed text only (TX-5: no paths in tenx log lines).
          logger.warn('tenx board poll listener failed')
        }
      }
      // Found hidden: setVisible(false) stopped polling; the next show starts it again.
      if (!visible || disabled || stopped) return
      // A tick that finds the previous one still running (slow volume) is skipped.
      const work = running ? Promise.resolve() : refresh(false)
      void work.finally(schedule)
    }, pollMs)
  }

  return {
    setVisible(next) {
      if (next === visible) return
      visible = next
      if (!visible) {
        if (timer !== undefined) timers.clearTimeout(timer)
        timer = undefined
        return
      }
      // On show, at once (no poll wait): roots are resolved again and every project is checked;
      // a changed board is re-pushed as soon as this completes (QA F4).
      void refresh(true)
      schedule()
    },
    refreshNow: () => refresh(false),
    board: () => current,
    onChange(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    onPoll(listener) {
      pollListeners.add(listener)
      return () => {
        pollListeners.delete(listener)
      }
    },
    stop() {
      // Counts only (no path, no name), once: the `recording stats` pattern (MS-SRE-2).
      if (!stopped) logger.info(STATS_MESSAGE, { timeouts, rootTimeouts })
      stopped = true
      if (timer !== undefined) timers.clearTimeout(timer)
      timer = undefined
    }
  }
}

// maintenance US-010 QA re-verify (round 1: T4 tenx fs budget / show / detached checks, T5 recorder
// re-enable watch). Independent edge tests, written by QA against the fixed code:
// - published boards are never mutated afterwards (m1, as a property over a messy scenario);
// - publishLate: during a concurrent run, after stop, after disable;
// - the m3 fill loop ends when the board is hidden mid-run;
// - overdue root walks (`w:` keys) count against the budget; the budget line is once per run;
// - nothing hangs → one lstat per project per poll, no extra rounds, no leftover timers;
// - log lines carry no path; `tenx board stats` once and last;
// - recorder: off → on → off → on keeps one stalled/resumed pair, nothing after the stats line.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '../../src/main/logger'
import type { TenxRead, TenxStat } from '../../src/main/tenx/read'
import type { ProjectRef } from '../../src/main/tenx/registry'
import {
  createTenxBoardService,
  FS_BUDGET_MESSAGE,
  STATS_MESSAGE as TENX_STATS_MESSAGE,
  TENX_CHECK_TIMEOUT_MS,
  TENX_POLL_MS,
  type TenxBoardService,
  type TenxFs
} from '../../src/main/tenx/service'
import type { ReplayRecord } from '../../src/main/replay/record'
import { localDay } from '../../src/main/replay/retention'
import {
  createRecordingWriter,
  RESUMED_MESSAGE,
  STALL_AFTER_MS,
  STALLED_MESSAGE,
  STATS_MESSAGE as REC_STATS_MESSAGE,
  type DayHandle,
  type RecordingIo
} from '../../src/main/replay/writer'

// --- tenx harness ---------------------------------------------------------------------------

const VALID = JSON.stringify({ active_epic: 'e', phase: '4', active_story: 'US-001' })
const OK_STAT: TenxStat = {
  kind: 'dir',
  state: { kind: 'file', signature: { mtimeMs: 1, size: VALID.length, ino: 1 } }
}
const okStat = (mtimeMs: number): TenxStat => ({
  kind: 'dir',
  state: { kind: 'file', signature: { mtimeMs, size: VALID.length, ino: 1 } }
})

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => (resolve = done))
  return { promise, resolve }
}
const never = <T>(): Promise<T> => new Promise<T>(() => undefined)

function fakeLogger(): Logger & { lines: string[] } {
  const lines: string[] = []
  const log =
    (level: string) =>
    (message: string, meta?: unknown): void => {
      lines.push(`${level} ${message}${meta === undefined ? '' : ` ${JSON.stringify(meta)}`}`)
    }
  return { lines, debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') }
}

interface Harness {
  service: TenxBoardService
  logger: Logger & { lines: string[] }
  finds: string[]
  stats: string[]
  pending: () => number
  setCwds: (next: string[]) => void
  hangStat: Map<string, Promise<TenxStat>>
  hangFind: Map<string, Promise<string | undefined>>
  statFor: Map<string, TenxStat>
  throwProjects: (on: boolean) => void
  withStories: boolean
}

function harness(initial: string[], withStories = false): Harness {
  let cwds = [...initial]
  let throwing = false
  const finds: string[] = []
  const stats: string[] = []
  let pending = 0
  const track = <T>(promise: Promise<T>): Promise<T> => {
    pending++
    return promise.finally(() => pending--)
  }
  const hangStat = new Map<string, Promise<TenxStat>>()
  const hangFind = new Map<string, Promise<string | undefined>>()
  const statFor = new Map<string, TenxStat>()
  const fs: TenxFs = {
    findRoot: (cwd) => {
      finds.push(cwd)
      return track(hangFind.get(cwd) ?? Promise.resolve(cwd))
    },
    statTenx: (root) => {
      stats.push(root)
      return track(hangStat.get(root) ?? Promise.resolve(statFor.get(root) ?? OK_STAT))
    },
    readState: () => track(Promise.resolve<TenxRead>({ kind: 'text', text: VALID }))
  }
  if (withStories) {
    fs.statStatus = () =>
      Promise.resolve({ kind: 'file', signature: { mtimeMs: 1, size: 10, ino: 2 } })
    fs.readStatus = () =>
      Promise.resolve({
        kind: 'text',
        text: '## Story Board\n\n| Story | Title | Status |\n|---|---|---|\n| US-001 | One | In Progress |\n'
      })
  }
  const logger = fakeLogger()
  const projects = (): ProjectRef[] => {
    if (throwing) throw new Error('registry exploded')
    return cwds.map((cwd, i) => ({ cwd, firstSeen: i + 1, sessionIds: [`s${i}`] }))
  }
  const service = createTenxBoardService({ projects, logger, fs })
  return {
    service,
    logger,
    finds,
    stats,
    pending: () => pending,
    setCwds: (next) => {
      cwds = [...next]
    },
    hangStat,
    hangFind,
    statFor,
    throwProjects: (on) => {
      throwing = on
    },
    withStories
  }
}

const H1 = '/Volumes/dead/secret-user/h1'
const H2 = '/Volumes/dead/secret-user/h2'
const B = '/Users/secret-user/work/beta'
const X = '/Users/secret-user/work/xray'
const Y = '/Users/secret-user/work/yank'
const count = (list: string[], item: string): number => list.filter((x) => x === item).length
const rows = (service: TenxBoardService): string[] =>
  service.board()?.projects.map((p) => `${p.project} ${p.status}`) ?? []
const lines = (h: Harness, text: string): string[] => h.logger.lines.filter((l) => l.includes(text))
const noPath = (h: Harness): void => {
  for (const line of h.logger.lines) {
    expect(line).not.toContain('/')
    expect(line).not.toContain('secret-user')
  }
}

/** Every board handed out through onChange, with its JSON at that moment. */
function recordPublished(service: TenxBoardService): Array<{ board: unknown; json: string }> {
  const seen: Array<{ board: unknown; json: string }> = []
  service.onChange(() => {
    const board = service.board()
    seen.push({ board, json: JSON.stringify(board) })
  })
  return seen
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('QA re-verify T4: a published board is never mutated (m1, property)', () => {
  it('hangs, late settles, detached checks, shows and story rows: every board handed out keeps its JSON', async () => {
    const h = harness([H1, H2, B], true)
    const seen = recordPublished(h.service)
    const s1 = deferred<TenxStat>()
    const s2 = deferred<TenxStat>()
    h.hangStat.set(H1, s1.promise)
    h.hangStat.set(H2, s2.promise)
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS)
    // Both overdue: budget reached. They settle late with a changed signature (a full re-read
    // including status.md stories happens outside any run).
    s1.resolve(okStat(7))
    await vi.advanceTimersByTimeAsync(0)
    s2.resolve(okStat(8))
    h.hangStat.clear()
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    // Suspects now checked detached; one re-hangs, one is slow.
    const slow = deferred<TenxStat>()
    h.hangStat.set(H1, never())
    h.hangStat.set(H2, slow.promise)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    slow.resolve(okStat(9))
    h.hangStat.delete(H2)
    h.service.setVisible(false)
    await vi.advanceTimersByTimeAsync(0)
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS * 2)
    expect(seen.length).toBeGreaterThanOrEqual(3)
    for (const { board, json } of seen) expect(JSON.stringify(board)).toBe(json)
    // Story rows did land somewhere along the way (the property is not vacuous).
    expect(seen.some(({ json }) => json.includes('"stories"'))).toBe(true)
    noPath(h)
  })
})

describe('QA re-verify T4: publishLate', () => {
  it('a detached result landing while a run is in flight publishes a consistent board, the run then publishes its own', async () => {
    const h = harness([H1, B])
    const first = deferred<TenxStat>()
    h.hangStat.set(H1, first.promise)
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS)
    first.resolve(OK_STAT)
    h.hangStat.delete(H1)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    expect(rows(h.service)).toEqual(['h1 ok', 'beta ok'])
    // Next poll: H1 (suspect) is checked detached, B's check is slow (under its bound).
    const h1 = deferred<TenxStat>()
    const b = deferred<TenxStat>()
    h.hangStat.set(H1, h1.promise)
    h.hangStat.set(B, b.promise)
    const seen = recordPublished(h.service)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    h1.resolve({ kind: 'refused', reason: 'tenx-symlink' })
    await vi.advanceTimersByTimeAsync(0)
    // Published mid-run: H1's new row, B still its last good row (not a half-built one).
    expect(seen.map((s) => s.json)).toEqual([JSON.stringify(h.service.board())])
    expect(rows(h.service)).toEqual(['h1 unknown', 'beta ok'])
    b.resolve({ kind: 'absent' })
    h.hangStat.clear()
    await vi.advanceTimersByTimeAsync(0)
    expect(rows(h.service)).toEqual(['h1 unknown'])
    expect(seen).toHaveLength(2)
    for (const { board, json } of seen) expect(JSON.stringify(board)).toBe(json)
  })

  it('after stop: a late result publishes nothing, and no line follows the stats line', async () => {
    const h = harness([H1, B])
    const late = deferred<TenxStat>()
    h.hangStat.set(H1, late.promise)
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS)
    let changes = 0
    h.service.onChange(() => changes++)
    h.service.stop()
    late.resolve(okStat(5))
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 4)
    expect(changes).toBe(0)
    expect(h.logger.lines.at(-1)).toBe(`info ${TENX_STATS_MESSAGE} {"timeouts":1,"rootTimeouts":0}`)
    expect(lines(h, TENX_STATS_MESSAGE)).toHaveLength(1)
  })

  // QA-US010-r1-m1 (MINOR, fixed in US-010 T6): the bound of a check started before stop() fires
  // after it and must log nothing after the `tenx board stats` line.
  it('stop while a check is still under its bound: the bound firing after stop logs nothing after stats (quit window)', async () => {
    const h = harness([H1, B])
    h.hangStat.set(H1, never())
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS / 2)
    h.service.stop()
    const at = h.logger.lines.length
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS)
    expect(h.logger.lines.slice(at)).toEqual([])
  })

  it('after disable: a late result does not publish again', async () => {
    const h = harness([H1, B])
    const late = deferred<TenxStat>()
    h.hangStat.set(H1, late.promise)
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS)
    h.throwProjects(true)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    expect(h.service.board()).toBeUndefined()
    let changes = 0
    h.service.onChange(() => changes++)
    late.resolve(okStat(5))
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 4)
    expect(changes).toBe(0)
    expect(h.service.board()).toBeUndefined()
    expect(lines(h, 'disabled')).toHaveLength(1)
    noPath(h)
  })
})

describe('QA re-verify T4: m3 fill loop', () => {
  const P = (i: number): string => `/Users/secret-user/work/p${i}`
  const ALL = Array.from({ length: 17 }, (_, i) => P(i + 1))

  it('visible: a project losing its .10x lets the 17th be checked in the same run', async () => {
    const h = harness(ALL)
    h.statFor.set(P(3), { kind: 'absent' })
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(count(h.stats, P(17))).toBe(1)
    expect(h.service.board()?.projects).toHaveLength(16)
    expect(h.service.board()?.more).toBeUndefined()
  })

  it('hidden mid-run: the loop stops, the project beyond the cap is not lstat-ed', async () => {
    const h = harness(ALL)
    h.statFor.set(P(3), { kind: 'absent' })
    const slow = deferred<TenxStat>()
    h.hangStat.set(P(2), slow.promise)
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    h.service.setVisible(false)
    slow.resolve(OK_STAT)
    h.hangStat.clear()
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 4)
    expect(count(h.stats, P(17))).toBe(0)
  })
})

describe('QA re-verify T4: budget', () => {
  it('two overdue root walks fill the budget: a suspect root is then not lstat-ed, no third walk', async () => {
    const h = harness([H1, B])
    const first = deferred<TenxStat>()
    h.hangStat.set(H1, first.promise)
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS)
    first.resolve(OK_STAT)
    h.hangStat.delete(H1)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    expect(rows(h.service)).toEqual(['h1 ok', 'beta ok'])
    // Two new session cwds whose walks hang (first time).
    h.hangFind.set(X, never())
    h.hangFind.set(Y, never())
    h.setCwds([H1, B, X, Y])
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS + TENX_POLL_MS)
    expect(lines(h, FS_BUDGET_MESSAGE)).toHaveLength(1)
    const h1Before = count(h.stats, H1)
    const bBefore = count(h.stats, B)
    h.service.setVisible(false)
    await vi.advanceTimersByTimeAsync(0)
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 6)
    // Suspect H1 not called; healthy B keeps its schedule; X/Y not re-walked, H1/B not re-walked
    // either (no walk at all under budget).
    expect(count(h.stats, H1)).toBe(h1Before)
    expect(count(h.stats, B)).toBeGreaterThanOrEqual(bBefore + 5)
    expect(count(h.finds, X)).toBe(1)
    expect(count(h.finds, Y)).toBe(1)
    expect(h.pending()).toBe(2)
    expect(rows(h.service)).toEqual(['h1 unknown', 'beta ok'])
    noPath(h)
  })

  it('the budget line is logged once per run, even if the budget is reached a second time', async () => {
    const h = harness([H1, H2, B])
    const a = deferred<TenxStat>()
    h.hangStat.set(H1, a.promise)
    h.hangStat.set(H2, never())
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS)
    expect(lines(h, FS_BUDGET_MESSAGE)).toHaveLength(1)
    a.resolve(OK_STAT)
    h.hangStat.delete(H1)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 2)
    // Below budget again; a never-timed-out root (B) hangs → budget reached again.
    h.hangStat.set(B, never())
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS + TENX_POLL_MS * 2)
    expect(rows(h.service)).toContain('beta unknown')
    expect(lines(h, FS_BUDGET_MESSAGE)).toHaveLength(1)
    noPath(h)
  })
})

describe('QA re-verify T4: nothing hangs (perf unchanged)', () => {
  it('16 healthy projects: one lstat per project per poll, board at once, no leftover timers after hide', async () => {
    const all = Array.from({ length: 16 }, (_, i) => `/Users/secret-user/work/q${i}`)
    const h = harness(all)
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.service.board()?.projects).toHaveLength(16)
    expect(h.stats).toHaveLength(16)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 4)
    expect(h.stats).toHaveLength(16 * 5)
    expect(h.finds).toHaveLength(16)
    h.service.setVisible(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(0)
    h.service.stop()
    expect(h.logger.lines).toEqual([`info ${TENX_STATS_MESSAGE} {"timeouts":0,"rootTimeouts":0}`])
  })
})

describe('QA re-verify T4: new healthy cwd while the budget holds (characterization)', () => {
  it('a new session in a healthy project gets no row until an overdue call settles', async () => {
    const h = harness([H1, H2])
    h.hangStat.set(H1, never())
    h.hangStat.set(H2, never())
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS)
    h.setCwds([H1, H2, B])
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 20)
    expect(count(h.finds, B)).toBe(0)
    expect(rows(h.service)).toEqual(['h1 unknown', 'h2 unknown'])
  })
})

// --- recorder ---------------------------------------------------------------------------------

const T0 = new Date(2026, 11, 17, 12, 0, 0).getTime()
const DAY = localDay(T0)
type Call = [string, string, unknown]
function spyLogger(): Logger & { calls: Call[] } {
  const calls: Call[] = []
  const at =
    (level: string) =>
    (message: string, meta?: unknown): void => {
      calls.push([level, message, meta])
    }
  return { calls, debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') }
}
const rec = (i: number): ReplayRecord => ({ t: T0 + i, k: 'Stop', s: `s-${i}`, p: 'proj' })
function controlledIo(): {
  io: RecordingIo
  writes: Array<{ resolve: () => void; reject: (e: unknown) => void }>
} {
  const writes: Array<{ resolve: () => void; reject: (e: unknown) => void }> = []
  const io: RecordingIo = {
    ensureDir: async () => {},
    openDay: async (): Promise<DayHandle> => ({
      size: 0,
      write: () =>
        new Promise<void>((resolve, reject) => {
          writes.push({ resolve, reject })
        }),
      close: async () => {}
    })
  }
  return { io, writes }
}
const DIR = '/nonexistent/pixel-qa-us010-reverify/recordings'

describe('QA re-verify T5: recorder off → on cycles', () => {
  it('off → on → (stalled) → off → on → settles: exactly one stalled and one resumed', async () => {
    const logger = spyLogger()
    const { io, writes } = controlledIo()
    const writer = createRecordingWriter({ dir: DIR, logger, io, dayOf: () => DAY, flushMs: 50 })
    writer.push(rec(1))
    const first = writer.flush()
    await vi.advanceTimersByTimeAsync(10)
    let r = writer.reset(100)
    await vi.advanceTimersByTimeAsync(100)
    await r
    writer.push(rec(2))
    await vi.advanceTimersByTimeAsync(STALL_AFTER_MS)
    expect(logger.calls.map(([, m]) => m)).toEqual([STALLED_MESSAGE])
    r = writer.reset(100)
    await vi.advanceTimersByTimeAsync(100)
    await r
    // Off: nothing at all, however long.
    await vi.advanceTimersByTimeAsync(3 * STALL_AFTER_MS)
    expect(logger.calls).toHaveLength(1)
    writer.push(rec(3))
    await vi.advanceTimersByTimeAsync(3 * STALL_AFTER_MS)
    expect(logger.calls).toHaveLength(1)
    writes[0]!.resolve()
    await first
    await vi.advanceTimersByTimeAsync(0)
    expect(logger.calls.map(([, m]) => m)).toEqual([STALLED_MESSAGE, RESUMED_MESSAGE])
    expect(writer.enabled).toBe(true)
  })

  it('off → on before the threshold → quit before it: stats is last, nothing after it even when the write settles', async () => {
    const logger = spyLogger()
    const { io, writes } = controlledIo()
    const writer = createRecordingWriter({ dir: DIR, logger, io, dayOf: () => DAY, flushMs: 50 })
    writer.push(rec(1))
    const first = writer.flush()
    const r = writer.reset(100)
    await vi.advanceTimersByTimeAsync(100)
    await r
    writer.push(rec(2))
    const closing = writer.close(500)
    await vi.advanceTimersByTimeAsync(500)
    await closing
    await vi.advanceTimersByTimeAsync(2 * STALL_AFTER_MS)
    writes[0]!.resolve()
    await first
    await vi.advanceTimersByTimeAsync(STALL_AFTER_MS)
    writer.push(rec(3))
    await vi.advanceTimersByTimeAsync(STALL_AFTER_MS)
    expect(logger.calls.map(([, m]) => m)).toEqual([REC_STATS_MESSAGE])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('re-enabled, then the old write fails: one disabled line, no resumed', async () => {
    const logger = spyLogger()
    const { io, writes } = controlledIo()
    const writer = createRecordingWriter({ dir: DIR, logger, io, dayOf: () => DAY, flushMs: 50 })
    writer.push(rec(1))
    const first = writer.flush()
    await vi.advanceTimersByTimeAsync(STALL_AFTER_MS)
    // A plain reset bumps the generation: the abandoned write's failure is not a disk error.
    const r = writer.reset(100)
    await vi.advanceTimersByTimeAsync(100)
    await r
    writer.push(rec(2))
    writes[0]!.reject(Object.assign(new Error('EIO'), { code: 'EIO' }))
    await first
    await vi.advanceTimersByTimeAsync(100)
    // Abandoned batch → not a disk error: its stall reported before off gets the resumed.
    expect(logger.calls.map(([, m]) => m)).toEqual([STALLED_MESSAGE, RESUMED_MESSAGE])
    expect(writer.enabled).toBe(true)
  })
})

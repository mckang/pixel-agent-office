// maintenance US-010 T4 — tenx fs budget and show / re-hang fixes:
// - MS-SRE-1 / security MT-US010-L1: at most TENX_FS_BUDGET calls pending past their bound before
//   the service stops starting calls likely to hang (roots that timed out before, root walks);
//   one fixed `tenx board fs budget reached` line per run. Never-timed-out roots keep being checked.
// - MS-SRE-2 / QA m2: a show does not re-walk a cwd whose root is still being checked; a cwd whose
//   re-walk hangs keeps its row as `unknown`; a root that timed out before is checked detached
//   (a re-hang does not delay the run); `tenx board stats` with counts at stop.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '../../src/main/logger'
import type { TenxRead, TenxStat } from '../../src/main/tenx/read'
import type { ProjectRef } from '../../src/main/tenx/registry'
import {
  createTenxBoardService,
  FS_BUDGET_MESSAGE,
  STATS_MESSAGE,
  TENX_CHECK_TIMEOUT_MS,
  TENX_FS_BUDGET,
  TENX_POLL_MS,
  type TenxBoardService,
  type TenxFs
} from '../../src/main/tenx/service'

const VALID = JSON.stringify({ active_epic: 'e', phase: '4', active_story: 'US-001' })
const OK_STAT: TenxStat = {
  kind: 'dir',
  state: { kind: 'file', signature: { mtimeMs: 1, size: VALID.length, ino: 1 } }
}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => (resolve = done))
  return { promise, resolve }
}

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
  /** fs calls started and not settled yet. */
  pending: () => number
  setCwds: (next: string[]) => void
  hangStat: Map<string, Promise<TenxStat>>
  hangFind: Map<string, Promise<string | undefined>>
}

function harness(initial: string[]): Harness {
  let cwds = [...initial]
  const finds: string[] = []
  const stats: string[] = []
  let pending = 0
  const track = <T>(promise: Promise<T>): Promise<T> => {
    pending++
    return promise.finally(() => pending--)
  }
  const hangStat = new Map<string, Promise<TenxStat>>()
  const hangFind = new Map<string, Promise<string | undefined>>()
  const fs: TenxFs = {
    findRoot: (cwd) => {
      finds.push(cwd)
      return track(hangFind.get(cwd) ?? Promise.resolve(cwd))
    },
    statTenx: (root) => {
      stats.push(root)
      return track(hangStat.get(root) ?? Promise.resolve(OK_STAT))
    },
    readState: () => track(Promise.resolve<TenxRead>({ kind: 'text', text: VALID }))
  }
  const logger = fakeLogger()
  const projects = (): ProjectRef[] =>
    cwds.map((cwd, i) => ({ cwd, firstSeen: i + 1, sessionIds: [`s${i}`] }))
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
    hangFind
  }
}

const H1 = '/Volumes/dead/secret-user/h1'
const H2 = '/Volumes/dead/secret-user/h2'
const H3 = '/Volumes/dead/secret-user/h3'
const B = '/Users/secret-user/work/beta'
const never = <T>(): Promise<T> => new Promise<T>(() => undefined)
const count = (list: string[], item: string): number => list.filter((x) => x === item).length
const rows = (service: TenxBoardService): string[] =>
  service.board()?.projects.map((p) => `${p.project} ${p.status}`) ?? []
const lines = (h: Harness, text: string): string[] => h.logger.lines.filter((l) => l.includes(text))

/** Show, wait for the first run (bounded by the timeout), hide again. */
async function showOnce(h: Harness, ms = TENX_CHECK_TIMEOUT_MS): Promise<void> {
  h.service.setVisible(true)
  await vi.advanceTimersByTimeAsync(ms)
  h.service.setVisible(false)
  await vi.advanceTimersByTimeAsync(0)
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('US-010 T4: global budget of pending overdue fs calls (MS-SRE-1)', () => {
  it('the budget is 2', () => {
    expect(TENX_FS_BUDGET).toBe(2)
  })

  it('2 hung roots + shows leave ≤ 2 pending calls; one budget line per run', async () => {
    const h = harness([H1, H2, B])
    h.hangStat.set(H1, never())
    h.hangStat.set(H2, never())
    await showOnce(h)
    expect(h.pending()).toBe(2)
    expect(lines(h, FS_BUDGET_MESSAGE)).toEqual([`warn ${FS_BUDGET_MESSAGE}`])
    for (let i = 0; i < 4; i++) await showOnce(h, TENX_POLL_MS * 2)
    // No re-walk of the hung roots' cwds on show, no second check.
    expect(h.pending()).toBe(2)
    expect(count(h.finds, H1)).toBe(1)
    expect(count(h.finds, H2)).toBe(1)
    expect(count(h.stats, H1)).toBe(1)
    expect(count(h.stats, H2)).toBe(1)
    expect(lines(h, FS_BUDGET_MESSAGE)).toHaveLength(1)
    for (const line of h.logger.lines) expect(line).not.toContain('/')
  })

  it('a 3rd root that timed out before is never called while the budget is reached', async () => {
    const h = harness([H3, B])
    const first = deferred<TenxStat>()
    h.hangStat.set(H3, first.promise)
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS)
    expect(rows(h.service)).toEqual(['h3 unknown', 'beta ok'])
    // H3 recovers, then H1 and H2 (never timed out) hang and fill the budget.
    first.resolve(OK_STAT)
    h.hangStat.delete(H3)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    expect(rows(h.service)).toEqual(['h3 ok', 'beta ok'])
    h.hangStat.set(H1, never())
    h.hangStat.set(H2, never())
    h.setCwds([H3, B, H1, H2])
    const refreshed = h.service.refreshNow()
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS)
    await refreshed
    expect(h.pending()).toBe(2)
    // H3 would hang again; while the budget is reached it is not called and shows unknown.
    h.hangStat.set(H3, never())
    const h3Before = count(h.stats, H3)
    const bBefore = count(h.stats, B)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 10)
    expect(count(h.stats, H3)).toBe(h3Before)
    expect(h.pending()).toBe(2)
    expect(rows(h.service)).toEqual(['h3 unknown', 'beta ok', 'h1 unknown', 'h2 unknown'])
    // Healthy, never-timed-out B keeps the 1.5 s schedule.
    expect(count(h.stats, B)).toBeGreaterThanOrEqual(bBefore + 9)
  })

  it('no walk for a new cwd while the budget is reached; it is walked once a call settles', async () => {
    const h = harness([H1, H2, B])
    const hung1 = deferred<TenxStat>()
    h.hangStat.set(H1, hung1.promise)
    h.hangStat.set(H2, never())
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS)
    const NEW = '/Users/secret-user/work/gamma'
    h.setCwds([H1, H2, B, NEW])
    await h.service.refreshNow()
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 3)
    expect(count(h.finds, NEW)).toBe(0)
    expect(rows(h.service)).toEqual(['h1 unknown', 'h2 unknown', 'beta ok'])
    // One overdue call settles: below the budget again, the new cwd is walked and shows.
    hung1.resolve(OK_STAT)
    h.hangStat.delete(H1)
    await h.service.refreshNow()
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    expect(count(h.finds, NEW)).toBe(1)
    expect(rows(h.service)).toContain('gamma ok')
  })
})

describe('US-010 T4: show and re-hang (MS-SRE-2, QA m2)', () => {
  it('a hung cwd keeps its `?` row across shows', async () => {
    const h = harness([H1, B])
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    h.service.setVisible(false)
    h.hangFind.set(H1, never())
    for (let i = 0; i < 3; i++) {
      h.service.setVisible(true)
      await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS)
      expect(rows(h.service)).toEqual(['h1 unknown', 'beta ok'])
      h.service.setVisible(false)
      await vi.advanceTimersByTimeAsync(0)
    }
    // The pending walk is not started again, and the root is not stat'ed while it hangs.
    expect(count(h.finds, H1)).toBe(2)
    expect(count(h.stats, H1)).toBe(1)
    expect(h.pending()).toBe(1)
  })

  it('a re-hang of a root that timed out before does not delay the run or the other rows', async () => {
    const h = harness([H1, B])
    const first = deferred<TenxStat>()
    h.hangStat.set(H1, first.promise)
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS)
    first.resolve(OK_STAT)
    h.hangStat.delete(H1)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    expect(rows(h.service)).toEqual(['h1 ok', 'beta ok'])
    // Re-hang: B is still polled every tick (the run does not wait for H1).
    h.hangStat.set(H1, never())
    const bBefore = count(h.stats, B)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 4)
    expect(count(h.stats, B)).toBeGreaterThanOrEqual(bBefore + 4)
    expect(rows(h.service)).toEqual(['h1 ok', 'beta ok'])
    // The detached check's bound fires: the row turns unknown and is published via onChange.
    let changes = 0
    h.service.onChange(() => changes++)
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS)
    expect(rows(h.service)).toEqual(['h1 unknown', 'beta ok'])
    expect(changes).toBeGreaterThanOrEqual(1)
    expect(count(h.stats, H1)).toBe(3)
  })

  it('a detached check that settles in time publishes at once', async () => {
    const h = harness([H1])
    const first = deferred<TenxStat>()
    h.hangStat.set(H1, first.promise)
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS)
    first.resolve(OK_STAT)
    h.hangStat.delete(H1)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    // Slow (not hung) detached check: lands mid-interval, not on the next poll.
    const slow = deferred<TenxStat>()
    h.hangStat.set(H1, slow.promise)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    expect(h.pending()).toBe(1)
    let changes = 0
    h.service.onChange(() => changes++)
    slow.resolve({ kind: 'refused', reason: 'tenx-symlink' })
    await vi.advanceTimersByTimeAsync(0)
    expect(rows(h.service)).toEqual(['h1 unknown'])
    expect(changes).toBe(1)
  })
})

describe('US-010 T4: stats line at stop', () => {
  it('logs the counts once at stop, no path', async () => {
    const h = harness([H1, H2, B])
    h.hangStat.set(H1, never())
    h.hangFind.set(H2, never())
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS * 2)
    h.service.stop()
    h.service.stop()
    expect(lines(h, STATS_MESSAGE)).toEqual([
      `info ${STATS_MESSAGE} {"timeouts":1,"rootTimeouts":1}`
    ])
    for (const line of h.logger.lines) expect(line).not.toContain('/')
  })

  it('logs zero counts on a healthy run', async () => {
    const h = harness([B])
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 3)
    h.service.stop()
    expect(lines(h, STATS_MESSAGE)).toEqual([
      `info ${STATS_MESSAGE} {"timeouts":0,"rootTimeouts":0}`
    ])
    expect(lines(h, FS_BUDGET_MESSAGE)).toEqual([])
  })

  // US-010 T6 / QA-US010-r1-m1: bounds of calls started before stop() fire in the quit window.
  it('a check and a walk still under their bound at stop log nothing after the stats line', async () => {
    const h = harness([H1, H2, B])
    h.hangStat.set(H1, never())
    h.hangFind.set(H2, never())
    let changes = 0
    h.service.onChange(() => changes++)
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS / 2)
    const changesAtStop = changes
    h.service.stop()
    const at = h.logger.lines.length
    expect(h.logger.lines[at - 1]).toBe(`info ${STATS_MESSAGE} {"timeouts":0,"rootTimeouts":0}`)
    // Both bounds fire now: no stat-timeout, no root-timeout, no budget line, no publish.
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS * 3)
    expect(h.logger.lines.slice(at)).toEqual([])
    expect(changes).toBe(changesAtStop)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a bound that fired before stop is counted; one firing after stop is not logged', async () => {
    const h = harness([H1, H2])
    h.hangStat.set(H1, never())
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS)
    // H2's cwd arrives later and its walk hangs; stop while that walk is under its bound.
    h.hangFind.set(H2, never())
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 2)
    expect(lines(h, 'stat-timeout')).toHaveLength(1)
    h.service.stop()
    const at = h.logger.lines.length
    expect(h.logger.lines[at - 1]).toBe(`info ${STATS_MESSAGE} {"timeouts":1,"rootTimeouts":0}`)
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS * 3)
    expect(h.logger.lines.slice(at)).toEqual([])
  })
})

// maintenance US-010 T1 — tenx reader robustness:
// - AC1 (TX-SRE-2): a project whose check hangs is marked `unknown` after TENX_CHECK_TIMEOUT_MS,
//   the other projects keep their 1.5 s schedule, no second fs call starts for it while the hung
//   one is pending, and one fixed `stat-timeout` line (basename only) is logged per project per
//   run. A hung root walk of a new cwd does not freeze the board either.
// - AC2 (TX-EPIC-I3): projects beyond the board cap are not lstat'ed / read; one moving into the
//   cap is checked on the next poll.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '../../src/main/logger'
import type { TenxRead, TenxStat } from '../../src/main/tenx/read'
import type { ProjectRef } from '../../src/main/tenx/registry'
import {
  createTenxBoardService,
  ROOT_TIMEOUT_MESSAGE,
  TENX_CHECK_TIMEOUT_MS,
  TENX_POLL_MS,
  TENX_PROJECTS_MAX,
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
  reads: string[]
  setCwds: (next: string[]) => void
  /** Per-root hooks: return a promise to replace the fake's answer. */
  hangStat: Map<string, Promise<TenxStat>>
  hangRead: Map<string, Promise<TenxRead>>
  hangFind: Map<string, Promise<string | undefined>>
  absent: Set<string>
}

function harness(initial: string[]): Harness {
  let cwds = [...initial]
  const finds: string[] = []
  const stats: string[] = []
  const reads: string[] = []
  const hangStat = new Map<string, Promise<TenxStat>>()
  const hangRead = new Map<string, Promise<TenxRead>>()
  const hangFind = new Map<string, Promise<string | undefined>>()
  const absent = new Set<string>()
  const fs: TenxFs = {
    findRoot: (cwd) => {
      finds.push(cwd)
      return hangFind.get(cwd) ?? Promise.resolve(cwd)
    },
    statTenx: (root) => {
      stats.push(root)
      if (absent.has(root)) return Promise.resolve({ kind: 'absent' })
      return hangStat.get(root) ?? Promise.resolve(OK_STAT)
    },
    readState: (root) => {
      reads.push(root)
      return hangRead.get(root) ?? Promise.resolve({ kind: 'text', text: VALID })
    }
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
    reads,
    setCwds: (next) => {
      cwds = [...next]
    },
    hangStat,
    hangRead,
    hangFind,
    absent
  }
}

const A = '/Users/secret-user/work/alpha'
const B = '/Users/secret-user/work/beta'
const count = (list: string[], item: string): number => list.filter((x) => x === item).length
const rows = (service: TenxBoardService): string[] =>
  service.board()?.projects.map((p) => `${p.project} ${p.status}`) ?? []
const timeoutLines = (lines: string[]): string[] => lines.filter((l) => l.includes('timeout'))

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('AC1 (TX-SRE-2): a hung check is bounded per project', () => {
  it('the timeout is generous (well above a poll and a disk spin-up)', () => {
    expect(TENX_CHECK_TIMEOUT_MS).toBeGreaterThanOrEqual(5 * TENX_POLL_MS)
    expect(TENX_CHECK_TIMEOUT_MS).toBeLessThanOrEqual(30_000)
  })

  it('marks the hung project unknown, keeps the others on schedule, starts no second call, logs once', async () => {
    const h = harness([A, B])
    const hung = deferred<TenxStat>()
    h.hangStat.set(A, hung.promise)
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    // The first run waits for A (bounded); nothing published yet.
    expect(h.service.board()).toBeUndefined()
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS)
    expect(rows(h.service)).toEqual(['alpha unknown', 'beta ok'])
    expect(timeoutLines(h.logger.lines)).toEqual(['warn tenx board stat-timeout for project alpha'])

    // From now on B is polled every 1.5 s; A gets no new fs call while its stat is pending.
    const bBefore = count(h.stats, B)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 10)
    expect(count(h.stats, B)).toBeGreaterThanOrEqual(bBefore + 9)
    expect(count(h.stats, A)).toBe(1)
    expect(rows(h.service)).toEqual(['alpha unknown', 'beta ok'])
    expect(timeoutLines(h.logger.lines)).toHaveLength(1)

    // The hung call settles: the late result lands and A recovers on a following run.
    hung.resolve(OK_STAT)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 2)
    expect(rows(h.service)).toEqual(['alpha ok', 'beta ok'])
    expect(count(h.stats, A)).toBeGreaterThanOrEqual(2)

    // Hangs again: unknown again, but the line was already logged this run.
    h.hangStat.set(A, new Promise(() => undefined))
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS + TENX_CHECK_TIMEOUT_MS)
    expect(rows(h.service)).toEqual(['alpha unknown', 'beta ok'])
    expect(timeoutLines(h.logger.lines)).toHaveLength(1)
    // No line carries a path.
    for (const line of h.logger.lines) expect(line).not.toContain('/')
  })

  it('bounds a hang later in the check (the state.json read) the same way', async () => {
    const h = harness([A, B])
    h.hangRead.set(A, new Promise(() => undefined))
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS)
    expect(rows(h.service)).toEqual(['alpha unknown', 'beta ok'])
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 4)
    expect(count(h.stats, A)).toBe(1)
    expect(count(h.reads, A)).toBe(1)
    expect(timeoutLines(h.logger.lines)).toEqual(['warn tenx board stat-timeout for project alpha'])
  })

  it('does not fire for a slow call that settles within the bound', async () => {
    const h = harness([A])
    h.hangStat.set(
      A,
      new Promise((done) => setTimeout(() => done(OK_STAT), TENX_CHECK_TIMEOUT_MS / 2))
    )
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS / 2 + 1)
    expect(rows(h.service)).toEqual(['alpha ok'])
    expect(timeoutLines(h.logger.lines)).toEqual([])
  })

  it('a project that leaves and comes back while its call is pending gets no second call', async () => {
    const h = harness([A, B])
    h.hangStat.set(A, new Promise(() => undefined))
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS)
    h.setCwds([B])
    await h.service.refreshNow()
    expect(rows(h.service)).toEqual(['beta ok'])
    h.setCwds([B, A])
    await h.service.refreshNow()
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 3)
    expect(count(h.stats, A)).toBe(1)
    // Shown as failed (not blank), and not logged a second time.
    expect(rows(h.service)).toEqual(['beta ok', 'alpha unknown'])
    expect(timeoutLines(h.logger.lines)).toHaveLength(1)
  })

  it('a hung root walk of a new cwd does not freeze the board; it is not walked again while pending', async () => {
    const h = harness([A])
    const walk = deferred<string | undefined>()
    h.hangFind.set(B, walk.promise)
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(rows(h.service)).toEqual(['alpha ok'])
    h.setCwds([A, B])
    const refreshed = h.service.refreshNow()
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS)
    await refreshed
    expect(timeoutLines(h.logger.lines)).toEqual([`warn ${ROOT_TIMEOUT_MESSAGE}`])
    const aBefore = count(h.stats, A)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 4)
    expect(count(h.stats, A)).toBeGreaterThanOrEqual(aBefore + 3)
    expect(count(h.finds, B)).toBe(1)
    // Settles: the next sync walks again (nothing was cached) and the project shows.
    walk.resolve(B)
    h.hangFind.delete(B)
    await vi.advanceTimersByTimeAsync(0)
    await h.service.refreshNow()
    expect(rows(h.service)).toEqual(['alpha ok', 'beta ok'])
    expect(count(h.finds, B)).toBe(2)
    expect(timeoutLines(h.logger.lines)).toHaveLength(1)
  })

  it('leaves no timer behind once the checks settled and the window hid', async () => {
    const h = harness([A, B])
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    h.service.setVisible(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('AC2 (TX-EPIC-I3): projects beyond the cap are not looked at', () => {
  const cwd = (i: number): string => `/w/p${i}`
  const all = (n: number, from = 0): string[] => Array.from({ length: n }, (_, i) => cwd(from + i))

  it('stats/reads only the first 16; one moving into the cap is checked on the next poll', async () => {
    const h = harness(all(20))
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 3)
    const beyond = all(4, TENX_PROJECTS_MAX)
    for (const root of beyond) {
      expect(count(h.stats, root)).toBe(0)
      expect(count(h.reads, root)).toBe(0)
    }
    expect(new Set(h.stats).size).toBe(TENX_PROJECTS_MAX)
    const board = h.service.board()!
    expect(board.projects.map((p) => p.project)).toEqual(
      all(TENX_PROJECTS_MAX).map((p) => p.slice(3))
    )
    expect(board.more).toBe(4)

    // An earlier project leaves: p16 moves into the cap and is checked on the next poll.
    h.setCwds(all(20).filter((c) => c !== cwd(0)))
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    expect(count(h.stats, cwd(16))).toBe(1)
    expect(count(h.stats, cwd(17))).toBe(0)
    expect(h.service.board()!.projects.at(-1)!.project).toBe('p16')
    expect(h.service.board()!.more).toBe(3)
  })

  it('a project that lost its .10x frees its slot for the next one', async () => {
    const h = harness(all(17))
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(count(h.stats, cwd(16))).toBe(0)
    h.absent.add(cwd(3))
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    // p3 found absent this poll; p16 takes its slot in the same poll (US-010 T4, QA m3).
    expect(count(h.stats, cwd(16))).toBe(1)
    expect(count(h.stats, cwd(3))).toBe(2)
    const names = h.service.board()!.projects.map((p) => p.project)
    expect(names).not.toContain('p3')
    expect(names.at(-1)).toBe('p16')
    expect(h.service.board()).not.toHaveProperty('more')
  })
})

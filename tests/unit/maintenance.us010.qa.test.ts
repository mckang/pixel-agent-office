// maintenance US-010 — independent QA (story mode). Risk paths beyond the SDE tests:
// - tenx (AC1/AC2): the per-root `checking` hold lasts until the real fs chain settles (through
//   hide/show and leave/return), many hung projects time out in parallel (one bound per run, not
//   one per project), no spurious timeout / timer build-up under normal polling, a hung
//   status.md stat is bounded too, `more` stays right while beyond-cap projects are unchecked.
// - push gate (AC4): untrusted / re-hidden targets in a recheck, un-gate in a recheck followed by
//   a plain push.
// - token mask (AC5): more glued shapes, JSON-escape neighbours, several tokens per line.
// - recorder (AC6): preference off BEFORE Delete All (watch stays stopped), and a stall that
//   fires after the Delete All reset with records queued behind it.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '../../src/main/logger'
import { formatLogLine } from '../../src/main/logger'
import { createPushGate } from '../../src/main/pushGate'
import { sanitizeRendererMessage } from '../../src/main/rendererHealth'
import type { ReplayRecord } from '../../src/main/replay/record'
import { localDay } from '../../src/main/replay/retention'
import {
  createRecordingWriter,
  RESUMED_MESSAGE,
  STALL_AFTER_MS,
  STALLED_MESSAGE,
  type DayHandle,
  type RecordingIo
} from '../../src/main/replay/writer'
import type { TenxFileStat, TenxRead, TenxStat } from '../../src/main/tenx/read'
import type { ProjectRef } from '../../src/main/tenx/registry'
import {
  createTenxBoardService,
  TENX_CHECK_TIMEOUT_MS,
  TENX_POLL_MS,
  TENX_PROJECTS_MAX,
  type TenxBoardService,
  type TenxFs
} from '../../src/main/tenx/service'

// --- shared helpers ------------------------------------------------------------------------

function fakeLogger(): Logger & { lines: string[] } {
  const lines: string[] = []
  const log =
    (level: string) =>
    (message: string, meta?: unknown): void => {
      lines.push(`${level} ${message}${meta === undefined ? '' : ` ${JSON.stringify(meta)}`}`)
    }
  return { lines, debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') }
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

// --- tenx ----------------------------------------------------------------------------------

const VALID = JSON.stringify({ active_epic: 'e', phase: '4', active_story: 'US-001' })
const OK_STAT: TenxStat = {
  kind: 'dir',
  state: { kind: 'file', signature: { mtimeMs: 1, size: VALID.length, ino: 1 } }
}
const STATUS_STAT: TenxFileStat = { kind: 'file', signature: { mtimeMs: 1, size: 10, ino: 2 } }
const STATUS_TEXT = '## Stories\n| ID | Title | Status |\n|---|---|---|\n| US-001 | a | done |\n'

interface Harness {
  service: TenxBoardService
  logger: Logger & { lines: string[] }
  stats: string[]
  reads: string[]
  statusStats: string[]
  setCwds: (next: string[]) => void
  hangStat: Map<string, Promise<TenxStat>>
  hangStatusStat: Map<string, Promise<TenxFileStat>>
  hangFind: Map<string, Promise<string | undefined>>
  absent: Set<string>
}

function harness(initial: string[], withStatus = false): Harness {
  let cwds = [...initial]
  const stats: string[] = []
  const reads: string[] = []
  const statusStats: string[] = []
  const hangStat = new Map<string, Promise<TenxStat>>()
  const hangStatusStat = new Map<string, Promise<TenxFileStat>>()
  const hangFind = new Map<string, Promise<string | undefined>>()
  const absent = new Set<string>()
  const fs: TenxFs = {
    findRoot: (cwd) => hangFind.get(cwd) ?? Promise.resolve(cwd),
    statTenx: (root) => {
      stats.push(root)
      if (absent.has(root)) return Promise.resolve({ kind: 'absent' })
      return hangStat.get(root) ?? Promise.resolve(OK_STAT)
    },
    readState: (root) => {
      reads.push(root)
      return Promise.resolve<TenxRead>({ kind: 'text', text: VALID })
    }
  }
  if (withStatus) {
    fs.statStatus = (root) => {
      statusStats.push(root)
      return hangStatusStat.get(root) ?? Promise.resolve(STATUS_STAT)
    }
    fs.readStatus = () => Promise.resolve<TenxRead>({ kind: 'text', text: STATUS_TEXT })
  }
  const logger = fakeLogger()
  const projects = (): ProjectRef[] =>
    cwds.map((cwd, i) => ({ cwd, firstSeen: i + 1, sessionIds: [`s${i}`] }))
  const service = createTenxBoardService({ projects, logger, fs })
  return {
    service,
    logger,
    stats,
    reads,
    statusStats,
    setCwds: (next) => {
      cwds = [...next]
    },
    hangStat,
    hangStatusStat,
    hangFind,
    absent
  }
}

const A = '/Volumes/dead-mount/secret-user/alpha'
const B = '/Users/secret-user/work/beta'
const count = (list: string[], item: string): number => list.filter((x) => x === item).length
const rows = (service: TenxBoardService): string[] =>
  service.board()?.projects.map((p) => `${p.project} ${p.status}`) ?? []
const timeoutLines = (lines: string[]): string[] => lines.filter((l) => l.includes('timeout'))

describe('QA US-010 tenx AC1: the per-root hold lasts until the real fs call settles', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('hide/show cycles while the call is pending start no second call; the settled chain continues and frees the root', async () => {
    const h = harness([A, B])
    const hung = deferred<TenxStat>()
    h.hangStat.set(A, hung.promise)
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS)
    expect(rows(h.service)).toEqual(['alpha unknown', 'beta ok'])
    for (let i = 0; i < 5; i++) {
      h.service.setVisible(false)
      await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
      h.service.setVisible(true)
      await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 2)
    }
    // Well past the timeout many times over: still the one hung call.
    expect(count(h.stats, A)).toBe(1)
    expect(count(h.reads, A)).toBe(0)
    expect(timeoutLines(h.logger.lines)).toHaveLength(1)
    // It settles: the same chain goes on to read state.json (no new stat for it) …
    hung.resolve(OK_STAT)
    await vi.advanceTimersByTimeAsync(0)
    expect(count(h.reads, A)).toBe(1)
    expect(count(h.stats, A)).toBe(1)
    // … and the root is free again: the next poll stats it normally.
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    expect(count(h.stats, A)).toBe(2)
    expect(rows(h.service)).toEqual(['alpha ok', 'beta ok'])
  })

  it('a project that left and came back is checked normally once the old call settled', async () => {
    const h = harness([A, B])
    const hung = deferred<TenxStat>()
    h.hangStat.set(A, hung.promise)
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS)
    h.setCwds([B])
    await h.service.refreshNow()
    h.setCwds([B, A])
    await h.service.refreshNow()
    expect(rows(h.service)).toEqual(['beta ok', 'alpha unknown'])
    expect(count(h.stats, A)).toBe(1)
    hung.resolve(OK_STAT)
    h.hangStat.delete(A)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 2)
    // One new stat per poll again (1 hung + 2 polls).
    expect(count(h.stats, A)).toBe(3)
    expect(rows(h.service)).toEqual(['beta ok', 'alpha ok'])
  })

  it('several hung projects time out together: one bound per run, one line each, healthy one on schedule', async () => {
    const hungRoots = ['/m/h1', '/m/h2', '/m/h3', '/m/h4', '/m/h5']
    const h = harness([...hungRoots, B])
    for (const root of hungRoots) h.hangStat.set(root, new Promise(() => undefined))
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS - 1)
    expect(h.service.board()).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    // All five within the same bound (parallel), not 5 × the timeout.
    expect(rows(h.service)).toEqual([
      'h1 unknown',
      'h2 unknown',
      'h3 unknown',
      'h4 unknown',
      'h5 unknown',
      'beta ok'
    ])
    expect(timeoutLines(h.logger.lines)).toEqual(
      hungRoots.map((r) => `warn tenx board stat-timeout for project ${r.slice(3)}`)
    )
    const before = count(h.stats, B)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 20)
    expect(count(h.stats, B)).toBeGreaterThanOrEqual(before + 19)
    for (const root of hungRoots) expect(count(h.stats, root)).toBe(1)
    expect(timeoutLines(h.logger.lines)).toHaveLength(5)
  })

  it('normal polling: no timeout ever fires and timers do not pile up', async () => {
    const h = harness([A, B, '/w/c', '/w/d'], true)
    h.service.setVisible(true)
    let maxTimers = 0
    for (let i = 0; i < 200; i++) {
      await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
      maxTimers = Math.max(maxTimers, vi.getTimerCount())
    }
    expect(timeoutLines(h.logger.lines)).toEqual([])
    expect(rows(h.service)).toEqual(['alpha ok', 'beta ok', 'c ok', 'd ok'])
    // The poll timer only between runs (each check's bound is cleared when it settles).
    expect(maxTimers).toBeLessThanOrEqual(1)
    expect(count(h.stats, B)).toBeGreaterThanOrEqual(200)
  })

  it('a hang in the status.md lstat (story board) is bounded the same way', async () => {
    const h = harness([A, B], true)
    h.hangStatusStat.set(A, new Promise(() => undefined))
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS)
    expect(rows(h.service)).toEqual(['alpha unknown', 'beta ok'])
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 4)
    expect(count(h.statusStats, A)).toBe(1)
    expect(count(h.stats, A)).toBe(1)
    expect(count(h.statusStats, B)).toBeGreaterThanOrEqual(4)
  })

  it('no tenx log line carries a path, whatever the root (timeouts on walk and check)', async () => {
    const h = harness([A])
    h.hangStat.set(A, new Promise(() => undefined))
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS)
    h.hangFind.set('/Volumes/dead/other/sub', new Promise(() => undefined))
    h.setCwds([A, '/Volumes/dead/other/sub'])
    const r = h.service.refreshNow()
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS)
    await r
    expect(timeoutLines(h.logger.lines)).toEqual([
      'warn tenx board stat-timeout for project alpha',
      'warn tenx board root-timeout'
    ])
    for (const line of h.logger.lines) {
      expect(line).not.toContain('/')
      expect(line).not.toContain('secret-user')
      expect(line).not.toContain('dead')
    }
  })

  it('show re-resolves every cwd: a known project whose walk now hangs keeps its row as unknown (US-010 T4, m2)', async () => {
    const h = harness([A, B])
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(rows(h.service)).toEqual(['alpha ok', 'beta ok'])
    h.service.setVisible(false)
    const walk = deferred<string | undefined>()
    h.hangFind.set(A, walk.promise)
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS)
    // The board is not frozen; the project on the dead mount keeps its row (cached root) as
    // `unknown` and is not stat'ed while its walk is pending.
    expect(rows(h.service)).toEqual(['alpha unknown', 'beta ok'])
    expect(timeoutLines(h.logger.lines)).toEqual(['warn tenx board root-timeout'])
    const aStats = count(h.stats, A)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 3)
    expect(count(h.stats, A)).toBe(aStats)
    expect(rows(h.service)).toEqual(['alpha unknown', 'beta ok'])
    walk.resolve(A)
    h.hangFind.delete(A)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 2)
    expect(rows(h.service)).toEqual(['alpha ok', 'beta ok'])
  })
})

describe('QA US-010 tenx: a late result after a timeout', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  // QA-US010-m1 (MINOR): the timed-out chain keeps running outside any run. It sets entry.model
  // and then awaits checkStatus; a run publishing in between hands that object out, and the
  // chain later adds `stories` to it in place — the published board changes under a listener
  // with no onChange (the next run's publish then notifies). Invariant from service.ts
  // ("the published board never changes under a listener"). Fixed in US-010 T4: the model is
  // assigned only once complete, and a late result is published at once through onChange.
  it('a board already published is never mutated by a late-settling check', async () => {
    let resolveStat!: (s: TenxStat) => void
    let resolveStatus!: (s: TenxFileStat) => void
    let first = true
    const service = createTenxBoardService({
      projects: () => [{ cwd: '/w/a', firstSeen: 1, sessionIds: ['s'] }],
      fs: {
        findRoot: async (c) => c,
        statTenx: () => {
          if (!first) return Promise.resolve(OK_STAT)
          first = false
          return new Promise((done) => (resolveStat = done))
        },
        readState: async (): Promise<TenxRead> => ({ kind: 'text', text: VALID }),
        statStatus: () => new Promise((done) => (resolveStatus = done)),
        readStatus: async (): Promise<TenxRead> => ({
          kind: 'text',
          text: '## Story Board — e\n| Story | Title | Status |\n|---|---|---|\n| US-001 | a | done |\n'
        })
      }
    })
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS)
    resolveStat(OK_STAT)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    const published = service.board()!
    const before = JSON.stringify(published)
    let changes = 0
    service.onChange(() => changes++)
    resolveStatus(STATUS_STAT)
    await vi.advanceTimersByTimeAsync(0)
    expect(JSON.stringify(published)).toBe(before)
    // US-010 T4: the late result is published at once, as a new board, through onChange.
    expect(changes).toBe(1)
    expect(service.board()).not.toBe(published)
    expect(service.board()!.projects[0]!.stories).toHaveLength(1)
  })
})

describe('QA US-010 tenx AC2: cap and `more`', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })
  const cwd = (i: number): string => `/w/p${i}`
  const all = (n: number): string[] => Array.from({ length: n }, (_, i) => cwd(i))

  it('hidden at start: no stat at all, `more` already counts the unchecked beyond-cap projects', async () => {
    const h = harness(all(20))
    await h.service.refreshNow()
    expect(h.stats).toEqual([])
    // Nothing checked yet → nothing published (rows need a check).
    expect(h.service.board()).toBeUndefined()
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.service.board()!.projects).toHaveLength(TENX_PROJECTS_MAX)
    expect(h.service.board()!.more).toBe(4)
  })

  it('many polls: beyond-cap projects are never touched, also on later shows', async () => {
    const h = harness(all(40))
    for (let i = 0; i < 3; i++) {
      h.service.setVisible(true)
      await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 5)
      h.service.setVisible(false)
      await vi.advanceTimersByTimeAsync(0)
    }
    for (let i = TENX_PROJECTS_MAX; i < 40; i++) {
      expect(count(h.stats, cwd(i))).toBe(0)
      expect(count(h.reads, cwd(i))).toBe(0)
    }
    expect(h.service.board()!.more).toBe(40 - TENX_PROJECTS_MAX)
  })

  it('a project inside the cap that lost its .10x: the next one fills its slot in the same poll (US-010 T4, m3)', async () => {
    const h = harness(all(17))
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.service.board()!.more).toBe(1)
    h.absent.add(cwd(3))
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    // p16 is checked in the same poll that found p3 absent: no 15-row gap.
    expect(h.service.board()!.projects).toHaveLength(TENX_PROJECTS_MAX)
    expect(h.service.board()!.more).toBeUndefined()
    expect(h.service.board()!.projects.at(-1)!.project).toBe('p16')
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    expect(h.service.board()!.projects).toHaveLength(TENX_PROJECTS_MAX)
    expect(h.service.board()!.projects.at(-1)!.project).toBe('p16')
  })

  it('a hung project inside the cap keeps its slot (shown unknown); beyond-cap ones stay untouched', async () => {
    const h = harness(all(18))
    h.hangStat.set(cwd(0), new Promise(() => undefined))
    h.service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_CHECK_TIMEOUT_MS + TENX_POLL_MS * 3)
    const board = h.service.board()!
    expect(board.projects[0]).toMatchObject({ project: 'p0', status: 'unknown' })
    expect(board.projects).toHaveLength(TENX_PROJECTS_MAX)
    expect(board.more).toBe(2)
    expect(count(h.stats, cwd(16))).toBe(0)
    expect(count(h.stats, cwd(17))).toBe(0)
  })
})

// --- push gate (AC4) -----------------------------------------------------------------------

type Sent = { kind: 'state'; value: number } | { kind: 'event'; value: string }
interface FakeTarget {
  sent: Sent[]
  ok: boolean
  trusted: () => boolean
  sendState: (v: number) => void
  sendEvent: (v: string) => void
}
function gateSetup(): {
  gate: ReturnType<typeof createPushGate<number, string>>
  target: (trusted?: boolean) => FakeTarget
  setState: (v: number) => void
} {
  let current = 0
  const gate = createPushGate<number, string>({ bufferSize: 5, snapshot: () => current })
  const target = (trusted = true): FakeTarget => {
    const sent: Sent[] = []
    const t: FakeTarget = {
      sent,
      ok: trusted,
      trusted: () => t.ok,
      sendState: (value) => sent.push({ kind: 'state', value }),
      sendEvent: (value) => sent.push({ kind: 'event', value })
    }
    return t
  }
  return { gate, target, setState: (v) => (current = v) }
}

describe('QA US-010 push gate AC4: one snapshot per push', () => {
  it('an untrusted target un-gated by the recheck gets nothing; trusted ones get exactly one each', () => {
    const { gate, target, setState } = gateSetup()
    setState(4)
    const bad = target(false)
    const good = target()
    const other = target()
    const badH = gate.add(bad, false)
    const goodH = gate.add(good, false)
    gate.add(other, true)
    gate.state(
      () => 4,
      () => {
        badH.setVisible(true)
        goodH.setVisible(true)
      }
    )
    expect(bad.sent).toEqual([])
    expect(good.sent).toEqual([{ kind: 'state', value: 4 }])
    expect(other.sent).toEqual([{ kind: 'state', value: 4 }])
  })

  it('un-gated, re-hidden and shown again inside one recheck: one snapshot per actual show, none from the push', () => {
    const { gate, target } = gateSetup()
    const t = target()
    const h = gate.add(t, false)
    gate.state(
      () => 1,
      () => {
        h.setVisible(true)
        h.setVisible(false)
        h.setVisible(true)
      }
    )
    expect(t.sent.filter((s) => s.kind === 'state')).toHaveLength(2)
  })

  it('a target un-gated by a push recheck gets the following pushes normally (no lingering suppression)', () => {
    const { gate, target } = gateSetup()
    const t = target()
    const h = gate.add(t, false)
    gate.state(
      () => 1,
      () => h.setVisible(true)
    )
    for (let i = 2; i <= 5; i++)
      gate.state(
        () => i,
        () => undefined
      )
    expect(t.sent).toEqual([
      { kind: 'state', value: 0 },
      { kind: 'state', value: 2 },
      { kind: 'state', value: 3 },
      { kind: 'state', value: 4 },
      { kind: 'state', value: 5 }
    ])
  })

  it('an un-gate by a different trigger during a nested event send is not mistaken for the push one', () => {
    const { gate, target } = gateSetup()
    const t1 = target()
    const t2 = target()
    const h1 = gate.add(t1, false)
    gate.add(t2, true)
    // Outside any push: show of t1.
    h1.setVisible(true)
    gate.state(() => 7)
    expect(t1.sent).toEqual([
      { kind: 'state', value: 0 },
      { kind: 'state', value: 7 }
    ])
    expect(t2.sent).toEqual([{ kind: 'state', value: 7 }])
  })
})

// --- token mask (AC5) ----------------------------------------------------------------------

const TOKEN = 'ab'.repeat(32) // 64 hex
const loggedText = (message: string, meta?: Record<string, unknown>): string =>
  formatLogLine('warn', 'x', message, meta as never)

describe('QA US-010 token mask AC5', () => {
  const shapes: Array<[string, string]> = [
    ['uppercase token', TOKEN.toUpperCase()],
    ['mixed-case 100-hex run', ('aB'.repeat(50) as string).slice(0, 100)],
    ['token after a JSON-escaped control char', `\u0001${TOKEN}`],
    ['token after a quote', `"${TOKEN}"`],
    ['hex glued both sides', `f${TOKEN}0`],
    ['word glued both sides', `tok_${TOKEN}_end`],
    ['token in a URL query', `http://x/?token=${TOKEN}&a=1`],
    ['two tokens back to back (128 hex)', TOKEN + TOKEN],
    ['two tokens separated by a space', `${TOKEN} ${TOKEN}`]
  ]
  for (const [name, text] of shapes) {
    it(`file logger masks every hex char of a ≥64 run: ${name}`, () => {
      const line = loggedText(`m ${text}`, { note: text })
      expect(line).toContain('[redacted]')
      expect(line).not.toMatch(/[0-9a-f]{8,}/i)
    })
    it(`renderer-health masks every hex char of a ≥64 run: ${name}`, () => {
      const out = sanitizeRendererMessage(`m ${text}`)
      expect(out).toContain('[redacted]')
      expect(out).not.toMatch(/[0-9a-f]{8,}/i)
    })
  }

  it('short hex and 63-hex runs stay as they are in both paths', () => {
    const sha1 = 'da39a3ee5e6b4b0d3255bfef95601890afd80709'
    const h63 = 'c'.repeat(63)
    const msg = `${sha1} ${h63} id-0123abcd`
    expect(sanitizeRendererMessage(msg)).toBe(msg)
    expect(loggedText(msg)).toContain(msg)
  })

  it('worst-case input stays fast (4 MB of near-miss runs, file logger)', () => {
    const chunk = `${'e'.repeat(63)}g`
    const huge = chunk.repeat((4 * 1024 * 1024) / chunk.length)
    const start = performance.now()
    loggedText('x', { huge })
    expect(performance.now() - start).toBeLessThan(2000)
  })
})

// --- recorder (AC6) ------------------------------------------------------------------------

const T0 = new Date(2026, 11, 17, 12, 0, 0).getTime()
const DAY = localDay(T0)
const rec = (i: number): ReplayRecord => ({ t: T0 + i, k: 'Stop', s: `s-${i}`, p: 'proj' })

function controlledIo(): { io: RecordingIo; writes: Array<Deferred<void>> } {
  const writes: Array<Deferred<void>> = []
  const io: RecordingIo = {
    ensureDir: async () => {},
    openDay: async (): Promise<DayHandle> => ({
      size: 0,
      write: () => {
        const d = deferred<void>()
        writes.push(d)
        return d.promise
      },
      close: async () => {}
    })
  }
  return { io, writes }
}

describe('QA US-010 recorder AC6: Delete All vs preference off ordering', () => {
  let dir: string
  beforeEach(() => {
    dir = join(mkdtempSync(join(tmpdir(), 'pixel-us010-qa-')), 'recordings')
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    rmSync(join(dir, '..'), { recursive: true, force: true })
  })

  const lines = (calls: string[]): string[] => calls.filter((l) => l.includes('recording write'))

  it('preference off first, then Delete All (keep): the watch stays stopped — keep re-arms nothing', async () => {
    const logger = fakeLogger()
    const { io, writes } = controlledIo()
    const writer = createRecordingWriter({ dir, logger, io, dayOf: () => DAY, flushMs: 50 })
    writer.push(rec(1))
    const first = writer.flush()
    await vi.advanceTimersByTimeAsync(10)
    const off = writer.reset(100)
    await vi.advanceTimersByTimeAsync(100)
    await off
    const del = writer.reset(100, { keepStallWatch: true })
    await vi.advanceTimersByTimeAsync(100)
    await del
    await vi.advanceTimersByTimeAsync(3 * STALL_AFTER_MS)
    expect(vi.getTimerCount()).toBe(0)
    writes[0]!.resolve()
    await first
    expect(lines(logger.lines)).toEqual([])
  })

  it('Delete All twice while the write hangs: still one stalled, one resumed', async () => {
    const logger = fakeLogger()
    const { io, writes } = controlledIo()
    const writer = createRecordingWriter({ dir, logger, io, dayOf: () => DAY, flushMs: 50 })
    writer.push(rec(1))
    const first = writer.flush()
    await vi.advanceTimersByTimeAsync(10)
    for (let i = 0; i < 2; i++) {
      const del = writer.reset(100, { keepStallWatch: true })
      await vi.advanceTimersByTimeAsync(100)
      await del
      // New events keep arriving while recording stays on; they queue behind the hung write.
      writer.push(rec(10 + i))
    }
    await vi.advanceTimersByTimeAsync(STALL_AFTER_MS)
    const del3 = writer.reset(100, { keepStallWatch: true })
    await vi.advanceTimersByTimeAsync(100)
    await del3
    await vi.advanceTimersByTimeAsync(STALL_AFTER_MS)
    expect(lines(logger.lines)).toEqual([`warn ${STALLED_MESSAGE}`])
    writes[0]!.resolve()
    await first
    await vi.advanceTimersByTimeAsync(0)
    expect(lines(logger.lines)).toEqual([`warn ${STALLED_MESSAGE}`, `info ${RESUMED_MESSAGE}`])
    expect(writer.enabled).toBe(true)
  })

  it('preference off → on while a write still hangs: the next record resumes the watch of the old write (US-010 T5, m4)', async () => {
    const logger = fakeLogger()
    const { io, writes } = controlledIo()
    const writer = createRecordingWriter({ dir, logger, io, dayOf: () => DAY, flushMs: 50 })
    writer.push(rec(1))
    const first = writer.flush()
    await vi.advanceTimersByTimeAsync(10)
    // Off (plain reset), then on again: new events queue behind the abandoned, still hung write.
    const off = writer.reset(100)
    await vi.advanceTimersByTimeAsync(100)
    await off
    writer.push(rec(2))
    await vi.advanceTimersByTimeAsync(3 * STALL_AFTER_MS)
    // Watched again: one stalled (threshold from the write's start), nothing more while it hangs.
    expect(lines(logger.lines)).toEqual([`warn ${STALLED_MESSAGE}`])
    writes[0]!.resolve()
    await first
    await vi.advanceTimersByTimeAsync(0)
    expect(lines(logger.lines)).toEqual([`warn ${STALLED_MESSAGE}`, `info ${RESUMED_MESSAGE}`])
    expect(writer.enabled).toBe(true)
  })
})

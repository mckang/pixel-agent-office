// tenx-board US-001 T1: the board service (poll while visible only, refresh on show, fail-safe,
// log once per kind), the push gate's visibility hook and the snapshot privacy rule (AC2–AC6,
// AC8).
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import type { Logger } from '../../src/main/logger'
import { createPushGate, type PushTarget } from '../../src/main/pushGate'
import { toSnapshot } from '../../src/main/state/snapshot'
import type { TenxRead, TenxStat } from '../../src/main/tenx/read'
import type { ProjectRef } from '../../src/main/tenx/registry'
import {
  createTenxBoardService,
  DISABLED_MESSAGE,
  TENX_POLL_MS,
  type TenxBoardService,
  type TenxFs
} from '../../src/main/tenx/service'
import type { OfficeState } from '../../src/shared/types'

const VALID = (story = 'US-001', phase = '4'): string =>
  JSON.stringify({ active_epic: 'tenx-board', phase, active_story: story, paused: null })

interface FakeProject {
  tenx: 'absent' | 'dir' | 'symlink'
  state: 'file' | 'missing' | 'symlink' | 'fifo'
  mtimeMs: number
  text: string
  /** Makes `readState` return this instead of the text. */
  read?: TenxRead
}

interface FakeFiles {
  fs: TenxFs
  /** Root lookups (ADR-009 walk-up), one entry per cwd resolved. */
  finds: string[]
  stats: string[]
  reads: string[]
  set: (cwd: string, project: Partial<FakeProject>) => void
  write: (cwd: string, text: string) => void
  hookStat: (hook: ((cwd: string) => Promise<TenxStat> | undefined) | undefined) => void
}

function fakeFs(): FakeFiles {
  const projects = new Map<string, FakeProject>()
  const finds: string[] = []
  const stats: string[] = []
  const reads: string[] = []
  let statHook: ((cwd: string) => Promise<TenxStat> | undefined) | undefined
  const fs: TenxFs = {
    // Nearest fake project with a real `.10x` at or above the cwd.
    findRoot: async (cwd) => {
      finds.push(cwd)
      for (let dir = cwd; dir !== dirname(dir); dir = dirname(dir)) {
        if (projects.get(dir)?.tenx === 'dir') return dir
      }
      return undefined
    },
    statTenx: async (cwd) => {
      stats.push(cwd)
      const hooked = statHook?.(cwd)
      if (hooked) return hooked
      const p = projects.get(cwd)
      if (!p || p.tenx === 'absent') return { kind: 'absent' }
      if (p.tenx === 'symlink') return { kind: 'refused', reason: 'tenx-symlink' }
      if (p.state === 'missing') return { kind: 'dir', state: { kind: 'missing' } }
      if (p.state === 'symlink') return { kind: 'dir', state: { kind: 'symlink' } }
      if (p.state === 'fifo') return { kind: 'dir', state: { kind: 'not-regular' } }
      return {
        kind: 'dir',
        state: { kind: 'file', signature: { mtimeMs: p.mtimeMs, size: p.text.length, ino: 7 } }
      }
    },
    readState: async (cwd) => {
      reads.push(cwd)
      const p = projects.get(cwd)
      if (!p) return { kind: 'missing' }
      return p.read ?? { kind: 'text', text: p.text }
    }
  }
  return {
    fs,
    finds,
    stats,
    reads,
    set: (cwd: string, project: Partial<FakeProject>) => {
      const prev = projects.get(cwd) ?? { tenx: 'dir', state: 'file', mtimeMs: 1, text: VALID() }
      projects.set(cwd, { ...prev, ...project })
    },
    /** A write: new content and a new mtime. */
    write: (cwd: string, text: string) => {
      const prev = projects.get(cwd)!
      projects.set(cwd, { ...prev, text, mtimeMs: prev.mtimeMs + 1 })
    },
    hookStat: (hook: typeof statHook) => {
      statHook = hook
    }
  }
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

const CWD_A = '/Users/secret-user/work/alpha'
const CWD_B = '/Users/secret-user/work/beta'

interface Setup {
  files: FakeFiles
  logger: Logger & { lines: string[] }
  service: TenxBoardService
  changes: Mock
  projects: Mock<() => ProjectRef[]>
  setCwds: (next: string[]) => void
}

function setup(initial: string[] = [CWD_A]): Setup {
  const files = fakeFs()
  const logger = fakeLogger()
  let cwds = [...initial]
  const projects = vi.fn((): ProjectRef[] =>
    cwds.map((cwd, i) => ({ cwd, firstSeen: i + 1, sessionIds: [`s${i}`] }))
  )
  const service = createTenxBoardService({ projects, logger, fs: files.fs })
  const changes = vi.fn()
  service.onChange(changes)
  return {
    files,
    logger,
    service,
    changes,
    projects,
    setCwds: (next: string[]) => {
      cwds = [...next]
    }
  }
}

const rows = (service: TenxBoardService): string[] =>
  service.board()?.projects.map((p) => `${p.project} ${p.status} ${p.phaseLabel} ${p.story}`) ?? []

describe('TenxBoardService', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('never stats or reads a project while hidden (a new cwd only gets its root looked up once)', async () => {
    const { files, service } = setup()
    files.set(CWD_A, {})
    await service.refreshNow()
    await service.refreshNow()
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 10)
    expect(files.stats).toEqual([])
    expect(files.reads).toEqual([])
    expect(files.finds).toEqual([CWD_A])
    expect(service.board()).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('refreshes on show, then polls every 1.5 s and re-reads only on change', async () => {
    const { files, service, changes } = setup()
    files.set(CWD_A, {})
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(files.stats).toHaveLength(1)
    expect(rows(service)).toEqual(['alpha ok P4 build US-001'])
    expect(changes).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    expect(files.stats).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 2)
    expect(files.stats).toHaveLength(4)
    expect(files.reads).toHaveLength(1)
    expect(changes).toHaveBeenCalledTimes(1)
  })

  it('reflects a state.json change within 3 s while visible (AC2)', async () => {
    const { files, service, changes } = setup()
    files.set(CWD_A, {})
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(700)
    files.write(CWD_A, VALID('US-002', '5'))
    const writtenAt = Date.now()
    while (changes.mock.calls.length < 2 && Date.now() - writtenAt < 5_000) {
      await vi.advanceTimersByTimeAsync(50)
    }
    expect(Date.now() - writtenAt).toBeLessThan(3_000)
    expect(rows(service)).toEqual(['alpha ok P5 verify US-002'])
  })

  it('stops polling when hidden and is current right after show (AC3)', async () => {
    const { files, service, changes } = setup()
    files.set(CWD_A, {})
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    service.setVisible(false)
    const statsWhenHidden = files.stats.length
    files.write(CWD_A, VALID('US-003'))
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 5)
    expect(files.stats).toHaveLength(statsWhenHidden)
    expect(changes).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(rows(service)).toEqual(['alpha ok P4 build US-003'])
    expect(changes).toHaveBeenCalledTimes(2)
  })

  it('adds a project when it appears and drops it when it leaves (AC8)', async () => {
    const { files, service, changes, setCwds } = setup([])
    files.set(CWD_A, {})
    files.set(CWD_B, { text: VALID('US-009', 'integration') })
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(service.board()).toBeUndefined()
    setCwds([CWD_A, CWD_B])
    await service.refreshNow()
    expect(rows(service)).toEqual(['alpha ok P4 build US-001', 'beta ok integ US-009'])
    const keys = service.board()!.projects.map((p) => p.key)
    setCwds([CWD_B])
    await service.refreshNow()
    expect(rows(service)).toEqual(['beta ok integ US-009'])
    // The key is stable for a project that stays.
    expect(service.board()!.projects[0]!.key).toBe(keys[1])
    setCwds([])
    await service.refreshNow()
    expect(service.board()).toBeUndefined()
    expect(changes).toHaveBeenCalledTimes(3)
    const statsAfter = files.stats.length
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 3)
    expect(files.stats).toHaveLength(statsAfter)
  })

  it('drops a project that left while hidden without any stat', async () => {
    const { files, service, setCwds } = setup()
    files.set(CWD_A, {})
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    service.setVisible(false)
    const stats = files.stats.length
    setCwds([])
    await service.refreshNow()
    expect(service.board()).toBeUndefined()
    expect(files.stats).toHaveLength(stats)
  })

  it('looks a cwd without .10x up once, not on every poll (AC5); again on show', async () => {
    const { files, service } = setup()
    files.set(CWD_A, { tenx: 'absent' })
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 4)
    await service.refreshNow()
    expect(files.finds).toEqual([CWD_A])
    expect(files.stats).toHaveLength(0)
    expect(files.reads).toHaveLength(0)
    expect(service.board()).toBeUndefined()
    service.setVisible(false)
    files.set(CWD_A, { tenx: 'dir' })
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(files.finds).toEqual([CWD_A, CWD_A])
    expect(files.stats).toHaveLength(1)
    expect(rows(service)).toEqual(['alpha ok P4 build US-001'])
  })

  it('omits a project whose .10x was removed', async () => {
    const { files, service, changes, logger } = setup()
    files.set(CWD_A, {})
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    files.set(CWD_A, { tenx: 'absent' })
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    expect(service.board()).toBeUndefined()
    expect(changes).toHaveBeenCalledTimes(2)
    expect(logger.lines.filter((l) => l.startsWith('warn'))).toEqual([])
  })

  it('shows unknown on failures, logs once per kind, and recovers (AC4)', async () => {
    const { files, service, logger } = setup()
    files.set(CWD_A, {})
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    const warns = (): string[] => logger.lines.filter((l) => l.startsWith('warn'))

    // Invalid JSON, written again and again: one line.
    for (let i = 0; i < 3; i++) {
      files.write(CWD_A, '{"active_epic": ')
      await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    }
    expect(rows(service)).toEqual(['alpha unknown ? —'])
    expect(warns()).toEqual(['warn tenx board state invalid-json for project alpha'])

    // Other kinds each log once.
    files.set(CWD_A, { state: 'missing' })
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 2)
    files.set(CWD_A, { state: 'symlink' })
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 2)
    files.set(CWD_A, { state: 'fifo' })
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 2)
    files.set(CWD_A, { state: 'file', tenx: 'symlink' })
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 2)
    files.set(CWD_A, { tenx: 'dir', read: { kind: 'refused', reason: 'too-large', bytes: 1e6 } })
    files.write(CWD_A, 'x')
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 2)
    expect(rows(service)).toEqual(['alpha unknown ? —'])
    expect(warns()).toEqual([
      'warn tenx board state invalid-json for project alpha',
      'warn tenx board state missing for project alpha',
      'warn tenx board state symlink for project alpha',
      'warn tenx board state not-regular for project alpha',
      'warn tenx board tenx-symlink for project alpha',
      'warn tenx board state too-large for project alpha'
    ])

    // Recovery clears the logged kinds: the same failure later logs again.
    files.set(CWD_A, { read: undefined })
    files.write(CWD_A, VALID('US-004'))
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    expect(rows(service)).toEqual(['alpha ok P4 build US-004'])
    files.write(CWD_A, 'nope')
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    expect(warns()).toHaveLength(7)
    // No log line carries a path.
    expect(logger.lines.join('\n')).not.toContain('secret-user')
  })

  it('treats wrong types as unknown', async () => {
    const { files, service } = setup()
    files.set(CWD_A, { text: '{"active_epic": 42}' })
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(rows(service)).toEqual(['alpha unknown ? —'])
  })

  it('keeps polling after a per-project exception (timer re-armed)', async () => {
    const { files, service, logger } = setup()
    files.set(CWD_A, {})
    files.hookStat(() => Promise.reject(new Error(`EIO ${CWD_A}`)))
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 2)
    expect(files.stats).toHaveLength(3)
    expect(rows(service)).toEqual(['alpha unknown ? —'])
    expect(vi.getTimerCount()).toBe(1)
    files.hookStat(undefined)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    expect(rows(service)).toEqual(['alpha ok P4 build US-001'])
    expect(logger.lines.filter((l) => !l.startsWith('debug')).join('\n')).not.toContain(
      'secret-user'
    )
  })

  it('skips ticks while a slow stat is still in flight (one per project)', async () => {
    const { files, service } = setup()
    files.set(CWD_A, {})
    let release: (() => void) | undefined
    files.hookStat(
      () =>
        new Promise<TenxStat>((resolve) => {
          release = () => resolve({ kind: 'absent' })
        })
    )
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 5)
    expect(files.stats).toHaveLength(1)
    files.hookStat(undefined)
    release!()
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    expect(vi.getTimerCount()).toBe(1)
  })

  it('disables itself after an unexpected error: one log line, no board, no timer', async () => {
    const { files, service, logger, projects, changes } = setup()
    files.set(CWD_A, {})
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(service.board()).toBeDefined()
    projects.mockImplementation(() => {
      throw new Error('boom')
    })
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 4)
    await service.refreshNow()
    service.setVisible(false)
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 4)
    expect(service.board()).toBeUndefined()
    expect(changes).toHaveBeenCalledTimes(2)
    expect(logger.lines.filter((l) => l.includes(DISABLED_MESSAGE))).toHaveLength(1)
    expect(logger.lines.filter((l) => l.startsWith('error'))).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a throwing change listener is logged and does not stop the service', async () => {
    const { files, service, logger, changes } = setup()
    service.onChange(() => {
      throw new Error('listener')
    })
    files.set(CWD_A, {})
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(changes).toHaveBeenCalledTimes(1)
    expect(logger.lines.some((l) => l.includes('tenx board listener failed'))).toBe(true)
    expect(vi.getTimerCount()).toBe(1)
  })

  it('a session in a subfolder shows its project; moving between subfolders keeps the key (ADR-009)', async () => {
    const { files, service, changes, setCwds } = setup([join(CWD_A, 'src')])
    files.set(CWD_A, {})
    files.set(CWD_B, { text: VALID('US-009') })
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(rows(service)).toEqual(['alpha ok P4 build US-001'])
    const key = service.board()!.projects[0]!.key
    // A second project appears, then the first session cds elsewhere inside alpha.
    setCwds([join(CWD_A, 'src'), CWD_B])
    await service.refreshNow()
    setCwds([CWD_B, join(CWD_A, 'docs', 'adr')])
    await service.refreshNow()
    // Same row, same key, same place (first-seen order kept), nothing re-pushed for the move.
    expect(rows(service)).toEqual(['alpha ok P4 build US-001', 'beta ok P4 build US-009'])
    expect(service.board()!.projects[0]!.key).toBe(key)
    expect(changes).toHaveBeenCalledTimes(2)
    // The root is stat'ed, never the subfolder.
    expect(new Set(files.stats)).toEqual(new Set([CWD_A, CWD_B]))
    // Two sessions in different subfolders of one project: one row.
    setCwds([join(CWD_A, 'src'), join(CWD_A, 'test')])
    await service.refreshNow()
    expect(rows(service)).toEqual(['alpha ok P4 build US-001'])
    expect(service.board()!.projects[0]!.key).toBe(key)
  })

  it('a nested 10x project wins over the outer one for cwds inside it', async () => {
    const inner = join(CWD_A, 'packages', 'inner')
    const { files, service } = setup([join(inner, 'src'), join(CWD_A, 'src')])
    files.set(CWD_A, {})
    files.set(inner, { text: VALID('US-002', '2') })
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(rows(service)).toEqual(['inner ok P2 design US-002', 'alpha ok P4 build US-001'])
  })

  it('looks roots up only for new cwds and on show, never on poll ticks', async () => {
    const { files, service, setCwds } = setup([join(CWD_A, 'src')])
    files.set(CWD_A, {})
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 5)
    expect(files.finds).toEqual([join(CWD_A, 'src')])
    setCwds([join(CWD_A, 'src'), join(CWD_A, 'lib')])
    await service.refreshNow()
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 3)
    expect(files.finds).toEqual([join(CWD_A, 'src'), join(CWD_A, 'lib')])
    service.setVisible(false)
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(files.finds.slice(2).sort()).toEqual([join(CWD_A, 'lib'), join(CWD_A, 'src')])
  })

  it('a .10x swapped during the read: text dropped, unknown once, retried next tick (security L2)', async () => {
    const { files, service, logger } = setup()
    files.set(CWD_A, { read: { kind: 'changed' } })
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(rows(service)).toEqual(['alpha unknown ? —'])
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    // Same signature, but re-read: the failure was transient.
    expect(files.reads).toHaveLength(2)
    expect(logger.lines.filter((l) => l.startsWith('warn'))).toEqual([
      'warn tenx board tenx-changed for project alpha'
    ])
    files.set(CWD_A, { read: undefined })
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    expect(rows(service)).toEqual(['alpha ok P4 build US-001'])
  })

  it('on show the fresh board is published without waiting for a timer (QA F4)', async () => {
    const { files, service, changes } = setup()
    files.set(CWD_A, {})
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    service.setVisible(false)
    files.write(CWD_A, VALID('US-007'))
    service.setVisible(true)
    // Microtasks only: no fake time passes.
    for (let i = 0; i < 20 && changes.mock.calls.length < 2; i++) await Promise.resolve()
    expect(changes).toHaveBeenCalledTimes(2)
    expect(rows(service)).toEqual(['alpha ok P4 build US-007'])
  })

  it('stop() ends polling for good', async () => {
    const { files, service } = setup()
    files.set(CWD_A, {})
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    service.stop()
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 3)
    expect(files.stats).toHaveLength(1)
  })
})

describe('snapshot privacy (AC6)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('the pushed snapshot carries the basename and board model, never the cwd path', async () => {
    const { files, service } = setup([CWD_A, CWD_B])
    files.set(CWD_A, {})
    files.set(CWD_B, { text: '{' })
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    const state: OfficeState = { sessions: {}, updatedAt: 1 }
    const snapshot = toSnapshot(state, () => false, service.board())
    const json = JSON.stringify(snapshot)
    expect(json).not.toContain('secret-user')
    expect(json).not.toContain('/')
    expect(snapshot.tenx!.projects.map((p) => p.project)).toEqual(['alpha', 'beta'])
    expect(snapshot.tenx!.projects[0]).toEqual({
      key: 'p1',
      project: 'alpha',
      status: 'ok',
      epic: 'tenx-board',
      phase: '4',
      phaseLabel: 'P4 build',
      story: 'US-001',
      activeStory: 'US-001'
    })
    // A copy: mutating the snapshot does not reach the service's model.
    snapshot.tenx!.projects[0]!.epic = 'x'
    expect(service.board()!.projects[0]!.epic).toBe('tenx-board')
  })

  it('omits tenx when there is no 10x project', () => {
    const snapshot = toSnapshot({ sessions: {}, updatedAt: 0 }, () => false, undefined)
    expect('tenx' in snapshot).toBe(false)
  })

  it('copies paused and story rows field by field', () => {
    const snapshot = toSnapshot({ sessions: {}, updatedAt: 0 }, () => false, {
      projects: [
        {
          key: 'p1',
          project: 'x',
          status: 'ok',
          epic: 'maintenance',
          phase: '4',
          phaseLabel: 'P4 build',
          story: 'US-1',
          paused: { epic: 'e', phaseLabel: 'P2 design', story: '—' },
          stories: [{ id: 'US-1', title: 't', status: 'todo', extra: 1 } as never],
          activeStory: 'US-1',
          cwd: '/leak'
        } as never
      ]
    })
    expect(JSON.stringify(snapshot)).not.toContain('leak')
    expect(snapshot.tenx!.projects[0]!.stories).toEqual([
      { id: 'US-1', title: 't', status: 'todo' }
    ])
    expect(snapshot.tenx!.projects[0]!.paused).toEqual({
      epic: 'e',
      phaseLabel: 'P2 design',
      story: '—'
    })
  })
})

describe('push gate visibility hook', () => {
  it('reports "any window visible" flips, after the show snapshot', () => {
    const calls: string[] = []
    const gate = createPushGate<number, string>({
      bufferSize: 5,
      snapshot: () => 1,
      onVisibleChange: (visible) => calls.push(`visible ${visible}`)
    })
    const target = (): PushTarget<number, string> => ({
      trusted: () => true,
      sendState: () => calls.push('state'),
      sendEvent: () => {}
    })
    const a = gate.add(target(), false)
    expect(calls).toEqual([])
    a.setVisible(true)
    expect(calls).toEqual(['state', 'visible true'])
    const b = gate.add(target(), true)
    b.setVisible(false)
    a.setVisible(false)
    expect(calls).toEqual(['state', 'visible true', 'visible false'])
    a.setVisible(true)
    a.dispose()
    expect(calls.slice(-3)).toEqual(['state', 'visible true', 'visible false'])
    b.dispose()
    expect(gate.size()).toBe(0)
  })
})

describe('TenxBoardService on the real filesystem', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('hidden → edit → show: the fresh board is re-pushed within 300 ms (QA F4)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pixel-tenx-show-'))
    dirs.push(root)
    const project = join(root, 'show-project')
    mkdirSync(join(project, '.10x'), { recursive: true })
    mkdirSync(join(project, 'src'))
    writeFileSync(join(project, '.10x', 'state.json'), VALID('US-001'))
    // Through the real push gate: the show snapshot first, then the re-push.
    const service = createTenxBoardService({
      projects: () => [{ cwd: join(project, 'src'), firstSeen: 1, sessionIds: ['a'] }],
      pollMs: 60_000
    })
    const sent: { at: number; story: string }[] = []
    const gate = createPushGate<string, never>({
      bufferSize: 5,
      snapshot: () => service.board()?.projects[0]?.story ?? '-',
      onVisibleChange: (visible) => service.setVisible(visible)
    })
    service.onChange(() => gate.state(() => service.board()?.projects[0]?.story ?? '-'))
    const handle = gate.add(
      {
        trusted: () => true,
        sendState: (story) => sent.push({ at: performance.now(), story }),
        sendEvent: () => {}
      },
      false
    )
    handle.setVisible(true)
    await service.refreshNow()
    expect(sent.at(-1)?.story).toBe('US-001')
    handle.setVisible(false)
    writeFileSync(join(project, '.10x', 'state.json'), VALID('US-005'))
    sent.length = 0
    const shownAt = performance.now()
    handle.setVisible(true)
    expect(sent.map((s) => s.story)).toEqual(['US-001'])
    while (sent.length < 2 && performance.now() - shownAt < 2_000) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    service.stop()
    expect(sent.map((s) => s.story)).toEqual(['US-001', 'US-005'])
    expect(sent[1]!.at - shownAt).toBeLessThan(300)
  })

  it('reads a real project, refuses a symlinked state.json', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pixel-tenx-svc-'))
    dirs.push(root)
    const good = join(root, 'good-project')
    const linked = join(root, 'linked-project')
    for (const dir of [good, linked]) mkdirSync(join(dir, '.10x'), { recursive: true })
    writeFileSync(join(good, '.10x', 'state.json'), VALID('US-001', '2'))
    writeFileSync(join(root, 'outside.json'), VALID())
    symlinkSync(join(root, 'outside.json'), join(linked, '.10x', 'state.json'))
    const logger = fakeLogger()
    const service = createTenxBoardService({
      projects: () => [
        { cwd: good, firstSeen: 1, sessionIds: ['a'] },
        { cwd: linked, firstSeen: 2, sessionIds: ['b'] },
        { cwd: root, firstSeen: 3, sessionIds: ['c'] }
      ],
      logger,
      pollMs: 60_000
    })
    service.setVisible(true)
    await service.refreshNow()
    service.stop()
    expect(rows(service)).toEqual([
      'good-project ok P2 design US-001',
      'linked-project unknown ? —'
    ])
    expect(logger.lines).toEqual([
      'warn tenx board state symlink for project linked-project',
      // maintenance US-010 T4: the quit-time counts line (no path, no name).
      'info tenx board stats {"timeouts":0,"rootTimeouts":0}'
    ])
    expect(logger.lines.join('\n')).not.toContain(basename(root))
  })
})

describe('TenxBoardService poll hook (maintenance US-006)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('runs the poll listeners at each tick before any file access', async () => {
    const { files, service } = setup()
    files.set(CWD_A, {})
    const seen: number[] = []
    service.onPoll(() => seen.push(files.stats.length))
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(seen).toEqual([]) // the show refresh is not a tick
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 2)
    expect(seen).toEqual([1, 2])
    expect(files.stats).toHaveLength(3)
  })

  it('a listener that finds the window hidden stops the tick: no stat, no read, no timer (TX-3)', async () => {
    const { files, service } = setup()
    files.set(CWD_A, {})
    service.onPoll(() => service.setVisible(false))
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(files.stats).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 5)
    expect(files.stats).toHaveLength(1)
    expect(files.reads).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a throwing listener logs one fixed line per tick and polling goes on', async () => {
    const { files, service, logger } = setup()
    files.set(CWD_A, {})
    const off = service.onPoll(() => {
      throw new Error(`boom ${CWD_A}`)
    })
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    expect(files.stats).toHaveLength(2)
    expect(logger.lines).toContain('warn tenx board poll listener failed')
    expect(logger.lines.join('\n')).not.toContain('secret-user')
    off()
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    expect(logger.lines.filter((l) => l.includes('poll listener failed'))).toHaveLength(1)
  })
})

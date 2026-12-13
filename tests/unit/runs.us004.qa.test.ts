// QA (command-center US-004): gaps beyond the SDE's runs.us004.test.ts.
// - AC1/AC2 races: Stop / quit (stopAll) while a start is still resolving the CLI.
// - AC1: double / repeated stop, stopAll twice, a normally exiting leader with held pipes is
//   `done` (not shortened like a stop).
// - AC2: quit with 2 live real runs (TERM-proof leader + TERM-proof child) leaves no process.
// - AC3: watchdog timers: zero while only stuck runs are live, re-armed by activity, early-firing
//   timer re-arms, hook events of ended runs / unknown sessions are ignored, never kills.
// - L3: a refused re-check frees the reserved slot (no cap leak).
// Fake CLI only (tests/fixtures/fake-claude.mjs); no model is ever called.
import { type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CliCheck } from '../../src/main/runs/cli'
import {
  createRunManager,
  RUN_CLOSE_WAIT_MS,
  type RunManager,
  type SpawnFn
} from '../../src/main/runs/manager'

const FAKE_CLAUDE = join(import.meta.dirname, '..', 'fixtures', 'fake-claude.mjs')
const OK_CLI: CliCheck = { ok: true, path: FAKE_CLAUDE, version: '2.1.339' }

class FakeChild extends EventEmitter {
  pid = 5151
  stdout = new PassThrough()
  stderr = new PassThrough()
  kill = vi.fn(() => true)
}

function fakeSpawn(children: FakeChild[]): SpawnFn {
  return vi.fn(() => {
    const child = new FakeChild()
    children.push(child)
    queueMicrotask(() => child.emit('spawn'))
    return child as unknown as ChildProcess
  })
}

function deferredCli(): {
  cli: { resolve: () => Promise<CliCheck>; invalidate: () => void }
  release: () => void
} {
  let release = (): void => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  return {
    cli: {
      resolve: async () => {
        await gate
        return OK_CLI
      },
      invalidate: () => {}
    },
    release
  }
}

/** Timers with a pending-handle count, on top of whatever setTimeout is current. */
function trackedTimers(): {
  timers: {
    setTimeout: (cb: () => void, ms: number) => unknown
    clearTimeout: (h: unknown) => void
  }
  pending: () => number
} {
  const live = new Set<unknown>()
  return {
    pending: () => live.size,
    timers: {
      setTimeout: (cb, ms) => {
        const handle = setTimeout(() => {
          live.delete(handle)
          cb()
        }, ms)
        live.add(handle)
        return handle
      },
      clearTimeout: (handle) => {
        live.delete(handle)
        clearTimeout(handle as NodeJS.Timeout)
      }
    }
  }
}

const initLine = (sessionId: string): string =>
  `${JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId })}\n`
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

describe('QA: stop / quit while a start is still resolving the CLI', () => {
  it('Stop of the not-yet-listed run is a no-op; the start then runs normally and can be stopped', async () => {
    const children: FakeChild[] = []
    const signals: string[] = []
    const { cli, release } = deferredCli()
    const manager = createRunManager({
      cli,
      spawn: fakeSpawn(children),
      kill: (_c, s) => signals.push(s),
      groupAlive: () => false,
      newRunId: () => 'r1'
    })
    const pending = manager.start({ cwd: '/p', task: 'a' })
    expect(manager.list()).toEqual([])
    expect(manager.stop('r1')).toBe(false)
    release()
    expect(await pending).toEqual({ ok: true, runId: 'r1' })
    expect(signals).toEqual([])
    expect(manager.stop('r1')).toBe(true)
    expect(signals).toEqual(['SIGTERM'])
    manager.killAllNow()
  })

  it('quit (stopAll) during the CLI check: a run spawned afterwards is still SIGKILLed by killAllNow (process exit)', async () => {
    const children: FakeChild[] = []
    const signals: string[] = []
    const { cli, release } = deferredCli()
    const manager = createRunManager({
      cli,
      spawn: fakeSpawn(children),
      kill: (_c, s) => signals.push(s),
      groupAlive: () => false
    })
    const pending = manager.start({ cwd: '/p', task: 'a' })
    await manager.stopAll() // nothing live yet → resolves at once
    release()
    const result = await pending
    // Documented behaviour (QA finding): the start is not refused once quitting began, so the
    // graceful TERM / approvals-deny path is skipped; the last-resort KILL still covers it.
    expect(result.ok).toBe(true)
    expect(signals).toEqual([])
    manager.killAllNow()
    expect(signals).toEqual(['SIGKILL'])
  })
})

describe('QA: stop edge cases (fake child)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('many Stops and two stopAll calls signal TERM once and KILL once', async () => {
    vi.useFakeTimers()
    const children: FakeChild[] = []
    const signals: string[] = []
    const onStop = vi.fn()
    const manager = createRunManager({
      cli: { resolve: async () => OK_CLI, invalidate: () => {} },
      spawn: fakeSpawn(children),
      kill: (_c, s) => signals.push(s),
      groupAlive: () => false,
      onStop
    })
    const result = await manager.start({ cwd: '/p', task: 'a' })
    const runId = (result as { runId: string }).runId
    for (let i = 0; i < 5; i++) expect(manager.stop(runId)).toBe(true)
    const a = manager.stopAll()
    const b = manager.stopAll()
    await vi.advanceTimersByTimeAsync(1_500)
    expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
    children[0]!.emit('exit', null, 'SIGKILL')
    children[0]!.emit('close', null, 'SIGKILL')
    await a
    await b
    expect(onStop).toHaveBeenCalledTimes(1)
    expect(manager.list()[0]!.status).toBe('stopped')
  })

  it('without a stop, a leader that exits with held pipes waits the normal close wait and is `done`', async () => {
    vi.useFakeTimers()
    const children: FakeChild[] = []
    const manager = createRunManager({
      cli: { resolve: async () => OK_CLI, invalidate: () => {} },
      spawn: fakeSpawn(children),
      kill: () => {},
      groupAlive: () => false
    })
    await manager.start({ cwd: '/p', task: 'a' })
    await Promise.resolve()
    children[0]!.emit('exit', 0, null)
    await vi.advanceTimersByTimeAsync(RUN_CLOSE_WAIT_MS - 1)
    expect(manager.list()[0]!.status).toBe('running')
    await vi.advanceTimersByTimeAsync(1)
    expect(manager.list()[0]!.status).toBe('done')
  })
})

describe('QA: idle watchdog timers (AC3)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  function setup(extra: { now?: () => number } = {}): {
    manager: RunManager
    children: FakeChild[]
    signals: string[]
    tracked: ReturnType<typeof trackedTimers>
  } {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const children: FakeChild[] = []
    const signals: string[] = []
    const tracked = trackedTimers()
    let n = 0
    const manager = createRunManager({
      cli: { resolve: async () => OK_CLI, invalidate: () => {} },
      spawn: fakeSpawn(children),
      kill: (_c, s) => signals.push(s),
      groupAlive: () => false,
      timers: tracked.timers,
      now: extra.now ?? (() => Date.now()),
      newRunId: () => `r${++n}`,
      idleLimitMs: 1_000
    })
    return { manager, children, signals, tracked }
  }

  it('only stuck runs live → no timer at all; activity re-arms exactly one; many limits pass without a kill', async () => {
    const { manager, children, signals, tracked } = setup()
    await manager.start({ cwd: '/p', task: 'a' })
    await manager.start({ cwd: '/q', task: 'b' })
    expect(tracked.pending()).toBe(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(manager.list().every((run) => run.stuck === true)).toBe(true)
    expect(tracked.pending()).toBe(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(tracked.pending()).toBe(0)
    expect(signals).toEqual([])
    children[1]!.stdout.write('x')
    await flush()
    expect(manager.list().find((run) => run.id === 'r2')).not.toHaveProperty('stuck')
    expect(manager.list().find((run) => run.id === 'r1')!.stuck).toBe(true)
    expect(tracked.pending()).toBe(1)
    manager.killAllNow()
  })

  it('a timer that fires a little early re-arms instead of skipping the flag', async () => {
    let skew = 0
    const { manager, tracked } = setup({ now: () => Date.now() - skew })
    await manager.start({ cwd: '/p', task: 'a' })
    skew = 5 // the clock reads 5 ms behind when the timer fires
    await vi.advanceTimersByTimeAsync(1_000)
    expect(manager.list()[0]).not.toHaveProperty('stuck')
    expect(tracked.pending()).toBe(1)
    await vi.advanceTimersByTimeAsync(5)
    expect(manager.list()[0]!.stuck).toBe(true)
    expect(tracked.pending()).toBe(0)
    manager.killAllNow()
  })

  it('hook events of an ended run or an unknown session neither flag nor arm anything', async () => {
    const { manager, children, tracked } = setup()
    await manager.start({ cwd: '/p', task: 'a' })
    children[0]!.stdout.write(initLine('s-ended'))
    await flush()
    children[0]!.emit('exit', 0, null)
    children[0]!.emit('close', 0, null)
    expect(tracked.pending()).toBe(0)
    manager.noteSessionActivity('s-ended')
    manager.noteSessionActivity('s-other')
    manager.noteSessionActivity('')
    expect(tracked.pending()).toBe(0)
    expect(manager.list()[0]).not.toHaveProperty('stuck')
  })

  it('a hook event before the run reported its session id does not count (only stdout does)', async () => {
    const { manager } = setup()
    await manager.start({ cwd: '/p', task: 'a' })
    await vi.advanceTimersByTimeAsync(900)
    manager.noteSessionActivity('s-late')
    await vi.advanceTimersByTimeAsync(100)
    expect(manager.list()[0]!.stuck).toBe(true)
    manager.killAllNow()
  })
})

describe('QA: L3 refusal frees the reserved slot', () => {
  it('refused starts (folder-changed) leave the cap intact for the next two', async () => {
    const children: FakeChild[] = []
    const spawn = fakeSpawn(children)
    const manager = createRunManager({
      cli: { resolve: async () => OK_CLI, invalidate: () => {} },
      spawn,
      kill: () => {},
      groupAlive: () => false
    })
    const refused = await Promise.all([
      manager.start({ cwd: '/p', task: 'a', verifyCwd: () => false }),
      manager.start({ cwd: '/p', task: 'a', verifyCwd: () => false })
    ])
    expect(refused.map((r) => (r.ok ? 'ok' : r.error))).toEqual([
      'folder-changed',
      'folder-changed'
    ])
    expect(spawn).not.toHaveBeenCalled()
    const ok = await Promise.all([
      manager.start({ cwd: '/p', task: 'a', verifyCwd: () => true }),
      manager.start({ cwd: '/p', task: 'a', verifyCwd: () => true })
    ])
    expect(ok.every((r) => r.ok)).toBe(true)
    const third = await manager.start({ cwd: '/p', task: 'a', verifyCwd: () => true })
    expect(third).toMatchObject({ ok: false, error: 'busy' })
    manager.killAllNow()
  })
})

describe('QA: quit with 2 live real runs (AC2)', () => {
  let dir: string
  let manager: RunManager | undefined

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pixel-us004-qa-'))
  })
  afterEach(async () => {
    manager?.killAllNow()
    manager = undefined
    rmSync(dir, { recursive: true, force: true })
  })

  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  it('stopAll ends a TERM-proof leader and a TERM-proof child run, all pids gone, within 2 s', async () => {
    const records = join(dir, 'records')
    mkdirSync(records)
    const make = (scenario: string): RunManager =>
      createRunManager({
        cli: { resolve: async () => OK_CLI, invalidate: () => {} },
        env: { ...process.env, FAKE_CLAUDE_SCENARIO: scenario, FAKE_CLAUDE_RECORD_DIR: records }
      })
    // The fake's scenario comes from the manager env, so the two runs use two managers (the cap is
    // covered elsewhere); quit runs every stopAll in parallel the same way.
    const a = make('ignore-term')
    const b = make('child-ignore-term')
    manager = a
    const ra = await a.start({ cwd: dir, task: 'one' })
    const rb = await b.start({ cwd: dir, task: 'two' })
    expect(ra.ok && rb.ok).toBe(true)
    await vi.waitFor(
      () => {
        const files = readdirSync(records)
        expect(files.length).toBe(2)
        const parsed = files.map((f) => JSON.parse(readFileSync(join(records, f), 'utf8')))
        expect(parsed.some((p) => typeof p.childPid === 'number')).toBe(true)
      },
      { timeout: 5_000 }
    )
    const pids = readdirSync(records).flatMap((f) => {
      const p = JSON.parse(readFileSync(join(records, f), 'utf8')) as {
        pid: number
        childPid?: number
      }
      return [p.pid, ...(p.childPid ? [p.childPid] : [])]
    })
    expect(pids.length).toBe(3)
    await new Promise((resolve) => setTimeout(resolve, 300)) // TERM handlers installed
    const started = Date.now()
    await Promise.all([a.stopAll(), b.stopAll()])
    expect(Date.now() - started).toBeLessThan(2_100)
    expect(a.list()[0]!.status).toBe('stopped')
    expect(b.list()[0]!.status).toBe('stopped')
    await vi.waitFor(() => expect(pids.filter(alive)).toEqual([]), { timeout: 2_000 })
    b.killAllNow()
    expect(existsSync(records)).toBe(true)
  })
})

describe('QA: a descendant holds the pipes after the leader exits (real processes, AC1)', () => {
  let dir: string
  let manager: RunManager | undefined

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pixel-us004-qa-pipes-'))
  })
  afterEach(async () => {
    manager?.killAllNow()
    manager = undefined
    rmSync(dir, { recursive: true, force: true })
  })

  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  it('Stop → leader exits on TERM, the pipe-holding TERM-proof child is KILLed; `stopped` < 2 s', async () => {
    const record = join(dir, 'record.json')
    manager = createRunManager({
      cli: { resolve: async () => OK_CLI, invalidate: () => {} },
      env: { ...process.env, FAKE_CLAUDE_SCENARIO: 'child-holds-pipes', FAKE_CLAUDE_RECORD: record }
    })
    const result = await manager.start({ cwd: dir, task: 'hold the pipes' })
    const runId = (result as { runId: string }).runId
    await vi.waitFor(() => expect(manager!.list()[0]?.status).toBe('running'), { timeout: 5_000 })
    await vi.waitFor(() => expect(existsSync(record)).toBe(true), { timeout: 5_000 })
    const seen = JSON.parse(readFileSync(record, 'utf8')) as { pid: number; childPid: number }
    await new Promise((resolve) => setTimeout(resolve, 300))
    const started = Date.now()
    expect(manager.stop(runId)).toBe(true)
    // The leader is gone quickly (it exits on TERM) while the child still holds the pipes.
    await vi.waitFor(() => expect(alive(seen.pid)).toBe(false), { timeout: 1_000, interval: 10 })
    expect(alive(seen.childPid)).toBe(true)
    await vi.waitFor(() => expect(manager!.list()[0]?.status).toBe('stopped'), {
      timeout: 2_000,
      interval: 10
    })
    const stoppedAfter = Date.now() - started
    expect(stoppedAfter).toBeLessThan(2_000)
    await vi.waitFor(() => expect(alive(seen.childPid)).toBe(false), { timeout: 2_000 })
    expect(Date.now() - started).toBeLessThan(2_500)
  })

  it('quit (stopAll) with the same shape resolves within the grace window and leaves no process', async () => {
    const record = join(dir, 'record.json')
    manager = createRunManager({
      cli: { resolve: async () => OK_CLI, invalidate: () => {} },
      env: { ...process.env, FAKE_CLAUDE_SCENARIO: 'child-holds-pipes', FAKE_CLAUDE_RECORD: record }
    })
    await manager.start({ cwd: dir, task: 'hold the pipes' })
    await vi.waitFor(() => expect(manager!.list()[0]?.status).toBe('running'), { timeout: 5_000 })
    await vi.waitFor(() => expect(existsSync(record)).toBe(true), { timeout: 5_000 })
    const seen = JSON.parse(readFileSync(record, 'utf8')) as { pid: number; childPid: number }
    await new Promise((resolve) => setTimeout(resolve, 300))
    const started = Date.now()
    await manager.stopAll()
    expect(Date.now() - started).toBeLessThan(2_100)
    expect(manager.list()[0]!.status).toBe('stopped')
    await vi.waitFor(() => expect([seen.pid, seen.childPid].filter(alive)).toEqual([]), {
      timeout: 2_000
    })
  })
})

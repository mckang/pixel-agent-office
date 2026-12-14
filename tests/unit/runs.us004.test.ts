// command-center US-004 (stop and supervise), main side and panel model:
// - AC1: Stop → TERM to the group, KILL at 1.5 s even after the leader exited, `stopped` within
//   2 s; idempotent; unknown / ended runs are no-ops; `runs:stop` checks the run id shape; the
//   approvals hook point (`onStop`) runs once per stop.
// - AC3: idle watchdog → `stuck` after the limit without stdout output or a hook event of the
//   run's session; any output / event clears it; never kills; no timer while no live run.
// - AC4: the panel's cap message matches main's refusal.
// - Security CC-US001-L3: `verifyCwd` runs synchronously right before spawn, after the async CLI
//   check; false / throw refuses with `folder-changed`, nothing spawned.
// Real processes run the fake CLI (tests/fixtures/fake-claude.mjs); no model is ever called.
import { type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TEST_RUN_IDLE_ENV, testRunIdleMsFor } from '../../src/main/demo/gate'
import type { CliCheck } from '../../src/main/runs/cli'
import {
  createRunManager,
  handleStartRequest,
  handleStopRequest,
  RUN_IDLE_LIMIT_MS,
  RUN_KILL_GRACE_MS,
  RUN_MESSAGES,
  STOP_CLOSE_WAIT_MS,
  type RunManager,
  type SpawnFn
} from '../../src/main/runs/manager'
import { toSnapshot } from '../../src/main/state/snapshot'
import { CAP_MESSAGE, runGate, runRows, STUCK_HINT } from '../../src/renderer/ui/commandModel'
import { RUN_IDLE_LIMIT_MINUTES, type RunView } from '../../src/shared/types'

const FAKE_CLAUDE = join(import.meta.dirname, '..', 'fixtures', 'fake-claude.mjs')
const OK_CLI: CliCheck = { ok: true, path: FAKE_CLAUDE, version: '2.1.339' }
const SESSION = 'sess-us004'

const stubCli = (
  result: CliCheck = OK_CLI
): { resolve: () => Promise<CliCheck>; invalidate: () => void } => ({
  resolve: vi.fn(async () => result),
  invalidate: vi.fn<() => void>()
})

class FakeChild extends EventEmitter {
  pid = 4242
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

/** setTimeout / clearTimeout that count the handles still pending. */
function trackedTimers(): {
  timers: {
    setTimeout: (cb: () => void, ms: number) => unknown
    clearTimeout: (h: unknown) => void
  }
  pending: () => number
  delays: number[]
} {
  const live = new Set<unknown>()
  const delays: number[] = []
  return {
    delays,
    pending: () => live.size,
    timers: {
      setTimeout: (cb, ms) => {
        delays.push(ms)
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

describe('stop (AC1) with a fake child', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('is idempotent, calls the approvals hook once, and is a no-op for unknown / ended runs', async () => {
    const children: FakeChild[] = []
    const signals: string[] = []
    const onStop = vi.fn()
    const manager = createRunManager({
      cli: stubCli(),
      spawn: fakeSpawn(children),
      kill: (_child, signal) => signals.push(signal),
      groupAlive: () => false,
      onStop
    })
    const result = await manager.start({ cwd: '/p', task: 'a' })
    const runId = (result as { runId: string }).runId
    await Promise.resolve()
    expect(manager.stop(runId)).toBe(true)
    expect(manager.stop(runId)).toBe(true)
    expect(signals).toEqual(['SIGTERM'])
    expect(onStop).toHaveBeenCalledTimes(1)
    expect(onStop).toHaveBeenCalledWith(runId)
    children[0]!.emit('exit', null, 'SIGTERM')
    children[0]!.emit('close', null, 'SIGTERM')
    expect(manager.list()[0]).toMatchObject({ status: 'stopped', summary: 'Stopped.' })
    // Ended / unknown: nothing happens.
    expect(manager.stop(runId)).toBe(false)
    expect(manager.stop('nope')).toBe(false)
    expect(onStop).toHaveBeenCalledTimes(1)
    expect(signals).toEqual(['SIGTERM'])
    manager.killAllNow()
  })

  it('a throwing approvals hook never blocks the stop', async () => {
    const children: FakeChild[] = []
    const signals: string[] = []
    const manager = createRunManager({
      cli: stubCli(),
      spawn: fakeSpawn(children),
      kill: (_child, signal) => signals.push(signal),
      onStop: () => {
        throw new Error('boom')
      }
    })
    const result = await manager.start({ cwd: '/p', task: 'a' })
    expect(manager.stop((result as { runId: string }).runId)).toBe(true)
    expect(signals).toEqual(['SIGTERM'])
    manager.killAllNow()
  })

  it('leader exits on TERM, a descendant holds the pipes → `stopped` within 2 s, KILL at 1.5 s', async () => {
    vi.useFakeTimers()
    const children: FakeChild[] = []
    const signals: string[] = []
    const manager = createRunManager({
      cli: stubCli(),
      spawn: fakeSpawn(children),
      kill: (_child, signal) => signals.push(signal),
      groupAlive: () => false
    })
    const result = await manager.start({ cwd: '/p', task: 'a' })
    await Promise.resolve()
    manager.stop((result as { runId: string }).runId)
    children[0]!.emit('exit', null, 'SIGTERM') // no `close`: the pipes stay open
    await vi.advanceTimersByTimeAsync(STOP_CLOSE_WAIT_MS - 1)
    expect(manager.list()[0]!.status).toBe('running')
    await vi.advanceTimersByTimeAsync(1)
    expect(manager.list()[0]!.status).toBe('stopped')
    expect(STOP_CLOSE_WAIT_MS).toBeLessThan(2_000)
    await vi.advanceTimersByTimeAsync(RUN_KILL_GRACE_MS)
    expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
  })

  it('Stop after the leader already exited (pipes held) shortens the wait too', async () => {
    vi.useFakeTimers()
    const children: FakeChild[] = []
    const manager = createRunManager({
      cli: stubCli(),
      spawn: fakeSpawn(children),
      kill: () => {},
      groupAlive: () => false
    })
    const result = await manager.start({ cwd: '/p', task: 'a' })
    await Promise.resolve()
    children[0]!.emit('exit', 0, null)
    await vi.advanceTimersByTimeAsync(500)
    expect(manager.stop((result as { runId: string }).runId)).toBe(true)
    await vi.advanceTimersByTimeAsync(STOP_CLOSE_WAIT_MS)
    expect(manager.list()[0]!.status).toBe('stopped')
  })
})

describe('stop (AC1) with real processes', () => {
  let dir: string
  let record: string
  let managers: RunManager[]

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pixel-us004-'))
    record = join(dir, 'record.json')
    managers = []
  })
  afterEach(async () => {
    for (const manager of managers) {
      manager.killAllNow()
      await manager.stopAll()
    }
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

  async function readRecord(): Promise<{ pid: number; childPid?: number }> {
    await vi.waitFor(() => expect(existsSync(record)).toBe(true), { timeout: 5_000 })
    await vi.waitFor(() => JSON.parse(readFileSync(record, 'utf8')), { timeout: 2_000 })
    return JSON.parse(readFileSync(record, 'utf8'))
  }

  for (const scenario of ['hang-child', 'ignore-term', 'child-ignore-term']) {
    it(`${scenario}: the run and its group end, status stopped within 2 s`, async () => {
      const manager = createRunManager({
        cli: stubCli(),
        env: { ...process.env, FAKE_CLAUDE_SCENARIO: scenario, FAKE_CLAUDE_RECORD: record }
      })
      managers.push(manager)
      const result = await manager.start({ cwd: dir, task: 'stop me' })
      const runId = (result as { runId: string }).runId
      const seen = await readRecord()
      await vi.waitFor(() => expect(manager.list()[0]?.status).toBe('running'))
      // Let a TERM-proof process install its handler.
      await new Promise((resolve) => setTimeout(resolve, 300))
      const started = Date.now()
      expect(manager.stop(runId)).toBe(true)
      await vi.waitFor(() => expect(manager.list()[0]?.status).toBe('stopped'), {
        timeout: 2_000,
        interval: 20
      })
      expect(Date.now() - started).toBeLessThan(2_000)
      const pids = [seen.pid, ...(seen.childPid ? [seen.childPid] : [])]
      await vi.waitFor(() => expect(pids.filter(alive)).toEqual([]), { timeout: 2_000 })
    })
  }
})

describe('runs:stop IPC (handleStopRequest)', () => {
  it('passes a well-formed id to stop and maps the result', () => {
    const stop = vi.fn((id: string) => id === 'aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb')
    expect(
      handleStopRequest({ runId: 'aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb' }, { manager: { stop } })
    ).toEqual({ ok: true })
    expect(handleStopRequest({ runId: 'r1' }, { manager: { stop } })).toEqual({ ok: false })
    expect(stop).toHaveBeenCalledTimes(2)
  })

  it('refuses malformed requests without calling stop', () => {
    const stop = vi.fn(() => true)
    for (const raw of [
      undefined,
      null,
      'r1',
      7,
      [],
      {},
      { runId: '' },
      { runId: 7 },
      { runId: 'x'.repeat(65) },
      { runId: '../etc' },
      { runId: 'a b' },
      { runId: 'a\u0000' },
      { runId: '__proto__' }
    ]) {
      expect(handleStopRequest(raw, { manager: { stop } })).toEqual({ ok: false })
    }
    expect(stop).not.toHaveBeenCalled()
  })
})

describe('idle watchdog (AC3)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  async function setup(idleLimitMs = 1_000): Promise<{
    manager: RunManager
    children: FakeChild[]
    signals: string[]
    tracked: ReturnType<typeof trackedTimers>
    changes: ReturnType<typeof vi.fn>
  }> {
    // setImmediate stays real: stream `data` events are flushed with it.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const children: FakeChild[] = []
    const signals: string[] = []
    const tracked = trackedTimers()
    const changes = vi.fn()
    let n = 0
    const manager = createRunManager({
      cli: stubCli(),
      spawn: fakeSpawn(children),
      kill: (_child, signal) => signals.push(signal),
      groupAlive: () => false,
      timers: tracked.timers,
      now: () => Date.now(),
      newRunId: () => `r${++n}`,
      idleLimitMs
    })
    manager.onChange(changes)
    return { manager, children, signals, tracked, changes }
  }

  it('defaults to 30 min', () => {
    expect(RUN_IDLE_LIMIT_MS).toBe(30 * 60_000)
    expect(RUN_IDLE_LIMIT_MINUTES).toBe(30)
  })

  it('no timer at all while no run is live', async () => {
    const { manager, children, tracked } = await setup()
    expect(tracked.pending()).toBe(0)
    await manager.start({ cwd: '/p', task: 'a' })
    expect(tracked.pending()).toBe(1)
    children[0]!.emit('exit', 0, null)
    children[0]!.emit('close', 0, null)
    expect(manager.list()[0]!.status).toBe('done')
    expect(tracked.pending()).toBe(0)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(tracked.pending()).toBe(0)
  })

  it('flags stuck after the limit without output; never kills; output clears it', async () => {
    const { manager, children, signals, tracked, changes } = await setup()
    await manager.start({ cwd: '/p', task: 'a' })
    await vi.advanceTimersByTimeAsync(999)
    expect(manager.list()[0]).not.toHaveProperty('stuck')
    changes.mockClear()
    await vi.advanceTimersByTimeAsync(1)
    expect(manager.list()[0]!.stuck).toBe(true)
    expect(changes).toHaveBeenCalled()
    // Flag only: nothing is signalled, and no timer runs for a stuck-only registry.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(signals).toEqual([])
    expect(manager.list()[0]!.status).toBe('running')
    expect(tracked.pending()).toBe(0)
    // Any stdout output clears it and re-arms the watchdog.
    children[0]!.stdout.write('{"type":"assistant"}\n')
    await flush()
    expect(manager.list()[0]).not.toHaveProperty('stuck')
    expect(tracked.pending()).toBe(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(manager.list()[0]!.stuck).toBe(true)
  })

  it('a hook event for the run session counts as activity; other sessions do not', async () => {
    const { manager, children } = await setup()
    await manager.start({ cwd: '/p', task: 'a' })
    children[0]!.stdout.write(initLine(SESSION))
    await flush()
    await vi.advanceTimersByTimeAsync(600)
    manager.noteSessionActivity(SESSION)
    await vi.advanceTimersByTimeAsync(600)
    expect(manager.list()[0]).not.toHaveProperty('stuck')
    manager.noteSessionActivity('other-session')
    await vi.advanceTimersByTimeAsync(400)
    expect(manager.list()[0]!.stuck).toBe(true)
    manager.noteSessionActivity(SESSION)
    expect(manager.list()[0]).not.toHaveProperty('stuck')
  })

  it('output keeps a busy run from ever being flagged; the timer is not re-armed per chunk', async () => {
    const { manager, children, tracked } = await setup()
    await manager.start({ cwd: '/p', task: 'a' })
    const before = tracked.delays.length
    for (let i = 0; i < 20; i++) {
      children[0]!.stdout.write('x\n')
      await flush()
      await vi.advanceTimersByTimeAsync(200)
    }
    expect(manager.list()[0]).not.toHaveProperty('stuck')
    // One re-arm per deadline at most, not one per chunk.
    expect(tracked.delays.length - before).toBeLessThanOrEqual(5)
  })

  it('two runs: each is judged on its own activity', async () => {
    const { manager, children } = await setup()
    await manager.start({ cwd: '/p', task: 'a' })
    await vi.advanceTimersByTimeAsync(500)
    await manager.start({ cwd: '/p', task: 'b' })
    await vi.advanceTimersByTimeAsync(500)
    expect(manager.list().map((run) => run.stuck ?? false)).toEqual([true, false])
    children[0]!.stdout.write('x\n')
    await flush()
    await vi.advanceTimersByTimeAsync(500)
    expect(manager.list().map((run) => run.stuck ?? false)).toEqual([false, true])
  })

  it('an ended run is never stuck, and a stopped stuck run loses the flag', async () => {
    const { manager, children } = await setup()
    await manager.start({ cwd: '/p', task: 'a' })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(manager.list()[0]!.stuck).toBe(true)
    manager.stop('r1')
    children[0]!.emit('exit', null, 'SIGTERM')
    children[0]!.emit('close', null, 'SIGTERM')
    expect(manager.list()[0]).toMatchObject({ status: 'stopped' })
    expect(manager.list()[0]).not.toHaveProperty('stuck')
    manager.noteSessionActivity(SESSION)
    expect(manager.list()[0]).not.toHaveProperty('stuck')
  })

  it('the snapshot carries stuck (and nothing for a run without it)', () => {
    const base: RunView = { id: 'r1', projectName: 'p', status: 'running', startedAt: 1 }
    const snapshot = toSnapshot({ sessions: {}, updatedAt: 1 }, () => false, undefined, {
      list: () => [
        { ...base, stuck: true },
        { ...base, id: 'r2' }
      ],
      isAppRun: () => false
    })
    expect(snapshot.runs).toEqual([
      { ...base, stuck: true },
      { ...base, id: 'r2' }
    ])
  })

  it('the E2E idle override applies only unpackaged with the scene probe, within bounds', () => {
    const env = { [TEST_RUN_IDLE_ENV]: '1500' }
    expect(testRunIdleMsFor(env, false, { scene: true })).toBe(1_500)
    expect(testRunIdleMsFor(env, true, { scene: true })).toBeUndefined()
    expect(testRunIdleMsFor(env, false, { scene: false })).toBeUndefined()
    for (const raw of ['', '50', '99', 'abc', '1e4', '-500', '3600001', ' 1000x']) {
      expect(testRunIdleMsFor({ [TEST_RUN_IDLE_ENV]: raw }, false, { scene: true }), raw).toBe(
        undefined
      )
    }
    expect(testRunIdleMsFor({ [TEST_RUN_IDLE_ENV]: '100' }, false, { scene: true })).toBe(100)
  })
})

describe('pre-spawn folder re-check (security CC-US001-L3)', () => {
  it('runs after the async CLI check, right before spawn; false refuses with folder-changed', async () => {
    const order: string[] = []
    const cli = {
      resolve: vi.fn(async () => {
        order.push('cli')
        return OK_CLI
      }),
      invalidate: vi.fn()
    }
    const children: FakeChild[] = []
    const spawn = fakeSpawn(children)
    const manager = createRunManager({
      cli,
      spawn: (...args) => {
        order.push('spawn')
        return spawn(...args)
      }
    })
    const verifyCwd = vi.fn(() => {
      order.push('verify')
      return false
    })
    expect(await manager.start({ cwd: '/p', task: 'a', verifyCwd })).toEqual({
      ok: false,
      error: 'folder-changed',
      message: RUN_MESSAGES['folder-changed']
    })
    expect(order).toEqual(['cli', 'verify'])
    expect(children).toHaveLength(0)
    expect(manager.list()).toEqual([])

    order.length = 0
    verifyCwd.mockImplementation(() => {
      order.push('verify')
      return true
    })
    expect((await manager.start({ cwd: '/p', task: 'a', verifyCwd })).ok).toBe(true)
    expect(order).toEqual(['cli', 'verify', 'spawn'])
    manager.killAllNow()
  })

  it('a throwing re-check fails closed', async () => {
    const children: FakeChild[] = []
    const manager = createRunManager({ cli: stubCli(), spawn: fakeSpawn(children) })
    const result = await manager.start({
      cwd: '/p',
      task: 'a',
      verifyCwd: () => {
        throw new Error('EIO')
      }
    })
    expect(result).toMatchObject({ ok: false, error: 'folder-changed' })
    expect(children).toHaveLength(0)
  })

  it('runs:start passes the resolver re-check; a resolution without one never starts', async () => {
    const start = vi.fn(async () => ({ ok: true as const, runId: 'r1' }))
    const recheck = vi.fn(() => true)
    await handleStartRequest(
      { projectKey: 'f1', task: 'go' },
      {
        projects: { resolve: async () => ({ ok: true, path: '/real', trusted: true, recheck }) },
        manager: { start }
      }
    )
    expect(start).toHaveBeenCalledWith({ cwd: '/real', task: 'go', verifyCwd: recheck })
    start.mockClear()
    const result = await handleStartRequest(
      { projectKey: 'f1', task: 'go' },
      {
        projects: {
          resolve: async () =>
            ({ ok: true, path: '/real', trusted: true }) as unknown as {
              ok: true
              path: string
              trusted: boolean
              recheck: () => boolean
            }
        },
        manager: { start }
      }
    )
    expect(result).toMatchObject({ ok: false, error: 'invalid-project' })
    expect(start).not.toHaveBeenCalled()
  })
})

describe('panel model (AC1, AC3, AC4)', () => {
  const run = (id: string, status: RunView['status'], extra: Partial<RunView> = {}): RunView => ({
    id,
    projectName: 'alpha',
    status,
    startedAt: 0,
    ...extra
  })

  it('Stop only on live runs; stopped reads `stopped`', () => {
    const rows = runRows([
      run('r1', 'stopped', { endedAt: 1_000, summary: 'Stopped.' }),
      run('r2', 'starting'),
      run('r3', 'running'),
      run('r4', 'done', { endedAt: 1 }),
      run('r5', 'failed', { endedAt: 1 })
    ])
    expect(rows.map((r) => [r.id, r.canStop ?? false])).toEqual([
      ['r5', false],
      ['r4', false],
      ['r3', true],
      ['r2', true],
      ['r1', false]
    ])
    expect(rows.at(-1)!.statusText).toBe('stopped')
  })

  it('the stuck hint shows for a live stuck run only', () => {
    const rows = runRows([
      run('r1', 'running', { stuck: true }),
      run('r2', 'running'),
      run('r3', 'stopped', { stuck: true })
    ])
    expect(rows.map((r) => r.stuck ?? false)).toEqual([false, false, true])
    expect(STUCK_HINT).toBe('No output for 30 min — Stop?')
  })

  it('the cap message says "2 runs at most", like main', () => {
    const gate = runGate({
      task: 'go',
      projectKey: 'f1',
      projects: [{ key: 'f1', name: '~/p' }],
      runs: [run('a', 'running'), run('b', 'running')]
    })
    expect(gate).toEqual({ enabled: false, message: CAP_MESSAGE })
    expect(CAP_MESSAGE).toBe(RUN_MESSAGES.busy)
    expect(CAP_MESSAGE).toMatch(/^2 runs at most/)
  })
})

// command-center US-001 (AC1, AC3–AC6) and the ADR-010 run rules: argv (no shell, task after
// `--`, never a bypass flag), env (+PIXEL_OFFICE_RUN_ID only), process group, stream-json
// parsing, lifecycle, summary sanitising, the 2-run cap, TERM→KILL and path/task-free logs.
// Real processes run the fake CLI (tests/fixtures/fake-claude.mjs); no model is ever called.
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CliCheck } from '../../src/main/runs/cli'
import { createLogger, type LogSink } from '../../src/main/logger'
import { RUN_SECRET_ENV } from '../../src/main/runs/settings'
import {
  buildRunArgs,
  buildRunEnv,
  createLineSplitter,
  createRunManager,
  ENDED_RUNS_KEPT,
  handleStartRequest,
  handleTrustRequest,
  LINGER_PROBE_MS,
  LINGERING_GROUPS_MAX,
  parseStreamLine,
  RUN_ID_ENV,
  RUN_MESSAGES,
  sanitizeSummary,
  validateTask,
  type RunManager,
  type RunManagerOptions,
  type SpawnFn
} from '../../src/main/runs/manager'
import { toSnapshot } from '../../src/main/state/snapshot'
import {
  MAX_CONCURRENT_RUNS,
  PROJECT_TRUST_WARNING,
  RUN_SUMMARY_MAX_CHARS,
  RUN_TASK_MAX_CHARS,
  type OfficeState,
  type RunView
} from '../../src/shared/types'

const FAKE_CLAUDE = join(import.meta.dirname, '..', 'fixtures', 'fake-claude.mjs')
const SESSION = '11111111-2222-4333-8444-555555555555'
const OK_CLI: CliCheck = { ok: true, path: FAKE_CLAUDE, version: '2.1.339' }

const FORBIDDEN_FLAGS = [
  '--dangerously-skip-permissions',
  '--allow-dangerously-skip-permissions',
  '--permission-mode',
  '--allowedTools',
  '--allowed-tools',
  '--permission-prompt-tool',
  '--bare',
  'bypassPermissions',
  'acceptEdits',
  'auto',
  'dontAsk'
]

function stubCli(result: CliCheck = OK_CLI): {
  resolve: ReturnType<typeof vi.fn<() => Promise<CliCheck>>>
  invalidate: ReturnType<typeof vi.fn<() => void>>
} {
  return { resolve: vi.fn(async () => result), invalidate: vi.fn<() => void>() }
}

function logCapture(): { logger: ReturnType<typeof createLogger>; lines: string[] } {
  const lines: string[] = []
  const sink: LogSink = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
  return {
    lines,
    logger: createLogger({
      scope: 'runs',
      sink,
      file: { write: (line) => lines.push(line), path: '/dev/null', enabled: true, close: () => {} }
    })
  }
}

/** Resolves once `predicate(list)` holds (checked on every change), or rejects after `ms`. */
function waitFor(
  manager: RunManager,
  predicate: (runs: RunView[]) => boolean,
  ms = 5_000
): Promise<RunView[]> {
  return new Promise<RunView[]>((resolve, reject) => {
    const check = (): boolean => {
      const list = manager.list()
      if (!predicate(list)) return false
      off()
      clearTimeout(timer)
      resolve(list)
      return true
    }
    const off = manager.onChange(() => void check())
    const timer = setTimeout(() => {
      off()
      reject(new Error(`timed out; runs: ${JSON.stringify(manager.list())}`))
    }, ms)
    check()
  })
}

const ended = (id: string) => (runs: RunView[]) =>
  runs.some((run) => run.id === id && !['starting', 'running'].includes(run.status))

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('buildRunArgs / buildRunEnv', () => {
  it('is `-p … stream-json --verbose -- <task>` with the task as one element', () => {
    const task = `fix "it"; rm -rf ~ $(whoami) \`id\` && echo done\nnext line`
    expect(buildRunArgs(task)).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--',
      task
    ])
  })

  it('never passes a bypass, accept-edits or allow-all flag', () => {
    for (const task of ['hello', '--dangerously-skip-permissions', '--permission-mode bypass']) {
      const args = buildRunArgs(task)
      const flags = args.slice(0, args.indexOf('--'))
      for (const forbidden of FORBIDDEN_FLAGS) expect(flags).not.toContain(forbidden)
      expect(flags.join(' ')).not.toMatch(/skip-permissions|bypass|acceptEdits|allow/i)
    }
  })

  it('keeps a task that looks like a flag after `--` (it can never become an option)', () => {
    const args = buildRunArgs('--dangerously-skip-permissions')
    expect(args.indexOf('--')).toBe(args.length - 2)
    expect(args.at(-1)).toBe('--dangerously-skip-permissions')
  })

  it('adds PIXEL_OFFICE_RUN_ID and nothing else to the environment', () => {
    const base = { PATH: '/usr/bin', HOME: '/Users/x', ANTHROPIC_API_KEY: 'kept-as-is' }
    const env = buildRunEnv(base, 'run-1')
    expect(env).toEqual({ ...base, [RUN_ID_ENV]: 'run-1' })
    expect(base).not.toHaveProperty(RUN_ID_ENV)
    expect(RUN_ID_ENV).toBe('PIXEL_OFFICE_RUN_ID')
  })
})

describe('validateTask (AC5)', () => {
  it('refuses empty, blank and non-string tasks', () => {
    for (const task of ['', '   \n\t', undefined, null, 42, {}]) {
      expect(validateTask(task)).toEqual({ ok: false, error: 'invalid-task' })
    }
  })
  it('QA F2: a task holding NUL gets its own message (not "Type a task first.")', () => {
    for (const task of ['a\0b', '\0', '  \0  ', `${'a'.repeat(RUN_TASK_MAX_CHARS + 5)}\0`]) {
      expect(validateTask(task)).toEqual({ ok: false, error: 'task-nul' })
    }
    expect(RUN_MESSAGES['task-nul']).toMatch(/NUL/)
    expect(RUN_MESSAGES['task-nul']).not.toBe(RUN_MESSAGES['invalid-task'])
  })
  it('accepts up to the cap (trimmed) and refuses longer', () => {
    expect(validateTask(`  ${'a'.repeat(RUN_TASK_MAX_CHARS)}  `)).toEqual({
      ok: true,
      task: 'a'.repeat(RUN_TASK_MAX_CHARS)
    })
    expect(validateTask('a'.repeat(RUN_TASK_MAX_CHARS + 1))).toEqual({
      ok: false,
      error: 'task-too-long'
    })
    expect(RUN_TASK_MAX_CHARS).toBe(8_000)
  })
})

describe('sanitizeSummary (AC3)', () => {
  it('strips controls, bidi and zero-width characters but keeps line breaks', () => {
    expect(sanitizeSummary('Done‮ evil​.\r\n\n\n\nNext\x1b[31m line\x07\n\n')).toBe(
      'Done evil.\n\nNext[31m line'
    )
  })
  it('caps at RUN_SUMMARY_MAX_CHARS with an ellipsis, never splitting a surrogate pair', () => {
    const long = sanitizeSummary('x'.repeat(10_000))
    expect(long.length).toBe(RUN_SUMMARY_MAX_CHARS)
    expect(long.endsWith('…')).toBe(true)
    const emoji = sanitizeSummary(`${'a'.repeat(RUN_SUMMARY_MAX_CHARS - 2)}😀😀😀`)
    expect(emoji.length).toBeLessThanOrEqual(RUN_SUMMARY_MAX_CHARS)
    expect(emoji).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/)
    expect(sanitizeSummary('short')).toBe('short')
    expect(sanitizeSummary('\n\n  \n')).toBe('')
  })
})

describe('parseStreamLine', () => {
  it('reads system/init and result messages', () => {
    expect(
      parseStreamLine(JSON.stringify({ type: 'system', subtype: 'init', session_id: SESSION }))
    ).toEqual({ kind: 'init', sessionId: SESSION })
    expect(
      parseStreamLine(JSON.stringify({ type: 'result', is_error: false, result: 'ok' }))
    ).toEqual({ kind: 'result', text: 'ok', isError: false })
    expect(
      parseStreamLine(
        JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true })
      )
    ).toEqual({ kind: 'result', isError: true })
  })
  it('cleans the session id like the ingest schema does', () => {
    expect(
      parseStreamLine(
        JSON.stringify({ type: 'system', subtype: 'init', session_id: `a‮b${'c'.repeat(300)}` })
      )
    ).toEqual({ kind: 'init', sessionId: `ab${'c'.repeat(126)}` })
  })
  it('a valid message it does not use is `other` (INT-4 M3: not counted as skipped)', () => {
    for (const message of [
      { type: 'assistant', message: {} },
      { type: 'user', message: {} },
      { type: 'system', subtype: 'hook_started' },
      {}
    ]) {
      expect(parseStreamLine(JSON.stringify(message))).toEqual({ kind: 'other' })
    }
  })
  it('a line that is not a stream-json object (or an init without a session id) is undefined', () => {
    for (const line of [
      '',
      'not json',
      '[1,2]',
      'null',
      '"result"',
      JSON.stringify({ type: 'system', subtype: 'init' }),
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 7 }),
      JSON.stringify({ type: 'system', subtype: 'init', session_id: '​' })
    ]) {
      expect(parseStreamLine(line)).toBeUndefined()
    }
  })
})

describe('createLineSplitter', () => {
  it('joins partial lines, splits several per chunk and flushes the tail', () => {
    const lines: string[] = []
    const splitter = createLineSplitter(
      100,
      (line) => lines.push(line),
      () => lines.push('SKIP')
    )
    splitter.push('ab')
    splitter.push('c\nde\nf')
    splitter.push('g\n\n')
    splitter.push('tail')
    splitter.end()
    expect(lines).toEqual(['abc', 'de', 'fg', '', 'tail'])
  })
  it('drops an over-long line without buffering it, then resumes', () => {
    const lines: string[] = []
    const splitter = createLineSplitter(
      5,
      (line) => lines.push(line),
      () => lines.push('SKIP')
    )
    splitter.push('123')
    splitter.push('456789')
    splitter.push('0000000000')
    splitter.push('00\nok\n1234567\nend')
    splitter.end()
    expect(lines).toEqual(['SKIP', 'ok', 'SKIP', 'end'])
  })
})

describe('run manager with the fake CLI (real processes)', () => {
  let dir: string
  let record: string
  let managers: RunManager[]

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pixel-run-'))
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

  function make(
    scenario: string,
    extra: Partial<RunManagerOptions> = {},
    env: NodeJS.ProcessEnv = {}
  ): RunManager {
    const manager = createRunManager({
      cli: stubCli(),
      env: { ...process.env, FAKE_CLAUDE_SCENARIO: scenario, FAKE_CLAUDE_RECORD: record, ...env },
      ...extra
    })
    managers.push(manager)
    return manager
  }

  it('AC1/AC3: spawns -p in the folder, goes running → done with the result summary', async () => {
    const spawnSpy = vi.fn<SpawnFn>((file, args, options) => nodeSpawn(file, args, options))
    const manager = make('success', { spawn: spawnSpy }, { FAKE_CLAUDE_RESULT: 'All‮ done.' })
    const statuses: string[] = []
    manager.onChange(() => statuses.push(manager.list()[0]?.status ?? '-'))
    const task = '--dangerously-skip-permissions please; echo $HOME'
    const result = await manager.start({ cwd: dir, task })
    expect(result.ok).toBe(true)
    const runId = (result as { runId: string }).runId
    expect(manager.list()[0]).toMatchObject({ id: runId, status: 'starting' })
    const [run] = await waitFor(manager, ended(runId))
    expect(run).toMatchObject({ status: 'done', exitCode: 0, summary: 'All done.' })
    expect(run.endedAt).toBeGreaterThanOrEqual(run.startedAt)
    expect(statuses).toContain('running')
    expect(manager.isAppRun(SESSION)).toBe(true)
    expect(manager.isAppRun('other')).toBe(false)
    // US-003 T2: the run's session id rides in its view (the approval card's character).
    expect(run.sessionId).toBe(SESSION)

    // What the process actually got: argv, folder, run id, the prompt intact after `--`.
    const seen = JSON.parse(readFileSync(record, 'utf8'))
    expect(seen.argv).toEqual(buildRunArgs(task))
    expect(seen.prompt).toBe(task)
    expect(seen.runId).toBe(runId)
    expect(seen.cwd).toBe(realpathSync(dir))

    const [file, args, options] = spawnSpy.mock.calls[0] as [string, string[], SpawnOptions]
    expect(file).toBe(FAKE_CLAUDE)
    expect(args).toEqual(buildRunArgs(task))
    expect(options).toMatchObject({
      cwd: dir,
      detached: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    // The base env (the app's own) plus the run id and (US-003) the run secret: nothing else is
    // added or changed.
    const { [RUN_ID_ENV]: addedId, [RUN_SECRET_ENV]: addedSecret, ...rest } = options.env!
    expect(addedId).toBe(runId)
    expect(addedSecret).toMatch(/^[0-9a-f]{64}$/)
    expect(rest).toEqual({
      ...process.env,
      FAKE_CLAUDE_SCENARIO: 'success',
      FAKE_CLAUDE_RECORD: record,
      FAKE_CLAUDE_RESULT: 'All\u202e done.'
    })
  })

  it('AC3: a non-zero exit is failed with the exit code and a fixed summary', async () => {
    const manager = make('fail')
    const result = await manager.start({ cwd: dir, task: 't' })
    const [run] = await waitFor(manager, ended((result as { runId: string }).runId))
    expect(run).toMatchObject({
      status: 'failed',
      exitCode: 1,
      summary: 'Claude Code exited with code 1.'
    })
  })

  it('AC3: a crash without output is failed with its code', async () => {
    const manager = make('crash', {}, { FAKE_CLAUDE_EXIT_CODE: '3' })
    const result = await manager.start({ cwd: dir, task: 't' })
    const [run] = await waitFor(manager, ended((result as { runId: string }).runId))
    expect(run).toMatchObject({ status: 'failed', exitCode: 3 })
    expect(manager.isAppRun(SESSION)).toBe(false)
  })

  it('a run without init still runs (no office mapping); garbage and split lines are handled', async () => {
    const noInit = make('no-init')
    const a = await noInit.start({ cwd: dir, task: 't' })
    const [runA] = await waitFor(noInit, ended((a as { runId: string }).runId))
    expect(runA).toMatchObject({ status: 'done', summary: 'done without init' })
    expect(noInit.isAppRun(SESSION)).toBe(false)

    const { logger, lines } = logCapture()
    const noisy = make('noisy', { logger })
    const b = await noisy.start({ cwd: dir, task: 't' })
    const [runB] = await waitFor(noisy, ended((b as { runId: string }).runId))
    expect(runB).toMatchObject({ status: 'done', summary: 'ok' })
    expect(noisy.isAppRun(SESSION)).toBe(true)
    expect(lines.some((line) => line.includes('"skipped":2'))).toBe(true)
  })

  it('INT-4 M3: a realistic stream (hooks, assistant, tool_use, user, result) skips nothing', async () => {
    for (const scenario of ['stream', 'success']) {
      const { logger, lines } = logCapture()
      const manager = make(scenario, { logger }, { FAKE_CLAUDE_RESULT: 'fine' })
      const result = await manager.start({ cwd: dir, task: 't' })
      const [run] = await waitFor(manager, ended((result as { runId: string }).runId))
      expect(run).toMatchObject({ status: 'done', summary: 'fine', sessionId: SESSION })
      expect(lines.some((line) => line.includes('run ended'))).toBe(true)
      expect(lines.join('\n')).not.toContain('run stream lines skipped')
    }
  })

  it('done without a result message gets a fixed summary', async () => {
    const manager = make('crash', {}, { FAKE_CLAUDE_EXIT_CODE: '0' })
    const result = await manager.start({ cwd: dir, task: 't' })
    const [run] = await waitFor(manager, ended((result as { runId: string }).runId))
    expect(run).toMatchObject({ status: 'done', exitCode: 0 })
    expect(run.summary).toMatch(/No result summary/)
  })

  it('AC4: CLI not found / unsupported → refused with a message, nothing spawned', async () => {
    for (const [check, error] of [
      [{ ok: false, reason: 'not-found' }, 'cli-not-found'],
      [{ ok: false, reason: 'unsupported', version: '2.0.0' }, 'cli-unsupported']
    ] as const) {
      const spawnSpy = vi.fn<SpawnFn>()
      const manager = createRunManager({ cli: stubCli(check), spawn: spawnSpy })
      const result = await manager.start({ cwd: dir, task: 'hello' })
      expect(result).toEqual({ ok: false, error, message: RUN_MESSAGES[error] })
      expect(spawnSpy).not.toHaveBeenCalled()
      expect(manager.list()).toEqual([])
    }
    expect(RUN_MESSAGES['cli-not-found']).toMatch(/not found/)
    expect(RUN_MESSAGES['cli-unsupported']).toMatch(/not supported/)
  })

  it('AC5: an empty or too-long task is refused before the CLI check', async () => {
    const cli = stubCli()
    const manager = createRunManager({ cli })
    expect(await manager.start({ cwd: dir, task: '  ' })).toMatchObject({ error: 'invalid-task' })
    expect(
      await manager.start({ cwd: dir, task: 'a'.repeat(RUN_TASK_MAX_CHARS + 1) })
    ).toMatchObject({ error: 'task-too-long', message: RUN_MESSAGES['task-too-long'] })
    expect(cli.resolve).not.toHaveBeenCalled()
  })

  it('caps live runs at 2 (the 3rd is refused), then stop ends the process group', async () => {
    const manager = make('hang-child', {}, {})
    const first = await manager.start({ cwd: dir, task: 'one' })
    const firstSeen = await waitForRecord(record)
    rmSync(record)
    const second = await manager.start({ cwd: dir, task: 'two' })
    await waitForRecord(record)
    expect(first.ok && second.ok).toBe(true)
    expect(MAX_CONCURRENT_RUNS).toBe(2)
    expect(await manager.start({ cwd: dir, task: 'three' })).toEqual({
      ok: false,
      error: 'busy',
      message: RUN_MESSAGES.busy
    })
    expect(RUN_MESSAGES.busy).toMatch(/^2 runs at most/)
    expect(manager.liveCount()).toBe(2)
    expect(alive(firstSeen.childPid)).toBe(true)

    const started = Date.now()
    // Stop each (stopAll is quit-only since US-003: afterwards no run starts).
    if (first.ok) manager.stop(first.runId)
    if (second.ok) manager.stop(second.runId)
    await vi.waitFor(
      () => expect(manager.list().map((run) => run.status)).toEqual(['stopped', 'stopped']),
      { timeout: 2_000 }
    )
    expect(Date.now() - started).toBeLessThan(2_000)
    // The grandchild (`sleep`, same process group) is gone too.
    await vi.waitFor(() => expect(alive(firstSeen.childPid)).toBe(false), { timeout: 2_000 })
    expect(alive(firstSeen.pid)).toBe(false)
    // A slot is free again.
    const third = await manager.start({ cwd: dir, task: 'three' })
    expect(third.ok).toBe(true)
  })

  it('stop: SIGTERM first, SIGKILL after the grace period when TERM is ignored', async () => {
    const kill = vi.fn((child: ChildProcess, signal: NodeJS.Signals) => {
      process.kill(-child.pid!, signal)
    })
    const manager = make('ignore-term', { kill, killGraceMs: 300 })
    const result = await manager.start({ cwd: dir, task: 't' })
    const seen = await waitForRecord(record)
    await waitFor(manager, (runs) => runs[0]?.status === 'running')
    const runId = (result as { runId: string }).runId
    expect(manager.stop(runId)).toBe(true)
    expect(manager.stop(runId)).toBe(true) // idempotent while stopping
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(alive(seen.pid)).toBe(true) // TERM ignored
    const [run] = await waitFor(manager, ended(runId), 3_000)
    expect(run.status).toBe('stopped')
    expect(kill.mock.calls.map((call) => call[1])).toEqual(['SIGTERM', 'SIGKILL'])
    expect(manager.stop(runId)).toBe(false)
    expect(manager.stop('unknown')).toBe(false)
  })

  it('a missing CLI path fails the run with a fixed message and re-checks the CLI next time', async () => {
    const cli = stubCli({ ok: true, path: join(dir, 'gone'), version: '2.1.339' })
    const manager = createRunManager({ cli })
    managers.push(manager)
    const result = await manager.start({ cwd: dir, task: 't' })
    expect(result.ok).toBe(true)
    const [run] = await waitFor(manager, ended((result as { runId: string }).runId))
    expect(run).toMatchObject({ status: 'failed', summary: RUN_MESSAGES['spawn-failed'] })
    expect(cli.invalidate).toHaveBeenCalled()
  })

  it('AC6: logs only run id, status, exit code and duration — no task, path or output', async () => {
    const { logger, lines } = logCapture()
    const task = 'SECRET-TASK-TEXT refactor the parser'
    const manager = make('success', { logger }, { FAKE_CLAUDE_RESULT: 'SECRET-RESULT-TEXT' })
    const result = await manager.start({ cwd: dir, task })
    const runId = (result as { runId: string }).runId
    await waitFor(manager, ended(runId))
    const failing = make('fail', { logger })
    const r2 = await failing.start({ cwd: dir, task })
    await waitFor(failing, ended((r2 as { runId: string }).runId))
    await failing.start({ cwd: dir, task: '' })

    const text = lines.join('\n')
    expect(text).toContain('run started')
    expect(text).toContain('run ended')
    expect(text).toContain(runId)
    for (const forbidden of [
      'SECRET-TASK',
      'SECRET-RESULT',
      dir,
      realpathSync(dir),
      FAKE_CLAUDE,
      SESSION
    ]) {
      expect(text).not.toContain(forbidden)
    }
    const endLine = JSON.parse(lines.find((line) => line.includes('run ended'))!)
    expect(Object.keys(endLine.meta).sort()).toEqual(['durationMs', 'exitCode', 'runId', 'status'])
  })
})

describe('run manager with a fake child (timing, races, retention)', () => {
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

  it('reserves the slot during the async CLI check (no cap race)', async () => {
    let release: (value: CliCheck) => void = () => {}
    const cli = {
      resolve: vi.fn(() => new Promise<CliCheck>((resolve) => (release = resolve))),
      invalidate: vi.fn()
    }
    const children: FakeChild[] = []
    const manager = createRunManager({ cli, spawn: fakeSpawn(children), maxConcurrent: 1 })
    const first = manager.start({ cwd: '/p', task: 'a' })
    const second = await manager.start({ cwd: '/p', task: 'b' })
    expect(second).toMatchObject({ ok: false, error: 'busy' })
    release(OK_CLI)
    expect((await first).ok).toBe(true)
    expect(children).toHaveLength(1)
  })

  it('a synchronous spawn throw is refused as spawn-failed and invalidates the CLI cache', async () => {
    const cli = stubCli()
    const manager = createRunManager({
      cli,
      spawn: () => {
        throw Object.assign(new Error('spawn EACCES /secret/path'), { code: 'EACCES' })
      }
    })
    expect(await manager.start({ cwd: '/p', task: 'a' })).toEqual({
      ok: false,
      error: 'spawn-failed',
      message: RUN_MESSAGES['spawn-failed']
    })
    expect(cli.invalidate).toHaveBeenCalled()
    expect(manager.list()).toEqual([])
  })

  it('finalises after exit even if a descendant keeps the pipes open', async () => {
    vi.useFakeTimers()
    try {
      const children: FakeChild[] = []
      const manager = createRunManager({ cli: stubCli(), spawn: fakeSpawn(children) })
      await manager.start({ cwd: '/p/proj', task: 'a' })
      await Promise.resolve()
      children[0].emit('exit', 0, null)
      expect(manager.list()[0].status).toBe('running')
      await vi.advanceTimersByTimeAsync(2_000)
      expect(manager.list()[0]).toMatchObject({ status: 'done', exitCode: 0, projectName: 'proj' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('stop sends TERM, then KILL at 1.5 s; stopAll resolves when the run ends', async () => {
    vi.useFakeTimers()
    try {
      const children: FakeChild[] = []
      const signals: string[] = []
      const manager = createRunManager({
        cli: stubCli(),
        spawn: fakeSpawn(children),
        kill: (_child, signal) => signals.push(signal),
        groupAlive: () => false
      })
      await manager.start({ cwd: '/p', task: 'a' })
      let done = false
      const stopping = manager.stopAll().then(() => (done = true))
      expect(signals).toEqual(['SIGTERM'])
      await vi.advanceTimersByTimeAsync(1_499)
      expect(signals).toEqual(['SIGTERM'])
      await vi.advanceTimersByTimeAsync(1)
      expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
      expect(done).toBe(false)
      children[0].emit('exit', null, 'SIGKILL')
      children[0].emit('close', null, 'SIGKILL')
      await stopping
      expect(manager.list()[0]).toMatchObject({ status: 'stopped', summary: 'Stopped.' })
      expect(manager.list()[0]).not.toHaveProperty('exitCode')
      // killAllNow is a no-op once nothing is live.
      manager.killAllNow()
      expect(signals).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('killAllNow sends SIGKILL to every live run at once', async () => {
    const children: FakeChild[] = []
    const signals: string[] = []
    const manager = createRunManager({
      cli: stubCli(),
      spawn: fakeSpawn(children),
      kill: (_child, signal) => signals.push(signal)
    })
    await manager.start({ cwd: '/p', task: 'a' })
    await manager.start({ cwd: '/p', task: 'b' })
    manager.killAllNow()
    expect(signals).toEqual(['SIGKILL', 'SIGKILL'])
  })

  it(`keeps the last ${ENDED_RUNS_KEPT} ended runs; their sessions stay app runs`, async () => {
    const children: FakeChild[] = []
    let n = 0
    const manager = createRunManager({
      cli: stubCli(),
      spawn: fakeSpawn(children),
      newRunId: () => `r${++n}`
    })
    for (let i = 0; i < ENDED_RUNS_KEPT + 3; i++) {
      await manager.start({ cwd: '/p', task: 'a' })
      const child = children.at(-1)!
      child.stdout.write(
        `${JSON.stringify({ type: 'system', subtype: 'init', session_id: `s${i}` })}\n`
      )
      await new Promise((resolve) => setImmediate(resolve))
      child.emit('exit', 0, null)
      child.emit('close', 0, null)
    }
    const ids = manager.list().map((run) => run.id)
    expect(ids).toHaveLength(ENDED_RUNS_KEPT)
    expect(ids[0]).toBe('r4')
    expect(manager.isAppRun('s0')).toBe(false)
    expect(manager.isAppRun(`s${ENDED_RUNS_KEPT + 2}`)).toBe(true)
  })

  it('list() returns copies (callers cannot mutate the registry)', async () => {
    const manager = createRunManager({ cli: stubCli(), spawn: fakeSpawn([]) })
    await manager.start({ cwd: '/p', task: 'a' })
    manager.list()[0].status = 'done'
    expect(manager.list()[0].status).not.toBe('done')
  })
})

describe('process groups outliving the leader (security CC-US001-L1 / QA F1)', () => {
  class FakeChild extends EventEmitter {
    pid = 4242
    stdout = new PassThrough()
    stderr = new PassThrough()
    kill = vi.fn(() => true)
  }
  const fakeSpawn =
    (children: FakeChild[]): SpawnFn =>
    () => {
      const child = new FakeChild()
      children.push(child)
      queueMicrotask(() => child.emit('spawn'))
      return child as unknown as ChildProcess
    }

  it('stop: SIGKILL goes to the group at the deadline even though the leader exited on TERM', async () => {
    vi.useFakeTimers()
    try {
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
      // The leader dies on TERM straight away and the run ends.
      children[0].emit('exit', null, 'SIGTERM')
      children[0].emit('close', null, 'SIGTERM')
      expect(manager.list()[0].status).toBe('stopped')
      expect(signals).toEqual(['SIGTERM'])
      // The quit path before the deadline: the pending KILL goes out now.
      manager.killAllNow()
      expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
      await vi.advanceTimersByTimeAsync(1_500)
      expect(signals).toEqual(['SIGTERM', 'SIGKILL', 'SIGKILL'])
      // Nothing pending any more.
      manager.killAllNow()
      expect(signals).toHaveLength(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a group left by an ended run is tracked, TERMed by stopAll, KILLed by killAllNow, then dropped when gone', async () => {
    vi.useFakeTimers()
    try {
      const children: FakeChild[] = []
      const signals: string[] = []
      let groupUp = true
      const probed: number[] = []
      const manager = createRunManager({
        cli: stubCli(),
        spawn: fakeSpawn(children),
        kill: (_child, signal) => signals.push(signal),
        groupAlive: (pgid) => {
          probed.push(pgid)
          return groupUp
        }
      })
      await manager.start({ cwd: '/p', task: 'a' })
      await Promise.resolve()
      children[0].emit('exit', 0, null)
      children[0].emit('close', 0, null)
      expect(manager.list()[0].status).toBe('done')
      expect(probed).toEqual([4242])
      await manager.stopAll()
      expect(signals).toEqual(['SIGTERM'])
      manager.killAllNow()
      expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
      // The probe follows it until it is gone; after that it is never signalled again.
      await vi.advanceTimersByTimeAsync(LINGER_PROBE_MS)
      expect(probed).toHaveLength(2)
      groupUp = false
      await vi.advanceTimersByTimeAsync(LINGER_PROBE_MS)
      expect(probed).toHaveLength(3)
      await vi.advanceTimersByTimeAsync(LINGER_PROBE_MS * 3)
      expect(probed).toHaveLength(3)
      await manager.stopAll()
      manager.killAllNow()
      expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('a run whose group is gone at the end is not tracked; a spawn failure never is', async () => {
    const children: FakeChild[] = []
    const signals: string[] = []
    const manager = createRunManager({
      cli: stubCli(),
      spawn: fakeSpawn(children),
      kill: (_child, signal) => signals.push(signal),
      groupAlive: () => false
    })
    await manager.start({ cwd: '/p', task: 'a' })
    await Promise.resolve()
    children[0].emit('exit', 0, null)
    children[0].emit('close', 0, null)
    await manager.stopAll()
    manager.killAllNow()
    expect(signals).toEqual([])
  })

  it(`tracks at most ${LINGERING_GROUPS_MAX} leftover groups`, async () => {
    const children: FakeChild[] = []
    const killed: number[] = []
    let pid = 1000
    const manager = createRunManager({
      cli: stubCli(),
      spawn: (...args) => {
        const child = fakeSpawn(children)(...args) as unknown as FakeChild
        child.pid = ++pid
        return child as unknown as ChildProcess
      },
      kill: (child) => killed.push(child.pid!),
      groupAlive: () => true
    })
    for (let i = 0; i < LINGERING_GROUPS_MAX + 3; i++) {
      await manager.start({ cwd: '/p', task: 'a' })
      await Promise.resolve()
      children.at(-1)!.emit('exit', 0, null)
      children.at(-1)!.emit('close', 0, null)
    }
    manager.killAllNow()
    expect(killed).toHaveLength(LINGERING_GROUPS_MAX)
    expect(Math.min(...killed)).toBe(1004)
  })

  it('QA F4: the run gets the login shell PATH from discovery (and only PATH + run id change)', async () => {
    const seen: SpawnOptions[] = []
    const children: FakeChild[] = []
    const manager = createRunManager({
      cli: stubCli({ ...OK_CLI, envPath: '/opt/node/bin:/usr/bin' }),
      env: { PATH: '/usr/bin:/bin', HOME: '/h', OTHER: 'x' },
      spawn: (file, args, options) => {
        seen.push(options)
        return fakeSpawn(children)(file, args, options)
      },
      newRunId: () => 'r1',
      groupAlive: () => false
    })
    await manager.start({ cwd: '/p', task: 'a' })
    const { [RUN_SECRET_ENV]: secret, ...env } = seen[0].env!
    expect(secret).toMatch(/^[0-9a-f]{64}$/)
    expect(env).toEqual({
      PATH: '/opt/node/bin:/usr/bin',
      HOME: '/h',
      OTHER: 'x',
      [RUN_ID_ENV]: 'r1'
    })
    expect(buildRunEnv({ PATH: '/a' }, 'r2')).toEqual({ PATH: '/a', [RUN_ID_ENV]: 'r2' })
    expect(buildRunEnv({ PATH: '/a' }, 'r2', '/b')).toEqual({ PATH: '/b', [RUN_ID_ENV]: 'r2' })
  })
})

describe('workspace trust and owner refusals in runs:start / projects:trust (ADR-011)', () => {
  it('an untrusted folder needs the confirmation; nothing starts', async () => {
    const start = vi.fn(async () => ({ ok: true as const, runId: 'r1' }))
    const projects = {
      resolve: vi.fn(async () => ({
        ok: true as const,
        path: '/real/p',
        trusted: false,
        recheck: () => true
      }))
    }
    expect(
      await handleStartRequest({ projectKey: 'f1', task: 'go' }, { projects, manager: { start } })
    ).toEqual({
      ok: false,
      error: 'needs-trust',
      message: PROJECT_TRUST_WARNING
    })
    expect(start).not.toHaveBeenCalled()
  })

  it("another user's folder is refused with the fixed message", async () => {
    const start = vi.fn()
    const projects = {
      resolve: vi.fn(async () => ({ ok: false as const, reason: 'not-owned' as const }))
    }
    expect(
      await handleStartRequest({ projectKey: 'f1', task: 'go' }, { projects, manager: { start } })
    ).toEqual({
      ok: false,
      error: 'not-owned',
      message: 'Folder not owned by you'
    })
    expect(start).not.toHaveBeenCalled()
  })

  it('a NUL task is refused before the project is resolved', async () => {
    const resolve = vi.fn()
    expect(
      await handleStartRequest(
        { projectKey: 'f1', task: 'a\0' },
        { projects: { resolve }, manager: { start: vi.fn() } }
      )
    ).toEqual({ ok: false, error: 'task-nul', message: RUN_MESSAGES['task-nul'] })
    expect(resolve).not.toHaveBeenCalled()
  })

  it('projects:trust checks the shape and maps refusals to fixed messages', async () => {
    const trust = vi.fn(async (key: string) =>
      key === 'f1'
        ? { ok: true as const }
        : key === 'f2'
          ? { ok: false as const, reason: 'not-owned' as const }
          : { ok: false as const }
    )
    expect(await handleTrustRequest({ projectKey: 'f1' }, { projects: { trust } })).toEqual({
      ok: true
    })
    expect(await handleTrustRequest({ projectKey: 'f2' }, { projects: { trust } })).toEqual({
      ok: false,
      error: 'not-owned',
      message: 'Folder not owned by you'
    })
    expect(await handleTrustRequest({ projectKey: 'f9' }, { projects: { trust } })).toMatchObject({
      ok: false,
      error: 'invalid-project'
    })
    trust.mockClear()
    for (const raw of [
      null,
      undefined,
      'f1',
      [],
      {},
      { projectKey: '' },
      { projectKey: 7 },
      { projectKey: 'k'.repeat(65) }
    ]) {
      expect(await handleTrustRequest(raw, { projects: { trust } })).toMatchObject({
        ok: false,
        error: 'invalid-project'
      })
    }
    expect(trust).not.toHaveBeenCalled()
  })
})

describe('handleStartRequest (runs:start)', () => {
  const recheck = (): boolean => true
  const projects = {
    resolve: vi.fn(async (key: string) =>
      key === 'f1'
        ? { ok: true as const, path: '/real/proj', trusted: true, recheck }
        : { ok: false as const }
    )
  }

  it('validates the shape and task, resolves the key in main and starts the run', async () => {
    const start = vi.fn(async () => ({ ok: true as const, runId: 'r1' }))
    const deps = { projects, manager: { start } }
    expect(await handleStartRequest({ projectKey: 'f1', task: '  go  ' }, deps)).toEqual({
      ok: true,
      runId: 'r1'
    })
    expect(start).toHaveBeenCalledWith({ cwd: '/real/proj', task: 'go', verifyCwd: recheck })

    for (const raw of [
      null,
      undefined,
      'x',
      [],
      { projectKey: 'f1' },
      { projectKey: 'f1', task: '' }
    ]) {
      expect(await handleStartRequest(raw, deps)).toMatchObject({
        ok: false,
        error: 'invalid-task'
      })
    }
    expect(
      await handleStartRequest({ projectKey: 'f1', task: 'a'.repeat(RUN_TASK_MAX_CHARS + 1) }, deps)
    ).toMatchObject({ ok: false, error: 'task-too-long' })
    for (const projectKey of [undefined, '', 7, 'x'.repeat(65), 'f2', '__proto__']) {
      expect(await handleStartRequest({ projectKey, task: 'go' }, deps)).toEqual({
        ok: false,
        error: 'invalid-project',
        message: RUN_MESSAGES['invalid-project']
      })
    }
    expect(start).toHaveBeenCalledTimes(1)
  })
})

describe('snapshot: runs and appRun (AC2 main part)', () => {
  const state: OfficeState = {
    sessions: {
      [SESSION]: {
        id: SESSION,
        project: 'proj',
        status: 'working',
        agents: {},
        lastEventAt: 1
      },
      terminal: { id: 'terminal', project: 'p2', status: 'idle', agents: {}, lastEventAt: 1 }
    },
    updatedAt: 1
  }

  it('adds runs (known fields only) and marks app-run sessions', () => {
    const run = {
      id: 'r1',
      projectName: 'proj',
      status: 'done',
      startedAt: 1,
      endedAt: 2,
      exitCode: 0,
      summary: 'ok',
      extra: '/secret/path'
    } as RunView
    const snapshot = toSnapshot(state, () => false, undefined, {
      list: () => [run],
      isAppRun: (id) => id === SESSION
    })
    expect(snapshot.runs).toEqual([
      {
        id: 'r1',
        projectName: 'proj',
        status: 'done',
        startedAt: 1,
        endedAt: 2,
        exitCode: 0,
        summary: 'ok'
      }
    ])
    expect(snapshot.sessions[SESSION].appRun).toBe(true)
    expect(snapshot.sessions.terminal).not.toHaveProperty('appRun')
  })

  it('US-003 T2: copies the run session id (string only, non-empty)', () => {
    const base = { id: 'r1', projectName: 'p', status: 'running', startedAt: 1 } as RunView
    const source = (runs: RunView[]): { list: () => RunView[]; isAppRun: () => boolean } => ({
      list: () => runs,
      isAppRun: () => false
    })
    expect(
      toSnapshot(state, () => false, undefined, source([{ ...base, sessionId: SESSION }])).runs
    ).toEqual([{ ...base, sessionId: SESSION }])
    for (const bad of ['', 7, null]) {
      const run = { ...base, sessionId: bad } as unknown as RunView
      expect(toSnapshot(state, () => false, undefined, source([run])).runs![0]).not.toHaveProperty(
        'sessionId'
      )
    }
  })

  it('omits runs when there are none (and without a source)', () => {
    expect(
      toSnapshot(state, () => false, undefined, { list: () => [], isAppRun: () => false })
    ).not.toHaveProperty('runs')
    expect(toSnapshot(state)).not.toHaveProperty('runs')
    expect(toSnapshot(state).sessions[SESSION]).not.toHaveProperty('appRun')
  })
})

async function waitForRecord(file: string): Promise<{ pid: number; childPid: number }> {
  await vi.waitFor(() => expect(existsSync(file)).toBe(true), { timeout: 5_000 })
  await vi.waitFor(() => JSON.parse(readFileSync(file, 'utf8')), { timeout: 2_000 })
  return JSON.parse(readFileSync(file, 'utf8'))
}

// SRE review fixes for command-center (CC-SRE-1, 2, 3, 4, 6): diagnosability only. Approvals
// stay out of the ingest counters, deny reasons and permission-route refusals are logged as fixed
// enums / status codes, leftover process groups are logged by run id, and the CLI check tells an
// unreadable `--version` from an old one and logs why the login-shell lookup failed.
import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createIngestCounters } from '../../src/main/counters'
import type { Logger } from '../../src/main/logger'
import { createApprovals, DENY_MESSAGES, type DecisionReason } from '../../src/main/runs/approvals'
import {
  captureOutput,
  checkCli,
  CLI_MESSAGES,
  MIN_CLI_VERSION,
  type CaptureFn,
  type CliCheck
} from '../../src/main/runs/cli'
import {
  createRunManager,
  LINGER_PROBE_MS,
  LINGERING_GROUPS_MAX,
  RUN_MESSAGES,
  type SpawnFn
} from '../../src/main/runs/manager'
import { createPermissionRefusals } from '../../src/main/runs/refusals'
import { PERMISSION_PATH } from '../../src/main/runs/settings'
import { createEventServer, type EventServer } from '../../src/main/server'

interface LogLine {
  level: string
  message: string
  meta?: Record<string, unknown>
}

function recordingLogger(): { logger: Logger; lines: LogLine[] } {
  const lines: LogLine[] = []
  const at =
    (level: string) =>
    (message: string, meta?: Record<string, unknown>): void => {
      lines.push({ level, message, ...(meta && { meta }) })
    }
  return {
    lines,
    logger: { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') }
  }
}

const payloadOf = (fields: Record<string, unknown> = {}): Record<string, unknown> => ({
  session_id: 's1',
  hook_event_name: 'PermissionRequest',
  tool_name: 'Bash',
  tool_input: { command: 'rm -rf /secret-preview-path' },
  ...fields
})

describe('CC-SRE-1: /runs/permission responses are not ingest traffic', () => {
  it('an approval 200 and a refused 403 / 400 / 413 leave `rejected` empty', () => {
    const counters = createIngestCounters({ now: () => 5 })
    for (const status of [200, 200, 403, 400, 413, 500]) {
      counters.record({ transport: 'socket', path: PERMISSION_PATH, status })
    }
    expect(counters.snapshot().socket).toEqual({ accepted: 0, rejected: {}, lastEventAt: 0 })
  })

  it('ingest refusals on the socket are still counted', () => {
    const counters = createIngestCounters({ now: () => 5 })
    counters.record({ transport: 'socket', path: PERMISSION_PATH, status: 200 })
    counters.record({ transport: 'socket', path: '/events', status: 401 })
    counters.record({ transport: 'socket', path: '/events', status: 202 })
    expect(counters.snapshot().socket).toEqual({
      accepted: 1,
      rejected: { 401: 1 },
      lastEventAt: 5
    })
  })
})

describe('CC-SRE-2: `approval decided` carries a fixed reason', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const make = (
    extra: Parameters<typeof createApprovals>[0] = {}
  ): { approvals: ReturnType<typeof createApprovals>; lines: LogLine[] } => {
    const { logger, lines } = recordingLogger()
    let n = 0
    const approvals = createApprovals({ newRequestId: () => `req-${++n}`, logger, ...extra })
    return { approvals, lines }
  }
  const decided = (lines: LogLine[]): Array<Record<string, unknown> | undefined> =>
    lines.filter((line) => line.message === 'approval decided').map((line) => line.meta)

  it('each path logs its reason; allow logs none', () => {
    const { approvals, lines } = make({ timeoutMs: 1_000, maxPendingPerRun: 2 })
    const noop = (): void => {}
    approvals.submit('r1', payloadOf(), noop) // req-1
    approvals.decide('r1', 'req-1', true)
    approvals.submit('r1', payloadOf(), noop) // req-2
    approvals.decide('r1', 'req-2', false)
    approvals.submit('r1', payloadOf(), noop) // req-3
    vi.advanceTimersByTime(1_000)
    approvals.submit('r1', payloadOf({ tool_use_id: 't1' }), noop) // req-4
    approvals.submit('r1', payloadOf({ tool_use_id: 't1' }), noop) // duplicate
    approvals.submit('r1', payloadOf(), noop) // req-5 (2 pending now)
    approvals.submit('r1', payloadOf(), noop) // too-many
    approvals.submit('r1', payloadOf({ tool_name: 'AskUserQuestion' }), noop)
    approvals.denyRun('r1', 'stopped')
    approvals.submit('r2', payloadOf(), noop) // req-6
    approvals.denyRun('r2', 'ended')
    const gone = approvals.submit('r3', payloadOf(), noop) // req-7
    gone.cancel()
    approvals.submit('r4', payloadOf(), noop) // req-8
    approvals.closeAll()
    approvals.submit('r4', payloadOf(), noop) // after quit
    expect(decided(lines)).toEqual([
      { runId: 'r1', decision: 'allow', tool: 'Bash' },
      { runId: 'r1', decision: 'deny', tool: 'Bash', reason: 'user' },
      { runId: 'r1', decision: 'timeout', tool: 'Bash', reason: 'timeout' },
      { runId: 'r1', decision: 'deny', tool: 'Bash', reason: 'duplicate' },
      { runId: 'r1', decision: 'deny', tool: 'Bash', reason: 'too-many' },
      { runId: 'r1', decision: 'deny', tool: 'AskUserQuestion', reason: 'unsupported' },
      { runId: 'r1', decision: 'deny', tool: 'Bash', reason: 'stopped' },
      { runId: 'r1', decision: 'deny', tool: 'Bash', reason: 'stopped' },
      { runId: 'r2', decision: 'deny', tool: 'Bash', reason: 'ended' },
      { runId: 'r3', decision: 'deny', tool: 'Bash', reason: 'client-gone' },
      { runId: 'r4', decision: 'deny', tool: 'Bash', reason: 'quit' },
      { runId: 'r4', decision: 'deny', tool: 'Bash', reason: 'quit' }
    ])
  })

  it('reasons are only the fixed enum; no preview or tool input is logged', () => {
    const { approvals, lines } = make({ timeoutMs: 10 })
    approvals.submit('r1', payloadOf(), () => {})
    approvals.decide('r1', 'req-1', false)
    approvals.submit(
      'r1',
      payloadOf({ tool_input: { file_path: '/home/x/.ssh/id_rsa' } }),
      () => {}
    )
    vi.advanceTimersByTime(10)
    const allowed = new Set<DecisionReason>([
      ...(Object.keys(DENY_MESSAGES) as DecisionReason[]),
      'client-gone'
    ])
    for (const meta of decided(lines)) {
      expect(allowed.has(meta?.reason as DecisionReason)).toBe(true)
    }
    const text = JSON.stringify(lines)
    expect(text).not.toContain('secret-preview-path')
    expect(text).not.toContain('id_rsa')
  })
})

describe('CC-SRE-3: refused /runs/permission requests', () => {
  it('one warn per status per app run, counts once at flush, status only', () => {
    const { logger, lines } = recordingLogger()
    const refusals = createPermissionRefusals(logger)
    refusals.flush() // nothing yet → no line
    for (const status of [403, 403, 400, 413, 403, 400]) refusals.note(status)
    refusals.note(Number.NaN)
    refusals.flush()
    refusals.flush()
    expect(lines).toEqual([
      { level: 'warn', message: 'permission request refused', meta: { status: 403 } },
      { level: 'warn', message: 'permission request refused', meta: { status: 400 } },
      { level: 'warn', message: 'permission request refused', meta: { status: 413 } },
      {
        level: 'info',
        message: 'permission requests refused',
        meta: { counts: { 400: 2, 403: 3, 413: 1 } }
      }
    ])
  })

  describe('server calls onRefused with the status (never the body)', () => {
    const TOKEN = 'e5'.repeat(32)
    const RUN = '0b8a7c1e-1111-4222-8333-444455556666'
    const SECRET = 'b2'.repeat(32)
    let dir: string
    let socketPath: string
    let server: EventServer
    let refused: unknown[][]
    let answered: number

    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), 'po-sre-'))
      socketPath = join(dir, 's.sock')
      refused = []
      answered = 0
      server = createEventServer({
        port: 0,
        socketPath,
        token: TOKEN,
        version: '0.0.0',
        onEvent: () => {},
        runPermissions: {
          authorize: (runId, secret) => runId === RUN && secret === SECRET,
          submit: (_runId, _payload, respond) => {
            answered++
            respond({
              hookSpecificOutput: {
                hookEventName: 'PermissionRequest',
                decision: { behavior: 'allow' }
              }
            })
            return { cancel: () => {} }
          },
          onRefused: (...args) => refused.push(args)
        }
      })
      await server.start()
    })
    afterEach(async () => {
      await server.stop()
      rmSync(dir, { recursive: true, force: true })
    })

    const post = (headers: Record<string, string>, body: string): Promise<number> =>
      new Promise((resolve, reject) => {
        const req = request({
          socketPath,
          method: 'POST',
          path: PERMISSION_PATH,
          headers: {
            Host: 'localhost',
            'Content-Type': 'application/json',
            'Content-Length': String(Buffer.byteLength(body)),
            ...headers
          },
          agent: false
        })
        let status: number | undefined
        req.on('response', (res) => {
          status = res.statusCode ?? 0
          res.resume()
          res.on('end', () => resolve(status!))
        })
        // An early refusal may close the socket while the body is still being written (EPIPE);
        // the status, when it arrived, is what counts.
        req.on('error', (error) => (status === undefined ? reject(error) : resolve(status)))
        req.end(body)
      })
    const good = {
      'X-Pixel-Office-Token': TOKEN,
      'X-Pixel-Office-Run': RUN,
      'X-Pixel-Office-Run-Secret': SECRET
    }

    it('403 (token, secret), 400 (not JSON, not a request), 413; a 200 is not a refusal', async () => {
      const body = JSON.stringify(payloadOf())
      expect(await post({ ...good, 'X-Pixel-Office-Token': 'f0'.repeat(32) }, body)).toBe(403)
      expect(await post({ ...good, 'X-Pixel-Office-Run-Secret': 'c3'.repeat(32) }, body)).toBe(403)
      expect(await post(good, 'not json')).toBe(400)
      expect(await post(good, JSON.stringify({ hook_event_name: 'Stop' }))).toBe(400)
      expect(await post(good, JSON.stringify(payloadOf({ pad: 'x'.repeat(64 * 1024) })))).toBe(413)
      expect(await post(good, body)).toBe(200)
      expect(answered).toBe(1)
      expect(refused).toEqual([[403], [403], [400], [400], [413]])
    })

    it('a throwing onRefused does not change the answer', async () => {
      await server.stop()
      const { logger, lines } = recordingLogger()
      server = createEventServer({
        port: 0,
        socketPath,
        token: TOKEN,
        version: '0.0.0',
        onEvent: () => {},
        logger,
        runPermissions: {
          authorize: () => false,
          submit: () => ({ cancel: () => {} }),
          onRefused: () => {
            throw new Error('boom')
          }
        }
      })
      await server.start()
      expect(await post(good, '{}')).toBe(403)
      expect(lines.some((line) => line.message === 'refusal listener failed')).toBe(true)
    })
  })
})

describe('CC-SRE-4: leftover process groups are logged by run id', () => {
  class FakeChild extends EventEmitter {
    pid = 4242
    stdout = new PassThrough()
    stderr = new PassThrough()
    kill = vi.fn(() => true)
  }
  const OK_CLI: CliCheck = { ok: true, path: '/bin/claude', version: '2.1.339' }
  const fakeSpawn =
    (children: FakeChild[], pids?: { next: number }): SpawnFn =>
    () => {
      const child = new FakeChild()
      if (pids) child.pid = ++pids.next
      children.push(child)
      queueMicrotask(() => child.emit('spawn'))
      return child as unknown as ChildProcess
    }
  const leftoverLines = (lines: LogLine[]): LogLine[] =>
    lines.filter((line) => line.message.startsWith('run left'))

  it('logs when tracking starts and when the group is gone; nothing else in meta', async () => {
    vi.useFakeTimers()
    try {
      const { logger, lines } = recordingLogger()
      const children: FakeChild[] = []
      let groupUp = true
      let n = 0
      const manager = createRunManager({
        cli: { resolve: async () => OK_CLI, invalidate: () => {} },
        spawn: fakeSpawn(children),
        kill: () => {},
        groupAlive: () => groupUp,
        newRunId: () => `run-${++n}`,
        logger
      })
      await manager.start({ cwd: '/secret/project', task: 'npm run dev &' })
      await Promise.resolve()
      children[0].emit('exit', 0, null)
      children[0].emit('close', 0, null)
      expect(leftoverLines(lines)).toEqual([
        { level: 'info', message: 'run left processes behind', meta: { runId: 'run-1' } }
      ])
      await vi.advanceTimersByTimeAsync(LINGER_PROBE_MS)
      expect(leftoverLines(lines)).toHaveLength(1)
      groupUp = false
      await vi.advanceTimersByTimeAsync(LINGER_PROBE_MS)
      expect(leftoverLines(lines)).toEqual([
        { level: 'info', message: 'run left processes behind', meta: { runId: 'run-1' } },
        { level: 'info', message: 'run leftover processes gone', meta: { runId: 'run-1' } }
      ])
      const text = JSON.stringify(lines)
      expect(text).not.toContain('secret')
      expect(text).not.toContain('npm')
      expect(text).not.toContain('4242')
    } finally {
      vi.useRealTimers()
    }
  })

  it('no line when the group is already gone at the end', async () => {
    const { logger, lines } = recordingLogger()
    const children: FakeChild[] = []
    const manager = createRunManager({
      cli: { resolve: async () => OK_CLI, invalidate: () => {} },
      spawn: fakeSpawn(children),
      kill: () => {},
      groupAlive: () => false,
      logger
    })
    await manager.start({ cwd: '/p', task: 'a' })
    await Promise.resolve()
    children[0].emit('exit', 0, null)
    children[0].emit('close', 0, null)
    expect(leftoverLines(lines)).toEqual([])
  })

  it('a group dropped past the cap is logged as no longer tracked (not as gone)', async () => {
    const { logger, lines } = recordingLogger()
    const children: FakeChild[] = []
    let n = 0
    const manager = createRunManager({
      cli: { resolve: async () => OK_CLI, invalidate: () => {} },
      spawn: fakeSpawn(children, { next: 1000 }),
      kill: () => {},
      groupAlive: () => true,
      newRunId: () => `run-${++n}`,
      logger
    })
    for (let i = 0; i < LINGERING_GROUPS_MAX + 1; i++) {
      await manager.start({ cwd: '/p', task: 'a' })
      await Promise.resolve()
      children.at(-1)!.emit('exit', 0, null)
      children.at(-1)!.emit('close', 0, null)
    }
    expect(lines.filter((line) => line.message === 'run left processes behind')).toHaveLength(
      LINGERING_GROUPS_MAX + 1
    )
    expect(lines.filter((line) => line.message === 'run leftover processes gone')).toEqual([])
    expect(lines.filter((line) => line.message.includes('no longer tracked'))).toEqual([
      {
        level: 'warn',
        message: 'run leftover processes no longer tracked',
        meta: { runId: 'run-1' }
      }
    ])
    manager.killAllNow()
  })
})

describe('CC-SRE-6: unreadable CLI version and login-shell lookup failures', () => {
  const HOME = '/Users/someone'
  const fsDeps = (existing: string[]): Pick<Parameters<typeof checkCli>[0], 'stat' | 'access'> => ({
    stat: async (path) => {
      if (!existing.includes(path)) throw new Error('ENOENT')
      return { isFile: () => true }
    },
    access: async (path) => {
      if (!existing.includes(path)) throw new Error('EACCES')
    }
  })
  const CLAUDE = `${HOME}/.local/bin/claude`

  it('`unreadable` has its own panel text, distinct from "unsupported version"', () => {
    expect(CLI_MESSAGES.unreadable).not.toBe(CLI_MESSAGES.unsupported)
    expect(CLI_MESSAGES.unreadable).toContain('claude --version')
    expect(CLI_MESSAGES.unreadable).not.toContain('not supported')
    expect(CLI_MESSAGES.unsupported).toContain(MIN_CLI_VERSION)
    expect(RUN_MESSAGES['cli-unreadable']).toBe(CLI_MESSAGES.unreadable)
  })

  it('a version that cannot be read → unreadable (logged), an old one → unsupported', async () => {
    const { logger, lines } = recordingLogger()
    const run = (version: string | undefined): Promise<CliCheck> =>
      checkCli({
        home: HOME,
        logger,
        capture: async (_file, args) => (args[0] === '--version' ? version : undefined),
        ...fsDeps([CLAUDE])
      })
    expect(await run(undefined)).toEqual({ ok: false, reason: 'unreadable' })
    expect(await run('no version here')).toEqual({ ok: false, reason: 'unreadable' })
    expect(await run('2.0.1 (Claude Code)')).toEqual({
      ok: false,
      reason: 'unsupported',
      version: '2.0.1'
    })
    expect(lines.map((line) => line.message)).toEqual([
      'claude CLI version unreadable',
      'claude CLI version unreadable',
      'claude CLI version unsupported'
    ])
  })

  it('the run manager refuses an unreadable CLI with `cli-unreadable` and its message', async () => {
    const { logger, lines } = recordingLogger()
    const manager = createRunManager({
      cli: { resolve: async () => ({ ok: false, reason: 'unreadable' }), invalidate: () => {} },
      logger
    })
    expect(await manager.start({ cwd: '/p', task: 'a' })).toEqual({
      ok: false,
      error: 'cli-unreadable',
      message: CLI_MESSAGES.unreadable
    })
    expect(lines).toContainEqual({
      level: 'info',
      message: 'run refused',
      meta: { reason: 'cli-unreadable' }
    })
  })

  const shellCase = async (
    shellResult: (onFailure?: (r: 'timeout' | 'exit') => void) => string | undefined
  ): Promise<LogLine[]> => {
    const { logger, lines } = recordingLogger()
    const capture: CaptureFn = async (_file, args, { onFailure }) =>
      args[0] === '-lc' ? shellResult(onFailure) : '2.1.339 (Claude Code)'
    await checkCli({ shell: '/bin/zsh', home: HOME, logger, capture, ...fsDeps([CLAUDE]) })
    return lines.filter((line) => line.message === 'login shell lookup failed')
  }

  it('warns once per discovery with a fixed reason: timeout, exit, no-path', async () => {
    expect(
      await shellCase((onFailure) => {
        onFailure?.('timeout')
        return undefined
      })
    ).toEqual([
      { level: 'warn', message: 'login shell lookup failed', meta: { reason: 'timeout' } }
    ])
    expect(
      await shellCase((onFailure) => {
        onFailure?.('exit')
        return undefined
      })
    ).toEqual([{ level: 'warn', message: 'login shell lookup failed', meta: { reason: 'exit' } }])
    // A capture that does not say why counts as `exit`.
    expect(await shellCase(() => undefined)).toEqual([
      { level: 'warn', message: 'login shell lookup failed', meta: { reason: 'exit' } }
    ])
    // The shell ran but printed no PATH line (e.g. an rc that `exec`s something else).
    expect(await shellCase(() => '/usr/local/bin/claude\n')).toEqual([
      { level: 'warn', message: 'login shell lookup failed', meta: { reason: 'no-path' } }
    ])
  })

  it('no warn when the PATH was captured (claude found or not); no lookup without $SHELL', async () => {
    expect(
      await shellCase(() => '/x/claude\n\n__PIXEL_OFFICE_PATH__=/opt/homebrew/bin:/usr/bin\n')
    ).toEqual([])
    expect(await shellCase(() => '\n__PIXEL_OFFICE_PATH__=/usr/bin:/bin\n')).toEqual([])
    const { logger, lines } = recordingLogger()
    await checkCli({
      home: HOME,
      logger,
      capture: async () => '2.1.339',
      ...fsDeps([CLAUDE])
    })
    expect(lines.some((line) => line.message === 'login shell lookup failed')).toBe(false)
  })

  it('the warn never carries the shell, its output or PATH', async () => {
    const lines = await shellCase(() => 'Welcome /Users/someone/secret\n')
    expect(JSON.stringify(lines)).not.toMatch(/someone|secret|zsh/)
  })

  it('captureOutput tells a timeout from a failed exit (real processes)', async () => {
    const seen: string[] = []
    const onFailure = (reason: string): void => {
      seen.push(reason)
    }
    expect(await captureOutput('/bin/sleep', ['5'], { timeoutMs: 100, onFailure })).toBeUndefined()
    expect(
      await captureOutput('/usr/bin/false', [], { timeoutMs: 2_000, onFailure })
    ).toBeUndefined()
    expect(
      await captureOutput('/nonexistent/po-sre-missing', [], { timeoutMs: 2_000, onFailure })
    ).toBeUndefined()
    expect(await captureOutput('/bin/echo', ['ok'], { timeoutMs: 2_000, onFailure })).toBe('ok\n')
    expect(seen).toEqual(['timeout', 'exit', 'exit'])
  })
})

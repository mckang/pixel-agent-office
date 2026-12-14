// command-center US-003 (in-app approvals), main side:
// - settings.ts: the per-run `--settings` JSON (one synchronous PermissionRequest command hook,
//   timeout = approval timeout + 30 s) and its hook command, run with the real /bin/sh and
//   /usr/bin/curl: the decision is printed only on HTTP 200 with a JSON object; every failure
//   prints nothing and exits 0; neither the token nor the run secret is ever in an argv.
// - approvals.ts: ≤ 8 pending per run, timeout → deny, stop / end / quit → deny, decisions only
//   from `runs:decide`, fixed response JSON (no updatedPermissions / updatedInput),
//   AskUserQuestion / ExitPlanMode denied at once, sanitised capped preview, no input in logs.
// - server.ts `POST /runs/permission`: token → live run id → secret (403), 64 KiB (413), socket
//   only, response held until decided, client disconnect cleans up; `/events` unaffected.
// - manager: per-run secret in env only, `--settings` before `--`, `verifyRunSecret`, `onEnded`,
//   fixed stop-hook log text (sec CC-US004-I2), closing flag (QA US-004 m1).
// - Integration: real manager + fake CLI (`permission` scenario) + real server + approvals.
// Real processes run the fake CLI (tests/fixtures/fake-claude.mjs); no model is ever called.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, request, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TEST_APPROVAL_TIMEOUT_ENV, testApprovalTimeoutMsFor } from '../../src/main/demo/gate'
import { buildHookCommand, buildHookEntries, HOOK_EVENTS } from '../../src/main/hooks/command'
import type { Logger } from '../../src/main/logger'
import {
  allowResponse,
  createApprovals,
  DENY_MESSAGES,
  denyResponse,
  handleDecideRequest,
  MAX_PENDING_PER_RUN,
  INPUT_NOT_SHOWN,
  previewOf,
  type Approvals,
  type PermissionDecision
} from '../../src/main/runs/approvals'
import type { CliCheck } from '../../src/main/runs/cli'
import {
  buildRunArgs,
  buildRunEnv,
  createRunManager,
  RUN_ID_ENV,
  RUN_MESSAGES,
  sameRunSecret,
  type RunManager,
  type SpawnFn
} from '../../src/main/runs/manager'
import {
  APPROVAL_TIMEOUT_MS,
  buildPermissionHookCommand,
  buildRunSettings,
  permissionHookTimeoutSeconds,
  RUN_SECRET_ENV
} from '../../src/main/runs/settings'
import {
  createEventServer,
  MAX_PERMISSION_BODY_BYTES,
  type EventServer,
  type EventServerOptions
} from '../../src/main/server'
import { toSnapshot } from '../../src/main/state/snapshot'
import { APPROVAL_PREVIEW_MAX_CHARS, type IngestEvent, type RunView } from '../../src/shared/types'

const FAKE_CLAUDE = join(import.meta.dirname, '..', 'fixtures', 'fake-claude.mjs')
const OK_CLI: CliCheck = { ok: true, path: FAKE_CLAUDE, version: '2.1.339' }
const TOKEN = 'd4'.repeat(32)
const SECRET = 'e5'.repeat(32)
const RUN = '0b8a7c1e-1111-4222-8333-444455556666'

const stubCli = (
  result: CliCheck = OK_CLI
): { resolve: () => Promise<CliCheck>; invalidate: () => void } => ({
  resolve: vi.fn(async () => result),
  invalidate: vi.fn<() => void>()
})

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(check: () => boolean, ms = 5_000, what = 'condition'): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(10)
  }
}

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
  tool_input: { command: 'rm -rf build' },
  ...fields
})

/** Runs `sh -c <command>` with `input` on stdin; resolves exit code and output. */
function runSh(
  command: string,
  input: string,
  env: NodeJS.ProcessEnv
): Promise<{ code: number | null; stdout: string; stderr: string; ms: number }> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const child = spawn('/bin/sh', ['-c', command], { env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')))
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')))
    child.stdin.on('error', () => undefined)
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout, stderr, ms: Date.now() - started }))
    child.stdin.end(input)
  })
}

interface Reply {
  status: number
  body: string
}

/** HTTP over the Unix socket, like the hook's curl. */
function send(
  socketPath: string,
  options: { path?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath,
      method: 'POST',
      path: options.path ?? '/runs/permission',
      headers: {
        Host: 'localhost',
        'Content-Type': 'application/json',
        ...(options.body !== undefined && {
          'Content-Length': String(Buffer.byteLength(options.body))
        }),
        ...options.headers
      },
      agent: false
    })
    req.on('response', (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') })
      )
    })
    req.on('error', reject)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

/** Run request headers; `token: null` leaves the token header out. */
const runHeaders = (
  runId = RUN,
  secret = SECRET,
  token: string | null = TOKEN
): Record<string, string> => ({
  ...(token !== null && { 'X-Pixel-Office-Token': token }),
  'X-Pixel-Office-Run': runId,
  'X-Pixel-Office-Run-Secret': secret
})

// ---------------------------------------------------------------------------------------------

describe('per-run settings (settings.ts)', () => {
  const options = { tokenPath: "/Users/me/Library/It's App/token", socketPath: '/tmp/p/s.sock' }

  it('holds exactly one synchronous PermissionRequest command hook, timeout = approval + 30 s', () => {
    const settings = JSON.parse(buildRunSettings(options)) as {
      hooks: Record<string, Array<{ matcher?: unknown; hooks: Array<Record<string, unknown>> }>>
    }
    expect(Object.keys(settings)).toEqual(['hooks'])
    expect(Object.keys(settings.hooks)).toEqual(['PermissionRequest'])
    expect(settings.hooks.PermissionRequest).toHaveLength(1)
    const group = settings.hooks.PermissionRequest[0]
    expect(group.matcher).toBeUndefined()
    expect(group.hooks).toHaveLength(1)
    const hook = group.hooks[0]
    expect(hook.type).toBe('command')
    expect(hook.async).toBeUndefined()
    expect(hook.timeout).toBe(APPROVAL_TIMEOUT_MS / 1000 + 30)
    expect(hook.command).toBe(buildPermissionHookCommand(options))
    expect(permissionHookTimeoutSeconds({ ...options, approvalTimeoutMs: 2_000 })).toBe(32)
  })

  it('the command keeps the ADR-002 hardening and embeds no token or secret literal', () => {
    const command = buildPermissionHookCommand(options)
    expect(command).not.toMatch(/[\n\r]/)
    expect(command.startsWith('set +xa; t=; ')).toBe(true)
    expect(command).toContain(`<'/Users/me/Library/It'\\''s App/token'`)
    expect(command).toContain(`--unix-socket '/tmp/p/s.sock'`)
    expect(command).toContain('/usr/bin/curl -q -s -f')
    expect(command).toContain('-H @/dev/fd/4')
    expect(command).toContain('http://localhost/runs/permission')
    expect(command).toContain('"$PIXEL_OFFICE_RUN_ID"')
    expect(command).toContain('"$PIXEL_OFFICE_RUN_SECRET"')
    expect(command).not.toContain('-k')
    expect(command).toMatch(/exit 0 # pixel-office-run-hook v1$/)
    // curl waits past the approval timeout, and gives up before Claude Code's hook timeout.
    expect(command).toContain('-m 315 ')
  })

  it('the global ADR-002 hooks are untouched: async, and not the per-run command', () => {
    const entries = buildHookEntries(options)
    for (const event of HOOK_EVENTS) {
      for (const group of entries[event]) {
        for (const hook of group.hooks) {
          expect(hook.async).toBe(true)
          expect(hook.command).toBe(buildHookCommand(options))
          expect(hook.command).not.toContain('/runs/permission')
        }
      }
    }
    expect(Object.keys(entries)).not.toContain('PermissionRequest')
  })

  it('argv: --settings is one element before `--`, the task stays last', () => {
    const settings = buildRunSettings(options)
    const args = buildRunArgs('--dangerously-skip-permissions; rm -rf /', settings)
    expect(args).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--settings',
      settings,
      '--',
      '--dangerously-skip-permissions; rm -rf /'
    ])
    expect(buildRunArgs('t')).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--',
      't'
    ])
  })

  it('env adds only PATH, the run id and the run secret', () => {
    const base = { HOME: '/h', PATH: '/usr/bin', OTHER: 'x' }
    const env = buildRunEnv(base, RUN, '/opt/bin:/usr/bin', SECRET)
    expect(env).toEqual({
      HOME: '/h',
      OTHER: 'x',
      PATH: '/opt/bin:/usr/bin',
      [RUN_ID_ENV]: RUN,
      [RUN_SECRET_ENV]: SECRET
    })
  })

  it('approval timeout override: unpackaged + scene probe only, 100 ms – 1 h', () => {
    const env = { [TEST_APPROVAL_TIMEOUT_ENV]: '1500' }
    expect(testApprovalTimeoutMsFor(env, false, { scene: true })).toBe(1500)
    expect(testApprovalTimeoutMsFor(env, true, { scene: true })).toBeUndefined()
    expect(testApprovalTimeoutMsFor(env, false, { scene: false })).toBeUndefined()
    expect(
      testApprovalTimeoutMsFor({ [TEST_APPROVAL_TIMEOUT_ENV]: '50' }, false, { scene: true })
    ).toBeUndefined()
    expect(
      testApprovalTimeoutMsFor({ [TEST_APPROVAL_TIMEOUT_ENV]: '1e4' }, false, { scene: true })
    ).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------------------------

describe('the per-run hook command with real sh + curl', () => {
  let dir: string
  let socketPath: string
  let tokenPath: string
  let server: Server | undefined
  let received: Array<{ headers: Record<string, unknown>; body: string }>
  let reply: (res: import('node:http').ServerResponse) => void

  const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
    PATH: '/usr/bin:/bin',
    [RUN_ID_ENV]: RUN,
    [RUN_SECRET_ENV]: SECRET,
    ...extra
  })

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'po-hook-'))
    socketPath = join(dir, 's.sock')
    tokenPath = join(dir, 'token')
    writeFileSync(tokenPath, `${TOKEN}\n`)
    received = []
    reply = (res) => {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(allowResponse()))
    }
    server = createHttpServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        received.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') })
        reply(res)
      })
    })
    await new Promise<void>((resolve) => server!.listen(socketPath, resolve))
  })

  afterEach(async () => {
    server?.closeAllConnections()
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
    server = undefined
    rmSync(dir, { recursive: true, force: true })
  })

  const command = (): string => buildPermissionHookCommand({ tokenPath, socketPath })
  const input = JSON.stringify(payloadOf())

  it('200 + decision JSON: printed on stdout, with token / run / secret headers and the body as is', async () => {
    const result = await runSh(command(), input, env())
    expect(result.code).toBe(0)
    expect(result.stderr).toBe('')
    expect(JSON.parse(result.stdout)).toEqual(allowResponse())
    expect(received).toHaveLength(1)
    expect(received[0].body).toBe(input)
    expect(received[0].headers['x-pixel-office-token']).toBe(TOKEN)
    expect(received[0].headers['x-pixel-office-run']).toBe(RUN)
    expect(received[0].headers['x-pixel-office-run-secret']).toBe(SECRET)
    expect(received[0].headers['content-type']).toBe('application/json')
  })

  it('a deny decision is passed through as well', async () => {
    reply = (res) => res.end(JSON.stringify(denyResponse('user')))
    const result = await runSh(command(), input, env())
    expect(JSON.parse(result.stdout)).toEqual(denyResponse('user'))
  })

  it.each([
    ['403', 403, '{"error":"forbidden"}'],
    ['413', 413, '{"error":"payload too large"}'],
    ['500', 500, '{"hookSpecificOutput":{"decision":{"behavior":"allow"}}}'],
    ['201', 201, JSON.stringify(allowResponse())],
    ['200 non-JSON', 200, 'allow'],
    ['200 empty', 200, '']
  ])('%s: prints nothing, exit 0', async (_label, status, body) => {
    reply = (res) => {
      res.statusCode = status
      res.end(body)
    }
    const result = await runSh(command(), input, env())
    expect(result).toMatchObject({ code: 0, stdout: '', stderr: '' })
  })

  it('app closed (no socket): prints nothing, exit 0, fast', async () => {
    const result = await runSh(
      buildPermissionHookCommand({ tokenPath, socketPath: join(dir, 'gone.sock') }),
      input,
      env()
    )
    expect(result).toMatchObject({ code: 0, stdout: '', stderr: '' })
    expect(result.ms).toBeLessThan(2_000)
  })

  it('no token file / no run env: prints nothing, exit 0, and never calls the app', async () => {
    const noToken = buildPermissionHookCommand({ tokenPath: join(dir, 'none'), socketPath })
    expect(await runSh(noToken, input, env())).toMatchObject({ code: 0, stdout: '', stderr: '' })
    expect(
      await runSh(command(), input, env({ [RUN_ID_ENV]: '', [RUN_SECRET_ENV]: SECRET }))
    ).toMatchObject({ code: 0, stdout: '', stderr: '' })
    const bare = env()
    delete bare[RUN_SECRET_ENV]
    expect(await runSh(command(), input, bare)).toMatchObject({ code: 0, stdout: '', stderr: '' })
    expect(received).toHaveLength(0)
  })

  it('an inherited SHELLOPTS=xtrace:allexport prints neither the token nor the secret', async () => {
    const result = await runSh(command(), input, env({ SHELLOPTS: 'xtrace:allexport' }))
    expect(result.stderr).not.toContain(TOKEN)
    expect(result.stderr).not.toContain(SECRET)
    expect(JSON.parse(result.stdout)).toEqual(allowResponse())
  })

  it('neither the token nor the run secret appears in any process argv while curl waits', async () => {
    let release: (() => void) | undefined
    reply = (res) => {
      release = () => res.end(JSON.stringify(allowResponse()))
    }
    const running = runSh(command(), input, env())
    await waitFor(() => release !== undefined, 5_000, 'curl request')
    const table = execFileSync('/bin/ps', ['-axww', '-o', 'args='], { encoding: 'utf8' })
    release!()
    const result = await running
    expect(table).toContain(`--unix-socket ${socketPath}`)
    expect(table).not.toContain(TOKEN)
    expect(table).not.toContain(SECRET)
    expect(JSON.parse(result.stdout)).toEqual(allowResponse())
  })
})

// ---------------------------------------------------------------------------------------------

describe('approvals (approvals.ts)', () => {
  let now: number
  beforeEach(() => {
    vi.useFakeTimers()
    now = 1_000_000
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  const make = (
    extra: Parameters<typeof createApprovals>[0] = {}
  ): { approvals: Approvals; lines: LogLine[] } => {
    const { logger, lines } = recordingLogger()
    let n = 0
    const approvals = createApprovals({
      now: () => now,
      newRequestId: () => `req-${++n}`,
      timers: {
        setTimeout: (cb, ms) => setTimeout(cb, ms),
        clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout)
      },
      logger,
      ...extra
    })
    return { approvals, lines }
  }

  it('a request becomes a card (tool, preview, deadline); Allow answers the fixed allow JSON', () => {
    const { approvals, lines } = make()
    const respond = vi.fn<(d: PermissionDecision) => void>()
    const changes = vi.fn()
    approvals.onChange(changes)
    approvals.submit('r1', payloadOf(), respond)
    expect(changes).toHaveBeenCalledTimes(1)
    expect(approvals.pendingFor('r1')).toEqual([
      {
        requestId: 'req-1',
        tool: 'Bash',
        preview: 'rm -rf build',
        deadline: now + APPROVAL_TIMEOUT_MS
      }
    ])
    expect(approvals.pendingFor('r2')).toEqual([])
    expect(respond).not.toHaveBeenCalled()
    expect(approvals.decide('r1', 'req-1', true)).toBe(true)
    expect(respond).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(respond.mock.calls[0][0])).toBe(
      '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}'
    )
    expect(approvals.pendingFor('r1')).toEqual([])
    expect(changes).toHaveBeenCalledTimes(2)
    expect(lines).toEqual([
      {
        level: 'info',
        message: 'approval decided',
        meta: { runId: 'r1', decision: 'allow', tool: 'Bash' }
      }
    ])
  })

  it('Deny answers a fixed message; a replayed or cross-run decision is a no-op', () => {
    const { approvals } = make()
    const respond = vi.fn<(d: PermissionDecision) => void>()
    approvals.submit('r1', payloadOf(), respond)
    expect(approvals.decide('r2', 'req-1', true)).toBe(false)
    expect(approvals.decide('r1', 'req-1', false)).toBe(true)
    expect(approvals.decide('r1', 'req-1', true)).toBe(false)
    expect(respond).toHaveBeenCalledTimes(1)
    expect(respond.mock.calls[0][0]).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'deny', message: DENY_MESSAGES.user }
      }
    })
  })

  it('never returns updatedPermissions or updatedInput, whatever the request suggests', () => {
    const { approvals } = make()
    const decisions: PermissionDecision[] = []
    approvals.submit(
      'r1',
      payloadOf({
        permission_suggestions: [{ type: 'setMode', mode: 'bypassPermissions' }],
        updatedPermissions: [{ type: 'addRules' }],
        decision: { behavior: 'allow' }
      }),
      (d) => decisions.push(d)
    )
    approvals.decide('r1', 'req-1', true)
    approvals.submit('r1', payloadOf(), (d) => decisions.push(d))
    vi.advanceTimersByTime(APPROVAL_TIMEOUT_MS)
    for (const d of decisions) {
      expect(JSON.stringify(d)).not.toMatch(/updated|suggest|setMode|bypass/)
    }
  })

  it('no answer within the timeout → deny "No answer in Pixel Office (timed out)", logged as timeout', () => {
    const { approvals, lines } = make()
    const respond = vi.fn<(d: PermissionDecision) => void>()
    approvals.submit('r1', payloadOf(), respond)
    vi.advanceTimersByTime(APPROVAL_TIMEOUT_MS - 1)
    expect(respond).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(respond.mock.calls[0][0]).toEqual(denyResponse('timeout'))
    expect(DENY_MESSAGES.timeout).toBe('No answer in Pixel Office (timed out)')
    expect(approvals.pendingCount()).toBe(0)
    expect(lines.at(-1)?.meta).toEqual({
      runId: 'r1',
      decision: 'timeout',
      tool: 'Bash',
      reason: 'timeout'
    })
    expect(approvals.decide('r1', 'req-1', true)).toBe(false)
  })

  it(`at most ${MAX_PENDING_PER_RUN} pending per run: extras are denied at once, other runs unaffected`, () => {
    const { approvals } = make()
    const responses: PermissionDecision[] = []
    for (let i = 0; i < MAX_PENDING_PER_RUN + 2; i++) {
      approvals.submit('r1', payloadOf({ tool_use_id: `t${i}` }), (d) => responses.push(d))
    }
    expect(approvals.pendingFor('r1')).toHaveLength(MAX_PENDING_PER_RUN)
    expect(responses).toEqual([denyResponse('too-many'), denyResponse('too-many')])
    approvals.submit('r2', payloadOf(), (d) => responses.push(d))
    expect(approvals.pendingFor('r2')).toHaveLength(1)
  })

  it('one card per tool-use id: a duplicate is denied', () => {
    const { approvals } = make()
    const dup = vi.fn<(d: PermissionDecision) => void>()
    approvals.submit('r1', payloadOf({ tool_use_id: 'toolu_1' }), () => {})
    approvals.submit('r1', payloadOf({ tool_use_id: 'toolu_1' }), dup)
    expect(dup).toHaveBeenCalledWith(denyResponse('duplicate'))
    expect(approvals.pendingFor('r1')).toHaveLength(1)
  })

  it('INT-4 M2: requests without a tool_use_id (the real CLI) are never deduplicated; the cap bounds them', () => {
    const { approvals } = make()
    const responses: PermissionDecision[] = []
    const same = (): Record<string, unknown> => {
      const payload = payloadOf({ prompt_id: 'p1' })
      delete payload.tool_use_id
      return payload
    }
    for (let i = 0; i < MAX_PENDING_PER_RUN + 1; i++) {
      approvals.submit('r1', same(), (d) => responses.push(d))
    }
    const cards = approvals.pendingFor('r1')
    expect(cards).toHaveLength(MAX_PENDING_PER_RUN)
    expect(new Set(cards.map((c) => c.requestId)).size).toBe(MAX_PENDING_PER_RUN)
    expect(responses).toEqual([denyResponse('too-many')])
  })

  it.each(['AskUserQuestion', 'ExitPlanMode'])(
    '%s is denied at once with a fixed message, no card',
    (tool) => {
      const { approvals, lines } = make()
      const respond = vi.fn<(d: PermissionDecision) => void>()
      const changes = vi.fn()
      approvals.onChange(changes)
      approvals.submit('r1', payloadOf({ tool_name: tool, tool_input: { questions: [] } }), respond)
      expect(respond).toHaveBeenCalledWith(denyResponse('unsupported'))
      expect(approvals.pendingCount()).toBe(0)
      expect(changes).not.toHaveBeenCalled()
      expect(lines.at(-1)?.meta).toEqual({
        runId: 'r1',
        decision: 'deny',
        tool,
        reason: 'unsupported'
      })
    }
  )

  it('stop / end deny every pending request of that run only', () => {
    const { approvals } = make()
    const r1 = vi.fn<(d: PermissionDecision) => void>()
    const r2 = vi.fn<(d: PermissionDecision) => void>()
    approvals.submit('r1', payloadOf({ tool_use_id: 'a' }), r1)
    approvals.submit('r1', payloadOf({ tool_use_id: 'b' }), r1)
    approvals.submit('r2', payloadOf(), r2)
    approvals.denyRun('r1', 'stopped')
    expect(r1.mock.calls.map((c) => c[0])).toEqual([
      denyResponse('stopped'),
      denyResponse('stopped')
    ])
    expect(r2).not.toHaveBeenCalled()
    approvals.denyRun('r2', 'ended')
    expect(r2).toHaveBeenCalledWith(denyResponse('ended'))
    expect(approvals.pendingCount()).toBe(0)
    vi.advanceTimersByTime(APPROVAL_TIMEOUT_MS)
    expect(r1).toHaveBeenCalledTimes(2)
  })

  it('quit denies everything pending and every later request at once', () => {
    const { approvals } = make()
    const before = vi.fn<(d: PermissionDecision) => void>()
    const after = vi.fn<(d: PermissionDecision) => void>()
    approvals.submit('r1', payloadOf(), before)
    approvals.closeAll()
    approvals.submit('r1', payloadOf(), after)
    expect(before).toHaveBeenCalledWith(denyResponse('quit'))
    expect(after).toHaveBeenCalledWith(denyResponse('quit'))
    expect(approvals.pendingCount()).toBe(0)
  })

  it('a client that went away is cleaned up (no response, card gone, logged as deny)', () => {
    const { approvals, lines } = make()
    const respond = vi.fn<(d: PermissionDecision) => void>()
    const handle = approvals.submit('r1', payloadOf(), respond)
    handle.cancel()
    handle.cancel()
    expect(respond).not.toHaveBeenCalled()
    expect(approvals.pendingCount()).toBe(0)
    expect(lines.filter((l) => l.message === 'approval decided')).toHaveLength(1)
    vi.advanceTimersByTime(APPROVAL_TIMEOUT_MS)
    expect(respond).not.toHaveBeenCalled()
  })

  it('a throwing responder never escapes', () => {
    const { approvals } = make()
    approvals.submit('r1', payloadOf(), () => {
      throw new Error('/Users/me/secret path')
    })
    expect(() => approvals.decide('r1', 'req-1', true)).not.toThrow()
  })

  it('preview: command / file_path / url / pattern, controls and bidi stripped, capped at 300', () => {
    expect(previewOf(payloadOf({ tool_input: { command: 'echo ‮hi\u0007\n there' } }))).toBe(
      'echo hi there'
    )
    expect(previewOf(payloadOf({ tool_input: { file_path: '/a/b.ts', content: 'x' } }))).toBe(
      '/a/b.ts'
    )
    expect(previewOf(payloadOf({ tool_input: { url: 'https://e.test/x' } }))).toBe(
      'https://e.test/x'
    )
    expect(previewOf(payloadOf({ tool_input: { pattern: '**/*.ts' } }))).toBe('**/*.ts')
    expect(previewOf(payloadOf({ tool_input: { command: 42, file_path: '/f' } }))).toBe('/f')
    // INT-5 (sec CC-EPIC-L2): other string fields as `key: value`; nothing to show is marked.
    expect(previewOf(payloadOf({ tool_input: { other: 'x' } }))).toBe('other: x')
    expect(previewOf(payloadOf({ tool_input: 'rm -rf /' }))).toBe(INPUT_NOT_SHOWN)
    expect(previewOf({ tool_name: 'Bash' })).toBe(INPUT_NOT_SHOWN)
    const long = previewOf(payloadOf({ tool_input: { command: 'x'.repeat(10_000) } }))
    expect(long).toHaveLength(APPROVAL_PREVIEW_MAX_CHARS)
    expect(long).toBe(`${'x'.repeat(183)} … ${'x'.repeat(100)} (10000 chars)`)
    const exact = previewOf(payloadOf({ tool_input: { command: 'y'.repeat(300) } }))
    expect(exact).toBe('y'.repeat(300))
    // A cut never splits a surrogate pair.
    const emoji = previewOf(payloadOf({ tool_input: { command: `${'a'.repeat(298)}😀😀😀` } }))
    expect(emoji.length).toBeLessThanOrEqual(APPROVAL_PREVIEW_MAX_CHARS)
    expect(emoji).not.toMatch(/\p{Cs}/u)
    expect(emoji.endsWith('😀😀😀 (301 chars)')).toBe(true)
  })

  it('tool names are sanitised; tool input never reaches any log line', () => {
    const { approvals, lines } = make()
    approvals.submit(
      'r1',
      payloadOf({
        tool_name: 'Ba‮sh',
        tool_input: { command: 'curl https://secret.test/TOKEN123' }
      }),
      () => {}
    )
    expect(approvals.pendingFor('r1')[0].tool).toBe('Bash')
    approvals.decide('r1', 'req-1', false)
    approvals.submit('r1', payloadOf({ tool_input: { command: 'cat ~/.ssh/id_rsa' } }), () => {})
    vi.advanceTimersByTime(APPROVAL_TIMEOUT_MS)
    const text = JSON.stringify(lines)
    expect(text).not.toContain('secret.test')
    expect(text).not.toContain('TOKEN123')
    expect(text).not.toContain('id_rsa')
    for (const line of lines) {
      expect(Object.keys(line.meta ?? {}).sort()).toEqual(['decision', 'reason', 'runId', 'tool'])
      expect(['allow', 'deny', 'timeout']).toContain(line.meta?.decision)
    }
  })

  it('runs:decide checks the request shape; only allow / deny are accepted', () => {
    const decide = vi.fn(() => true)
    const deps = { approvals: { decide } }
    for (const bad of [
      null,
      undefined,
      'allow',
      {},
      { runId: 'r1', requestId: 'q1' },
      { runId: 'r1', requestId: 'q1', decision: 'allow-all' },
      { runId: 'r1', requestId: 'q1', decision: true },
      { runId: '../x', requestId: 'q1', decision: 'allow' },
      { runId: 'r1', requestId: 'q'.repeat(65), decision: 'allow' },
      { runId: 7, requestId: 'q1', decision: 'deny' }
    ]) {
      expect(handleDecideRequest(bad, deps)).toEqual({ ok: false })
    }
    expect(decide).not.toHaveBeenCalled()
    expect(handleDecideRequest({ runId: 'r1', requestId: 'q1', decision: 'allow' }, deps)).toEqual({
      ok: true
    })
    expect(handleDecideRequest({ runId: 'r1', requestId: 'q1', decision: 'deny' }, deps)).toEqual({
      ok: true
    })
    expect(decide.mock.calls).toEqual([
      ['r1', 'q1', true],
      ['r1', 'q1', false]
    ])
  })
})

// ---------------------------------------------------------------------------------------------

describe('server POST /runs/permission', () => {
  let dir: string
  let socketPath: string
  let server: EventServer
  let events: IngestEvent[]
  let tcpPort: number
  let submitted: Array<{ runId: string; respond: (d: PermissionDecision) => void }>
  let cancelled: number

  const start = async (extra: Partial<EventServerOptions> = {}): Promise<void> => {
    server = createEventServer({
      port: 0,
      socketPath,
      token: TOKEN,
      version: '0.0.0',
      onEvent: (event) => events.push(event),
      runPermissions: {
        authorize: (runId, secret) => runId === RUN && sameRunSecret(SECRET, secret),
        submit: (runId, _payload, respond) => {
          submitted.push({ runId, respond })
          return { cancel: () => cancelled++ }
        }
      },
      ...extra
    })
    const status = await server.start()
    tcpPort = status.tcp.state === 'listening' ? status.tcp.port : 0
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'po-srv-'))
    socketPath = join(dir, 's.sock')
    events = []
    submitted = []
    cancelled = 0
    await start()
  })

  afterEach(async () => {
    await server.stop()
    rmSync(dir, { recursive: true, force: true })
  })

  const body = JSON.stringify(payloadOf())

  it('holds the response until decided, then 200 with the decision', async () => {
    const reply = send(socketPath, { headers: runHeaders(), body })
    await waitFor(() => submitted.length === 1)
    let settled = false
    void reply.then(() => (settled = true))
    await sleep(50)
    expect(settled).toBe(false)
    submitted[0].respond(allowResponse())
    expect(await reply).toEqual({ status: 200, body: JSON.stringify(allowResponse()) })
    expect(submitted[0].runId).toBe(RUN)
    expect(cancelled).toBe(0)
  })

  it.each([
    ['no token', runHeaders(RUN, SECRET, null)],
    ['wrong token', runHeaders(RUN, SECRET, 'ff'.repeat(32))],
    ['forged run id', runHeaders('0b8a7c1e-0000-4222-8333-444455556666')],
    ['wrong secret', runHeaders(RUN, 'aa'.repeat(32))],
    ['short secret', runHeaders(RUN, 'e5e5')],
    ['secret in upper case', runHeaders(RUN, SECRET.toUpperCase())],
    ['run id with a slash', runHeaders('../etc')],
    ['no run headers', { 'X-Pixel-Office-Token': TOKEN }]
  ])('%s → 403, never submitted', async (_label, headers) => {
    expect((await send(socketPath, { headers, body })).status).toBe(403)
    expect(submitted).toHaveLength(0)
  })

  it('is not served on the TCP listener (404)', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({
        host: '127.0.0.1',
        port: tcpPort,
        method: 'POST',
        path: '/runs/permission',
        headers: {
          Host: `127.0.0.1:${tcpPort}`,
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(body)),
          ...runHeaders()
        },
        agent: false
      })
      req.on('response', (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      req.on('error', reject)
      req.end(body)
    })
    expect(status).toBe(404)
    expect(submitted).toHaveLength(0)
  })

  it('404 when the server has no approvals', async () => {
    await server.stop()
    server = createEventServer({
      port: 0,
      socketPath,
      token: TOKEN,
      version: '0.0.0',
      onEvent: () => {}
    })
    await server.start()
    expect((await send(socketPath, { headers: runHeaders(), body })).status).toBe(404)
  })

  it('a body over 64 KiB → 413 (declared or streamed), never submitted', async () => {
    const big = JSON.stringify(
      payloadOf({ tool_input: { command: 'x'.repeat(MAX_PERMISSION_BODY_BYTES) } })
    )
    expect((await send(socketPath, { headers: runHeaders(), body: big })).status).toBe(413)
    const streamed = await send(socketPath, {
      headers: { ...runHeaders(), 'Transfer-Encoding': 'chunked' },
      body: big
    }).catch(() => ({ status: 413, body: '' }))
    expect(streamed.status).toBe(413)
    expect(submitted).toHaveLength(0)
  })

  it.each([
    ['not JSON', 'nope'],
    ['an array', '[]'],
    ['another hook event', JSON.stringify(payloadOf({ hook_event_name: 'PreToolUse' }))],
    ['no tool name', JSON.stringify(payloadOf({ tool_name: undefined }))],
    ['empty tool name', JSON.stringify(payloadOf({ tool_name: '' }))]
  ])('%s → 400, never submitted', async (_label, text) => {
    expect((await send(socketPath, { headers: runHeaders(), body: text })).status).toBe(400)
    expect(submitted).toHaveLength(0)
  })

  it('a client that disconnects before the answer is cancelled', async () => {
    const req = request({
      socketPath,
      method: 'POST',
      path: '/runs/permission',
      headers: {
        Host: 'localhost',
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(body)),
        ...runHeaders()
      },
      agent: false
    })
    req.on('error', () => undefined)
    req.end(body)
    await waitFor(() => submitted.length === 1)
    req.destroy()
    await waitFor(() => cancelled === 1)
    // A late answer goes nowhere and does not throw.
    expect(() => submitted[0].respond(allowResponse())).not.toThrow()
  })

  it('/events keeps answering 202 at once while a permission request is held', async () => {
    const held = send(socketPath, { headers: runHeaders(), body })
    await waitFor(() => submitted.length === 1)
    const started = Date.now()
    const event = await send(socketPath, {
      path: '/events',
      headers: { 'X-Pixel-Office-Token': TOKEN },
      body: JSON.stringify({
        hook_event_name: 'PreToolUse',
        session_id: 'term-1',
        tool_name: 'Bash'
      })
    })
    expect(event.status).toBe(202)
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(events.map((e) => e.sessionId)).toEqual(['term-1'])
    submitted[0].respond(denyResponse('user'))
    expect((await held).status).toBe(200)
  })
})

// ---------------------------------------------------------------------------------------------

class FakeChild extends EventEmitter {
  pid = 4343
  stdout = new PassThrough()
  stderr = new PassThrough()
  kill = vi.fn(() => true)
}

function fakeSpawn(
  children: FakeChild[],
  calls: Array<{ args: string[]; env: NodeJS.ProcessEnv }>
): SpawnFn {
  return vi.fn((_file, args, options) => {
    calls.push({ args, env: options.env as NodeJS.ProcessEnv })
    const child = new FakeChild()
    children.push(child)
    queueMicrotask(() => child.emit('spawn'))
    return child as unknown as ChildProcess
  })
}

describe('manager: run secret, settings, end hook, closing flag', () => {
  it('each run gets its own 64-hex secret in env only (not argv, not the view); settings before --', async () => {
    const children: FakeChild[] = []
    const calls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = []
    const manager = createRunManager({
      cli: stubCli(),
      spawn: fakeSpawn(children, calls),
      kill: () => {},
      groupAlive: () => false,
      env: { PATH: '/usr/bin' },
      settings: () => '{"hooks":{}}'
    })
    const a = (await manager.start({ cwd: '/p', task: 'one' })) as { runId: string }
    const b = (await manager.start({ cwd: '/p', task: 'two' })) as { runId: string }
    const [ea, eb] = calls.map((call) => call.env)
    expect(ea[RUN_SECRET_ENV]).toMatch(/^[0-9a-f]{64}$/)
    expect(eb[RUN_SECRET_ENV]).toMatch(/^[0-9a-f]{64}$/)
    expect(ea[RUN_SECRET_ENV]).not.toBe(eb[RUN_SECRET_ENV])
    expect(Object.keys(ea).sort()).toEqual(['PATH', RUN_ID_ENV, RUN_SECRET_ENV].sort())
    expect(calls[0].args.join(' ')).not.toContain(ea[RUN_SECRET_ENV]!)
    expect(calls[0].args.slice(4)).toEqual(['--settings', '{"hooks":{}}', '--', 'one'])
    expect(JSON.stringify(manager.list())).not.toContain(ea[RUN_SECRET_ENV]!)
    expect(manager.verifyRunSecret(a.runId, ea[RUN_SECRET_ENV]!)).toBe(true)
    expect(manager.verifyRunSecret(a.runId, eb[RUN_SECRET_ENV]!)).toBe(false)
    expect(manager.verifyRunSecret(b.runId, eb[RUN_SECRET_ENV]!)).toBe(true)
    expect(manager.verifyRunSecret('nope', ea[RUN_SECRET_ENV]!)).toBe(false)
    expect(manager.verifyRunSecret(a.runId, '')).toBe(false)
    // Stopped → no longer accepted (its requests are denied, new ones refused).
    manager.stop(a.runId)
    expect(manager.verifyRunSecret(a.runId, ea[RUN_SECRET_ENV]!)).toBe(false)
    // Ended → refused too.
    children[1].emit('exit', 0)
    children[1].emit('close', 0)
    expect(manager.verifyRunSecret(b.runId, eb[RUN_SECRET_ENV]!)).toBe(false)
  })

  it('without settings (socket not listening) the run starts without --settings and warns', async () => {
    const calls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = []
    const { logger, lines } = recordingLogger()
    const manager = createRunManager({
      cli: stubCli(),
      spawn: fakeSpawn([], calls),
      kill: () => {},
      groupAlive: () => false,
      settings: () => undefined,
      logger
    })
    await manager.start({ cwd: '/p', task: 't' })
    expect(calls[0].args).not.toContain('--settings')
    expect(lines.some((l) => l.message === 'run started without the approval hook')).toBe(true)
  })

  it('onEnded runs once per ended run; a throwing onStop / onEnded logs fixed text only (CC-US004-I2)', async () => {
    const children: FakeChild[] = []
    const { logger, lines } = recordingLogger()
    const onEnded = vi.fn<(id: string) => void>(() => {
      throw new Error('/Users/me/project: cat ~/.ssh/id_rsa')
    })
    const manager = createRunManager({
      cli: stubCli(),
      spawn: fakeSpawn(children, []),
      kill: () => {},
      groupAlive: () => false,
      onStop: () => {
        throw new Error('/Users/me/project: rm -rf build')
      },
      onEnded,
      logger
    })
    const { runId } = (await manager.start({ cwd: '/p', task: 't' })) as { runId: string }
    await Promise.resolve()
    manager.stop(runId)
    children[0].emit('exit', null)
    children[0].emit('close', null)
    expect(onEnded).toHaveBeenCalledTimes(1)
    expect(onEnded).toHaveBeenCalledWith(runId)
    expect(manager.list()[0].status).toBe('stopped')
    const text = JSON.stringify(lines)
    expect(text).not.toContain('/Users/me')
    expect(text).not.toContain('id_rsa')
    expect(lines).toContainEqual({
      level: 'error',
      message: 'run stop hook failed',
      meta: { runId }
    })
    expect(lines).toContainEqual({
      level: 'error',
      message: 'run end hook failed',
      meta: { runId }
    })
  })

  it('QA m1: quit (stopAll) during the CLI check → refused `closing`, nothing spawned', async () => {
    let release: (value: CliCheck) => void = () => {}
    const spawnFn = vi.fn() as unknown as SpawnFn
    const manager = createRunManager({
      cli: {
        resolve: () => new Promise<CliCheck>((resolve) => (release = resolve)),
        invalidate: () => {}
      },
      spawn: spawnFn,
      kill: () => {},
      groupAlive: () => false
    })
    const pending = manager.start({ cwd: '/p', task: 't' })
    await manager.stopAll()
    release(OK_CLI)
    expect(await pending).toEqual({ ok: false, error: 'closing', message: RUN_MESSAGES.closing })
    expect(spawnFn).not.toHaveBeenCalled()
    // And any start after quit began is refused before the CLI check.
    expect(await manager.start({ cwd: '/p', task: 't' })).toMatchObject({ error: 'closing' })
    expect(manager.list()).toEqual([])
  })
})

describe('snapshot: RunView.pending', () => {
  it('copies pending approvals field by field and omits an empty list', () => {
    const run: RunView = {
      id: 'r1',
      projectName: 'p',
      status: 'running',
      startedAt: 1,
      pending: [
        Object.assign(
          { requestId: 'q1', tool: 'Bash', preview: 'ls', deadline: 9 },
          { extra: 'dropped' }
        )
      ]
    }
    const idle: RunView = {
      id: 'r2',
      projectName: 'p',
      status: 'running',
      startedAt: 1,
      pending: []
    }
    const snap = toSnapshot({ sessions: {}, updatedAt: 0 }, undefined, undefined, {
      list: () => [run, idle],
      isAppRun: () => false
    })
    expect(snap.runs?.[0].pending).toEqual([
      { requestId: 'q1', tool: 'Bash', preview: 'ls', deadline: 9 }
    ])
    expect(snap.runs?.[1]).not.toHaveProperty('pending')
  })
})

// ---------------------------------------------------------------------------------------------

describe('integration: fake CLI → per-run hook → /runs/permission → approvals → decision', () => {
  let dir: string
  let socketPath: string
  let tokenPath: string
  let recordPath: string
  let server: EventServer
  let manager: RunManager
  let approvals: Approvals
  let lines: LogLine[]
  let events: IngestEvent[]

  const setup = async (fakeEnv: NodeJS.ProcessEnv, approvalTimeoutMs = 60_000): Promise<void> => {
    const recorded = recordingLogger()
    lines = recorded.lines
    approvals = createApprovals({ timeoutMs: approvalTimeoutMs, logger: recorded.logger })
    const settings = buildRunSettings({ tokenPath, socketPath, approvalTimeoutMs })
    manager = createRunManager({
      cli: stubCli(),
      env: { ...process.env, FAKE_CLAUDE_RECORD: recordPath, ...fakeEnv },
      settings: () => settings,
      // Known here so forged / replayed requests can be built; random in the app.
      newSecret: () => SECRET,
      onStop: (runId) => approvals.denyRun(runId, 'stopped'),
      onEnded: (runId) => approvals.denyRun(runId, 'ended'),
      logger: recorded.logger
    })
    server = createEventServer({
      port: 0,
      socketPath,
      token: TOKEN,
      version: '0.0.0',
      onEvent: (event) => events.push(event),
      runPermissions: {
        authorize: (runId, secret) => manager.verifyRunSecret(runId, secret),
        submit: (runId, payload, respond) => approvals.submit(runId, payload, respond)
      }
    })
    await server.start()
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'po-int-'))
    socketPath = join(dir, 's.sock')
    tokenPath = join(dir, 'token')
    recordPath = join(dir, 'record.json')
    writeFileSync(tokenPath, `${TOKEN}\n`)
    events = []
  })

  afterEach(async () => {
    approvals?.closeAll()
    await manager?.stopAll()
    manager?.killAllNow()
    await server?.stop()
    rmSync(dir, { recursive: true, force: true })
  })

  const record = (): {
    decisions?: Array<{ behavior: string; message?: string } | null>
    argv: string[]
    hookTimeout?: number
    runSecretLength: number
  } => JSON.parse(readFileSync(recordPath, 'utf8'))

  const runOf = (runId: string): RunView => manager.list().find((run) => run.id === runId)!
  const ended = (runId: string) => (): boolean =>
    ['done', 'failed', 'stopped'].includes(runOf(runId).status)

  const startRun = async (): Promise<string> => {
    const result = await manager.start({ cwd: dir, task: 'do it' })
    if (!result.ok) throw new Error(result.error)
    return result.runId
  }

  it('Allow reaches the CLI: the tool "runs"; argv carries --settings, env the secret', async () => {
    await setup({ FAKE_CLAUDE_SCENARIO: 'permission' })
    const runId = await startRun()
    await waitFor(() => approvals.pendingFor(runId).length === 1, 10_000, 'card')
    const [card] = approvals.pendingFor(runId)
    expect(card).toMatchObject({ tool: 'Bash', preview: 'ls -la' })
    expect(approvals.decide(runId, card.requestId, true)).toBe(true)
    await waitFor(ended(runId), 10_000, 'run end')
    expect(runOf(runId)).toMatchObject({ status: 'done', summary: 'allowed' })
    const rec = record()
    expect(rec.decisions).toEqual([{ behavior: 'allow' }])
    expect(rec.hookTimeout).toBe(90)
    expect(rec.runSecretLength).toBe(64)
    const at = rec.argv.indexOf('--settings')
    expect(at).toBeGreaterThan(0)
    expect(rec.argv.indexOf('--')).toBe(at + 2)
    expect(lines).toContainEqual({
      level: 'info',
      message: 'approval decided',
      meta: { runId, decision: 'allow', tool: 'Bash' }
    })
    expect(JSON.stringify(lines)).not.toContain('ls -la')
  })

  it('Deny reaches the CLI with the fixed message', async () => {
    await setup({ FAKE_CLAUDE_SCENARIO: 'permission' })
    const runId = await startRun()
    await waitFor(() => approvals.pendingFor(runId).length === 1, 10_000, 'card')
    approvals.decide(runId, approvals.pendingFor(runId)[0].requestId, false)
    await waitFor(ended(runId), 10_000, 'run end')
    expect(record().decisions).toEqual([{ behavior: 'deny', message: DENY_MESSAGES.user }])
    expect(runOf(runId).summary).toBe(`denied: ${DENY_MESSAGES.user}`)
  })

  it('no answer → the timeout denial reaches the CLI', async () => {
    await setup({ FAKE_CLAUDE_SCENARIO: 'permission' }, 400)
    const runId = await startRun()
    await waitFor(() => approvals.pendingFor(runId).length === 1, 10_000, 'card')
    await waitFor(ended(runId), 10_000, 'run end')
    expect(record().decisions).toEqual([{ behavior: 'deny', message: DENY_MESSAGES.timeout }])
    expect(lines.some((l) => l.meta?.decision === 'timeout')).toBe(true)
    expect(approvals.pendingCount()).toBe(0)
  })

  it('Stop with a pending approval: denied and gone, run stopped', async () => {
    await setup({ FAKE_CLAUDE_SCENARIO: 'permission' })
    const runId = await startRun()
    await waitFor(() => approvals.pendingFor(runId).length === 1, 10_000, 'card')
    expect(manager.stop(runId)).toBe(true)
    expect(approvals.pendingCount()).toBe(0)
    await waitFor(ended(runId), 5_000, 'run end')
    expect(runOf(runId).status).toBe('stopped')
    expect(lines).toContainEqual({
      level: 'info',
      message: 'approval decided',
      meta: { runId, decision: 'deny', tool: 'Bash', reason: 'stopped' }
    })
  })

  it('quit with a pending approval: denied, the run stops, later requests are refused', async () => {
    await setup({ FAKE_CLAUDE_SCENARIO: 'permission' })
    const runId = await startRun()
    await waitFor(() => approvals.pendingFor(runId).length === 1, 10_000, 'card')
    approvals.closeAll()
    expect(approvals.pendingCount()).toBe(0)
    await manager.stopAll()
    expect(ended(runId)()).toBe(true)
    expect(await manager.start({ cwd: dir, task: 'again' })).toMatchObject({ error: 'closing' })
  })

  it(`${MAX_PENDING_PER_RUN + 1} requests at once: ${MAX_PENDING_PER_RUN} cards, the extra denied`, async () => {
    await setup({
      FAKE_CLAUDE_SCENARIO: 'permission',
      FAKE_CLAUDE_PERMISSION_COUNT: String(MAX_PENDING_PER_RUN + 1)
    })
    const runId = await startRun()
    await waitFor(
      () =>
        approvals.pendingFor(runId).length === MAX_PENDING_PER_RUN &&
        lines.some((l) => l.meta?.decision === 'deny'),
      15_000,
      'cards'
    )
    for (const card of approvals.pendingFor(runId)) approvals.decide(runId, card.requestId, true)
    await waitFor(ended(runId), 15_000, 'run end')
    const decisions = record().decisions!
    expect(decisions.filter((d) => d?.behavior === 'allow')).toHaveLength(MAX_PENDING_PER_RUN)
    expect(decisions.filter((d) => d?.message === DENY_MESSAGES['too-many'])).toHaveLength(1)
  })

  it('INT-4 M2: like the real CLI (no tool_use_id), identical requests each get their own card', async () => {
    await setup({ FAKE_CLAUDE_SCENARIO: 'permission', FAKE_CLAUDE_PERMISSION_COUNT: '3' })
    const runId = await startRun()
    await waitFor(() => approvals.pendingFor(runId).length === 3, 15_000, 'cards')
    for (const card of approvals.pendingFor(runId)) {
      expect(card).toMatchObject({ tool: 'Bash', preview: 'ls -la' })
      approvals.decide(runId, card.requestId, true)
    }
    await waitFor(ended(runId), 15_000, 'run end')
    expect(record().decisions).toEqual([
      { behavior: 'allow' },
      { behavior: 'allow' },
      { behavior: 'allow' }
    ])
    expect(lines.some((l) => l.meta?.decision === 'deny')).toBe(false)
  })

  it('M2: a tool_use_id, when present, still dedupes: the same id twice → one card, one denied', async () => {
    await setup({
      FAKE_CLAUDE_SCENARIO: 'permission',
      FAKE_CLAUDE_PERMISSION_COUNT: '2',
      FAKE_CLAUDE_PERMISSION_TOOL_USE_ID: 'same'
    })
    const runId = await startRun()
    await waitFor(
      () =>
        approvals.pendingFor(runId).length === 1 && lines.some((l) => l.meta?.decision === 'deny'),
      15_000,
      'card + duplicate'
    )
    approvals.decide(runId, approvals.pendingFor(runId)[0].requestId, true)
    await waitFor(ended(runId), 15_000, 'run end')
    const decisions = record().decisions!
    expect(decisions.filter((d) => d?.behavior === 'allow')).toHaveLength(1)
    expect(decisions.filter((d) => d?.message === DENY_MESSAGES.duplicate)).toHaveLength(1)
  })

  it('AskUserQuestion is denied at once and never shown', async () => {
    await setup({
      FAKE_CLAUDE_SCENARIO: 'permission',
      FAKE_CLAUDE_PERMISSION_TOOL: 'AskUserQuestion',
      FAKE_CLAUDE_PERMISSION_INPUT: '{"questions":[]}'
    })
    const changes = vi.fn()
    approvals.onChange(changes)
    const runId = await startRun()
    await waitFor(ended(runId), 10_000, 'run end')
    expect(record().decisions).toEqual([{ behavior: 'deny', message: DENY_MESSAGES.unsupported }])
    expect(changes).not.toHaveBeenCalled()
  })

  it('forged run id / wrong secret / no token → 403, no card; replay after a decision / end → 403', async () => {
    await setup({ FAKE_CLAUDE_SCENARIO: 'permission' })
    const runId = await startRun()
    await waitFor(() => approvals.pendingFor(runId).length === 1, 10_000, 'card')
    const [card] = approvals.pendingFor(runId)
    const body = JSON.stringify(payloadOf({ tool_use_id: 'toolu_forged' }))
    const forged = [
      runHeaders('0b8a7c1e-9999-4222-8333-444455556666', SECRET),
      runHeaders(runId, 'aa'.repeat(32)),
      runHeaders(runId, SECRET, null),
      runHeaders(runId, SECRET, 'ff'.repeat(32))
    ]
    for (const headers of forged) {
      expect((await send(socketPath, { headers, body })).status).toBe(403)
    }
    expect(approvals.pendingFor(runId)).toEqual([card])
    approvals.decide(runId, card.requestId, true)
    // Replaying the decision is a no-op.
    expect(approvals.decide(runId, card.requestId, false)).toBe(false)
    expect(
      handleDecideRequest({ runId, requestId: card.requestId, decision: 'deny' }, { approvals })
    ).toEqual({ ok: false })
    await waitFor(ended(runId), 10_000, 'run end')
    expect(record().decisions).toEqual([{ behavior: 'allow' }])
    // The run's real id + secret are refused once it ended.
    expect(manager.verifyRunSecret(runId, SECRET)).toBe(false)
    const replay = await send(socketPath, { headers: runHeaders(runId, SECRET), body })
    expect(replay.status).toBe(403)
    expect(approvals.pendingCount()).toBe(0)
  })

  it('a terminal session (global hook path) is unaffected while an approval waits', async () => {
    await setup({ FAKE_CLAUDE_SCENARIO: 'permission' })
    const runId = await startRun()
    await waitFor(() => approvals.pendingFor(runId).length === 1, 10_000, 'card')
    const globalHook = buildHookCommand({ tokenPath, socketPath })
    const startedAt = Date.now()
    const result = await runSh(
      globalHook,
      JSON.stringify({
        hook_event_name: 'PermissionRequest',
        session_id: 'terminal-1',
        tool_name: 'Bash'
      }),
      { PATH: '/usr/bin:/bin' }
    )
    expect(result).toMatchObject({ code: 0, stdout: '' })
    expect(Date.now() - startedAt).toBeLessThan(1_500)
    await waitFor(() => events.some((e) => e.sessionId === 'terminal-1'), 2_000, 'terminal event')
    // Its request never became a card; only the run's one is pending.
    expect(approvals.pendingCount()).toBe(1)
    approvals.decide(runId, approvals.pendingFor(runId)[0].requestId, false)
    await waitFor(ended(runId), 10_000, 'run end')
  })
})

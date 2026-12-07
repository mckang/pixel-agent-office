// event-ingest US-003 (QA): risk paths of the generated hook command beyond the story's gating
// tests: the user's ~/.curlrc, other shells, empty / closed / oversized stdin, concurrent bursts,
// proxy env vars, marker false positives, and commandHead display regressions (EI-US002-L3).
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildHookCommand, HOOK_MARKER, isPixelOfficeHook } from '../../src/main/hooks/command'
import { targetOf } from '../../src/main/ingest/schema'
import { createEventServer } from '../../src/main/server'
import type { IngestEvent } from '../../src/shared/types'

const TOKEN = 'cd'.repeat(32)
const SAMPLE = readFileSync(
  join(import.meta.dirname, '..', 'fixtures', 'hooks', 'pre-tool-use-bash.json'),
  'utf8'
)

interface RunResult {
  code: number | null
  stdout: string
  stderr: string
  ms: number
}

/**
 * Wall time of `runHook(command, …)` minus the fastest of BASELINE_SAMPLES bare `exit 0` runs made
 * the same way right before it (one spiked baseline cannot hide hook time, QA-US007-F4): the hook's own cost, so process-creation latency on a loaded machine cannot fail a timing
 * gate while a slow hook (curl retries, waits) still does (US-007 M2).
 */
const BASELINE_SAMPLES = 3

async function hookCost(
  command: string,
  input: string | null,
  options: { shell?: string; env?: NodeJS.ProcessEnv } = {}
): Promise<RunResult & { cost: number }> {
  let baseline = Infinity
  for (let i = 0; i < BASELINE_SAMPLES; i++) {
    baseline = Math.min(baseline, (await runHook('exit 0', input, options)).ms)
  }
  const result = await runHook(command, input, options)
  return { ...result, cost: Math.max(0, result.ms - baseline) }
}

function runHook(
  command: string,
  input: string | null,
  options: { shell?: string; env?: NodeJS.ProcessEnv; closeStdin?: boolean } = {}
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const started = performance.now()
    const child = spawn(options.shell ?? '/bin/sh', ['-c', command], {
      env: options.env ?? process.env,
      // 'ignore' gives /dev/null; a closed fd 0 is spawned through `sh -c '... <&-'` below.
      stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    child.stdout!.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')))
    child.stderr!.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')))
    child.stdin?.on('error', () => undefined)
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout, stderr, ms: performance.now() - started }))
    if (input !== null) child.stdin!.end(input)
  })
}

function expectSilent(result: RunResult): void {
  expect(result.code).toBe(0)
  expect(result.stdout).toBe('')
  expect(result.stderr).toBe('')
}

describe('generated command: environment and stdin risks', () => {
  let dir: string
  let tokenPath: string
  let socketPath: string
  let command: string
  const cleanups: (() => Promise<void> | void)[] = []

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'po qa$'))
    tokenPath = join(dir, 'token')
    socketPath = join(dir, 'pixel.sock')
    writeFileSync(tokenPath, `${TOKEN}\n`, { mode: 0o600 })
    command = buildHookCommand({ tokenPath, socketPath })
  })

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
    rmSync(dir, { recursive: true, force: true })
  })

  async function startRecorder(): Promise<{ token: unknown; body: string }[]> {
    const requests: { token: unknown; body: string }[] = []
    const server: HttpServer = createHttpServer((req, res) => {
      let body = ''
      req.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')))
      req.on('end', () => {
        requests.push({ token: req.headers['x-pixel-office-token'], body })
        res.writeHead(202).end('{"accepted":true}')
      })
    })
    await new Promise<void>((resolve) => server.listen(socketPath, resolve))
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
    return requests
  }

  async function startApp(): Promise<IngestEvent[]> {
    const events: IngestEvent[] = []
    const server = createEventServer({
      port: 0,
      socketPath,
      token: TOKEN,
      version: 'qa',
      now: () => 0,
      onEvent: (event) => events.push(event)
    })
    await server.start()
    cleanups.push(() => server.stop())
    return events
  }

  // QA-US003-M1 (fixed with `/usr/bin/curl -q`): curl used to run without -q, so the user's
  // ~/.curlrc (found via CURL_HOME, XDG_CONFIG_HOME or HOME) was applied. A `--retry` there turned
  // "app closed" into seconds; a `--trace-ascii` there wrote the token and the raw event body
  // (prompts) to a file.
  it('a user .curlrc with --retry does not slow down the app-closed case', async () => {
    const curlHome = join(dir, 'curlhome')
    execFileSync('/bin/mkdir', [curlHome])
    writeFileSync(join(curlHome, '.curlrc'), '--retry 3\n--retry-all-errors\n--retry-delay 1\n')
    const result = await hookCost(command, SAMPLE, {
      env: { ...process.env, CURL_HOME: curlHome }
    })
    expectSilent(result)
    expect(result.cost).toBeLessThanOrEqual(250)
  }, 10_000)

  it('a user .curlrc with --trace-ascii cannot write the token or the event body to disk', async () => {
    await startRecorder()
    const curlHome = join(dir, 'curlhome')
    const trace = join(dir, 'trace.txt')
    execFileSync('/bin/mkdir', [curlHome])
    writeFileSync(join(curlHome, '.curlrc'), `--trace-ascii "${trace}"\n`)
    const result = await runHook(command, SAMPLE, { env: { ...process.env, CURL_HOME: curlHome } })
    expectSilent(result)
    expect(existsSync(trace)).toBe(false)
  })

  it('proxy environment variables do not divert the socket request', async () => {
    const requests = await startRecorder()
    const proxy = 'http://127.0.0.1:9'
    const env = { ...process.env, http_proxy: proxy, HTTP_PROXY: proxy, ALL_PROXY: proxy }
    expectSilent(await runHook(command, SAMPLE, { env }))
    expect(requests.map((r) => r.token)).toEqual([TOKEN])
  })

  it.each(['/bin/sh', '/bin/bash', '/bin/dash'])('works the same under %s', async (shell) => {
    const requests = await startRecorder()
    expectSilent(await runHook(command, SAMPLE, { shell }))
    expect(requests).toEqual([{ token: TOKEN, body: SAMPLE }])
  })

  // QA-US003-L2 (fixed): under zsh (MULTIOS) `4<&0 <&3` directly on a piped command made stdin
  // the concatenation of the printf pipe and fd 3 (token line glued to the body, no header). The
  // fd swap now sits inside `{ …; }`, so it is curl's only stdin redirection in every shell.
  it('works the same under /bin/zsh', async () => {
    const requests = await startRecorder()
    expectSilent(await runHook(command, SAMPLE, { shell: '/bin/zsh' }))
    expect(requests).toEqual([{ token: TOKEN, body: SAMPLE }])
  })

  it('stdin from /dev/null and an empty body: exit 0, silent', async () => {
    await startRecorder()
    expectSilent(await runHook(command, null))
    expectSilent(await runHook(command, ''))
  })

  // QA-US003-L1 (fixed): with fd 0 not open at all, `exec 3<&0` was a fatal redirection error for
  // the special builtin `exec` (exit 1, "Bad file descriptor"). The command now checks
  // `[ -e /dev/fd/0 ]` first and exits 0 quietly.
  it('stdin closed entirely (fd 0 not open): exit 0, silent', async () => {
    await startRecorder()
    const wrapped = `/bin/sh -c '${command.replaceAll("'", `'\\''`)}' <&-`
    expectSilent(await runHook(wrapped, null))
  })

  // US-007 M2: the unit-suite flake was this check. Under parallel load `[ -e /dev/fd/0 ]` was
  // occasionally false for an open stdin pipe and the hook exited 0 without sending (the burst
  // test below then missed one event). The command now confirms with a dup of fd 0. Forcing the
  // stat check to fail makes that path deterministic.
  it('a spurious /dev/fd/0 miss still delivers (dup fallback), and a closed fd 0 still exits quietly', async () => {
    const requests = await startRecorder()
    expect(command).toContain('[ -e /dev/fd/0 ] || (exec 3<&0) 2>/dev/null || exit 0')
    const forced = command.replace('[ -e /dev/fd/0 ]', 'false')
    expect(forced).not.toBe(command)
    for (const shell of ['/bin/sh', '/bin/bash', '/bin/dash', '/bin/zsh']) {
      expectSilent(await runHook(forced, SAMPLE, { shell }))
      const wrapped = `${shell} -c '${forced.replaceAll("'", `'\\''`)}' <&-`
      expectSilent(await runHook(wrapped, null))
    }
    expect(requests).toEqual(Array.from({ length: 4 }, () => ({ token: TOKEN, body: SAMPLE })))
  })

  it('a body over the 256 KB limit is refused by the app but the hook stays fast and silent', async () => {
    const events = await startApp()
    const big = JSON.stringify({
      hook_event_name: 'Stop',
      session_id: 'big',
      pad: 'x'.repeat(300_000)
    })
    const result = await hookCost(command, big)
    expectSilent(result)
    expect(result.cost).toBeLessThanOrEqual(500)
    expect(events).toHaveLength(0)
    expectSilent(await runHook(command, SAMPLE))
    expect(events).toHaveLength(1)
  })

  it('20 concurrent hook processes are all delivered and silent', async () => {
    const events = await startApp()
    const bodies = Array.from({ length: 20 }, (_, i) =>
      JSON.stringify({ hook_event_name: 'Stop', session_id: `burst-${i}` })
    )
    const results = await Promise.all(bodies.map((body) => runHook(command, body)))
    for (const result of results) expectSilent(result)
    expect(events.map((e) => e.sessionId).sort()).toEqual(bodies.map((_, i) => `burst-${i}`).sort())
  })
})

describe('isPixelOfficeHook: no false positives on user commands mentioning the marker', () => {
  it.each([
    `echo "${HOOK_MARKER}"`,
    `echo '${HOOK_MARKER}'`,
    `notify --tag "x ${HOOK_MARKER}"`,
    `say "done ${HOOK_MARKER} "`,
    `echo \\${HOOK_MARKER}`,
    `x ${HOOK_MARKER} extra`,
    `x #pixel-office-hook v1`,
    `x # pixel-office-hook v`,
    `x # pixel-office-hook V1`
  ])('%s is not ours', (command) => {
    expect(isPixelOfficeHook({ type: 'command', command })).toBe(false)
    expect(isPixelOfficeHook({ hooks: [{ type: 'command', command }] })).toBe(false)
  })

  it('a group with ours plus a user handler is reported as containing ours', () => {
    const ours = buildHookCommand({ tokenPath: '/t', socketPath: '/s' })
    const group = {
      hooks: [
        { type: 'command', command: 'say hi' },
        { type: 'command', command: ours }
      ]
    }
    expect(isPixelOfficeHook(group)).toBe(true)
  })
})

describe('commandHead (EI-US002-L3) keeps common commands readable', () => {
  const vcs = ['g', 'it'].join('')
  it.each([
    ['npm run test', 'npm run'],
    [`${vcs} status`, `${vcs} status`],
    ['ls -la', 'ls'],
    ['cd src && npm test', 'cd src'],
    ['FOO=bar npm run x', 'npm run'],
    ['./run.sh --x', './run.sh'],
    ['A=1 B=2 make build', 'make build'],
    ['make&&make install', 'make'],
    ['npm test; echo done', 'npm']
  ])('%s → %s', (command, expected) => {
    expect(targetOf('Bash', { command })).toBe(expected)
  })
})

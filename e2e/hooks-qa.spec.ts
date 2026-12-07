// event-ingest US-003 (QA): the generated hook command against the BUILT app, run the way Claude
// Code runs a shell-form command hook (`/bin/sh -c`, event JSON on stdin). userData has a space,
// a single quote and a `$` so quoting is exercised for real. Covers: healthy delivery to the
// Debug log, a burst of concurrent hooks, a body over the 256 KB limit, the app hung (SIGSTOP:
// the kernel still accepts into the backlog, nobody answers) and the app closed.
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { buildHookCommand } from '../src/main/hooks/command'
import {
  launchApp,
  type LaunchedApp,
  listeningStatus,
  openDrawer,
  projectRoot,
  socketPathOf
} from './helpers'

const FIXTURE = readFileSync(
  join(projectRoot, 'tests', 'fixtures', 'hooks', 'pre-tool-use-bash.json'),
  'utf8'
)

interface HookRun {
  code: number | null
  stdout: string
  stderr: string
  ms: number
}

function runHook(command: string, input: string): Promise<HookRun> {
  return new Promise((resolve, reject) => {
    const started = performance.now()
    const child = spawn('/bin/sh', ['-c', command], { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')))
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')))
    child.stdin.on('error', () => undefined)
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout, stderr, ms: performance.now() - started }))
    child.stdin.end(input)
  })
}

function expectSilent(runs: HookRun[]): void {
  for (const run of runs) {
    expect(run.code).toBe(0)
    expect(run.stdout).toBe('')
    expect(run.stderr).toBe('')
  }
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]!
}

function event(name: string, session: string): string {
  return JSON.stringify({
    hook_event_name: name,
    session_id: session,
    cwd: '/tmp/hooks-qa',
    tool_name: 'Bash',
    tool_input: { command: 'ls' }
  })
}

let launched: LaunchedApp | undefined
let parent: string | undefined
let stoppedPid: number | undefined

test.afterEach(async () => {
  if (stoppedPid !== undefined) process.kill(stoppedPid, 'SIGCONT')
  stoppedPid = undefined
  await launched?.dispose()
  launched = undefined
  if (parent) rmSync(parent, { recursive: true, force: true })
  parent = undefined
})

async function start(): Promise<{ window: Page; command: string; userDataDir: string }> {
  parent = mkdtempSync(join(tmpdir(), 'po-hk-'))
  const userDataDir = join(parent, "U p's $x")
  mkdirSync(userDataDir)
  launched = await launchApp({ userDataDir })
  const socketPath = socketPathOf(userDataDir)
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(listeningStatus(launched.port, socketPath))
  await openDrawer(window)
  const command = buildHookCommand({ tokenPath: join(userDataDir, 'token'), socketPath })
  return { window, command, userDataDir }
}

test('healthy app: the generated command delivers the fixture to the Debug log, silently @perf', async () => {
  const { window, command } = await start()
  const runs: HookRun[] = []
  for (let n = 0; n < 5; n++) runs.push(await runHook(command, FIXTURE))
  expectSilent(runs)
  expect(median(runs.map((r) => r.ms)), runs.map((r) => r.ms).join(',')).toBeLessThanOrEqual(200)
  await expect(window.locator('.debug-log-row')).toHaveCount(5)
  await expect(window.locator('.debug-log-name').first()).toHaveText('PreToolUse')
})

test('20 concurrent hook processes are all delivered and all silent', async () => {
  const { window, command } = await start()
  const sessions = Array.from({ length: 20 }, (_, i) => `burst-${i}`)
  const runs = await Promise.all(sessions.map((s) => runHook(command, event('Stop', s))))
  expectSilent(runs)
  await expect(window.locator('.debug-log-row')).toHaveCount(20)
})

test('a body over 256 KB is rejected by the app but the hook still exits 0 quickly @perf', async () => {
  const { window, command } = await start()
  const big = JSON.stringify({
    hook_event_name: 'Stop',
    session_id: 'big',
    pad: 'x'.repeat(300_000)
  })
  const run = await runHook(command, big)
  expectSilent([run])
  expect(run.ms).toBeLessThanOrEqual(500)
  // The app is still healthy afterwards.
  expectSilent([await runHook(command, event('Stop', 'after-big'))])
  await expect(window.locator('.debug-log-row')).toHaveCount(1)
})

test('hung app (main process stopped): exit 0, silent, bounded by curl -m 1 @perf', async () => {
  const { window, command } = await start()
  // Prove the path works, then freeze the app: the socket keeps accepting into the backlog.
  expectSilent([await runHook(command, event('Stop', 'before-hang'))])
  await expect(window.locator('.debug-log-row')).toHaveCount(1)
  stoppedPid = launched!.app.process().pid!
  process.kill(stoppedPid, 'SIGSTOP')
  const runs: HookRun[] = []
  for (let n = 0; n < 3; n++) runs.push(await runHook(command, FIXTURE))
  process.kill(stoppedPid, 'SIGCONT')
  stoppedPid = undefined
  expectSilent(runs)
  for (const run of runs) expect(run.ms).toBeLessThanOrEqual(1200)
})

test('closed app (socket removed on quit, token left): exit 0, silent, ≤ 100 ms median @perf', async () => {
  const { command } = await start()
  await launched!.app.close()
  const runs: HookRun[] = []
  for (let n = 0; n < 5; n++) runs.push(await runHook(command, FIXTURE))
  expectSilent(runs)
  expect(median(runs.map((r) => r.ms)), runs.map((r) => r.ms).join(',')).toBeLessThanOrEqual(100)
})

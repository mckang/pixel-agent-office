// command-center US-004: stop a run, and runs never leak. The built app is pointed at the fake
// CLI (tests/fixtures/fake-claude.mjs) through the test-only gate (unpackaged + scene probe); no
// real model call is ever made. The idle limit is shortened through the same gate
// (PIXEL_OFFICE_TEST_RUN_IDLE_MS) so the stuck flag shows in seconds.
// - AC1: Stop → the run and its process group end, the row shows `stopped` within 2 s; a second
//   Stop / an unknown or malformed run id is a no-op.
// - AC2: quitting with 2 live runs (each with a TERM-proof child in its group) leaves no process.
// - AC3: no output and no hook event for the idle limit → "No output for 30 min — Stop?"; a hook
//   event of the run's session clears it; the run is never killed by the watchdog.
// - AC4: with 2 live runs, Run is refused with "2 runs at most" (panel and main).
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { PixelOfficeApi } from '../src/shared/types'
import {
  launchApp,
  listeningStatus,
  NO_BREAKS,
  openDrawer,
  postEvent,
  projectRoot,
  readToken,
  socketPathOf,
  type LaunchedApp
} from './helpers'

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'command-center')
const FAKE_CLAUDE = join(projectRoot, 'tests', 'fixtures', 'fake-claude.mjs')
const RUN_SESSION = 'dddddddd-1111-4222-8333-ffffffffffff'
const TERMINAL_SESSION = 'stop-terminal-1'
const PROJECT = 'cc-stop-app'
const IDLE_MS = 1_500

let launched: LaunchedApp | undefined
let workDir = ''
let leftovers: number[] = []

test.beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'pixel-cc-stop-'))
  mkdirSync(join(workDir, PROJECT))
  mkdirSync(join(workDir, 'records'))
  leftovers = []
})

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
  // Never leave a TERM-proof process behind, even when a check failed.
  for (const pid of leftovers) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // gone
    }
  }
  rmSync(workDir, { recursive: true, force: true })
})

const projectDir = (): string => join(workDir, PROJECT)
const recordDir = (): string => join(workDir, 'records')

async function start(env: Record<string, string>): Promise<Page> {
  launched = await launchApp({
    prefs: NO_BREAKS,
    env: {
      PIXEL_OFFICE_TEST_CLAUDE: FAKE_CLAUDE,
      FAKE_CLAUDE_SESSION_ID: RUN_SESSION,
      FAKE_CLAUDE_RECORD_DIR: recordDir(),
      ...env
    }
  })
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(launched.userDataDir))
  )
  await send({
    hook_event_name: 'SessionStart',
    session_id: TERMINAL_SESSION,
    cwd: projectDir(),
    source: 'startup'
  })
  await openDrawer(window)
  return window
}

async function send(body: Record<string, unknown>): Promise<void> {
  const token = readToken(launched!.userDataDir)
  expect((await postEvent(launched!.port, token, body)).status).toBe(202)
}

const panel = (w: Page): Locator => w.getByRole('region', { name: 'Run a task' })
const select = (w: Page): Locator => w.getByLabel('Project', { exact: true })
const taskBox = (w: Page): Locator => w.getByLabel('Task', { exact: true })
const runButton = (w: Page): Locator => w.getByRole('button', { name: 'Run', exact: true })
const runItems = (w: Page): Locator => w.locator('.command-run')
const dialog = (w: Page): Locator => w.getByRole('alertdialog')

async function runTask(w: Page, task: string, { trust = true } = {}): Promise<void> {
  await select(w).focus()
  await expect(select(w).locator('option', { hasText: PROJECT })).toHaveCount(1)
  await select(w).selectOption({ label: `…/${PROJECT}` })
  await taskBox(w).fill(task)
  await expect(runButton(w)).toBeEnabled()
  await runButton(w).click()
  // ADR-011: only the first run in the folder asks.
  if (trust) {
    await dialog(w).getByRole('button', { name: 'Trust & Run' }).click()
    await expect(dialog(w)).toHaveCount(0)
  }
}

interface Seen {
  pid: number
  childPid?: number
  runId: string
}

/** Fake CLI records (one file per run), waiting until `count` exist and parse. */
async function records(count: number): Promise<Seen[]> {
  let out: Seen[] = []
  await expect
    .poll(() => {
      try {
        const files = existsSync(recordDir()) ? readdirSync(recordDir()) : []
        out = files.map((f) => JSON.parse(readFileSync(join(recordDir(), f), 'utf8')) as Seen)
        return out.length
      } catch {
        return -1
      }
    })
    .toBe(count)
  for (const seen of out) leftovers.push(seen.pid, ...(seen.childPid ? [seen.childPid] : []))
  return out
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('AC3 + AC1: idle → stuck hint (a hook event clears it, nothing killed); Stop → stopped within 2 s, group gone', async () => {
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  const w = await start({
    FAKE_CLAUDE_SCENARIO: 'hang-child',
    PIXEL_OFFICE_TEST_RUN_IDLE_MS: String(IDLE_MS)
  })
  await runTask(w, 'STOP-TASK-1 wait forever')
  const item = runItems(w).first()
  await expect(item.getByTestId('run-status')).toHaveText('running')
  const [seen] = await records(1)
  expect(seen!.childPid).toBeGreaterThan(0)
  await expect(item).toHaveAttribute('data-run-id', seen!.runId)

  // AC3: no output, no event → the hint (fixed text), and the run keeps running.
  const hint = item.getByTestId('run-stuck')
  await expect(hint).toHaveText('No output for 30 min — Stop?', { timeout: IDLE_MS + 3_000 })
  await expect(item.getByTestId('run-status')).toHaveText('running')
  expect(alive(seen!.pid)).toBe(true)
  expect(alive(seen!.childPid!)).toBe(true)
  await item.scrollIntoViewIfNeeded()
  await panel(w).screenshot({ path: join(EVIDENCE_DIR, 'US-004-stuck-hint.png') })

  // A hook event of the run's session is activity: the hint goes away.
  await send({
    hook_event_name: 'PreToolUse',
    session_id: RUN_SESSION,
    cwd: projectDir(),
    tool_name: 'Read',
    tool_use_id: 'tu-1',
    tool_input: { file_path: join(projectDir(), 'a.txt') }
  })
  await expect(hint).toHaveCount(0)
  // Another session's event is not: it comes back after the limit.
  await send({
    hook_event_name: 'PreToolUse',
    session_id: TERMINAL_SESSION,
    cwd: projectDir(),
    tool_name: 'Read',
    tool_use_id: 'tu-2'
  })
  await expect(hint).toBeVisible({ timeout: IDLE_MS + 3_000 })
  expect(alive(seen!.pid)).toBe(true)

  // AC1: Stop.
  const stopButton = item.getByRole('button', { name: `Stop run in ${PROJECT}` })
  await expect(stopButton).toBeEnabled()
  const started = Date.now()
  await stopButton.click()
  await expect(item.getByTestId('run-status')).toHaveText('stopped', { timeout: 2_000 })
  expect(Date.now() - started).toBeLessThan(2_000)
  await expect(item.getByRole('button', { name: /^Stop/ })).toHaveCount(0)
  await expect(hint).toHaveCount(0)
  await expect(item.getByTestId('run-summary')).toHaveText('Stopped.')
  await expect
    .poll(() => [seen!.pid, seen!.childPid!].filter(alive), { timeout: 2_000 })
    .toEqual([])
  await item.scrollIntoViewIfNeeded()
  await panel(w).screenshot({ path: join(EVIDENCE_DIR, 'US-004-stopped-run.png') })

  // Idempotent / no-op: the ended run, an unknown id, malformed requests.
  const results = await w.evaluate(async () => {
    const pixel = (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    const runs = (await pixel.getState()).runs ?? []
    const id = runs[0]!.id
    const out: unknown[] = []
    out.push(await pixel.stopRun({ runId: id }))
    out.push(await pixel.stopRun({ runId: '00000000-0000-4000-8000-000000000000' }))
    out.push(await pixel.stopRun({ runId: '../../etc' }))
    out.push(await pixel.stopRun({ runId: 7 as unknown as string }))
    out.push(await pixel.stopRun(undefined as unknown as { runId: string }))
    return out
  })
  expect(results).toEqual([
    { ok: false },
    { ok: false },
    { ok: false },
    { ok: false },
    { ok: false }
  ])
  await expect(runItems(w)).toHaveCount(1)

  const log = readFileSync(join(launched!.userDataDir, 'logs', 'main.log'), 'utf8')
  expect(log).toMatch(/run idle.*"runId"/)
  expect(log).toMatch(new RegExp(`run ended.*"runId":"${seen!.runId}".*"status":"stopped"`))
  for (const secret of ['STOP-TASK-1', workDir, PROJECT, FAKE_CLAUDE]) {
    expect(log, `main.log must not contain ${secret}`).not.toContain(secret)
  }
})

test('AC4 + AC2: 2 live runs → "2 runs at most"; quitting then leaves no process of either run', async () => {
  const w = await start({ FAKE_CLAUDE_SCENARIO: 'child-ignore-term' })
  await runTask(w, 'first long run')
  await expect(runItems(w).first().getByTestId('run-status')).toHaveText('running')
  await runTask(w, 'second long run', { trust: false })
  await expect(runItems(w)).toHaveCount(2)
  await expect(runItems(w).nth(0).getByTestId('run-status')).toHaveText('running')
  await expect(runItems(w).nth(1).getByTestId('run-status')).toHaveText('running')
  const seen = await records(2)

  // AC4: the panel refuses the third run with the cap message; main refuses it too.
  await taskBox(w).fill('a third run')
  await expect(runButton(w)).toBeDisabled()
  await expect(w.getByTestId('command-message')).toHaveText(/^2 runs at most/)
  const direct = await w.evaluate(async () => {
    const pixel = (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    const [first] = await pixel.listProjects()
    return pixel.startRun({ projectKey: first!.key, task: 'a third run' })
  })
  expect(direct).toMatchObject({ ok: false, error: 'busy' })
  expect((direct as { message: string }).message).toMatch(/^2 runs at most/)
  await expect(runItems(w)).toHaveCount(2)
  expect(readdirSync(recordDir())).toHaveLength(2)
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await panel(w).screenshot({ path: join(EVIDENCE_DIR, 'US-004-cap.png') })

  // AC2: quit with both live (each leader has a TERM-proof child in its group).
  await new Promise((r) => setTimeout(r, 500))
  const pids = seen.flatMap((s) => [s.pid, s.childPid!])
  expect(pids.filter(alive)).toHaveLength(4)
  const started = Date.now()
  await launched!.app.close()
  expect(Date.now() - started).toBeLessThan(5_000)
  await expect.poll(() => pids.filter(alive), { timeout: 3_000 }).toEqual([])
})

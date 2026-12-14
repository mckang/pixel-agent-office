// command-center US-001: run a task from the app. The built app is pointed at the fake CLI
// (tests/fixtures/fake-claude.mjs) through the test-only gate (PIXEL_OFFICE_TEST_CLAUDE, unpackaged
// + scene probe only); no real model call is ever made. The fake records its argv / cwd, plays a
// stream-json scenario and, with FAKE_CLAUDE_HOLD_FILE, waits after `init` until the test lets it
// finish, so the run's hook events (posted here with its session id, as Claude Code's global hooks
// would) are checked while it runs.
// - AC1: project from the recent-session list + task → Run → `claude -p … -- <task>` in that
//   folder, task as one argv element (shell metacharacters intact), status `running`.
// - AC2: the run's main agent and subagent appear; their nameplate has the app-started plaque, a
//   terminal session's has none.
// - AC3: done + sanitised multi-line summary; failed + exit code; characters leave on SessionEnd.
// - AC4: CLI missing / too old → message, nothing spawned.
// - AC5: Run disabled for an empty task or no project; over-length task → message.
// - AC6: main.log has run start / end lines only: no task, folder path, or result text.
// - ADR-011: the first Run in a folder asks once (Trust & Run / Cancel; Cancel spawns nothing),
//   later runs do not; another user's folder is never listed and is refused at run time.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { SceneSummary } from '../src/renderer/engine/scene'
import { PROJECT_TRUST_WARNING, RUN_TASK_MAX_CHARS, type PixelOfficeApi } from '../src/shared/types'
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
const RUN_SESSION = 'aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb'
const TERMINAL_SESSION = 'terminal-session-1'
const PROJECT = 'cc-demo-app'
/** Shell metacharacters must reach the CLI unchanged as one argument (no shell). */
const TASK = 'TASK-MARKER-7f3: fix "it"; echo $(whoami) `id` | tee x && rm -rf ~/nope'
const RESULT = 'RESULT-MARKER-91c: fixed 2 files.\nSecond line‮ here.\n\nDone.'

let launched: LaunchedApp | undefined
let workDir = ''

test.beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'pixel-cc-e2e-'))
  mkdirSync(join(workDir, PROJECT))
})

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
  rmSync(workDir, { recursive: true, force: true })
})

const projectDir = (): string => join(workDir, PROJECT)
const recordFile = (): string => join(workDir, 'record.json')
const holdFile = (): string => join(workDir, 'release')

async function start(env: Record<string, string>): Promise<Page> {
  launched = await launchApp({ prefs: NO_BREAKS, env })
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(launched.userDataDir))
  )
  return window
}

function fakeEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    PIXEL_OFFICE_TEST_CLAUDE: FAKE_CLAUDE,
    FAKE_CLAUDE_RECORD: recordFile(),
    FAKE_CLAUDE_SESSION_ID: RUN_SESSION,
    ...extra
  }
}

async function send(body: Record<string, unknown>): Promise<void> {
  const token = readToken(launched!.userDataDir)
  expect((await postEvent(launched!.port, token, body)).status).toBe(202)
}

const hook = (
  name: string,
  sessionId: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> => ({
  hook_event_name: name,
  session_id: sessionId,
  cwd: projectDir(),
  ...extra
})

/** A terminal session in the project folder: puts it on the recent list (as a real one would). */
async function seedRecentProject(): Promise<void> {
  await send(hook('SessionStart', TERMINAL_SESSION, { source: 'startup' }))
}

const panel = (window: Page): Locator => window.getByRole('region', { name: 'Run a task' })
const projectSelect = (window: Page): Locator => window.getByLabel('Project', { exact: true })
const taskBox = (window: Page): Locator => window.getByLabel('Task', { exact: true })
const runButton = (window: Page): Locator =>
  window.getByRole('button', { name: 'Run', exact: true })
const runItems = (window: Page): Locator => window.locator('.command-run')

async function scene(window: Page): Promise<SceneSummary> {
  return window.evaluate(() => {
    const el = document.querySelector('[data-testid="office-canvas"]') as unknown as {
      pixelOfficeScene: SceneSummary
    }
    return JSON.parse(JSON.stringify(el.pixelOfficeScene)) as SceneSummary
  })
}

async function pickProject(window: Page): Promise<void> {
  // The list is refreshed on focus and when the drawer opens.
  await projectSelect(window).focus()
  await expect(projectSelect(window).locator('option', { hasText: PROJECT })).toHaveCount(1)
  await projectSelect(window).selectOption({ label: `…/${PROJECT}` })
}

const trustDialog = (window: Page): Locator => window.getByRole('alertdialog')

/** ADR-011: the first Run in a folder asks once; answer Trust & Run. */
async function confirmTrust(window: Page): Promise<void> {
  await expect(trustDialog(window)).toBeVisible()
  await expect(trustDialog(window)).toContainText(`…/${PROJECT}`)
  await trustDialog(window).getByRole('button', { name: 'Trust & Run' }).click()
  await expect(trustDialog(window)).toHaveCount(0)
}

function mainLog(): string {
  return readFileSync(join(launched!.userDataDir, 'logs', 'main.log'), 'utf8')
}

test('AC1–AC3, AC6: run → running with the app cue → done with a summary; log has no content', async () => {
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  const window = await start(
    fakeEnv({ FAKE_CLAUDE_HOLD_FILE: holdFile(), FAKE_CLAUDE_RESULT: RESULT })
  )
  await seedRecentProject()
  await openDrawer(window)
  await expect(panel(window)).toBeVisible()

  // AC5 on the way: nothing picked / typed → disabled.
  await expect(runButton(window)).toBeDisabled()
  await pickProject(window)
  await expect(runButton(window)).toBeDisabled()
  await taskBox(window).fill('   ')
  await expect(runButton(window)).toBeDisabled()
  await taskBox(window).fill(TASK)
  await expect(runButton(window)).toBeEnabled()
  await runButton(window).click()
  await confirmTrust(window)

  // AC1: running; the fake got `-p … -- <task>` in the project folder.
  const item = runItems(window).first()
  await expect(item.getByTestId('run-status')).toHaveText('running')
  await expect(item.locator('.command-run-project')).toHaveText(PROJECT)
  await expect(taskBox(window)).toHaveValue('')
  await expect.poll(() => existsSync(recordFile())).toBe(true)
  const record = JSON.parse(readFileSync(recordFile(), 'utf8')) as {
    argv: string[]
    cwd: string
    prompt: string
    runId: string
  }
  expect(record.argv.slice(0, 4)).toEqual(['-p', '--output-format', 'stream-json', '--verbose'])
  // US-003: the per-run settings (one PermissionRequest hook) are one argv element before `--`.
  expect(record.argv[4]).toBe('--settings')
  const settings = JSON.parse(record.argv[5]) as { hooks: Record<string, unknown[]> }
  expect(Object.keys(settings.hooks)).toEqual(['PermissionRequest'])
  expect(record.argv[6]).toBe('--')
  expect(record.argv.at(-1)).toBe(TASK)
  expect(record.argv).toHaveLength(8)
  expect(record.prompt).toBe(TASK)
  expect(realpathSync(record.cwd)).toBe(realpathSync(projectDir()))
  const runId = record.runId
  expect(runId).toMatch(/^[0-9a-f-]{36}$/)
  await expect(item).toHaveAttribute('data-run-id', runId)
  // No path in the renderer: the panel shows display names only.
  const panelText = (await panel(window).innerText()) + (await projectSelect(window).innerText())
  expect(panelText).not.toContain(workDir)
  expect(panelText).not.toContain(TASK)

  // AC2: the run's hook events (Claude Code's global hooks would post these).
  await send(hook('SessionStart', RUN_SESSION, { source: 'startup' }))
  await send(hook('SubagentStart', RUN_SESSION, { agent_id: 'sub-1', agent_type: 'helper' }))
  await send(
    hook('PreToolUse', RUN_SESSION, {
      tool_name: 'Read',
      tool_use_id: 'tu-1',
      tool_input: { file_path: join(projectDir(), 'README.md') }
    })
  )
  await window.getByRole('button', { name: 'Toggle panels' }).click()
  await expect
    .poll(async () => {
      const s = await scene(window)
      const plates = s.labels.filter((l) => l.kind === 'nameplate')
      return {
        run: plates.find((l) => l.sessionId === RUN_SESSION)?.appRun ?? false,
        terminal: plates.find((l) => l.sessionId === TERMINAL_SESSION)?.appRun ?? false,
        runAgents: s.characters
          .filter((c) => c.sessionId === RUN_SESSION)
          .map((c) => c.agentId)
          .sort()
      }
    })
    .toEqual({ run: true, terminal: false, runAgents: ['main', 'sub-1'] })
  // Let the newcomers sit down before the screenshot.
  await expect
    .poll(async () =>
      (await scene(window)).characters
        .filter((c) => c.state !== 'seated' && c.state !== 'atPlace')
        .map((c) => c.key)
    )
    .toEqual([])
  await window.screenshot({ path: join(EVIDENCE_DIR, 'US-001-app-cue.png') })
  // The plaque is drawn: green pixels inside its box on the overlay.
  const cueInk = await window.evaluate((session) => {
    const el = document.querySelector('[data-testid="office-canvas"]') as unknown as {
      pixelOfficeScene: SceneSummary
    }
    const label = el.pixelOfficeScene.labels.find((l) => l.sessionId === session)
    const overlay = document.querySelector('canvas.office-overlay') as HTMLCanvasElement | null
    if (!label?.cue || !overlay) return -1
    const data = overlay
      .getContext('2d')!
      .getImageData(label.cue.x, label.cue.y, label.cue.w, label.cue.h).data
    let green = 0
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] === 0x8f && data[i + 1] === 0xd6 && data[i + 2] === 0x94) green++
    }
    return green
  }, RUN_SESSION)
  expect(cueInk).toBeGreaterThan(0)

  // AC3: the run finishes → done with the sanitised, multi-line result.
  writeFileSync(holdFile(), '')
  await openDrawer(window)
  await expect(item.getByTestId('run-status')).toHaveText('done')
  const summary = item.getByTestId('run-summary')
  await expect(summary).toHaveText(
    'RESULT-MARKER-91c: fixed 2 files.\nSecond line here.\n\nDone.',
    {
      useInnerText: true
    }
  )
  expect(await summary.evaluate((el) => getComputedStyle(el).whiteSpace)).toBe('pre-wrap')
  expect(await summary.evaluate((el) => el.children.length)).toBe(0)
  await expect(item.locator('.command-run-duration')).toHaveText(/^\d+:\d\d$/)
  await item.scrollIntoViewIfNeeded()
  await window.screenshot({ path: join(EVIDENCE_DIR, 'US-001-run-done.png') })

  // Characters leave as usual on SessionEnd.
  await send(hook('SessionEnd', RUN_SESSION, { reason: 'other' }))
  await expect
    .poll(
      async () =>
        (await scene(window)).characters.filter((c) => c.sessionId === RUN_SESSION).length,
      {
        timeout: 30_000
      }
    )
    .toBe(0)

  // AC6: start / end with run id, exit code and duration only.
  await expect.poll(() => mainLog()).toContain('run ended')
  const log = mainLog()
  const runLines = log.split('\n').filter((line) => line.includes(runId))
  expect(runLines.some((l) => l.includes('run started'))).toBe(true)
  const ended = runLines.find((l) => l.includes('run ended'))!
  expect(ended).toContain('"exitCode":0')
  expect(ended).toMatch(/"durationMs":\d+/)
  for (const secret of [
    'TASK-MARKER-7f3',
    'RESULT-MARKER-91c',
    workDir,
    realpathSync(workDir),
    PROJECT,
    FAKE_CLAUDE
  ]) {
    expect(log, `main.log must not contain ${secret}`).not.toContain(secret)
  }
})

test('AC3: a failing run shows failed with its exit code', async () => {
  const window = await start(fakeEnv({ FAKE_CLAUDE_SCENARIO: 'fail' }))
  await seedRecentProject()
  await openDrawer(window)
  await pickProject(window)
  await taskBox(window).fill('make it fail')
  await runButton(window).click()
  await confirmTrust(window)
  const item = runItems(window).first()
  await expect(item.getByTestId('run-status')).toHaveText('failed (exit 1)')
  await expect(item.getByTestId('run-summary')).toHaveText(/exited with code 1|No result/)
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await panel(window).screenshot({ path: join(EVIDENCE_DIR, 'US-001-run-failed.png') })
  const log = mainLog()
  expect(log).toMatch(/run ended.*"status":"failed".*"exitCode":1/)
  expect(log).not.toContain('make it fail')
})

for (const [name, env, message] of [
  ['not found', { PIXEL_OFFICE_TEST_CLAUDE: '/nonexistent/pixel-e2e/claude' }, /was not found/],
  ['unsupported version', { FAKE_CLAUDE_VERSION: '2.0.1 (Claude Code)' }, /not supported/],
  // SRE CC-SRE-6: an unreadable `--version` has its own text, not "not supported".
  [
    'unreadable version',
    { FAKE_CLAUDE_VERSION: 'no version here' },
    /Could not run `claude --version`/
  ]
] as const) {
  test(`AC4: CLI ${name} → a clear message, nothing spawned, no path in the log`, async () => {
    const window = await start(fakeEnv(env))
    await seedRecentProject()
    await openDrawer(window)
    await pickProject(window)
    await taskBox(window).fill('should not start')
    await runButton(window).click()
    await confirmTrust(window)
    await expect(window.getByTestId('command-message')).toHaveText(message)
    await expect(runItems(window)).toHaveCount(0)
    expect(existsSync(recordFile())).toBe(false)
    if (name === 'not found') {
      mkdirSync(EVIDENCE_DIR, { recursive: true })
      await panel(window).screenshot({ path: join(EVIDENCE_DIR, 'US-001-cli-missing.png') })
    }
    const log = mainLog()
    expect(log).toMatch(/run refused/)
    for (const secret of ['should not start', '/nonexistent/pixel-e2e', FAKE_CLAUDE, workDir]) {
      expect(log).not.toContain(secret)
    }
  })
}

test('AC5: empty task or no project → Run disabled; over-length task → message', async () => {
  const window = await start(fakeEnv())
  await openDrawer(window)
  // No recent project yet.
  await taskBox(window).fill('a task')
  await expect(runButton(window)).toBeDisabled()
  await seedRecentProject()
  await pickProject(window)
  await expect(runButton(window)).toBeEnabled()
  await taskBox(window).fill('')
  await expect(runButton(window)).toBeDisabled()
  // ⌘↩ with an empty task does nothing either.
  await taskBox(window).press('Meta+Enter')
  await expect(runItems(window)).toHaveCount(0)
  await taskBox(window).fill('x'.repeat(RUN_TASK_MAX_CHARS + 1))
  await expect(runButton(window)).toBeDisabled()
  await expect(window.getByTestId('command-message')).toContainText('too long')
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await panel(window).screenshot({ path: join(EVIDENCE_DIR, 'US-001-too-long.png') })
  await taskBox(window).fill('x'.repeat(RUN_TASK_MAX_CHARS))
  await expect(runButton(window)).toBeEnabled()
  await expect(window.getByTestId('command-message')).toHaveCount(0)
  expect(existsSync(recordFile())).toBe(false)
})

test('ADR-011: first run asks (Cancel spawns nothing), Trust & Run runs, the next run does not ask', async () => {
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  const window = await start(fakeEnv({ FAKE_CLAUDE_RESULT: 'trusted run done' }))
  await seedRecentProject()
  await openDrawer(window)
  await pickProject(window)
  await taskBox(window).fill('TRUST-TASK-1 first task')
  await runButton(window).click()

  // The confirmation: folder display name + the ADR's warning; Cancel has the focus.
  const dialog = trustDialog(window)
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText(`Trust …/${PROJECT}?`)
  await expect(dialog).toContainText(PROJECT_TRUST_WARNING)
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused()
  await expect(runButton(window)).toBeDisabled()
  expect(await dialog.innerText()).not.toContain(workDir)
  await panel(window).screenshot({ path: join(EVIDENCE_DIR, 'US-001-trust-confirm.png') })

  // Cancel: nothing spawned, nothing remembered, the task is kept.
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(runItems(window)).toHaveCount(0)
  await expect(taskBox(window)).toHaveValue('TRUST-TASK-1 first task')
  expect(existsSync(recordFile())).toBe(false)
  const prefsFile = join(launched!.userDataDir, 'preferences.json')
  const trustedNow = (): unknown =>
    existsSync(prefsFile)
      ? (JSON.parse(readFileSync(prefsFile, 'utf8')) as { commandTrusted?: unknown }).commandTrusted
      : undefined
  expect(trustedNow()).toBeUndefined()
  // The main side refuses too: a direct start without the confirmation.
  const direct = await window.evaluate(async () => {
    const api = (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    const [first] = await api.listProjects()
    return api.startRun({ projectKey: first!.key, task: 'direct' })
  })
  expect(direct).toMatchObject({ ok: false, error: 'needs-trust' })
  expect(existsSync(recordFile())).toBe(false)

  // Run again → asked again → Trust & Run starts it.
  await runButton(window).click()
  await confirmTrust(window)
  await expect(runItems(window).first().getByTestId('run-status')).toHaveText('done')
  await expect.poll(() => existsSync(recordFile())).toBe(true)
  const real = realpathSync(projectDir())
  const st = statSync(real)
  expect(trustedNow()).toEqual([{ path: real, dev: st.dev, ino: st.ino }])

  // Second run in the same folder: no question.
  rmSync(recordFile())
  await taskBox(window).fill('TRUST-TASK-2 second task')
  await runButton(window).click()
  await expect(runItems(window)).toHaveCount(2)
  await expect(trustDialog(window)).toHaveCount(0)
  await expect(runItems(window).first().getByTestId('run-status')).toHaveText('done')
  await expect.poll(() => existsSync(recordFile())).toBe(true)
  expect((JSON.parse(readFileSync(recordFile(), 'utf8')) as { prompt: string }).prompt).toBe(
    'TRUST-TASK-2 second task'
  )
  const log = mainLog()
  expect(log).not.toContain(workDir)
  expect(log).not.toContain(real)
})

test("ADR-011: another user's folder is never listed, and a folder swapped for one is refused", async () => {
  const window = await start(fakeEnv())
  // /etc → /private/etc: a real directory owned by root (not one of the refused system roots).
  await send(hook('SessionStart', 'foreign-session', { cwd: '/etc', source: 'startup' }))
  await seedRecentProject()
  await openDrawer(window)
  const names = await window.evaluate(async () => {
    const api = (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    return (await api.listProjects()).map((p) => p.name)
  })
  expect(names).toEqual([`…/${PROJECT}`])

  // Listed while ours, then replaced by a link to the root-owned folder before Run.
  await pickProject(window)
  await taskBox(window).fill('should be refused')
  rmSync(projectDir(), { recursive: true })
  symlinkSync('/private/etc', projectDir())
  await runButton(window).click()
  await expect(window.getByTestId('command-message')).toHaveText('Folder not owned by you')
  await expect(trustDialog(window)).toHaveCount(0)
  await expect(runItems(window)).toHaveCount(0)
  expect(existsSync(recordFile())).toBe(false)
  expect(mainLog()).not.toContain('/private/etc')
})

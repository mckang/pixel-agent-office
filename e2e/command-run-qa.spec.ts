// QA (command-center US-001, independent of command-run.spec.ts), built app + fake CLI only:
// - quitting with live runs leaves no child: `hang-child` (CLI + `sleep` grandchild) and
//   `ignore-term` (needs the SIGKILL) — both gone soon after the app has exited;
// - hostile task text through the real UI (leading flag, multi-line, shell metacharacters,
//   8 000 chars) arrives whole as one argv element, and neither the task nor the folder path
//   ever appears in the DOM or in main.log;
// - the 2-run cap in the panel (Run disabled + message) and in main (a direct 3rd startRun);
// - crash / no-init scenarios: `failed (exit 2)`, `done` with the result and no app cue.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { SceneSummary } from '../src/renderer/engine/scene'
import { RUN_TASK_MAX_CHARS, type PixelOfficeApi } from '../src/shared/types'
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

const FAKE_CLAUDE = join(projectRoot, 'tests', 'fixtures', 'fake-claude.mjs')
const RUN_SESSION = 'cccccccc-1111-4222-8333-dddddddddddd'
const PROJECT = 'qa-cc-project'

let launched: LaunchedApp | undefined
let workDir = ''

test.beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'pixel-cc-qa-'))
  mkdirSync(join(workDir, PROJECT))
})

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
  rmSync(workDir, { recursive: true, force: true })
})

const projectDir = (): string => join(workDir, PROJECT)

async function start(env: Record<string, string>): Promise<Page> {
  launched = await launchApp({
    prefs: NO_BREAKS,
    env: { PIXEL_OFFICE_TEST_CLAUDE: FAKE_CLAUDE, FAKE_CLAUDE_SESSION_ID: RUN_SESSION, ...env }
  })
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(launched.userDataDir))
  )
  const token = readToken(launched.userDataDir)
  const seeded = await postEvent(launched.port, token, {
    hook_event_name: 'SessionStart',
    session_id: 'qa-terminal',
    cwd: projectDir(),
    source: 'startup'
  })
  expect(seeded.status).toBe(202)
  await openDrawer(window)
  return window
}

const select = (w: Page): Locator => w.getByLabel('Project', { exact: true })
const taskBox = (w: Page): Locator => w.getByLabel('Task', { exact: true })
const runButton = (w: Page): Locator => w.getByRole('button', { name: 'Run', exact: true })
const runItems = (w: Page): Locator => w.locator('.command-run')

async function pick(w: Page): Promise<void> {
  await select(w).focus()
  await expect(select(w).locator('option', { hasText: PROJECT })).toHaveCount(1)
  await select(w).selectOption({ label: `…/${PROJECT}` })
}

/** `trust`: the folder's first run in this app instance asks once (ADR-011, added in T3). */
async function runTask(w: Page, task: string, { trust = true } = {}): Promise<void> {
  await pick(w)
  await taskBox(w).fill(task)
  await expect(runButton(w)).toBeEnabled()
  await runButton(w).click()
  if (trust) {
    await w.getByRole('alertdialog').getByRole('button', { name: 'Trust & Run' }).click()
    await expect(w.getByRole('alertdialog')).toHaveCount(0)
  }
}

async function readRecord(file: string): Promise<Record<string, unknown>> {
  await expect.poll(() => existsSync(file)).toBe(true)
  let out: Record<string, unknown> = {}
  await expect
    .poll(() => {
      try {
        out = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
        return true
      } catch {
        return false
      }
    })
    .toBe(true)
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

function mainLog(): string {
  return readFileSync(join(launched!.userDataDir, 'logs', 'main.log'), 'utf8')
}

for (const scenario of ['hang-child', 'ignore-term'] as const) {
  test(`quit with a live ${scenario} run leaves no child process`, async () => {
    const record = join(workDir, 'record.json')
    const w = await start({ FAKE_CLAUDE_SCENARIO: scenario, FAKE_CLAUDE_RECORD: record })
    await runTask(w, 'keep running')
    await expect(runItems(w).first().getByTestId('run-status')).toHaveText('running')
    const seen = (await readRecord(record)) as { pid: number; childPid?: number }
    const pids = [seen.pid, ...(seen.childPid ? [seen.childPid] : [])]
    for (const pid of pids) expect(alive(pid)).toBe(true)
    const started = Date.now()
    await launched!.app.close()
    const closedAfter = Date.now() - started
    // STOP_TIMEOUT_MS is 2 s; the SIGKILL for ignore-term goes out at 1.5 s.
    expect(closedAfter).toBeLessThan(5_000)
    await expect.poll(() => pids.filter(alive), { timeout: 3_000 }).toEqual([])
  })
}

test('hostile task text via the UI: whole and one argv element; never in DOM or main.log', async () => {
  const record = join(workDir, 'record.json')
  const w = await start({ FAKE_CLAUDE_SCENARIO: 'success', FAKE_CLAUDE_RECORD: record })
  const marker = 'QA-HOSTILE-5d1'
  const head = `--dangerously-skip-permissions ${marker}\n$(touch PWNED) \`id\`; rm -rf ~/x\n-p\n`
  const task = head + 'z'.repeat(RUN_TASK_MAX_CHARS - head.length)
  expect(task.length).toBe(RUN_TASK_MAX_CHARS)
  await runTask(w, task)
  await expect(runItems(w).first().getByTestId('run-status')).toHaveText('done')
  const seen = await readRecord(record)
  expect((seen.argv as string[]).at(-1)).toBe(task)
  expect((seen.argv as string[]).at(-2)).toBe('--')
  expect(seen.prompt).toBe(task)
  expect(existsSync(join(projectDir(), 'PWNED'))).toBe(false)
  const html = await w.evaluate(() => document.documentElement.outerHTML)
  expect(html).not.toContain(marker)
  expect(html).not.toContain(workDir)
  const fields = await w.evaluate(() =>
    Array.from(document.querySelectorAll('textarea, input'), (el) => (el as HTMLInputElement).value)
  )
  expect(fields.join('\n')).not.toContain(marker)
  const log = mainLog()
  expect(log).toMatch(/run started/)
  expect(log).toMatch(/run ended/)
  expect(log).not.toContain(marker)
  expect(log).not.toContain(workDir)
  expect(log).not.toContain(PROJECT)
  expect(log).not.toContain(FAKE_CLAUDE)
})

test('2-run cap: Run disabled with a message in the panel; a direct 3rd start is refused', async () => {
  const w = await start({ FAKE_CLAUDE_SCENARIO: 'hang' })
  await runTask(w, 'first')
  await expect(runItems(w)).toHaveCount(1)
  await runTask(w, 'second', { trust: false })
  await expect(runItems(w)).toHaveCount(2)
  await expect(runItems(w).getByTestId('run-status')).toHaveText(['running', 'running'])
  await taskBox(w).fill('third')
  await expect(runButton(w)).toBeDisabled()
  await expect(w.getByTestId('command-message')).toContainText('2 runs at most')
  const result = await w.evaluate(async () => {
    const api = (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    const [first] = await api.listProjects()
    return api.startRun({ projectKey: first!.key, task: 'third' })
  })
  expect(result).toMatchObject({ ok: false, error: 'busy' })
  await expect(runItems(w)).toHaveCount(2)
})

test('crash → failed (exit 2) with a fixed summary; no-init → done, result shown, no cue', async () => {
  const w = await start({ FAKE_CLAUDE_SCENARIO: 'crash' })
  await runTask(w, 'crash please')
  const item = runItems(w).first()
  await expect(item.getByTestId('run-status')).toHaveText('failed (exit 2)')
  await expect(item.getByTestId('run-summary')).toHaveText('Claude Code exited with code 2.')
  await launched!.dispose()

  const w2 = await start({ FAKE_CLAUDE_SCENARIO: 'no-init' })
  await runTask(w2, 'no init please')
  const item2 = runItems(w2).first()
  await expect(item2.getByTestId('run-status')).toHaveText('done')
  await expect(item2.getByTestId('run-summary')).toHaveText('done without init')
  const scene = await w2.evaluate(() => {
    const el = document.querySelector('[data-testid="office-canvas"]') as unknown as {
      pixelOfficeScene: SceneSummary
    }
    return JSON.parse(JSON.stringify(el.pixelOfficeScene)) as SceneSummary
  })
  expect(scene.labels.some((l) => l.kind === 'nameplate' && l.appRun === true)).toBe(false)
})

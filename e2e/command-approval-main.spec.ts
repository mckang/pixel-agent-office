// command-center US-003 T1 (main side of in-app approvals) in the built app: the run gets the
// per-run `--settings` PermissionRequest hook, the fake CLI (tests/fixtures/fake-claude.mjs,
// `permission` scenario) runs it against the app's socket, the pending request rides in the
// snapshot (`runs[].pending`), and `decideRun` (trusted IPC) answers it. No real model call is
// ever made. The approval card itself is US-003 T2; here the decision goes through the preload API.
// - Allow reaches the CLI; main.log has the decision kind and tool name, never the tool input.
// - No answer within the (test-shortened) timeout → the timeout denial reaches the CLI.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { ApprovalView, PixelOfficeApi, RunView } from '../src/shared/types'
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
const RUN_SESSION = 'eeeeeeee-1111-4222-8333-ffffffffffff'
const PROJECT = 'cc-approval-main'
const COMMAND = 'ls -la /tmp/approval-main-secret'

let launched: LaunchedApp | undefined
let workDir = ''

test.beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'pixel-cc-appr-'))
  mkdirSync(join(workDir, PROJECT))
  mkdirSync(join(workDir, 'records'))
})

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
  rmSync(workDir, { recursive: true, force: true })
})

const projectDir = (): string => join(workDir, PROJECT)
const recordDir = (): string => join(workDir, 'records')

async function start(env: Record<string, string>): Promise<Page> {
  launched = await launchApp({
    prefs: NO_BREAKS,
    env: {
      PIXEL_OFFICE_TEST_CLAUDE: FAKE_CLAUDE,
      FAKE_CLAUDE_SCENARIO: 'permission',
      FAKE_CLAUDE_SESSION_ID: RUN_SESSION,
      FAKE_CLAUDE_RECORD_DIR: recordDir(),
      FAKE_CLAUDE_PERMISSION_INPUT: JSON.stringify({ command: COMMAND }),
      ...env
    }
  })
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(launched.userDataDir))
  )
  const token = readToken(launched.userDataDir)
  const seed = {
    hook_event_name: 'SessionStart',
    session_id: 'appr-terminal-1',
    cwd: projectDir(),
    source: 'startup'
  }
  expect((await postEvent(launched.port, token, seed)).status).toBe(202)
  await openDrawer(window)
  return window
}

const select = (w: Page): Locator => w.getByLabel('Project', { exact: true })
const taskBox = (w: Page): Locator => w.getByLabel('Task', { exact: true })
const runButton = (w: Page): Locator => w.getByRole('button', { name: 'Run', exact: true })
const dialog = (w: Page): Locator => w.getByRole('alertdialog')

async function runTask(w: Page): Promise<void> {
  await select(w).focus()
  await expect(select(w).locator('option', { hasText: PROJECT })).toHaveCount(1)
  await select(w).selectOption({ label: `…/${PROJECT}` })
  await taskBox(w).fill('approve something')
  await runButton(w).click()
  await dialog(w).getByRole('button', { name: 'Trust & Run' }).click()
  await expect(dialog(w)).toHaveCount(0)
}

const runs = (w: Page): Promise<RunView[]> =>
  w.evaluate(async () => {
    const pixel = (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    return (await pixel.getState()).runs ?? []
  })

async function pendingCard(w: Page): Promise<{ runId: string; card: ApprovalView }> {
  let found: { runId: string; card: ApprovalView } | undefined
  await expect
    .poll(async () => {
      const run = (await runs(w)).find((r) => (r.pending?.length ?? 0) > 0)
      found = run ? { runId: run.id, card: run.pending![0] } : undefined
      return found !== undefined
    })
    .toBe(true)
  return found!
}

interface Seen {
  decisions?: Array<{ behavior: string; message?: string } | null>
}

async function decisions(): Promise<Seen['decisions']> {
  let out: Seen['decisions']
  await expect
    .poll(() => {
      try {
        const files = existsSync(recordDir()) ? readdirSync(recordDir()) : []
        const seen = files.map(
          (f) => JSON.parse(readFileSync(join(recordDir(), f), 'utf8')) as Seen
        )
        out = seen.find((s) => s.decisions)?.decisions
        return out !== undefined
      } catch {
        return false
      }
    })
    .toBe(true)
  return out
}

const mainLog = (): string => readFileSync(join(launched!.userDataDir, 'logs', 'main.log'), 'utf8')

test('a pending approval rides in the snapshot; Allow through decideRun reaches the CLI', async () => {
  const window = await start({})
  await runTask(window)
  const { runId, card } = await pendingCard(window)
  expect(card.tool).toBe('Bash')
  expect(card.preview).toBe(COMMAND)
  expect(card.requestId).toMatch(/^[0-9a-f-]{36}$/)
  expect(card.deadline).toBeGreaterThan(Date.now() + 4 * 60_000)

  const answer = await window.evaluate(
    ([id, requestId]) =>
      (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.decideRun({
        runId: id,
        requestId,
        decision: 'allow'
      }),
    [runId, card.requestId] as const
  )
  expect(answer).toEqual({ ok: true })
  expect(await decisions()).toEqual([{ behavior: 'allow' }])
  await expect.poll(async () => (await runs(window))[0]?.status).toBe('done')
  expect((await runs(window))[0].pending).toBeUndefined()
  // A replayed decision is a no-op.
  const replay = await window.evaluate(
    ([id, requestId]) =>
      (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.decideRun({
        runId: id,
        requestId,
        decision: 'deny'
      }),
    [runId, card.requestId] as const
  )
  expect(replay).toEqual({ ok: false })

  const log = mainLog()
  expect(log).toContain('approval decided')
  expect(log).toMatch(/"decision":"allow"/)
  expect(log).toMatch(/"tool":"Bash"/)
  expect(log).not.toContain('approval-main-secret')
  expect(log).not.toContain('PIXEL_OFFICE_RUN_SECRET')
})

test('no answer within the timeout → the timeout denial reaches the CLI', async () => {
  const window = await start({ PIXEL_OFFICE_TEST_APPROVAL_TIMEOUT_MS: '1500' })
  await runTask(window)
  await pendingCard(window)
  expect(await decisions()).toEqual([
    { behavior: 'deny', message: 'No answer in Pixel Office (timed out)' }
  ])
  await expect.poll(async () => (await runs(window))[0]?.pending).toBeUndefined()
  expect(mainLog()).toMatch(/"decision":"timeout"/)
})

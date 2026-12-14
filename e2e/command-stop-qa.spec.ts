// QA (command-center US-004 AC1): Stop in the built app when the run's leader exits on TERM but a
// TERM-proof descendant keeps the stdout/stderr pipes open (fake scenario `child-holds-pipes`).
// The row must read `stopped` within 2 s of the click, the Stop button disables after the first
// press (a double click signals once), and the group SIGKILL ends the descendant.
// Fake CLI only (test gate: unpackaged + scene probe); no model call is ever made.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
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
const PROJECT = 'cc-stop-qa-app'

let launched: LaunchedApp | undefined
let workDir = ''
let leftovers: number[] = []

test.beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'pixel-cc-stop-qa-'))
  mkdirSync(join(workDir, PROJECT))
  mkdirSync(join(workDir, 'records'))
  leftovers = []
})

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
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
const runItems = (w: Page): Locator => w.locator('.command-run')

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('AC1 (QA): leader exits on TERM, a descendant holds the pipes → stopped < 2 s, descendant killed, double click signals once', async () => {
  launched = await launchApp({
    prefs: NO_BREAKS,
    env: {
      PIXEL_OFFICE_TEST_CLAUDE: FAKE_CLAUDE,
      FAKE_CLAUDE_SESSION_ID: RUN_SESSION,
      FAKE_CLAUDE_RECORD_DIR: recordDir(),
      FAKE_CLAUDE_SCENARIO: 'child-holds-pipes'
    }
  })
  const w = await launched.app.firstWindow()
  await expect(w.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(launched.userDataDir))
  )
  const token = readToken(launched.userDataDir)
  const posted = await postEvent(launched.port, token, {
    hook_event_name: 'SessionStart',
    session_id: 'stop-qa-terminal-1',
    cwd: projectDir(),
    source: 'startup'
  })
  expect(posted.status).toBe(202)
  await openDrawer(w)

  const select = w.getByLabel('Project', { exact: true })
  await select.focus()
  await expect(select.locator('option', { hasText: PROJECT })).toHaveCount(1)
  await select.selectOption({ label: `…/${PROJECT}` })
  await w.getByLabel('Task', { exact: true }).fill('QA-STOP hold the pipes')
  await w.getByRole('button', { name: 'Run', exact: true }).click()
  const dialog = w.getByRole('alertdialog')
  await dialog.getByRole('button', { name: 'Trust & Run' }).click()
  await expect(dialog).toHaveCount(0)

  const item = runItems(w).first()
  await expect(item.getByTestId('run-status')).toHaveText('running')
  let seen: { pid: number; childPid: number } | undefined
  await expect
    .poll(() => {
      try {
        const files = existsSync(recordDir()) ? readdirSync(recordDir()) : []
        if (files.length !== 1) return false
        seen = JSON.parse(readFileSync(join(recordDir(), files[0]!), 'utf8'))
        return typeof seen?.childPid === 'number'
      } catch {
        return false
      }
    })
    .toBe(true)
  leftovers.push(seen!.pid, seen!.childPid)
  await new Promise((r) => setTimeout(r, 400)) // TERM handler installed in the child

  const stop = item.getByRole('button', { name: `Stop run in ${PROJECT}` })
  const started = Date.now()
  await stop.click()
  await expect(stop).toBeDisabled()
  // A second click on the disabled button does nothing (force bypasses actionability).
  await stop.click({ force: true }).catch(() => {})
  await expect(item.getByTestId('run-status')).toHaveText('stopped', { timeout: 2_000 })
  expect(Date.now() - started).toBeLessThan(2_000)
  await expect.poll(() => alive(seen!.pid), { timeout: 1_000 }).toBe(false)
  await expect.poll(() => [seen!.pid, seen!.childPid].filter(alive), { timeout: 2_500 }).toEqual([])

  const log = readFileSync(join(launched.userDataDir, 'logs', 'main.log'), 'utf8')
  const ended = log.split('\n').filter((line) => line.includes('run ended'))
  expect(ended).toHaveLength(1)
  expect(ended[0]).toContain('"status":"stopped"')
  expect(log).not.toContain('QA-STOP')
  expect(log).not.toContain(workDir)
})

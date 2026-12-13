// command-center US-003 T2: the approval card in the built app. The fake CLI
// (tests/fixtures/fake-claude.mjs, `permission` scenario) runs the per-run PermissionRequest hook
// against the app's socket and records the decision it got back; no model is ever called.
// - AC1: an app-started run's request shows a card on its character (tool, preview, countdown,
//   Deny / Allow, Deny focused) and the character gets the existing approval cue; without a
//   character the card sits under the run's row in the Command panel.
// - AC2: Allow / Deny (mouse and keyboard) reach the CLI; buttons disable after a decision; a
//   queue shows `1 of N` and the next request follows.
// - AC3: no answer within the (test-shortened) timeout → denied, the card goes; Stop with a card
//   → denied, the card goes.
// - AC4: a terminal session (plain hook events) waiting for a permission keeps the existing cue
//   and notification and never gets a card.
// - AC5: forged `/runs/permission` requests (wrong secret / unknown run / wrong token) → 403, no
//   card.
// - AC6: no "allow all" control; main.log has the decision and tool name only.
// Evidence: .10x/evidence/command-center/US-003-card.png, -queue.png, -panel.png.
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import type { PixelOfficeApi, RunView } from '../src/shared/types'
import type { SceneSummary } from '../src/renderer/engine/scene'
import {
  clickCardButton,
  launchApp,
  listeningStatus,
  NO_BREAKS,
  openDrawer,
  postEvent,
  projectRoot,
  readToken,
  socketPathOf,
  waitSettled,
  type LaunchedApp
} from './helpers'

const FAKE_CLAUDE = join(projectRoot, 'tests', 'fixtures', 'fake-claude.mjs')
const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'command-center')
const RUN_SESSION = 'cccccccc-1111-4222-8333-dddddddddddd'
const TERMINAL_SESSION = 'appr-card-terminal-1'
const PROJECT = 'cc-approval-card'
const COMMAND = 'rm -rf ./build && echo card-secret-text'

let launched: LaunchedApp | undefined
let workDir = ''
const errors: string[] = []

test.beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'pixel-cc-card-'))
  mkdirSync(join(workDir, PROJECT))
  mkdirSync(join(workDir, 'records'))
  errors.length = 0
})

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
  rmSync(workDir, { recursive: true, force: true })
  expect(errors).toEqual([])
})

const projectDir = (): string => join(workDir, PROJECT)
const recordDir = (): string => join(workDir, 'records')

/**
 * Launches with the fake CLI; `seed` is the session whose SessionStart (cwd = the project) lists
 * the project: RUN_SESSION gives the run a character before it starts (card on the character),
 * another id leaves the run without one (card in the panel).
 */
async function start(env: Record<string, string>, seed = RUN_SESSION): Promise<Page> {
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
  window.on('pageerror', (error) => errors.push(String(error)))
  window.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await window.setViewportSize({ width: 1100, height: 700 }).catch(() => undefined)
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(launched.userDataDir))
  )
  await send({ hook_event_name: 'SessionStart', session_id: seed, cwd: projectDir() })
  await waitSettled(window)
  return window
}

async function send(body: Record<string, unknown>): Promise<void> {
  const token = readToken(launched!.userDataDir)
  expect((await postEvent(launched!.port, token, body)).status).toBe(202)
}

const select = (w: Page): Locator => w.getByLabel('Project', { exact: true })
const taskBox = (w: Page): Locator => w.getByLabel('Task', { exact: true })
const runButton = (w: Page): Locator => w.getByRole('button', { name: 'Run', exact: true })
const toggle = (w: Page): Locator => w.getByRole('button', { name: 'Toggle panels' })
const cards = (w: Page): Locator => w.getByTestId('approval-card')
const canvas = (w: Page): Locator => w.getByTestId('office-canvas')

async function runTask(w: Page): Promise<void> {
  await openDrawer(w)
  await select(w).focus()
  await expect(select(w).locator('option', { hasText: PROJECT })).toHaveCount(1)
  await select(w).selectOption({ label: `…/${PROJECT}` })
  await taskBox(w).fill('approve something')
  await runButton(w).click()
  const trust = w.getByTestId('command-trust')
  await trust.getByRole('button', { name: 'Trust & Run' }).click()
  await expect(trust).toHaveCount(0)
}

async function closeDrawer(w: Page): Promise<void> {
  if ((await toggle(w).getAttribute('aria-expanded')) === 'true') await toggle(w).click()
  await expect(toggle(w)).toHaveAttribute('aria-expanded', 'false')
}

const runs = (w: Page): Promise<RunView[]> =>
  w.evaluate(async () => {
    const pixel = (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    return (await pixel.getState()).runs ?? []
  })

const scene = (w: Page): Promise<SceneSummary> =>
  canvas(w).evaluate((el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene)

async function mainOf(w: Page, sessionId: string): Promise<SceneSummary['characters'][number]> {
  const c = (await scene(w)).characters.find(
    (x) => x.sessionId === sessionId && x.agentId === 'main'
  )
  expect(c).toBeTruthy()
  return c!
}

type Decision = { behavior: string; message?: string } | null

/** The decisions the fake CLI recorded (once its hooks returned). */
async function decisions(): Promise<Decision[]> {
  let out: Decision[] | undefined
  await expect
    .poll(() => {
      try {
        const files = existsSync(recordDir()) ? readdirSync(recordDir()) : []
        for (const f of files) {
          const seen = JSON.parse(readFileSync(join(recordDir(), f), 'utf8')) as {
            decisions?: Decision[]
          }
          if (seen.decisions) out = seen.decisions
        }
        return out !== undefined
      } catch {
        return false
      }
    })
    .toBe(true)
  return out!
}

const mainLog = (): string => readFileSync(join(launched!.userDataDir, 'logs', 'main.log'), 'utf8')

/** Buttons whose name offers a blanket approval (AC6: there must be none). */
const blanketButtons = (w: Page): Locator =>
  w.getByRole('button', { name: /allow all|always|bypass|don.t ask|trust all/i })

test('AC1/AC2/AC6: card on the run character with the cue; Allow reaches the CLI; log has decision + tool only', async () => {
  const window = await start({})
  await runTask(window)
  await closeDrawer(window)

  const card = cards(window)
  await expect(card).toHaveCount(1)
  await expect(card).toHaveAttribute('data-placement', 'office')
  await expect(card.locator('.approval-tool')).toHaveText('Bash')
  await expect(card.getByTestId('approval-preview')).toHaveText(COMMAND)
  await expect(card.getByTestId('approval-countdown')).toHaveText(/^Auto-deny in [45]:\d\d$/)
  await expect(card.getByTestId('approval-queue')).toHaveCount(0)
  // Exactly Deny and Allow, Deny first; no blanket approval anywhere.
  await expect(card.getByRole('button')).toHaveText(['Deny', 'Allow'])
  await expect(blanketButtons(window)).toHaveCount(0)

  // The countdown ticks (1 s) while the card is shown.
  const before = await card.getByTestId('approval-countdown').textContent()
  await expect(card.getByTestId('approval-countdown')).not.toHaveText(before!, { timeout: 3_000 })

  // The run's character gets the existing approval cue; the card stands near it.
  await expect.poll(async () => (await mainOf(window, RUN_SESSION)).attention).toBe('waiting')
  const c = await mainOf(window, RUN_SESSION)
  expect(c.raisedHand).toBe(true)
  const s = await scene(window)
  const v = s.view!
  const k = v.scale / v.dpr
  const charX = v.left + (c.x + 8) * k
  const charTop = v.top + c.y * k
  const office = (await window.getByTestId('office-view').boundingBox())!
  const box = (await card.boundingBox())!
  const cardMidX = box.x - office.x + box.width / 2
  expect(Math.abs(cardMidX - charX)).toBeLessThan(box.width / 2 + 1)
  // Above the head (or below the feet when there is no room above), never over the character.
  const cardTop = box.y - office.y
  const cardBottom = cardTop + box.height
  expect(cardBottom <= charTop + 1 || cardTop >= v.top + (c.y + 24) * k - 1).toBe(true)

  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await window.screenshot({ path: join(EVIDENCE_DIR, 'US-003-card.png') })

  // With the drawer closed the run row points at the character instead of a second card.
  await expect(window.getByTestId('run-approval-note')).toHaveText(
    'Waiting for your approval — see its character.'
  )
  // INT-4 (M1): with the drawer open the card moves into the row (the drawer would cover it on
  // the character); still one card. Closing the drawer moves it back.
  await openDrawer(window)
  await expect(window.getByTestId('run-approval-note')).toHaveCount(0)
  await expect(cards(window)).toHaveCount(1)
  await expect(cards(window)).toHaveAttribute('data-placement', 'panel')
  await closeDrawer(window)
  await expect(card).toHaveAttribute('data-placement', 'office')

  await clickCardButton(card, 'Allow')
  expect(await decisions()).toEqual([{ behavior: 'allow' }])
  await expect(cards(window)).toHaveCount(0)
  await expect.poll(async () => (await runs(window))[0]?.status).toBe('done')
  await expect.poll(async () => (await mainOf(window, RUN_SESSION)).attention).not.toBe('waiting')

  const log = mainLog()
  expect(log).toMatch(/approval decided.*"decision":"allow".*"tool":"Bash"/)
  expect(log).not.toContain('card-secret-text')
  expect(log).not.toContain('rm -rf')
})

test('AC2: Deny is the focused default; Enter denies', async () => {
  const window = await start({})
  await runTask(window)
  const card = cards(window)
  await expect(card).toHaveCount(1)
  const deny = card.getByRole('button', { name: 'Deny' })
  await expect(deny).toBeFocused()
  await window.keyboard.press('Enter')
  expect(await decisions()).toEqual([{ behavior: 'deny', message: 'Denied in Pixel Office' }])
  await expect(cards(window)).toHaveCount(0)
  await expect.poll(async () => (await runs(window))[0]?.status).toBe('done')
  expect(mainLog()).toMatch(/"decision":"deny".*"tool":"Bash"/)
})

test('AC2: two pending requests queue (1 of 2); buttons disable on a decision; the next follows', async () => {
  const window = await start({ FAKE_CLAUDE_PERMISSION_COUNT: '2' })
  await runTask(window)
  await closeDrawer(window)
  const card = cards(window)
  await expect(card.getByTestId('approval-queue')).toHaveText('1 of 2')
  await expect(card).toHaveCount(1)
  const first = await card.getAttribute('data-request-id')
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await window.screenshot({ path: join(EVIDENCE_DIR, 'US-003-queue.png') })
  // Record whether both buttons turn disabled while the card is still shown (before the snapshot
  // without the request removes it).
  await card.evaluate((el) => {
    const w = window as unknown as { disabledSeen?: boolean }
    w.disabledSeen = false
    const observer = new MutationObserver(() => {
      const buttons = Array.from(el.querySelectorAll('button'))
      if (el.isConnected && buttons.length === 2 && buttons.every((b) => b.disabled)) {
        w.disabledSeen = true
        observer.disconnect()
      }
    })
    observer.observe(el, { attributes: true, subtree: true, attributeFilter: ['disabled'] })
  })
  await card.getByRole('button', { name: 'Allow' }).click()
  expect(
    await window.evaluate(() => (window as unknown as { disabledSeen?: boolean }).disabledSeen)
  ).toBe(true)
  await expect(card).not.toHaveAttribute('data-request-id', first!)
  await expect(card).toHaveCount(1)
  await expect(card.getByTestId('approval-queue')).toHaveCount(0)
  await expect(card.getByRole('button', { name: 'Deny' })).toBeEnabled()
  await card.getByRole('button', { name: 'Deny' }).click()
  const seen = await decisions()
  expect(seen.map((d) => d?.behavior).sort()).toEqual(['allow', 'deny'])
  await expect(cards(window)).toHaveCount(0)
})

test('AC1/AC3: no character → card in the panel; no answer within the timeout → denied, card gone', async () => {
  const window = await start({ PIXEL_OFFICE_TEST_APPROVAL_TIMEOUT_MS: '4000' }, TERMINAL_SESSION)
  await runTask(window)
  const card = cards(window)
  await expect(card).toHaveCount(1)
  await expect(card).toHaveAttribute('data-placement', 'panel')
  // Under its run's row.
  await expect(window.locator('.command-run').getByTestId('approval-card')).toHaveCount(1)
  await expect(card.getByTestId('approval-countdown')).toHaveText(/^Auto-deny in 0:0[0-4]$/)
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await window.screenshot({ path: join(EVIDENCE_DIR, 'US-003-panel.png') })
  expect(await decisions()).toEqual([
    { behavior: 'deny', message: 'No answer in Pixel Office (timed out)' }
  ])
  await expect(cards(window)).toHaveCount(0)
  expect(mainLog()).toMatch(/"decision":"timeout".*"tool":"Bash"/)
})

test('AC3: Stop with a pending card → denied, card gone, run stopped', async () => {
  const window = await start({})
  await runTask(window)
  await expect(cards(window)).toHaveCount(1)
  await window.getByRole('button', { name: `Stop run in ${PROJECT}` }).click()
  await expect(cards(window)).toHaveCount(0)
  await expect.poll(async () => (await runs(window))[0]?.status).toBe('stopped')
  await expect.poll(async () => (await mainOf(window, RUN_SESSION)).attention).not.toBe('waiting')
})

interface TestHooks {
  notifications: () => Array<{ title: string; body: string }>
  overrideFocus: (focused: boolean | null) => void
}

const notifications = (app: ElectronApplication): Promise<Array<{ title: string; body: string }>> =>
  app.evaluate(() =>
    (globalThis as unknown as { __pixelOfficeTest: TestHooks }).__pixelOfficeTest.notifications()
  )
const unfocus = (app: ElectronApplication): Promise<void> =>
  app.evaluate(() =>
    (globalThis as unknown as { __pixelOfficeTest: TestHooks }).__pixelOfficeTest.overrideFocus(
      false
    )
  )

test('AC4: a terminal session needing permission keeps the cue and notification, never a card', async () => {
  const window = await start({ FAKE_CLAUDE_SCENARIO: 'hang' }, TERMINAL_SESSION)
  // A live app run (no pending request) next to the terminal session.
  await runTask(window)
  await expect.poll(async () => (await runs(window))[0]?.status).toBe('running')
  await closeDrawer(window)
  await unfocus(launched!.app)
  await send({
    hook_event_name: 'PreToolUse',
    session_id: TERMINAL_SESSION,
    cwd: projectDir(),
    tool_name: 'Bash',
    tool_use_id: 'tu-terminal-1',
    tool_input: { command: 'make deploy' }
  })
  await send({
    hook_event_name: 'Notification',
    session_id: TERMINAL_SESSION,
    cwd: projectDir(),
    notification_type: 'permission_prompt',
    message: 'Claude needs your permission to use Bash'
  })
  await expect.poll(async () => (await mainOf(window, TERMINAL_SESSION)).attention).toBe('waiting')
  await expect
    .poll(() => notifications(launched!.app))
    .toEqual([{ title: 'Approval needed', body: `${PROJECT} — Bash` }])
  await window.waitForTimeout(500)
  await expect(cards(window)).toHaveCount(0)
  expect((await runs(window))[0]?.pending).toBeUndefined()
})

/** curl to `/runs/permission` over the app's socket with the given headers; the HTTP code. */
function forge(headers: Record<string, string>): Promise<number> {
  const body = JSON.stringify({
    session_id: RUN_SESSION,
    hook_event_name: 'PermissionRequest',
    tool_name: 'Bash',
    tool_input: { command: 'forged-command' }
  })
  const args = ['-s', '-o', '/dev/null', '-w', '%{http_code}', '-m', '5']
  args.push('--unix-socket', socketPathOf(launched!.userDataDir))
  args.push('-H', 'Content-Type: application/json')
  for (const [name, value] of Object.entries(headers)) args.push('-H', `${name}: ${value}`)
  args.push('--data-binary', body, 'http://localhost/runs/permission')
  return new Promise((resolve, reject) =>
    execFile('curl', args, (error, stdout) =>
      error && !stdout ? reject(error) : resolve(Number(stdout))
    )
  )
}

test('AC5: forged requests (wrong secret, unknown run, wrong token) → 403 and no card', async () => {
  const window = await start({ FAKE_CLAUDE_SCENARIO: 'hang' })
  await runTask(window)
  await expect.poll(async () => (await runs(window))[0]?.status).toBe('running')
  const runId = (await runs(window))[0]!.id
  const token = readToken(launched!.userDataDir)
  const secret = 'a'.repeat(64)
  expect(
    await forge({
      'X-Pixel-Office-Token': token,
      'X-Pixel-Office-Run': runId,
      'X-Pixel-Office-Run-Secret': secret
    })
  ).toBe(403)
  expect(
    await forge({
      'X-Pixel-Office-Token': token,
      'X-Pixel-Office-Run': '00000000-0000-4000-8000-000000000000',
      'X-Pixel-Office-Run-Secret': secret
    })
  ).toBe(403)
  expect(
    await forge({
      'X-Pixel-Office-Token': 'f'.repeat(token.length),
      'X-Pixel-Office-Run': runId,
      'X-Pixel-Office-Run-Secret': secret
    })
  ).toBe(403)
  await window.waitForTimeout(500)
  await expect(cards(window)).toHaveCount(0)
  expect((await runs(window))[0]?.pending).toBeUndefined()
  expect(mainLog()).not.toContain('forged-command')
})

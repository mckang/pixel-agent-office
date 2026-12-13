// QA re-verification (command-center US-003, fix round 1) in the built app, beyond the SDE's fix
// spec. The fake CLI (tests/fixtures/fake-claude.mjs, `permission` scenario) runs the real
// per-run hook; no model is ever called.
// - sec M1: a real double click on Allow of a `1 of 3` card, then Enter pressed repeatedly and
//   a click while the next card is still disarmed → that request stays pending; once armed, Deny
//   has the focus. A card arming while the user types in the Task field never takes the focus.
// - QA F2 / sec I3: the window hidden to the tray (not just "unfocused") → the tray lights up and
//   exactly one notification shows (project + tool, never the preview), whether the CLI's own
//   permission_prompt comes after or before the run's request; after the timeout denial and the
//   session's next event the tray is back to normal.
// - QA F3: the app allows at most MAX_CONCURRENT_RUNS (2) live runs, so at most two office cards
//   exist; both at the minimum window size stay inside the office, never overlap, with every Deny
//   reachable by the pointer (3+ cards are covered at the layout level in
//   tests/unit/runs.us003.reverify.qa.test.ts).
// - QA F4: two panel cards behind the closed drawer → the toggle says `2 approvals waiting`.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { MAX_CONCURRENT_RUNS, type PixelOfficeApi, type RunView } from '../src/shared/types'
import type { TrayProbe } from '../src/main/trayView'
import {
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
const TERMINAL_SESSION = 'appr-rv-terminal-1'
const PROJECT = 'cc-approval-rv'

let launched: LaunchedApp | undefined
let workDir = ''
const errors: string[] = []

test.beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'pixel-cc-rv-'))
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

async function start(env: Record<string, string>, seed = RUN_SESSION): Promise<Page> {
  launched = await launchApp({
    prefs: NO_BREAKS,
    env: {
      PIXEL_OFFICE_TEST_CLAUDE: FAKE_CLAUDE,
      FAKE_CLAUDE_SCENARIO: 'permission',
      FAKE_CLAUDE_SESSION_ID: RUN_SESSION,
      FAKE_CLAUDE_RECORD_DIR: recordDir(),
      FAKE_CLAUDE_PERMISSION_INPUT: JSON.stringify({ command: 'ls -la' }),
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
const toggle = (w: Page): Locator => w.getByTestId('drawer-toggle')
const cards = (w: Page): Locator => w.getByTestId('approval-card')

const runs = (w: Page): Promise<RunView[]> =>
  w.evaluate(async () => {
    const pixel = (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    return (await pixel.getState()).runs ?? []
  })

async function runTask(w: Page): Promise<void> {
  const before = (await runs(w)).length
  await openDrawer(w)
  await select(w).focus()
  await expect(select(w).locator('option', { hasText: PROJECT })).toHaveCount(1)
  await select(w).selectOption({ label: `…/${PROJECT}` })
  await taskBox(w).fill('approve something')
  await runButton(w).click()
  const trust = w.getByTestId('command-trust')
  await expect
    .poll(async () => (await trust.count()) > 0 || (await runs(w)).length > before)
    .toBe(true)
  if ((await trust.count()) > 0) {
    await trust.getByRole('button', { name: 'Trust & Run' }).click()
    await expect(trust).toHaveCount(0)
  }
  await expect.poll(async () => (await runs(w)).length).toBe(before + 1)
}

async function closeDrawer(w: Page): Promise<void> {
  if ((await toggle(w).getAttribute('aria-expanded')) === 'true') await toggle(w).click()
  await expect(toggle(w)).toHaveAttribute('aria-expanded', 'false')
}

type Decision = { behavior: string; message?: string } | null

async function decisionsOf(runId?: string): Promise<Decision[]> {
  let out: Decision[] | undefined
  await expect
    .poll(() => {
      try {
        const files = existsSync(recordDir()) ? readdirSync(recordDir()) : []
        for (const f of files) {
          const seen = JSON.parse(readFileSync(join(recordDir(), f), 'utf8')) as {
            runId?: string
            decisions?: Decision[]
          }
          if (seen.decisions && (runId === undefined || seen.runId === runId)) {
            out = seen.decisions
          }
        }
        return out !== undefined
      } catch {
        return false
      }
    })
    .toBe(true)
  return out!
}

interface TestHooks {
  notifications: () => Array<{ title: string; body: string }>
  tray: () => TrayProbe | undefined
}
type Hooked = typeof globalThis & { __pixelOfficeTest: TestHooks }
const notifications = (app: ElectronApplication): Promise<Array<{ title: string; body: string }>> =>
  app.evaluate(() => (globalThis as Hooked).__pixelOfficeTest.notifications())
const tray = (app: ElectronApplication): Promise<TrayProbe | undefined> =>
  app.evaluate(() => (globalThis as Hooked).__pixelOfficeTest.tray())
const hideWindow = async (app: ElectronApplication): Promise<void> => {
  // The red button / Cmd+W hides the window to the tray (ADR-004 §5).
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close())
  await expect
    .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible()))
    .toBe(false)
}

/** Records, per pointer press / key press, which card (and its armed state) it reached. */
const recordPresses = (w: Page): Promise<void> =>
  w.evaluate(() => {
    const g = globalThis as unknown as { presses: Array<Record<string, string | undefined>> }
    g.presses = []
    const note = (kind: string, target: EventTarget | null): void => {
      const el = (target as Element | null)?.closest?.('[data-testid="approval-card"]')
      g.presses.push({
        kind,
        request: el?.getAttribute('data-request-id') ?? undefined,
        armed: el?.getAttribute('data-armed') ?? undefined,
        active: document.activeElement?.tagName
      })
    }
    globalThis.addEventListener('pointerdown', (e) => note('pointer', e.target), true)
    globalThis.addEventListener('keydown', (e) => note('key', e.target), true)
  })
const presses = (w: Page): Promise<Array<Record<string, string | undefined>>> =>
  w.evaluate(
    () => (globalThis as unknown as { presses: Array<Record<string, string | undefined>> }).presses
  )

test('QA M1: double click on Allow, Enter ×5 and a late click during the arm delay → next request still pending', async () => {
  const window = await start({ FAKE_CLAUDE_PERMISSION_COUNT: '3' })
  await runTask(window)
  await closeDrawer(window)
  const card = cards(window)
  await expect(card.getByTestId('approval-queue')).toHaveText('1 of 3')
  await expect(card).toHaveAttribute('data-armed', 'true')
  const first = (await card.getAttribute('data-request-id'))!
  await recordPresses(window)
  const box = (await card.getByRole('button', { name: 'Allow' }).boundingBox())!
  const x = box.x + box.width / 2
  const y = box.y + box.height / 2
  // A real double click (two presses ~ no delay apart).
  await window.mouse.dblclick(x, y)
  await window.waitForFunction(
    (id) => {
      const el = document.querySelector('[data-testid="approval-card"]')
      return el !== null && el.getAttribute('data-request-id') !== id
    },
    first,
    { polling: 'raf' }
  )
  const second = (await card.getAttribute('data-request-id'))!
  // Disarmed right after mounting: both buttons disabled.
  expect(await card.getAttribute('data-armed')).toBe('false')
  await expect(card.getByRole('button', { name: 'Allow' })).toBeDisabled()
  await expect(card.getByRole('button', { name: 'Deny' })).toBeDisabled()
  for (let i = 0; i < 5; i++) await window.keyboard.press('Enter')
  await window.keyboard.press('Space')
  // A late third click, still inside the arm delay.
  await window.waitForTimeout(150)
  await window.mouse.click(x, y)
  const seen = await presses(window)
  // Every key / pointer press after the first card was answered hit a disarmed card or nothing.
  const afterFirst = seen.filter((p) => p.request !== first)
  for (const p of afterFirst)
    expect(p.armed === undefined || p.armed === 'false', JSON.stringify(p)).toBe(true)
  await window.waitForTimeout(1_000)
  await expect(card).toHaveAttribute('data-request-id', second)
  await expect(card).toHaveAttribute('data-armed', 'true')
  await expect(card.getByTestId('approval-queue')).toHaveText('1 of 2')
  expect(((await runs(window))[0]?.pending ?? []).map((p) => p.requestId)).toContain(second)
  // Armed: Deny holds the focus, so Enter is the safe answer.
  await expect(card.getByRole('button', { name: 'Deny' })).toBeFocused()
  await window.keyboard.press('Enter')
  await expect(card).not.toHaveAttribute('data-request-id', second)
  // The third (last) card: wait for it to arm, then deny it by click.
  await expect(card).toHaveAttribute('data-armed', 'true')
  await card.getByRole('button', { name: 'Deny' }).click()
  const decisions = await decisionsOf()
  expect(decisions.map((d) => d?.behavior).sort()).toEqual(['allow', 'deny', 'deny'])
  await expect(cards(window)).toHaveCount(0)
})

test('QA M1 focus: a card arming while the user types in the Task field never takes the focus', async () => {
  const window = await start({ FAKE_CLAUDE_DELAY_MS: '2500' })
  await runTask(window)
  // The drawer stays open; the user starts typing the next task before the request arrives.
  await taskBox(window).click()
  await window.keyboard.type('next thing')
  const card = cards(window)
  await expect(card).toHaveCount(1, { timeout: 15_000 })
  await expect(card).toHaveAttribute('data-armed', 'true')
  await window.waitForTimeout(200)
  await expect(taskBox(window)).toBeFocused()
  await window.keyboard.type(' more')
  await expect(taskBox(window)).toHaveValue('next thing more')
  // Still pending: typing never answered it.
  expect((await runs(window))[0]?.pending ?? []).toHaveLength(1)
  await card.getByRole('button', { name: 'Deny' }).click()
  expect(await decisionsOf()).toEqual([{ behavior: 'deny', message: 'Denied in Pixel Office' }])
})

test('QA F2: window hidden to the tray → tray + one notification; the CLI prompt after adds none; timeout then next event → normal', async () => {
  const command = 'cat ~/.ssh/id_rsa-rv-secret'
  const window = await start({
    FAKE_CLAUDE_DELAY_MS: '3000',
    PIXEL_OFFICE_TEST_APPROVAL_TIMEOUT_MS: '7000',
    FAKE_CLAUDE_PERMISSION_INPUT: JSON.stringify({ command })
  })
  const app = launched!.app
  await runTask(window)
  await hideWindow(app)
  expect(await notifications(app)).toEqual([])
  await expect
    .poll(async () => ((await runs(window))[0]?.pending ?? []).length, { timeout: 10_000 })
    .toBe(1)
  await expect
    .poll(() => notifications(app))
    .toEqual([{ title: 'Approval needed', body: `${PROJECT} — Bash` }])
  await expect.poll(async () => (await tray(app))?.icon).toBe('attention')
  expect((await tray(app))?.title).toBe('1')
  await send({
    hook_event_name: 'Notification',
    session_id: RUN_SESSION,
    cwd: projectDir(),
    notification_type: 'permission_prompt',
    message: 'Claude needs your permission to use Bash'
  })
  await window.waitForTimeout(600)
  expect(await notifications(app)).toHaveLength(1)
  expect((await tray(app))?.title).toBe('1')
  expect(JSON.stringify(await tray(app))).not.toContain('id_rsa')
  // Nobody answers: the timeout denies.
  expect(await decisionsOf()).toEqual([
    { behavior: 'deny', message: 'No answer in Pixel Office (timed out)' }
  ])
  // The CLI's next event clears its own wait: tray back to normal, still one notification.
  await send({ hook_event_name: 'Stop', session_id: RUN_SESSION, cwd: projectDir() })
  await expect.poll(async () => (await tray(app))?.icon).toBe('normal')
  const shown = await notifications(app)
  expect(shown).toHaveLength(1)
  expect(JSON.stringify(shown)).not.toContain('id_rsa')
  expect(JSON.stringify(shown)).not.toContain('ls -la')
})

test("QA F2: the CLI's own permission_prompt BEFORE the run's request (hidden) → still one notification", async () => {
  const window = await start({
    FAKE_CLAUDE_DELAY_MS: '3000',
    PIXEL_OFFICE_TEST_APPROVAL_TIMEOUT_MS: '6000'
  })
  const app = launched!.app
  await runTask(window)
  await hideWindow(app)
  await send({
    hook_event_name: 'Notification',
    session_id: RUN_SESSION,
    cwd: projectDir(),
    notification_type: 'permission_prompt',
    message: 'Claude needs your permission to use Bash'
  })
  await expect.poll(async () => (await notifications(app)).length).toBe(1)
  await expect
    .poll(async () => ((await runs(window))[0]?.pending ?? []).length, { timeout: 10_000 })
    .toBe(1)
  await window.waitForTimeout(800)
  expect(await notifications(app)).toHaveLength(1)
  expect((await tray(app))?.title).toBe('1')
  expect(await decisionsOf()).toEqual([
    { behavior: 'deny', message: 'No answer in Pixel Office (timed out)' }
  ])
  expect(await notifications(app)).toHaveLength(1)
})

/** Starts MAX_CONCURRENT_RUNS runs, each with its own session and character; returns them. */
async function waitingRuns(window: Page): Promise<RunView[]> {
  for (let i = 0; i < MAX_CONCURRENT_RUNS; i++) await runTask(window)
  await closeDrawer(window)
  let list: RunView[] = []
  await expect
    .poll(async () => {
      list = await runs(window)
      return list.filter((r) => r.sessionId && r.pending?.length === 1).length
    })
    .toBe(MAX_CONCURRENT_RUNS)
  for (const r of list) {
    await send({ hook_event_name: 'SessionStart', session_id: r.sessionId, cwd: projectDir() })
  }
  await expect(cards(window)).toHaveCount(MAX_CONCURRENT_RUNS)
  for (const r of list) {
    await expect(
      window.locator(`[data-testid="approval-card"][data-run-id="${r.id}"]`)
    ).toHaveAttribute('data-placement', 'office')
  }
  await waitSettled(window)
  await window.waitForTimeout(400)
  return list
}

interface Geometry {
  boxes: Array<{ runId: string; x: number; y: number; w: number; h: number; denyHit: boolean }>
  office: { x: number; y: number; w: number; h: number }
}
const geometry = (w: Page): Promise<Geometry> =>
  w.evaluate(() => {
    const officeEl = document.querySelector('[data-testid="office-view"]')!.getBoundingClientRect()
    const boxes = Array.from(document.querySelectorAll('[data-testid="approval-card"]')).map(
      (el) => {
        const r = el.getBoundingClientRect()
        const deny = el.querySelector('.approval-deny')!.getBoundingClientRect()
        const hit = document.elementFromPoint(deny.x + deny.width / 2, deny.y + deny.height / 2)
        return {
          runId: el.getAttribute('data-run-id') ?? '',
          x: r.x,
          y: r.y,
          w: r.width,
          h: r.height,
          denyHit: hit !== null && el.contains(hit)
        }
      }
    )
    return {
      boxes,
      office: { x: officeEl.x, y: officeEl.y, w: officeEl.width, h: officeEl.height }
    }
  })
const overlaps = (a: Geometry['boxes'][number], b: Geometry['boxes'][number]): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

test('QA F3: the most waiting runs the app allows (2), at the minimum window size → inside the office, every Deny reachable', async () => {
  // QA RV-2 (fixed in T4): when the cards do not fit side by side they are stacked, so neither
  // covers the other's preview, countdown or buttons (deterministic layout case: `RV-2` in
  // tests/unit/runs.us003.reverify.qa.test.ts).
  const window = await start({ FAKE_CLAUDE_SESSION_ID: 'per-run' }, TERMINAL_SESSION)
  const list = await waitingRuns(window)
  // Shrink to the minimum content size (MIN_CONTENT_SIZE; the viewport is emulated in E2E).
  await window.setViewportSize({ width: 496, height: 320 })
  await window.waitForTimeout(800)
  const g = await geometry(window)
  test.info().annotations.push({ type: 'min-size-geometry', description: JSON.stringify(g) })
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await window.screenshot({ path: join(EVIDENCE_DIR, 'US-003-rv-two-runs-min.png') })
  for (const a of g.boxes) {
    expect(a.x).toBeGreaterThanOrEqual(g.office.x - 0.5)
    expect(a.y).toBeGreaterThanOrEqual(g.office.y - 0.5)
    expect(a.x + a.w).toBeLessThanOrEqual(g.office.x + g.office.w + 0.5)
    expect(a.y + a.h).toBeLessThanOrEqual(g.office.y + g.office.h + 0.5)
  }
  expect(overlaps(g.boxes[0]!, g.boxes[1]!), JSON.stringify(g.boxes)).toBe(false)
  expect(g.boxes.map((b) => b.denyHit)).toEqual([true, true])
  for (const r of list) {
    const card = window.locator(`[data-testid="approval-card"][data-run-id="${r.id}"]`)
    // Each answer re-arms the other card (sec L2): wait for it before clicking.
    await expect(card).toHaveAttribute('data-armed', 'true')
    await card.getByRole('button', { name: 'Deny' }).click()
  }
  for (const r of list) {
    expect(await decisionsOf(r.id)).toEqual([
      { behavior: 'deny', message: 'Denied in Pixel Office' }
    ])
  }
})

test('QA F4: two panel cards behind the closed drawer → "2 approvals waiting", then 1, then plain', async () => {
  const window = await start({ FAKE_CLAUDE_SESSION_ID: 'per-run' }, TERMINAL_SESSION)
  await runTask(window)
  await runTask(window)
  await expect(cards(window)).toHaveCount(2)
  for (const c of await cards(window).all())
    await expect(c).toHaveAttribute('data-placement', 'panel')
  await expect(toggle(window)).toHaveAccessibleName('Toggle panels')
  await closeDrawer(window)
  await expect(toggle(window)).toHaveAccessibleName('Toggle panels (2 approvals waiting)')
  await expect(toggle(window).locator('.drawer-toggle-badge')).toHaveCount(1)
  await openDrawer(window)
  await cards(window).first().getByRole('button', { name: 'Deny' }).click()
  await expect(cards(window)).toHaveCount(1)
  await closeDrawer(window)
  await expect(toggle(window)).toHaveAccessibleName('Toggle panels (1 approval waiting)')
  await openDrawer(window)
  await cards(window).first().getByRole('button', { name: 'Deny' }).click()
  await expect(cards(window)).toHaveCount(0)
  await closeDrawer(window)
  await expect(toggle(window)).toHaveAccessibleName('Toggle panels')
  await expect(toggle(window).locator('.drawer-toggle-badge')).toHaveCount(0)
})

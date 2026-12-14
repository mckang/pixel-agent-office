// QA re-verification round 2 (command-center US-003, fix T4) in the built app, beyond the SDE's
// fix2 spec. The fake CLI (tests/fixtures/fake-claude.mjs, `permission` scenario) runs the real
// per-run hook; no model is ever called.
// - sec L2 in the Command panel: answering one panel card disarms the other panel card at once;
//   a click on its Allow and Enter inside the re-arm delay never answer it.
// - sec L2 across placements: answering an office card disarms a panel card at once.
//   INT-1 (sec L3/L4, per-card arming): a card re-arms only when its own rect changes, so a panel
//   card that did not move stays armed; Enter after the office card went away answers nothing.
// - Usability: a card whose character walks in arms only once the character stands still, then
//   stays armed while the run waits (ambient life on), and can be answered.
// - QA RV-1 wiring (index.ts): window hidden, the CLI's own prompt after the run's request, the
//   timeout denial past the 60 s cooldown → still one notification; the CLI's next event clears
//   the wait; a genuinely new CLI permission prompt then notifies again.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { MAX_CONCURRENT_RUNS, type PixelOfficeApi, type RunView } from '../src/shared/types'
import type { TrayProbe } from '../src/main/trayView'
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
const RUN_SESSION = 'cccccccc-1111-4222-8333-abababababab'
const TERMINAL_SESSION = 'appr-rv2-terminal-1'
const PROJECT = 'cc-approval-rv2'

let launched: LaunchedApp | undefined
let workDir = ''
const errors: string[] = []

test.beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'pixel-cc-rv2-'))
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

async function start(
  env: Record<string, string>,
  seed = RUN_SESSION,
  prefs: typeof NO_BREAKS | undefined = NO_BREAKS
): Promise<Page> {
  launched = await launchApp({
    ...(prefs && { prefs }),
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

/** Per animation frame: each card's request, placement, position and armed state. */
const recordTimeline = (w: Page): Promise<void> =>
  w.evaluate(() => {
    type Sample = {
      t: number
      request: string
      placement: string
      x: number
      y: number
      armed: string
    }
    const g = globalThis as unknown as { timeline: Sample[]; timelineOn: boolean }
    g.timeline = []
    g.timelineOn = true
    const tick = (): void => {
      if (!g.timelineOn) return
      const t = performance.now()
      for (const el of Array.from(document.querySelectorAll('[data-testid="approval-card"]'))) {
        const r = el.getBoundingClientRect()
        g.timeline.push({
          t,
          request: el.getAttribute('data-request-id') ?? '',
          placement: el.getAttribute('data-placement') ?? '',
          x: Math.round(r.x),
          y: Math.round(r.y),
          armed: el.getAttribute('data-armed') ?? ''
        })
      }
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
type Sample = { t: number; request: string; placement: string; x: number; y: number; armed: string }
const stopTimeline = (w: Page): Promise<Sample[]> =>
  w.evaluate(() => {
    const g = globalThis as unknown as { timeline: Sample[]; timelineOn: boolean }
    g.timelineOn = false
    return g.timeline
  })

const cardOf = (w: Page, runId: string): Locator =>
  w.locator(`[data-testid="approval-card"][data-run-id="${runId}"]`)

async function centre(l: Locator): Promise<{ x: number; y: number }> {
  const b = (await l.boundingBox())!
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 }
}

async function twoPendingRuns(window: Page): Promise<RunView[]> {
  for (let i = 0; i < MAX_CONCURRENT_RUNS; i++) await runTask(window)
  let list: RunView[] = []
  await expect
    .poll(async () => {
      list = await runs(window)
      return list.filter((r) => r.sessionId && r.pending?.length === 1).length
    })
    .toBe(MAX_CONCURRENT_RUNS)
  return list
}

test('QA L2 panel: answering one panel card disarms the other at once; a click and Enter inside the delay never answer it', async () => {
  const window = await start({ FAKE_CLAUDE_SESSION_ID: 'per-run' }, TERMINAL_SESSION)
  const list = await twoPendingRuns(window)
  await openDrawer(window)
  await expect(cards(window)).toHaveCount(2)
  for (const c of await cards(window).all()) {
    await expect(c).toHaveAttribute('data-placement', 'panel')
    await expect(c).toHaveAttribute('data-armed', 'true')
  }
  const firstRun = (await cards(window).first().getAttribute('data-run-id'))!
  const otherRun = list.find((r) => r.id !== firstRun)!.id
  const a = cardOf(window, firstRun)
  const b = cardOf(window, otherRun)
  await recordPresses(window)
  const denyA = await centre(a.getByRole('button', { name: 'Deny' }))
  await window.mouse.click(denyA.x, denyA.y)
  await window.waitForFunction(
    (id) => document.querySelector(`[data-testid="approval-card"][data-run-id="${id}"]`) === null,
    firstRun,
    { polling: 'raf' }
  )
  expect(await b.getAttribute('data-armed')).toBe('false')
  await expect(b.getByRole('button', { name: 'Allow' })).toBeDisabled()
  await expect(b.getByRole('button', { name: 'Deny' })).toBeDisabled()
  const allowB = await centre(b.getByRole('button', { name: 'Allow' }))
  await window.mouse.click(allowB.x, allowB.y)
  // A second click where A's Deny was (B may have moved up into it).
  await window.mouse.click(denyA.x, denyA.y)
  for (let i = 0; i < 3; i++) await window.keyboard.press('Enter')
  const requestB = await b.getAttribute('data-request-id')
  for (const p of (await presses(window)).filter((q) => q.request === requestB)) {
    expect(p.armed, JSON.stringify(p)).toBe('false')
  }
  await window.waitForTimeout(1_000)
  expect((await runs(window)).find((r) => r.id === otherRun)?.pending ?? []).toHaveLength(1)
  await expect(b).toHaveAttribute('data-armed', 'true')
  await clickCardButton(b, 'Deny')
  expect(await decisionsOf(firstRun)).toEqual([
    { behavior: 'deny', message: 'Denied in Pixel Office' }
  ])
  expect(await decisionsOf(otherRun)).toEqual([
    { behavior: 'deny', message: 'Denied in Pixel Office' }
  ])
})

test('QA L2 across placements (INT-1; drawer open → both in rows since INT-4): answering one card leaves another that did not move armed, and Enter answers nothing', async () => {
  const window = await start({ FAKE_CLAUDE_SESSION_ID: 'per-run' }, TERMINAL_SESSION)
  const list = await twoPendingRuns(window)
  const [officeRun, panelRun] = list
  // Only the first run's character comes into the office; the second run's card stays in the panel.
  await send({
    hook_event_name: 'SessionStart',
    session_id: officeRun!.sessionId,
    cwd: projectDir()
  })
  await openDrawer(window)
  const office = cardOf(window, officeRun!.id)
  const panel = cardOf(window, panelRun!.id)
  // INT-4 (M1): with the drawer open, the anchored run's card is in its row too.
  await expect(office).toHaveAttribute('data-placement', 'panel', { timeout: 15_000 })
  await expect(panel).toHaveAttribute('data-placement', 'panel')
  await waitSettled(window)
  await expect(office).toHaveAttribute('data-armed', 'true')
  await expect(panel).toHaveAttribute('data-armed', 'true')
  await recordPresses(window)
  const before = await panel.boundingBox()
  // INT-4: both cards are in the rows now. A keyboard focus() may scroll the panel, which moves
  // (and re-arms) the card: answer it with the scroll-then-wait-armed click instead.
  await clickCardButton(office, 'Allow')
  await window.waitForFunction(
    (id) => document.querySelector(`[data-testid="approval-card"][data-run-id="${id}"]`) === null,
    officeRun!.id,
    { polling: 'raf' }
  )
  // Per-card arming (INT-1): the panel card is disarmed only if it moved (its row below the
  // office run's row lost the "see its character" note); one that did not move stays armed
  // (sec L4: another card going away elsewhere never disarms it).
  const panelBox = await panel.boundingBox()
  const moved = JSON.stringify(panelBox) !== JSON.stringify(before)
  test.info().annotations.push({ type: 'panel-card-moved', description: String(moved) })
  expect(await panel.getAttribute('data-armed')).toBe(moved ? 'false' : 'true')
  // The focus left with the office card: Enter reaches no card.
  await window.keyboard.press('Enter')
  const requestP = await panel.getAttribute('data-request-id')
  expect((await presses(window)).filter((q) => q.request === requestP)).toEqual([])
  await window.waitForTimeout(1_000)
  expect((await runs(window)).find((r) => r.id === panelRun!.id)?.pending ?? []).toHaveLength(1)
  await expect(panel).toHaveAttribute('data-armed', 'true')
  await clickCardButton(panel, 'Deny')
  expect(await decisionsOf(officeRun!.id)).toEqual([{ behavior: 'allow' }])
  expect(await decisionsOf(panelRun!.id)).toEqual([
    { behavior: 'deny', message: 'Denied in Pixel Office' }
  ])
})

test('QA usability: a card on a walking character arms once it stands still, then stays armed (ambient life on) and can be answered', async () => {
  // Ambient life ON (default prefs): idle characters around may take breaks; the waiting one must not.
  const window = await start({}, TERMINAL_SESSION, undefined)
  await runTask(window)
  await closeDrawer(window)
  let run: RunView | undefined
  await expect
    .poll(async () => {
      run = (await runs(window))[0]
      return Boolean(run?.sessionId) && (run?.pending?.length ?? 0) === 1
    })
    .toBe(true)
  await window.waitForTimeout(600)
  await recordTimeline(window)
  // Its character enters at the door and walks to a desk, carrying the card.
  await send({ hook_event_name: 'SessionStart', session_id: run!.sessionId, cwd: projectDir() })
  const card = cardOf(window, run!.id)
  await expect(card).toHaveAttribute('data-placement', 'office', { timeout: 15_000 })
  await expect(card).toHaveAttribute('data-armed', 'true', { timeout: 30_000 })
  // At rest for a while: it must stay armed.
  await window.waitForTimeout(6_000)
  const timeline = (await stopTimeline(window)).filter((s) => s.placement === 'office')
  expect(timeline.length).toBeGreaterThan(10)
  const firstArmed = timeline.findIndex((s) => s.armed === 'true')
  expect(firstArmed).toBeGreaterThanOrEqual(0)
  // Moves of the office card before it armed (the walk), and the last move.
  let moves = 0
  let lastMoveAt = timeline[0]!.t
  for (let i = 1; i < timeline.length; i++) {
    if (timeline[i]!.x !== timeline[i - 1]!.x || timeline[i]!.y !== timeline[i - 1]!.y) {
      moves++
      lastMoveAt = timeline[i]!.t
      // Never armed while moving: a moved frame is always disarmed (allow the same frame).
      if (i > firstArmed + 1) expect(timeline[i]!.armed, JSON.stringify(timeline[i])).toBe('false')
    }
  }
  const armedAt = timeline[firstArmed]!.t
  const afterArm = timeline.slice(firstArmed)
  const disarmedAgain = afterArm.filter((s) => s.armed !== 'true').length
  test.info().annotations.push({
    type: 'walk-arm',
    description: JSON.stringify({
      samples: timeline.length,
      moves,
      walkMs: Math.round(lastMoveAt - timeline[0]!.t),
      armedAfterLastMoveMs: Math.round(armedAt - lastMoveAt),
      disarmedAgain
    })
  })
  // Armed no earlier than ~the delay after the last move (frame jitter allowed), and never again disarmed.
  if (moves > 0) expect(armedAt - lastMoveAt).toBeGreaterThanOrEqual(400)
  expect(disarmedAgain).toBe(0)
  await expect(card.getByRole('button', { name: 'Deny' })).toBeFocused()
  await card.getByRole('button', { name: 'Allow' }).click()
  expect(await decisionsOf(run!.id)).toEqual([{ behavior: 'allow' }])
})

test('QA RV-1 wiring: hidden, own prompt after the request, timeout past the cooldown → one; next event clears; a new CLI prompt → two', async () => {
  test.setTimeout(180_000)
  const window = await start({
    FAKE_CLAUDE_DELAY_MS: '2000',
    // Past the 60 s notification cooldown, so a stale wait would show a second notification.
    PIXEL_OFFICE_TEST_APPROVAL_TIMEOUT_MS: '64000'
  })
  const app = launched!.app
  await runTask(window)
  await hideWindow(app)
  await expect
    .poll(async () => ((await runs(window))[0]?.pending ?? []).length, { timeout: 10_000 })
    .toBe(1)
  await expect
    .poll(() => notifications(app))
    .toEqual([{ title: 'Approval needed', body: `${PROJECT} — Bash` }])
  await window.waitForTimeout(1_000)
  await send({
    hook_event_name: 'Notification',
    session_id: RUN_SESSION,
    cwd: projectDir(),
    notification_type: 'permission_prompt',
    message: 'Claude needs your permission to use Bash'
  })
  // Nobody answers: the timeout denies, past the cooldown.
  expect(
    await (async () => {
      await expect
        .poll(async () => ((await runs(window))[0]?.pending ?? []).length, {
          timeout: 90_000,
          intervals: [1_000]
        })
        .toBe(0)
      return decisionsOf()
    })()
  ).toEqual([{ behavior: 'deny', message: 'No answer in Pixel Office (timed out)' }])
  await window.waitForTimeout(1_500)
  expect(await notifications(app)).toHaveLength(1)
  // The session still waits by its own prompt: the tray keeps it.
  expect((await tray(app))?.icon).toBe('attention')
  await send({ hook_event_name: 'Stop', session_id: RUN_SESSION, cwd: projectDir() })
  await expect.poll(async () => (await tray(app))?.icon).toBe('normal')
  // A genuinely new permission prompt of the CLI itself (past the cooldown since the first).
  await send({
    hook_event_name: 'UserPromptSubmit',
    session_id: RUN_SESSION,
    cwd: projectDir(),
    prompt: 'x'
  })
  await send({
    hook_event_name: 'Notification',
    session_id: RUN_SESSION,
    cwd: projectDir(),
    notification_type: 'permission_prompt',
    message: 'Claude needs your permission to use Read'
  })
  await expect.poll(async () => (await notifications(app)).length).toBe(2)
  await expect.poll(async () => (await tray(app))?.icon).toBe('attention')
})

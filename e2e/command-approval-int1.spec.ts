// command-center INT-1 (sec CC-US003-L4) in the built app. The fake CLI
// (tests/fixtures/fake-claude.mjs, `permission` scenario with FAKE_CLAUDE_PERMISSION_GATE_DIR)
// runs the real per-run hook; no model is ever called.
// - One run's requests churn (each is dropped by killing its hook, so its card comes and goes,
//   like a prompt-injected agent looping POST + disconnect) while another run's card stands
//   still in the office: the stationary card stays armed the whole time, and a click on it right
//   after a churned card went away answers it.
// - sec L3 (decide's live rect check): a click on a panel card that a scroll moved in the same
//   breath is refused, the card re-arms and is answered after the delay.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { MAX_CONCURRENT_RUNS, type PixelOfficeApi, type RunView } from '../src/shared/types'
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
const TERMINAL_SESSION = 'appr-int1-terminal-1'
const PROJECT = 'cc-approval-int1'
const CHURN_CYCLES = 8

let launched: LaunchedApp | undefined
let workDir = ''
const errors: string[] = []

test.beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'pixel-cc-int1-'))
  mkdirSync(join(workDir, PROJECT))
  mkdirSync(join(workDir, 'records'))
  mkdirSync(join(workDir, 'gate'))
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
const gateDir = (): string => join(workDir, 'gate')

async function start(): Promise<Page> {
  launched = await launchApp({
    prefs: NO_BREAKS,
    env: {
      PIXEL_OFFICE_TEST_CLAUDE: FAKE_CLAUDE,
      FAKE_CLAUDE_SCENARIO: 'permission',
      FAKE_CLAUDE_SESSION_ID: 'per-run',
      FAKE_CLAUDE_RECORD_DIR: recordDir(),
      FAKE_CLAUDE_PERMISSION_INPUT: JSON.stringify({ command: 'ls -la' }),
      FAKE_CLAUDE_PERMISSION_GATE_DIR: gateDir(),
      FAKE_CLAUDE_CHURN_CYCLES: String(CHURN_CYCLES),
      FAKE_CLAUDE_CHURN_MS: '300'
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
  await send({ hook_event_name: 'SessionStart', session_id: TERMINAL_SESSION, cwd: projectDir() })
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
const cardOf = (w: Page, runId: string): Locator =>
  w.locator(`[data-testid="approval-card"][data-run-id="${runId}"]`)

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

type Decision = { behavior: string; message?: string } | null

async function decisionsOf(runId: string): Promise<Decision[]> {
  let out: Decision[] | undefined
  await expect
    .poll(() => {
      try {
        for (const f of existsSync(recordDir()) ? readdirSync(recordDir()) : []) {
          const seen = JSON.parse(readFileSync(join(recordDir(), f), 'utf8')) as {
            runId?: string
            decisions?: Decision[]
          }
          if (seen.decisions && seen.runId === runId) out = seen.decisions
        }
        return out !== undefined
      } catch {
        return false
      }
    })
    .toBe(true)
  return out!
}

type Sample = { t: number; run: string; x: number; y: number; armed: string }

/** Per animation frame: every card's run, position and armed state; and cards mounted per run. */
const recordTimeline = (w: Page): Promise<void> =>
  w.evaluate(() => {
    const g = globalThis as unknown as {
      timeline: Sample[]
      timelineOn: boolean
      mounts: Record<string, number>
    }
    g.timeline = []
    g.timelineOn = true
    g.mounts = {}
    new MutationObserver((records) => {
      for (const r of records) {
        for (const node of Array.from(r.addedNodes)) {
          if (node instanceof Element && node.getAttribute('data-testid') === 'approval-card') {
            const run = node.getAttribute('data-run-id') ?? ''
            g.mounts[run] = (g.mounts[run] ?? 0) + 1
          }
        }
      }
    }).observe(document.body, { childList: true, subtree: true })
    const tick = (): void => {
      if (!g.timelineOn) return
      const t = performance.now()
      for (const el of Array.from(document.querySelectorAll('[data-testid="approval-card"]'))) {
        const r = el.getBoundingClientRect()
        g.timeline.push({
          t,
          run: el.getAttribute('data-run-id') ?? '',
          x: Math.round(r.x),
          y: Math.round(r.y),
          armed: el.getAttribute('data-armed') ?? ''
        })
      }
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
const mountsOf = (w: Page, runId: string): Promise<number> =>
  w.evaluate(
    (id) => (globalThis as unknown as { mounts: Record<string, number> }).mounts[id] ?? 0,
    runId
  )
const stopTimeline = (w: Page): Promise<Sample[]> =>
  w.evaluate(() => {
    const g = globalThis as unknown as { timeline: Sample[]; timelineOn: boolean }
    g.timelineOn = false
    return g.timeline
  })

test("sec L4: one run's churning cards never disarm another run's card that stands still", async () => {
  const window = await start()
  for (let i = 0; i < MAX_CONCURRENT_RUNS; i++) await runTask(window)
  if ((await toggle(window).getAttribute('aria-expanded')) === 'true') await toggle(window).click()
  await expect(toggle(window)).toHaveAttribute('aria-expanded', 'false')
  let list: RunView[] = []
  await expect
    .poll(async () => {
      list = await runs(window)
      return list.filter((r) => r.sessionId).length
    })
    .toBe(MAX_CONCURRENT_RUNS)
  for (const r of list) {
    await send({ hook_event_name: 'SessionStart', session_id: r.sessionId, cwd: projectDir() })
  }
  await waitSettled(window)
  // Office cards are laid out in run-id order, each avoiding the earlier ones: the first run's
  // card never moves for the second's. The first asks once; the second churns.
  const [still, churn] = [...list].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  writeFileSync(join(gateDir(), `${still!.id}.ask`), '')
  const stillCard = cardOf(window, still!.id)
  await expect(stillCard).toHaveAttribute('data-placement', 'office')
  await expect(stillCard).toHaveAttribute('data-armed', 'true')
  await window.waitForTimeout(400)

  await recordTimeline(window)
  writeFileSync(join(gateDir(), `${churn!.id}.churn`), '')
  // Several churned cards came and went (each a mount, then a removal).
  await expect.poll(() => mountsOf(window, churn!.id), { timeout: 20_000 }).toBeGreaterThan(3)
  // Right after a churned card went away, the stationary card answers a click.
  await window.waitForFunction(
    (id) => document.querySelector(`[data-testid="approval-card"][data-run-id="${id}"]`) === null,
    churn!.id,
    { polling: 'raf' }
  )
  expect(await stillCard.getAttribute('data-armed')).toBe('true')
  const box = (await stillCard.getByRole('button', { name: 'Allow' }).boundingBox())!
  await window.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  await expect(stillCard).toHaveCount(0)
  const timeline = await stopTimeline(window)
  const mounts = await mountsOf(window, churn!.id)

  const mine = timeline.filter((s) => s.run === still!.id)
  const theirs = timeline.filter((s) => s.run === churn!.id)
  test.info().annotations.push({
    type: 'l4-churn',
    description: JSON.stringify({
      samples: mine.length,
      churnSamples: theirs.length,
      churnMounts: mounts,
      positions: [...new Set(mine.map((s) => `${s.x},${s.y}`))]
    })
  })
  expect(mine.length).toBeGreaterThan(10)
  expect(theirs.length).toBeGreaterThan(0)
  // It never moved, and it was never disarmed while the other run churned.
  expect(new Set(mine.map((s) => `${s.x},${s.y}`)).size).toBe(1)
  expect(mine.filter((s) => s.armed !== 'true')).toEqual([])
  expect(await decisionsOf(still!.id)).toEqual([{ behavior: 'allow' }])

  // After the churn the second run asks for real (its card number CHURN_CYCLES + 1): answered as
  // usual.
  const last = cardOf(window, churn!.id)
  await expect
    .poll(() => mountsOf(window, churn!.id), { timeout: 20_000 })
    .toBeGreaterThanOrEqual(CHURN_CYCLES + 1)
  await expect(last).toHaveAttribute('data-armed', 'true')
  await clickCardButton(last, 'Deny')
  expect(await decisionsOf(churn!.id)).toEqual([
    { behavior: 'deny', message: 'Denied in Pixel Office' }
  ])
})

test('sec L3: a click on a panel card that a scroll just moved is refused, and the card re-arms', async () => {
  const window = await start()
  await runTask(window)
  const run = (await runs(window))[0]!
  writeFileSync(join(gateDir(), `${run.id}.ask`), '')
  // Its character never comes into the office: the card stays in the Command panel.
  const card = cardOf(window, run.id)
  await expect(card).toHaveAttribute('data-placement', 'panel')
  await expect(card).toHaveAttribute('data-armed', 'true')
  // A short window: the panel scrolls, and the card's buttons sit below its visible part.
  await window.setViewportSize({ width: 1100, height: 420 })
  await window.evaluate(() => {
    document.querySelector('.command-panel')!.scrollTop = 0
  })
  await window.waitForTimeout(700)
  const below = await window.evaluate(() => {
    const panel = document.querySelector('.command-panel')!.getBoundingClientRect()
    const allow = document
      .querySelector('[data-testid="approval-card"] .approval-allow')!
      .getBoundingClientRect()
    return allow.bottom > panel.bottom
  })
  expect(below).toBe(true)
  await expect(card).toHaveAttribute('data-armed', 'true')
  // Playwright scrolls the button into view and clicks in the same breath: the card moved
  // under the pointer, so the click is refused (live rect check) and the card re-arms.
  await card.getByRole('button', { name: 'Allow', exact: true }).click()
  await expect(card).toHaveAttribute('data-armed', 'false')
  await window.waitForTimeout(1_000)
  expect((await runs(window)).find((r) => r.id === run.id)?.pending ?? []).toHaveLength(1)
  await expect(card).toHaveAttribute('data-armed', 'true')
  await clickCardButton(card, 'Deny')
  expect(await decisionsOf(run.id)).toEqual([
    { behavior: 'deny', message: 'Denied in Pixel Office' }
  ])
})

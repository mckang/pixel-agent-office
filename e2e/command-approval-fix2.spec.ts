// command-center US-003 T4 (fix round 2) in the built app. The fake CLI
// (tests/fixtures/fake-claude.mjs, `permission` scenario) runs the real per-run hook; no model is
// ever called.
// - sec CC-US003-L2: two waiting runs at the minimum window size (their cards stacked, so the
//   second card moves when the first goes away): answering the first by a real double click, then
//   a late click at the same spot and Enter, never answer the second — it is disarmed the moment
//   the first card goes away and its request stays pending.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { MAX_CONCURRENT_RUNS, type PixelOfficeApi, type RunView } from '../src/shared/types'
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
const RUN_SESSION = 'cccccccc-1111-4222-8333-eeeeeeeeeeee'
const TERMINAL_SESSION = 'appr-fix2-terminal-1'
const PROJECT = 'cc-approval-fix2'

let launched: LaunchedApp | undefined
let workDir = ''
const errors: string[] = []

test.beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'pixel-cc-fix2-'))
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

test('sec L2: answering one card by double click never answers the card that moves into its place', async () => {
  const window = await start({ FAKE_CLAUDE_SESSION_ID: 'per-run' }, TERMINAL_SESSION)
  const list = await waitingRuns(window)
  // Minimum content size: the two cards are stacked (QA RV-2), so the lower one moves up once
  // the upper one goes away.
  await window.setViewportSize({ width: 496, height: 320 })
  await window.waitForTimeout(800)
  for (const r of list) {
    await expect(
      window.locator(`[data-testid="approval-card"][data-run-id="${r.id}"]`)
    ).toHaveAttribute('data-armed', 'true')
  }
  const g = await geometry(window)
  // QA RV-2: neither card covers the other; both Deny buttons take the pointer.
  expect(overlaps(g.boxes[0]!, g.boxes[1]!)).toBe(false)
  expect(g.boxes.map((b) => b.denyHit)).toEqual([true, true])
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await window.screenshot({ path: join(EVIDENCE_DIR, 'US-003-fix2-min-size.png') })
  const [upper, lower] = [...g.boxes].sort((a, b) => a.y - b.y)
  const cardA = window.locator(`[data-testid="approval-card"][data-run-id="${upper!.runId}"]`)
  const cardB = window.locator(`[data-testid="approval-card"][data-run-id="${lower!.runId}"]`)
  const box = (await cardA.getByRole('button', { name: 'Allow' }).boundingBox())!
  const x = box.x + box.width / 2
  const y = box.y + box.height / 2
  await recordPresses(window)
  await window.mouse.dblclick(x, y)
  await window.waitForFunction(
    (id) => document.querySelector(`[data-testid="approval-card"][data-run-id="${id}"]`) === null,
    upper!.runId,
    { polling: 'raf' }
  )
  // B is disarmed the moment A goes away, wherever it ends up.
  expect(await cardB.getAttribute('data-armed')).toBe('false')
  await expect(cardB.getByRole('button', { name: 'Allow' })).toBeDisabled()
  // A late second click at the same spot, and Enter, inside the re-arm delay.
  await window.mouse.click(x, y)
  for (let i = 0; i < 3; i++) await window.keyboard.press('Enter')
  const moved = (await geometry(window)).boxes[0]!
  test.info().annotations.push({
    type: 'l2-card-b',
    description: JSON.stringify({ before: lower, after: moved })
  })
  const seen = await presses(window)
  for (const p of seen.filter((q) => q.request !== undefined && q.request !== null)) {
    const isB = (await cardB.getAttribute('data-request-id')) === p.request
    if (isB) expect(p.armed, JSON.stringify(p)).toBe('false')
  }
  await window.waitForTimeout(1_000)
  const runB = (await runs(window)).find((r) => r.id === lower!.runId)
  expect(runB?.pending ?? []).toHaveLength(1)
  await expect(cardB).toHaveAttribute('data-armed', 'true')
  await cardB.getByRole('button', { name: 'Deny' }).click()
  expect(await decisionsOf(upper!.runId)).toEqual([{ behavior: 'allow' }])
  expect(await decisionsOf(lower!.runId)).toEqual([
    { behavior: 'deny', message: 'Denied in Pixel Office' }
  ])
  await expect(cards(window)).toHaveCount(0)
})

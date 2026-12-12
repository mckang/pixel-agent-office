// tenx-board US-003: click the whiteboard → board detail (built app, isolated userData, real hook
// events over TCP whose `cwd` is a temp 10x project with `.10x/state.json` and `.10x/status.md`).
// - AC1: a click on the board opens the detail panel: per project `project — epic · phase`, the
//   active story and the story board parsed from status.md, the active story marked
//   (`aria-current` + marker); evidence screenshot → .10x/evidence/tenx-board/US-003-*.png.
// - AC4: markup in a story title is shown as text (no element is created).
// - AC2: editing status.md / state.json updates the open panel within 3 s.
// - AC3: a project without status.md (and one whose status.md is removed) shows
//   "Story board unavailable" next to its state.json fields.
// - AC5: Escape closes; the keyboard "10x board" entry opens it (focus stays on the entry);
//   the panel closes when the board empties (last session ends).
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, expect, test, type Locator, type Page } from '@playwright/test'
import type { SceneSummary } from '../src/renderer/engine/scene'
import {
  appEnv,
  freePort,
  hookEvent,
  makeUserDataDir,
  NO_BREAKS,
  postEvent,
  projectRoot,
  readToken,
  waitSettled,
  writePrefs
} from './helpers'

test.describe.configure({ mode: 'serial' })

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'tenx-board')
/** AC2 / AC3 latency bound. */
const LIVE_MS = 3_000
const INJECTION = '<img src=x onerror="document.title=\'pwned\'">Injected'

interface Running {
  app: Awaited<ReturnType<typeof electron.launch>>
  window: Page
  port: number
  token: string
  userDataDir: string
  errors: string[]
}

let root = ''
let r: Running | undefined

const canvas = (page: Page): Locator => page.getByTestId('office-canvas')
const panel = (page: Page): Locator => page.getByTestId('board-detail')
const section = (page: Page, project: string): Locator =>
  panel(page)
    .locator('section.board-detail-project')
    .filter({ has: page.locator('h3', { hasText: new RegExp(`^${project} — `) }) })

function scene(page: Page): Promise<SceneSummary> {
  return canvas(page).evaluate(
    (el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene
  )
}

const dir = (name: string): string => join(root, name)

function writeState(name: string, story: string, epic = 'tenx-board'): void {
  writeFileSync(
    join(dir(name), '.10x', 'state.json'),
    JSON.stringify({ active_epic: epic, phase: '4', active_story: story, paused: null })
  )
}

function statusMd(rows: [string, string, string][]): string {
  return [
    '# Status',
    '',
    '## Story Board — tenx-board',
    '| Story | Title | Priority | Status | QA |',
    '|-------|-------|----------|--------|----|',
    ...rows.map(([id, title, status]) => `| ${id} | ${title} | Must | ${status} | |`),
    '',
    '## Story Board — older (Done)',
    '| Story | Title | Status |',
    '|---|---|---|',
    '| US-099 | Old story | done |',
    ''
  ].join('\n')
}

const ROWS: [string, string, string][] = [
  ['US-001', 'Whiteboard shows the phase', 'done'],
  ['US-002', INJECTION, 'done'],
  ['US-003', 'Board detail with the story board', 'in-progress']
]

async function start(): Promise<Running> {
  const userDataDir = makeUserDataDir()
  writePrefs(userDataDir, NO_BREAKS)
  const port = await freePort()
  const app = await electron.launch({
    args: [projectRoot],
    cwd: projectRoot,
    env: appEnv(userDataDir, port)
  })
  const window = await app.firstWindow()
  const errors: string[] = []
  window.on('pageerror', (error) => errors.push(String(error)))
  window.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await expect(canvas(window)).toHaveAttribute('data-loop', /.+/, { timeout: 15_000 })
  return { app, window, port, token: readToken(userDataDir), userDataDir, errors }
}

async function send(body: Record<string, unknown>): Promise<void> {
  expect((await postEvent(r!.port, r!.token, body)).status).toBe(202)
}

/** Clicks world pixel (wx, wy) of the office. */
async function clickWorld(page: Page, wx: number, wy: number): Promise<void> {
  const view = (await scene(page)).view!
  const area = (await page.getByTestId('office-view').boundingBox())!
  const k = view.scale / view.dpr
  await page.mouse.click(area.x + view.left + (wx + 0.5) * k, area.y + view.top + (wy + 0.5) * k)
}

/** The whiteboard (cols 11–18, y 4–29): its upper writing area, clear of walkers below. */
const clickBoard = (page: Page): Promise<void> => clickWorld(page, 240, 10)

test.beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'tenx-detail-e2e-')))
  for (const name of ['alpha', 'beta']) mkdirSync(join(dir(name), '.10x'), { recursive: true })
  writeState('alpha', 'US-003')
  writeFileSync(join(dir('alpha'), '.10x', 'status.md'), statusMd(ROWS))
  // beta: state.json only (no status.md).
  writeState('beta', 'US-010', 'beta-epic')
  r = await start()
  await send(hookEvent('SessionStart', { session_id: 'sa', cwd: dir('alpha') }))
  await send(hookEvent('SessionStart', { session_id: 'sb', cwd: dir('beta') }))
  await expect
    .poll(async () => (await scene(r!.window)).board?.rows.length ?? 0, { timeout: 10_000 })
    .toBe(2)
  await waitSettled(r.window)
})

test.afterAll(async () => {
  const errors = r?.errors ?? []
  if (r) {
    await r.app.close().catch(() => undefined)
    rmSync(r.userDataDir, { recursive: true, force: true })
  }
  rmSync(root, { recursive: true, force: true })
  expect(errors).toEqual([])
})

test('AC1/AC4: a click on the board opens the detail with stories, active one marked', async () => {
  const window = r!.window
  await expect(panel(window)).toHaveCount(0)
  await clickBoard(window)
  await expect(panel(window)).toBeVisible()
  // The character panel is not open at the same time.
  await expect(window.getByTestId('detail-panel')).toHaveCount(0)

  const alpha = section(window, 'alpha')
  await expect(alpha.getByRole('heading')).toHaveText('alpha — tenx-board · P4 build')
  await expect(alpha.locator('[data-field="story"]')).toHaveText('US-003')
  await expect(alpha.locator('tbody tr')).toHaveCount(3)
  await expect(alpha.locator('tbody tr').nth(0).locator('td').nth(1)).toHaveText(
    'Whiteboard shows the phase'
  )
  const active = alpha.locator('tr[aria-current="true"]')
  await expect(active).toHaveCount(1)
  await expect(active).toHaveAttribute('data-story-id', 'US-003')
  await expect(active.locator('.board-story-marker')).toHaveCount(1)
  await expect(active.locator('td').nth(2)).toHaveText('in-progress')

  // AC4: the title's markup is text; no element was created from it.
  const injected = alpha.locator('tr[data-story-id="US-002"] td').nth(1)
  await expect(injected).toHaveText(INJECTION)
  await expect(panel(window).locator('img')).toHaveCount(0)
  expect(await window.title()).not.toBe('pwned')

  // AC3 (beta): state.json fields + "unavailable".
  const beta = section(window, 'beta')
  await expect(beta.getByRole('heading')).toHaveText('beta — beta-epic · P4 build')
  await expect(beta.locator('[data-field="story"]')).toHaveText('US-010')
  await expect(beta.locator('[data-field="unavailable"]')).toHaveText('Story board unavailable.')

  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await window.waitForTimeout(300)
  await window.screenshot({ path: join(EVIDENCE_DIR, 'US-003-board-detail.png') })
})

test('AC2: status.md and state.json edits update the open panel within 3 s', async () => {
  const window = r!.window
  await expect(panel(window)).toBeVisible()
  const alpha = section(window, 'alpha')

  let t0 = Date.now()
  writeFileSync(
    join(dir('alpha'), '.10x', 'status.md'),
    statusMd([...ROWS.slice(0, 2), ['US-003', ROWS[2]![1], 'review'], ['US-004', 'Badges', 'todo']])
  )
  await expect(alpha.locator('tbody tr')).toHaveCount(4, { timeout: LIVE_MS })
  await expect(alpha.locator('tr[data-story-id="US-003"] td').nth(2)).toHaveText('review', {
    timeout: LIVE_MS
  })
  expect(Date.now() - t0).toBeLessThanOrEqual(LIVE_MS + 500)

  t0 = Date.now()
  writeState('alpha', 'US-004')
  await expect(alpha.locator('tr[aria-current="true"]')).toHaveAttribute(
    'data-story-id',
    'US-004',
    { timeout: LIVE_MS }
  )
  await expect(alpha.locator('[data-field="story"]')).toHaveText('US-004')
  expect(Date.now() - t0).toBeLessThanOrEqual(LIVE_MS + 500)
})

test('AC3: status.md removed → "Story board unavailable", state.json fields kept', async () => {
  const window = r!.window
  await expect(panel(window)).toBeVisible()
  const alpha = section(window, 'alpha')
  rmSync(join(dir('alpha'), '.10x', 'status.md'))
  await expect(alpha.locator('[data-field="unavailable"]')).toHaveText('Story board unavailable.', {
    timeout: LIVE_MS
  })
  await expect(alpha.locator('table')).toHaveCount(0)
  await expect(alpha.getByRole('heading')).toHaveText('alpha — tenx-board · P4 build')
  await expect(alpha.locator('[data-field="story"]')).toHaveText('US-004')
  // Back for the next tests.
  writeFileSync(join(dir('alpha'), '.10x', 'status.md'), statusMd(ROWS))
})

test('AC5: Escape closes; the keyboard "10x board" entry opens it', async () => {
  const window = r!.window
  await expect(panel(window)).toBeVisible()
  await window.keyboard.press('Escape')
  await expect(panel(window)).toHaveCount(0)

  const entry = window
    .getByRole('list', { name: 'Office characters' })
    .getByRole('button', { name: '10x board' })
  await expect(entry).toHaveCount(1)
  await entry.focus()
  await window.keyboard.press('Enter')
  await expect(panel(window)).toBeVisible()
  await window.keyboard.press('Escape')
  await expect(panel(window)).toHaveCount(0)
  // Focus stays on the entry (like the character list).
  expect(await window.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe(
    '10x board'
  )

  // The close button closes it too.
  await clickBoard(window)
  await expect(panel(window)).toBeVisible()
  await panel(window).getByRole('button', { name: 'Close details' }).click()
  await expect(panel(window)).toHaveCount(0)
})

test('AC5: the panel closes when the board empties', async () => {
  const window = r!.window
  await clickBoard(window)
  await expect(panel(window)).toBeVisible()
  await send(hookEvent('SessionEnd', { session_id: 'sa', cwd: dir('alpha') }))
  await expect(section(window, 'alpha')).toHaveCount(0, { timeout: 5_000 })
  await expect(panel(window)).toBeVisible()
  await send(hookEvent('SessionEnd', { session_id: 'sb', cwd: dir('beta') }))
  await expect(panel(window)).toHaveCount(0, { timeout: 5_000 })
  await expect(
    window.getByRole('list', { name: 'Office characters' }).getByRole('button', {
      name: '10x board'
    })
  ).toHaveCount(0)
  // A click on the blank board selects nothing.
  await clickBoard(window)
  await expect(panel(window)).toHaveCount(0)
})

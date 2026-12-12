// QA (tenx-board US-003): risk paths of the board detail in the built app that the SDE spec
// leaves to unit tests.
// - AC3: an oversized status.md (> 256 KiB) and a status.md without a story-board table show the
//   state.json fields and "Story board unavailable"; nothing crashes; one `status-too-large` log
//   line without the path; a no-table file is not logged; recovery brings the table back.
// - AC3: a broken state.json while the panel is open → the unknown note + unavailable; recovers.
// - AC4: control / bidi / zero-width characters are removed and a long title is capped (≤ 80).
// - AC2: an active-epic change in state.json switches the panel to that epic's board ≤ 3 s.
// - AC5: the board panel and the character panel replace each other (never both open).
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { SceneSummary } from '../src/renderer/engine/scene'
import {
  hookEvent,
  launchApp,
  postEvent,
  readToken,
  waitSettled,
  type LaunchedApp
} from './helpers'

test.describe.configure({ mode: 'serial' })

const LIVE_MS = 3_000
const PROJECT = 'qa-detail'
let launched: LaunchedApp | undefined
let window: Page
let token = ''
let root = ''
const errors: string[] = []

const projectDir = (): string => join(root, PROJECT)
const tenx = (file: string): string => join(projectDir(), '.10x', file)
const canvas = (page: Page): Locator => page.getByTestId('office-canvas')
const panel = (page: Page): Locator => page.getByTestId('board-detail')
const section = (page: Page): Locator => panel(page).locator('section.board-detail-project')
const cp = (c: number): string => String.fromCodePoint(c)
/** C0/C1 controls, zero-width and bidi controls: must never reach the DOM (AC4). */
const forbidden = (ch: string): boolean => {
  const c = ch.codePointAt(0)!
  return (
    c < 0x20 ||
    (c >= 0x7f && c <= 0x9f) ||
    (c >= 0x200b && c <= 0x200f) ||
    (c >= 0x202a && c <= 0x202e) ||
    (c >= 0x2066 && c <= 0x2069)
  )
}
const log = (): string => readFileSync(join(launched!.userDataDir, 'logs', 'main.log'), 'utf8')

function writeState(epic: string, story: string): void {
  writeFileSync(
    tenx('state.json'),
    JSON.stringify({ active_epic: epic, phase: '5', active_story: story, paused: null })
  )
}

function board(epic: string, rows: [string, string, string][]): string[] {
  return [
    `## Story Board — ${epic}`,
    '| Story | Title | Status |',
    '|---|---|---|',
    ...rows.map(([id, title, status]) => `| ${id} | ${title} | ${status} |`),
    ''
  ]
}

const VALID = [
  '# Status',
  '',
  ...board('alpha-epic', [
    ['US-001', 'First alpha story', 'done'],
    ['US-002', 'Second alpha story', 'in-progress']
  ]),
  ...board('beta-epic', [
    ['US-101', 'Beta one', 'todo'],
    ['US-102', 'Beta two', 'in-progress'],
    ['US-103', 'Beta three', 'todo']
  ])
].join('\n')

async function scene(page: Page): Promise<SceneSummary> {
  return canvas(page).evaluate(
    (el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene
  )
}

async function send(body: Record<string, unknown>): Promise<void> {
  expect((await postEvent(launched!.port, token, body)).status).toBe(202)
}

async function openBoard(): Promise<void> {
  const entry = window
    .getByRole('list', { name: 'Office characters' })
    .getByRole('button', { name: '10x board' })
  await entry.focus()
  await window.keyboard.press('Enter')
  await expect(panel(window)).toBeVisible()
}

test.beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'tenx-detail-qa-')))
  mkdirSync(join(projectDir(), '.10x'), { recursive: true })
  writeState('alpha-epic', 'US-002')
  writeFileSync(tenx('status.md'), VALID)
  launched = await launchApp()
  window = await launched.app.firstWindow()
  window.on('pageerror', (error) => errors.push(String(error)))
  window.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  token = readToken(launched.userDataDir)
  await expect(canvas(window)).toHaveAttribute('data-loop', /.+/, { timeout: 15_000 })
  await send(hookEvent('SessionStart', { session_id: 'qa-d', cwd: projectDir() }))
  await expect
    .poll(async () => (await scene(window)).board?.rows.length ?? 0, { timeout: 10_000 })
    .toBe(1)
  await waitSettled(window)
})

test.afterAll(async () => {
  const text = launched ? log() : ''
  await launched?.dispose()
  launched = undefined
  rmSync(root, { recursive: true, force: true })
  expect(errors).toEqual([])
  expect(text).not.toContain(root)
})

test('QA AC2: an active-epic change switches the open panel to that epic’s board', async () => {
  await openBoard()
  await expect(section(window).locator('tbody tr')).toHaveCount(2)
  await expect(section(window).locator('tr[aria-current="true"]')).toHaveAttribute(
    'data-story-id',
    'US-002'
  )
  const t0 = Date.now()
  writeState('beta-epic', 'US-102')
  await expect(section(window).locator('tbody tr')).toHaveCount(3, { timeout: LIVE_MS })
  await expect(section(window).locator('tr[aria-current="true"]')).toHaveAttribute(
    'data-story-id',
    'US-102'
  )
  await expect(section(window).getByRole('heading')).toHaveText(
    `${PROJECT} — beta-epic · P5 verify`
  )
  expect(Date.now() - t0).toBeLessThanOrEqual(LIVE_MS + 500)
})

test('QA AC3: oversized status.md → unavailable, state.json fields kept, one log line', async () => {
  await expect(panel(window)).toBeVisible()
  const big = `${VALID}\n${'x'.repeat(80)}\n`.repeat(Math.ceil((257 * 1024) / VALID.length))
  expect(big.length).toBeGreaterThan(256 * 1024)
  writeFileSync(tenx('status.md'), big)
  await expect(section(window).locator('[data-field="unavailable"]')).toHaveText(
    'Story board unavailable.',
    { timeout: LIVE_MS }
  )
  await expect(section(window).locator('[data-field="story"]')).toHaveText('US-102')
  await expect(section(window).getByRole('heading')).toHaveText(
    `${PROJECT} — beta-epic · P5 verify`
  )
  await expect
    .poll(
      () =>
        log()
          .split('\n')
          .filter((l) => l.includes('status-too-large')).length,
      {
        timeout: LIVE_MS
      }
    )
    .toBe(1)
  // Still refused on later ticks: no second line.
  await window.waitForTimeout(3_200)
  expect(
    log()
      .split('\n')
      .filter((l) => l.includes('status-too-large'))
  ).toHaveLength(1)
  // Ingest is alive: a new event still reaches the office.
  await send(hookEvent('UserPromptSubmit', { session_id: 'qa-d', cwd: projectDir() }))
  // Recovery.
  writeFileSync(tenx('status.md'), VALID)
  await expect(section(window).locator('tbody tr')).toHaveCount(3, { timeout: LIVE_MS })
})

test('QA AC3: status.md without a story-board table → unavailable, nothing logged', async () => {
  const before = log()
    .split('\n')
    .filter((l) => l.includes('tenx board status-')).length
  writeFileSync(tenx('status.md'), '# Status\n\nNo board here.\n\n## Notes\n| a | b |\n|---|---|\n')
  await expect(section(window).locator('[data-field="unavailable"]')).toBeVisible({
    timeout: LIVE_MS
  })
  await expect(section(window).locator('table')).toHaveCount(0)
  await window.waitForTimeout(1_600)
  expect(
    log()
      .split('\n')
      .filter((l) => l.includes('tenx board status-'))
  ).toHaveLength(before)
  writeFileSync(tenx('status.md'), VALID)
  await expect(section(window).locator('tbody tr')).toHaveCount(3, { timeout: LIVE_MS })
})

test('QA AC3: broken state.json while open → unknown note + unavailable; recovers', async () => {
  writeFileSync(tenx('state.json'), '{ "phase": ')
  await expect(section(window).locator('[data-field="unknown"]')).toBeVisible({ timeout: LIVE_MS })
  await expect(section(window).locator('[data-field="unavailable"]')).toBeVisible()
  await expect(section(window)).toHaveAttribute('data-status', 'unknown')
  writeState('beta-epic', 'US-102')
  await expect(section(window).locator('tbody tr')).toHaveCount(3, { timeout: LIVE_MS })
  await expect(section(window).locator('[data-field="unknown"]')).toHaveCount(0)
})

test('QA AC4: control, bidi and zero-width characters removed; long titles capped', async () => {
  const long = 'L'.repeat(300)
  const hostile = `Bi${cp(0x202e)}di${cp(0x200b)}zero${cp(0x07)}bell${cp(0x85)}nel`
  writeFileSync(
    tenx('status.md'),
    board('beta-epic', [
      ['US-101', hostile, `to${cp(0x2066)}do`],
      ['US-102', long, 'in-progress'],
      [`US-103${cp(0x200f)}`, 'Plain', 'todo']
    ]).join('\n')
  )
  const row = (id: string): Locator => section(window).locator(`tr[data-story-id="${id}"]`)
  await expect(row('US-101').locator('td').nth(1)).toHaveText(/^Bidizero ?bell ?nel$/, {
    timeout: LIVE_MS
  })
  const texts = await section(window)
    .locator('tbody td')
    .evaluateAll((cells) => cells.map((c) => c.textContent ?? ''))
  for (const t of texts) {
    // No C0/C1 controls, bidi controls or zero-width characters reach the DOM.
    expect([...t].filter(forbidden)).toEqual([])
  }
  await expect(row('US-101').locator('td').nth(2)).toHaveText('todo')
  const title = (await row('US-102').locator('td').nth(1).textContent()) ?? ''
  expect(title.length).toBeGreaterThan(0)
  expect(title.length).toBeLessThanOrEqual(80)
  // An id with a trailing RLM is rendered without it.
  await expect(row('US-103')).toHaveCount(1)
  writeFileSync(tenx('status.md'), VALID)
  await expect(row('US-101').locator('td').nth(1)).toHaveText('Beta one', { timeout: LIVE_MS })
})

test('QA AC5: the character panel and the board panel replace each other', async () => {
  await expect(panel(window)).toBeVisible()
  const list = window.getByRole('list', { name: 'Office characters' })
  await list.getByRole('button', { name: new RegExp(`main agent, ${PROJECT}`) }).focus()
  await window.keyboard.press('Enter')
  await expect(window.getByTestId('detail-panel')).toBeVisible()
  await expect(panel(window)).toHaveCount(0)
  await list.getByRole('button', { name: '10x board' }).focus()
  await window.keyboard.press('Enter')
  await expect(panel(window)).toBeVisible()
  await expect(window.getByTestId('detail-panel')).toHaveCount(0)
  await window.keyboard.press('Escape')
  await expect(panel(window)).toHaveCount(0)
  await expect(window.getByTestId('detail-panel')).toHaveCount(0)
})

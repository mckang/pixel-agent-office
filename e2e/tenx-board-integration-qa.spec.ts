// QA tenx-board integration (built app, real hook events, temp 10x projects).
//
// Carry-over US-003 QA F1(b): tenx-board-qa "hidden window → main reads nothing" once saw a read
// while hidden when other Electron instances launched / quit at 2 workers. This spec reproduces
// that on one worker: app A is hidden with a broken state.json, another app instance B is launched
// and quit a few times. Main-side window events of A are recorded. The question is whether A ever
// reads (logs `invalid-json`) while its window is NOT visible. If the read only happens after A's
// window was really shown again (macOS `activate` → showWindow), the board behaves as designed.
//
// Cross-story journey: a session that cds into a subfolder (ADR-009 walk-up) with 10x role
// subagents while the board detail is open, several projects at once, hide/show with the board
// detail open.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { SceneSummary } from '../src/renderer/engine/scene'
import { hookEvent, launchApp, postEvent, readToken, type LaunchedApp } from './helpers'
import { screenLocked } from './inspected'

test.describe.configure({ mode: 'serial' })

const canvas = (page: Page): Locator => page.getByTestId('office-canvas')
type Scene = SceneSummary

async function scene(page: Page): Promise<Scene> {
  return canvas(page).evaluate(
    (el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene
  )
}
const rowsOf = async (page: Page): Promise<unknown> => (await scene(page)).board?.rows ?? null

let root = ''
const errors: string[] = []

test.beforeEach(() => {
  test.skip(screenLocked(), 'macOS screen is locked')
})

test.beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'tenx-int-qa-')))
})
test.afterAll(() => {
  rmSync(root, { recursive: true, force: true })
  expect(errors).toEqual([])
})

function project(name: string, state: Record<string, unknown>, status?: string): string {
  const dir = join(root, name)
  mkdirSync(join(dir, '.10x'), { recursive: true })
  mkdirSync(join(dir, 'src', 'deep'), { recursive: true })
  writeFileSync(join(dir, '.10x', 'state.json'), JSON.stringify(state))
  if (status !== undefined) writeFileSync(join(dir, '.10x', 'status.md'), status)
  return dir
}

const STATUS = [
  '# Status',
  '',
  '## Story Board — tenx-board',
  '| Story | Title | Priority | Size | Status |',
  '|-------|-------|----------|------|--------|',
  '| US-001 | First story | Must | M | done |',
  '| US-002 | Second story | Must | S | in progress |',
  ''
].join('\n')

function watch(page: Page): void {
  page.on('pageerror', (error) => errors.push(String(error)))
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
}

const logOf = (app: LaunchedApp): string =>
  readFileSync(join(app.userDataDir, 'logs', 'main.log'), 'utf8')

test('F1(b) probe: a hidden window never reads while it stays hidden, across other app launches', async () => {
  test.setTimeout(240_000)
  const dir = project('probe-proj', {
    active_epic: 'tenx-board',
    phase: '4',
    active_story: 'US-001',
    paused: null
  })
  const a = await launchApp()
  try {
    const win = await a.app.firstWindow()
    watch(win)
    await expect(canvas(win)).toHaveAttribute('data-loop', /.+/, { timeout: 15_000 })
    const token = readToken(a.userDataDir)
    expect(
      (await postEvent(a.port, token, hookEvent('SessionStart', { session_id: 'p', cwd: dir })))
        .status
    ).toBe(202)
    await expect.poll(() => rowsOf(win), { timeout: 5_000 }).not.toBeNull()
    // Record A's window lifecycle in main, with the visibility at the moment of each event.
    await a.app.evaluate(({ app, BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0]!
      const g = globalThis as unknown as { qaEvents: string[] }
      g.qaEvents = []
      const rec = (name: string): void => {
        g.qaEvents.push(`${name}:visible=${w.isVisible()}:min=${w.isMinimized()}`)
      }
      for (const name of ['show', 'hide', 'focus', 'blur', 'restore', 'minimize'] as const) {
        w.on(name as 'show', () => rec(name))
      }
      app.on('activate', (_e, hasVisible) => g.qaEvents.push(`activate:hasVisible=${hasVisible}`))
      w.hide()
    })
    await win.waitForTimeout(400)
    writeFileSync(join(dir, '.10x', 'state.json'), '{ "phase": ')
    const results: { round: number; events: string[]; logged: number; visible: boolean }[] = []
    for (let round = 0; round < 3; round++) {
      const b = await launchApp()
      await b.app.firstWindow()
      await new Promise((done) => setTimeout(done, 2_500))
      await b.dispose()
      await new Promise((done) => setTimeout(done, 3_500))
      const events = await a.app.evaluate(
        () => (globalThis as unknown as { qaEvents: string[] }).qaEvents
      )
      const visible = await a.app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0]!.isVisible()
      )
      const logged = logOf(a)
        .split('\n')
        .filter((l) => l.includes('tenx board state invalid-json')).length
      results.push({ round, events: [...events], logged, visible })
      if (visible) break
    }
    console.log('F1(b) probe', JSON.stringify(results))
    // The defect would be: invalid-json logged while A was never shown/focused-visible.
    const last = results[results.length - 1]!
    const shownOrFocused = last.events.some(
      (e) => e.startsWith('show:') || e.startsWith('focus:visible=true')
    )
    if (last.logged > 0) expect(shownOrFocused).toBe(true)
    // A focus while the window is not visible would wrongly mark it visible (ipc.ts focus handler).
    expect(last.events.filter((e) => e.startsWith('focus:visible=false'))).toEqual([])
  } finally {
    await a.dispose()
  }
})

// ---- Cross-story journeys (US-001 walk-up + US-002 rows + US-003 detail + US-004 roles) ----

const panel = (page: Page): Locator => page.getByTestId('board-detail')
const sectionOf = (page: Page, name: string): Locator =>
  panel(page)
    .locator('section.board-detail-project')
    .filter({ has: page.locator('h3', { hasText: new RegExp(`^${name} — `) }) })

async function clickBoard(page: Page): Promise<void> {
  const view = (await scene(page)).view!
  const area = (await page.getByTestId('office-view').boundingBox())!
  const k = view.scale / view.dpr
  await page.mouse.click(area.x + view.left + 240.5 * k, area.y + view.top + 10.5 * k)
}

async function boardProjects(page: Page): Promise<string[]> {
  const state = await page.evaluate(() =>
    (
      globalThis as unknown as {
        pixelOffice: { getState(): Promise<{ tenx?: { projects: { project: string }[] } }> }
      }
    ).pixelOffice.getState()
  )
  return state.tenx?.projects.map((p) => p.project) ?? []
}

async function rolesShown(page: Page): Promise<string[]> {
  return (await scene(page)).characters
    .filter((c) => c.tag !== null)
    .map((c) => `${c.role}:${c.tag!.text}`)
    .sort()
}

test('journey: subfolder session with role subagents + several projects + detail open + hide/show + fail-safe', async () => {
  test.setTimeout(180_000)
  const state = (story: string): Record<string, unknown> => ({
    active_epic: 'tenx-board',
    phase: '5',
    active_story: story,
    paused: null
  })
  const alpha = project('alpha', state('US-002'), STATUS)
  const beta = project('beta', { ...state('US-001'), active_epic: 'beta-epic', phase: '4' })
  const gamma = project('gamma', {
    active_epic: 'maintenance',
    phase: '4',
    active_story: 'US-009',
    paused: { epic: 'tenx-board', phase: '4', story: 'US-002' }
  })
  const a = await launchApp({ prefs: { ambientLife: false } })
  try {
    const win = await a.app.firstWindow()
    watch(win)
    await expect(canvas(win)).toHaveAttribute('data-loop', /.+/, { timeout: 15_000 })
    const token = readToken(a.userDataDir)
    const send = async (body: Record<string, unknown>): Promise<void> => {
      expect((await postEvent(a.port, token, body)).status).toBe(202)
    }
    // Session A starts at the alpha root, then works in a subfolder (cwd follows `cd`).
    await send(hookEvent('SessionStart', { session_id: 'ja', cwd: alpha }))
    const deep = join(alpha, 'src', 'deep')
    await send(
      hookEvent('PreToolUse', {
        session_id: 'ja',
        cwd: deep,
        tool_name: 'Bash',
        tool_input: { command: 'ls' }
      })
    )
    // Role subagents from the subfolder; one non-10x type.
    for (const [id, type] of [
      ['impl', 'sde'],
      ['check', 'qa-engineer'],
      ['scout', 'Explore']
    ]) {
      await send(
        hookEvent('SubagentStart', { session_id: 'ja', cwd: deep, agent_id: id, agent_type: type })
      )
    }
    // Session B starts inside a beta subfolder; session C at gamma (paused maintenance).
    await send(hookEvent('SessionStart', { session_id: 'jb', cwd: join(beta, 'src') }))
    await send(hookEvent('SessionStart', { session_id: 'jc', cwd: gamma }))

    await expect
      .poll(() => boardProjects(win), { timeout: 10_000 })
      .toEqual(['alpha', 'beta', 'gamma'])
    await expect
      .poll(() => rolesShown(win), { timeout: 15_000 })
      .toEqual(['qa-engineer:QA', 'sde:SDE'])
    // AC6 across stories: no full path in pushed state nor in the scene probe.
    const stateJson = await win.evaluate(async () =>
      JSON.stringify(
        await (
          globalThis as unknown as { pixelOffice: { getState(): Promise<unknown> } }
        ).pixelOffice.getState()
      )
    )
    expect(stateJson).not.toContain(root)
    expect(JSON.stringify(await scene(win))).not.toContain(root)

    // Detail open: three projects, alpha's story board with US-002 active, gamma paused.
    await clickBoard(win)
    await expect(panel(win)).toBeVisible()
    await expect(panel(win).locator('section.board-detail-project')).toHaveCount(3)
    await expect(sectionOf(win, 'alpha').locator('tr[aria-current="true"]')).toContainText('US-002')
    await expect(sectionOf(win, 'beta').locator('[data-field="unavailable"]')).toBeVisible()
    await expect(sectionOf(win, 'gamma').locator('[data-field="paused"]')).toContainText(
      'tenx-board'
    )

    // Session A moves between subfolders of alpha: still one alpha section (stable key).
    await send(
      hookEvent('PreToolUse', {
        session_id: 'ja',
        cwd: join(alpha, 'src'),
        tool_name: 'Bash',
        tool_input: { command: 'ls' }
      })
    )
    await win.waitForTimeout(2_000)
    expect(await boardProjects(win)).toEqual(['alpha', 'beta', 'gamma'])
    await expect(sectionOf(win, 'alpha')).toHaveCount(1)
    await expect(panel(win)).toBeVisible()

    // Hide with the detail open; alpha moves on while hidden; show → panel current ≤ 3 s.
    await a.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.hide())
    await win.waitForTimeout(500)
    writeFileSync(
      join(alpha, '.10x', 'status.md'),
      STATUS.replace(
        '| US-002 | Second story | Must | S | in progress |',
        '| US-002 | Second story | Must | S | done |'
      ) + '| US-003 | Third story | Must | S | in progress |\n'
    )
    writeFileSync(join(alpha, '.10x', 'state.json'), JSON.stringify(state('US-003')))
    await win.waitForTimeout(2_000)
    const shownAt = Date.now()
    await a.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.show())
    await expect(sectionOf(win, 'alpha').locator('tr[aria-current="true"]')).toContainText(
      'US-003',
      {
        timeout: 3_000
      }
    )
    console.log('journey: panel current after show in', Date.now() - shownAt, 'ms')
    await expect(panel(win)).toBeVisible()
    await expect(sectionOf(win, 'alpha').locator('tbody tr')).toHaveCount(3)
    expect(await rolesShown(win)).toEqual(['qa-engineer:QA', 'sde:SDE'])

    // Fail-safe while open: alpha's state.json broken → alpha unknown, others intact, roles intact.
    writeFileSync(join(alpha, '.10x', 'state.json'), '{ broken')
    await expect(sectionOf(win, 'alpha').locator('[data-field="unknown"]')).toBeVisible({
      timeout: 3_500
    })
    await expect(sectionOf(win, 'alpha').locator('[data-field="unavailable"]')).toBeVisible()
    await expect(sectionOf(win, 'gamma').locator('[data-field="paused"]')).toBeVisible()
    expect(await rolesShown(win)).toEqual(['qa-engineer:QA', 'sde:SDE'])
    // Ingest still works: a new subagent role appears while the board is degraded.
    await send(
      hookEvent('SubagentStart', {
        session_id: 'jb',
        cwd: join(beta, 'src'),
        agent_id: 'sec',
        agent_type: 'security-engineer'
      })
    )
    await expect
      .poll(() => rolesShown(win), { timeout: 15_000 })
      .toEqual(['qa-engineer:QA', 'sde:SDE', 'security-engineer:SEC'])
    writeFileSync(join(alpha, '.10x', 'state.json'), JSON.stringify(state('US-003')))
    await expect(sectionOf(win, 'alpha').locator('tr[aria-current="true"]')).toContainText(
      'US-003',
      {
        timeout: 3_500
      }
    )

    // Projects leave one by one; the panel follows and closes when the board empties.
    await send(hookEvent('SessionEnd', { session_id: 'jc', cwd: gamma }))
    await expect(panel(win).locator('section.board-detail-project')).toHaveCount(2, {
      timeout: 5_000
    })
    await send(hookEvent('SessionEnd', { session_id: 'jb', cwd: join(beta, 'src') }))
    await expect(panel(win).locator('section.board-detail-project')).toHaveCount(1, {
      timeout: 5_000
    })
    await send(hookEvent('SessionEnd', { session_id: 'ja', cwd: join(alpha, 'src') }))
    await expect(panel(win)).toHaveCount(0, { timeout: 5_000 })
    await expect.poll(async () => (await scene(win)).board, { timeout: 5_000 }).toBeNull()
    // One warn line for the broken state, no path in main.log.
    const log = logOf(a)
    expect(log.split('\n').filter((l) => l.includes('tenx board state invalid-json'))).toHaveLength(
      1
    )
    expect(log).not.toContain(root)
  } finally {
    await a.dispose()
  }
})

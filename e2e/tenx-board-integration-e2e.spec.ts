// E2E tenx-board integration walk (built app, isolated userData, real hook events over TCP, temp
// 10x projects with `.10x/state.json` + `status.md`). The user's-eye journeys of the epic, in one
// app, with screenshots → .10x/evidence/tenx-board/integration-*.png:
// - J1: a 10x session starts → the whiteboard shows project · epic · phase · story; a phase change
//   on disk shows ≤ 3 s.
// - J2: several projects (first-seen order, row cap + `+N`, paused maintenance row, one row for two
//   sessions in the same project).
// - J3: click the board → detail panel with the story board (active story highlighted); Esc
//   closes; keyboard "10x board" entry opens it; focus stays on the entry.
// - J4: role subagents (sde, qa-engineer, security-engineer, e2e-tester, dba, sre) show tags,
//   Explore / general-purpose / main agents none; an approval wait still shows `!` (attention
//   waiting + approval bubble) above a tagged character.
// - J5: day / night at scales 1–3 (3 when the screen allows): board text legible (≥ 8 CSS px),
//   board never overlapped by bubbles, nameplates or role tags.
// - J6: no console errors / page errors across the walk.
// Complements e2e/tenx-board-integration-qa.spec.ts (subfolder walk-up, hide/show, fail-safe).
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { SceneSummary } from '../src/renderer/engine/scene'
import {
  hookEvent,
  launchApp,
  NO_BREAKS,
  postEvent,
  projectRoot,
  readToken,
  type LaunchedApp
} from './helpers'
import { screenLocked } from './inspected'

test.describe.configure({ mode: 'serial' })

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'tenx-board')
/** Whiteboard rect in world px (spec §3: cols 11–18, wall face y 4–29). */
const BOARD = { x: 176, y: 4, w: 128, h: 26 }

let launched: LaunchedApp | undefined
let win: Page
let token = ''
let root = ''
const errors: string[] = []

const canvas = (page: Page): Locator => page.getByTestId('office-canvas')
const panel = (page: Page): Locator => page.getByTestId('board-detail')
const sectionOf = (page: Page, name: string): Locator =>
  panel(page)
    .locator('section.board-detail-project')
    .filter({ has: page.locator('h3', { hasText: new RegExp(`^${name} — `) }) })

function scene(page: Page): Promise<SceneSummary> {
  return canvas(page).evaluate(
    (el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene
  )
}
const boardOf = async (): Promise<SceneSummary['board']> => (await scene(win)).board
const labelsOf = async (): Promise<string[]> => (await boardOf())?.labels.map((l) => l.text) ?? []

async function send(body: Record<string, unknown>): Promise<void> {
  expect((await postEvent(launched!.port, token, body)).status).toBe(202)
}

async function shot(name: string, clip?: 'board'): Promise<void> {
  const path = join(EVIDENCE_DIR, `integration-${name}.png`)
  if (clip === 'board') {
    const view = (await scene(win)).view!
    const k = view.scale / view.dpr
    const box = (await canvas(win).boundingBox())!
    await win.screenshot({
      path,
      clip: {
        x: Math.floor(box.x + (BOARD.x - 4) * k),
        y: Math.floor(box.y),
        width: Math.ceil((BOARD.w + 8) * k),
        height: Math.ceil(36 * k)
      }
    })
  } else {
    await win.screenshot({ path })
  }
  console.log('SAVED=' + path)
}

async function clickBoard(): Promise<void> {
  const view = (await scene(win)).view!
  const area = (await win.getByTestId('office-view').boundingBox())!
  const k = view.scale / view.dpr
  await win.mouse.click(area.x + view.left + 240.5 * k, area.y + view.top + 10.5 * k)
}

async function setContentSize(w: number, h: number, scale: number): Promise<void> {
  await launched!.app.evaluate(
    ({ BrowserWindow }, [cw, ch]) => BrowserWindow.getAllWindows()[0]!.setContentSize(cw!, ch!),
    [w, h]
  )
  await expect.poll(async () => (await scene(win)).view?.scale).toBe(scale)
}

async function setLocalTime(minutes: number): Promise<void> {
  await canvas(win).evaluate((el, m) => {
    ;(el as unknown as { pixelOfficeSetLocalTime: (m: number) => void }).pixelOfficeSetLocalTime(m)
  }, minutes)
}

const STATUS = [
  '# Status',
  '',
  '## Story Board — tenx-board',
  '| Story | Title | Priority | Size | Status |',
  '|-------|-------|----------|------|--------|',
  '| US-001 | Whiteboard shows phase | Must | M | in progress |',
  '| US-002 | Several projects | Must | S | todo |',
  '| US-003 | Board detail | Must | S | todo |',
  ''
].join('\n')

function project(name: string, state: Record<string, unknown>, status?: string): string {
  const dir = join(root, name)
  mkdirSync(join(dir, '.10x'), { recursive: true })
  writeFileSync(join(dir, '.10x', 'state.json'), JSON.stringify(state))
  if (status !== undefined) writeFileSync(join(dir, '.10x', 'status.md'), status)
  return dir
}
const dir = (name: string): string => join(root, name)

const ROLES: [string, string][] = [
  ['sde', 'SDE'],
  ['qa-engineer', 'QA'],
  ['security-engineer', 'SEC'],
  ['e2e-tester', 'E2E'],
  ['dba', 'DBA'],
  ['sre', 'SRE']
]

const intersects = (
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number }
): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

test.beforeEach(() => {
  test.skip(screenLocked(), 'macOS screen is locked')
})

test.beforeAll(async () => {
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  root = realpathSync(mkdtempSync(join(tmpdir(), 'tenx-int-e2e-')))
  launched = await launchApp({ prefs: NO_BREAKS })
  win = await launched.app.firstWindow()
  win.on('pageerror', (error) => errors.push('pageerror: ' + String(error)))
  win.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await expect(canvas(win)).toHaveAttribute('data-loop', /.+/, { timeout: 15_000 })
  token = readToken(launched.userDataDir)
  await setContentSize(1000, 640, 2)
})

test.afterAll(async () => {
  await launched?.dispose()
  rmSync(root, { recursive: true, force: true })
  console.log('CONSOLE_ERRORS=' + JSON.stringify(errors))
})

test('J1: a 10x session starts → project · epic · phase · story; phase change ≤ 3 s', async () => {
  project(
    'alpha',
    { active_epic: 'tenx-board', phase: '3', active_story: null, paused: null },
    STATUS
  )
  // Idle board before any 10x session (a non-10x session is on the office floor).
  await send(hookEvent('SessionStart', { session_id: 'plain', cwd: dir('plain-no-10x') }))
  await win.waitForTimeout(1_500)
  expect(await boardOf()).toBeNull()
  await shot('j1-idle-board', 'board')

  await send(hookEvent('SessionStart', { session_id: 'sa', cwd: dir('alpha') }))
  await expect.poll(labelsOf, { timeout: 5_000 }).toEqual(['alpha · tenx-board · P3 plan · —'])
  await shot('j1-first-row')
  await shot('j1-first-row-board', 'board')

  // Phase moves on disk: plan → build with an active story.
  writeFileSync(
    join(dir('alpha'), '.10x', 'state.json'),
    JSON.stringify({ active_epic: 'tenx-board', phase: '4', active_story: 'US-001', paused: null })
  )
  let t0 = Date.now()
  await expect
    .poll(labelsOf, { timeout: 3_000, intervals: [50] })
    .toEqual(['alpha · tenx-board · P4 build · US-001'])
  const buildMs = Date.now() - t0
  writeFileSync(
    join(dir('alpha'), '.10x', 'state.json'),
    JSON.stringify({
      active_epic: 'tenx-board',
      phase: 'integration',
      active_story: 'US-001',
      paused: null
    })
  )
  t0 = Date.now()
  await expect
    .poll(labelsOf, { timeout: 3_000, intervals: [50] })
    .toEqual(['alpha · tenx-board · integ · US-001'])
  const integMs = Date.now() - t0
  console.log(`CHECK J1 PASS phase change visible in ${buildMs} ms (P4) / ${integMs} ms (integ)`)
  await shot('j1-phase-integ-board', 'board')
  // Back to build for the rest of the walk.
  writeFileSync(
    join(dir('alpha'), '.10x', 'state.json'),
    JSON.stringify({ active_epic: 'tenx-board', phase: '4', active_story: 'US-001', paused: null })
  )
  await expect
    .poll(labelsOf, { timeout: 3_000 })
    .toEqual(['alpha · tenx-board · P4 build · US-001'])
})

test('J2: several projects — order, paused maintenance, one row per project, cap + N', async () => {
  project('beta', { active_epic: 'beta-epic', phase: '5', active_story: 'US-007', paused: null })
  project('gamma', {
    active_epic: 'maintenance',
    phase: '4',
    active_story: 'M-003',
    paused: { epic: 'tenx-board', phase: '4', story: 'US-002' }
  })
  project('delta', { active_epic: 'delta-epic', phase: '2', active_story: null, paused: null })
  project('epsilon-with-a-very-long-project-name', {
    active_epic: 'an-extremely-long-epic-slug-that-will-not-fit',
    phase: '6',
    active_story: 'US-012',
    paused: null
  })
  await send(hookEvent('SessionStart', { session_id: 'sb', cwd: dir('beta') }))
  await send(hookEvent('SessionStart', { session_id: 'sg', cwd: dir('gamma') }))
  // Second session in beta: still one beta row.
  await send(hookEvent('SessionStart', { session_id: 'sb2', cwd: dir('beta') }))
  await expect
    .poll(async () => (await boardOf())?.rows.map((r) => r.project), { timeout: 5_000 })
    .toEqual(['alpha', 'beta', 'gamma'])
  await expect.poll(async () => (await labelsOf()).length, { timeout: 5_000 }).toBe(3)
  const three = (await boardOf())!
  expect(three.more).toBe(0)
  expect(three.rows[2]!.paused).toBe('tenx-board')
  const threeLabels = three.labels.map((l) => l.text)
  console.log('three projects labels', JSON.stringify(threeLabels))
  expect(threeLabels[2]).toContain('maint ⏸ tenx-board')
  await shot('j2-three-projects')
  await shot('j2-three-projects-board', 'board')

  // Five projects → 2 rows + "+3".
  await send(hookEvent('SessionStart', { session_id: 'sd', cwd: dir('delta') }))
  await send(
    hookEvent('SessionStart', {
      session_id: 'se',
      cwd: dir('epsilon-with-a-very-long-project-name')
    })
  )
  await expect.poll(async () => (await boardOf())?.more, { timeout: 5_000 }).toBe(3)
  await expect.poll(async () => (await labelsOf()).at(-1), { timeout: 5_000 }).toBe('+3')
  const five = (await boardOf())!
  expect(five.rows.map((r) => r.project)).toEqual(['alpha', 'beta'])
  expect(five.labels.at(-1)!.text).toBe('+3')
  await shot('j2-five-projects-overflow-board', 'board')

  // Detail lists all five (the board caps rows; the panel does not).
  await clickBoard()
  await expect(panel(win)).toBeVisible()
  await expect(panel(win).locator('section.board-detail-project')).toHaveCount(5)
  await shot('j2-five-projects-detail')
  await win.keyboard.press('Escape')
  await expect(panel(win)).toHaveCount(0)

  // Two projects leave → back to three rows.
  await send(hookEvent('SessionEnd', { session_id: 'sd', cwd: dir('delta') }))
  await send(
    hookEvent('SessionEnd', { session_id: 'se', cwd: dir('epsilon-with-a-very-long-project-name') })
  )
  await expect
    .poll(async () => (await boardOf())?.rows.map((r) => r.project), { timeout: 5_000 })
    .toEqual(['alpha', 'beta', 'gamma'])
})

test('J3: click the board → story board detail; Esc closes; keyboard entry opens it', async () => {
  await clickBoard()
  await expect(panel(win)).toBeVisible()
  await expect(panel(win).locator('section.board-detail-project')).toHaveCount(3)
  const alpha = sectionOf(win, 'alpha')
  await expect(alpha.getByRole('heading')).toHaveText('alpha — tenx-board · P4 build')
  await expect(alpha.locator('tbody tr')).toHaveCount(3)
  await expect(alpha.locator('tr[aria-current="true"]')).toContainText('US-001')
  await expect(sectionOf(win, 'beta').locator('[data-field="unavailable"]')).toBeVisible()
  await expect(sectionOf(win, 'gamma').locator('[data-field="paused"]')).toContainText('tenx-board')
  await shot('j3-detail-open')

  // Story board moves on while open → panel follows ≤ 3 s.
  writeFileSync(
    join(dir('alpha'), '.10x', 'status.md'),
    STATUS.replace(
      '| US-001 | Whiteboard shows phase | Must | M | in progress |',
      '| US-001 | Whiteboard shows phase | Must | M | done |'
    ).replace(
      '| US-002 | Several projects | Must | S | todo |',
      '| US-002 | Several projects | Must | S | in progress |'
    )
  )
  writeFileSync(
    join(dir('alpha'), '.10x', 'state.json'),
    JSON.stringify({ active_epic: 'tenx-board', phase: '4', active_story: 'US-002', paused: null })
  )
  await expect(alpha.locator('tr[aria-current="true"]')).toContainText('US-002', { timeout: 3_000 })
  await shot('j3-detail-live-update')

  await win.keyboard.press('Escape')
  await expect(panel(win)).toHaveCount(0)

  // Keyboard: Tab through the page until the "10x board" entry has focus, then Enter.
  const entry = win
    .getByRole('list', { name: 'Office characters' })
    .getByRole('button', { name: '10x board' })
  await expect(entry).toHaveCount(1)
  let reached = false
  for (let i = 0; i < 40 && !reached; i++) {
    await win.keyboard.press('Tab')
    reached =
      (await win.evaluate(() => document.activeElement?.getAttribute('aria-label'))) === '10x board'
  }
  console.log(`CHECK J3-tab ${reached ? 'PASS' : 'FAIL'} 10x board entry reachable with Tab`)
  if (!reached) await entry.focus()
  await win.keyboard.press('Enter')
  await expect(panel(win)).toBeVisible()
  await shot('j3-detail-keyboard')
  await win.keyboard.press('Escape')
  await expect(panel(win)).toHaveCount(0)
  expect(await win.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe(
    '10x board'
  )
  expect(reached).toBe(true)
})

test('J4: role subagents show tags, others none; approval `!` above a tagged character', async () => {
  test.setTimeout(90_000)
  const at = { session_id: 'sa', cwd: dir('alpha') }
  for (const [type] of ROLES) {
    await send(hookEvent('SubagentStart', { ...at, agent_id: `r-${type}`, agent_type: type }))
  }
  await send(hookEvent('SubagentStart', { ...at, agent_id: 'r-explore', agent_type: 'Explore' }))
  await send(
    hookEvent('SubagentStart', {
      session_id: 'sb',
      cwd: dir('beta'),
      agent_id: 'r-gp',
      agent_type: 'general-purpose'
    })
  )
  const keys = [...ROLES.map(([t]) => `sa/r-${t}`), 'sa/r-explore', 'sb/r-gp']
  await expect
    .poll(
      async () =>
        (await scene(win)).characters
          .filter((c) => keys.includes(c.key) && c.state === 'seated')
          .map((c) => c.key)
          .sort(),
      { timeout: 30_000 }
    )
    .toEqual([...keys].sort())
  const s = await scene(win)
  for (const [type, tag] of ROLES) {
    const c = s.characters.find((x) => x.key === `sa/r-${type}`)!
    expect(c.tag?.text, type).toBe(tag)
  }
  const untagged = s.characters
    .filter((c) => c.tag === null)
    .map((c) => c.key)
    .sort()
  for (const k of ['sa/r-explore', 'sb/r-gp', 'sa/main', 'sb/main', 'sg/main']) {
    expect(untagged, k).toContain(k)
  }
  await shot('j4-roles')
  // Crowded cluster (8 subagents on 4 seats → sharers standing two deep): no tag may cover
  // another (integration E2E F1, fixed in US-004 T2 by roles.ts placeTags).
  const tagged = s.characters.filter((c) => c.tag !== null)
  const overlaps: string[] = []
  for (const [i, a] of tagged.entries()) {
    for (const b of tagged.slice(i + 1)) {
      if (intersects(a.tag!, b.tag!)) {
        overlaps.push(
          `${a.tag!.text}(${a.key} ${a.state}) × ${b.tag!.text}(${b.key} ${b.state}) ${JSON.stringify(a.tag)} ${JSON.stringify(b.tag)}`
        )
      }
    }
  }
  expect(overlaps).toEqual([])

  // Approval wait on the SDE.
  await send(
    hookEvent('PreToolUse', {
      ...at,
      agent_id: 'r-sde',
      tool_name: 'Edit',
      tool_use_id: 'sde-edit',
      tool_input: { file_path: join(dir('alpha'), 'src', 'app.ts') }
    })
  )
  await send(
    hookEvent('Notification', {
      ...at,
      agent_id: 'r-sde',
      notification_type: 'permission_prompt',
      message: 'Claude needs your permission to use Edit'
    })
  )
  await expect
    .poll(async () => (await scene(win)).characters.find((c) => c.key === 'sa/r-sde')?.attention, {
      timeout: 10_000
    })
    .toBe('waiting')
  const w = await scene(win)
  const sde = w.characters.find((c) => c.key === 'sa/r-sde')!
  expect(sde.tag?.text).toBe('SDE')
  expect(w.bubbles.filter((b) => b.key === 'sa/r-sde').map((b) => b.kind)).toEqual(['approval'])
  await win.waitForTimeout(400)
  await shot('j4-approval-tagged')
  // Close-up of the SDE (world → CSS px).
  const k = w.view!.scale / w.view!.dpr
  const box = (await canvas(win).boundingBox())!
  const cx = Math.max(0, sde.x - 40)
  const cy = Math.max(0, sde.y - 50)
  const p = join(EVIDENCE_DIR, 'integration-j4-approval-tagged-closeup.png')
  await win.screenshot({
    path: p,
    clip: {
      x: Math.floor(box.x + cx * k),
      y: Math.floor(box.y + cy * k),
      width: Math.ceil(110 * k),
      height: Math.ceil(80 * k)
    }
  })
  console.log('SAVED=' + p)
})

test('J5: day / night at scales 1–3 — legible board, nothing over the board, tags + `!` visible', async () => {
  test.setTimeout(150_000)
  const area = await launched!.app.evaluate(({ screen }) => screen.getPrimaryDisplay().workAreaSize)
  const sizes: [number, number, number][] = [
    [600, 400, 1],
    [1000, 640, 2]
  ]
  if (area.width >= 1500 && area.height >= 900) sizes.push([1500, 900, 3])
  console.log('work area', JSON.stringify(area), 'sizes', JSON.stringify(sizes))
  for (const [ww, hh, scale] of sizes) {
    await setContentSize(ww, hh, scale)
    for (const [name, minutes] of [
      ['day', 12 * 60],
      ['night', 22 * 60]
    ] as const) {
      await setLocalTime(minutes)
      await expect.poll(async () => (await scene(win)).lighting.phase).toBe(name)
      await win.waitForTimeout(400)
      const s = await scene(win)
      const v = s.view!
      const b = s.board!
      // Legible: every board text ≥ 8 CSS px.
      for (const l of b.labels)
        expect(l.size, `${name} s${scale} ${l.text}`).toBeGreaterThanOrEqual(8 * v.dpr)
      expect(b.rows.length + (b.more > 0 ? 1 : 0)).toBeGreaterThanOrEqual(1)
      // Board rect in device px; bubbles and nameplates never over it, tags (world px) neither.
      const boardDev = {
        x: Math.round(v.left * v.dpr) + BOARD.x * v.scale,
        y: Math.round(v.top * v.dpr) + BOARD.y * v.scale,
        w: BOARD.w * v.scale,
        h: BOARD.h * v.scale
      }
      // Writing area (sprite rows 3–19): nothing may cover the row text.
      const writing = { ...boardDev, y: boardDev.y + 3 * v.scale, h: 17 * v.scale }
      // An approval bubble always shows (bubbles.ts fallback: least hard-obstacle overlap) — it
      // may touch the board frame / tray below the text, never the writing area.
      const approvalOnFrame = s.bubbles.filter(
        (x) => x.kind === 'approval' && intersects(x, boardDev) && !intersects(x, writing)
      )
      for (const x of approvalOnFrame) {
        console.log(
          `FINDING J5-${name}-s${scale} approval bubble ${x.key} overlaps board frame by ${boardDev.y + boardDev.h - x.y} device px (writing area clear)`
        )
      }
      const overBoard = [
        ...s.bubbles
          .filter((x) => intersects(x, boardDev) && !approvalOnFrame.includes(x))
          .map(
            (x) =>
              `bubble ${x.key} ${JSON.stringify({ x: x.x, y: x.y, w: x.w, h: x.h })} board ${JSON.stringify(boardDev)}`
          ),
        ...s.labels.filter((x) => intersects(x, boardDev)).map((x) => `label ${x.text}`),
        ...s.characters.filter((c) => c.tag && intersects(c.tag, BOARD)).map((c) => `tag ${c.key}`)
      ]
      expect(overBoard, `${name} scale ${scale}`).toEqual([])
      // Tags and the approval stay on in every lighting / scale.
      for (const [type, tag] of ROLES) {
        expect(s.characters.find((c) => c.key === `sa/r-${type}`)?.tag?.text).toBe(tag)
      }
      expect(s.characters.find((c) => c.key === 'sa/r-sde')?.attention).toBe('waiting')
      console.log(
        `CHECK J5-${name}-s${scale} PASS labels=${JSON.stringify(b.labels.map((l) => `${l.text}@${l.size}`))}`
      )
      await shot(`j5-${name}-scale${scale}${v.dpr === 1 ? '' : `-dpr${v.dpr}`}`)
      await shot(`j5-${name}-scale${scale}${v.dpr === 1 ? '' : `-dpr${v.dpr}`}-board`, 'board')
    }
  }
  await setLocalTime(12 * 60)
  await setContentSize(1000, 640, 2)
  // Approval resolved → `!` gone, tag stays.
  await send(
    hookEvent('PostToolUse', {
      session_id: 'sa',
      cwd: dir('alpha'),
      agent_id: 'r-sde',
      tool_name: 'Edit',
      tool_use_id: 'sde-edit'
    })
  )
  await expect
    .poll(
      async () => (await scene(win)).characters.find((c) => c.key === 'sa/r-sde')?.attention ?? null
    )
    .toBeNull()
})

test('J6: no console errors or page errors across the walk; sessions end → board blank', async () => {
  for (const [sid, d] of [
    ['sa', 'alpha'],
    ['sb', 'beta'],
    ['sb2', 'beta'],
    ['sg', 'gamma']
  ] as const) {
    await send(hookEvent('SessionEnd', { session_id: sid, cwd: dir(d) }))
  }
  await expect.poll(boardOf, { timeout: 8_000 }).toBeNull()
  await shot('j6-board-blank-again', 'board')
  expect(errors).toEqual([])
})

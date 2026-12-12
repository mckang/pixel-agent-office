// QA re-verify of the tenx-board integration fix pass (US-004 T2), built app, real hook events,
// temp 10x projects:
// - F2 / US-004 m1 / E2E F1: a crowded cluster (one session, 10 role subagents on 4 seats, so
//   sharers stand two deep) with several of them waiting for approval: no tag covers another tag
//   or any waiting character's raised arm / `!` marker (cue boxes from roles.ts `cueBoxes`, the
//   same geometry the renderer avoids). Evidence: .10x/evidence/tenx-board/integration-fix-*.png.
// - F3 / TX-EPIC-L1: 18 live 10x projects → main sends 16 + `more: 2`; the whiteboard's `+N` and
//   the detail panel (16 sections + "+2 more projects not shown.") agree with the true total.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { SceneSummary } from '../src/renderer/engine/scene'
import type { Pose } from '../src/renderer/engine/characters'
import { cueBoxes } from '../src/renderer/engine/roles'
import type { OfficeState } from '../src/shared/types'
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
type Box = { x: number; y: number; w: number; h: number }
type SceneChar = SceneSummary['characters'][number]

let launched: LaunchedApp | undefined
let win: Page
let token = ''
let root = ''
const errors: string[] = []

const canvas = (page: Page): Locator => page.getByTestId('office-canvas')
const scene = (page: Page): Promise<SceneSummary> =>
  canvas(page).evaluate(
    (el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene
  )
const getState = (page: Page): Promise<OfficeState> =>
  page.evaluate(() =>
    (
      globalThis as unknown as { pixelOffice: { getState(): Promise<OfficeState> } }
    ).pixelOffice.getState()
  )

async function send(body: Record<string, unknown>): Promise<void> {
  expect((await postEvent(launched!.port, token, body)).status).toBe(202)
}

function project(name: string): string {
  const dir = join(root, name)
  mkdirSync(join(dir, '.10x'), { recursive: true })
  writeFileSync(
    join(dir, '.10x', 'state.json'),
    JSON.stringify({ active_epic: 'tenx-board', phase: '4', active_story: 'US-001', paused: null })
  )
  return dir
}

const intersects = (a: Box, b: Box): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

const cuesOf = (c: SceneChar): Box[] =>
  cueBoxes({
    key: c.key,
    x: c.x,
    y: c.y,
    pose: c.pose as Pose,
    flip: c.facing === 'left',
    attention: c.attention,
    raisedHand: c.raisedHand
  })

test.beforeEach(() => {
  test.skip(screenLocked(), 'macOS screen is locked')
})

test.beforeAll(async () => {
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  root = realpathSync(mkdtempSync(join(tmpdir(), 'tenx-fix-qa-')))
  launched = await launchApp({ prefs: NO_BREAKS })
  win = await launched.app.firstWindow()
  win.on('pageerror', (error) => errors.push('pageerror: ' + String(error)))
  win.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await expect(canvas(win)).toHaveAttribute('data-loop', /.+/, { timeout: 15_000 })
  token = readToken(launched.userDataDir)
  await launched.app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.setContentSize(1000, 640)
  )
  await expect.poll(async () => (await scene(win)).view?.scale).toBe(2)
})

test.afterAll(async () => {
  await launched?.dispose()
  rmSync(root, { recursive: true, force: true })
  expect(errors).toEqual([])
})

const ROLE_TYPES = ['sde', 'qa-engineer', 'security-engineer', 'e2e-tester', 'dba', 'sre']

test('F2 / m1 / E2E F1: crowded cluster with waiters — no tag covers a tag, a raised arm or a `!`', async () => {
  test.setTimeout(90_000)
  const at = { session_id: 'crowd', cwd: project('crowd') }
  await send(hookEvent('SessionStart', at))
  const ids = Array.from({ length: 10 }, (_, i) => `r${i}`)
  for (const [i, id] of ids.entries()) {
    await send(hookEvent('SubagentStart', { ...at, agent_id: id, agent_type: ROLE_TYPES[i % 6] }))
  }
  const keys = ids.map((id) => `crowd/${id}`)
  await expect
    .poll(
      async () =>
        (await scene(win)).characters.filter((c) => keys.includes(c.key) && c.state === 'seated')
          .length,
      { timeout: 40_000 }
    )
    .toBe(keys.length)

  // Every other subagent asks for approval (sharers standing next to each other wait).
  const waiters = ids.filter((_, i) => i % 2 === 1)
  for (const id of waiters) {
    await send(
      hookEvent('PreToolUse', {
        ...at,
        agent_id: id,
        tool_name: 'Edit',
        tool_use_id: `${id}-edit`,
        tool_input: { file_path: join(at.cwd, 'src', `${id}.ts`) }
      })
    )
    await send(
      hookEvent('Notification', {
        ...at,
        agent_id: id,
        notification_type: 'permission_prompt',
        message: 'Claude needs your permission to use Edit'
      })
    )
  }
  await expect
    .poll(
      async () =>
        (await scene(win)).characters.filter(
          (c) => waiters.map((w) => `crowd/${w}`).includes(c.key) && c.attention === 'waiting'
        ).length,
      { timeout: 10_000 }
    )
    .toBe(waiters.length)
  await win.waitForTimeout(600)

  const s = await scene(win)
  const crowd = s.characters.filter((c) => keys.includes(c.key))
  const tagged = crowd.filter((c) => c.tag !== null)
  const cues = s.characters.flatMap((c) => cuesOf(c).map((b) => ({ key: c.key, ...b })))
  const tagOverlaps: string[] = []
  for (const [i, a] of tagged.entries()) {
    for (const b of tagged.slice(i + 1)) {
      if (intersects(a.tag!, b.tag!)) tagOverlaps.push(`${a.key}×${b.key}`)
    }
  }
  const cueOverlaps: string[] = []
  for (const c of tagged) {
    for (const q of cues) if (intersects(c.tag!, q)) cueOverlaps.push(`${c.key} tag × ${q.key} cue`)
  }
  // Where the tags went: right of the face (the accepted place), left, or beside the torso.
  const spots = tagged.map((c) => {
    const right = c.tag!.x >= c.x + 8
    const low = c.tag!.y - c.y >= 13
    return `${c.key}:${c.tag!.text}:${right ? 'right' : 'left'}${low ? '/torso' : ''}`
  })
  console.log(
    'CROWD ' +
      JSON.stringify({
        tagged: tagged.length,
        omitted: crowd.filter((c) => c.role && !c.tag).map((c) => c.key),
        waiting: crowd.filter((c) => c.attention === 'waiting').map((c) => c.key),
        spots,
        cueBoxes: cues.length
      })
  )
  const shotPath = join(EVIDENCE_DIR, 'integration-fix-crowd.png')
  await win.screenshot({ path: shotPath })
  console.log('SAVED=' + shotPath)
  // Close-up around the crowd (world → CSS px).
  const k = s.view!.scale / s.view!.dpr
  const box = (await canvas(win).boundingBox())!
  const xs = crowd.map((c) => c.x)
  const ys = crowd.map((c) => c.y)
  const x0 = Math.max(0, Math.min(...xs) - 30)
  const y0 = Math.max(0, Math.min(...ys) - 24)
  const cropPath = join(EVIDENCE_DIR, 'integration-fix-crowd-crop.png')
  await win.screenshot({
    path: cropPath,
    clip: {
      x: Math.floor(box.x + x0 * k),
      y: Math.floor(box.y + y0 * k),
      width: Math.ceil((Math.max(...xs) - x0 + 50) * k),
      height: Math.ceil((Math.max(...ys) - y0 + 40) * k)
    }
  })
  console.log('SAVED=' + cropPath)

  expect(tagOverlaps).toEqual([])
  expect(cueOverlaps).toEqual([])
  // QA re-verify finding R1 (MINOR): with 10 role subagents and 5 of them waiting, one waiting
  // subagent finds no free spot and loses its tag for as long as the crowd stays (placeTags leaves
  // it out by design). Pinned here so a change is deliberate; ideally every tag finds a spot.
  const omitted = crowd.filter((c) => c.role && !c.tag)
  expect(omitted.length).toBeLessThanOrEqual(1)
  // Each waiter keeps its approval bubble.
  for (const w of waiters) {
    expect(s.bubbles.filter((b) => b.key === `crowd/${w}`).map((b) => b.kind)).toContain('approval')
  }

  // Clean up for the next test.
  for (const id of ids) await send(hookEvent('SubagentStop', { ...at, agent_id: id }))
  await send(hookEvent('SessionEnd', at))
  await expect
    .poll(async () => (await scene(win)).characters.filter((c) => c.sessionId === 'crowd').length, {
      timeout: 20_000
    })
    .toBe(0)
})

test('F3 / TX-EPIC-L1: 18 projects → 16 sent + more 2; board +N and detail note agree', async () => {
  test.setTimeout(60_000)
  const names = Array.from({ length: 18 }, (_, i) => `p${String(i + 1).padStart(2, '0')}`)
  for (const name of names) {
    await send(hookEvent('SessionStart', { session_id: `s-${name}`, cwd: project(name) }))
  }
  await expect
    .poll(
      async () => {
        const t = (await getState(win)).tenx
        return { n: t?.projects.length, more: t?.more }
      },
      { timeout: 10_000 }
    )
    .toEqual({ n: 16, more: 2 })
  const t = (await getState(win)).tenx!
  // First-seen order: the first 16 are sent.
  expect(t.projects.map((p) => p.project)).toEqual(names.slice(0, 16))
  // Whiteboard (scale 2: cap 3 → 2 rows + `+N`): N is the true remainder of all 18.
  // The labels are those of the last overlay draw, which can trail the model by a frame or two.
  await expect
    .poll(async () => {
      const b = (await scene(win)).board!
      return { total: b.rows.length + b.more, last: b.labels.at(-1)?.text, more: `+${b.more}` }
    })
    .toEqual({ total: 18, last: expect.stringMatching(/^\+\d+$/), more: expect.any(String) })
  await expect
    .poll(async () => {
      const b = (await scene(win)).board!
      return b.labels.at(-1)?.text === `+${b.more}`
    })
    .toBe(true)
  await win.screenshot({ path: join(EVIDENCE_DIR, 'integration-fix-cap-board.png') })

  // Detail panel: 16 sections + the note for the 2 not sent.
  // The keyboard entry (off-canvas, focus + Enter like a keyboard user).
  await win.getByRole('button', { name: '10x board' }).focus()
  await win.keyboard.press('Enter')
  const panel = win.getByTestId('board-detail')
  await expect(panel).toBeVisible()
  await expect(panel.locator('section.board-detail-project')).toHaveCount(16)
  await expect(panel.locator('[data-field="more"]')).toHaveText('+2 more projects not shown.')
  await win.screenshot({ path: join(EVIDENCE_DIR, 'integration-fix-cap-detail.png') })

  // One sent project leaves → p17 moves up into the 16, more 1; the board total follows.
  await send(hookEvent('SessionEnd', { session_id: 's-p01', cwd: join(root, 'p01') }))
  await expect.poll(async () => (await getState(win)).tenx?.more, { timeout: 10_000 }).toBe(1)
  expect((await getState(win)).tenx!.projects.map((p) => p.project)).toEqual(names.slice(1, 17))
  await expect(panel.locator('[data-field="more"]')).toHaveText('+1 more project not shown.')
  await expect
    .poll(async () => {
      const b = (await scene(win)).board!
      return b.rows.length + b.more
    })
    .toBe(17)
  // Two more leave → 16 left: no `more`, no note, board total 16.
  for (const n of ['p02', 'p03']) {
    await send(hookEvent('SessionEnd', { session_id: `s-${n}`, cwd: join(root, n) }))
  }
  await expect
    .poll(
      async () => {
        const x = (await getState(win)).tenx
        return { n: x?.projects.length, more: x?.more }
      },
      { timeout: 10_000 }
    )
    .toEqual({ n: 15, more: undefined })
  await expect(panel.locator('[data-field="more"]')).toHaveCount(0)
  await expect
    .poll(async () => {
      const b = (await scene(win)).board!
      return b.rows.length + b.more
    })
    .toBe(15)
})

// tenx-board US-001: the office whiteboard shows a live 10x project's phase (built app, isolated
// userData, real hook events over TCP whose `cwd` is a temp project with `.10x/state.json`).
// - AC5: a session in a directory without `.10x/` → no board rows (blank board).
// - AC1: a session in a 10x project → one row `project · epic · phase · story` (scene probe
//   `board`), drawn on the wall (screenshots day / night at scale 1 and 2 →
//   .10x/evidence/tenx-board/US-001-*.png).
// - AC6: neither `getState()` nor the scene probe contain the project's full path.
// - AC2: `state.json` edited → the row follows within 3 s.
// - AC3: window hidden → edit → no state push while hidden; on show the row is current at once
//   (QA F4: main re-pushes the fresh board < 300 ms after show).
// - ADR-009: a session whose cwd moves into a subfolder keeps the project's row (same key).
// - AC4: invalid JSON → `unknown` row, app keeps working, one log line (no path); fixed → back;
//   `state.json` replaced by a symlink → `unknown`.
// - AC8: SessionEnd of the project's last session → the row disappears.
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { SceneSummary } from '../src/renderer/engine/scene'
import type { OfficeState } from '../src/shared/types'
import {
  hookEvent,
  launchApp,
  postEvent,
  projectRoot,
  readToken,
  type LaunchedApp
} from './helpers'
import { screenLocked } from './inspected'

test.describe.configure({ mode: 'serial' })

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'tenx-board')
const PROJECT = 'proj-alpha'
const SESSION = 'tenx-a'

let launched: LaunchedApp | undefined
let window: Page
let token = ''
let root = ''
let projectDir = ''
let plainDir = ''
const errors: string[] = []

const canvas = (page: Page): Locator => page.getByTestId('office-canvas')

function scene(page: Page): Promise<SceneSummary> {
  return canvas(page).evaluate(
    (el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene
  )
}

type BoardRows = NonNullable<SceneSummary['board']>['rows']

async function rows(page: Page): Promise<BoardRows | null> {
  return (await scene(page)).board?.rows ?? null
}

function getState(page: Page): Promise<OfficeState> {
  return page.evaluate(() =>
    (
      globalThis as unknown as { pixelOffice: { getState(): Promise<OfficeState> } }
    ).pixelOffice.getState()
  )
}

const statePath = (): string => join(projectDir, '.10x', 'state.json')

function writeState(state: Record<string, unknown>): void {
  writeFileSync(statePath(), JSON.stringify(state, null, 2))
}

const STATE_P4 = {
  roadmap_approved: true,
  active_epic: 'tenx-board',
  phase: '4',
  active_story: 'US-001',
  paused: null
}

async function send(body: Record<string, unknown>): Promise<void> {
  expect((await postEvent(launched!.port, token, body)).status).toBe(202)
}

const row = (over: Partial<BoardRows[number]> = {}): BoardRows[number] => ({
  project: PROJECT,
  phaseLabel: 'P4 build',
  epic: 'tenx-board',
  story: 'US-001',
  status: 'ok',
  ...over
})

async function setContentSize(width: number, height: number, scale: number): Promise<void> {
  await launched!.app.evaluate(
    ({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0]!.setContentSize(w!, h!),
    [width, height]
  )
  await expect.poll(async () => (await scene(window)).view?.scale).toBe(scale)
}

test.beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'tenx-e2e-')))
  projectDir = join(root, PROJECT)
  plainDir = join(root, 'plain-project')
  mkdirSync(join(projectDir, '.10x'), { recursive: true })
  mkdirSync(plainDir, { recursive: true })
  writeState(STATE_P4)
  launched = await launchApp()
  window = await launched.app.firstWindow()
  window.on('pageerror', (error) => errors.push(String(error)))
  window.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  token = readToken(launched.userDataDir)
  await expect(canvas(window)).toHaveAttribute('data-loop', /.+/, { timeout: 15_000 })
  await setContentSize(1000, 640, 2)
})

test.afterAll(async () => {
  await launched?.dispose()
  launched = undefined
  rmSync(root, { recursive: true, force: true })
  expect(errors).toEqual([])
})

test('AC5 / AC1 / AC6: no row without .10x; one row for the 10x project; no full path reaches the renderer', async () => {
  await send(hookEvent('SessionStart', { session_id: 'tenx-plain', cwd: plainDir }))
  await expect.poll(async () => (await scene(window)).characters.length).toBeGreaterThan(0)
  // Give the service a poll period: still no board (AC5).
  await window.waitForTimeout(1_800)
  expect(await rows(window)).toBeNull()
  expect((await getState(window)).tenx).toBeUndefined()

  await send(hookEvent('SessionStart', { session_id: SESSION, cwd: projectDir }))
  await expect.poll(() => rows(window), { timeout: 5_000 }).toEqual([row()])

  // AC6: only the basename and the board model; never the path (nor its parent).
  const state = JSON.stringify(await getState(window))
  const summary = JSON.stringify(await scene(window))
  expect(state).toContain(PROJECT)
  for (const text of [state, summary]) {
    expect(text).not.toContain(projectDir)
    expect(text).not.toContain(root)
    expect(text).not.toContain(plainDir)
  }
})

test('AC2: an edit of state.json shows within 3 s', async () => {
  const t0 = Date.now()
  writeState({ ...STATE_P4, phase: '5', active_story: 'US-002' })
  await expect
    .poll(() => rows(window), { timeout: 3_000, intervals: [100] })
    .toEqual([row({ phaseLabel: 'P5 verify', story: 'US-002' })])
  expect(Date.now() - t0).toBeLessThanOrEqual(3_000)
})

test('AC3: hidden → edit → nothing pushed; on show the board is current at once', async () => {
  // Real hide/show (like the sibling specs): cannot be observed while the macOS screen is locked.
  test.skip(screenLocked(), 'macOS screen is locked: real hide/show cannot be observed')
  const app = launched!.app
  // Own setup, so the test also passes run alone: the project's session and a P5 board (the
  // same state AC2 leaves behind, so the full-file run is unchanged).
  await send(hookEvent('SessionStart', { session_id: SESSION, cwd: projectDir }))
  writeState({ ...STATE_P4, phase: '5', active_story: 'US-002' })
  await expect
    .poll(() => rows(window), { timeout: 5_000 })
    .toEqual([row({ phaseLabel: 'P5 verify', story: 'US-002' })])
  // Main-side record of `pixel:state` pushes to the office window (the board rides on them).
  await app.evaluate(({ BrowserWindow }) => {
    const wc = BrowserWindow.getAllWindows()[0]!.webContents as unknown as {
      send: (channel: string, ...args: unknown[]) => void
      __tenxSends?: string[]
      __tenxSendTimes?: number[]
    }
    if (!wc.__tenxSends) {
      wc.__tenxSends = []
      wc.__tenxSendTimes = []
      const original = wc.send.bind(wc)
      wc.send = (channel: string, ...args: unknown[]) => {
        if (channel === 'pixel:state') {
          const p = args[0] as OfficeState
          wc.__tenxSends!.push(p.tenx?.projects.map((x) => x.phaseLabel).join(',') ?? '-')
          wc.__tenxSendTimes!.push(Date.now())
        }
        original(channel, ...args)
      }
    }
    wc.__tenxSends.length = 0
    wc.__tenxSendTimes!.length = 0
  })
  const sends = (): Promise<string[]> =>
    app.evaluate(({ BrowserWindow }) =>
      (
        BrowserWindow.getAllWindows()[0]!.webContents as unknown as { __tenxSends: string[] }
      ).__tenxSends.slice()
    )
  const sendTimes = (): Promise<number[]> =>
    app.evaluate(({ BrowserWindow }) =>
      (
        BrowserWindow.getAllWindows()[0]!.webContents as unknown as { __tenxSendTimes: number[] }
      ).__tenxSendTimes.slice()
    )
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.hide())
  await window.waitForTimeout(300)
  writeState({ ...STATE_P4, phase: '6', active_story: 'US-003' })
  // Longer than two poll periods: a visible window would have been pushed the change.
  await window.waitForTimeout(3_500)
  expect(await sends()).toEqual([])
  expect(await rows(window)).toEqual([row({ phaseLabel: 'P5 verify', story: 'US-002' })])

  const shownAt = Date.now()
  // Main-process clock at the show call (the push timestamps use the same clock).
  const mainShownAt = await app.evaluate(({ BrowserWindow }) => {
    const at = Date.now()
    BrowserWindow.getAllWindows()[0]!.show()
    return at
  })
  await expect
    .poll(() => rows(window), { timeout: 3_000, intervals: [50] })
    .toEqual([row({ phaseLabel: 'P6 deliver', story: 'US-003' })])
  // "At once": the show snapshot plus the immediate refresh, well under one poll period.
  expect(Date.now() - shownAt).toBeLessThan(1_500)
  const pushed = await sends()
  expect(pushed).toContain('P6 deliver')
  // QA F4: the fresh board follows the (possibly stale) show snapshot within 300 ms in main.
  const freshAt = (await sendTimes())[pushed.indexOf('P6 deliver')]!
  expect(freshAt - mainShownAt).toBeLessThan(300)
})

test('AC4: invalid JSON → unknown, app alive, one log line; fixed → back; symlink → unknown', async () => {
  writeFileSync(statePath(), '{ "phase": "4", ')
  await expect
    .poll(() => rows(window), { timeout: 5_000 })
    .toEqual([row({ status: 'unknown', phaseLabel: '?', epic: '—', story: '—' })])
  // The app (ingest) keeps working.
  await send(hookEvent('SessionStart', { session_id: 'tenx-alive', cwd: plainDir }))
  await expect
    .poll(async () => (await scene(window)).characters.map((c) => c.sessionId))
    .toContain('tenx-alive')
  writeFileSync(statePath(), '{ broken again ')
  await window.waitForTimeout(1_800)
  const log = readFileSync(join(launched!.userDataDir, 'logs', 'main.log'), 'utf8')
  const lines = log.split('\n').filter((l) => l.includes('tenx board state invalid-json'))
  expect(lines).toHaveLength(1)
  expect(lines[0]).toContain(`for project ${PROJECT}`)
  expect(log).not.toContain(projectDir)

  writeState(STATE_P4)
  await expect.poll(() => rows(window), { timeout: 5_000 }).toEqual([row()])

  // A symlink in place of state.json (pointing out of .10x) is refused.
  const outside = join(root, 'outside.json')
  writeFileSync(outside, JSON.stringify({ ...STATE_P4, phase: '2' }))
  unlinkSync(statePath())
  symlinkSync(outside, statePath())
  await expect
    .poll(() => rows(window), { timeout: 5_000 })
    .toEqual([row({ status: 'unknown', phaseLabel: '?', epic: '—', story: '—' })])
  unlinkSync(statePath())
  writeState(STATE_P4)
  await expect.poll(() => rows(window), { timeout: 5_000 }).toEqual([row()])
})

test('AC1 evidence: the board on the wall, day and night, scale 1 and 2', async () => {
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  const setLocalTime = (minutes: number): Promise<void> =>
    canvas(window).evaluate((el, m) => {
      ;(el as unknown as { pixelOfficeSetLocalTime: (m: number) => void }).pixelOfficeSetLocalTime(
        m
      )
    }, minutes)
  for (const [w, h, scale] of [
    [1000, 640, 2],
    [600, 400, 1]
  ] as const) {
    await setContentSize(w, h, scale)
    for (const [name, minutes, phase] of [
      ['day', 12 * 60, 'day'],
      ['night', 22 * 60, 'night']
    ] as const) {
      await setLocalTime(minutes)
      await expect.poll(async () => (await scene(window)).lighting.phase).toBe(phase)
      await window.waitForTimeout(300)
      await window.screenshot({ path: join(EVIDENCE_DIR, `US-001-${name}-scale${scale}.png`) })
    }
  }
  await setLocalTime(12 * 60)
  await setContentSize(1000, 640, 2)
  expect(await rows(window)).toEqual([row()])
})

test('ADR-009: the session cds into a subfolder of the project → same row, same key', async () => {
  const keyOf = async (): Promise<string | undefined> =>
    (await getState(window)).tenx?.projects.map((p) => p.key).join(',')
  const key = await keyOf()
  expect(key).toBeTruthy()
  const sub = join(projectDir, 'src', 'deep')
  mkdirSync(sub, { recursive: true })
  await send(hookEvent('PreToolUse', { session_id: SESSION, cwd: sub, tool_name: 'Bash' }))
  await expect
    .poll(async () => (await scene(window)).characters.map((c) => c.sessionId))
    .toContain(SESSION)
  // Longer than a poll period: still the one row, same key, no full path anywhere.
  await window.waitForTimeout(1_800)
  expect(await rows(window)).toEqual([row()])
  expect(await keyOf()).toBe(key)
  expect(JSON.stringify(await getState(window))).not.toContain(sub)
  // And back to the root: unchanged.
  await send(hookEvent('PreToolUse', { session_id: SESSION, cwd: projectDir, tool_name: 'Bash' }))
  await window.waitForTimeout(500)
  expect(await keyOf()).toBe(key)
})

test('AC8: the project’s last session ends → its row disappears', async () => {
  await send(hookEvent('SessionEnd', { session_id: SESSION, cwd: projectDir }))
  await expect.poll(() => rows(window), { timeout: 5_000 }).toBeNull()
  expect((await getState(window)).tenx).toBeUndefined()
  // Other sessions are unaffected.
  expect((await getState(window)).sessions['tenx-plain']).toBeDefined()
})

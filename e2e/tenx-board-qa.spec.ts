// QA tenx-board US-001 (built app, real hook events, temp 10x project):
// - AC3 / AC7 main side: while the window is hidden or minimised, main does not read the project
//   at all. Proof without instrumentation: a broken `state.json` written while hidden produces its
//   once-per-kind warn line only after the window is shown again (a poll while hidden would log
//   it at once).
// - AC4 remaining failure kinds end to end: missing after it existed, a directory in place of
//   `state.json`, `.10x` as a symlink, oversized (while minimised), `.10x` removed → row omitted;
//   ingest keeps working; one warn line per kind; no path in the log.
// - AC8: two sessions in one project — the row stays until the last one ends.
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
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
import { hookEvent, launchApp, postEvent, readToken, type LaunchedApp } from './helpers'
import { screenLocked } from './inspected'

test.describe.configure({ mode: 'serial' })

const PROJECT = 'qa-tenx-proj'
let launched: LaunchedApp | undefined
let window: Page
let token = ''
let root = ''
let projectDir = ''
const errors: string[] = []

const canvas = (page: Page): Locator => page.getByTestId('office-canvas')
type BoardRows = NonNullable<SceneSummary['board']>['rows']

async function rows(page: Page): Promise<BoardRows | null> {
  const s = await canvas(page).evaluate(
    (el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene
  )
  return s.board?.rows ?? null
}

function getState(page: Page): Promise<OfficeState> {
  return page.evaluate(() =>
    (
      globalThis as unknown as { pixelOffice: { getState(): Promise<OfficeState> } }
    ).pixelOffice.getState()
  )
}

const tenxDir = (): string => join(projectDir, '.10x')
const statePath = (): string => join(tenxDir(), 'state.json')
const VALID = { active_epic: 'tenx-board', phase: '4', active_story: 'US-001', paused: null }
const writeValid = (): void => writeFileSync(statePath(), JSON.stringify(VALID))

const OK = {
  project: PROJECT,
  phaseLabel: 'P4 build',
  epic: 'tenx-board',
  story: 'US-001',
  status: 'ok'
}
const UNKNOWN = { project: PROJECT, phaseLabel: '?', epic: '—', story: '—', status: 'unknown' }

const log = (): string => readFileSync(join(launched!.userDataDir, 'logs', 'main.log'), 'utf8')
const linesWith = (text: string): string[] =>
  log()
    .split('\n')
    .filter((l) => l.includes(text))

async function send(body: Record<string, unknown>): Promise<void> {
  expect((await postEvent(launched!.port, token, body)).status).toBe(202)
}

async function setWindow(action: 'hide' | 'show' | 'minimize' | 'restore'): Promise<void> {
  await launched!.app.evaluate(({ BrowserWindow }, a) => {
    const win = BrowserWindow.getAllWindows()[0]!
    win[a]()
  }, action)
}

test.beforeEach(() => {
  test.skip(screenLocked(), 'macOS screen is locked: real hide/minimise cannot be observed')
})

test.beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'tenx-qa-')))
  projectDir = join(root, PROJECT)
  mkdirSync(tenxDir(), { recursive: true })
  writeValid()
  launched = await launchApp()
  window = await launched.app.firstWindow()
  window.on('pageerror', (error) => errors.push(String(error)))
  window.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  token = readToken(launched.userDataDir)
  // Diagnostics (integration re-verify): main-side window visibility events, printed with the
  // tenx log lines when a test fails (the AC4 "row stays unknown" flake).
  await launched.app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]!
    const g = globalThis as unknown as { qaWindowEvents: string[] }
    g.qaWindowEvents = []
    for (const e of ['hide', 'show', 'minimize', 'restore', 'focus', 'blur'] as const) {
      win.on(e as 'hide', () =>
        g.qaWindowEvents.push(
          `${new Date().toISOString()} ${e} visible=${win.isVisible()} min=${win.isMinimized()}`
        )
      )
    }
  })
  await expect(canvas(window)).toHaveAttribute('data-loop', /.+/, { timeout: 15_000 })
  await send(hookEvent('SessionStart', { session_id: 'qa-a', cwd: projectDir }))
  await expect.poll(() => rows(window), { timeout: 5_000 }).toEqual([OK])
})

let failed = false
test.afterEach(() => {
  const info = test.info()
  if (info.status !== info.expectedStatus) failed = true
})

test.afterAll(async () => {
  const text = launched ? log() : ''
  if (failed && launched) {
    const events = await launched.app.evaluate(
      () => (globalThis as unknown as { qaWindowEvents: string[] }).qaWindowEvents
    )
    console.log('QA-DIAG window events:\n' + events.join('\n'))
    console.log(
      'QA-DIAG tenx log:\n' +
        text
          .split('\n')
          .filter((l) => l.includes('tenx'))
          .join('\n')
    )
  }
  await launched?.dispose()
  launched = undefined
  rmSync(root, { recursive: true, force: true })
  expect(errors).toEqual([])
  // AC6 / ADR-008: the main log never carries the project path.
  expect(text).not.toContain(root)
})

test('QA AC3/AC7: hidden window → main reads nothing (the failure is only seen after show)', async () => {
  await setWindow('hide')
  await window.waitForTimeout(300)
  writeFileSync(statePath(), '{ "phase": ')
  // More than two poll periods: a polling main would have logged `invalid-json` by now.
  await window.waitForTimeout(4_000)
  expect(linesWith('tenx board state invalid-json')).toEqual([])
  await setWindow('show')
  await expect.poll(() => rows(window), { timeout: 3_000 }).toEqual([UNKNOWN])
  expect(linesWith('tenx board state invalid-json')).toHaveLength(1)
  writeValid()
  await expect.poll(() => rows(window), { timeout: 5_000 }).toEqual([OK])
})

test('QA AC3/AC4: minimised window → no read; an oversized state.json shows unknown on restore', async () => {
  await setWindow('minimize')
  await expect
    .poll(() =>
      launched!.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isMinimized())
    )
    .toBe(true)
  await window.waitForTimeout(300)
  // Valid JSON but over the 64 KiB cap.
  writeFileSync(statePath(), JSON.stringify({ ...VALID, pad: 'x'.repeat(70 * 1024) }))
  await window.waitForTimeout(4_000)
  expect(linesWith('tenx board state too-large')).toEqual([])
  await setWindow('restore')
  await expect.poll(() => rows(window), { timeout: 3_000 }).toEqual([UNKNOWN])
  expect(linesWith('tenx board state too-large')).toHaveLength(1)
  writeValid()
  await expect.poll(() => rows(window), { timeout: 5_000 }).toEqual([OK])
})

test('QA AC4: missing after it existed, a directory, a .10x symlink → unknown, one line each; ingest unaffected', async () => {
  unlinkSync(statePath())
  await expect.poll(() => rows(window), { timeout: 5_000 }).toEqual([UNKNOWN])
  // Still missing over several polls: one line.
  await window.waitForTimeout(3_200)
  expect(linesWith('tenx board state missing')).toHaveLength(1)

  mkdirSync(statePath())
  await window.waitForTimeout(2_000)
  await expect.poll(() => rows(window), { timeout: 5_000 }).toEqual([UNKNOWN])
  await expect.poll(() => linesWith('tenx board state not-regular').length).toBe(1)
  rmSync(statePath(), { recursive: true })
  writeValid()
  await expect.poll(() => rows(window), { timeout: 5_000 }).toEqual([OK])

  // `.10x` swapped for a symlink to a directory holding a valid state: refused.
  const elsewhere = join(root, 'elsewhere')
  renameSync(tenxDir(), elsewhere)
  symlinkSync(elsewhere, tenxDir())
  await expect.poll(() => rows(window), { timeout: 5_000 }).toEqual([UNKNOWN])
  await expect.poll(() => linesWith('tenx board tenx-symlink').length).toBe(1)
  // Ingest keeps working throughout.
  await send(hookEvent('SessionStart', { session_id: 'qa-alive', cwd: join(root, 'plain') }))
  await expect
    .poll(async () => Object.keys((await getState(window)).sessions))
    .toContain('qa-alive')
  unlinkSync(tenxDir())
  renameSync(elsewhere, tenxDir())
  await expect.poll(() => rows(window), { timeout: 5_000 }).toEqual([OK])
})

test('QA AC4: .10x removed → the project is omitted; it is found again on the next show', async () => {
  const aside = join(root, 'aside-10x')
  renameSync(tenxDir(), aside)
  await expect.poll(() => rows(window), { timeout: 5_000 }).toBeNull()
  expect((await getState(window)).tenx).toBeUndefined()
  renameSync(aside, tenxDir())
  // AC5 design: a cwd without `.10x` is not polled; it is looked for again on hidden → visible.
  await setWindow('hide')
  await window.waitForTimeout(300)
  await setWindow('show')
  await expect.poll(() => rows(window), { timeout: 3_000 }).toEqual([OK])
})

test('QA AC7: an unchanged board is polled without any redundant state push', async () => {
  const app = launched!.app
  // Main-side record of `pixel:state` pushes: updatedAt + board JSON of each.
  await app.evaluate(({ BrowserWindow }) => {
    const wc = BrowserWindow.getAllWindows()[0]!.webContents as unknown as {
      send: (channel: string, ...args: unknown[]) => void
      __qaSends?: string[]
    }
    if (!wc.__qaSends) {
      wc.__qaSends = []
      const original = wc.send.bind(wc)
      wc.send = (channel: string, ...args: unknown[]) => {
        if (channel === 'pixel:state') {
          const p = args[0] as OfficeState
          wc.__qaSends!.push(`${p.updatedAt}|${JSON.stringify(p.tenx ?? null)}`)
        }
        original(channel, ...args)
      }
    }
    wc.__qaSends.length = 0
  })
  // Three poll periods with the file untouched.
  await window.waitForTimeout(4_800)
  const sends = await app.evaluate(({ BrowserWindow }) =>
    (
      BrowserWindow.getAllWindows()[0]!.webContents as unknown as { __qaSends: string[] }
    ).__qaSends.slice()
  )
  // Any push must carry a state change (a different updatedAt); none may repeat the previous one.
  for (let i = 1; i < sends.length; i++) expect(sends[i]).not.toBe(sends[i - 1])
  expect(sends.filter((s) => !s.includes(PROJECT))).toEqual([])
  expect(await rows(window)).toEqual([OK])
})

test('QA AC8: two sessions in one project — the row stays until the last one ends', async () => {
  await send(hookEvent('SessionStart', { session_id: 'qa-b', cwd: projectDir }))
  await expect.poll(async () => Object.keys((await getState(window)).sessions)).toContain('qa-b')
  expect(await rows(window)).toEqual([OK])
  await send(hookEvent('SessionEnd', { session_id: 'qa-a', cwd: projectDir }))
  await expect
    .poll(async () => Object.keys((await getState(window)).sessions))
    .not.toContain('qa-a')
  await window.waitForTimeout(500)
  expect(await rows(window)).toEqual([OK])
  await send(hookEvent('SessionEnd', { session_id: 'qa-b', cwd: projectDir }))
  await expect.poll(() => rows(window), { timeout: 5_000 }).toBeNull()
  expect((await getState(window)).tenx).toBeUndefined()
})

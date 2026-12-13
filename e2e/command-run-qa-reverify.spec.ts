// QA re-verify (command-center US-001, round 1), built app + fake CLI only:
// - F1: quitting the real app with a live run whose CLI exits on SIGTERM but leaves a TERM-proof
//   child in its process group, and with a finished run that left a TERM-proof background job,
//   leaves no process behind (the group SIGKILL must go out although the leader is gone);
// - ADR-011: a folder replaced at the same path (new inode) after it was trusted asks again, and
//   the stored entry follows the new inode; trusted folders / paths never reach the renderer
//   (prefs API, prefs push, snapshot, DOM).
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { PixelOfficeApi } from '../src/shared/types'
import {
  launchApp,
  listeningStatus,
  NO_BREAKS,
  openDrawer,
  postEvent,
  projectRoot,
  readToken,
  socketPathOf,
  type LaunchedApp
} from './helpers'

const FAKE_CLAUDE = join(projectRoot, 'tests', 'fixtures', 'fake-claude.mjs')
const RUN_SESSION = 'cccccccc-1111-4222-8333-eeeeeeeeeeee'
const PROJECT = 'qa-cc-reverify'

let launched: LaunchedApp | undefined
let workDir = ''
let leftovers: number[] = []

test.beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'pixel-cc-qa-rv-'))
  mkdirSync(join(workDir, PROJECT))
  leftovers = []
})

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
  // Never leave a TERM-proof child behind, even when a check failed.
  for (const pid of leftovers) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // gone
    }
  }
  rmSync(workDir, { recursive: true, force: true })
})

const projectDir = (): string => join(workDir, PROJECT)

async function start(env: Record<string, string>): Promise<Page> {
  launched = await launchApp({
    prefs: NO_BREAKS,
    env: { PIXEL_OFFICE_TEST_CLAUDE: FAKE_CLAUDE, FAKE_CLAUDE_SESSION_ID: RUN_SESSION, ...env }
  })
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(launched.userDataDir))
  )
  const token = readToken(launched.userDataDir)
  const seeded = await postEvent(launched.port, token, {
    hook_event_name: 'SessionStart',
    session_id: 'qa-rv-terminal',
    cwd: projectDir(),
    source: 'startup'
  })
  expect(seeded.status).toBe(202)
  await openDrawer(window)
  return window
}

const select = (w: Page): Locator => w.getByLabel('Project', { exact: true })
const taskBox = (w: Page): Locator => w.getByLabel('Task', { exact: true })
const runButton = (w: Page): Locator => w.getByRole('button', { name: 'Run', exact: true })
const runItems = (w: Page): Locator => w.locator('.command-run')
const dialog = (w: Page): Locator => w.getByRole('alertdialog')

async function pick(w: Page): Promise<void> {
  await select(w).focus()
  await expect(select(w).locator('option', { hasText: PROJECT })).toHaveCount(1)
  await select(w).selectOption({ label: `…/${PROJECT}` })
}

async function runTask(w: Page, task: string, { trust = true } = {}): Promise<void> {
  await pick(w)
  await taskBox(w).fill(task)
  await expect(runButton(w)).toBeEnabled()
  await runButton(w).click()
  if (trust) {
    await dialog(w).getByRole('button', { name: 'Trust & Run' }).click()
    await expect(dialog(w)).toHaveCount(0)
  }
}

async function readRecord(file: string): Promise<{ pid: number; childPid?: number }> {
  let out: { pid: number; childPid?: number } | undefined
  await expect
    .poll(() => {
      try {
        out = JSON.parse(readFileSync(file, 'utf8')) as { pid: number; childPid?: number }
        return true
      } catch {
        return false
      }
    })
    .toBe(true)
  return out!
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('F1: quit with a live run whose TERM-proof child stays in the group leaves no process', async () => {
  const record = join(workDir, 'record.json')
  const w = await start({ FAKE_CLAUDE_SCENARIO: 'child-ignore-term', FAKE_CLAUDE_RECORD: record })
  await runTask(w, 'keep running with a stubborn child')
  await expect(runItems(w).first().getByTestId('run-status')).toHaveText('running')
  const seen = await readRecord(record)
  leftovers.push(seen.pid, seen.childPid!)
  // Let the child install its SIGTERM handler.
  await new Promise((r) => setTimeout(r, 1_000))
  expect(alive(seen.pid)).toBe(true)
  expect(alive(seen.childPid!)).toBe(true)
  const started = Date.now()
  await launched!.app.close()
  expect(Date.now() - started).toBeLessThan(5_000)
  await expect.poll(() => [seen.pid, seen.childPid!].filter(alive), { timeout: 3_000 }).toEqual([])
})

test('F1: a TERM-proof background job left by a finished run is killed on quit', async () => {
  const record = join(workDir, 'record.json')
  const w = await start({ FAKE_CLAUDE_SCENARIO: 'bg-ignore-term', FAKE_CLAUDE_RECORD: record })
  await runTask(w, 'start a job and finish')
  await expect(runItems(w).first().getByTestId('run-status')).toHaveText('done')
  await expect(runItems(w).first().getByTestId('run-summary')).toHaveText('left a job behind')
  const seen = await readRecord(record)
  leftovers.push(seen.childPid!)
  expect(alive(seen.pid)).toBe(false)
  // The job outlives its run while the app is up (only quit cleans it up in US-001).
  await new Promise((r) => setTimeout(r, 500))
  expect(alive(seen.childPid!)).toBe(true)
  const started = Date.now()
  await launched!.app.close()
  expect(Date.now() - started).toBeLessThan(5_000)
  await expect.poll(() => alive(seen.childPid!), { timeout: 3_000 }).toBe(false)
})

test('ADR-011: a trusted folder replaced at the same path asks again; nothing trust-related reaches the renderer', async () => {
  const record = join(workDir, 'record.json')
  const w = await start({ FAKE_CLAUDE_SCENARIO: 'success', FAKE_CLAUDE_RECORD: record })
  const prefsFile = join(launched!.userDataDir, 'preferences.json')
  const stored = (): unknown =>
    existsSync(prefsFile)
      ? (JSON.parse(readFileSync(prefsFile, 'utf8')) as { commandTrusted?: unknown }).commandTrusted
      : undefined

  await runTask(w, 'first run')
  await expect(runItems(w).first().getByTestId('run-status')).toHaveText('done')
  const real = realpathSync(projectDir())
  const before = statSync(real)
  expect(stored()).toEqual([{ path: real, dev: before.dev, ino: before.ino }])

  // Renderer-visible surfaces never carry the trust list or the path.
  const seenByRenderer = await w.evaluate(async () => {
    const api = (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    const prefs = await api.getPrefs()
    return {
      prefs: JSON.stringify(prefs),
      projects: JSON.stringify(await api.listProjects()),
      html: document.documentElement.outerHTML
    }
  })
  for (const text of Object.values(seenByRenderer)) {
    expect(text).not.toContain('commandTrusted')
    expect(text).not.toContain(workDir)
    expect(text).not.toContain(real)
  }
  // A UI pref change pushes prefs: the push must not carry the trust list either.
  const pushed = await w.evaluate(async () => {
    const api = (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    const got = new Promise<string>((resolve) => {
      const off = api.onPrefs((p) => {
        off()
        resolve(JSON.stringify(p))
      })
    })
    const current = await api.getPrefs()
    await api.setPref('sound', !current.sound)
    return got
  })
  expect(pushed).not.toContain('commandTrusted')
  expect(pushed).not.toContain(workDir)
  // A renderer cannot write the main-only key through the prefs API.
  const forged = await w.evaluate(async () => {
    const api = (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    try {
      await (api.setPref as (k: string, v: unknown) => Promise<unknown>)('commandTrusted', [])
      return 'accepted'
    } catch {
      return 'refused'
    }
  })
  expect(forged).toBe('refused')
  expect(stored()).toEqual([{ path: real, dev: before.dev, ino: before.ino }])

  // Replace the folder at the same path: new inode → not trusted any more.
  rmSync(projectDir(), { recursive: true })
  mkdirSync(projectDir())
  const after = statSync(realpathSync(projectDir()))
  expect(after.ino).not.toBe(before.ino)
  rmSync(record, { force: true })
  await taskBox(w).fill('after replace')
  await runButton(w).click()
  await expect(dialog(w)).toBeVisible()
  expect(existsSync(record)).toBe(false)
  // The stale entry was dropped when the mismatch was seen.
  expect(stored()).toEqual([])
  // Direct start is refused too until the user confirms again.
  const direct = await w.evaluate(async () => {
    const api = (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    const [first] = await api.listProjects()
    return api.startRun({ projectKey: first!.key, task: 'direct after replace' })
  })
  expect(direct).toMatchObject({ ok: false, error: 'needs-trust' })
  expect(existsSync(record)).toBe(false)
  await dialog(w).getByRole('button', { name: 'Trust & Run' }).click()
  await expect(runItems(w)).toHaveCount(2)
  await expect(runItems(w).first().getByTestId('run-status')).toHaveText('done')
  expect(stored()).toEqual([{ path: real, dev: after.dev, ino: after.ino }])
  const log = readFileSync(join(launched!.userDataDir, 'logs', 'main.log'), 'utf8')
  expect(log).not.toContain(workDir)
  expect(log).not.toContain(real)
})

// command-center US-002: "Choose folder…". The native dialog is stood in for by a stub file
// (PIXEL_OFFICE_TEST_FOLDER_DIALOG, unpackaged + scene probe only): each click reads the path to
// "choose" from it. The fake CLI (tests/fixtures/fake-claude.mjs) stands in for `claude`.
// - AC1: choose → the folder is listed and selected → Run asks for trust once (ADR-011) → the
//   fake runs in the chosen folder.
// - AC2: after a restart the chosen folder is still listed (remembered in main-only prefs).
// - AC3: $HOME, /, a file and a missing folder are refused with a short reason and never listed;
//   a remembered folder removed while the app was closed is dropped after the restart (and
//   pruned from the prefs).
// - AC4: display names only (`…/name`); no path in the renderer or in main.log.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import {
  launchApp,
  listeningStatus,
  NO_BREAKS,
  openDrawer,
  projectRoot,
  socketPathOf,
  type LaunchedApp
} from './helpers'

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'command-center')
const FAKE_CLAUDE = join(projectRoot, 'tests', 'fixtures', 'fake-claude.mjs')
const RUN_SESSION = 'cccccccc-2222-4333-8444-dddddddddddd'
const CHOSEN = 'cc-chosen-app'
const SECOND = 'cc-second-app'

let launched: LaunchedApp | undefined
let workDir = ''

test.beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'pixel-cc-choose-'))
  mkdirSync(join(workDir, CHOSEN))
  mkdirSync(join(workDir, SECOND))
})

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
  rmSync(workDir, { recursive: true, force: true })
})

const stubFile = (): string => join(workDir, 'dialog-stub.txt')
const recordFile = (): string => join(workDir, 'record.json')
/** What the stubbed dialog returns at the next "Choose folder…". */
const dialogReturns = (line: string): void => writeFileSync(stubFile(), `${line}\n`)

function env(): Record<string, string> {
  return {
    PIXEL_OFFICE_TEST_CLAUDE: FAKE_CLAUDE,
    PIXEL_OFFICE_TEST_FOLDER_DIALOG: stubFile(),
    FAKE_CLAUDE_RECORD: recordFile(),
    FAKE_CLAUDE_SESSION_ID: RUN_SESSION
  }
}

async function start(userDataDir?: string): Promise<Page> {
  launched = await launchApp({
    env: env(),
    ...(userDataDir ? { userDataDir } : { prefs: NO_BREAKS })
  })
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(launched.userDataDir))
  )
  await openDrawer(window)
  return window
}

/** Closes the app but keeps its userData (for a restart). */
async function closeKeepingData(): Promise<string> {
  const dir = launched!.userDataDir
  await launched!.app.close()
  launched = undefined
  return dir
}

const panel = (window: Page): Locator => window.getByRole('region', { name: 'Run a task' })
const projectSelect = (window: Page): Locator => window.getByLabel('Project', { exact: true })
const chooseButton = (window: Page): Locator =>
  window.getByRole('button', { name: 'Choose folder…' })
const taskBox = (window: Page): Locator => window.getByLabel('Task', { exact: true })
const runButton = (window: Page): Locator =>
  window.getByRole('button', { name: 'Run', exact: true })
const message = (window: Page): Locator => window.getByTestId('command-message')
const optionLabels = async (window: Page): Promise<string[]> =>
  (await projectSelect(window).locator('option').allInnerTexts()).slice(1)

const mainLog = (userDataDir: string): string =>
  readFileSync(join(userDataDir, 'logs', 'main.log'), 'utf8')
/** `msg reason` of each main.log line that has a `reason` (the log is JSON lines). */
const reasonLines = (userDataDir: string): string[] =>
  mainLog(userDataDir)
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { msg: string; meta?: { reason?: string } })
    .filter((line) => line.meta?.reason !== undefined)
    .map((line) => `${line.msg} ${line.meta!.reason}`)
const prefsText = (userDataDir: string): string =>
  readFileSync(join(userDataDir, 'preferences.json'), 'utf8')

test('AC1, AC2, AC4: choose → listed + selected → trust → run there; still listed after a restart', async () => {
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  let window = await start()
  await expect(projectSelect(window)).toHaveValue('')

  dialogReturns(join(workDir, CHOSEN))
  await chooseButton(window).click()
  // AC1: listed and selected; display name only (AC4).
  await expect(projectSelect(window).locator('option:checked')).toHaveText(`…/${CHOSEN}`)
  await expect(projectSelect(window)).not.toHaveValue('')
  await expect(message(window)).toHaveCount(0)
  await taskBox(window).fill('US-002 chosen folder task')
  await window.screenshot({ path: join(EVIDENCE_DIR, 'US-002-choose.png') })

  // ADR-011 decision 4: the first Run still asks for trust.
  await runButton(window).click()
  const trust = window.getByRole('alertdialog')
  await expect(trust).toBeVisible()
  await expect(trust).toContainText(`…/${CHOSEN}`)
  await trust.getByRole('button', { name: 'Trust & Run' }).click()
  await expect(trust).toHaveCount(0)
  const item = window.locator('.command-run').first()
  await expect(item.getByTestId('run-status')).toHaveText('done')
  await expect.poll(() => existsSync(recordFile())).toBe(true)
  const record = JSON.parse(readFileSync(recordFile(), 'utf8')) as { cwd: string }
  expect(realpathSync(record.cwd)).toBe(realpathSync(join(workDir, CHOSEN)))

  // No path in the renderer.
  const panelText = (await panel(window).innerText()) + (await projectSelect(window).innerHTML())
  expect(panelText).not.toContain(workDir)
  expect(panelText).not.toContain(realpathSync(workDir))

  // AC2: restart with the same userData → still listed; remembered in main-only prefs.
  const userDataDir = await closeKeepingData()
  expect(prefsText(userDataDir)).toContain('commandProjects')
  window = await start(userDataDir)
  await projectSelect(window).focus()
  await expect.poll(() => optionLabels(window)).toEqual([`…/${CHOSEN}`])
  // Trusted already: the next run does not ask again.
  await projectSelect(window).selectOption({ label: `…/${CHOSEN}` })
  await taskBox(window).fill('second task')
  rmSync(recordFile(), { force: true })
  await runButton(window).click()
  await expect(window.locator('.command-run').first().getByTestId('run-status')).toHaveText('done')
  await expect(window.getByRole('alertdialog')).toHaveCount(0)

  // AC4: main.log carries no folder path.
  const log = mainLog(userDataDir)
  expect(log).toContain('folder chosen')
  expect(log).toContain('folder dialog test override enabled')
  expect(log).not.toContain(workDir)
  expect(log).not.toContain(realpathSync(workDir))
  expect(log).not.toContain(CHOSEN)
  expect(log).not.toContain(stubFile())
})

test('AC3: $HOME, /, a file and a missing folder are refused with a reason; cancel does nothing', async () => {
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  const window = await start()
  writeFileSync(join(workDir, 'notes.txt'), 'x')
  const cases: Array<[string, string]> = [
    [homedir(), 'Your home folder can’t be used. Choose a project folder inside it.'],
    ['/', 'System folders can’t be used.'],
    ['/usr/local', 'System folders can’t be used.'],
    [join(workDir, 'notes.txt'), 'That is not a folder.'],
    [join(workDir, 'missing'), 'That folder doesn’t exist.']
  ]
  for (const [path, text] of cases) {
    dialogReturns(path)
    await chooseButton(window).click()
    await expect(message(window), path).toHaveText(text)
    await expect.poll(() => optionLabels(window)).toEqual([])
    if (path === homedir()) {
      await window.screenshot({ path: join(EVIDENCE_DIR, 'US-002-refused.png') })
    }
  }
  // Cancel: no message, nothing listed.
  dialogReturns('cancel')
  await chooseButton(window).click()
  await expect(message(window)).toHaveCount(0)
  // A failing dialog: a short message.
  dialogReturns('fail')
  await chooseButton(window).click()
  await expect(message(window)).toHaveText('Could not open the folder dialog.')
  await expect(projectSelect(window)).toHaveValue('')
  // Nothing remembered; no path logged.
  const dir = launched!.userDataDir
  expect(existsSync(join(dir, 'preferences.json')) ? prefsText(dir) : '').not.toContain(
    'commandProjects'
  )
  const log = mainLog(dir)
  expect(reasonLines(dir)).toEqual(
    expect.arrayContaining([
      'chosen folder refused home',
      'chosen folder refused system',
      'chosen folder refused not-directory',
      'chosen folder refused missing'
    ])
  )
  expect(log).not.toContain(workDir)
  expect(log).not.toContain(realpathSync(workDir))
})

test('AC3: a remembered folder removed while the app was closed is dropped after the restart', async () => {
  let window = await start()
  dialogReturns(join(workDir, CHOSEN))
  await chooseButton(window).click()
  await expect(projectSelect(window).locator('option:checked')).toHaveText(`…/${CHOSEN}`)
  dialogReturns(join(workDir, SECOND))
  await chooseButton(window).click()
  await expect(projectSelect(window).locator('option:checked')).toHaveText(`…/${SECOND}`)
  // Most recent first.
  expect(await optionLabels(window)).toEqual([`…/${SECOND}`, `…/${CHOSEN}`])

  const userDataDir = await closeKeepingData()
  rmSync(join(workDir, CHOSEN), { recursive: true })
  window = await start(userDataDir)
  await projectSelect(window).focus()
  await expect.poll(() => optionLabels(window)).toEqual([`…/${SECOND}`])
  // Pruned from the prefs too, with only the reason logged.
  await expect.poll(() => prefsText(userDataDir).includes(CHOSEN)).toBe(false)
  expect(prefsText(userDataDir)).toContain(SECOND)
  const log = mainLog(userDataDir)
  expect(reasonLines(userDataDir)).toContain('remembered folder dropped missing')
  expect(log).not.toContain(workDir)
  expect(log).not.toContain(realpathSync(workDir))
})

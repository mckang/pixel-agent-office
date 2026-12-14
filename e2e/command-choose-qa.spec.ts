// QA (command-center US-002, STORY): risk paths of "Choose folder…" in the built app, beyond
// e2e/command-choose.spec.ts. The native dialog is the gated stub file
// (PIXEL_OFFICE_TEST_FOLDER_DIALOG); a FIFO as the stub keeps the "dialog" open on demand.
// - symlinks to $HOME / a system folder are refused by their real path; /etc (root-owned, via
//   /private/etc) is refused as not owned; a symlinked alias of a chosen folder is one entry
// - the renderer cannot name a folder: arguments to chooseProject are ignored, and the result
//   carries key + name only
// - a second choose while the dialog is open → busy (button disabled), the first completes
// - hostile remembered prefs at launch (home, /, missing, junk) next to a full trusted list:
//   only the valid folder is listed, the rest pruned, the file is not refused (Hide targets
//   stays off), and the first Run there still asks for trust
import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import {
  launchApp,
  listeningStatus,
  makeUserDataDir,
  NO_BREAKS,
  openDrawer,
  projectRoot,
  socketPathOf,
  type LaunchedApp
} from './helpers'

const FAKE_CLAUDE = join(projectRoot, 'tests', 'fixtures', 'fake-claude.mjs')
const CHOSEN = 'cc-qa-chosen'

let launched: LaunchedApp | undefined
let workDir = ''

test.beforeEach(() => {
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'pixel-cc-choose-qa-')))
  mkdirSync(join(workDir, CHOSEN))
})

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
  rmSync(workDir, { recursive: true, force: true })
})

const stubFile = (): string => join(workDir, 'dialog-stub')
const dialogReturns = (line: string): void => writeFileSync(stubFile(), `${line}\n`)

async function start(userDataDir?: string): Promise<Page> {
  launched = await launchApp({
    env: {
      PIXEL_OFFICE_TEST_CLAUDE: FAKE_CLAUDE,
      PIXEL_OFFICE_TEST_FOLDER_DIALOG: stubFile(),
      FAKE_CLAUDE_RECORD: join(workDir, 'record.json')
    },
    ...(userDataDir ? { userDataDir } : { prefs: NO_BREAKS })
  })
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(launched.userDataDir))
  )
  await openDrawer(window)
  return window
}

const projectSelect = (window: Page): Locator => window.getByLabel('Project', { exact: true })
const chooseButton = (window: Page): Locator =>
  window.getByRole('button', { name: 'Choose folder…' })
const message = (window: Page): Locator => window.getByTestId('command-message')
const optionLabels = async (window: Page): Promise<string[]> =>
  (await projectSelect(window).locator('option').allInnerTexts()).slice(1)
const mainLog = (dir: string): string => readFileSync(join(dir, 'logs', 'main.log'), 'utf8')

test('QA: symlinks to refused folders, a root-owned folder, an alias; renderer cannot name a path', async () => {
  const window = await start()
  symlinkSync(homedir(), join(workDir, 'to-home'))
  symlinkSync('/usr', join(workDir, 'to-usr'))
  const cases: Array<[string, string]> = [
    [
      join(workDir, 'to-home'),
      'Your home folder can’t be used. Choose a project folder inside it.'
    ],
    [join(workDir, 'to-usr'), 'System folders can’t be used.'],
    ['/System/Library', 'System folders can’t be used.'],
    ['/etc', 'Folder not owned by you'],
    ['relative/path', 'That folder doesn’t exist.']
  ]
  for (const [path, text] of cases) {
    dialogReturns(path)
    await chooseButton(window).click()
    await expect(message(window), path).toHaveText(text)
    expect(await optionLabels(window)).toEqual([])
  }

  // The renderer's arguments are ignored: the stub's folder is chosen, not '/'.
  dialogReturns(join(workDir, CHOSEN))
  const result = await window.evaluate(() =>
    (
      window as unknown as {
        pixelOffice: { chooseProject: (...args: unknown[]) => Promise<unknown> }
      }
    ).pixelOffice.chooseProject('/', { path: '/' })
  )
  expect(Object.keys(result as object).sort()).toEqual(['key', 'name', 'ok'])
  expect(result).toMatchObject({ ok: true, name: `…/${CHOSEN}` })
  expect(JSON.stringify(result)).not.toContain(workDir)

  // An alias of the same folder: still one entry, selected.
  symlinkSync(join(workDir, CHOSEN), join(workDir, 'alias'))
  dialogReturns(join(workDir, 'alias'))
  await chooseButton(window).click()
  await expect(projectSelect(window).locator('option:checked')).toHaveText(`…/${CHOSEN}`)
  expect(await optionLabels(window)).toEqual([`…/${CHOSEN}`])

  const log = mainLog(launched!.userDataDir)
  expect(log).not.toContain(workDir)
  expect(log).not.toContain(homedir() + '"')
  expect(log).toContain('"reason":"not-owned"')
})

test('QA: a second choose while the dialog is open is refused as busy; the first completes', async () => {
  execFileSync('mkfifo', [stubFile()])
  const window = await start()
  await chooseButton(window).click()
  // The stub read blocks on the FIFO: the "dialog" is open.
  await expect(chooseButton(window)).toBeDisabled()
  const second = await window.evaluate(() =>
    (
      window as unknown as { pixelOffice: { chooseProject: () => Promise<unknown> } }
    ).pixelOffice.chooseProject()
  )
  expect(second).toEqual({
    ok: false,
    reason: 'busy',
    message: 'The folder dialog is already open.'
  })
  // Close the "dialog" with a choice (writing to the FIFO unblocks the reader).
  writeFileSync(stubFile(), `${join(workDir, CHOSEN)}\n`)
  await expect(projectSelect(window).locator('option:checked')).toHaveText(`…/${CHOSEN}`)
  await expect(chooseButton(window)).toBeEnabled()
  await expect(message(window)).toHaveCount(0)
})

test('QA: hostile remembered prefs + full trusted list at launch → only the valid folder, pruned, trust asked', async () => {
  const dir = makeUserDataDir()
  const id = (path: string): { path: string; dev: number; ino: number } => {
    const st = statSync(path)
    return { path, dev: st.dev, ino: st.ino }
  }
  const chosen = join(workDir, CHOSEN)
  const trusted = Array.from({ length: 50 }, (_, i) => ({
    path: `/nowhere/${i}`.padEnd(1000, 'x'),
    dev: 1,
    ino: i + 1
  }))
  writeFileSync(
    join(dir, 'preferences.json'),
    JSON.stringify(
      {
        ambientLife: false,
        commandTrusted: trusted,
        commandProjects: [
          id(homedir()),
          id('/'),
          { path: join(workDir, 'missing'), dev: 1, ino: 2 },
          { path: 'relative', dev: 1, ino: 2 },
          { path: chosen, dev: -1, ino: 2 },
          'junk',
          id(chosen)
        ]
      },
      null,
      2
    ),
    { mode: 0o600 }
  )
  const window = await start(dir)
  await expect.poll(() => optionLabels(window)).toEqual([`…/${CHOSEN}`])
  // Pruned: only the valid entry left; the file was accepted (Hide targets not forced on).
  await expect
    .poll(() => {
      const prefs = JSON.parse(readFileSync(join(dir, 'preferences.json'), 'utf8')) as {
        commandProjects?: Array<{ path: string }>
      }
      return prefs.commandProjects?.map((entry) => entry.path)
    })
    .toEqual([chosen])
  const prefs = JSON.parse(readFileSync(join(dir, 'preferences.json'), 'utf8')) as {
    hideTargets?: boolean
  }
  expect(prefs.hideTargets).not.toBe(true)
  // INT-5 (QA EPIC I1): the 50 trusted entries name missing folders, so the listing pruned them.
  await expect
    .poll(() => {
      const now = JSON.parse(readFileSync(join(dir, 'preferences.json'), 'utf8')) as {
        commandTrusted?: unknown[]
      }
      return now.commandTrusted?.length ?? 0
    })
    .toBe(0)
  // First Run in the remembered folder asks for trust (ADR-011 decision 4); Cancel runs nothing.
  await projectSelect(window).selectOption({ label: `…/${CHOSEN}` })
  await window.getByLabel('Task', { exact: true }).fill('qa task')
  await window.getByRole('button', { name: 'Run', exact: true }).click()
  const confirm = window.getByRole('alertdialog')
  await expect(confirm).toContainText(`…/${CHOSEN}`)
  await confirm.getByRole('button', { name: 'Cancel' }).click()
  await expect(confirm).toHaveCount(0)
  await expect(window.locator('.command-run')).toHaveCount(0)
  const log = mainLog(dir)
  expect(log).toContain('"reason":"home"')
  expect(log).toContain('"reason":"system"')
  expect(log).toContain('"reason":"missing"')
  expect(log).not.toContain(workDir)
})

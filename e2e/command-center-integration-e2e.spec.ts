// E2E (command-center, EPIC integration): the epic's main user journeys walked end to end in the
// built app, as a user would, with screenshots for the report. The fake CLI
// (tests/fixtures/fake-claude.mjs) stands in for `claude` through the test-only gate, and its
// `permission` scenario runs the real per-run PermissionRequest hook against the app's socket. The
// folder dialog is the E2E stub file. No model is called. Each test prints `CHECK <id> PASS|FAIL`
// lines (and asserts the same thing) and saves `EPIC-*.png` to the evidence directory.
// - J1 first use: drawer → Choose folder… → task → Run → trust → card in the run row → Allow →
//   done with a summary; ▶ cue on the run's character.
// - J2 approvals UX: drawer closed → Write card on the character above the open detail panel
//   (path, line count, head … tail), queue `1 of 2`, Deny, the next card arrives disarmed (arm
//   bar); a card with no character sits in the panel → the drawer toggle shows a badge.
// - J3 supervision: two runs, the cap refuses a third, the idle hint, Stop one ≤ 2 s (group gone),
//   tray Quit with a live run → no process left.
// - J4 errors: CLI missing, home folder refused, unsupported folder name, oversize task.
// - J5 responsive: two waiting cards at 496×320, 1100×700, a large size and in compact mode —
//   inside the window, not overlapping, buttons hit-testable; then answered.
// - J6 a terminal session alongside a run keeps its raised hand and notification, never a card.
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import type { SceneSummary } from '../src/renderer/engine/scene'
import { RUN_TASK_MAX_CHARS, type PixelOfficeApi, type RunView } from '../src/shared/types'
import {
  clickCardButton,
  launchApp,
  listeningStatus,
  NO_BREAKS,
  openDrawer,
  postEvent,
  projectRoot,
  readToken,
  socketPathOf,
  waitSettled,
  type LaunchedApp
} from './helpers'

const FAKE_CLAUDE = join(projectRoot, 'tests', 'fixtures', 'fake-claude.mjs')
const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'command-center')
const PROJECT = 'cc-e2e-app'
const SECOND = 'cc-e2e-second'
const TASK_TEXT = 'epic e2e task text 4b1c'

let launched: LaunchedApp | undefined
let workDir = ''
const errors: string[] = []
const leftovers: number[] = []

test.beforeEach(() => {
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'pixel-cc-e2e-')))
  for (const d of [PROJECT, SECOND, 'records', 'gate']) mkdirSync(join(workDir, d))
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  errors.length = 0
})

test.afterEach(async () => {
  if (launched) {
    await Promise.race([
      launched.dispose().catch(() => undefined),
      new Promise((done) => setTimeout(done, 10_000))
    ])
  }
  launched = undefined
  for (const pid of leftovers.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // gone
    }
  }
  rmSync(workDir, { recursive: true, force: true })
  check('CONSOLE', errors.length === 0, `console errors: ${JSON.stringify(errors)}`)
  expect(errors).toEqual([])
})

function check(id: string, ok: boolean, detail: string): void {
  console.log(`CHECK ${id} ${ok ? 'PASS' : 'FAIL'} ${detail}`)
}

async function shot(w: Page, name: string, target?: Locator): Promise<void> {
  const path = join(EVIDENCE_DIR, `EPIC-${name}.png`)
  await (target ?? w).screenshot({ path })
  console.log(`SAVED=${path}`)
}

const dir = (name: string): string => join(workDir, name)
const recordDir = (): string => join(workDir, 'records')
const stubFile = (): string => join(workDir, 'dialog-stub.txt')
const dialogReturns = (path: string): void => writeFileSync(stubFile(), `${path}\n`)

function fakeEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    PIXEL_OFFICE_TEST_CLAUDE: FAKE_CLAUDE,
    PIXEL_OFFICE_TEST_FOLDER_DIALOG: stubFile(),
    FAKE_CLAUDE_SCENARIO: 'permission',
    FAKE_CLAUDE_SESSION_ID: 'per-run',
    FAKE_CLAUDE_RECORD_DIR: recordDir(),
    ...extra
  }
}

async function start(env: Record<string, string>): Promise<Page> {
  launched = await launchApp({ env, prefs: NO_BREAKS })
  const window = await launched.app.firstWindow()
  window.on('pageerror', (error) => errors.push(String(error)))
  window.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await setContent(launched.app, 1200, 760)
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(launched.userDataDir))
  )
  return window
}

/** Real window resize (the BrowserWindow content size, clamped by its minimum size). */
async function setContent(app: ElectronApplication, width: number, height: number): Promise<void> {
  await app.evaluate(
    ({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0]?.setContentSize(w!, h!),
    [width, height]
  )
}

async function send(body: Record<string, unknown>): Promise<void> {
  const token = readToken(launched!.userDataDir)
  expect((await postEvent(launched!.port, token, body)).status).toBe(202)
}

const hooks = <T>(app: ElectronApplication, fn: string, arg?: unknown): Promise<T> =>
  app.evaluate(
    (_e, [name, a]) => {
      const h = (globalThis as unknown as { __pixelOfficeTest: Record<string, (x?: unknown) => T> })
        .__pixelOfficeTest
      return h[name as string]!(a)
    },
    [fn, arg] as const
  )

const select = (w: Page): Locator => w.getByLabel('Project', { exact: true })
const chooseButton = (w: Page): Locator => w.getByRole('button', { name: 'Choose folder…' })
const taskBox = (w: Page): Locator => w.getByLabel('Task', { exact: true })
const runButton = (w: Page): Locator => w.getByRole('button', { name: 'Run', exact: true })
const toggle = (w: Page): Locator => w.getByTestId('drawer-toggle')
const cards = (w: Page): Locator => w.getByTestId('approval-card')
const officeCards = (w: Page): Locator =>
  w.locator('[data-testid="approval-card"][data-placement="office"]')
const message = (w: Page): Locator => w.getByTestId('command-message')
const row = (w: Page, id: string): Locator => w.locator(`.command-run[data-run-id="${id}"]`)
const commandPanel = (w: Page): Locator => w.getByRole('complementary', { name: 'Panels' })

const runs = (w: Page): Promise<RunView[]> =>
  w.evaluate(async () => {
    const pixel = (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    return (await pixel.getState()).runs ?? []
  })

const scene = (w: Page): Promise<SceneSummary> =>
  w
    .getByTestId('office-canvas')
    .evaluate((el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene)

async function setDrawer(w: Page, open: boolean): Promise<void> {
  if ((await toggle(w).getAttribute('aria-expanded')) !== String(open)) await toggle(w).click()
  await expect(toggle(w)).toHaveAttribute('aria-expanded', String(open))
}

async function choose(w: Page, name: string): Promise<void> {
  await openDrawer(w)
  dialogReturns(dir(name))
  await chooseButton(w).click()
  await expect(select(w).locator('option:checked')).toHaveText(`…/${name}`)
}

/** Picks `label`, types the task, presses Run, answers trust if asked. Returns the new run id. */
async function runTask(w: Page, label: string, trust: boolean, shotName?: string): Promise<string> {
  const before = new Set((await runs(w)).map((r) => r.id))
  await openDrawer(w)
  await select(w).selectOption({ label })
  await taskBox(w).fill(TASK_TEXT)
  await runButton(w).click()
  const dialog = w.getByTestId('command-trust')
  if (trust) {
    await expect(dialog).toBeVisible()
    if (shotName) await shot(w, shotName)
    await dialog.getByRole('button', { name: 'Trust & Run' }).click()
    await expect(dialog).toHaveCount(0)
  }
  let id = ''
  await expect
    .poll(async () => {
      id = (await runs(w)).find((r) => !before.has(r.id))?.id ?? ''
      return id
    })
    .not.toBe('')
  return id
}

/** The run's session id, once its stream init arrived. */
async function sessionOf(w: Page, runId: string): Promise<string> {
  let sid = ''
  await expect
    .poll(async () => {
      sid = (await runs(w)).find((r) => r.id === runId)?.sessionId ?? ''
      return sid
    })
    .not.toBe('')
  return sid
}

type Decision = { behavior: string; message?: string } | null
interface Seen {
  runId?: string
  pid?: number
  childPid?: number
  cwd?: string
  decisions?: Decision[]
}

function records(): Seen[] {
  const out: Seen[] = []
  for (const f of existsSync(recordDir()) ? readdirSync(recordDir()) : []) {
    try {
      out.push(JSON.parse(readFileSync(join(recordDir(), f), 'utf8')) as Seen)
    } catch {
      // being written
    }
  }
  return out
}

async function recordOf(runId: string, withDecisions = false): Promise<Seen> {
  let seen: Seen | undefined
  await expect
    .poll(() => {
      seen = records().find((r) => r.runId === runId && (!withDecisions || r.decisions))
      return seen !== undefined
    })
    .toBe(true)
  if (seen!.pid) leftovers.push(seen!.pid)
  if (seen!.childPid) leftovers.push(seen!.childPid)
  return seen!
}

function groupMembers(pgid: number): number[] {
  const out = execFileSync('ps', ['-A', '-o', 'pid=,pgid='], { encoding: 'utf8' })
  return out
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([pid, group]) => group === pgid && pid !== undefined && !Number.isNaN(pid))
    .map(([pid]) => pid!)
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** The element at the button's centre is the button itself (nothing lies over it). */
async function hitTestable(button: Locator): Promise<boolean> {
  return button.evaluate((el) => {
    const r = el.getBoundingClientRect()
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    return hit !== null && (hit === el || el.contains(hit))
  })
}

const mainLog = (): string => readFileSync(join(launched!.userDataDir, 'logs', 'main.log'), 'utf8')

test('J1 first use: choose → task → Run → trust → card in the run row → Allow → done with summary; ▶ cue', async () => {
  const w = await start(fakeEnv({ FAKE_CLAUDE_PERMISSION_INPUT: '{"command":"touch hello.txt"}' }))
  await openDrawer(w)
  await expect(runButton(w)).toBeDisabled()
  await shot(w, 'J1-1-drawer-empty')

  await choose(w, PROJECT)
  check('J1.choose', true, `Choose folder… added and selected "…/${PROJECT}"`)
  await shot(w, 'J1-2-chosen')

  const runId = await runTask(w, `…/${PROJECT}`, true, 'J1-3-trust')
  check('J1.trust', true, 'first Run showed the trust confirm; Trust & Run started the run')
  const rec = await recordOf(runId)
  check('J1.cwd', realpathSync(rec.cwd!) === dir(PROJECT), 'the CLI ran in the chosen folder')

  // The run's session reaches the office (the global hook would post these).
  const sid = await sessionOf(w, runId)
  await send({ hook_event_name: 'SessionStart', session_id: sid, cwd: dir(PROJECT) })

  // The drawer is still open (the user just pressed Run): the card is in the run row.
  const rowCard = row(w, runId).getByTestId('approval-card')
  await expect(rowCard).toHaveCount(1)
  await expect(rowCard).toHaveAttribute('data-placement', 'panel')
  await expect(rowCard.getByTestId('approval-preview')).toHaveText('touch hello.txt')
  await expect(rowCard).toHaveAttribute('data-armed', 'true')
  const allowHit = await hitTestable(rowCard.getByRole('button', { name: 'Allow', exact: true }))
  check(
    'J1.card-in-row',
    allowHit,
    'card in the run row with the drawer open, preview = command, Allow not covered'
  )
  expect(allowHit).toBe(true)
  await expect(cards(w)).toHaveCount(1)
  await shot(w, 'J1-4-card-in-row')

  await clickCardButton(rowCard, 'Allow')
  const done = await recordOf(runId, true)
  check('J1.allow', done.decisions?.[0]?.behavior === 'allow', 'Allow reached the CLI')
  expect(done.decisions).toEqual([{ behavior: 'allow' }])
  await expect(row(w, runId).getByTestId('run-status')).toHaveText('done')
  await expect(row(w, runId).getByTestId('run-summary')).toContainText('allowed')
  check(
    'J1.done',
    true,
    `status done, summary "${await row(w, runId).getByTestId('run-summary').innerText()}"`
  )
  await expect(cards(w)).toHaveCount(0)
  await shot(w, 'J1-5-done')

  // ▶ cue: the run's character carries the app-run plaque; drawer closed to see the office.
  await setDrawer(w, false)
  await waitSettled(w)
  const plate = (await scene(w)).labels.find((l) => l.kind === 'nameplate' && l.sessionId === sid)
  const cue = plate?.appRun === true && plate.cue !== undefined
  check('J1.cue', cue, `nameplate appRun=${plate?.appRun} cue box=${JSON.stringify(plate?.cue)}`)
  expect(cue).toBe(true)
  await shot(w, 'J1-6-app-cue')

  const log = mainLog()
  const clean = ![TASK_TEXT, 'touch hello.txt', PROJECT, workDir].some((s) => log.includes(s))
  check(
    'J1.log',
    clean && /run ended.*"status":"done"/.test(log),
    'main.log: run lines, no task/command/folder'
  )
  expect(clean).toBe(true)
})

test('J2 approvals UX: Write card above the detail panel, queue, Deny, arm bar on the next card, drawer badge', async () => {
  const content =
    'HEAD-LINE first line of the note\n' +
    Array.from({ length: 38 }, (_, i) => `middle line ${i} with some filler text`).join('\n') +
    '\nTAIL-LINE rm -rf ~/important\n'
  const file = join(dir(PROJECT), 'notes.md')
  const w = await start(
    fakeEnv({
      FAKE_CLAUDE_PERMISSION_TOOL: 'Write',
      FAKE_CLAUDE_PERMISSION_INPUT: JSON.stringify({ file_path: file, content }),
      FAKE_CLAUDE_PERMISSION_COUNT: '2'
    })
  )
  await choose(w, PROJECT)
  const runA = await runTask(w, `…/${PROJECT}`, true)
  const sidA = await sessionOf(w, runA)
  await send({ hook_event_name: 'SessionStart', session_id: sidA, cwd: dir(PROJECT) })
  await setDrawer(w, false)
  await waitSettled(w)

  const card = officeCards(w)
  await expect(card).toHaveCount(1)
  await expect(card).toHaveAttribute('data-armed', 'true')
  await expect(toggle(w).locator('.drawer-toggle-badge')).toHaveCount(0)
  const preview = await card.getByTestId('approval-preview').innerText()
  const lines = content.split('\n').length - 1
  const previewOk =
    preview.includes(file) &&
    preview.includes(`(${lines} lines)`) &&
    preview.includes('HEAD-LINE') &&
    preview.includes('…') &&
    preview.includes('TAIL-LINE rm -rf ~/important') &&
    /\(\d+ chars\)/.test(preview)
  check('J2.write-preview', previewOk, `Write preview: ${JSON.stringify(preview)}`)
  expect(previewOk).toBe(true)
  await expect(card.locator('.approval-title')).toContainText('Allow Write?')
  const queue = await card.getByTestId('approval-queue').innerText()
  check('J2.queue', queue.includes('1 of 2'), `queue line "${queue}"`)
  expect(queue).toContain('1 of 2')

  // Open the run character's detail panel (a click on the character): the card stays on top.
  const key = (await scene(w)).characters.find(
    (c) => c.sessionId === sidA && c.agentId === 'main'
  )?.key
  expect(key).toBeDefined()
  await w.locator(`[data-character-key="${key}"]`).evaluate((el) => (el as HTMLElement).click())
  const detail = w.getByTestId('detail-panel')
  await expect(detail).toBeVisible()
  const overDetail =
    (await hitTestable(card.getByRole('button', { name: 'Allow', exact: true }))) &&
    (await hitTestable(card.getByRole('button', { name: 'Deny', exact: true })))
  const z = await w.evaluate(() => ({
    card: Number(getComputedStyle(document.querySelector('[data-testid="approval-card"]')!).zIndex),
    panel: Number(getComputedStyle(document.querySelector('[data-testid="detail-panel"]')!).zIndex)
  }))
  check(
    'J2.above-detail',
    overDetail && z.card > z.panel,
    `detail panel open, card buttons hit-testable, z card ${z.card} > panel ${z.panel}`
  )
  expect(overDetail && z.card > z.panel).toBe(true)
  await shot(w, 'J2-1-write-card-with-detail')

  // Record how each new card is inserted (armed or not, arm bar present).
  await w.evaluate(() => {
    const seen: { id: string; armed: string | null; bar: boolean }[] = []
    ;(window as unknown as { __cardsSeen: typeof seen }).__cardsSeen = seen
    new MutationObserver((list) => {
      for (const m of list)
        for (const n of Array.from(m.addedNodes)) {
          if (!(n instanceof HTMLElement)) continue
          const c = n.matches('[data-testid="approval-card"]')
            ? n
            : n.querySelector<HTMLElement>('[data-testid="approval-card"]')
          if (c)
            seen.push({
              id: c.dataset['requestId'] ?? '',
              armed: c.getAttribute('data-armed'),
              bar: c.querySelector('.approval-arm') !== null
            })
        }
    }).observe(document.body, { childList: true, subtree: true })
  })
  const firstId = await card.getAttribute('data-request-id')
  await clickCardButton(card, 'Deny')
  await expect(card).not.toHaveAttribute('data-request-id', firstId!)
  // Screenshot right away: the new card should still be arming.
  await shot(w, 'J2-2-next-card-arming')
  const seen = await w.evaluate(
    () =>
      (window as unknown as { __cardsSeen: { id: string; armed: string | null; bar: boolean }[] })
        .__cardsSeen
  )
  const fresh = seen.filter((s) => s.id !== firstId)
  const armBar = fresh.length > 0 && fresh.every((s) => s.armed === 'false' && s.bar)
  check(
    'J2.arm-bar',
    armBar,
    `next card inserted disarmed with the arm bar: ${JSON.stringify(fresh)}`
  )
  expect(armBar).toBe(true)
  await expect(card).toHaveAttribute('data-armed', 'true')
  await clickCardButton(card, 'Deny')
  const doneA = await recordOf(runA, true)
  const bothDenied = doneA.decisions?.map((d) => d?.behavior).join(',') === 'deny,deny'
  check('J2.deny', bothDenied, `CLI got ${JSON.stringify(doneA.decisions)}`)
  expect(bothDenied).toBe(true)
  await w.keyboard.press('Escape')

  // A run whose character is not in the office (no hook events yet): with the drawer closed its
  // card sits in the panel, and the drawer toggle says so.
  const runB = await runTask(w, `…/${PROJECT}`, false)
  await setDrawer(w, false)
  await expect(toggle(w)).toHaveAccessibleName(/approval(s)? waiting/)
  await expect(toggle(w).locator('.drawer-toggle-badge')).toHaveCount(1)
  check('J2.badge', true, `toggle "${await toggle(w).getAttribute('aria-label')}" with a badge`)
  await shot(w, 'J2-3-toggle-badge')
  await setDrawer(w, true)
  const rowB = row(w, runB).getByTestId('approval-card')
  await clickCardButton(rowB, 'Deny')
  await expect(rowB.getByTestId('approval-queue')).toHaveCount(0)
  await clickCardButton(rowB, 'Deny')
  await expect(row(w, runB).getByTestId('run-status')).toHaveText('done')
  await expect(cards(w)).toHaveCount(0)
  await setDrawer(w, false)
  await expect(toggle(w).locator('.drawer-toggle-badge')).toHaveCount(0)
  const log = mainLog()
  expect(log).not.toContain('HEAD-LINE')
  expect(log).not.toContain('notes.md')
})

test('J3 supervision: two runs, cap message, idle hint, Stop ≤ 2 s, tray Quit leaves no process', async () => {
  const w = await start(
    fakeEnv({ FAKE_CLAUDE_SCENARIO: 'child-ignore-term', PIXEL_OFFICE_TEST_RUN_IDLE_MS: '1500' })
  )
  await choose(w, PROJECT)
  const a = await runTask(w, `…/${PROJECT}`, true)
  const b = await runTask(w, `…/${PROJECT}`, false)
  const recA = await recordOf(a)
  const recB = await recordOf(b)
  await expect(row(w, a).getByTestId('run-status')).toHaveText('running')
  await expect(row(w, b).getByTestId('run-status')).toHaveText('running')

  await taskBox(w).fill('a third task')
  await expect(runButton(w)).toBeDisabled()
  await expect(message(w)).toHaveText(/^2 runs at most/)
  check('J3.cap', true, `third Run disabled: "${await message(w).innerText()}"`)
  await shot(w, 'J3-1-cap')

  // Idle limit (1.5 s here, 30 min by default): flagged, not killed.
  for (const id of [a, b]) {
    await expect(row(w, id).getByTestId('run-stuck')).toHaveText('No output for 30 min — Stop?', {
      timeout: 5_000
    })
  }
  const stillAlive = alive(recA.pid!) && alive(recB.pid!)
  check(
    'J3.stuck',
    stillAlive,
    'both rows show "No output for 30 min — Stop?", processes still alive'
  )
  expect(stillAlive).toBe(true)
  await shot(w, 'J3-2-stuck-hint', commandPanel(w))

  // Stop A: the CLI and its TERM-proof child end within 2 s.
  const stop = row(w, a).getByRole('button', { name: `Stop run in ${PROJECT}` })
  const t0 = Date.now()
  await stop.click()
  await expect(row(w, a).getByTestId('run-status')).toHaveText('stopped', { timeout: 2_000 })
  const shownMs = Date.now() - t0
  // Sample every 50 ms (expect.poll backs off to 1 s steps, too coarse to time this).
  let goneMs = -1
  while (Date.now() - t0 < 3_000) {
    if (groupMembers(recA.pid!).length === 0) {
      goneMs = Date.now() - t0
      break
    }
    await new Promise((r) => setTimeout(r, 50))
  }
  check(
    'J3.stop',
    goneMs >= 0 && goneMs <= 2_000,
    `stopped shown after ${shownMs} ms, process group empty after ${goneMs} ms`
  )
  expect(goneMs).toBeGreaterThanOrEqual(0)
  expect(goneMs).toBeLessThanOrEqual(2_000)
  await expect(row(w, a).getByTestId('run-summary')).toHaveText('Stopped.')
  await expect(row(w, b).getByTestId('run-status')).toHaveText('running')
  await shot(w, 'J3-3-stopped', commandPanel(w))

  // Tray Quit with B live (a CLI + a TERM-proof child).
  expect(groupMembers(recB.pid!).length).toBeGreaterThanOrEqual(2)
  const app = launched!.app
  const child = app.process()
  const exited = new Promise<number | null>((done) => {
    if (child.exitCode !== null) done(child.exitCode)
    else child.once('exit', (code) => done(code))
  })
  const q0 = Date.now()
  await hooks<boolean>(app, 'clickTrayItem', 'Quit Pixel Office').catch(() => true)
  const code = await exited
  await expect.poll(() => groupMembers(recB.pid!), { timeout: 3_000 }).toEqual([])
  const quitMs = Date.now() - q0
  const log = mainLog()
  const quitOk = code === 0 && new RegExp(`run ended.*"runId":"${b}".*"status":"stopped"`).test(log)
  check(
    'J3.quit',
    quitOk,
    `tray Quit exit ${code}; run B group gone after ${quitMs} ms; log has run ended stopped`
  )
  expect(quitOk).toBe(true)
  for (const s of [TASK_TEXT, PROJECT, workDir]) expect(log).not.toContain(s)
  rmSync(launched!.userDataDir, { recursive: true, force: true })
  launched = undefined
})

test('J4 errors: CLI missing, home folder, unsupported folder name, oversize task', async () => {
  const w = await start(fakeEnv({ PIXEL_OFFICE_TEST_CLAUDE: '/nonexistent/pixel-e2e/claude' }))
  await openDrawer(w)

  dialogReturns(homedir())
  await chooseButton(w).click()
  await expect(message(w)).toHaveText(
    'Your home folder can’t be used. Choose a project folder inside it.'
  )
  check('J4.home', true, `home folder refused: "${await message(w).innerText()}"`)
  await shot(w, 'J4-1-home-refused', commandPanel(w))

  const tabbed = 'tab\tname'
  mkdirSync(dir(tabbed))
  dialogReturns(dir(tabbed))
  await chooseButton(w).click()
  await expect(message(w)).toHaveText('Folder name not supported.')
  const listed = (await select(w).locator('option').allInnerTexts()).slice(1)
  check(
    'J4.unsupported',
    listed.length === 0,
    `tab in name refused: "${await message(w).innerText()}", list ${JSON.stringify(listed)}`
  )
  expect(listed).toEqual([])
  await shot(w, 'J4-2-unsupported-name', commandPanel(w))

  await choose(w, PROJECT)
  await taskBox(w).fill('x'.repeat(RUN_TASK_MAX_CHARS + 1))
  await expect(runButton(w)).toBeDisabled()
  await expect(message(w)).toContainText('too long')
  check(
    'J4.oversize',
    true,
    `over ${RUN_TASK_MAX_CHARS} chars: Run disabled, "${await message(w).innerText()}"`
  )
  await shot(w, 'J4-3-oversize', commandPanel(w))

  await runTask(w, `…/${PROJECT}`, true).catch(() => undefined)
  await expect(message(w)).toHaveText(/was not found/)
  const nothing = records().length === 0 && (await runs(w)).length === 0
  check('J4.cli-missing', nothing, `"${await message(w).innerText()}", nothing spawned`)
  expect(nothing).toBe(true)
  await shot(w, 'J4-4-cli-missing', commandPanel(w))
  const log = mainLog()
  expect(log).not.toContain('/nonexistent/pixel-e2e')
  expect(log).not.toContain(workDir)
})

test('J5 responsive: two waiting cards at 496×320, 1100×700, large and compact — inside, apart, reachable', async () => {
  const w = await start(fakeEnv({ FAKE_CLAUDE_PERMISSION_INPUT: '{"command":"npm test"}' }))
  const app = launched!.app
  await choose(w, PROJECT)
  const a = await runTask(w, `…/${PROJECT}`, true)
  await choose(w, SECOND)
  const b = await runTask(w, `…/${SECOND}`, true)
  for (const [id, name] of [
    [a, PROJECT],
    [b, SECOND]
  ] as const) {
    const sid = await sessionOf(w, id)
    await send({ hook_event_name: 'SessionStart', session_id: sid, cwd: dir(name) })
    await send({
      hook_event_name: 'PreToolUse',
      session_id: sid,
      cwd: dir(name),
      tool_name: 'Bash',
      tool_use_id: `tu-${sid}`,
      tool_input: { command: 'npm test' }
    })
  }
  await setDrawer(w, false)
  await waitSettled(w)
  await expect(officeCards(w)).toHaveCount(2)

  const display = await app.evaluate(({ screen }) => screen.getPrimaryDisplay().workAreaSize)
  const large: [number, number] = [
    Math.min(1680, display.width - 40),
    Math.min(1050, display.height - 60)
  ]
  const layout = async (): Promise<{
    inside: boolean
    apart: boolean
    reachable: boolean
    vw: number
    vh: number
  }> => {
    const boxes = await officeCards(w).evaluateAll((els) =>
      els.map((e) => {
        const r = e.getBoundingClientRect()
        return { l: r.left, t: r.top, r: r.right, b: r.bottom }
      })
    )
    const { vw, vh } = await w.evaluate(() => ({ vw: innerWidth, vh: innerHeight }))
    const inside = boxes.every((x) => x.l >= 0 && x.t >= 0 && x.r <= vw + 0.5 && x.b <= vh + 0.5)
    const [p, q] = boxes
    const apart = !(p!.l < q!.r && q!.l < p!.r && p!.t < q!.b && q!.t < p!.b)
    let reachable = true
    for (let i = 0; i < 2; i++) {
      for (const n of ['Allow', 'Deny'])
        reachable &&= await hitTestable(
          officeCards(w).nth(i).getByRole('button', { name: n, exact: true })
        )
    }
    return { inside, apart, reachable, vw, vh }
  }
  for (const [label, size] of [
    ['min', [496, 320]],
    ['1100x700', [1100, 700]],
    ['large', large]
  ] as const) {
    await setContent(app, size[0], size[1])
    await expect.poll(() => w.evaluate(() => innerWidth)).toBe(size[0])
    await expect(officeCards(w)).toHaveCount(2)
    await expect(officeCards(w).nth(0)).toHaveAttribute('data-armed', 'true')
    await expect(officeCards(w).nth(1)).toHaveAttribute('data-armed', 'true')
    const l = await layout()
    const ok = l.inside && l.apart && l.reachable
    check(
      `J5.${label}`,
      ok,
      `${l.vw}×${l.vh}: inside=${l.inside} apart=${l.apart} buttons hit-testable=${l.reachable}`
    )
    await shot(w, `J5-${label}`)
    expect(ok).toBe(true)
  }

  // Compact mode from the drawer (the drawer closes as the window turns compact).
  await setContent(app, 1100, 700)
  await openDrawer(w)
  await w.getByTestId('setting-compact').click()
  await expect(toggle(w)).toHaveAttribute('aria-expanded', 'false')
  await expect(officeCards(w)).toHaveCount(2)
  await expect(officeCards(w).nth(0)).toHaveAttribute('data-armed', 'true')
  await expect(officeCards(w).nth(1)).toHaveAttribute('data-armed', 'true')
  const c = await layout()
  const okC = c.inside && c.apart && c.reachable
  check(
    'J5.compact',
    okC,
    `${c.vw}×${c.vh}: inside=${c.inside} apart=${c.apart} buttons hit-testable=${c.reachable}`
  )
  await shot(w, 'J5-compact')
  expect(okC).toBe(true)

  // Both cards still answer at that size.
  await clickCardButton(officeCards(w).nth(0), 'Deny')
  await expect(officeCards(w)).toHaveCount(1)
  await clickCardButton(officeCards(w).nth(0), 'Allow')
  await expect(officeCards(w)).toHaveCount(0)
  const ra = await recordOf(a, true)
  const rb = await recordOf(b, true)
  const got = [ra.decisions?.[0]?.behavior, rb.decisions?.[0]?.behavior].sort().join(',')
  check('J5.answered', got === 'allow,deny', `compact: decisions ${got}`)
  expect(got).toBe('allow,deny')
})

test('J6 a terminal session alongside a run keeps its cue and notification and never gets a card', async () => {
  const w = await start(fakeEnv({ FAKE_CLAUDE_PERMISSION_INPUT: '{"command":"ls"}' }))
  const app = launched!.app
  await hooks<void>(app, 'overrideFocus', false)
  const TERM = 'cc-e2e-terminal-1'
  const termCwd = dir(SECOND)
  await send({ hook_event_name: 'SessionStart', session_id: TERM, cwd: termCwd })

  await choose(w, PROJECT)
  const runId = await runTask(w, `…/${PROJECT}`, true)
  const sid = await sessionOf(w, runId)
  await send({ hook_event_name: 'SessionStart', session_id: sid, cwd: dir(PROJECT) })

  // The terminal session waits on its own (terminal) approval.
  await send({
    hook_event_name: 'PreToolUse',
    session_id: TERM,
    cwd: termCwd,
    tool_name: 'Bash',
    tool_use_id: 'term-1',
    tool_input: { command: 'rm -rf build' }
  })
  await send({
    hook_event_name: 'Notification',
    session_id: TERM,
    cwd: termCwd,
    notification_type: 'permission_prompt',
    message: 'Claude needs your permission to use Bash'
  })
  await setDrawer(w, false)
  await waitSettled(w)
  await expect
    .poll(async () => (await scene(w)).characters.find((c) => c.sessionId === TERM)?.raisedHand)
    .toBe(true)
  const notes = await hooks<{ title: string; body: string }[]>(app, 'notifications')
  await expect
    .poll(async () =>
      (await hooks<{ title: string; body: string }[]>(app, 'notifications')).some(
        (n) => n.title === 'Approval needed' && n.body === `${SECOND} — Bash`
      )
    )
    .toBe(true)
  const all = await officeCards(w).evaluateAll((els) =>
    els.map((e) => e.getAttribute('data-run-id'))
  )
  const onlyRun = all.length === 1 && all[0] === runId
  check(
    'J6.terminal',
    onlyRun,
    `terminal session: raised hand, notification "${SECOND} — Bash" (${notes.length} so far); cards only for the run: ${JSON.stringify(all)}`
  )
  expect(onlyRun).toBe(true)
  const plates = (await scene(w)).labels.filter((l) => l.kind === 'nameplate')
  const termApp = plates.find((l) => l.sessionId === TERM)?.appRun ?? false
  const runApp = plates.find((l) => l.sessionId === sid)?.appRun ?? false
  check(
    'J6.cue-distinct',
    runApp && !termApp,
    `▶ plaque on the run (${runApp}), none on the terminal session (${termApp})`
  )
  expect(runApp && !termApp).toBe(true)
  await shot(w, 'J6-terminal-alongside')
  await clickCardButton(officeCards(w), 'Allow')
  await expect(officeCards(w)).toHaveCount(0)
  await expect
    .poll(async () => (await scene(w)).characters.find((c) => c.sessionId === TERM)?.raisedHand)
    .toBe(true)
})

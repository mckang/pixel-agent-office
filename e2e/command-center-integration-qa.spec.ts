// QA (command-center, EPIC integration): cross-story journeys in the built app. Each story's own
// specs cover its ACs; these walk the hand-offs between stories in one app launch. The fake CLI
// (tests/fixtures/fake-claude.mjs, `permission` scenario) runs the real per-run PermissionRequest
// hook against the app's socket; the folder dialog is the E2E stub file. No model is called.
// - J1: choose a folder (US-002) → trust (ADR-011) → run from the open drawer (US-001) → card in
//   the run row (INT-4) → Allow → drawer closed → next card on the character → Deny (US-003) →
//   done with a summary; meanwhile a terminal session's approval cue still shows, it never gets a
//   card, and its /events posts stay fast while the approval is held (SLO-4).
// - J2: two runs with a pending card each (cap 2, US-004 AC4) → Stop one: it ends ≤ 2 s with
//   its process group gone; the other's card still answers; the freed slot runs a third task.
// - J3: quit with two live runs and pending cards → every run process group and hook child gone,
//   denials logged, no task text or path in main.log.
// - J4: restart with remembered folders that went stale while the app was closed: a deleted one
//   is not offered; one replaced at the same path is not offered as the old trusted folder (never
//   runs without a new trust prompt).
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
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { PixelOfficeApi, RunView } from '../src/shared/types'
import type { SceneSummary } from '../src/renderer/engine/scene'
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
const RUN_SESSION = 'cccccccc-9999-4222-8333-dddddddddddd'
const TERMINAL_SESSION = 'cc-int-qa-terminal-1'
const CHOSEN = 'cc-int-chosen'
const OTHER = 'cc-int-other'
const TASK_TEXT = 'integration-qa secret task text 7f3a'
const COMMAND = 'touch int-qa.txt'

let launched: LaunchedApp | undefined
let workDir = ''
const errors: string[] = []

test.beforeEach(() => {
  workDir = realpathSync(mkdtempSync(join(tmpdir(), 'pixel-cc-intqa-')))
  mkdirSync(join(workDir, CHOSEN))
  mkdirSync(join(workDir, OTHER))
  mkdirSync(join(workDir, 'records'))
  errors.length = 0
})

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
  rmSync(workDir, { recursive: true, force: true })
  expect(errors).toEqual([])
})

const dir = (name: string): string => join(workDir, name)
const recordDir = (): string => join(workDir, 'records')
const stubFile = (): string => join(workDir, 'dialog-stub.txt')
const dialogReturns = (path: string): void => writeFileSync(stubFile(), `${path}\n`)

function baseEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    PIXEL_OFFICE_TEST_CLAUDE: FAKE_CLAUDE,
    PIXEL_OFFICE_TEST_FOLDER_DIALOG: stubFile(),
    FAKE_CLAUDE_SCENARIO: 'permission',
    FAKE_CLAUDE_RECORD_DIR: recordDir(),
    FAKE_CLAUDE_PERMISSION_INPUT: JSON.stringify({ command: COMMAND }),
    ...extra
  }
}

async function start(env: Record<string, string>, userDataDir?: string): Promise<Page> {
  launched = await launchApp({
    env,
    ...(userDataDir ? { userDataDir } : { prefs: NO_BREAKS })
  })
  const window = await launched.app.firstWindow()
  window.on('pageerror', (error) => errors.push(String(error)))
  window.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await window.setViewportSize({ width: 1200, height: 760 }).catch(() => undefined)
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(launched.userDataDir))
  )
  return window
}

async function send(body: Record<string, unknown>): Promise<number> {
  const token = readToken(launched!.userDataDir)
  const t0 = performance.now()
  expect((await postEvent(launched!.port, token, body)).status).toBe(202)
  return performance.now() - t0
}

const select = (w: Page): Locator => w.getByLabel('Project', { exact: true })
const chooseButton = (w: Page): Locator => w.getByRole('button', { name: 'Choose folder…' })
const taskBox = (w: Page): Locator => w.getByLabel('Task', { exact: true })
const runButton = (w: Page): Locator => w.getByRole('button', { name: 'Run', exact: true })
const toggle = (w: Page): Locator => w.getByTestId('drawer-toggle')
const cards = (w: Page): Locator => w.getByTestId('approval-card')
const canvas = (w: Page): Locator => w.getByTestId('office-canvas')
const row = (w: Page, id: string): Locator => w.locator(`.command-run[data-run-id="${id}"]`)
const optionLabels = async (w: Page): Promise<string[]> =>
  (await select(w).locator('option').allInnerTexts()).slice(1)

const runs = (w: Page): Promise<RunView[]> =>
  w.evaluate(async () => {
    const pixel = (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    return (await pixel.getState()).runs ?? []
  })

const scene = (w: Page): Promise<SceneSummary> =>
  canvas(w).evaluate((el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene)

async function setDrawer(w: Page, open: boolean): Promise<void> {
  if ((await toggle(w).getAttribute('aria-expanded')) !== String(open)) await toggle(w).click()
  await expect(toggle(w)).toHaveAttribute('aria-expanded', String(open))
}

/** Selects `label`, types the task, presses Run and confirms trust if asked. Returns the run id. */
async function runTask(w: Page, label: string, expectTrust: boolean | 'any'): Promise<string> {
  const before = new Set((await runs(w)).map((r) => r.id))
  await openDrawer(w)
  await select(w).selectOption({ label })
  await taskBox(w).fill(TASK_TEXT)
  await runButton(w).click()
  const trust = w.getByTestId('command-trust')
  if (expectTrust === true) await expect(trust).toBeVisible()
  await expect
    .poll(async () => (await trust.count()) > 0 || (await runs(w)).length > before.size)
    .toBe(true)
  if ((await trust.count()) > 0) {
    expect(expectTrust).not.toBe(false)
    await trust.getByRole('button', { name: 'Trust & Run' }).click()
    await expect(trust).toHaveCount(0)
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

type Decision = { behavior: string; message?: string } | null
interface Seen {
  runId?: string
  pid?: number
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
  return seen!
}

/** Pids of every live process whose process group is `pgid` (a run is its own group). */
function groupMembers(pgid: number): number[] {
  const out = execFileSync('ps', ['-A', '-o', 'pid=,pgid='], { encoding: 'utf8' })
  return out
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([pid, group]) => group === pgid && pid !== undefined && !Number.isNaN(pid))
    .map(([pid]) => pid!)
}

const mainLog = (userDataDir = launched!.userDataDir): string =>
  readFileSync(join(userDataDir, 'logs', 'main.log'), 'utf8')

test('J1: choose → trust → run → card in row → Allow → drawer closed → card on character → Deny → done; terminal session unaffected (SLO-4)', async () => {
  const w = await start(
    baseEnv({ FAKE_CLAUDE_SESSION_ID: RUN_SESSION, FAKE_CLAUDE_PERMISSION_COUNT: '2' })
  )
  // A terminal session the app did not start: in the office, waiting on its own approval.
  await send({ hook_event_name: 'SessionStart', session_id: TERMINAL_SESSION, cwd: dir(OTHER) })
  await send({
    hook_event_name: 'PreToolUse',
    session_id: TERMINAL_SESSION,
    cwd: dir(OTHER),
    tool_name: 'Bash',
    tool_use_id: 'term-bash-1',
    tool_input: { command: 'rm -rf build' }
  })
  await send({
    hook_event_name: 'Notification',
    session_id: TERMINAL_SESSION,
    cwd: dir(OTHER),
    notification_type: 'permission_prompt',
    message: 'Claude needs your permission to use Bash'
  })

  // US-002: choose the folder in the (stubbed) dialog → listed and selected.
  await openDrawer(w)
  dialogReturns(dir(CHOSEN))
  await chooseButton(w).click()
  await expect(select(w).locator('option:checked')).toHaveText(`…/${CHOSEN}`)

  // The run's session shows up in the office from the chosen folder (as the global hook would
  // post it); the picker still lists the folder once (real-path dedupe).
  await send({ hook_event_name: 'SessionStart', session_id: RUN_SESSION, cwd: dir(CHOSEN) })
  await waitSettled(w)
  await select(w).focus()
  await expect(select(w).locator('option', { hasText: CHOSEN })).toHaveCount(1)

  // Baseline /events latency for the terminal session, nothing held.
  const p95 = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length * 0.95)]!
  const sample = async (tag: string): Promise<number[]> => {
    const out: number[] = []
    for (let i = 0; i < 40; i++) {
      out.push(
        await send({
          hook_event_name: 'PostToolUse',
          session_id: TERMINAL_SESSION,
          cwd: dir(OTHER),
          tool_name: 'Read',
          tool_use_id: `${tag}-${i}`,
          tool_input: { file_path: '/tmp/x' }
        })
      )
    }
    return out
  }
  const baseline = await sample('base')

  // US-001 + ADR-011: first Run of the chosen folder asks for trust.
  const runId = await runTask(w, `…/${CHOSEN}`, true)
  const rec = await recordOf(runId)
  expect(realpathSync(rec.cwd!)).toBe(dir(CHOSEN))

  // INT-4: the drawer is open → card 1 of 2 in the run row, the character waits in the office.
  const rowCard = row(w, runId).getByTestId('approval-card')
  await expect(rowCard).toHaveCount(1)
  await expect(rowCard).toHaveAttribute('data-placement', 'panel')
  await expect(rowCard.getByTestId('approval-queue')).toContainText('1 of 2')
  await expect(rowCard.getByTestId('approval-preview')).toContainText(COMMAND)
  await expect(cards(w)).toHaveCount(1) // exactly one card: never one for the terminal session

  // SLO-4: the terminal session's posts are not slowed while two approvals are held.
  const held = await sample('held')
  test.info().annotations.push({
    type: 'events-latency',
    description: `terminal /events p95 baseline ${p95(baseline).toFixed(1)} ms, with 2 held approvals ${p95(held).toFixed(1)} ms`
  })
  expect(p95(held)).toBeLessThan(Math.max(3 * p95(baseline), 50))

  // The terminal session's own approval cue still shows (US-001 glanceability path unchanged).
  const term = (await scene(w)).characters.find((c) => c.sessionId === TERMINAL_SESSION)
  expect(term?.raisedHand).toBe(true)

  // Allow in the row with the drawer open.
  await clickCardButton(rowCard, 'Allow')
  await expect(rowCard.getByTestId('approval-queue')).toHaveCount(0)

  // Drawer closed → the second card stands on the run's character; the row is hidden with it.
  await setDrawer(w, false)
  const office = cards(w)
  await expect(office).toHaveCount(1)
  await expect(office).toHaveAttribute('data-placement', 'office')
  await clickCardButton(office, 'Deny')

  // Both answers reached the run; it ends done with a summary naming both outcomes.
  const done = await recordOf(runId, true)
  expect(done.decisions!.map((d) => d?.behavior).sort()).toEqual(['allow', 'deny'])
  await setDrawer(w, true)
  await expect(row(w, runId).getByTestId('run-status')).toHaveText('done')
  await expect(row(w, runId).getByTestId('run-summary')).toContainText('allowed')
  await expect(row(w, runId).getByTestId('run-summary')).toContainText('denied')
  await expect(cards(w)).toHaveCount(0)

  // Logs: run/approval lines with no task text, no folder path or name, no command.
  const log = mainLog()
  expect(log).toMatch(/run started/)
  expect(log).toMatch(/approval decided.*"decision":"allow"/)
  expect(log).toMatch(/approval decided.*"decision":"deny"/)
  expect(log).toMatch(/run ended.*"status":"done"/)
  for (const secret of [TASK_TEXT, COMMAND, CHOSEN, workDir]) expect(log).not.toContain(secret)
})

test('J2: two runs with cards → cap refuses a third → Stop one (≤ 2 s, group gone) → other card answers → freed slot runs', async () => {
  const w = await start(baseEnv({ FAKE_CLAUDE_SESSION_ID: 'per-run' }))
  await openDrawer(w)
  dialogReturns(dir(CHOSEN))
  await chooseButton(w).click()
  await expect(select(w).locator('option:checked')).toHaveText(`…/${CHOSEN}`)

  const a = await runTask(w, `…/${CHOSEN}`, true)
  const b = await runTask(w, `…/${CHOSEN}`, false)
  await expect(row(w, a).getByTestId('approval-card')).toHaveCount(1)
  await expect(row(w, b).getByTestId('approval-card')).toHaveCount(1)
  const recA = await recordOf(a)
  const recB = await recordOf(b)
  expect(groupMembers(recA.pid!).length).toBeGreaterThan(0)

  // US-004 AC4: a third Run is refused while two are live.
  await select(w).selectOption({ label: `…/${CHOSEN}` })
  await taskBox(w).fill(TASK_TEXT)
  await expect(runButton(w)).toBeDisabled()
  await expect(w.getByTestId('command-message')).toContainText('2 runs at most')
  expect((await runs(w)).length).toBe(2)

  // Stop A while its card is pending.
  const t0 = Date.now()
  await row(w, a)
    .getByRole('button', { name: /^Stop run in/ })
    .click()
  await expect(row(w, a).getByTestId('run-status')).toHaveText('stopped', { timeout: 2_000 })
  await expect.poll(() => groupMembers(recA.pid!), { timeout: 2_000 }).toEqual([])
  const stopMs = Date.now() - t0
  test.info().annotations.push({ type: 'stop-ms', description: `${stopMs} ms` })
  await expect(row(w, a).getByTestId('approval-card')).toHaveCount(0)

  // B's card is untouched by A's stop and still answers.
  const cardB = row(w, b).getByTestId('approval-card')
  await expect(cardB).toHaveCount(1)
  await clickCardButton(cardB, 'Allow')
  const doneB = await recordOf(b, true)
  expect(doneB.decisions).toEqual([{ behavior: 'allow' }])
  await expect(row(w, b).getByTestId('run-status')).toHaveText('done')
  expect(groupMembers(recB.pid!)).toEqual([])

  // A's stop freed its slot: a new run starts (no trust prompt: trust is per folder).
  const c = await runTask(w, `…/${CHOSEN}`, false)
  await expect(row(w, c).getByTestId('approval-card')).toHaveCount(1)
  await clickCardButton(row(w, c).getByTestId('approval-card'), 'Deny')
  expect((await recordOf(c, true)).decisions!.map((d) => d?.behavior)).toEqual(['deny'])
  await expect(row(w, c).getByTestId('run-status')).toHaveText('done')
  expect(mainLog()).toMatch(/run ended.*"status":"stopped"/)
})

test('J3: quit with two live runs and pending cards → no run process or hook child survives', async () => {
  const w = await start(
    baseEnv({ FAKE_CLAUDE_SESSION_ID: 'per-run', FAKE_CLAUDE_PERMISSION_COUNT: '2' })
  )
  await openDrawer(w)
  dialogReturns(dir(CHOSEN))
  await chooseButton(w).click()
  const a = await runTask(w, `…/${CHOSEN}`, true)
  const b = await runTask(w, `…/${CHOSEN}`, false)
  await expect(row(w, a).getByTestId('approval-card')).toHaveCount(1)
  await expect(row(w, b).getByTestId('approval-card')).toHaveCount(1)
  const pids = [(await recordOf(a)).pid!, (await recordOf(b)).pid!]
  // Each run group holds the CLI and its two waiting hook commands.
  for (const pid of pids) expect(groupMembers(pid).length).toBeGreaterThan(1)

  const userDataDir = launched!.userDataDir
  await launched!.app.close()
  launched = undefined
  const text = readFileSync(join(userDataDir, 'logs', 'main.log'), 'utf8')
  rmSync(userDataDir, { recursive: true, force: true })

  // Each run's group (the CLI and its waiting hook commands) is gone.
  for (const pid of pids) await expect.poll(() => groupMembers(pid), { timeout: 5_000 }).toEqual([])
  // Every pending request was denied on the way out, and both runs stopped.
  expect(
    text.match(/approval decided[^\n]*"decision":"deny"/g)?.length ?? 0
  ).toBeGreaterThanOrEqual(4)
  expect(text.match(/run ended[^\n]*"status":"stopped"/g)?.length ?? 0).toBe(2)
  for (const secret of [TASK_TEXT, COMMAND, CHOSEN, workDir]) expect(text).not.toContain(secret)
})

test('J4: restart with stale remembered folders → deleted one not offered, replaced one never runs on the old trust', async () => {
  const env = baseEnv({ FAKE_CLAUDE_SCENARIO: 'success', FAKE_CLAUDE_RESULT: 'ok' })
  let w = await start(env)
  await openDrawer(w)
  dialogReturns(dir(CHOSEN))
  await chooseButton(w).click()
  dialogReturns(dir(OTHER))
  await chooseButton(w).click()
  // Trust both by running once in each.
  const r1 = await runTask(w, `…/${CHOSEN}`, true)
  await expect(row(w, r1).getByTestId('run-status')).toHaveText('done')
  const r2 = await runTask(w, `…/${OTHER}`, true)
  await expect(row(w, r2).getByTestId('run-status')).toHaveText('done')
  expect(await optionLabels(w)).toEqual(expect.arrayContaining([`…/${CHOSEN}`, `…/${OTHER}`]))

  const userDataDir = launched!.userDataDir
  await launched!.app.close()
  launched = undefined
  // While the app is closed: OTHER is deleted, CHOSEN is replaced by a new folder at the same path.
  rmSync(dir(OTHER), { recursive: true, force: true })
  rmSync(dir(CHOSEN), { recursive: true, force: true })
  mkdirSync(dir(CHOSEN))

  w = await start(env, userDataDir)
  await openDrawer(w)
  await select(w).focus()
  const labels = await optionLabels(w)
  expect(labels).not.toContain(`…/${OTHER}`)
  if (labels.includes(`…/${CHOSEN}`)) {
    // Offered again (e.g. re-listed): the old trust must not carry over to the new folder.
    const before = records().length
    await select(w).selectOption({ label: `…/${CHOSEN}` })
    await taskBox(w).fill(TASK_TEXT)
    await runButton(w).click()
    await expect(w.getByTestId('command-trust')).toBeVisible()
    await w.getByTestId('command-trust').getByRole('button', { name: 'Cancel' }).click()
    await w.waitForTimeout(500)
    expect(records().length).toBe(before)
  }
  test.info().annotations.push({ type: 'listed-after-restart', description: labels.join(' | ') })
  // The remembered-folder list no longer holds the stale entries. (The trust store keeps its
  // entries by path + dev/ino until its cap; a stale one can never match a new folder.)
  const prefs = JSON.parse(readFileSync(join(userDataDir, 'preferences.json'), 'utf8')) as {
    commandProjects?: Array<{ path: string }>
    commandTrusted?: Array<{ path: string; ino: number }>
  }
  expect((prefs.commandProjects ?? []).map((e) => e.path)).not.toContain(dir(OTHER))
  test.info().annotations.push({
    type: 'trusted-after-restart',
    description: `${prefs.commandTrusted?.length ?? 0} trusted entries kept (stale included)`
  })
  const log = mainLog(userDataDir)
  for (const secret of [TASK_TEXT, CHOSEN, OTHER, workDir]) expect(log).not.toContain(secret)
})

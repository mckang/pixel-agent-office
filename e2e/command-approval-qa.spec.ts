// QA (command-center US-003, STORY): approval-card risk paths in the built app, beyond the SDE
// spec. The fake CLI (tests/fixtures/fake-claude.mjs, `permission` scenario) runs the real
// per-run hook against the app's socket; no model is ever called.
// - Hostile tool input (bidi, C0/C1 controls, zero-width, lone surrogate, markup, 10 KB) and a
//   hostile tool name reach the DOM as plain, sanitised, capped text only.
// - Two runs with a card each on their own characters at once; each answer reaches its own run.
// - 9 requests at once: 8 queue (`1 of 8`), the 9th is denied at once; all 8 answered one by one.
// - AskUserQuestion: denied at once, a card never mounts.
// - No countdown timer without a card; exactly one while a card shows; /events latency for a
//   terminal session is unchanged while an approval is held (SLO-4).
// - Quit with a pending card: denied (logged), the run's process is gone.
// - Window closed (hidden to the tray) with a pending card: the timeout denial still reaches the
//   CLI; whether a notification is shown is recorded as an annotation (design §5, QA F2).
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import type { PixelOfficeApi, RunView } from '../src/shared/types'
import {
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
const RUN_SESSION = 'cccccccc-1111-4222-8333-eeeeeeeeeeee'
const TERMINAL_SESSION = 'appr-qa-terminal-1'
const PROJECT = 'cc-approval-qa'
const cp = (...codes: number[]): string => String.fromCodePoint(...codes)
/** Code points that must never reach the DOM of a card. */
const FORBIDDEN = new RegExp(
  `[\\p{Cc}\\p{Cf}\\p{Bidi_Control}\\p{Cs}${cp(0x115f, 0x1160, 0x3164, 0xffa0, 0x2800, 0x2028, 0x2029)}]`,
  'u'
)

let launched: LaunchedApp | undefined
let workDir = ''
const errors: string[] = []

test.beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'pixel-cc-qa3-'))
  mkdirSync(join(workDir, PROJECT))
  mkdirSync(join(workDir, 'records'))
  errors.length = 0
})

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
  rmSync(workDir, { recursive: true, force: true })
  expect(errors).toEqual([])
})

const projectDir = (): string => join(workDir, PROJECT)
const recordDir = (): string => join(workDir, 'records')

async function start(env: Record<string, string>, seed = RUN_SESSION): Promise<Page> {
  launched = await launchApp({
    prefs: NO_BREAKS,
    env: {
      PIXEL_OFFICE_TEST_CLAUDE: FAKE_CLAUDE,
      FAKE_CLAUDE_SCENARIO: 'permission',
      FAKE_CLAUDE_SESSION_ID: RUN_SESSION,
      FAKE_CLAUDE_RECORD_DIR: recordDir(),
      FAKE_CLAUDE_PERMISSION_INPUT: JSON.stringify({ command: 'ls -la' }),
      ...env
    }
  })
  const window = await launched.app.firstWindow()
  window.on('pageerror', (error) => errors.push(String(error)))
  window.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await window.setViewportSize({ width: 1100, height: 700 }).catch(() => undefined)
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(launched.userDataDir))
  )
  await send({ hook_event_name: 'SessionStart', session_id: seed, cwd: projectDir() })
  await waitSettled(window)
  return window
}

async function send(body: Record<string, unknown>): Promise<number> {
  const token = readToken(launched!.userDataDir)
  const started = performance.now()
  expect((await postEvent(launched!.port, token, body)).status).toBe(202)
  return performance.now() - started
}

const select = (w: Page): Locator => w.getByLabel('Project', { exact: true })
const taskBox = (w: Page): Locator => w.getByLabel('Task', { exact: true })
const runButton = (w: Page): Locator => w.getByRole('button', { name: 'Run', exact: true })
const toggle = (w: Page): Locator => w.getByRole('button', { name: 'Toggle panels' })
const cards = (w: Page): Locator => w.getByTestId('approval-card')

const runs = (w: Page): Promise<RunView[]> =>
  w.evaluate(async () => {
    const pixel = (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    return (await pixel.getState()).runs ?? []
  })

/** Starts a run in PROJECT; confirms the one-time trust prompt when it shows. */
async function runTask(w: Page): Promise<void> {
  const before = (await runs(w)).length
  await openDrawer(w)
  await select(w).focus()
  await expect(select(w).locator('option', { hasText: PROJECT })).toHaveCount(1)
  await select(w).selectOption({ label: `…/${PROJECT}` })
  await taskBox(w).fill('approve something')
  await runButton(w).click()
  const trust = w.getByTestId('command-trust')
  await expect
    .poll(async () => (await trust.count()) > 0 || (await runs(w)).length > before)
    .toBe(true)
  if ((await trust.count()) > 0) {
    await trust.getByRole('button', { name: 'Trust & Run' }).click()
    await expect(trust).toHaveCount(0)
  }
  await expect.poll(async () => (await runs(w)).length).toBe(before + 1)
}

async function closeDrawer(w: Page): Promise<void> {
  if ((await toggle(w).getAttribute('aria-expanded')) === 'true') await toggle(w).click()
  await expect(toggle(w)).toHaveAttribute('aria-expanded', 'false')
}

type Decision = { behavior: string; message?: string } | null
interface Seen {
  runId?: string
  pid?: number
  decisions?: Decision[]
}

/** Every run record of the fake CLI. */
function records(): Seen[] {
  if (!existsSync(recordDir())) return []
  const out: Seen[] = []
  for (const f of readdirSync(recordDir())) {
    try {
      out.push(JSON.parse(readFileSync(join(recordDir(), f), 'utf8')) as Seen)
    } catch {
      // being written
    }
  }
  return out
}

async function decisionsOf(runId?: string): Promise<Decision[]> {
  let out: Decision[] | undefined
  await expect
    .poll(() => {
      const r = records().find((x) => x.decisions && (runId === undefined || x.runId === runId))
      out = r?.decisions
      return out !== undefined
    })
    .toBe(true)
  return out!
}

const mainLog = (): string => readFileSync(join(launched!.userDataDir, 'logs', 'main.log'), 'utf8')

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Records in the renderer whether an approval card ever mounted. */
const watchForCards = (w: Page): Promise<void> =>
  w.evaluate(() => {
    const g = window as unknown as { cardSeen?: boolean }
    g.cardSeen = false
    new MutationObserver(() => {
      if (document.querySelector('[data-testid="approval-card"]')) g.cardSeen = true
    }).observe(document.body, { childList: true, subtree: true })
  })

test('QA: hostile tool input and tool name reach the card as sanitised, capped text only', async () => {
  const hostile =
    'echo ' +
    [0x202e, 0x2066, 0x200b, 0xfeff, 0x2028, 0x1b, 0x07, 0x85, 0x9b, 0xd800, 0xe0041, 0x3164]
      .map((c) => cp(c))
      .join('Z') +
    ' <img src=x onerror="window.__pwned=1"><script>window.__pwned=2</script> ' +
    'a'.repeat(10_240)
  const window = await start({
    FAKE_CLAUDE_PERMISSION_INPUT: JSON.stringify({ command: hostile }),
    FAKE_CLAUDE_PERMISSION_TOOL: `Ba${cp(0x202e)}sh<b>x</b>${cp(0x200b)}`
  })
  await runTask(window)
  await closeDrawer(window)
  const card = cards(window)
  await expect(card).toHaveCount(1)
  const preview = (await card.getByTestId('approval-preview').textContent()) ?? ''
  expect(preview).not.toMatch(FORBIDDEN)
  // INT-5 (sec CC-EPIC-L2): the tool is not `Bash` (its name has a bidi mark), so the card shows
  // its string fields as `key: value`.
  expect(preview.startsWith('command: echo Z')).toBe(true)
  // Fix r1 (sec L1): a cut shows head + ' … ' + tail + '(N chars)' (was head + '…').
  expect(preview).toContain(' … ')
  expect(preview).toMatch(/a{50} \(\d+ chars\)$/)
  expect(preview.length).toBeLessThanOrEqual(300)
  expect(preview).toContain('<img src=x onerror=')
  const tool = (await card.locator('.approval-tool').textContent()) ?? ''
  expect(tool).toBe('Bash<b>x</b>')
  // Markup stays text: no element was created from it, nothing ran.
  expect(await card.locator('img, script, b').count()).toBe(0)
  expect(await window.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBe(
    undefined
  )
  const html = await card.evaluate((el) => el.outerHTML)
  expect(html).not.toMatch(FORBIDDEN)
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await window.screenshot({ path: join(EVIDENCE_DIR, 'US-003-qa-hostile.png') })
  await card.getByRole('button', { name: 'Deny' }).click()
  expect(await decisionsOf()).toEqual([{ behavior: 'deny', message: 'Denied in Pixel Office' }])
  const log = mainLog()
  expect(log).not.toContain('onerror')
  expect(log).not.toContain('aaaaaaaaaa')
})

test('QA: two runs with a card each on their own characters; each answer reaches its own run', async () => {
  const window = await start({ FAKE_CLAUDE_SESSION_ID: 'per-run' }, TERMINAL_SESSION)
  await runTask(window)
  await runTask(window)
  await closeDrawer(window)
  // Both runs are waiting with a known session; give each session a character.
  let list: RunView[] = []
  await expect
    .poll(async () => {
      list = await runs(window)
      return list.filter((r) => r.sessionId && r.pending?.length === 1).length
    })
    .toBe(2)
  expect(new Set(list.map((r) => r.sessionId)).size).toBe(2)
  for (const r of list) {
    await send({ hook_event_name: 'SessionStart', session_id: r.sessionId, cwd: projectDir() })
  }
  await expect(cards(window)).toHaveCount(2)
  await expect(cards(window).nth(0)).toHaveAttribute('data-placement', 'office')
  await expect(cards(window).nth(1)).toHaveAttribute('data-placement', 'office')
  const [a, b] = list
  const cardA = window.locator(`[data-testid="approval-card"][data-run-id="${a!.id}"]`)
  const cardB = window.locator(`[data-testid="approval-card"][data-run-id="${b!.id}"]`)
  // Measure once the characters have walked from the door to their desks.
  await waitSettled(window)
  await window.waitForTimeout(500)
  const boxA = (await cardA.boundingBox())!
  const boxB = (await cardB.boundingBox())!
  const overlap =
    boxA.x < boxB.x + boxB.width &&
    boxB.x < boxA.x + boxA.width &&
    boxA.y < boxB.y + boxB.height &&
    boxB.y < boxA.y + boxA.height
  test.info().annotations.push({
    type: 'two-cards',
    description: `A ${JSON.stringify(boxA)} B ${JSON.stringify(boxB)} overlap=${overlap}`
  })
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await window.screenshot({ path: join(EVIDENCE_DIR, 'US-003-qa-two-runs.png') })
  // A plain click (Playwright checks nothing covers the button) on each card.
  await cardA.getByRole('button', { name: 'Allow' }).click()
  await expect(cardA).toHaveCount(0)
  await cardB.getByRole('button', { name: 'Deny' }).click()
  expect(await decisionsOf(a!.id)).toEqual([{ behavior: 'allow' }])
  expect(await decisionsOf(b!.id)).toEqual([
    { behavior: 'deny', message: 'Denied in Pixel Office' }
  ])
  await expect(cards(window)).toHaveCount(0)
})

test('QA: 9 requests at once → 8 queue (1 of 8), the 9th denied at once; all answered', async () => {
  const window = await start({ FAKE_CLAUDE_PERMISSION_COUNT: '9' })
  await runTask(window)
  await closeDrawer(window)
  const card = cards(window)
  await expect(card.getByTestId('approval-queue')).toHaveText('1 of 8')
  expect((await runs(window))[0]?.pending).toHaveLength(8)
  for (let left = 8; left >= 1; left--) {
    await expect(card).toHaveCount(1)
    if (left > 1) await expect(card.getByTestId('approval-queue')).toHaveText(`1 of ${left}`)
    else await expect(card.getByTestId('approval-queue')).toHaveCount(0)
    const id = await card.getAttribute('data-request-id')
    await card.getByRole('button', { name: 'Deny' }).click()
    if (left > 1) await expect(card).not.toHaveAttribute('data-request-id', id!)
  }
  const seen = await decisionsOf()
  expect(seen).toHaveLength(9)
  const messages = seen.map((d) => d?.message).sort()
  expect(messages.filter((m) => m === 'Denied in Pixel Office')).toHaveLength(8)
  expect(messages).toContain('Too many approvals are waiting in Pixel Office')
  await expect(cards(window)).toHaveCount(0)
})

test('QA: AskUserQuestion is denied at once and a card never mounts', async () => {
  const window = await start({
    FAKE_CLAUDE_PERMISSION_TOOL: 'AskUserQuestion',
    FAKE_CLAUDE_PERMISSION_INPUT: JSON.stringify({ questions: [{ question: 'Proceed?' }] })
  })
  await watchForCards(window)
  await runTask(window)
  expect(await decisionsOf()).toEqual([
    { behavior: 'deny', message: 'This tool cannot be answered from Pixel Office' }
  ])
  await expect.poll(async () => (await runs(window))[0]?.status).toBe('done')
  expect(await window.evaluate(() => (window as unknown as { cardSeen?: boolean }).cardSeen)).toBe(
    false
  )
  expect(mainLog()).toMatch(/approval decided.*"decision":"deny".*"tool":"AskUserQuestion"/)
})

test('QA: no countdown timer without a card, one while shown; /events latency unchanged (SLO-4)', async () => {
  const window = await start({}, TERMINAL_SESSION)
  // Count live 1 s intervals in the renderer (the card's countdown is the only 1 s interval).
  await window.evaluate(() => {
    const w = globalThis as unknown as Window & { liveTicks: Set<number> }
    w.liveTicks = new Set()
    const si = w.setInterval.bind(w)
    const ci = w.clearInterval.bind(w)
    w.setInterval = ((fn: TimerHandler, ms?: number, ...rest: unknown[]) => {
      const id = si(fn, ms, ...rest)
      if (ms === 1000) w.liveTicks.add(id)
      return id
    }) as typeof w.setInterval
    w.clearInterval = ((id?: number) => {
      if (id !== undefined) w.liveTicks.delete(id)
      ci(id)
    }) as typeof w.clearInterval
  })
  const ticks = (): Promise<number> =>
    window.evaluate(() => (window as unknown as { liveTicks: Set<number> }).liveTicks.size)
  const p95 = (xs: number[]): number => [...xs].sort((x, y) => x - y)[Math.floor(xs.length * 0.95)]!
  const sample = async (tag: string): Promise<number[]> => {
    const out: number[] = []
    for (let i = 0; i < 30; i++) {
      out.push(
        await send({
          hook_event_name: 'PreToolUse',
          session_id: TERMINAL_SESSION,
          cwd: projectDir(),
          tool_name: 'Read',
          tool_use_id: `${tag}-${i}`,
          tool_input: { file_path: '/tmp/x' }
        })
      )
    }
    return out
  }
  expect(await ticks()).toBe(0)
  const baseline = await sample('base')

  // No character for the run: its card sits in the (open) Command panel.
  await runTask(window)
  await expect(cards(window)).toHaveCount(1)
  await expect(cards(window)).toHaveAttribute('data-placement', 'panel')
  await expect.poll(ticks).toBe(1)
  const loaded = await sample('held')
  test.info().annotations.push({
    type: 'events-latency',
    description: `p95 baseline ${p95(baseline).toFixed(1)} ms, with a held approval ${p95(loaded).toFixed(1)} ms`
  })
  expect(p95(loaded)).toBeLessThan(Math.max(3 * p95(baseline), 50))

  await cards(window).getByRole('button', { name: 'Allow' }).click()
  expect(await decisionsOf()).toEqual([{ behavior: 'allow' }])
  await expect(cards(window)).toHaveCount(0)
  await expect.poll(ticks).toBe(0)
})

test('QA: quit with a pending card → denied (logged) and the run process is gone', async () => {
  const window = await start({})
  await runTask(window)
  await expect(cards(window)).toHaveCount(1)
  let pid = 0
  await expect
    .poll(() => {
      pid = records().find((r) => r.pid)?.pid ?? 0
      return pid
    })
    .toBeGreaterThan(0)
  expect(alive(pid)).toBe(true)
  const logPath = join(launched!.userDataDir, 'logs', 'main.log')
  await launched!.app.close()
  await expect.poll(() => alive(pid), { timeout: 3_000 }).toBe(false)
  const log = readFileSync(logPath, 'utf8')
  expect(log).toMatch(/approval decided.*"decision":"deny".*"tool":"Bash"/)
  expect(log).not.toContain('ls -la')
})

interface TestHooks {
  notifications: () => Array<{ title: string; body: string }>
}
const notifications = (app: ElectronApplication): Promise<Array<{ title: string; body: string }>> =>
  app.evaluate(() =>
    (globalThis as unknown as { __pixelOfficeTest: TestHooks }).__pixelOfficeTest.notifications()
  )

test('QA: window closed (hidden to the tray) with a pending card → the timeout still denies', async () => {
  const window = await start({ PIXEL_OFFICE_TEST_APPROVAL_TIMEOUT_MS: '8000' })
  await runTask(window)
  await expect(cards(window)).toHaveCount(1)
  // The red button / Cmd+W hides the window (ADR-004 §5); the app keeps running.
  await launched!.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close())
  await expect
    .poll(() =>
      launched!.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible())
    )
    .toBe(false)
  expect(await decisionsOf()).toEqual([
    { behavior: 'deny', message: 'No answer in Pixel Office (timed out)' }
  ])
  const shown = await notifications(launched!.app)
  test.info().annotations.push({
    type: 'hidden-window-notification',
    description: `notifications while hidden with a pending run approval: ${JSON.stringify(shown)}`
  })
  expect(mainLog()).toMatch(/"decision":"timeout".*"tool":"Bash"/)
})

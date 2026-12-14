// command-center INT-4 (real-CLI M1): the user starts runs from the drawer, so the drawer is open
// when the first card arrives, and a card on the character would sit behind it. With the drawer
// open the card is in its run's row (same card: arm delay, Deny focus, countdown); with it closed
// it stands on the character. A card is never in both places, and each move re-arms it (remount).
// The fake CLI (`permission` scenario) plays the run; no model is ever called.
// Evidence: .10x/evidence/command-center/INT-4-card-in-row.png.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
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
const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'command-center')
const RUN_SESSION = 'cccccccc-4444-4222-8333-dddddddddddd'
const PROJECT = 'cc-approval-int4'
// A shell command walks the character to the rack, which is behind the open drawer (INT-3).
const COMMAND = 'touch int4-row.txt'

let launched: LaunchedApp | undefined
let workDir = ''
const errors: string[] = []

test.beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'pixel-cc-int4-'))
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

async function send(body: Record<string, unknown>): Promise<void> {
  const token = readToken(launched!.userDataDir)
  expect((await postEvent(launched!.port, token, body)).status).toBe(202)
}

const select = (w: Page): Locator => w.getByLabel('Project', { exact: true })
const taskBox = (w: Page): Locator => w.getByLabel('Task', { exact: true })
const runButton = (w: Page): Locator => w.getByRole('button', { name: 'Run', exact: true })
const toggle = (w: Page): Locator => w.getByTestId('drawer-toggle')
const cards = (w: Page): Locator => w.getByTestId('approval-card')
const canvas = (w: Page): Locator => w.getByTestId('office-canvas')
const rowCard = (w: Page): Locator => w.locator('.command-run').getByTestId('approval-card')

async function start(env: Record<string, string> = {}): Promise<Page> {
  launched = await launchApp({
    prefs: NO_BREAKS,
    env: {
      PIXEL_OFFICE_TEST_CLAUDE: FAKE_CLAUDE,
      FAKE_CLAUDE_SCENARIO: 'permission',
      FAKE_CLAUDE_SESSION_ID: RUN_SESSION,
      FAKE_CLAUDE_RECORD_DIR: recordDir(),
      FAKE_CLAUDE_PERMISSION_INPUT: JSON.stringify({ command: COMMAND }),
      ...env
    }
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
  // The run's session is in the office before the run starts: its character carries the card.
  await send({ hook_event_name: 'SessionStart', session_id: RUN_SESSION, cwd: projectDir() })
  await waitSettled(window)
  return window
}

/** Starts the run from the open drawer, as a user does (Trust & Run on first use). */
async function runTask(w: Page): Promise<void> {
  await openDrawer(w)
  await select(w).focus()
  await expect(select(w).locator('option', { hasText: PROJECT })).toHaveCount(1)
  await select(w).selectOption({ label: `…/${PROJECT}` })
  await taskBox(w).fill('approve from the row')
  await runButton(w).click()
  const trust = w.getByTestId('command-trust')
  await trust.getByRole('button', { name: 'Trust & Run' }).click()
  await expect(trust).toHaveCount(0)
}

async function setDrawer(w: Page, open: boolean): Promise<void> {
  if ((await toggle(w).getAttribute('aria-expanded')) !== String(open)) await toggle(w).click()
  await expect(toggle(w)).toHaveAttribute('aria-expanded', String(open))
}

const runs = (w: Page): Promise<RunView[]> =>
  w.evaluate(async () => {
    const pixel = (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    return (await pixel.getState()).runs ?? []
  })

const scene = (w: Page): Promise<SceneSummary> =>
  canvas(w).evaluate((el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene)

type Decision = { behavior: string; message?: string } | null

async function decisions(): Promise<Decision[]> {
  let out: Decision[] | undefined
  await expect
    .poll(() => {
      try {
        const files = existsSync(recordDir()) ? readdirSync(recordDir()) : []
        for (const f of files) {
          const seen = JSON.parse(readFileSync(join(recordDir(), f), 'utf8')) as {
            decisions?: Decision[]
          }
          if (seen.decisions) out = seen.decisions
        }
        return out !== undefined
      } catch {
        return false
      }
    })
    .toBe(true)
  return out!
}

interface Watch {
  /** Each card element as inserted: where, and its arm state at insertion. */
  inserted: Array<{ request: string; placement: string; armed: string }>
  /** Most card elements with the same request id seen in the DOM at any one time. */
  maxSame: number
}

/** Records every card insertion and whether one request was ever rendered twice at once. */
async function watchCards(w: Page): Promise<void> {
  await w.evaluate(() => {
    const watch: Watch = { inserted: [], maxSame: 0 }
    ;(window as unknown as { int4Watch: Watch }).int4Watch = watch
    const check = (): void => {
      const counts = new Map<string, number>()
      for (const el of Array.from(document.querySelectorAll('[data-testid="approval-card"]'))) {
        const id = el.getAttribute('data-request-id') ?? ''
        counts.set(id, (counts.get(id) ?? 0) + 1)
      }
      for (const n of counts.values()) watch.maxSame = Math.max(watch.maxSame, n)
    }
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of Array.from(record.addedNodes)) {
          if (!(node instanceof HTMLElement)) continue
          const found = node.matches('[data-testid="approval-card"]')
            ? [node]
            : Array.from(node.querySelectorAll<HTMLElement>('[data-testid="approval-card"]'))
          for (const el of found) {
            watch.inserted.push({
              request: el.getAttribute('data-request-id') ?? '',
              placement: el.getAttribute('data-placement') ?? '',
              armed: el.getAttribute('data-armed') ?? ''
            })
          }
        }
      }
      check()
    }).observe(document.body, { childList: true, subtree: true })
    check()
  })
}

const watched = (w: Page): Promise<Watch> =>
  w.evaluate(() => (window as unknown as { int4Watch: Watch }).int4Watch)

/** The element at the button's centre is the button itself (nothing lies over it). */
async function hitTestable(button: Locator): Promise<boolean> {
  return button.evaluate((el) => {
    const r = el.getBoundingClientRect()
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    return hit !== null && (hit === el || el.contains(hit))
  })
}

test('M1: a run started from the open drawer shows its card in the row (answerable there); closing / opening the drawer moves it, re-armed, never in both places', async () => {
  const window = await start({ FAKE_CLAUDE_PERMISSION_COUNT: '2' })
  await watchCards(window)
  await runTask(window)

  // The character is in the office and waiting, but with the drawer open the card is in the row.
  await expect
    .poll(async () => {
      const c = (await scene(window)).characters.find(
        (x) => x.sessionId === RUN_SESSION && x.agentId === 'main'
      )
      return c?.attention
    })
    .toBe('waiting')
  await expect(cards(window)).toHaveCount(1)
  const card = rowCard(window)
  await expect(card).toHaveCount(1)
  await expect(card).toHaveAttribute('data-placement', 'panel')
  await expect(window.getByTestId('run-approval-note')).toHaveCount(0)
  await expect(card.locator('.approval-tool')).toHaveText('Bash')
  await expect(card.getByTestId('approval-preview')).toHaveText(COMMAND)
  await expect(card.getByTestId('approval-queue')).toHaveText('1 of 2')
  await expect(card.getByTestId('approval-countdown')).toHaveText(/^Auto-deny in [45]:\d\d$/)
  // Same arming rules; then Deny is the focused default (focus was not in a text field).
  await expect(card).toHaveAttribute('data-armed', 'true')
  await expect(card.getByRole('button', { name: 'Deny' })).toBeFocused()
  expect(await hitTestable(card.getByRole('button', { name: 'Allow' }))).toBe(true)
  expect(await hitTestable(card.getByRole('button', { name: 'Deny' }))).toBe(true)
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await window.screenshot({ path: join(EVIDENCE_DIR, 'INT-4-card-in-row.png') })

  // Answered in the row, drawer still open.
  const first = await card.getAttribute('data-request-id')
  await clickCardButton(card, 'Allow')
  await expect(card).not.toHaveAttribute('data-request-id', first!)
  await expect(toggle(window)).toHaveAttribute('aria-expanded', 'true')
  await expect(rowCard(window)).toHaveCount(1)
  const second = (await rowCard(window).getAttribute('data-request-id'))!

  // Drawer closed → the card stands on the character, as a fresh (unarmed) card.
  await setDrawer(window, false)
  const office = window.locator(`[data-testid="approval-card"][data-placement="office"]`)
  await expect(office).toHaveCount(1)
  await expect(office).toHaveAttribute('data-request-id', second)
  await expect(cards(window)).toHaveCount(1)
  await expect(window.getByTestId('run-approval-note')).toHaveCount(1)
  await expect(office).toHaveAttribute('data-armed', 'true')
  expect(await hitTestable(office.getByRole('button', { name: 'Deny' }))).toBe(true)
  // F4: the toggle has no badge: the card is on the character, not in the closed panel.
  await expect(toggle(window).locator('.drawer-toggle-badge')).toHaveCount(0)

  // Drawer opened again → back in the row, re-armed; answered there.
  await setDrawer(window, true)
  await expect(rowCard(window)).toHaveAttribute('data-request-id', second)
  await expect(cards(window)).toHaveCount(1)
  await clickCardButton(rowCard(window), 'Deny')
  // Recorded in the CLI's request order, which need not be the order the cards were shown.
  const seen = await decisions()
  expect(seen).toHaveLength(2)
  expect(seen).toContainEqual({ behavior: 'allow' })
  expect(seen).toContainEqual({ behavior: 'deny', message: 'Denied in Pixel Office' })
  await expect(cards(window)).toHaveCount(0)
  await expect.poll(async () => (await runs(window))[0]?.status).toBe('done')

  // Never two elements for one request; every insertion (each move) started unarmed.
  const watch = await watched(window)
  expect(watch.maxSame).toBe(1)
  const ofSecond = watch.inserted.filter((i) => i.request === second)
  expect(ofSecond.map((i) => i.placement)).toEqual(['panel', 'office', 'panel'])
  for (const insert of watch.inserted) expect(insert.armed, JSON.stringify(insert)).toBe('false')
})

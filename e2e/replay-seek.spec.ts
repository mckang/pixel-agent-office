// replay US-004 T2: seek on the replay timeline, on the built app. Recordings are seeded on disk
// (the recorder's NDJSON day files) so a session of any length is replayed without waiting for it:
// - a 2-minute story: approval waits start at 0:31 and 1:21 (marks), a subagent works 0:02–1:00.
//   Click / drag / ←→ / Home / End seek; paused stays paused, playing continues; the office
//   shows the agents and waits of that moment; marks sit at the right places on the track.
// - @perf: a 2 h / 10 000-event session: from the input (click or →) to the frame applied
//   (scrubber's frame attribute + the next animation frame) stays within 200 ms (AC2).
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import type { SceneSummary } from '../src/renderer/engine/scene'
import { localDay } from '../src/main/replay/retention'
import {
  launchApp,
  makeUserDataDir,
  NO_BREAKS,
  openDrawer,
  projectRoot,
  type LaunchedApp
} from './helpers'
import { screenLocked } from './inspected'

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence')
const SEEK_BUDGET_MS = 200

interface Rec {
  t: number
  k: string
  s: string
  p: string
  a?: string
  at?: string
  tool?: string
  u?: string
  n?: string
}

/** Yesterday 10:00 local (inside retention, never in the future, one day file). */
function baseTime(): number {
  const d = new Date()
  d.setDate(d.getDate() - 1)
  d.setHours(10, 0, 0, 0)
  return d.getTime()
}

/** Writes records into `<userData>/recordings/<day>.ndjson` like the recorder does (0700/0600). */
function seed(userDataDir: string, records: Rec[]): void {
  const dir = join(userDataDir, 'recordings')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  const byDay = new Map<string, string[]>()
  for (const r of records) {
    const day = localDay(r.t)
    byDay.set(day, [...(byDay.get(day) ?? []), JSON.stringify(r)])
  }
  for (const [day, lines] of byDay) {
    writeFileSync(join(dir, `${day}.ndjson`), `${lines.join('\n')}\n`, { mode: 0o600 })
  }
}

const STORY = 'seek-story-0001'
const STORY_PROJECT = 'seek-project'
const STORY_TOTAL_MS = 120_000
const STORY_MARKS_MS = [31_000, 81_000]

function story(t0: number): Rec[] {
  const at = (s: number, k: string, extra: Partial<Rec> = {}): Rec => ({
    t: t0 + s * 1000,
    k,
    s: STORY,
    p: STORY_PROJECT,
    ...extra
  })
  return [
    at(0, 'SessionStart'),
    at(1, 'UserPromptSubmit'),
    at(2, 'SubagentStart', { a: 'sub-1', at: 'Explore' }),
    at(30, 'PreToolUse', { tool: 'Bash', u: 'u1' }),
    at(31, 'Notification', { n: 'permission_prompt' }),
    at(50, 'PostToolUse', { tool: 'Bash', u: 'u1' }),
    at(60, 'SubagentStop', { a: 'sub-1' }),
    at(80, 'PreToolUse', { tool: 'Read', u: 'u2' }),
    at(81, 'Notification', { n: 'permission_prompt' }),
    at(95, 'PostToolUse', { tool: 'Read', u: 'u2' }),
    at(110, 'Stop'),
    at(120, 'SessionEnd')
  ]
}

/** 10 000 events, 720 ms apart (2 h), main + subagents, tools and approval waits. */
function longSession(t0: number): Rec[] {
  const s = 'seek-long-0001'
  const p = 'seek-long-project'
  const out: Rec[] = [{ t: t0, k: 'SessionStart', s, p }]
  for (let i = 1; i < 10_000; i++) {
    const t = t0 + i * 720
    const sub = i % 5 === 0 ? { a: `sub-${i % 3}`, at: 'Explore' } : {}
    const tool = i % 3 ? 'Read' : 'Bash'
    switch (i % 8) {
      case 0:
        out.push({ t, k: 'SubagentStart', s, p, a: `sub-${i % 3}`, at: 'Explore' })
        break
      case 1:
      case 4:
        out.push({ t, k: 'PreToolUse', s, p, tool, u: `u${i}`, ...sub })
        break
      case 2:
        out.push({ t, k: 'Notification', s, p, n: 'permission_prompt', ...sub })
        break
      case 3:
      case 5:
        out.push({ t, k: 'PostToolUse', s, p, tool, u: `u${i - 2}`, ...sub })
        break
      case 6:
        out.push(i % 3 ? { t, k: 'Stop', s, p } : { t, k: 'SubagentStop', s, p, a: `sub-0` })
        break
      default:
        out.push({ t, k: 'UserPromptSubmit', s, p })
    }
  }
  return out
}

function scene(w: Page): Promise<SceneSummary> {
  return w
    .getByTestId('office-canvas')
    .evaluate((el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene)
}

const scrubber = (w: Page): ReturnType<Page['getByTestId']> => w.getByTestId('replay-progress')
const bar = (w: Page): ReturnType<Page['getByTestId']> => w.getByTestId('replay-bar')

/** Where the latest frame is (ms after the recording's start). */
async function frameMs(w: Page): Promise<number> {
  return Number(await scrubber(w).getAttribute('data-frame-ms'))
}

async function track(w: Page): Promise<{ x: number; y: number; width: number; height: number }> {
  return (await w.locator('.replay-timeline-track').boundingBox())!
}

/** The pointer x of `offset` ms on the track. */
async function xAt(w: Page, offset: number, total: number): Promise<number> {
  const box = await track(w)
  return box.x + (offset / total) * box.width
}

async function clickAt(w: Page, offset: number, total: number): Promise<void> {
  const box = await track(w)
  await w.mouse.click(await xAt(w, offset, total), box.y + box.height / 2)
}

async function startReplay(w: Page, project: string): Promise<void> {
  await openDrawer(w)
  const row = w.getByTestId('history-row').filter({ hasText: project })
  await expect(row).toHaveCount(1, { timeout: 15_000 })
  await row.getByRole('button').click()
  await expect(bar(w)).toBeVisible()
  await expect(w.getByTestId('office-view')).toHaveAttribute('data-view', 'replay')
}

async function pause(w: Page): Promise<void> {
  if ((await bar(w).getAttribute('data-playing')) === 'true') {
    await w.getByTestId('replay-play').click()
  }
  await expect(bar(w)).toHaveAttribute('data-playing', 'false')
}

const raisedHand = async (w: Page): Promise<boolean> =>
  (await scene(w)).characters.some((c) => c.raisedHand)
const hasSub = async (w: Page): Promise<boolean> =>
  (await scene(w)).characters.some((c) => c.agentId === 'sub-1')

let launched: LaunchedApp | undefined

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
})

test('seek: click / drag / ←→ / Home / End; paused stays paused, playing continues; marks @serial', async () => {
  test.setTimeout(150_000)
  const userDataDir = makeUserDataDir()
  seed(userDataDir, story(baseTime()))
  launched = await launchApp({ userDataDir, prefs: NO_BREAKS })
  const w = await launched.app.firstWindow()
  await expect(w.getByRole('status')).toContainText('listening')
  await startReplay(w, STORY_PROJECT)
  await pause(w)

  // AC3: elapsed / total, and the slider's accessible values.
  await expect(w.getByTestId('replay-time')).toHaveText(/^0:0\d \/ 2:00$/)
  await expect(scrubber(w)).toHaveAttribute('role', 'slider')
  await expect(scrubber(w)).toHaveAttribute('aria-valuemin', '0')
  await expect(scrubber(w)).toHaveAttribute('aria-valuemax', '120')
  await expect(scrubber(w)).toHaveAttribute('aria-valuetext', /^0:0\d of 2:00$/)

  // AC3: approval-wait marks where the waits started (±2 px).
  const marks = w.getByTestId('replay-mark')
  await expect(marks).toHaveCount(2)
  for (const [i, ms] of STORY_MARKS_MS.entries()) {
    const box = (await marks.nth(i).boundingBox())!
    const centre = box.x + box.width / 2
    expect(Math.abs(centre - (await xAt(w, ms, STORY_TOTAL_MS)))).toBeLessThanOrEqual(2)
  }

  // Home → 0:00 exactly (keyboard on the scrubber); → / ← step ±10 s, paused stays paused.
  await scrubber(w).focus()
  await w.keyboard.press('Home')
  await expect.poll(() => frameMs(w)).toBe(0)
  for (let i = 0; i < 4; i++) await w.keyboard.press('ArrowRight')
  await expect.poll(() => frameMs(w)).toBe(40_000)
  await expect(w.getByTestId('replay-time')).toHaveText('0:40 / 2:00')
  await expect(scrubber(w)).toHaveAttribute('aria-valuenow', '40')
  await expect(scrubber(w)).toHaveAttribute('aria-valuetext', '0:40 of 2:00')
  await expect(bar(w)).toHaveAttribute('data-playing', 'false')
  // AC1: at 0:40 the main agent waits for approval (raised hand) and the subagent works.
  await expect.poll(() => raisedHand(w)).toBe(true)
  await expect.poll(() => hasSub(w)).toBe(true)
  expect((await scene(w)).characters.every((c) => c.sessionId === STORY)).toBe(true)
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await w.screenshot({ path: join(EVIDENCE_DIR, 'replay-US-004-scrubber.png') })
  // Paused: the position does not move.
  await w.waitForTimeout(800)
  expect(await frameMs(w)).toBe(40_000)

  // ← from the play button too (focus anywhere but a text field).
  await w.getByTestId('replay-play').focus()
  await w.keyboard.press('ArrowLeft')
  await expect.poll(() => frameMs(w)).toBe(30_000)
  await expect(bar(w)).toHaveAttribute('data-playing', 'false')

  // Not in a text field: ← in the Command task moves its caret, not the replay.
  await openDrawer(w)
  const task = w.locator('#command-task')
  await task.fill('abc')
  await task.press('ArrowLeft')
  await task.press('ArrowRight')
  await w.waitForTimeout(400)
  expect(await frameMs(w)).toBe(30_000)
  await w.getByRole('button', { name: 'Toggle panels' }).click()
  await expect(w.getByRole('complementary', { name: 'Panels' })).toBeHidden()

  // Click at 1:10 (paused): stays paused; the wait is over and the subagent has left.
  await clickAt(w, 70_000, STORY_TOTAL_MS)
  await expect.poll(async () => Math.abs((await frameMs(w)) - 70_000)).toBeLessThanOrEqual(1_000)
  await expect(bar(w)).toHaveAttribute('data-playing', 'false')
  await expect.poll(() => raisedHand(w)).toBe(false)
  await expect.poll(() => hasSub(w), { timeout: 20_000 }).toBe(false)
  const settled = await frameMs(w)
  await w.waitForTimeout(800)
  expect(await frameMs(w)).toBe(settled)

  // Drag from 0:10 to 1:00: the thumb follows the pointer during the drag, then the frame.
  const box = await track(w)
  const y = box.y + box.height / 2
  await w.mouse.move(await xAt(w, 10_000, STORY_TOTAL_MS), y)
  await w.mouse.down()
  const to = await xAt(w, 60_000, STORY_TOTAL_MS)
  const from = await xAt(w, 10_000, STORY_TOTAL_MS)
  for (let i = 1; i <= 10; i++) {
    await w.mouse.move(from + ((to - from) * i) / 10, y)
    await w.waitForTimeout(30)
  }
  // Still held: the slider shows the pointer's position.
  expect(
    Math.abs(Number(await scrubber(w).getAttribute('aria-valuenow')) - 60)
  ).toBeLessThanOrEqual(1)
  await w.mouse.up()
  await expect.poll(async () => Math.abs((await frameMs(w)) - 60_000)).toBeLessThanOrEqual(1_000)
  await expect(bar(w)).toHaveAttribute('data-playing', 'false')
  // Back to 0:40: the hand is raised again (a backward seek rebuilds the earlier state).
  await scrubber(w).focus()
  await w.keyboard.press('Home')
  for (let i = 0; i < 4; i++) await w.keyboard.press('ArrowRight')
  await expect.poll(() => frameMs(w)).toBe(40_000)
  await expect.poll(() => raisedHand(w)).toBe(true)

  // AC4: playing continues from the new point.
  await w.getByTestId('replay-play').click()
  await expect(bar(w)).toHaveAttribute('data-playing', 'true')
  await clickAt(w, 85_000, STORY_TOTAL_MS)
  await expect.poll(async () => (await frameMs(w)) >= 84_000).toBe(true)
  const afterSeek = await frameMs(w)
  expect(afterSeek).toBeLessThan(90_000)
  await expect.poll(async () => (await frameMs(w)) > afterSeek + 500).toBe(true)
  await expect(bar(w)).toHaveAttribute('data-playing', 'true')
  // → while playing: +10 s and still playing.
  const beforeStep = await frameMs(w)
  await w.keyboard.press('ArrowRight')
  await expect.poll(async () => (await frameMs(w)) >= beforeStep + 9_500).toBe(true)
  await expect(bar(w)).toHaveAttribute('data-playing', 'true')

  // End while playing: the normal end (paused at the end, hold, then live).
  await scrubber(w).focus()
  await w.keyboard.press('End')
  await expect(bar(w)).toHaveAttribute('data-holding', 'true')
  await expect(w.getByTestId('replay-time')).toHaveText('2:00 / 2:00')
  await expect(w.getByTestId('office-view')).toHaveAttribute('data-view', 'live')

  // Esc still leaves replay with the scrubber focused (← / → never swallow it).
  await startReplay(w, STORY_PROJECT)
  await scrubber(w).focus()
  await w.keyboard.press('Escape')
  await expect(w.getByTestId('office-view')).toHaveAttribute('data-view', 'live')
  await expect(bar(w)).toHaveCount(0)
})

test('AC2: 2 h / 10k-event session — seek updates the picture within 200 ms @perf', async () => {
  test.skip(screenLocked(), 'needs an unlocked screen (real rendering)')
  test.setTimeout(150_000)
  const userDataDir = makeUserDataDir()
  const records = longSession(baseTime())
  seed(userDataDir, records)
  const total = records.at(-1)!.t - records[0]!.t
  launched = await launchApp({ userDataDir, prefs: NO_BREAKS })
  const w = await launched.app.firstWindow()
  await expect(w.getByRole('status')).toContainText('listening')
  await startReplay(w, 'seek-long-project')
  await pause(w)
  await expect(w.getByTestId('replay-time')).toHaveText(/ \/ 1:59:59$/)
  expect(await w.getByTestId('replay-mark').count()).toBeGreaterThan(100)

  // Input (event time of the pointerdown / keydown) → the frame reached the scrubber → the
  // next animation frame (the office applies the frame synchronously before React commits).
  await w.evaluate(() => {
    const g = window as unknown as { __seek: { input?: number; lat: number[] } }
    g.__seek = { lat: [] }
    const mark = (event: Event): void => {
      g.__seek.input = event.timeStamp
    }
    window.addEventListener('pointerdown', mark, true)
    window.addEventListener('keydown', mark, true)
    const el = document.querySelector('[data-testid="replay-progress"]')!
    new MutationObserver(() => {
      const input = g.__seek.input
      if (input === undefined) return
      g.__seek.input = undefined
      requestAnimationFrame(() => g.__seek.lat.push(performance.now() - input))
    }).observe(el, { attributes: true, attributeFilter: ['data-frame-ms'] })
  })
  const latencies = async (): Promise<number[]> =>
    w.evaluate(() => (window as unknown as { __seek: { lat: number[] } }).__seek.lat)

  const fractions = [0.9, 0.1, 0.55, 0.33, 0.77, 0.02, 0.98, 0.45, 0.66, 0.21]
  for (const [i, f] of fractions.entries()) {
    await clickAt(w, f * total, total)
    await expect.poll(async () => (await latencies()).length).toBe(i + 1)
    expect(Math.abs((await frameMs(w)) - f * total)).toBeLessThanOrEqual(total / 200)
    await w.waitForTimeout(250)
  }
  await scrubber(w).focus()
  for (let i = 0; i < 5; i++) {
    const before = await frameMs(w)
    await w.keyboard.press('ArrowRight')
    await expect.poll(async () => (await latencies()).length).toBe(fractions.length + i + 1)
    expect(await frameMs(w)).toBe(Math.min(total, before + 10_000))
    await w.waitForTimeout(250)
  }
  await expect(bar(w)).toHaveAttribute('data-playing', 'false')
  // The office shows the replayed session's agents at that point.
  expect((await scene(w)).characters.length).toBeGreaterThan(0)

  const lat = (await latencies()).sort((a, b) => a - b)
  const result = {
    seeks: lat.length,
    p50: lat[Math.floor(lat.length / 2)],
    max: lat.at(-1),
    all: lat.map((n) => Math.round(n * 10) / 10)
  }
  console.log('[replay US-004 seek perf] 2 h / 10k:', JSON.stringify(result))
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  writeFileSync(
    join(EVIDENCE_DIR, 'replay-US-004-seek-perf.json'),
    `${JSON.stringify(result, null, 2)}\n`
  )
  expect(lat.at(-1)!).toBeLessThanOrEqual(SEEK_BUDGET_MS)
})

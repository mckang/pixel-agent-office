// replay US-004 QA (independent of e2e/replay-seek.spec.ts), on the built app:
// - drag past the track's edges and release outside the window (pointer capture): 0 / the end;
// - fast repeated → presses accumulate; a seek during the end hold cancels it and stays paused;
// - playing: a seek into a capped (> 10 s) gap continues through it; → past the end ends normally;
// - paused: a seek to the very end keeps the replay paused (AC4) — QA-US004-M1, fixed in T3;
// - narrow windows (496 / 480) on a ≥ 1 h recording (long time text), with and without the live
//   banner: every bar control on screen; without the banner the scrubber is usable.
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { localDay } from '../src/main/replay/retention'
import {
  hookEvent,
  launchApp,
  makeUserDataDir,
  NO_BREAKS,
  openDrawer,
  postEvent,
  projectRoot,
  readToken,
  type LaunchedApp
} from './helpers'

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence')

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

function baseTime(): number {
  const d = new Date()
  d.setDate(d.getDate() - 1)
  d.setHours(10, 0, 0, 0)
  return d.getTime()
}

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

/** 2:00 with a 100 s gap (0:10 → 1:50) that plays as 10 s. */
const GAP = 'qa-seek-gap-0001'
const GAP_PROJECT = 'qa-seek-gap'
const GAP_TOTAL = 120_000
function gapSession(t0: number): Rec[] {
  const r = (s: number, k: string, extra: Partial<Rec> = {}): Rec => ({
    t: t0 + s * 1000,
    k,
    s: GAP,
    p: GAP_PROJECT,
    ...extra
  })
  return [
    r(0, 'SessionStart'),
    r(1, 'UserPromptSubmit'),
    r(5, 'PreToolUse', { tool: 'Read', u: 'u1' }),
    r(10, 'PostToolUse', { tool: 'Read', u: 'u1' }),
    r(110, 'PreToolUse', { tool: 'Bash', u: 'u2' }),
    r(111, 'Notification', { n: 'permission_prompt' }),
    r(115, 'PostToolUse', { tool: 'Bash', u: 'u2' }),
    r(118, 'Stop'),
    r(120, 'SessionEnd')
  ]
}

/** 1:59:59 long (the longest time text below 10 h), events every 5 min. */
const LONG = 'qa-seek-long-0001'
const LONG_PROJECT = 'qa-seek-long'
function longSession(t0: number): Rec[] {
  const out: Rec[] = [{ t: t0, k: 'SessionStart', s: LONG, p: LONG_PROJECT }]
  for (let m = 5; m < 120; m += 5) {
    out.push({
      t: t0 + m * 60_000,
      k: m % 10 ? 'UserPromptSubmit' : 'Stop',
      s: LONG,
      p: LONG_PROJECT
    })
  }
  out.push({ t: t0 + 7_199_000, k: 'SessionEnd', s: LONG, p: LONG_PROJECT })
  return out
}

const scrubber = (w: Page): ReturnType<Page['getByTestId']> => w.getByTestId('replay-progress')
const bar = (w: Page): ReturnType<Page['getByTestId']> => w.getByTestId('replay-bar')
const frameMs = async (w: Page): Promise<number> =>
  Number(await scrubber(w).getAttribute('data-frame-ms'))

async function track(w: Page): Promise<{ x: number; y: number; width: number; height: number }> {
  return (await w.locator('.replay-timeline-track').boundingBox())!
}

async function startReplay(w: Page, project: string): Promise<void> {
  await openDrawer(w)
  const row = w.getByTestId('history-row').filter({ hasText: project })
  await expect(row).toHaveCount(1, { timeout: 15_000 })
  await row.getByRole('button').click()
  await expect(bar(w)).toBeVisible()
  await expect(w.getByTestId('office-view')).toHaveAttribute('data-view', 'replay')
  const toggle = w.getByRole('button', { name: 'Toggle panels' })
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
}

async function pause(w: Page): Promise<void> {
  if ((await bar(w).getAttribute('data-playing')) === 'true') {
    await w.getByTestId('replay-play').click()
  }
  await expect(bar(w)).toHaveAttribute('data-playing', 'false')
}

let launched: LaunchedApp | undefined

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
})

async function launchWith(records: Rec[], project: string): Promise<Page> {
  const userDataDir = makeUserDataDir()
  seed(userDataDir, records)
  launched = await launchApp({ userDataDir, prefs: NO_BREAKS })
  const w = await launched.app.firstWindow()
  await expect(w.getByRole('status')).toContainText('listening')
  await w.setViewportSize({ width: 1100, height: 700 }).catch(() => undefined)
  await startReplay(w, project)
  return w
}

test('QA drag past both edges and release outside the window; fast →; seek in the end hold @serial', async () => {
  test.setTimeout(120_000)
  const w = await launchWith(gapSession(baseTime()), GAP_PROJECT)
  await pause(w)
  const width = await w.evaluate(() => document.documentElement.clientWidth)
  let box = await track(w)
  const y = box.y + box.height / 2

  // Press mid-track, drag left past the track and out of the window, release there → 0:00.
  await w.mouse.move(box.x + box.width / 2, y)
  await w.mouse.down()
  for (const x of [box.x + box.width / 4, box.x - 40, -30]) {
    await w.mouse.move(x, y, { steps: 4 })
    await w.waitForTimeout(40)
  }
  await w.mouse.up()
  await expect.poll(() => frameMs(w)).toBe(0)
  await expect(bar(w)).toHaveAttribute('data-playing', 'false')
  await expect(w.getByTestId('replay-time')).toHaveText('0:00 / 2:00')
  // The thumb is not stuck in a drag: a hover move does not seek.
  await w.mouse.move(box.x + box.width / 2, y)
  await w.waitForTimeout(300)
  expect(await frameMs(w)).toBe(0)

  // Press mid-track, drag right past the end and out of the window, then back in to 1:00
  // before releasing (only the release position counts, not the edge on the way).
  box = await track(w)
  await w.mouse.move(box.x + box.width / 2, y)
  await w.mouse.down()
  await w.mouse.move(width + 40, y, { steps: 5 })
  await w.waitForTimeout(150)
  expect(Number(await scrubber(w).getAttribute('aria-valuenow'))).toBe(120)
  await w.mouse.move(box.x + box.width / 2, y, { steps: 5 })
  await w.mouse.up()
  await expect.poll(async () => Math.abs((await frameMs(w)) - 60_000)).toBeLessThanOrEqual(1_000)
  await expect(bar(w)).toHaveAttribute('data-playing', 'false')
  await w.waitForTimeout(2_500)
  await expect(w.getByTestId('office-view')).toHaveAttribute('data-view', 'replay')

  // Fast repeated →: Home, then 7 presses without waiting → exactly 1:10.
  await scrubber(w).focus()
  await w.keyboard.press('Home')
  await expect.poll(() => frameMs(w)).toBe(0)
  for (let i = 0; i < 7; i++) await w.keyboard.press('ArrowRight')
  await expect.poll(() => frameMs(w)).toBe(70_000)
  await expect(w.getByTestId('replay-time')).toHaveText('1:10 / 2:00')
  // And fast ← back past the start clamps at 0.
  for (let i = 0; i < 9; i++) await w.keyboard.press('ArrowLeft')
  await expect.poll(() => frameMs(w)).toBe(0)

  // The end hold: play to the end via End while playing, then ← during the hold → stays paused.
  await w.getByTestId('replay-play').click()
  await expect(bar(w)).toHaveAttribute('data-playing', 'true')
  await scrubber(w).focus()
  await w.keyboard.press('End')
  await expect(bar(w)).toHaveAttribute('data-holding', 'true')
  await w.keyboard.press('ArrowLeft')
  await expect(bar(w)).toHaveAttribute('data-holding', 'false')
  await expect.poll(() => frameMs(w)).toBe(110_000)
  await w.waitForTimeout(2_800)
  await expect(w.getByTestId('office-view')).toHaveAttribute('data-view', 'replay')
  await expect(bar(w)).toHaveAttribute('data-playing', 'false')
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await w.screenshot({ path: join(EVIDENCE_DIR, 'replay-US-004-qa-after-hold.png') })
})

test('QA playing: a seek inside a capped gap continues through it; → past the end ends normally', async () => {
  test.setTimeout(120_000)
  const w = await launchWith(gapSession(baseTime()), GAP_PROJECT)
  await expect(bar(w)).toHaveAttribute('data-playing', 'true')
  const box = await track(w)
  // 0:30 is inside the 0:10 → 1:50 gap (it plays as 10 s: 1 s of playback ≈ 10 s of record).
  await w.mouse.click(box.x + (30_000 / GAP_TOTAL) * box.width, box.y + box.height / 2)
  await expect.poll(async () => Math.abs((await frameMs(w)) - 30_000)).toBeLessThanOrEqual(1_200)
  await expect(bar(w)).toHaveAttribute('data-playing', 'true')
  const at = await frameMs(w)
  // ~1.5 s real → ~15 s of record time inside the gap (linear), still playing.
  await w.waitForTimeout(1_500)
  const later = await frameMs(w)
  expect(later - at).toBeGreaterThan(8_000)
  expect(later - at).toBeLessThan(30_000)
  await expect(bar(w)).toHaveAttribute('data-playing', 'true')
  // → presses past the end while playing: the normal end (hold, then live).
  await scrubber(w).focus()
  for (let i = 0; i < 12; i++) await w.keyboard.press('ArrowRight')
  await expect(bar(w)).toHaveAttribute('data-holding', 'true')
  await expect(w.getByTestId('replay-time')).toHaveText('2:00 / 2:00')
  await expect(w.getByTestId('office-view')).toHaveAttribute('data-view', 'live')
})

test('QA-US004-M1: paused, a seek to the very end keeps the replay paused (AC4)', async () => {
  // QA-US004-M1 (fixed in T3): the end hold arms only when playback reaches the end, so a
  // paused user who drags / presses End / → to the end stays in the replay.
  test.setTimeout(60_000)
  const w = await launchWith(gapSession(baseTime()), GAP_PROJECT)
  await pause(w)
  await scrubber(w).focus()
  await w.keyboard.press('End')
  await expect.poll(() => frameMs(w)).toBe(GAP_TOTAL)
  await w.waitForTimeout(3_000)
  await expect(w.getByTestId('office-view')).toHaveAttribute('data-view', 'replay')
  await expect(bar(w)).toHaveAttribute('data-playing', 'false')
})

for (const width of [496, 480] as const) {
  for (const banner of [false, true]) {
    test(`QA narrow ${width}×320, 1:59:59 recording, live banner ${banner ? 'on' : 'off'}: bar fits; scrubber usable`, async () => {
      test.setTimeout(60_000)
      const userDataDir = makeUserDataDir()
      seed(userDataDir, longSession(baseTime()))
      launched = await launchApp({ userDataDir, prefs: NO_BREAKS })
      const w = await launched.app.firstWindow()
      await expect(w.getByRole('status')).toContainText('listening')
      await w.setViewportSize({ width, height: 320 })
      await expect.poll(() => w.evaluate(() => document.documentElement.clientWidth)).toBe(width)
      if (banner) {
        const token = readToken(launched.userDataDir)
        const live = { session_id: 'qa-seek-live', cwd: '/Users/someone/work/qa-seek-live' }
        for (const body of [
          hookEvent('PreToolUse', { ...live, tool_name: 'Bash', tool_use_id: 'tu-1' }),
          hookEvent('Notification', { ...live, notification_type: 'permission_prompt' })
        ]) {
          expect((await postEvent(launched.port, token, body)).status).toBe(202)
        }
      }
      await startReplay(w, LONG_PROJECT)
      await pause(w)
      // The longest elapsed text.
      await scrubber(w)
        .focus()
        .catch(() => undefined)
      await w.keyboard.press('ArrowLeft')
      await w.keyboard.press('ArrowRight')
      await w.keyboard.press('ArrowRight')
      // → from the start (at most 0:20) — then jump near the end with keys from the end.
      if (!banner) {
        await scrubber(w).focus()
        await w.keyboard.press('End')
        await w.keyboard.press('ArrowLeft')
        await expect.poll(() => frameMs(w)).toBe(7_189_000)
        await expect(w.getByTestId('replay-time')).toHaveText('1:59:49 / 1:59:59')
      } else {
        await expect(w.getByTestId('replay-live-banner')).toBeVisible()
        await expect(scrubber(w)).toBeHidden()
      }
      const barBox = (await bar(w).boundingBox())!
      const ids = [
        'replay-play',
        'replay-speed-1',
        'replay-speed-4',
        'replay-speed-16',
        'replay-time',
        'replay-exit',
        ...(banner ? ['replay-live-banner'] : ['replay-progress'])
      ]
      const cut: string[] = []
      for (const id of ids) {
        const box = (await w.getByTestId(id).boundingBox())!
        const inside =
          box.x >= barBox.x - 1 &&
          box.x + box.width <= Math.min(barBox.x + barBox.width, width) + 1 &&
          box.y >= barBox.y - 1 &&
          box.y + box.height <= Math.min(barBox.y + barBox.height, 320) + 1
        const hit = await w.evaluate(
          ([x, y, testId]) =>
            !!document
              .elementFromPoint(x as number, y as number)
              ?.closest(`[data-testid="${testId as string}"]`),
          [box.x + box.width / 2, box.y + box.height / 2, id] as const
        )
        if (!inside || !hit)
          cut.push(`${id} (${Math.round(box.x)}–${Math.round(box.x + box.width)})`)
      }
      // The time text is not clipped (its text fits its box).
      const timeClipped = await w
        .getByTestId('replay-time')
        .evaluate((el) => el.scrollWidth > el.clientWidth + 1)
      mkdirSync(EVIDENCE_DIR, { recursive: true })
      await w.screenshot({
        path: join(
          EVIDENCE_DIR,
          `replay-US-004-qa-narrow-${width}x320-${banner ? 'banner' : 'nobanner'}.png`
        )
      })
      expect(cut).toEqual([])
      expect(timeClipped).toBe(false)
      if (!banner) {
        // The scrubber keeps a usable width and a click on it seeks.
        const t = await track(w)
        expect(t.width).toBeGreaterThanOrEqual(40)
        await w.mouse.click(t.x + t.width * 0.25, t.y + t.height / 2)
        await expect
          .poll(async () => Math.abs((await frameMs(w)) - 7_199_000 * 0.25))
          .toBeLessThanOrEqual(7_199_000 / Math.max(1, t.width) + 1_000)
        await expect(bar(w)).toHaveAttribute('data-playing', 'false')
      }
      // Back to live works at this width.
      await w.getByTestId('replay-exit').click()
      await expect(bar(w)).toHaveCount(0)
    })
  }
}

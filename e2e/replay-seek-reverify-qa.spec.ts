// replay US-004 QA re-verify after fix round 1 (T3), on the built app:
// - paused: End / → / a drag held at the right edge > 2 s, released there: stays in replay, paused;
// - playing: a drag held at the right edge > 2 s does not exit; back into the track it keeps
//   playing; released at the edge → end hold → live;
// - seek latency under main's 100 ms coalescing: two seeks < 100 ms apart (input → frame);
// - play / pause arriving while a seek waits in main: the seek lands, the play decision holds;
// - m3 evidence: 480 / 496 px, 1:59:59 recording, live banner: short label fully shown, Back to live
//   fully visible.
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

/** Pointer / focus / frame log of the scrubber, printed when a test fails (flake diagnosis). */
let diagPage: Page | undefined
async function installDiag(w: Page): Promise<void> {
  diagPage = w
  await w.evaluate(() => {
    const log: string[] = []
    ;(window as unknown as { __qaDiag: string[] }).__qaDiag = log
    const t0 = performance.now()
    const at = (): number => Math.round(performance.now() - t0)
    const el = document.querySelector('[data-testid="replay-progress"]')!
    const bar = document.querySelector('[data-testid="replay-bar"]')!
    for (const type of [
      'pointerdown',
      'pointerup',
      'pointercancel',
      'lostpointercapture',
      'gotpointercapture'
    ]) {
      el.addEventListener(type, (e) => log.push(`${at()} ${type} x=${(e as PointerEvent).clientX}`))
    }
    for (const type of ['blur', 'focus']) {
      window.addEventListener(type, () => log.push(`${at()} window-${type}`))
    }
    document.addEventListener('visibilitychange', () =>
      log.push(`${at()} visibility ${document.visibilityState}`)
    )
    new MutationObserver(() =>
      log.push(
        `${at()} frame=${el.getAttribute('data-frame-ms')} now=${el.getAttribute('aria-valuenow')} playing=${bar.getAttribute('data-playing')} holding=${bar.getAttribute('data-holding')}`
      )
    ).observe(el, { attributes: true, attributeFilter: ['data-frame-ms', 'aria-valuenow'] })
    new MutationObserver(() =>
      log.push(
        `${at()} bar playing=${bar.getAttribute('data-playing')} holding=${bar.getAttribute('data-holding')}`
      )
    ).observe(bar, { attributes: true, attributeFilter: ['data-playing', 'data-holding'] })
  })
}

test.afterEach(async () => {
  if (diagPage && test.info().status !== test.info().expectedStatus) {
    const log = await diagPage
      .evaluate(() => (window as unknown as { __qaDiag?: string[] }).__qaDiag ?? [])
      .catch(() => ['(window gone)'])
    console.log(`QA-DIAG ${test.info().title}\n${log.join('\n')}`)
  }
  diagPage = undefined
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

const view = (w: Page): ReturnType<Page['getByTestId']> => w.getByTestId('office-view')

/** Holds the pointer at the right edge of the window for `ms`, mid-drag. */
async function dragToRightEdge(w: Page, fromFraction: number): Promise<{ y: number }> {
  const box = await track(w)
  const y = box.y + box.height / 2
  const width = await w.evaluate(() => document.documentElement.clientWidth)
  await w.mouse.move(box.x + box.width * fromFraction, y)
  await w.mouse.down()
  await w.mouse.move(width - 2, y, { steps: 5 })
  return { y }
}

test('QA-T3 paused: End, → and a drag held at the right edge > 2 s stay in replay, paused @serial', async () => {
  test.setTimeout(90_000)
  const w = await launchWith(gapSession(baseTime()), GAP_PROJECT)
  await installDiag(w)
  await pause(w)
  // → presses past the end while paused.
  await scrubber(w).focus()
  for (let i = 0; i < 14; i++) await w.keyboard.press('ArrowRight')
  await expect.poll(() => frameMs(w)).toBe(GAP_TOTAL)
  await w.waitForTimeout(2_800)
  await expect(view(w)).toHaveAttribute('data-view', 'replay')
  await expect(bar(w)).toHaveAttribute('data-holding', 'false')
  await expect(bar(w)).toHaveAttribute('data-playing', 'false')

  // Back to the start, then a paused drag held at the right edge for 2.8 s, released there.
  await w.keyboard.press('Home')
  await expect.poll(() => frameMs(w)).toBe(0)
  await dragToRightEdge(w, 0.3)
  await expect.poll(() => frameMs(w)).toBe(GAP_TOTAL)
  await w.waitForTimeout(2_800)
  await expect(view(w)).toHaveAttribute('data-view', 'replay')
  await expect(bar(w)).toHaveAttribute('data-holding', 'false')
  await w.mouse.up()
  await w.waitForTimeout(2_800)
  await expect(view(w)).toHaveAttribute('data-view', 'replay')
  await expect(bar(w)).toHaveAttribute('data-playing', 'false')
  await expect(w.getByTestId('replay-time')).toHaveText('2:00 / 2:00')
  // Play from the end restarts from the start (US-003 rule unchanged).
  await w.getByTestId('replay-play').click()
  await expect(bar(w)).toHaveAttribute('data-playing', 'true')
  await expect.poll(() => frameMs(w)).toBeLessThan(30_000)
})

test('QA-T3 playing: a drag held at the right edge does not exit; back in plays on; released at the edge → hold → live @serial', async () => {
  test.setTimeout(90_000)
  const w = await launchWith(gapSession(baseTime()), GAP_PROJECT)
  await installDiag(w)
  await expect(bar(w)).toHaveAttribute('data-playing', 'true')
  const { y } = await dragToRightEdge(w, 0.05)
  await expect.poll(() => frameMs(w)).toBe(GAP_TOTAL)
  await w.waitForTimeout(2_800)
  await expect(view(w)).toHaveAttribute('data-view', 'replay')
  await expect(bar(w)).toHaveAttribute('data-holding', 'false')
  // Back into the track at ~0:05 (before the gap, 1 s of playback = 1 s of record) and hold still.
  const box = await track(w)
  await w.mouse.move(box.x + box.width * (5_000 / GAP_TOTAL), y, { steps: 5 })
  await expect.poll(async () => Math.abs((await frameMs(w)) - 5_000)).toBeLessThanOrEqual(1_500)
  await expect(bar(w)).toHaveAttribute('data-playing', 'true')
  await w.mouse.up()
  const at = await frameMs(w)
  await w.waitForTimeout(1_500)
  expect(await frameMs(w)).toBeGreaterThan(at + 500)
  await expect(bar(w)).toHaveAttribute('data-playing', 'true')
  await expect(view(w)).toHaveAttribute('data-view', 'replay')

  // A new drag from playing, released at the right edge: a normal end (hold, then live).
  await dragToRightEdge(w, 0.2)
  await expect.poll(() => frameMs(w)).toBe(GAP_TOTAL)
  await w.mouse.up()
  await expect(bar(w)).toHaveAttribute('data-holding', 'true')
  await expect(view(w)).toHaveAttribute('data-view', 'live', { timeout: 5_000 })
})

test('QA-T3 End while playing, then ← during the hold: stays paused in replay', async () => {
  test.setTimeout(60_000)
  const w = await launchWith(gapSession(baseTime()), GAP_PROJECT)
  await expect(bar(w)).toHaveAttribute('data-playing', 'true')
  await scrubber(w).focus()
  await w.keyboard.press('End')
  await expect(bar(w)).toHaveAttribute('data-holding', 'true')
  await w.keyboard.press('ArrowLeft')
  await expect.poll(() => frameMs(w)).toBe(110_000)
  await w.waitForTimeout(3_000)
  await expect(view(w)).toHaveAttribute('data-view', 'replay')
  await expect(bar(w)).toHaveAttribute('data-playing', 'false')
  expect(await frameMs(w)).toBe(110_000)
})

/** In the page: dispatches the inputs, resolves with ms from the last input to the frame at `target`. */
async function timeInputs(
  w: Page,
  inputs: { kind: 'key' | 'click'; key?: string; x?: number; y?: number; afterMs: number }[],
  target: number
): Promise<number> {
  return w.evaluate(
    ([inputs, target]) =>
      new Promise<number>((resolve, reject) => {
        const el = document.querySelector('[data-testid="replay-progress"]') as HTMLElement
        let last = 0
        const done = (): boolean => {
          if (Number(el.getAttribute('data-frame-ms')) !== target || last === 0) return false
          const t = performance.now() - last
          requestAnimationFrame(() => resolve(t))
          return true
        }
        const obs = new MutationObserver(() => {
          if (done()) obs.disconnect()
        })
        obs.observe(el, { attributes: true, attributeFilter: ['data-frame-ms'] })
        setTimeout(() => {
          obs.disconnect()
          reject(new Error(`no frame at ${target}; at ${el.getAttribute('data-frame-ms')}`))
        }, 3_000)
        let at = 0
        for (const input of inputs) {
          at += input.afterMs
          setTimeout(() => {
            if (input.kind === 'key') {
              window.dispatchEvent(new KeyboardEvent('keydown', { key: input.key!, bubbles: true }))
            } else {
              const opts = {
                bubbles: true,
                clientX: input.x!,
                clientY: input.y!,
                button: 0,
                pointerId: 1,
                isPrimary: true
              }
              el.dispatchEvent(new PointerEvent('pointerdown', opts))
              el.dispatchEvent(new PointerEvent('pointerup', opts))
            }
            last = performance.now()
          }, at)
        }
      }),
    [inputs, target] as const
  )
}

test('QA-T3 seek latency under coalescing: two seeks < 100 ms apart; play/pause while a seek waits', async () => {
  test.setTimeout(90_000)
  const w = await launchWith(gapSession(baseTime()), GAP_PROJECT)
  await pause(w)
  await scrubber(w).focus()
  const timings: Record<string, number[]> = {}
  const record = (k: string, v: number): void => {
    ;(timings[k] ??= []).push(v)
  }
  for (const gap of [10, 40, 90]) {
    for (let rep = 0; rep < 3; rep++) {
      await w.keyboard.press('Home')
      await expect.poll(() => frameMs(w)).toBe(0)
      await w.waitForTimeout(250)
      // Two → presses `gap` ms apart → 0:20, timed from the second.
      record(
        `key+key ${gap}ms`,
        await timeInputs(
          w,
          [
            { kind: 'key', key: 'ArrowRight', afterMs: 0 },
            { kind: 'key', key: 'ArrowRight', afterMs: gap }
          ],
          20_000
        )
      )
    }
  }
  // A key then a click (final, sent at once by the renderer, waits in main) `gap` ms apart.
  const box = await track(w)
  const y = box.y + box.height / 2
  const x = box.x + box.width * 0.75 // ~1:30
  // Where a click at x lands (the model's rounding), measured once.
  await w.mouse.click(x, y)
  await expect.poll(async () => Math.abs((await frameMs(w)) - 90_000)).toBeLessThanOrEqual(1_000)
  const clickTarget = await frameMs(w)
  for (const gap of [10, 40, 90]) {
    for (let rep = 0; rep < 3; rep++) {
      await w.keyboard.press('Home')
      await expect.poll(() => frameMs(w)).toBe(0)
      await w.waitForTimeout(250)
      const ms = await timeInputs(
        w,
        [
          { kind: 'key', key: 'ArrowRight', afterMs: 0 },
          { kind: 'click', x, y, afterMs: gap }
        ],
        clickTarget
      )
      record(`key+click ${gap}ms`, ms)
    }
  }
  console.log('QA-T3 seek timings (ms)', JSON.stringify(timings))
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  writeFileSync(
    join(EVIDENCE_DIR, 'replay-US-004-T3-seek-coalescing.json'),
    JSON.stringify(timings, null, 2)
  )
  for (const [k, list] of Object.entries(timings)) {
    for (const v of list) {
      expect(v, k).toBeGreaterThanOrEqual(0)
      expect(v, k).toBeLessThan(200)
    }
  }

  // Clicks while playing (playback frames pushed every 100 ms; the seek frame is coalesced with
  // them): input → first frame within 1 s of the target → next rAF.
  await w.getByTestId('replay-play').click()
  await expect(bar(w)).toHaveAttribute('data-playing', 'true')
  const playing: number[] = []
  for (const [i, f] of [0.05, 0.6, 0.02, 0.85, 0.04, 0.3, 0.07, 0.95, 0.01, 0.5].entries()) {
    if ((await bar(w).getAttribute('data-playing')) !== 'true') {
      await w.getByTestId('replay-play').click()
      await expect(bar(w)).toHaveAttribute('data-playing', 'true')
    }
    await w.waitForTimeout(130 + i * 17)
    const cx = box.x + box.width * f
    playing.push(
      await w.evaluate(
        ([x, y, target]) =>
          new Promise<number>((resolve, reject) => {
            const el = document.querySelector('[data-testid="replay-progress"]') as HTMLElement
            let start = 0
            const obs = new MutationObserver(() => {
              if (Math.abs(Number(el.getAttribute('data-frame-ms')) - target) > 1_500) return
              obs.disconnect()
              const t = performance.now() - start
              requestAnimationFrame(() => resolve(t))
            })
            obs.observe(el, { attributes: true, attributeFilter: ['data-frame-ms'] })
            setTimeout(() => {
              obs.disconnect()
              reject(new Error(`no frame near ${target}`))
            }, 3_000)
            const opts = { bubbles: true, clientX: x, clientY: y, button: 0, pointerId: 1 }
            start = performance.now()
            el.dispatchEvent(new PointerEvent('pointerdown', opts))
            el.dispatchEvent(new PointerEvent('pointerup', opts))
          }),
        [cx, y, f * GAP_TOTAL] as const
      )
    )
  }
  timings['click while playing'] = playing
  console.log('QA-T3 click-while-playing (ms)', JSON.stringify(playing))
  writeFileSync(
    join(EVIDENCE_DIR, 'replay-US-004-T3-seek-coalescing.json'),
    JSON.stringify(timings, null, 2)
  )
  for (const v of playing) expect(v).toBeLessThan(200)
  await pause(w)

  // Pause arriving while a seek waits in main: playing, → then a click 20 ms later (the click's
  // seek waits ~80 ms in main), then pause at once → paused at the click's position.
  await w.getByTestId('replay-play').click()
  await expect(bar(w)).toHaveAttribute('data-playing', 'true')
  await w.keyboard.press('Home')
  await w.waitForTimeout(300)
  const clickX = box.x + box.width * 0.5
  await w.evaluate(
    ([x, y]) => {
      const el = document.querySelector('[data-testid="replay-progress"]') as HTMLElement
      const play = document.querySelector('[data-testid="replay-play"]') as HTMLButtonElement
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
      setTimeout(() => {
        const opts = { bubbles: true, clientX: x, clientY: y, button: 0, pointerId: 1 }
        el.dispatchEvent(new PointerEvent('pointerdown', opts))
        el.dispatchEvent(new PointerEvent('pointerup', opts))
        play.click() // pause
      }, 20)
    },
    [clickX, y] as const
  )
  await expect(bar(w)).toHaveAttribute('data-playing', 'false')
  await expect.poll(async () => Math.abs((await frameMs(w)) - 60_000)).toBeLessThanOrEqual(1_000)
  const pausedAt = await frameMs(w)
  await w.waitForTimeout(1_000)
  expect(await frameMs(w)).toBe(pausedAt)
  await expect(bar(w)).toHaveAttribute('data-playing', 'false')

  // Play arriving while a seek waits: paused, → then a click 20 ms later, then play at once →
  // playing on from the click's position (0:30 here, before the gap).
  const clickX2 = box.x + box.width * 0.25
  await w.evaluate(
    ([x, y]) => {
      const el = document.querySelector('[data-testid="replay-progress"]') as HTMLElement
      const play = document.querySelector('[data-testid="replay-play"]') as HTMLButtonElement
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
      setTimeout(() => {
        const opts = { bubbles: true, clientX: x, clientY: y, button: 0, pointerId: 1 }
        el.dispatchEvent(new PointerEvent('pointerdown', opts))
        el.dispatchEvent(new PointerEvent('pointerup', opts))
        play.click() // play
      }, 20)
    },
    [clickX2, y] as const
  )
  await expect(bar(w)).toHaveAttribute('data-playing', 'true')
  await expect.poll(async () => Math.abs((await frameMs(w)) - 30_000)).toBeLessThanOrEqual(3_000)
  const from = await frameMs(w)
  await w.waitForTimeout(1_200)
  expect(await frameMs(w)).toBeGreaterThan(from)
  await expect(bar(w)).toHaveAttribute('data-playing', 'true')
})

for (const width of [480, 496] as const) {
  test(`QA-T3 m3 ${width}×320, 1:59:59 recording, live banner: banner readable, Back to live visible`, async () => {
    test.setTimeout(60_000)
    const userDataDir = makeUserDataDir()
    seed(userDataDir, longSession(baseTime()))
    launched = await launchApp({ userDataDir, prefs: NO_BREAKS })
    const w = await launched.app.firstWindow()
    await expect(w.getByRole('status')).toContainText('listening')
    await w.setViewportSize({ width, height: 320 })
    await expect.poll(() => w.evaluate(() => document.documentElement.clientWidth)).toBe(width)
    const token = readToken(launched.userDataDir)
    const live = { session_id: 'qa-t3-live', cwd: '/Users/someone/work/qa-t3-live' }
    for (const body of [
      hookEvent('PreToolUse', { ...live, tool_name: 'Bash', tool_use_id: 'tu-1' }),
      hookEvent('Notification', { ...live, notification_type: 'permission_prompt' })
    ]) {
      expect((await postEvent(launched.port, token, body)).status).toBe(202)
    }
    await startReplay(w, LONG_PROJECT)
    await pause(w)
    const banner = w.getByTestId('replay-live-banner')
    await expect(banner).toBeVisible()
    await expect(scrubber(w)).toBeHidden()
    mkdirSync(EVIDENCE_DIR, { recursive: true })
    await w.screenshot({
      path: join(EVIDENCE_DIR, `replay-INT-1-narrow-${width}-banner.png`)
    })
    const fit = await banner.evaluate((el) => ({
      text: el.textContent,
      label: el.getAttribute('aria-label'),
      title: el.getAttribute('title'),
      scroll: el.scrollWidth,
      client: el.clientWidth,
      floor: parseFloat(getComputedStyle(el).minWidth)
    }))
    const timeMin = await w
      .getByTestId('replay-time')
      .evaluate((el) => getComputedStyle(el).minWidth)
    console.log(`QA-T3 m3 ${width}: banner`, JSON.stringify({ ...fit, timeMin }))
    const exitBox = (await w.getByTestId('replay-exit').boundingBox())!
    const barBox = (await bar(w).boundingBox())!
    expect(exitBox.x).toBeGreaterThanOrEqual(barBox.x - 1)
    expect(exitBox.x + exitBox.width).toBeLessThanOrEqual(
      Math.min(width, barBox.x + barBox.width) + 1
    )
    const exitClipped = await w
      .getByTestId('replay-exit')
      .evaluate((el) => el.scrollWidth > el.clientWidth + 1)
    expect(exitClipped).toBe(false)
    // m3 fix: no reserved time width while the scrubber is hidden. INT-1: below 680 px the banner
    // shows the short label "Live: approval", fully (not ellipsized); the full text stays its
    // accessible name and title.
    expect(timeMin).toBe('0px')
    expect(fit.text).toBe('Live: approval')
    expect(fit.scroll).toBeLessThanOrEqual(fit.client)
    expect(fit.label).toBe('Live: approval waiting')
    expect(fit.title).toBe('Live: approval waiting')
    await banner.click()
    await expect(bar(w)).toHaveCount(0)
  })
}

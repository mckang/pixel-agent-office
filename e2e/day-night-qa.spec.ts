// QA (office-life US-005, story QA): day/night edges the T2 spec leaves open.
// - The E2E noon default (`PIXEL_OFFICE_LOCAL_TIME=720` in appEnv) must not hide the real-clock
//   path: with the env empty or invalid, the preload exposes no `localTime`, the override is null
//   and the lighting follows the machine's local time (`lightingAt(now)`).
// - Reduce motion has no effect on day/night (only on ambient life).
// - The `pixelOfficeSetLocalTime` probe ignores non-numbers / non-finite values and wraps
//   out-of-range minutes into the day.
import { expect, test, type Locator, type Page } from '@playwright/test'
import { lightingAt, localMinutesOf } from '../src/renderer/engine/lighting'
import type { SceneSummary } from '../src/renderer/engine/scene'
import { launchApp, NO_BREAKS } from './helpers'
import type { LaunchedApp } from './helpers'

let launched: LaunchedApp | undefined
const errors: string[] = []

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
  expect(errors).toEqual([])
})

const canvas = (window: Page): Locator => window.getByTestId('office-canvas')

async function start(env: Record<string, string>): Promise<Page> {
  errors.length = 0
  launched = await launchApp({ env, prefs: NO_BREAKS })
  const window = await launched.app.firstWindow()
  window.on('pageerror', (error) => errors.push(String(error)))
  window.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await expect(canvas(window)).toHaveAttribute('data-loop', /.+/, { timeout: 15_000 })
  await window.emulateMedia({ reducedMotion: 'no-preference' })
  await expect.poll(async () => (await scene(window)).ambient.prefsKnown).toBe(true)
  return window
}

function scene(window: Page): Promise<SceneSummary> {
  return canvas(window).evaluate(
    (el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene
  )
}

const apiKeys = (window: Page): Promise<string[]> =>
  window.evaluate(() => Object.keys((window as unknown as { pixelOffice: object }).pixelOffice))

async function setLocalTime(window: Page, minutes: unknown): Promise<void> {
  await canvas(window).evaluate((el, m) => {
    ;(el as unknown as { pixelOfficeSetLocalTime: (m: unknown) => void }).pixelOfficeSetLocalTime(m)
  }, minutes)
}

/** The lighting the machine's clock gives now (either side of a minute boundary is accepted). */
function realClockLightings(): { phase: string; level: number }[] {
  const now = Date.now()
  return [now - 2_000, now, now + 2_000].map((t) => {
    const l = lightingAt(localMinutesOf(new Date(t)))
    return { phase: l.phase, level: l.level }
  })
}

for (const raw of ['', '1440', '12:00', '-5']) {
  test(`QA real clock: PIXEL_OFFICE_LOCAL_TIME=${JSON.stringify(raw)} → no localTime key, override null, lighting = local time`, async () => {
    const window = await start({ PIXEL_OFFICE_LOCAL_TIME: raw })
    const keys = await apiKeys(window)
    expect(keys).toContain('sceneProbe')
    expect(keys).not.toContain('localTime')
    await expect
      .poll(async () => {
        const lit = (await scene(window)).lighting
        const ok = realClockLightings().some((l) => l.phase === lit.phase && l.level === lit.level)
        return { override: lit.localTimeOverride, matchesClock: ok }
      })
      .toEqual({ override: null, matchesClock: true })
  })
}

test('QA Reduce motion leaves day/night alone; the probe ignores bad input and wraps minutes', async () => {
  const window = await start({ PIXEL_OFFICE_LOCAL_TIME: '1320' })
  await expect
    .poll(async () => (await scene(window)).lighting)
    .toEqual({ phase: 'night', level: 31, localTimeOverride: 1320 })

  // Reduce motion on: life off, day/night still night.
  await window.emulateMedia({ reducedMotion: 'reduce' })
  await expect.poll(async () => (await scene(window)).ambient.reducedMotion).toBe(true)
  let s = await scene(window)
  expect(s.ambient.dayNight).toBe(true)
  expect(s.lighting).toEqual({ phase: 'night', level: 31, localTimeOverride: 1320 })
  // A level change still applies with Reduce motion on.
  await setLocalTime(window, 18 * 60)
  await expect
    .poll(async () => (await scene(window)).lighting)
    .toEqual({
      phase: 'dusk',
      level: lightingAt(18 * 60).level,
      localTimeOverride: 18 * 60
    })
  await window.emulateMedia({ reducedMotion: 'no-preference' })
  await expect.poll(async () => (await scene(window)).ambient.reducedMotion).toBe(false)
  s = await scene(window)
  expect(s.lighting.phase).toBe('dusk')

  // Bad probe input is ignored (override and lighting unchanged).
  for (const bad of ['600', Number.NaN, Number.POSITIVE_INFINITY, undefined, {}, true]) {
    await setLocalTime(window, bad)
  }
  expect((await scene(window)).lighting).toEqual({
    phase: 'dusk',
    level: lightingAt(18 * 60).level,
    localTimeOverride: 18 * 60
  })
  // Out-of-range minutes wrap into the day: 1500 → 01:00 (night), −360 → 18:00 (dusk),
  // 12.9 → 00:12 (whole minute).
  await setLocalTime(window, 1500)
  await expect
    .poll(async () => (await scene(window)).lighting)
    .toEqual({ phase: 'night', level: 31, localTimeOverride: 60 })
  await setLocalTime(window, -360)
  await expect.poll(async () => (await scene(window)).lighting.localTimeOverride).toBe(18 * 60)
  await setLocalTime(window, 12.9)
  await expect.poll(async () => (await scene(window)).lighting.localTimeOverride).toBe(12)
})

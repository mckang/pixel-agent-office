// office-life US-007: Ambient life / Day/night / Sound settings. Tray and app menu toggles,
// persisted across a relaunch, applied by the renderer within 1 s without a reload, and macOS
// Reduce motion (emulated with `prefers-reduced-motion`) turning ambient life off live. The
// effective values are read from the gated scene summary (`ambient`); the tray and app menu
// through the main-process test hooks / Electron's Menu API (same gate).
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import type { SceneSummary } from '../src/renderer/engine/scene'
import type { TrayProbe } from '../src/main/trayView'
import {
  freePort,
  launchApp,
  listeningStatus,
  makeUserDataDir,
  socketPathOf,
  type LaunchedApp
} from './helpers'

const apps: LaunchedApp[] = []
const dirs: string[] = []

test.afterEach(async () => {
  for (const launched of apps.splice(0)) {
    await Promise.race([
      launched.app.close().catch(() => undefined),
      new Promise((done) => setTimeout(done, 10_000))
    ])
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function start(
  userDataDir: string
): Promise<{ launched: LaunchedApp; app: ElectronApplication; window: Page }> {
  if (!dirs.includes(userDataDir)) dirs.push(userDataDir)
  const launched = await launchApp({ userDataDir, port: await freePort() })
  apps.push(launched)
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(userDataDir))
  )
  // The test machine's own Reduce motion setting must not decide the outcome.
  await window.emulateMedia({ reducedMotion: 'no-preference' })
  return { launched, app: launched.app, window }
}

async function stop(launched: LaunchedApp): Promise<void> {
  await launched.app.close()
  apps.splice(apps.indexOf(launched), 1)
}

type Ambient = SceneSummary['ambient']

function ambient(window: Page): Promise<Ambient> {
  return window
    .getByTestId('office-canvas')
    .evaluate(
      (el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene.ambient
    )
}

function tray(app: ElectronApplication): Promise<TrayProbe | undefined> {
  return app.evaluate(() =>
    (
      globalThis as unknown as { __pixelOfficeTest?: { tray: () => TrayProbe | undefined } }
    ).__pixelOfficeTest?.tray()
  )
}

function clickTray(app: ElectronApplication, label: string): Promise<boolean> {
  return app.evaluate(
    (_electron, text) =>
      (
        globalThis as unknown as { __pixelOfficeTest: { clickTrayItem: (l: string) => boolean } }
      ).__pixelOfficeTest.clickTrayItem(text),
    label
  )
}

/** macOS Reduce motion as main reads it (decides the Ambient life label). */
function osReducedMotion(app: ElectronApplication): Promise<boolean> {
  return app.evaluate(
    ({ systemPreferences }) => systemPreferences.getAnimationSettings().prefersReducedMotion
  )
}

interface MenuEntry {
  label: string
  checked: boolean
  type: string
}

/** The app menu's View items with these ids (missing ids are left out). */
function appMenuItems(app: ElectronApplication, ids: string[]): Promise<Record<string, MenuEntry>> {
  return app.evaluate(({ Menu }, wanted) => {
    const menu = Menu.getApplicationMenu()
    const out: Record<string, MenuEntry> = {}
    for (const id of wanted) {
      const item = menu?.getMenuItemById(id)
      if (item) out[id] = { label: item.label, checked: item.checked, type: item.type }
    }
    return out
  }, ids)
}

function clickAppMenu(app: ElectronApplication, id: string): Promise<boolean> {
  return app.evaluate(({ Menu }, wanted) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById(wanted)
    if (!item) return false
    item.click()
    return true
  }, id)
}

/** The Office section of the tray menu: checkbox items between the header and the next rule. */
function officeSection(probe: TrayProbe | undefined): TrayProbe['items'] {
  if (!probe) return []
  const at = probe.labels.indexOf('Office')
  if (at < 0) return []
  const end = probe.labels.indexOf('---', at)
  const labels = probe.labels.slice(at + 1, end)
  return probe.items.filter((item) => labels.includes(item.label))
}

const MENU_IDS = ['ambient-life', 'day-night', 'sound']

test('AC1/AC2: toggles with defaults; a change reaches the renderer within 1 s, follows in both menus and survives a relaunch', async () => {
  test.setTimeout(90_000)
  const userDataDir = makeUserDataDir()
  const first = await start(userDataDir)
  const { app, window } = first
  const lifeLabel = (await osReducedMotion(app))
    ? 'Ambient life (paused: Reduce motion)'
    : 'Ambient life'
  const appLifeLabel = lifeLabel.replace('Ambient life', 'Ambient Life')

  // AC1: tray Office section — Ambient life and Day/night on; Sound hidden until US-008.
  await expect
    .poll(async () => officeSection(await tray(app)))
    .toEqual([
      { label: lifeLabel, enabled: true, checked: true },
      { label: 'Day/night', enabled: true, checked: true },
      // replay US-005: Record sessions (default on) and Delete all recordings… follow.
      { label: 'Record sessions', enabled: true, checked: true },
      { label: 'Delete all recordings…', enabled: true }
    ])
  expect((await tray(app))!.labels).not.toContain('Sound')
  expect((await tray(app))!.items.find((i) => i.label === 'Office')).toEqual({
    label: 'Office',
    enabled: false
  })
  // App menu (View): the same toggles, no Sound.
  expect(await appMenuItems(app, MENU_IDS)).toEqual({
    'ambient-life': { label: appLifeLabel, checked: true, type: 'checkbox' },
    'day-night': { label: 'Day/Night', checked: true, type: 'checkbox' }
  })
  // The renderer has the defaults (sound off).
  await expect
    .poll(() => ambient(window))
    .toEqual({ life: true, dayNight: true, sound: false, reducedMotion: false, prefsKnown: true })

  // AC2: tray toggle → renderer within 1 s, no reload.
  await window.evaluate(() => {
    ;(window as unknown as { __noReload: boolean }).__noReload = true
  })
  expect(await clickTray(app, lifeLabel)).toBe(true)
  await expect.poll(() => ambient(window), { timeout: 1_000 }).toMatchObject({ life: false })
  // App menu toggle → renderer within 1 s; the tray follows.
  expect(await clickAppMenu(app, 'day-night')).toBe(true)
  await expect.poll(() => ambient(window), { timeout: 1_000 }).toMatchObject({ dayNight: false })
  await expect
    .poll(async () => officeSection(await tray(app)))
    .toEqual([
      { label: lifeLabel, enabled: true, checked: false },
      { label: 'Day/night', enabled: true, checked: false },
      // replay US-005: Record sessions (default on) and Delete all recordings… follow.
      { label: 'Record sessions', enabled: true, checked: true },
      { label: 'Delete all recordings…', enabled: true }
    ])
  expect(await appMenuItems(app, MENU_IDS)).toEqual({
    'ambient-life': { label: appLifeLabel, checked: false, type: 'checkbox' },
    'day-night': { label: 'Day/Night', checked: false, type: 'checkbox' }
  })
  expect(
    await window.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload)
  ).toBe(true)
  // Sound is set through the prefs IPC (no menu item yet) and reaches the renderer too.
  await window.evaluate(() =>
    (
      window as unknown as {
        pixelOffice: { setPref: (k: string, v: boolean) => Promise<unknown> }
      }
    ).pixelOffice.setPref('sound', true)
  )
  await expect.poll(() => ambient(window), { timeout: 1_000 }).toMatchObject({ sound: true })

  const file = join(userDataDir, 'preferences.json')
  expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
    ambientLife: false,
    dayNight: false,
    sound: true,
    hideTargets: false
  })

  // Relaunch: the choices are kept everywhere.
  await stop(first.launched)
  const again = await start(userDataDir)
  await expect
    .poll(() => ambient(again.window))
    .toEqual({ life: false, dayNight: false, sound: true, reducedMotion: false, prefsKnown: true })
  await expect
    .poll(async () => officeSection(await tray(again.app)))
    .toEqual([
      { label: lifeLabel, enabled: true, checked: false },
      { label: 'Day/night', enabled: true, checked: false },
      // replay US-005: Record sessions (default on) and Delete all recordings… follow.
      { label: 'Record sessions', enabled: true, checked: true },
      { label: 'Delete all recordings…', enabled: true }
    ])
  expect(await appMenuItems(again.app, MENU_IDS)).toMatchObject({
    'ambient-life': { checked: false },
    'day-night': { checked: false }
  })
  // And back on from the tray.
  expect(await clickTray(again.app, lifeLabel)).toBe(true)
  await expect.poll(() => ambient(again.window), { timeout: 1_000 }).toMatchObject({ life: true })
  await expect
    .poll(async () => (await appMenuItems(again.app, MENU_IDS))['ambient-life']?.checked)
    .toBe(true)
})

test('AC3: Reduce motion turns ambient life off live and back on; the preference is untouched', async () => {
  const { app, window } = await start(makeUserDataDir())
  await expect
    .poll(() => ambient(window))
    .toEqual({ life: true, dayNight: true, sound: false, reducedMotion: false, prefsKnown: true })

  await window.emulateMedia({ reducedMotion: 'reduce' })
  await expect
    .poll(() => ambient(window), { timeout: 1_000 })
    .toEqual({ life: false, dayNight: true, sound: false, reducedMotion: true, prefsKnown: true })
  // The preference stays on (only the effective value changes).
  const prefs = await window.evaluate(() =>
    (
      window as unknown as { pixelOffice: { getPrefs: () => Promise<Record<string, boolean>> } }
    ).pixelOffice.getPrefs()
  )
  expect(prefs['ambientLife']).toBe(true)

  await window.emulateMedia({ reducedMotion: 'no-preference' })
  await expect
    .poll(() => ambient(window), { timeout: 1_000 })
    .toEqual({ life: true, dayNight: true, sound: false, reducedMotion: false, prefsKnown: true })

  // With Ambient life off, Reduce motion keeps it off either way.
  expect(await clickAppMenu(app, 'ambient-life')).toBe(true)
  await expect.poll(() => ambient(window), { timeout: 1_000 }).toMatchObject({ life: false })
  await window.emulateMedia({ reducedMotion: 'reduce' })
  await expect
    .poll(() => ambient(window), { timeout: 1_000 })
    .toMatchObject({ life: false, reducedMotion: true })
})

// office-life US-007 QA: AC4 at the app level. A preferences.json with invalid values for the
// new keys, a refused (corrupt) file, and invalid new keys next to an invalid hideTargets: the
// tray, the app menu and the renderer show Ambient life / Day/night on and Sound off; other
// prefs are kept; hideTargets stays fail-closed; one warning naming keys only. Also: Sound is
// never offered in either menu even when stored on. None of this needs characters on screen.
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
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

async function startWith(
  content: string
): Promise<{ app: ElectronApplication; window: Page; userDataDir: string }> {
  const userDataDir = makeUserDataDir()
  dirs.push(userDataDir)
  writeFileSync(join(userDataDir, 'preferences.json'), content, { mode: 0o600 })
  const launched = await launchApp({ userDataDir, port: await freePort() })
  apps.push(launched)
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(userDataDir))
  )
  await window.emulateMedia({ reducedMotion: 'no-preference' })
  return { app: launched.app, window, userDataDir }
}

function ambient(window: Page): Promise<SceneSummary['ambient']> {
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

async function trayChecked(app: ElectronApplication, prefix: string): Promise<boolean | undefined> {
  const probe = await tray(app)
  return probe?.items.find((i) => i.label.startsWith(prefix))?.checked
}

/** Every app-menu item label/id, recursively. */
function appMenuStrings(app: ElectronApplication): Promise<string[]> {
  return app.evaluate(({ Menu }) => {
    const out: string[] = []
    const walk = (menu: Electron.Menu | null | undefined): void => {
      for (const item of menu?.items ?? []) {
        out.push(`${item.id ?? ''}:${item.label}`)
        walk(item.submenu)
      }
    }
    walk(Menu.getApplicationMenu())
    return out
  })
}

function appMenuChecked(app: ElectronApplication, id: string): Promise<boolean | undefined> {
  return app.evaluate(
    ({ Menu }, wanted) => Menu.getApplicationMenu()?.getMenuItemById(wanted)?.checked,
    id
  )
}

const prefsLines = (userDataDir: string): string[] => {
  try {
    return readFileSync(join(userDataDir, 'logs', 'main.log'), 'utf8')
      .split('\n')
      .filter((l) => l.includes('"scope":"prefs"'))
  } catch {
    return []
  }
}

const DEFAULT_AMBIENT = {
  life: true,
  dayNight: true,
  sound: false,
  reducedMotion: false,
  prefsKnown: true
}

test('QA AC4: invalid values for the new keys → on/on/off everywhere, other prefs kept, one warning with key names only', async () => {
  const text = JSON.stringify({
    alwaysOnTop: true,
    ambientLife: 'SECRET-A',
    dayNight: 0,
    sound: 'SECRET-S'
  })
  const { app, window, userDataDir } = await startWith(text)
  await expect.poll(() => ambient(window)).toEqual(DEFAULT_AMBIENT)
  await expect.poll(() => trayChecked(app, 'Ambient life')).toBe(true)
  expect(await trayChecked(app, 'Day/night')).toBe(true)
  expect(await trayChecked(app, 'Hide targets')).toBe(false)
  expect(await trayChecked(app, 'Always on top')).toBe(true)
  expect(await appMenuChecked(app, 'ambient-life')).toBe(true)
  expect(await appMenuChecked(app, 'day-night')).toBe(true)
  expect(await appMenuChecked(app, 'always-on-top')).toBe(true)
  expect((await tray(app))!.labels.join('|')).not.toMatch(/sound/i)
  expect((await appMenuStrings(app)).join('|')).not.toMatch(/sound/i)

  await expect.poll(() => prefsLines(userDataDir).length).toBeGreaterThan(0)
  const lines = prefsLines(userDataDir)
  expect(lines).toHaveLength(1)
  expect(lines[0]).toContain('dropped unknown or invalid keys')
  expect(lines[0]).toContain('"ambientLife","dayNight","sound"')
  expect(lines[0]).not.toContain('SECRET')
  // Loading does not rewrite the file.
  expect(readFileSync(join(userDataDir, 'preferences.json'), 'utf8')).toBe(text)
})

test('QA AC4: invalid new keys next to an invalid hideTargets → Hide targets on (fail closed), new keys default', async () => {
  const { app, window, userDataDir } = await startWith(
    JSON.stringify({ hideTargets: 'nope', ambientLife: 'x', sound: 'x' })
  )
  await expect.poll(() => ambient(window)).toEqual(DEFAULT_AMBIENT)
  await expect.poll(() => trayChecked(app, 'Hide targets')).toBe(true)
  expect(await trayChecked(app, 'Ambient life')).toBe(true)
  expect(await trayChecked(app, 'Day/night')).toBe(true)
  await expect.poll(() => prefsLines(userDataDir).length).toBe(2)
  for (const line of prefsLines(userDataDir)) expect(line).not.toContain('nope')
})

test('QA AC4: a corrupt (refused) file → new keys default, Hide targets on', async () => {
  const { app, window } = await startWith('{"sound": true, "ambientLife": false,')
  await expect.poll(() => ambient(window)).toEqual(DEFAULT_AMBIENT)
  await expect.poll(() => trayChecked(app, 'Hide targets')).toBe(true)
  expect(await trayChecked(app, 'Ambient life')).toBe(true)
  expect(await appMenuChecked(app, 'day-night')).toBe(true)
})

test('QA AC1: Sound stored on is applied in the renderer but never offered in the tray or app menu', async () => {
  const { app, window } = await startWith(JSON.stringify({ sound: true, dayNight: false }))
  await expect
    .poll(() => ambient(window))
    .toEqual({ ...DEFAULT_AMBIENT, sound: true, dayNight: false })
  await expect.poll(() => trayChecked(app, 'Day/night')).toBe(false)
  expect((await tray(app))!.labels.join('|')).not.toMatch(/sound/i)
  expect((await appMenuStrings(app)).join('|')).not.toMatch(/sound/i)
  expect(await appMenuChecked(app, 'sound')).toBeUndefined()
})

// QA (maintenance US-004), built app with isolated userData. Gaps beyond e2e/prefs-notify-failsafe:
// - AC1: more refusal kinds in the real app (non-object root, hard link, unreadable 0000 file):
//   Hide targets on in tray + drawer, one prefs warn line without content, file not rewritten.
// - AC2: blocked item sits directly above `Notifications`, is disabled and not clickable; comes
//   back after a recovery without a second log line; an unknown reason through the hook is
//   ignored; old log strings are gone; no session id / tool / target / project in the line;
//   a restart starts unblocked.
import { linkSync, lstatSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import type { TrayProbe } from '../src/main/trayView'
import {
  freePort,
  launchApp,
  listeningStatus,
  makeUserDataDir,
  openDrawer,
  postEvent,
  readToken,
  socketPathOf,
  type LaunchedApp
} from './helpers'

/** Main hooks used here: tray, clickTrayItem, notifications, failNotifications. */
type HookName = 'tray' | 'clickTrayItem' | 'notifications' | 'failNotifications'

const BLOCKED = 'Notifications blocked by macOS'
const BLOCKED_LOG = 'notifications blocked or failed'
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

const apps: LaunchedApp[] = []
const dirs: string[] = []

test.afterEach(async () => {
  for (const launched of apps.splice(0)) {
    await Promise.race([launched.app.close().catch(() => undefined), pause(10_000)])
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function start(
  userDataDir = makeUserDataDir()
): Promise<{ launched: LaunchedApp; window: Page; token: string }> {
  if (!dirs.includes(userDataDir)) dirs.push(userDataDir)
  const launched = await launchApp({ userDataDir, port: await freePort() })
  apps.push(launched)
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(userDataDir))
  )
  return { launched, window, token: readToken(userDataDir) }
}

const hooks = <T>(app: ElectronApplication, fn: HookName, arg?: unknown): Promise<T> =>
  app.evaluate(
    (_electron, [name, a]) => {
      const h = (globalThis as unknown as { __pixelOfficeTest: Record<string, (x?: unknown) => T> })
        .__pixelOfficeTest
      return h[name as string]!(a)
    },
    [fn, arg] as const
  )
const probe = (app: ElectronApplication): Promise<TrayProbe | undefined> => hooks(app, 'tray')
const item = async (
  app: ElectronApplication,
  label: string
): Promise<TrayProbe['items'][number] | undefined> =>
  (await probe(app))?.items.find((i) => i.label === label)

const logLines = (userDataDir: string): string[] => {
  try {
    return readFileSync(join(userDataDir, 'logs', 'main.log'), 'utf8')
      .split('\n')
      .filter(Boolean)
  } catch {
    return []
  }
}
const scoped = (userDataDir: string, scope: string): string[] =>
  logLines(userDataDir).filter((l) => l.includes(`"scope":"${scope}"`))

test('QA AC1: non-object root, hard link and an unreadable file each start with Hide targets on; file not rewritten', async () => {
  test.setTimeout(120_000)
  const cases: [string, (file: string, dir: string) => void, string][] = [
    [
      'non-object root',
      (file) => writeFileSync(file, 'null', { mode: 0o600 }),
      'preferences file is not a JSON object; using defaults, Hide targets on, recording off'
    ],
    [
      'hard link',
      (file, dir) => {
        const other = join(dir, 'QA-SECRET-other.json')
        writeFileSync(other, JSON.stringify({ hideTargets: false }), { mode: 0o600 })
        linkSync(other, file)
      },
      'preferences path is not a regular file; using defaults, Hide targets on, recording off'
    ],
    [
      'unreadable (mode 0000)',
      (file) => writeFileSync(file, JSON.stringify({ hideTargets: false }), { mode: 0o000 }),
      'cannot read preferences; using defaults, Hide targets on, recording off'
    ]
  ]
  for (const [name, arrange, msg] of cases) {
    const userDataDir = makeUserDataDir()
    const file = join(userDataDir, 'preferences.json')
    arrange(file, userDataDir)
    const before = lstatSync(file)
    const { launched, window } = await start(userDataDir)
    await expect
      .poll(async () => (await item(launched.app, 'Hide targets'))?.checked, {
        message: name
      })
      .toBe(true)
    await openDrawer(window)
    await expect(window.getByTestId('setting-hide-targets'), name).toBeChecked()
    const lines = scoped(userDataDir, 'prefs')
    expect(lines, name).toHaveLength(1)
    expect(lines[0], name).toContain(`"msg":"${msg}"`)
    expect(lines[0], name).not.toMatch(/QA-SECRET|hideTargets/)
    const after = lstatSync(file)
    expect([after.ino, after.mtimeMs, after.size], name).toEqual([
      before.ino,
      before.mtimeMs,
      before.size
    ])
    // Other toggles keep their defaults.
    expect((await item(launched.app, 'Notifications'))?.checked, name).toBe(true)
    expect((await item(launched.app, 'Always on top'))?.checked, name).toBe(false)
    // replay US-005 T2: recording fails closed with the file.
    expect((await item(launched.app, 'Record sessions'))?.checked, name).toBe(false)
    expect((await item(launched.app, 'Compact window'))?.checked, name).toBe(false)
    const l = apps.pop()!
    await Promise.race([l.app.close().catch(() => undefined), pause(10_000)])
  }
})

test('QA AC2: blocked item placement, not clickable, re-failure after recovery, unknown reason ignored, log content, restart clears', async () => {
  test.setTimeout(120_000)
  const userDataDir = makeUserDataDir()
  const { launched, token } = await start(userDataDir)
  const { app, port } = launched
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.hide())
  await expect.poll(() => probe(app).then((p) => p?.labels)).toBeDefined()

  const wait = async (sessionId: string): Promise<void> => {
    const base = { session_id: sessionId, cwd: `/Users/dev/work/QA-PROJ-${sessionId}` }
    for (const body of [
      {
        ...base,
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_use_id: `QA-TU-${sessionId}`,
        tool_input: { command: 'cat QA-TARGET-FILE' }
      },
      {
        ...base,
        hook_event_name: 'Notification',
        notification_type: 'permission_prompt',
        message: 'Claude needs your permission to use Bash'
      }
    ]) {
      expect((await postEvent(port, token, body)).status).toBe(202)
    }
  }
  const shownCount = async (): Promise<number> =>
    (await hooks<{ title: string }[]>(app, 'notifications')).length

  // An unknown reason through the hook is ignored (allowlist): the next one is shown.
  await hooks(app, 'failNotifications', '/secret/denied')
  await wait('s1')
  await expect.poll(shownCount).toBe(1)
  expect(await item(app, BLOCKED)).toBeUndefined()

  // Failure ('unsupported'): item directly above `Notifications`, disabled, not clickable.
  await hooks(app, 'failNotifications', 'unsupported')
  await wait('s2')
  await expect.poll(() => item(app, BLOCKED)).toEqual({ label: BLOCKED, enabled: false })
  const labels = (await probe(app))!.labels
  expect(labels.indexOf(BLOCKED)).toBe(labels.indexOf('Notifications') - 1)
  expect(await hooks<boolean>(app, 'clickTrayItem', BLOCKED)).toBe(false)
  expect(await item(app, BLOCKED)).toEqual({ label: BLOCKED, enabled: false })

  // Recovery clears it; a later failure brings it back with no second log line.
  await hooks(app, 'failNotifications', null)
  await wait('s3')
  await expect.poll(() => item(app, BLOCKED)).toBeUndefined()
  await hooks(app, 'failNotifications', 'failed')
  await wait('s4')
  await expect.poll(() => item(app, BLOCKED)).toEqual({ label: BLOCKED, enabled: false })
  await pause(500)
  const notify = scoped(userDataDir, 'notify')
  expect(notify).toHaveLength(1)
  expect(notify[0]).toContain(`"msg":"${BLOCKED_LOG}"`)
  expect(notify[0]).toContain('"reason":"unsupported"')
  expect(notify[0]).not.toMatch(/QA-|s[1-4]"|Bash|Approval|secret|denied/)
  const all = logLines(userDataDir).join('\n')
  expect(all).not.toContain('"msg":"notification failed"')
  expect(all).not.toContain('notifications are not supported')
  expect(all).not.toMatch(/QA-TARGET|QA-TU-/)
  // Tray labels: no target or tool-use id.
  expect(JSON.stringify((await probe(app))!.labels)).not.toMatch(/QA-TARGET|QA-TU-|Bash/)

  // Restart: unblocked at start; the new run may log its own line (one per run).
  await Promise.race([app.close().catch(() => undefined), pause(10_000)])
  apps.splice(apps.indexOf(launched), 1)
  const again = await start(userDataDir)
  await expect.poll(() => probe(again.launched.app).then((p) => p?.labels)).toBeDefined()
  expect(await item(again.launched.app, BLOCKED)).toBeUndefined()
  expect(scoped(userDataDir, 'notify')).toHaveLength(1)
})

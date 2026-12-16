// replay integration QA (EPIC mode, built app). Cross-story journeys the story specs check only
// in pieces:
// A. record (US-001) → quit → restart → History (US-002) → replay at 1× in order with the recorded
//    relative timing (US-003) → pause / Home seek / speeds (US-004) → a live approval during the
//    replay (banner, tray) → Record Sessions off from the tray DURING the replay (US-005: replay
//    unaffected, live events no longer recorded, History keeps old rows with the "off" note) →
//    banner back to live → recording on → replay again → Delete all from the TRAY during the
//    replay → live + notice, open History empty, no day file left → new events only (no
//    backfill) → off survives a restart. Privacy grep over the whole store before the delete.
// B. Rolling retention and caps on a seeded store: a session 7 days old is listed and replays,
//    an 8-day-old day file is pruned at start, foreign files stay; with small test caps the
//    oldest days go first until the store is under the total cap, and today's file never grows
//    past the day cap while live mode keeps working.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import type { SceneSummary } from '../src/renderer/engine/scene'
import type { TrayProbe } from '../src/main/trayView'
import type { PixelOfficeApi, RecordingsListResult, UiPrefs } from '../src/shared/types'
import { localDay } from '../src/main/replay/retention'
import { cpuSeconds, screenLocked } from './inspected'
import {
  hookEvent,
  launchApp,
  makeUserDataDir,
  NO_BREAKS,
  openDrawer,
  postEvent,
  readToken,
  type LaunchedApp
} from './helpers'

const REC = 'int-rec-0001'
const LIVE = 'int-live-0002'
const OFF = 'int-off-0003'
const AFTER = 'int-after-0004'
const SECRET = 'INTSECRET-rm-rf-victim'

type TestGlobal = {
  __pixelOfficeTest: {
    tray: () => TrayProbe | undefined
    clickTrayItem: (label: string) => boolean
    notifications: () => unknown[]
    overrideFocus: (focused: boolean | null) => void
  }
}

const launchedApps: LaunchedApp[] = []
test.afterEach(async () => {
  for (const launched of launchedApps.splice(0)) await launched.dispose()
})

const scene = (w: Page): Promise<SceneSummary> =>
  w
    .getByTestId('office-canvas')
    .evaluate((el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene)
const sessionsDrawn = async (w: Page): Promise<string[]> =>
  [...new Set((await scene(w)).characters.map((c) => c.sessionId))].sort()
const listViaApi = (w: Page): Promise<RecordingsListResult> =>
  w.evaluate(() =>
    (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.listRecordings()
  )
const getPrefs = (w: Page): Promise<UiPrefs> =>
  w.evaluate(() => (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.getPrefs())
const tray = (app: ElectronApplication): Promise<TrayProbe | undefined> =>
  app.evaluate(() => (globalThis as unknown as TestGlobal).__pixelOfficeTest.tray())
const clickTray = (app: ElectronApplication, label: string): Promise<boolean> =>
  app.evaluate(
    (_e, text) => (globalThis as unknown as TestGlobal).__pixelOfficeTest.clickTrayItem(text),
    label
  )
const clickMenu = (app: ElectronApplication, id: string): Promise<boolean> =>
  app.evaluate(({ Menu }, wanted) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById(wanted)
    if (!item) return false
    item.click()
    return true
  }, id)
const menuChecked = (app: ElectronApplication, id: string): Promise<boolean | undefined> =>
  app.evaluate(
    ({ Menu }, wanted) => Menu.getApplicationMenu()?.getMenuItemById(wanted)?.checked,
    id
  )

function storeText(userDataDir: string): string {
  const dir = join(userDataDir, 'recordings')
  if (!existsSync(dir)) return ''
  return readdirSync(dir)
    .filter((n) => n.endsWith('.ndjson'))
    .map((n) => readFileSync(join(dir, n), 'utf8'))
    .join('')
}
const recordedSessions = (userDataDir: string): string[] => [
  ...new Set(
    storeText(userDataDir)
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => (JSON.parse(l) as { s: string }).s)
  )
]

async function boot(
  userDataDir: string,
  env: Record<string, string> = {},
  /** false on a restart: writing prefs would overwrite what the app persisted. */
  writePrefs = true
): Promise<{ launched: LaunchedApp; w: Page; send: (b: unknown) => Promise<void> }> {
  const launched = await launchApp({
    userDataDir,
    ...(writePrefs && { prefs: NO_BREAKS }),
    env: {
      PIXEL_OFFICE_TEST_RECORD_FLUSH_MS: '50',
      PIXEL_OFFICE_TEST_CONFIRM_DELETE: 'yes',
      ...env
    }
  })
  launchedApps.push(launched)
  const w = await launched.app.firstWindow()
  await expect(w.getByRole('status')).toContainText('listening')
  const token = readToken(userDataDir)
  const send = async (body: unknown): Promise<void> => {
    expect((await postEvent(launched.port, token, body)).status).toBe(202)
  }
  return { launched, w, send }
}

/** Normal quit, keeping userData for the next launch. */
async function quit(launched: LaunchedApp): Promise<void> {
  await launched.app.close()
  launchedApps.splice(launchedApps.indexOf(launched), 1)
}

async function closeDrawer(w: Page): Promise<void> {
  const toggle = w.getByRole('button', { name: 'Toggle panels' })
  if ((await toggle.getAttribute('aria-expanded')) === 'true') await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
}

async function replayRow(w: Page, project: string): Promise<void> {
  await openDrawer(w)
  const row = w.getByTestId('history-row').filter({ hasText: project })
  await expect(row).toHaveCount(1, { timeout: 15_000 })
  await row.getByRole('button').click()
  await expect(w.getByTestId('replay-bar')).toBeVisible()
  await expect(w.getByTestId('office-view')).toHaveAttribute('data-view', 'replay')
}

async function expectLive(w: Page): Promise<void> {
  await expect(w.getByTestId('office-view')).toHaveAttribute('data-view', 'live')
  await expect(w.getByTestId('replay-bar')).toHaveCount(0)
  await expect(w.getByTestId('replay-marker')).toHaveCount(0)
}

test('journey A: record → restart → History → replay (order, timing, seek, speed) → live approval → recording off / delete all from the tray during replay → restart', async () => {
  test.setTimeout(240_000)
  const userDataDir = makeUserDataDir()

  // ---- Run 1: a live session is recorded (with hostile fields), then a normal quit.
  {
    const { launched, send } = await boot(userDataDir)
    const rec = { session_id: REC, cwd: '/Users/someone/private/int-rec-project' }
    await send(hookEvent('SessionStart', rec))
    await send(hookEvent('UserPromptSubmit', { ...rec, prompt: SECRET }))
    await send(
      hookEvent('PreToolUse', {
        ...rec,
        tool_name: 'Bash',
        tool_use_id: 'tu-1',
        tool_input: { command: SECRET }
      })
    )
    await new Promise((r) => setTimeout(r, 1_000))
    await send(hookEvent('Notification', { ...rec, notification_type: 'permission_prompt' }))
    await new Promise((r) => setTimeout(r, 2_000))
    await send(hookEvent('PostToolUse', { ...rec, tool_name: 'Bash', tool_use_id: 'tu-1' }))
    await send(hookEvent('SubagentStart', { ...rec, agent_id: 'sub-1', agent_type: 'Explore' }))
    await new Promise((r) => setTimeout(r, 1_000))
    await send(hookEvent('SubagentStop', { ...rec, agent_id: 'sub-1' }))
    await send(hookEvent('SessionEnd', rec))
    await quit(launched)
  }
  // Success criterion: no command, input or full path in the store.
  const stored = storeText(userDataDir)
  expect(stored.split('\n').filter((l) => l !== '').length).toBe(8)
  for (const bad of [SECRET, '/Users/someone', 'private/', 'rm -rf', 'command']) {
    expect(stored).not.toContain(bad)
  }

  // ---- Run 2: History after a restart, replay, live attention, off + delete during replay.
  const { launched, w, send } = await boot(userDataDir, {}, false)
  const app = launched.app
  await app.evaluate(() =>
    (globalThis as unknown as TestGlobal).__pixelOfficeTest.overrideFocus(false)
  )
  const live = { session_id: LIVE, cwd: '/Users/someone/work/int-live-project' }
  await send(hookEvent('UserPromptSubmit', live))
  await expect.poll(() => sessionsDrawn(w)).toEqual([LIVE])

  const listed = await listViaApi(w)
  const recRow = listed.rows.find((r) => r.project === 'int-rec-project')
  expect(recRow).toMatchObject({ state: 'ended', agents: 2, waits: 1 })
  expect(recRow!.durationMs).toBeGreaterThanOrEqual(3_500)

  // 1×: the recorded order (wait raised → wait answered → subagent) with the recorded gaps.
  const t0 = Date.now()
  await replayRow(w, 'int-rec-project')
  await expect(w.getByTestId('replay-marker')).toHaveText('REPLAY')
  await expect(w.getByTestId('replay-mark')).toHaveCount(1)
  await expect(w.getByTestId('replay-bar')).toHaveAttribute('data-speed', '1')
  await expect.poll(() => sessionsDrawn(w)).toEqual([REC])
  await expect
    .poll(async () => (await scene(w)).characters.some((c) => c.raisedHand), { intervals: [50] })
    .toBe(true)
  const tRaised = Date.now()
  await expect
    .poll(async () => (await scene(w)).characters.some((c) => c.raisedHand), { intervals: [50] })
    .toBe(false)
  const tLowered = Date.now()
  await expect.poll(async () => (await scene(w)).characters.length, { intervals: [50] }).toBe(2)
  // Recorded: wait at ~1.0 s, answered ~2.0 s later. Polling + frame push slack is generous.
  expect(tRaised - t0).toBeLessThan(4_000)
  expect(tLowered - tRaised).toBeGreaterThanOrEqual(1_400)
  expect(tLowered - tRaised).toBeLessThanOrEqual(3_200)

  // Pause, Home → start, still paused, the start state (one character, no wait).
  await w.getByTestId('replay-play').click()
  await expect(w.getByTestId('replay-bar')).toHaveAttribute('data-playing', 'false')
  await w.getByTestId('replay-progress').focus()
  await w.keyboard.press('Home')
  await expect(w.getByTestId('replay-time')).toHaveText(/^0:00 \/ 0:0\d$/)
  await expect.poll(async () => (await scene(w)).characters.length).toBe(1)
  await w.waitForTimeout(600)
  await expect(w.getByTestId('replay-bar')).toHaveAttribute('data-playing', 'false')
  await expect(w.getByTestId('replay-time')).toHaveText(/^0:00 /)

  // A live approval during the (paused) replay: banner + tray attention, picture unchanged.
  await send(hookEvent('PreToolUse', { ...live, tool_name: 'Bash', tool_use_id: 'tu-live' }))
  await send(hookEvent('Notification', { ...live, notification_type: 'permission_prompt' }))
  await expect(w.getByTestId('replay-live-banner')).toBeVisible()
  await expect.poll(async () => (await tray(app))?.icon).toBe('attention')
  expect(await sessionsDrawn(w)).toEqual([REC])

  // Record sessions off from the tray during the replay: replay unaffected; a session first seen
  // now is live in main but never recorded.
  expect(await clickTray(app, 'Record sessions')).toBe(true)
  await expect.poll(async () => (await getPrefs(w)).recordSessions).toBe(false)
  await expect(w.getByTestId('office-view')).toHaveAttribute('data-view', 'replay')
  await w.getByTestId('replay-speed-4').click()
  await expect(w.getByTestId('replay-bar')).toHaveAttribute('data-speed', '4')
  await send(hookEvent('UserPromptSubmit', { session_id: OFF, cwd: '/x/int-off-project' }))
  await w.waitForTimeout(500)
  expect(await sessionsDrawn(w)).toEqual([REC])
  expect(recordedSessions(userDataDir)).not.toContain(OFF)

  // Banner → live: the live sessions (incl. the unrecorded one) are back.
  await w.getByTestId('replay-live-banner').click()
  await expectLive(w)
  await expect.poll(() => sessionsDrawn(w)).toEqual([LIVE, OFF].sort())
  // History keeps the existing rows with an "off" note; the unrecorded session is not listed.
  await openDrawer(w)
  const history = w.getByTestId('history')
  await expect(history.locator('.history-note')).toContainText('Recording is off')
  await expect(
    history.getByTestId('history-row').filter({ hasText: 'int-rec-project' })
  ).toHaveCount(1)
  await expect(
    history.getByTestId('history-row').filter({ hasText: 'int-off-project' })
  ).toHaveCount(0)
  await closeDrawer(w)

  // Back on (app menu), then Delete all from the tray during a replay.
  expect(await clickMenu(app, 'record-sessions')).toBe(true)
  await expect.poll(async () => (await getPrefs(w)).recordSessions).toBe(true)
  await replayRow(w, 'int-rec-project')
  await expect.poll(() => sessionsDrawn(w)).toEqual([REC])
  expect(await clickTray(app, 'Delete all recordings…')).toBe(true)
  await expectLive(w)
  await expect(w.getByTestId('replay-notice')).toContainText('recordings were deleted')
  await expect.poll(() => storeText(userDataDir)).toBe('')
  await openDrawer(w)
  await expect(history.getByTestId('history-empty')).toContainText('No recorded sessions yet')
  await expect(history.getByTestId('history-row')).toHaveCount(0)

  // Recording continues (on): only new events, nothing backfilled; the open list refreshes on
  // reopen.
  await send(hookEvent('UserPromptSubmit', { session_id: AFTER, cwd: '/x/int-after-project' }))
  await expect.poll(() => recordedSessions(userDataDir)).toEqual([AFTER])
  await closeDrawer(w)
  await openDrawer(w)
  await expect(history.getByTestId('history-row')).toHaveCount(1, { timeout: 15_000 })
  await expect(history.getByTestId('history-row')).toContainText('int-after-project')
  // Live attention is still live state (never cleared by the delete).
  expect((await tray(app))?.icon).toBe('attention')

  // Off from the app menu, survives a restart; nothing written in run 3.
  expect(await clickMenu(app, 'record-sessions')).toBe(true)
  await expect.poll(async () => (await getPrefs(w)).recordSessions).toBe(false)
  await quit(launched)
  const third = await boot(userDataDir, {}, false)
  expect(await menuChecked(third.launched.app, 'record-sessions')).toBe(false)
  expect((await getPrefs(third.w)).recordSessions).toBe(false)
  await third.send(hookEvent('UserPromptSubmit', { session_id: 'int-run3', cwd: '/x/run3' }))
  await third.w.waitForTimeout(600)
  expect(recordedSessions(userDataDir)).toEqual([AFTER])
  const result = await listViaApi(third.w)
  expect(result.recording).toBe(false)
  expect(result.rows.map((r) => r.project)).toEqual(['int-after-project'])
})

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

/** A local day `daysAgo` days back at 10:00 (local noon walk avoids DST edges). */
function dayAt(daysAgo: number, hour = 10): number {
  const d = new Date()
  d.setHours(12, 0, 0, 0)
  d.setDate(d.getDate() - daysAgo)
  d.setHours(hour, 0, 0, 0)
  return d.getTime()
}

function session(t0: number, s: string, p: string): Rec[] {
  return [
    { t: t0, k: 'SessionStart', s, p },
    { t: t0 + 1_000, k: 'UserPromptSubmit', s, p },
    { t: t0 + 2_000, k: 'PreToolUse', s, p, tool: 'Read', u: 'u1' },
    { t: t0 + 3_000, k: 'Notification', s, p, n: 'permission_prompt' },
    { t: t0 + 5_000, k: 'PostToolUse', s, p, tool: 'Read', u: 'u1' },
    { t: t0 + 6_000, k: 'SessionEnd', s, p }
  ]
}

function seedDay(dir: string, t: number, lines: string[]): string {
  const name = `${localDay(t)}.ndjson`
  writeFileSync(join(dir, name), `${lines.join('\n')}\n`, { mode: 0o600 })
  return name
}

test('journey B: 7-day retention boundary (7 days old replays, 8 days old pruned at start), foreign files kept', async () => {
  test.setTimeout(90_000)
  const userDataDir = makeUserDataDir()
  const dir = join(userDataDir, 'recordings')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const old8 = seedDay(
    dir,
    dayAt(8),
    session(dayAt(8), 'ret-old8', 'ret-old8-project').map((r) => JSON.stringify(r))
  )
  const old7 = seedDay(
    dir,
    dayAt(7),
    session(dayAt(7), 'ret-old7', 'ret-old7-project').map((r) => JSON.stringify(r))
  )
  writeFileSync(join(dir, 'notes.txt'), 'not ours', { mode: 0o600 })

  const { w } = await boot(userDataDir)
  await expect.poll(() => readdirSync(dir).sort()).toEqual([old7, 'notes.txt'].sort())
  expect(old8 < old7).toBe(true)
  const listed = await listViaApi(w)
  expect(listed.rows.map((r) => r.project)).toEqual(['ret-old7-project'])
  expect(listed.rows[0]).toMatchObject({ state: 'ended', agents: 1, waits: 1 })

  await replayRow(w, 'ret-old7-project')
  await expect.poll(() => sessionsDrawn(w)).toEqual(['ret-old7'])
  await expect(w.getByTestId('replay-mark')).toHaveCount(1)
  await w.getByTestId('replay-speed-16').click()
  await expectLive(w)
})

test('journey B: size caps — oldest days pruned under the total cap at start; today never past the day cap; live unaffected', async () => {
  test.setTimeout(90_000)
  const DAY_CAP = 2_048
  const TOTAL_CAP = 6_144
  const userDataDir = makeUserDataDir()
  const dir = join(userDataDir, 'recordings')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  // Three older days of ~3 000 bytes each (9 000 > 6 144): the oldest goes, two stay (≤ cap).
  const names: string[] = []
  for (const ago of [3, 2, 1]) {
    const lines: string[] = []
    let n = 0
    while (lines.join('\n').length < 2_950) {
      lines.push(
        JSON.stringify({
          t: dayAt(ago) + n * 1_000,
          k: 'UserPromptSubmit',
          s: `cap-${ago}`,
          p: `cap-${ago}-project`
        })
      )
      n++
    }
    names.push(seedDay(dir, dayAt(ago), lines))
  }
  const { w, send } = await boot(userDataDir, {
    PIXEL_OFFICE_TEST_RECORD_CAPS: `${DAY_CAP},${TOTAL_CAP}`
  })
  await expect.poll(() => readdirSync(dir).sort()).toEqual(names.slice(1).sort())
  const sizeOf = (): number =>
    readdirSync(dir).reduce((sum, n) => sum + statSync(join(dir, n)).size, 0)
  expect(sizeOf()).toBeLessThanOrEqual(TOTAL_CAP)

  // Flood today: the day file stops at the day cap, live mode keeps working.
  for (let i = 0; i < 60; i++) {
    await send(
      hookEvent('PreToolUse', {
        session_id: 'cap-today',
        cwd: '/x/cap-today-project',
        tool_name: 'Read',
        tool_use_id: `tu-${i}`
      })
    )
  }
  const today = join(dir, `${localDay(Date.now())}.ndjson`)
  await expect.poll(() => (existsSync(today) ? statSync(today).size : 0)).toBeGreaterThan(1_500)
  await w.waitForTimeout(500)
  expect(statSync(today).size).toBeLessThanOrEqual(DAY_CAP)
  expect(statSync(today).mode & 0o777).toBe(0o600)
  await expect.poll(() => sessionsDrawn(w)).toContain('cap-today')
  await expect(w.getByRole('status')).toContainText('listening')
  // Disk use: older days ≤ total cap (enforced at start / hourly) + today ≤ day cap.
  expect(sizeOf()).toBeLessThanOrEqual(TOTAL_CAP + DAY_CAP)
})

/** /events round trips (ms) for `count` sequential posts. */
async function ingestLatencies(port: number, token: string, count: number): Promise<number[]> {
  const out: number[] = []
  for (let i = 0; i < count; i++) {
    const body = hookEvent(i % 2 ? 'PostToolUse' : 'PreToolUse', {
      session_id: `slo4-${i % 4}`,
      cwd: '/x/slo4-project',
      tool_name: 'Read',
      tool_use_id: `tu-${Math.floor(i / 2)}`
    })
    const t = performance.now()
    const response = await postEvent(port, token, body)
    out.push(performance.now() - t)
    expect(response.status).toBe(202)
  }
  return out.sort((a, b) => a - b)
}
const p95 = (sorted: number[]): number => sorted[Math.ceil(sorted.length * 0.95) - 1]!

test('SLO-4 on the built app: /events p95 and idle CPU with recording on match recording off @perf', async () => {
  test.skip(screenLocked(), 'needs an unlocked screen (real rendering)')
  test.setTimeout(240_000)
  const results: Record<string, { p95: number[]; idleMain: number[]; idleRenderer: number[] }> = {
    on: { p95: [], idleMain: [], idleRenderer: [] },
    off: { p95: [], idleMain: [], idleRenderer: [] }
  }
  for (const round of [0, 1]) {
    for (const mode of round === 0 ? ['on', 'off'] : ['off', 'on']) {
      // Default flush / caps (no recorder overrides): the shipped write path.
      const launched = await launchApp({
        prefs: { ...NO_BREAKS, recordSessions: mode === 'on' }
      })
      launchedApps.push(launched)
      const w = await launched.app.firstWindow()
      await expect(w.getByRole('status')).toContainText('listening')
      const token = readToken(launched.userDataDir)
      await ingestLatencies(launched.port, token, 40) // warm-up
      const sorted = await ingestLatencies(launched.port, token, 400)
      results[mode]!.p95.push(Math.round(p95(sorted) * 100) / 100)
      // Recording did (not) happen.
      await new Promise((r) => setTimeout(r, 1_500))
      expect(recordedSessions(launched.userDataDir).length > 0).toBe(mode === 'on')
      // Idle: end the sessions, let the office settle, then 10 s of CPU.
      for (let s = 0; s < 4; s++) {
        expect(
          (
            await postEvent(
              launched.port,
              token,
              hookEvent('SessionEnd', { session_id: `slo4-${s}`, cwd: '/x/slo4-project' })
            )
          ).status
        ).toBe(202)
      }
      await expect(w.getByTestId('office-canvas')).toHaveAttribute('data-loop', /idle|sleeping/, {
        timeout: 30_000
      })
      await new Promise((r) => setTimeout(r, 2_000))
      const rendererPid = await launched.app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0]!.webContents.getOSProcessId()
      )
      const mainPid = launched.app.process().pid!
      const r0 = cpuSeconds(rendererPid)
      const m0 = cpuSeconds(mainPid)
      const t0 = Date.now()
      await new Promise((r) => setTimeout(r, 10_000))
      const secs = (Date.now() - t0) / 1000
      results[mode]!.idleRenderer.push(
        Math.round(((cpuSeconds(rendererPid) - r0) / secs) * 1000) / 10
      )
      results[mode]!.idleMain.push(Math.round(((cpuSeconds(mainPid) - m0) / secs) * 1000) / 10)
      await launched.dispose()
      launchedApps.splice(launchedApps.indexOf(launched), 1)
    }
  }
  console.log('[replay integration QA] SLO-4:', JSON.stringify(results))
  const best = (xs: number[]): number => Math.min(...xs)
  // Recording on adds no measurable latency: best-of-2 p95 within 2 ms (or 25 %) of off.
  expect(best(results['on']!.p95)).toBeLessThanOrEqual(
    Math.max(best(results['off']!.p95) + 2, best(results['off']!.p95) * 1.25)
  )
  for (const mode of ['on', 'off']) {
    expect(best(results[mode]!.idleMain)).toBeLessThanOrEqual(2)
    expect(best(results[mode]!.idleRenderer)).toBeLessThanOrEqual(2)
  }
})

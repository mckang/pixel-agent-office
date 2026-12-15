// replay US-003 T1: replay in main, driven through the preload API on the built app (the replay
// bar UI is T2). A recorded session is listed, started by its handle and arrives as
// `pixel:replay-state` frames with its agents and its approval wait, built by the live reducer;
// a live event during the replay updates live state but never shows in a frame; the tray stays
// on live state; speed / pause / play work; an invalid speed is refused; stop ends with "user"
// and Delete all ends a replay with "deleted".
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import type {
  PixelOfficeApi,
  RecordingsListResult,
  ReplayEnded,
  ReplayStatePush
} from '../src/shared/types'
import type { TrayProbe } from '../src/main/trayView'
import { hookEvent, launchApp, postEvent, readToken, type LaunchedApp } from './helpers'

const launchedApps: LaunchedApp[] = []

test.afterEach(async () => {
  for (const launched of launchedApps.splice(0)) await launched.dispose()
})

interface Captured {
  frames: ReplayStatePush[]
  ended: ReplayEnded[]
}

type ReplayWindow = Window & { pixelOffice: PixelOfficeApi; __replay: Captured }

function listViaApi(window: Page): Promise<RecordingsListResult> {
  return window.evaluate(() => (window as unknown as ReplayWindow).pixelOffice.listRecordings())
}

function captured(window: Page): Promise<Captured> {
  return window.evaluate(() => (window as unknown as ReplayWindow).__replay)
}

function trayIcon(app: ElectronApplication): Promise<string | undefined> {
  return app.evaluate(
    () =>
      (
        globalThis as unknown as { __pixelOfficeTest?: { tray: () => TrayProbe | undefined } }
      ).__pixelOfficeTest?.tray()?.icon
  )
}

test('replay: recorded session frames, live isolation, controls, stop and delete end it', async () => {
  test.setTimeout(90_000)
  const launched = await launchApp({
    env: { PIXEL_OFFICE_TEST_RECORD_FLUSH_MS: '50', PIXEL_OFFICE_TEST_CONFIRM_DELETE: 'yes' }
  })
  launchedApps.push(launched)
  const { app } = launched
  const window = await app.firstWindow()
  await expect(window.getByRole('status')).toContainText('listening')
  const token = readToken(launched.userDataDir)
  const send = async (name: string, extra: Record<string, unknown>): Promise<void> => {
    const response = await postEvent(launched.port, token, hookEvent(name, extra))
    expect(response.status).toBe(202)
  }

  // A session with a subagent and an approval wait, spread over ~2.5 s, then ended.
  const recorded = { session_id: 'replay-rec-0001', cwd: '/Users/someone/work/rec-project' }
  await send('SessionStart', recorded)
  await send('SubagentStart', { ...recorded, agent_id: 'sub-1', agent_type: 'Explore' })
  await window.waitForTimeout(1_200)
  await send('Notification', { ...recorded, notification_type: 'permission_prompt' })
  await window.waitForTimeout(1_200)
  await send('SessionEnd', recorded)
  await expect(async () => {
    const dir = join(launched.userDataDir, 'recordings')
    expect(existsSync(dir) ? readdirSync(dir).length : 0).toBe(1)
    expect((await listViaApi(window)).rows.map((row) => row.state)).toEqual(['ended'])
  }).toPass()
  // Live: the recorded session has ended, so the tray shows no attention.
  await expect.poll(() => trayIcon(app)).toBe('normal')
  const handle = (await listViaApi(window)).rows[0]!.handle

  await window.evaluate(() => {
    const w = window as unknown as ReplayWindow
    w.__replay = { frames: [], ended: [] }
    w.pixelOffice.onReplayState((push) => w.__replay.frames.push(push))
    w.pixelOffice.onReplayEnded((ended) => w.__replay.ended.push(ended))
  })
  const started = await window.evaluate(
    (h) => (window as unknown as ReplayWindow).pixelOffice.startReplay(h),
    handle
  )
  expect(started).toMatchObject({ ok: true, events: 4, truncated: false })

  // Frames carry the recorded session's agents (main + subagent), then its approval wait.
  await expect
    .poll(async () =>
      (await captured(window)).frames.some((f) => {
        const agents = Object.keys(f.state.sessions['replay-rec-0001']?.agents ?? {}).sort()
        return agents.join(',') === 'main,sub-1'
      })
    )
    .toBe(true)
  // A live event during the replay: live state gets it, frames never do.
  const live = { session_id: 'replay-live-0002', cwd: '/Users/someone/work/live-project' }
  await send('UserPromptSubmit', live)
  await expect
    .poll(async () =>
      (await captured(window)).frames.some(
        (f) => f.state.sessions['replay-rec-0001']?.waiting === 'approval'
      )
    )
    .toBe(true)
  // The replayed approval wait never reaches the tray (live state only).
  expect(await trayIcon(app)).toBe('normal')
  await expect
    .poll(async () =>
      Object.keys(
        (await window.evaluate(() => (window as unknown as ReplayWindow).pixelOffice.getState()))
          .sessions
      )
    )
    .toEqual(['replay-live-0002'])
  // The end: paused there (no exit from main).
  await expect.poll(async () => (await captured(window)).frames.at(-1)?.playing).toBe(false)
  const frames = (await captured(window)).frames
  for (const frame of frames) {
    expect(Object.keys(frame.state.sessions)).not.toContain('replay-live-0002')
    expect(frame.state.tenx).toBeUndefined()
    expect(frame.state.runs).toBeUndefined()
    expect(frame.handle).toBe(handle)
  }
  const lastFrame = frames.at(-1)!
  expect(lastFrame.t).toBe(lastFrame.end)
  expect(lastFrame.marks).toHaveLength(1)
  // ≤ 10 frames per second over the whole replay (≈ 2.4 s of playback).
  expect(frames.length).toBeLessThanOrEqual(Math.ceil((lastFrame.end - lastFrame.start) / 100) + 3)

  // Controls: speed (validated), play from the end restarts, pause.
  const api = <T>(fn: string, arg?: unknown): Promise<T> =>
    window.evaluate(
      ([name, value]) => {
        const office = (window as unknown as ReplayWindow).pixelOffice as unknown as Record<
          string,
          (v?: unknown) => Promise<unknown>
        >
        return office[name as string]!(value)
      },
      [fn, arg] as const
    ) as Promise<T>
  expect(await api<boolean>('setReplaySpeed', 16)).toBe(true)
  await expect(api('setReplaySpeed', 3)).rejects.toThrow(/invalid replay speed/)
  expect(await api<boolean>('playReplay')).toBe(true)
  await expect
    .poll(async () => {
      const last = (await captured(window)).frames.at(-1)!
      return last.speed === 16 && last.t < last.end
    })
    .toBe(true)
  expect(await api<boolean>('pauseReplay')).toBe(true)
  await expect.poll(async () => (await captured(window)).frames.at(-1)?.playing).toBe(false)

  // Stop: ended "user"; no more frames.
  expect(await api<boolean>('stopReplay')).toBe(true)
  await expect.poll(async () => (await captured(window)).ended).toEqual([{ reason: 'user' }])
  const count = (await captured(window)).frames.length
  await window.waitForTimeout(400)
  expect((await captured(window)).frames).toHaveLength(count)
  expect(await api<boolean>('stopReplay')).toBe(false)

  // A stale handle is refused; Delete all ends a running replay with "deleted".
  expect(await api('startReplay', 999_999)).toEqual({ ok: false, error: 'invalid' })
  const fresh = (await listViaApi(window)).rows.find((row) => row.state === 'ended')!.handle
  expect(await api('startReplay', fresh)).toMatchObject({ ok: true })
  expect(await api('deleteRecordings')).toMatchObject({ deleted: 1 })
  await expect
    .poll(async () => (await captured(window)).ended.map((e) => e.reason))
    .toEqual(['user', 'invalid', 'deleted'])
})

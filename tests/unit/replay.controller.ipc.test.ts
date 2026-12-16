// replay US-003 T1 (+ US-004 T1 seek): `pixel:replay-*` IPC with `electron` mocked — trusted sender only, argument
// validation (handle, speed), frames to the owning window only, held while it is hidden (latest
// on show), the live `pixel:state` / `pixel:event` pushes untouched by a replay, and the
// replay ending when its window closes or reloads.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventBus } from '../../src/main/eventBus'
import type { Logger } from '../../src/main/logger'
import {
  createReplayController,
  type ReplayController,
  type ReplayTimers
} from '../../src/main/replay/controller'
import { encodeRecord, type ReplayRecord } from '../../src/main/replay/record'
import { localDay } from '../../src/main/replay/retention'
import type { ListedSession } from '../../src/main/replay/sessionIndex'
import { initialState } from '../../src/main/state/reducer'
import {
  IPC_CHANNELS,
  MAIN_AGENT_ID,
  type OfficeState,
  type ReplayEnded,
  type ReplayStatePush
} from '../../src/shared/types'

const APP_URL = 'app://pixel-office/index.html'
const T0 = new Date(2026, 11, 14, 12, 0, 0).getTime()
const DAY = localDay(T0)

const mock = vi.hoisted(() => {
  type Handler = (...args: unknown[]) => unknown
  const appHandlers = new Map<string, Handler[]>()
  const ipcHandlers = new Map<string, Handler>()

  class FakeContents {
    url = 'app://pixel-office/index.html'
    destroyed = false
    sent: { channel: string; payload: unknown }[] = []
    handlers = new Map<string, Handler[]>()
    getURL = (): string => this.url
    isDestroyed = (): boolean => this.destroyed
    send(channel: string, payload: unknown): void {
      this.sent.push({ channel, payload })
    }
    on(name: string, handler: Handler): this {
      this.handlers.set(name, [...(this.handlers.get(name) ?? []), handler])
      return this
    }
    emit(name: string): void {
      for (const h of this.handlers.get(name) ?? []) h()
    }
  }

  class FakeWindow {
    visible = true
    minimized = false
    destroyed = false
    webContents = new FakeContents()
    handlers = new Map<string, Handler[]>()
    isVisible = (): boolean => this.visible
    isMinimized = (): boolean => this.minimized
    isDestroyed = (): boolean => this.destroyed
    on(name: string, handler: Handler): this {
      this.handlers.set(name, [...(this.handlers.get(name) ?? []), handler])
      return this
    }
    once(name: string, handler: Handler): this {
      return this.on(name, handler)
    }
    emit(name: string): void {
      for (const h of this.handlers.get(name) ?? []) h()
    }
  }

  return {
    appHandlers,
    ipcHandlers,
    FakeWindow,
    windows: [] as InstanceType<typeof FakeWindow>[],
    reset(): void {
      appHandlers.clear()
      ipcHandlers.clear()
      this.windows.length = 0
    }
  }
})

vi.mock('electron', () => ({
  app: {
    on: (name: string, handler: (...args: unknown[]) => unknown) => {
      mock.appHandlers.set(name, [...(mock.appHandlers.get(name) ?? []), handler])
    }
  },
  BrowserWindow: { getAllWindows: () => mock.windows },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      mock.ipcHandlers.set(channel, handler)
    }
  }
}))

const { registerIpc, noArgs, replayHandleArgs, replaySeekArgs, replaySpeedArgs } =
  await import('../../src/main/ipc')

type Win = InstanceType<typeof mock.FakeWindow>

let base: string
let dir: string

beforeEach(() => {
  mock.reset()
  base = mkdtempSync(join(tmpdir(), 'pixel-replay-ipc-'))
  dir = join(base, 'recordings')
  mkdirSync(dir, { mode: 0o700 })
  const records: ReplayRecord[] = [
    { t: T0, k: 'SessionStart', s: 'rec-1', p: 'alpha' },
    { t: T0 + 1_000, k: 'PreToolUse', s: 'rec-1', p: 'alpha', tool: 'Read', u: 'r1' },
    { t: T0 + 5_000, k: 'Stop', s: 'rec-1', p: 'alpha' }
  ]
  writeFileSync(join(dir, `${DAY}.ndjson`), records.map(encodeRecord).join(''), { mode: 0o600 })
})

afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

function fakeClock(): { now: () => number; timers: ReplayTimers; advance: (ms: number) => void } {
  let now = 0
  let seq = 0
  const pending = new Map<number, { at: number; callback: () => void }>()
  return {
    now: () => now,
    timers: {
      setTimeout: (callback, ms) => {
        pending.set(++seq, { at: now + ms, callback })
        return seq
      },
      clearTimeout: (handle) => {
        pending.delete(handle as number)
      }
    },
    advance(ms) {
      const target = now + ms
      for (;;) {
        let next: [number, { at: number; callback: () => void }] | undefined
        for (const entry of pending) {
          if (entry[1].at <= target && (!next || entry[1].at < next[1].at)) next = entry
        }
        if (!next) break
        pending.delete(next[0])
        now = Math.max(now, next[1].at)
        next[1].callback()
      }
      now = target
    }
  }
}

interface Setup {
  bus: EventBus
  clock: ReturnType<typeof fakeClock>
  controller: ReplayController<unknown>
  create: (visible?: boolean) => Win
  invoke: (channel: string, win: Win, ...args: unknown[]) => unknown
  frames: (win: Win) => ReplayStatePush[]
  ended: (win: Win) => ReplayEnded[]
  liveStates: (win: Win) => OfficeState[]
  pushLive: (state: OfficeState) => void
  warns: unknown[]
}

function setup(): Setup {
  const warns: unknown[] = []
  const logger: Logger = {
    debug: () => {},
    info: () => {},
    warn: (message, meta) => warns.push([message, meta]),
    error: () => {}
  }
  let current: OfficeState = initialState()
  const stateListeners: ((s: OfficeState) => void)[] = []
  const bus = new EventBus()
  const clock = fakeClock()
  const listed: ListedSession = {
    sessionId: 'rec-1',
    days: [DAY],
    first: T0,
    last: T0 + 5_000,
    live: false
  }
  const pushes = registerIpc({
    bus,
    getStatus: async () => ({}) as never,
    appUrl: () => APP_URL,
    logger,
    hooks: {} as never,
    state: {
      getState: () => current,
      subscribe: (listener) => {
        stateListeners.push(listener)
        return () => {}
      }
    },
    counters: { snapshot: () => ({}) as never },
    prefs: { get: () => ({}) as never, set: () => ({}) as never, onChange: () => () => {} },
    mutes: { set: () => true as never, isMuted: () => false, onChange: () => () => {} },
    replay: (output) =>
      createReplayController({
        dir,
        resolve: (handle) => (handle === 3 ? listed : undefined),
        output,
        now: clock.now,
        timers: clock.timers
      })
  })
  const create = (visible = true): Win => {
    const win = new mock.FakeWindow()
    win.visible = visible
    mock.windows.push(win)
    for (const h of mock.appHandlers.get('browser-window-created') ?? []) h({}, win)
    win.webContents.emit('did-navigate')
    win.webContents.emit('did-finish-load')
    return win
  }
  const sentOn = <T>(win: Win, channel: string): T[] =>
    win.webContents.sent.filter((s) => s.channel === channel).map((s) => s.payload as T)
  return {
    bus,
    clock,
    controller: pushes.replay as ReplayController<unknown>,
    create,
    invoke: (channel, win, ...args) =>
      mock.ipcHandlers.get(channel)!(
        { sender: win.webContents, senderFrame: { url: APP_URL } },
        ...args
      ),
    frames: (win) => sentOn<ReplayStatePush>(win, IPC_CHANNELS.replayState),
    ended: (win) => sentOn<ReplayEnded>(win, IPC_CHANNELS.replayEnded),
    liveStates: (win) => sentOn<OfficeState>(win, IPC_CHANNELS.state),
    pushLive: (state) => {
      current = state
      for (const l of stateListeners) l(state)
    },
    warns
  }
}

const REPLAY_CHANNELS = [
  IPC_CHANNELS.replayStart,
  IPC_CHANNELS.replayStop,
  IPC_CHANNELS.replayPlay,
  IPC_CHANNELS.replayPause,
  IPC_CHANNELS.replaySpeed,
  IPC_CHANNELS.replaySeek
]

describe('pixel:replay-* IPC', () => {
  it('registers the six channels only with a replay factory', () => {
    setup()
    for (const channel of REPLAY_CHANNELS) expect(mock.ipcHandlers.has(channel)).toBe(true)
    mock.reset()
    registerIpc({
      bus: new EventBus(),
      getStatus: async () => ({}) as never,
      appUrl: () => APP_URL,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      hooks: {} as never,
      state: { getState: () => initialState(), subscribe: () => () => {} },
      counters: { snapshot: () => ({}) as never },
      prefs: { get: () => ({}) as never, set: () => ({}) as never, onChange: () => () => {} },
      mutes: { set: () => true as never, isMuted: () => false, onChange: () => () => {} }
    })
    for (const channel of REPLAY_CHANNELS) expect(mock.ipcHandlers.has(channel)).toBe(false)
  })

  it('refuses an untrusted sender on every channel', async () => {
    const t = setup()
    const win = t.create()
    for (const channel of REPLAY_CHANNELS) {
      for (const url of ['https://evil.example/', 'file:///tmp/x.html', undefined]) {
        expect(() =>
          mock.ipcHandlers.get(channel)!(
            { sender: win.webContents, senderFrame: url ? { url } : undefined },
            3
          )
        ).toThrow('forbidden sender')
      }
    }
    expect(t.controller.active()).toBe(false)
    expect(t.warns).toHaveLength(18)
  })

  it('validates the handle (shape rejects, unlisted is a fixed refusal) and the speed (rejects)', async () => {
    const t = setup()
    const win = t.create()
    const BAD_HANDLES = ['3', 3.5, -3, 0, null, undefined, { handle: 3 }, [3], Number.NaN, 2 ** 53]
    for (const handle of BAD_HANDLES) {
      await expect((async () => t.invoke(IPC_CHANNELS.replayStart, win, handle))()).rejects.toThrow(
        'invalid replay handle'
      )
    }
    // Rejected before the controller: nothing told, nothing read.
    expect(t.ended(win)).toEqual([])
    expect(await t.invoke(IPC_CHANNELS.replayStart, win, 4)).toEqual({
      ok: false,
      error: 'invalid'
    })
    expect(t.ended(win)).toEqual([{ reason: 'invalid' }])
    expect(await t.invoke(IPC_CHANNELS.replayStart, win, 3)).toMatchObject({ ok: true })
    for (const speed of [2, 0, '4', 16.0001, null, undefined, Number.POSITIVE_INFINITY]) {
      await expect((async () => t.invoke(IPC_CHANNELS.replaySpeed, win, speed))()).rejects.toThrow(
        'invalid replay speed'
      )
    }
    expect(await t.invoke(IPC_CHANNELS.replaySpeed, win, 16)).toBe(true)
    t.clock.advance(100)
    expect(t.frames(win).at(-1)!.speed).toBe(16)
  })

  it('invalid arguments are rejected before the handler runs (RP-US003-L2)', async () => {
    const t = setup()
    const owner = t.create()
    const other = t.create()
    expect(await t.invoke(IPC_CHANNELS.replayStart, owner, 3)).toMatchObject({ ok: true })
    // A garbage start from another window would end the owner's replay if it reached the
    // controller; it never does.
    await expect((async () => t.invoke(IPC_CHANNELS.replayStart, other, '3'))()).rejects.toThrow(
      'invalid replay handle'
    )
    expect(t.controller.active()).toBe(true)
    expect(t.ended(owner)).toEqual([])
    expect(t.ended(other)).toEqual([])
    await expect((async () => t.invoke(IPC_CHANNELS.replaySpeed, owner, 2))()).rejects.toThrow(
      'invalid replay speed'
    )
    t.clock.advance(100)
    expect(t.frames(owner).at(-1)!.speed).toBe(1)
    // No-arg channels drop whatever the renderer sends.
    expect(await t.invoke(IPC_CHANNELS.replayPause, owner, { evil: true })).toBe(true)
    expect(await t.invoke(IPC_CHANNELS.replayStop, owner, 'x', 1)).toBe(true)
    expect(t.ended(owner)).toEqual([{ reason: 'user' }])
  })

  it('the validators return only the checked arguments', () => {
    expect(noArgs()).toEqual([])
    expect(replayHandleArgs([7, 'extra'])).toEqual([7])
    expect(() => replayHandleArgs([])).toThrow('invalid replay handle')
    expect(replaySpeedArgs([4, 'extra'])).toEqual([4])
    expect(() => replaySpeedArgs(['4'])).toThrow('invalid replay speed')
    expect(replaySeekArgs([1_500.5, 'extra'])).toEqual([1_500.5])
    expect(replaySeekArgs([-3])).toEqual([-3])
    expect(() => replaySeekArgs([])).toThrow('invalid replay seek')
  })

  it('seek (US-004): a finite number only, rejected before the controller; clamped; owner only', async () => {
    const t = setup()
    const owner = t.create()
    const other = t.create()
    // No replay yet: a valid seek is just false.
    expect(await t.invoke(IPC_CHANNELS.replaySeek, owner, 1_000)).toBe(false)
    expect(await t.invoke(IPC_CHANNELS.replayStart, owner, 3)).toMatchObject({ ok: true })
    expect(await t.invoke(IPC_CHANNELS.replayPause, owner)).toBe(true)
    t.clock.advance(200)
    const seek = vi.spyOn(t.controller, 'seek')
    const BAD = [
      '1000',
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      null,
      undefined,
      true,
      { t: 1 },
      [1],
      10n
    ]
    for (const offset of BAD) {
      await expect(
        (async () => t.invoke(IPC_CHANNELS.replaySeek, owner, offset))()
      ).rejects.toThrow('invalid replay seek')
    }
    expect(seek).not.toHaveBeenCalled()
    expect(t.controller.active()).toBe(true)
    // Another window cannot move it.
    expect(await t.invoke(IPC_CHANNELS.replaySeek, other, 4_000)).toBe(false)
    expect(t.frames(other)).toEqual([])
    // Clamped to the session; the frame goes to the owner, still paused.
    expect(await t.invoke(IPC_CHANNELS.replaySeek, owner, 1e15)).toBe(true)
    t.clock.advance(100)
    expect(t.frames(owner).at(-1)).toMatchObject({ t: T0 + 5_000, playing: false })
    expect(await t.invoke(IPC_CHANNELS.replaySeek, owner, -1e15)).toBe(true)
    t.clock.advance(100)
    expect(t.frames(owner).at(-1)).toMatchObject({ t: T0, playing: false })
    expect(await t.invoke(IPC_CHANNELS.replaySeek, owner, 1_000, 'extra')).toBe(true)
    t.clock.advance(100)
    const frame = t.frames(owner).at(-1)!
    expect(frame).toMatchObject({ t: T0 + 1_000, playing: false })
    expect(frame.state.sessions['rec-1']!.agents[MAIN_AGENT_ID]!.activities?.[0]?.tool).toBe('Read')
    expect(seek).toHaveBeenLastCalledWith(owner.webContents, 1_000)
    expect(t.liveStates(owner)).toEqual([])
  })

  it('frames go to the owning window only; the live pushes are untouched', async () => {
    const t = setup()
    const owner = t.create()
    const other = t.create()
    expect(await t.invoke(IPC_CHANNELS.replayStart, owner, 3)).toMatchObject({ ok: true })
    t.clock.advance(1_500)
    expect(t.frames(owner).length).toBeGreaterThan(5)
    expect(t.frames(other)).toEqual([])
    // No live state push was caused by the replay.
    expect(t.liveStates(owner)).toEqual([])
    expect(t.liveStates(other)).toEqual([])
    // A live change still reaches both windows as `pixel:state`, without the replayed session.
    const live: OfficeState = {
      sessions: {
        'live-1': {
          id: 'live-1',
          project: 'live',
          status: 'working',
          agents: {},
          lastEventAt: 1
        }
      },
      updatedAt: 1
    }
    t.pushLive(live)
    for (const win of [owner, other]) {
      expect(t.liveStates(win).map((s) => Object.keys(s.sessions))).toEqual([['live-1']])
    }
    t.clock.advance(1_000)
    for (const frame of t.frames(owner))
      expect(Object.keys(frame.state.sessions)).toEqual(['rec-1'])
    // Control from the other window does nothing.
    expect(await t.invoke(IPC_CHANNELS.replayPause, other)).toBe(false)
    expect(await t.invoke(IPC_CHANNELS.replayStop, other)).toBe(false)
    expect(await t.invoke(IPC_CHANNELS.replayPause, owner)).toBe(true)
    expect(await t.invoke(IPC_CHANNELS.replayPlay, owner)).toBe(true)
    expect(await t.invoke(IPC_CHANNELS.replayStop, owner)).toBe(true)
    expect(t.ended(owner)).toEqual([{ reason: 'user' }])
    expect(t.ended(other)).toEqual([])
  })

  it('a hidden owner gets nothing; on show it gets the latest frame once', async () => {
    const t = setup()
    const win = t.create()
    await t.invoke(IPC_CHANNELS.replayStart, win, 3)
    const before = t.frames(win).length
    win.visible = false
    win.emit('hide')
    t.clock.advance(2_000)
    expect(t.frames(win)).toHaveLength(before)
    win.visible = true
    win.emit('show')
    expect(t.frames(win)).toHaveLength(before + 1)
    expect(t.frames(win).at(-1)).toEqual(t.controller.current())
    // A hide main missed is caught before the next frame (real state checked per push).
    win.visible = false
    t.clock.advance(1_000)
    const hidden = t.frames(win).length
    t.clock.advance(1_000)
    expect(t.frames(win)).toHaveLength(hidden)
  })

  it('the owner window closing or reloading ends the replay', async () => {
    const t = setup()
    const win = t.create()
    await t.invoke(IPC_CHANNELS.replayStart, win, 3)
    win.webContents.emit('did-navigate')
    expect(t.controller.active()).toBe(false)
    expect(t.ended(win)).toEqual([{ reason: 'window-closed' }])

    await t.invoke(IPC_CHANNELS.replayStart, win, 3)
    expect(t.controller.active()).toBe(true)
    win.destroyed = true
    win.webContents.destroyed = true
    win.emit('closed')
    expect(t.controller.active()).toBe(false)
    // Nothing is sent to a destroyed page.
    expect(t.ended(win)).toHaveLength(1)
  })
})

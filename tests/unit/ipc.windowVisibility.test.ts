// maintenance US-006: registerIpc wires the window-state reconciler into the push gate, with
// `electron` mocked (fake BrowserWindow / webContents / ipcMain). The reconciler rules themselves
// are covered in windowVisibility.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventBus } from '../../src/main/eventBus'
import type { Logger } from '../../src/main/logger'
import { initialState } from '../../src/main/state/reducer'
import { MISSED_EVENT_GRACE_MS } from '../../src/main/windowVisibility'
import { IPC_CHANNELS, type OfficeState } from '../../src/shared/types'

const APP_URL = 'app://pixel-office/index.html'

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

const { registerIpc } = await import('../../src/main/ipc')

type Win = InstanceType<typeof mock.FakeWindow>

interface Setup {
  bus: EventBus
  create: (visible?: boolean) => Win
  pushState: () => void
  getState: (win: Win, url?: string) => unknown
  states: (win: Win) => number
  events: (win: Win) => number
  mismatches: () => unknown[]
  poll: () => void
  tenxVisible: boolean[]
  select: (sessionId: string) => void
}

function setup(): Setup {
  const infos: { message: string; meta?: unknown }[] = []
  const logger: Logger = {
    debug: () => {},
    info: (message, meta) => infos.push({ message, meta }),
    warn: () => {},
    error: () => {}
  }
  let current: OfficeState = initialState()
  const stateListeners: ((s: OfficeState) => void)[] = []
  const pollListeners: (() => void)[] = []
  const tenxVisible: boolean[] = []
  const bus = new EventBus()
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
    tenx: {
      board: () => undefined,
      onChange: () => () => {},
      setVisible: (visible) => tenxVisible.push(visible),
      onPoll: (listener) => {
        pollListeners.push(listener)
        return () => {}
      }
    }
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
  const pushState = (): void => {
    current = { ...current, updatedAt: current.updatedAt + 1 }
    for (const l of stateListeners) l(current)
  }
  const getState = (win: Win, url = APP_URL): unknown =>
    mock.ipcHandlers.get(IPC_CHANNELS.getState)!({
      sender: win.webContents,
      senderFrame: { url }
    })
  const states = (win: Win): number =>
    win.webContents.sent.filter((s) => s.channel === IPC_CHANNELS.state).length
  const events = (win: Win): number =>
    win.webContents.sent.filter((s) => s.channel === IPC_CHANNELS.event).length
  const mismatches = (): unknown[] =>
    infos.filter((i) => i.message === 'window visibility event mismatch').map((i) => i.meta)
  const poll = (): void => {
    for (const l of pollListeners) l()
  }
  return {
    bus,
    create,
    pushState,
    getState,
    states,
    events,
    mismatches,
    poll,
    tenxVisible,
    select: (sessionId) => pushes.selectSession(sessionId)
  }
}

const event = { type: 'x' } as never

beforeEach(() => {
  mock.reset()
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('registerIpc: push gate follows the real window state', () => {
  it('a hide event while the window is visible keeps pushes flowing and logs one line', () => {
    const t = setup()
    const win = t.create()
    win.emit('hide')
    win.emit('hide')
    t.pushState()
    t.bus.emit('event', event)
    expect(t.states(win)).toBe(1)
    expect(t.events(win)).toBe(1)
    expect(t.tenxVisible).toEqual([true])
    expect(t.mismatches()).toEqual([{ event: 'hide', visible: true, minimized: false }])
  })

  it('a blur on a visible window does not gate it', () => {
    const t = setup()
    const win = t.create()
    win.emit('blur')
    t.pushState()
    expect(t.states(win)).toBe(1)
    expect(t.mismatches()).toEqual([])
  })

  it('a minimised window that reports isVisible() stays hidden', () => {
    const t = setup()
    const win = t.create()
    win.minimized = true
    win.emit('minimize')
    win.emit('show')
    void t.getState(win)
    t.pushState()
    expect(t.states(win)).toBe(0)
    expect(t.tenxVisible).toEqual([true, false])
  })

  it('getState from a visible window the gate thought hidden: snapshot + replay, then live', async () => {
    const t = setup()
    const win = t.create()
    win.visible = false
    win.emit('hide')
    t.bus.emit('event', event)
    t.pushState()
    expect(t.states(win)).toBe(0)
    win.visible = true // shown, but neither `show` nor `restore` reached main
    const answer = (await t.getState(win)) as OfficeState
    expect(answer.sessions).toEqual({})
    expect(t.states(win)).toBe(1) // the un-gate snapshot
    expect(t.events(win)).toBe(1) // the missed event, replayed
    t.pushState()
    t.bus.emit('event', event)
    expect(t.states(win)).toBe(2)
    expect(t.events(win)).toBe(2)
    expect(t.tenxVisible).toEqual([true, false, true])
    vi.advanceTimersByTime(MISSED_EVENT_GRACE_MS)
    expect(t.mismatches()).toEqual([{ event: 'getState', visible: true, minimized: false }])
  })

  it('getState from a hidden window changes nothing', async () => {
    const t = setup()
    const win = t.create()
    win.visible = false
    win.emit('hide')
    await t.getState(win)
    t.pushState()
    expect(t.states(win)).toBe(0)
    expect(t.tenxVisible).toEqual([true, false])
    expect(t.mismatches()).toEqual([])
  })

  it('an untrusted getState is refused and does not touch the gate', async () => {
    const t = setup()
    const win = t.create()
    win.visible = false
    win.emit('hide')
    win.visible = true
    expect(() => t.getState(win, 'https://evil.test/')).toThrow('forbidden sender')
    expect(t.states(win)).toBe(0)
    expect(t.tenxVisible).toEqual([true, false])
  })

  it('win.hide() without a hide event: the next 10x poll tick gates it (TX-3)', () => {
    const t = setup()
    const win = t.create()
    win.visible = false
    t.poll()
    expect(t.tenxVisible).toEqual([true, false])
    vi.advanceTimersByTime(MISSED_EVENT_GRACE_MS)
    expect(t.mismatches()).toEqual([{ event: 'poll', visible: false, minimized: false }])
  })

  it('win.hide() without a hide event: the next state push is held', () => {
    const t = setup()
    const win = t.create()
    win.visible = false
    t.pushState()
    expect(t.states(win)).toBe(0)
    expect(t.tenxVisible).toEqual([true, false])
  })

  it('a closed window is forgotten (no reconcile on a destroyed window)', () => {
    const t = setup()
    const win = t.create()
    win.emit('closed')
    win.destroyed = true
    win.isVisible = () => {
      throw new Error('Object has been destroyed')
    }
    expect(() => t.poll()).not.toThrow()
    expect(() => t.pushState()).not.toThrow()
  })

  it('a tray / notification click: snapshot and replay reach the shown window before ui:select', () => {
    const t = setup()
    const win = t.create()
    win.visible = false
    win.emit('hide')
    t.bus.emit('event', event)
    t.pushState()
    win.visible = true // main called show(); macOS sends `show` / `focus` later
    t.select('delta')
    expect(win.webContents.sent.map((s) => s.channel)).toEqual([
      IPC_CHANNELS.state,
      IPC_CHANNELS.event,
      IPC_CHANNELS.uiSelect
    ])
    win.emit('focus') // the late event explains the flip: nothing logged
    win.emit('show')
    vi.advanceTimersByTime(MISSED_EVENT_GRACE_MS)
    expect(t.mismatches()).toEqual([])
  })
})

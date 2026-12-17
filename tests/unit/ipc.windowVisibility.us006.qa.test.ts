// maintenance US-006 QA: trust boundary, multi-window and lifecycle edges of the window-state
// reconciler wiring in registerIpc (harness copied from ipc.windowVisibility.test.ts: `electron`
// mocked with a fake BrowserWindow / webContents / ipcMain).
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
  infos: { message: string; meta?: unknown }[]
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
    select: (sessionId) => pushes.selectSession(sessionId),
    infos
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

describe('US-006 QA: registerIpc reconcile edges', () => {
  it('getState from a trusted page that is not a tracked window answers and touches no gate', async () => {
    const t = setup()
    const win = t.create()
    win.visible = false
    win.emit('hide')
    win.visible = true
    const stray = new mock.FakeWindow() // never announced via browser-window-created
    const answer = (await mock.ipcHandlers.get(IPC_CHANNELS.getState)!({
      sender: stray.webContents,
      senderFrame: { url: APP_URL }
    })) as OfficeState
    expect(answer.sessions).toEqual({})
    expect(t.states(win)).toBe(0)
    expect(t.tenxVisible).toEqual([true, false])
  })

  it('getState un-gates only the sender window, not another hidden one', async () => {
    const t = setup()
    const a = t.create()
    const b = t.create()
    for (const w of [a, b]) {
      w.visible = false
      w.emit('hide')
    }
    a.visible = true
    b.visible = true // also really visible, but it did not ask
    await t.getState(a)
    expect(t.states(a)).toBe(1)
    expect(t.states(b)).toBe(0)
  })

  it('an untrusted getState on a window the gate thought hidden leaves no mismatch line either', async () => {
    const t = setup()
    const win = t.create()
    win.visible = false
    win.emit('hide')
    win.visible = true
    expect(() => t.getState(win, 'https://evil.test/')).toThrow('forbidden sender')
    expect(() => t.getState(win, '')).toThrow('forbidden sender')
    vi.advanceTimersByTime(MISSED_EVENT_GRACE_MS * 2)
    expect(t.mismatches()).toEqual([])
  })

  it('a window destroyed before its closed event is skipped by every trigger', async () => {
    const t = setup()
    const win = t.create()
    win.destroyed = true
    win.isVisible = () => {
      throw new Error('Object has been destroyed')
    }
    expect(() => t.poll()).not.toThrow()
    expect(() => t.pushState()).not.toThrow()
    expect(() => t.select('s')).not.toThrow()
    expect(() => win.emit('blur')).not.toThrow()
    await expect(Promise.resolve(t.getState(win))).resolves.toBeDefined()
  })

  it('a pending mismatch whose window is destroyed meanwhile is dropped without throwing', () => {
    const t = setup()
    const win = t.create()
    win.visible = false
    t.poll() // claimless flip: report pending for the grace period
    win.emit('closed')
    win.isVisible = () => {
      throw new Error('Object has been destroyed')
    }
    expect(() => vi.advanceTimersByTime(MISSED_EVENT_GRACE_MS)).not.toThrow()
    expect(t.mismatches()).toEqual([])
  })

  it('a push that finds the window visible again un-gates it (state reaches it, exactly 1 send)', () => {
    const t = setup()
    const win = t.create()
    win.visible = false
    win.emit('hide')
    win.visible = true // shown with no show / restore / focus reaching main
    t.pushState()
    // US-010 (m1): the un-gate snapshot is that push's state; the push itself is not sent again.
    expect(t.states(win)).toBe(1)
    expect(t.tenxVisible).toEqual([true, false, true])
  })

  it('US-010 m1: the single send carries the pushed state; another visible window gets the push once', () => {
    const t = setup()
    const hidden = t.create()
    const shown = t.create()
    hidden.visible = false
    hidden.emit('hide')
    hidden.visible = true
    t.pushState()
    expect(t.states(hidden)).toBe(1)
    expect(t.states(shown)).toBe(1)
    const last = (w: Win): unknown =>
      w.webContents.sent.filter((s) => s.channel === IPC_CHANNELS.state).at(-1)?.payload
    expect((last(hidden) as OfficeState).updatedAt).toBe((last(shown) as OfficeState).updatedAt)
    t.pushState()
    expect(t.states(hidden)).toBe(2)
    expect(t.states(shown)).toBe(2)
  })

  it('a minimised window with isVisible() true is never un-gated by getState, push, poll or select', async () => {
    const t = setup()
    const win = t.create()
    win.minimized = true
    win.emit('minimize')
    await t.getState(win)
    t.pushState()
    t.poll()
    t.select('s')
    t.bus.emit('event', event)
    expect(t.states(win)).toBe(0)
    expect(t.events(win)).toBe(0)
    // ui:select itself is not gated (ADR-006 decision 2)
    expect(win.webContents.sent.map((s) => s.channel)).toEqual([IPC_CHANNELS.uiSelect])
    expect(t.tenxVisible).toEqual([true, false])
  })

  it('selectSession on an already visible window sends ui:select only (no extra snapshot)', () => {
    const t = setup()
    const win = t.create()
    t.select('a')
    t.select('b')
    expect(win.webContents.sent.map((s) => s.channel)).toEqual([
      IPC_CHANNELS.uiSelect,
      IPC_CHANNELS.uiSelect
    ])
  })

  it('poll ticks on a visible window cause no sends and no tenx flips (no storm)', () => {
    const t = setup()
    const win = t.create()
    for (let i = 0; i < 50; i++) t.poll()
    expect(win.webContents.sent).toEqual([])
    expect(t.tenxVisible).toEqual([true])
  })

  it('occlusion pattern (hide while visible, then show): one re-run snapshot per show, bounded', () => {
    // On macOS a fully covered window can get `hide` while isVisible() stays true and `show`
    // when uncovered. The hide is ignored (AC1); the show re-runs the show transition once.
    const t = setup()
    const win = t.create()
    for (let i = 0; i < 5; i++) {
      win.emit('hide')
      vi.advanceTimersByTime(MISSED_EVENT_GRACE_MS)
      win.emit('show')
    }
    expect(t.states(win)).toBe(5)
    expect(t.tenxVisible.length).toBe(1 + 2 * 5)
    expect(t.mismatches()).toEqual([{ event: 'hide', visible: true, minimized: false }])
  })
})

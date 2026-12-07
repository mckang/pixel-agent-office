// glanceability US-004: the Electron notification sink (title/body, click, GC-safe references,
// unsupported systems) and the preload's `pixel:ui-select` queue (QA m2), with `electron`
// mocked: these modules are Electron-side, the rest of the logic is covered in notify.test.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { NotificationFailureReason } from '../../src/main/notify'
import { IPC_CHANNELS, type PixelOfficeApi } from '../../src/shared/types'

const mock = vi.hoisted(() => {
  type Handler = (...args: unknown[]) => void
  const ipcHandlers = new Map<string, Handler[]>()
  const exposed: Record<string, unknown> = {}
  const created: FakeNotification[] = []
  let supported = true
  let showThrows = false

  class FakeNotification {
    readonly options: Record<string, unknown>
    readonly handlers = new Map<string, Handler>()
    shown = 0
    constructor(options: Record<string, unknown>) {
      this.options = options
      created.push(this)
    }
    static isSupported(): boolean {
      return supported
    }
    on(name: string, handler: Handler): this {
      this.handlers.set(name, handler)
      return this
    }
    show(): void {
      if (showThrows) throw new Error('show refused /secret/path')
      this.shown++
    }
    emit(name: string, ...args: unknown[]): void {
      this.handlers.get(name)?.({}, ...args)
    }
  }

  return {
    ipcHandlers,
    exposed,
    created,
    FakeNotification,
    setSupported: (value: boolean) => {
      supported = value
    },
    setShowThrows: (value: boolean) => {
      showThrows = value
    },
    send: (channel: string, payload: unknown) => {
      for (const handler of ipcHandlers.get(channel) ?? []) handler({}, payload)
    }
  }
})

vi.mock('electron', () => ({
  Notification: mock.FakeNotification,
  ipcRenderer: {
    on: (channel: string, handler: (...args: unknown[]) => void) => {
      const list = mock.ipcHandlers.get(channel) ?? []
      list.push(handler)
      mock.ipcHandlers.set(channel, list)
    },
    removeListener: () => undefined,
    invoke: () => Promise.resolve(undefined)
  },
  contextBridge: {
    exposeInMainWorld: (key: string, value: unknown) => {
      mock.exposed[key] = value
    }
  }
}))

describe('createElectronNotificationSink', () => {
  beforeEach(() => {
    mock.created.length = 0
    mock.setSupported(true)
    mock.setShowThrows(false)
  })

  // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
  const outcomeSpy = () => ({
    shown: vi.fn<() => void>(),
    failed: vi.fn<(reason: NotificationFailureReason) => void>()
  })

  it('shows `new Notification({ title, body, silent: false })`; click runs onClick once', async () => {
    const { createElectronNotificationSink } = await import('../../src/main/notifyView')
    const outcome = outcomeSpy()
    const sink = createElectronNotificationSink(outcome)
    expect(outcome.failed).not.toHaveBeenCalled()
    const onClick = vi.fn()
    sink({ title: 'Approval needed', body: 'acme — Bash' }, onClick)
    expect(mock.created).toHaveLength(1)
    const [notification] = mock.created
    expect(notification!.options).toEqual({
      title: 'Approval needed',
      body: 'acme — Bash',
      silent: false
    })
    expect(notification!.shown).toBe(1)
    notification!.emit('click')
    expect(onClick).toHaveBeenCalledTimes(1)
    notification!.emit('show')
    expect(outcome.shown).toHaveBeenCalledTimes(1)
    // maintenance US-004: the OS error text is never passed on, only the reason code.
    notification!.emit('failed', 'denied /secret/path')
    expect(outcome.failed.mock.calls).toEqual([['failed']])
  })

  it('maintenance US-004: show() throwing is contained and reported as show-threw', async () => {
    const { createElectronNotificationSink } = await import('../../src/main/notifyView')
    mock.setShowThrows(true)
    const outcome = outcomeSpy()
    const sink = createElectronNotificationSink(outcome)
    expect(() => sink({ title: 't', body: 'b' }, () => undefined)).not.toThrow()
    expect(outcome.failed.mock.calls).toEqual([['show-threw']])
    expect(outcome.shown).not.toHaveBeenCalled()
  })

  it('unsupported system: reported at creation and on each attempt, nothing shown', async () => {
    const { createElectronNotificationSink } = await import('../../src/main/notifyView')
    mock.setSupported(false)
    const outcome = outcomeSpy()
    const sink = createElectronNotificationSink(outcome)
    expect(outcome.failed.mock.calls).toEqual([['unsupported']])
    sink({ title: 't', body: 'b' }, () => undefined)
    sink({ title: 't', body: 'b' }, () => undefined)
    expect(mock.created).toHaveLength(0)
    expect(outcome.failed.mock.calls).toEqual([['unsupported'], ['unsupported'], ['unsupported']])
  })

  it('maintenance US-004: with health, any number of failures log exactly one warn line', async () => {
    const { createElectronNotificationSink } = await import('../../src/main/notifyView')
    const { createNotificationHealth } = await import('../../src/main/notify')
    const warn = vi.fn()
    const health = createNotificationHealth({ warn })
    const sink = createElectronNotificationSink(health)
    sink({ title: 't', body: 'b' }, () => undefined)
    sink({ title: 't', body: 'b' }, () => undefined)
    mock.created[0]!.emit('failed', 'denied')
    mock.created[1]!.emit('failed', 'denied')
    expect(warn.mock.calls).toEqual([['notifications blocked or failed', { reason: 'failed' }]])
    expect(health.blocked()).toBe(true)
    sink({ title: 't', body: 'b' }, () => undefined)
    mock.created[2]!.emit('show')
    expect(health.blocked()).toBe(false)
  })
})

describe('preload onSelectSession (QA m2)', () => {
  it('holds the latest request until a subscriber comes, then delivers live', async () => {
    // Pushed before the page subscribed (e.g. right after `did-finish-load` of a new window).
    await import('../../src/preload/index')
    const api = mock.exposed['pixelOffice'] as PixelOfficeApi
    expect(api).toBeDefined()
    mock.send(IPC_CHANNELS.uiSelect, { sessionId: 'old' })
    mock.send(IPC_CHANNELS.uiSelect, { sessionId: 'latest' })

    const first: string[] = []
    const off = api.onSelectSession((request) => first.push(request.sessionId))
    expect(first).toEqual(['latest'])
    mock.send(IPC_CHANNELS.uiSelect, { sessionId: 'live' })
    expect(first).toEqual(['latest', 'live'])

    // Handed over once: a second subscriber does not get the old request again.
    const second: string[] = []
    const offSecond = api.onSelectSession((request) => second.push(request.sessionId))
    expect(second).toEqual([])
    off()
    offSecond()

    // No subscriber again (StrictMode re-subscribe, reload): queued for the next one.
    mock.send(IPC_CHANNELS.uiSelect, { sessionId: 'between' })
    const throwing = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const third: string[] = []
    api.onSelectSession(() => {
      throw new Error('boom')
    })
    api.onSelectSession((request) => third.push(request.sessionId))
    // The first (throwing) subscriber took the pending request; the error was contained.
    expect(throwing).toHaveBeenCalled()
    mock.send(IPC_CHANNELS.uiSelect, { sessionId: 'after' })
    expect(third).toEqual(['after'])
    throwing.mockRestore()
  })
})

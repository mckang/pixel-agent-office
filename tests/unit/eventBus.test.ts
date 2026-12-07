import { describe, expect, it, vi } from 'vitest'
import { EventBus } from '../../src/main/eventBus'
import type { IngestEvent } from '../../src/shared/types'

const EVENT: IngestEvent = {
  kind: 'Stop',
  name: 'Stop',
  sessionId: 's',
  project: 'p',
  receivedAt: 1
}

describe('EventBus', () => {
  it('delivers events and status to their own listeners', () => {
    const bus = new EventBus()
    const onEvent = vi.fn()
    const onStatus = vi.fn()
    bus.on('event', onEvent)
    bus.on('status', onStatus)
    bus.emit('event', EVENT)
    const status = {
      state: 'listening',
      tcp: { state: 'listening', host: '127.0.0.1', port: 1234 }
    } as const
    bus.emit('status', status)
    expect(onEvent).toHaveBeenCalledExactlyOnceWith(EVENT)
    expect(onStatus).toHaveBeenCalledExactlyOnceWith(status)
  })

  it('unsubscribes', () => {
    const bus = new EventBus()
    const listener = vi.fn()
    const off = bus.on('event', listener)
    off()
    bus.emit('event', EVENT)
    expect(listener).not.toHaveBeenCalled()
    expect(bus.listenerCount('event')).toBe(0)
  })

  it('isolates a throwing listener and reports the error', () => {
    const onError = vi.fn()
    const bus = new EventBus(onError)
    const after = vi.fn()
    bus.on('event', () => {
      throw new Error('boom')
    })
    bus.on('event', after)
    expect(() => bus.emit('event', EVENT)).not.toThrow()
    expect(after).toHaveBeenCalledOnce()
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 'event')
  })
})

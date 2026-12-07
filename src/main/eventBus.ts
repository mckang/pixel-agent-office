// Small typed in-process event bus (server -> IPC, later -> session state). Electron-free.
import type { IngestEvent, ServerStatus } from '../shared/types'

export interface BusEvents {
  event: IngestEvent
  status: ServerStatus
}

export type BusListener<K extends keyof BusEvents> = (payload: BusEvents[K]) => void

export class EventBus {
  private readonly listeners: { [K in keyof BusEvents]: Set<BusListener<K>> } = {
    event: new Set(),
    status: new Set()
  }

  private readonly onListenerError: (error: unknown, name: keyof BusEvents) => void

  /** @param onListenerError called when a listener throws; other listeners still run. */
  constructor(onListenerError: (error: unknown, name: keyof BusEvents) => void = () => {}) {
    this.onListenerError = onListenerError
  }

  /** Subscribe; returns an unsubscribe function. */
  on<K extends keyof BusEvents>(name: K, listener: BusListener<K>): () => void {
    this.listeners[name].add(listener)
    return () => {
      this.listeners[name].delete(listener)
    }
  }

  emit<K extends keyof BusEvents>(name: K, payload: BusEvents[K]): void {
    for (const listener of [...this.listeners[name]]) {
      try {
        listener(payload)
      } catch (error) {
        this.onListenerError(error, name)
      }
    }
  }

  listenerCount(name: keyof BusEvents): number {
    return this.listeners[name].size
  }
}

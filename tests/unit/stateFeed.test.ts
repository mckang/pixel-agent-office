// office-life US-001 AC4 (absorbs office-renderer m14): the renderer's one state feed keeps only
// the latest snapshot while the page is hidden and hands it to every subscriber on show.
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OfficeState } from '../../src/shared/types'
import { createStateFeed, type StateFeedSources } from '../../src/renderer/ui/stateFeed'

function snapshot(updatedAt: number): OfficeState {
  return { sessions: {}, updatedAt }
}

function fakeSources(initial: Promise<OfficeState> = new Promise(() => {})): {
  sources: StateFeedSources
  push: (state: OfficeState) => void
  setVisible: (visible: boolean) => void
  calls: { onState: number; getState: number }
} {
  let push: ((state: OfficeState) => void) | undefined
  const visibility = new Set<() => void>()
  let visible = true
  const calls = { onState: 0, getState: 0 }
  return {
    sources: {
      onState: (callback) => {
        calls.onState++
        push = callback
        return () => {
          push = undefined
        }
      },
      getState: () => {
        calls.getState++
        return initial
      },
      visible: () => visible,
      onVisibility: (callback) => {
        visibility.add(callback)
        return () => visibility.delete(callback)
      }
    },
    push: (state) => push?.(state),
    setVisible: (next) => {
      visible = next
      for (const callback of [...visibility]) callback()
    },
    calls
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('createStateFeed', () => {
  it('subscribes to main once and asks getState once, however many consumers', () => {
    const fake = fakeSources()
    const feed = createStateFeed(fake.sources)
    expect(fake.calls).toEqual({ onState: 0, getState: 0 })
    const a = vi.fn()
    const b = vi.fn()
    feed.subscribe(a)
    feed.subscribe(b)
    feed.subscribe(vi.fn())
    expect(fake.calls).toEqual({ onState: 1, getState: 1 })
    const s1 = snapshot(1)
    fake.push(s1)
    expect(a).toHaveBeenCalledWith(s1)
    expect(b).toHaveBeenCalledWith(s1)
    expect(feed.latest()).toBe(s1)
  })

  it('visible: every snapshot is delivered at once, in order', () => {
    const fake = fakeSources()
    const feed = createStateFeed(fake.sources)
    const seen: number[] = []
    feed.subscribe((s) => seen.push(s.updatedAt))
    for (let i = 1; i <= 5; i++) fake.push(snapshot(i))
    expect(seen).toEqual([1, 2, 3, 4, 5])
  })

  it('a late subscriber gets the latest snapshot at once', () => {
    const fake = fakeSources()
    const feed = createStateFeed(fake.sources)
    feed.subscribe(vi.fn())
    const s2 = snapshot(2)
    fake.push(snapshot(1))
    fake.push(s2)
    const late = vi.fn()
    feed.subscribe(late)
    expect(late).toHaveBeenCalledTimes(1)
    expect(late).toHaveBeenCalledWith(s2)
  })

  it('hidden: keeps only the latest (no deliveries), delivers it once on show', () => {
    const fake = fakeSources()
    const feed = createStateFeed(fake.sources)
    const seen: number[] = []
    feed.subscribe((s) => seen.push(s.updatedAt))
    fake.push(snapshot(1))
    fake.setVisible(false)
    for (let i = 2; i <= 50; i++) fake.push(snapshot(i))
    expect(seen).toEqual([1])
    // `latest()` stays current while hidden (cheap attention checks, e.g. sound in US-008).
    expect(feed.latest()?.updatedAt).toBe(50)
    fake.setVisible(true)
    expect(seen).toEqual([1, 50])
    // A second visibility signal without a newer snapshot repeats nothing.
    fake.setVisible(true)
    expect(seen).toEqual([1, 50])
    fake.push(snapshot(51))
    expect(seen).toEqual([1, 50, 51])
  })

  it('hidden without new snapshots: showing delivers nothing', () => {
    const fake = fakeSources()
    const feed = createStateFeed(fake.sources)
    const listener = vi.fn()
    feed.subscribe(listener)
    fake.push(snapshot(1))
    fake.setVisible(false)
    fake.setVisible(true)
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('a subscriber added while hidden gets the latest on show, not before', () => {
    const fake = fakeSources()
    const feed = createStateFeed(fake.sources)
    feed.subscribe(vi.fn())
    fake.push(snapshot(1))
    fake.setVisible(false)
    const late = vi.fn()
    feed.subscribe(late)
    fake.push(snapshot(2))
    expect(late).not.toHaveBeenCalled()
    fake.setVisible(true)
    expect(late).toHaveBeenCalledTimes(1)
    expect(late.mock.calls[0]![0].updatedAt).toBe(2)
  })

  it('unsubscribed listeners get nothing more', () => {
    const fake = fakeSources()
    const feed = createStateFeed(fake.sources)
    const listener = vi.fn()
    const stop = feed.subscribe(listener)
    fake.push(snapshot(1))
    stop()
    fake.push(snapshot(2))
    fake.setVisible(false)
    fake.push(snapshot(3))
    fake.setVisible(true)
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('uses getState until the first push; a push always wins over a late getState answer', async () => {
    let resolve!: (state: OfficeState) => void
    const fake = fakeSources(new Promise((done) => (resolve = done)))
    const feed = createStateFeed(fake.sources)
    const seen: number[] = []
    feed.subscribe((s) => seen.push(s.updatedAt))
    fake.push(snapshot(7))
    resolve(snapshot(3))
    await Promise.resolve()
    await Promise.resolve()
    expect(seen).toEqual([7])
    expect(feed.latest()?.updatedAt).toBe(7)

    const fake2 = fakeSources(Promise.resolve(snapshot(4)))
    const feed2 = createStateFeed(fake2.sources)
    const seen2: number[] = []
    feed2.subscribe((s) => seen2.push(s.updatedAt))
    await Promise.resolve()
    await Promise.resolve()
    expect(seen2).toEqual([4])
  })

  it('getState answered while hidden is held until show', async () => {
    const fake = fakeSources(Promise.resolve(snapshot(4)))
    fake.setVisible(false)
    const feed = createStateFeed(fake.sources)
    const listener = vi.fn()
    feed.subscribe(listener)
    await Promise.resolve()
    await Promise.resolve()
    expect(listener).not.toHaveBeenCalled()
    expect(feed.latest()?.updatedAt).toBe(4)
    fake.setVisible(true)
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('a throwing listener does not stop the others', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const fake = fakeSources()
    const feed = createStateFeed(fake.sources)
    feed.subscribe(() => {
      throw new Error('boom')
    })
    const other = vi.fn()
    feed.subscribe(other)
    fake.push(snapshot(1))
    expect(other).toHaveBeenCalledTimes(1)
    expect(console.error).toHaveBeenCalledWith(
      '[pixel-office] state listener failed',
      expect.any(Error)
    )
  })

  it('a failing getState is logged and the feed keeps working', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const fake = fakeSources(Promise.reject(new Error('ipc down')))
    const feed = createStateFeed(fake.sources)
    const listener = vi.fn()
    feed.subscribe(listener)
    await Promise.resolve()
    await Promise.resolve()
    expect(console.error).toHaveBeenCalledWith('[pixel-office] getState failed', expect.any(Error))
    fake.push(snapshot(1))
    expect(listener).toHaveBeenCalledTimes(1)
  })
})

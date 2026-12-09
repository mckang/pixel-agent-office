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

  describe('getState on becoming visible (ADR-006 missed show, OL-SRE-3)', () => {
    /** Sources whose getState answers are resolved by hand, in any order. */
    function manualSources(): {
      fake: ReturnType<typeof fakeSources>
      answers: ((state: OfficeState) => void)[]
    } {
      const answers: ((state: OfficeState) => void)[] = []
      const fake = fakeSources()
      fake.sources.getState = () => {
        fake.calls.getState++
        return new Promise((done) => answers.push(done))
      }
      return { fake, answers }
    }
    const flushPromises = async (): Promise<void> => {
      for (let i = 0; i < 3; i++) await Promise.resolve()
    }

    it('a missed show (no push after it): the visible fetch brings the office up to date', async () => {
      const { fake, answers } = manualSources()
      const feed = createStateFeed(fake.sources)
      const seen: number[] = []
      feed.subscribe((s) => seen.push(s.updatedAt))
      answers[0]!(snapshot(1))
      await flushPromises()
      expect(seen).toEqual([1])

      // Hidden: main gates its pushes, then misses the show → no push arrives.
      fake.setVisible(false)
      expect(fake.calls.getState).toBe(1)
      fake.setVisible(true)
      expect(fake.calls.getState).toBe(2)
      answers[1]!(snapshot(5))
      await flushPromises()
      expect(seen).toEqual([1, 5])
      expect(feed.latest()?.updatedAt).toBe(5)
    })

    it('a push that arrives after the request wins over its answer', async () => {
      const { fake, answers } = manualSources()
      const feed = createStateFeed(fake.sources)
      const seen: number[] = []
      feed.subscribe((s) => seen.push(s.updatedAt))
      answers[0]!(snapshot(1))
      await flushPromises()
      fake.setVisible(false)
      fake.setVisible(true)
      fake.push(snapshot(9)) // main's replay on show
      answers[1]!(snapshot(8)) // answered later, but older than the push
      await flushPromises()
      expect(seen).toEqual([1, 9])
      expect(feed.latest()?.updatedAt).toBe(9)
    })

    it('answers out of order: an older request never overwrites a newer answer', async () => {
      const { fake, answers } = manualSources()
      const feed = createStateFeed(fake.sources)
      const seen: number[] = []
      feed.subscribe((s) => seen.push(s.updatedAt))
      fake.setVisible(false)
      fake.setVisible(true)
      expect(answers).toHaveLength(2)
      answers[1]!(snapshot(6))
      await flushPromises()
      answers[0]!(snapshot(2))
      await flushPromises()
      expect(seen).toEqual([6])
    })

    it('ordered by updatedAt: an older in-flight push arriving after a newer answer is kept out', async () => {
      const { fake, answers } = manualSources()
      const feed = createStateFeed(fake.sources)
      const seen: number[] = []
      feed.subscribe((s) => seen.push(s.updatedAt))
      answers[0]!(snapshot(1))
      await flushPromises()
      fake.setVisible(false)
      fake.setVisible(true)
      fake.push(snapshot(2)) // sent before the hide, arrives after the show's request
      answers[1]!(snapshot(3)) // main missed the show: only the answer brings state 3
      await flushPromises()
      expect(seen).toEqual([1, 2, 3])
      expect(feed.latest()?.updatedAt).toBe(3)
    })

    it('an answer with the same updatedAt is applied (a mute change keeps the stamp)', async () => {
      const { fake, answers } = manualSources()
      const feed = createStateFeed(fake.sources)
      const seen: OfficeState[] = []
      feed.subscribe((s) => seen.push(s))
      fake.push(snapshot(4))
      fake.setVisible(false)
      fake.setVisible(true)
      const muted = snapshot(4)
      answers[1]!(muted)
      await flushPromises()
      expect(feed.latest()).toBe(muted)
      expect(seen[seen.length - 1]).toBe(muted)
    })

    it('nothing while hidden, one request per hidden → visible transition', () => {
      const { fake } = manualSources()
      const feed = createStateFeed(fake.sources)
      feed.subscribe(vi.fn())
      expect(fake.calls.getState).toBe(1)
      fake.setVisible(false)
      fake.setVisible(false)
      expect(fake.calls.getState).toBe(1)
      fake.setVisible(true)
      fake.setVisible(true) // a visibility event without a change
      expect(fake.calls.getState).toBe(2)
    })

    it('a failing visible fetch is logged; pushes keep working', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const fake = fakeSources(Promise.reject(new Error('ipc down')))
      const feed = createStateFeed(fake.sources)
      const listener = vi.fn()
      feed.subscribe(listener)
      fake.setVisible(false)
      fake.setVisible(true)
      await flushPromises()
      expect(console.error).toHaveBeenCalledWith(
        '[pixel-office] getState failed',
        expect.any(Error)
      )
      fake.push(snapshot(1))
      expect(listener).toHaveBeenCalledTimes(1)
    })
  })
})

import { describe, expect, it } from 'vitest'
import { createPushGate, type PushGate, type PushTarget } from '../../src/main/pushGate'

type Sent = { kind: 'state'; value: number } | { kind: 'event'; value: string }
type FakeTarget = PushTarget<number, string> & { sent: Sent[]; ok: boolean }

interface Setup {
  gate: PushGate<number, string>
  gaps: number[]
  target: (trusted?: boolean) => FakeTarget
  snapshots: () => number
  setState: (value: number) => void
}

function setup(bufferSize = 5): Setup {
  let current = 0
  const gaps: number[] = []
  let snapshots = 0
  const gate = createPushGate<number, string>({
    bufferSize,
    snapshot: () => {
      snapshots++
      return current
    },
    onGap: (dropped) => gaps.push(dropped)
  })
  const target = (trusted = true): FakeTarget => {
    const sent: Sent[] = []
    const t: FakeTarget = {
      sent,
      ok: trusted,
      trusted: () => t.ok,
      sendState: (value) => sent.push({ kind: 'state', value }),
      sendEvent: (value) => sent.push({ kind: 'event', value })
    }
    return t
  }
  return {
    gate,
    gaps,
    target,
    snapshots: () => snapshots,
    setState: (value: number) => {
      current = value
      gate.state(() => value)
    }
  }
}

const events = (sent: Sent[]): string[] =>
  sent.filter((s) => s.kind === 'event').map((s) => s.value)

describe('push gate', () => {
  it('pushes state and events live to a loaded, visible window', () => {
    const { gate, target, setState } = setup()
    const t = target()
    const handle = gate.add(t, true)
    handle.loaded()
    gate.event('a')
    setState(1)
    gate.event('b')
    expect(t.sent).toEqual([
      { kind: 'event', value: 'a' },
      { kind: 'state', value: 1 },
      { kind: 'event', value: 'b' }
    ])
  })

  it('replays the buffer on load, then live events only', () => {
    const { gate, target } = setup()
    gate.event('a')
    gate.event('b')
    const t = target()
    const handle = gate.add(t, true)
    gate.event('c') // before the page has loaded: not sent live
    handle.loaded()
    gate.event('d')
    expect(events(t.sent)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('sends nothing while hidden; on show: snapshot, missed events in order, then live', () => {
    const { gate, target, setState, gaps } = setup()
    const t = target()
    const handle = gate.add(t, true)
    handle.loaded()
    gate.event('a')
    handle.setVisible(false)
    t.sent.length = 0
    setState(1)
    gate.event('b')
    setState(2)
    gate.event('c')
    expect(t.sent).toEqual([])
    handle.setVisible(true)
    gate.event('d')
    expect(t.sent).toEqual([
      { kind: 'state', value: 2 },
      { kind: 'event', value: 'b' },
      { kind: 'event', value: 'c' },
      { kind: 'event', value: 'd' }
    ])
    expect(gaps).toEqual([])
  })

  it('ignores a repeated show (show + restore + focus) and a repeated hide', () => {
    const { gate, target, setState } = setup()
    const t = target()
    const handle = gate.add(t, true)
    handle.loaded()
    handle.setVisible(false)
    handle.setVisible(false)
    setState(1)
    gate.event('a')
    handle.setVisible(true)
    handle.setVisible(true)
    handle.setVisible(true)
    expect(t.sent).toEqual([
      { kind: 'state', value: 1 },
      { kind: 'event', value: 'a' }
    ])
  })

  it('a second hide/show cycle replays only what was missed since the first show', () => {
    const { gate, target } = setup()
    const t = target()
    const handle = gate.add(t, true)
    handle.loaded()
    handle.setVisible(false)
    gate.event('a')
    handle.setVisible(true)
    gate.event('b')
    handle.setVisible(false)
    gate.event('c')
    handle.setVisible(true)
    expect(events(t.sent)).toEqual(['a', 'b', 'c'])
    expect(t.sent.filter((s) => s.kind === 'state')).toHaveLength(2)
  })

  it('replays what the buffer still holds and reports the gap when more was missed', () => {
    const { gate, target, gaps } = setup(3)
    const t = target()
    const handle = gate.add(t, true)
    handle.loaded()
    handle.setVisible(false)
    for (const e of ['a', 'b', 'c', 'd', 'e']) gate.event(e)
    handle.setVisible(true)
    expect(events(t.sent)).toEqual(['c', 'd', 'e'])
    expect(gaps).toEqual([2])
  })

  it('a page that loads while hidden gets snapshot + whole buffer on show, no gap', () => {
    const { gate, target, gaps, setState } = setup(3)
    for (const e of ['a', 'b', 'c', 'd']) gate.event(e)
    const t = target()
    const handle = gate.add(t, false) // created with show: false
    handle.loaded()
    setState(7)
    expect(t.sent).toEqual([])
    handle.setVisible(true)
    expect(t.sent).toEqual([
      { kind: 'state', value: 7 },
      { kind: 'event', value: 'b' },
      { kind: 'event', value: 'c' },
      { kind: 'event', value: 'd' }
    ])
    expect(gaps).toEqual([])
  })

  it('a page shown before it has loaded gets the snapshot, and the replay once loaded', () => {
    const { gate, target } = setup()
    gate.event('a')
    const t = target()
    const handle = gate.add(t, false)
    handle.setVisible(true)
    expect(t.sent).toEqual([{ kind: 'state', value: 0 }])
    gate.event('b')
    handle.loaded()
    expect(events(t.sent)).toEqual(['a', 'b'])
  })

  it('a reload stops live events until loaded, then replays the buffer once', () => {
    const { gate, target } = setup()
    const t = target()
    const handle = gate.add(t, true)
    handle.loaded()
    gate.event('a')
    handle.navigated()
    gate.event('b')
    handle.loaded()
    expect(events(t.sent)).toEqual(['a', 'a', 'b'])
  })

  it('a window hidden while reloading gets its replay on show, not on load', () => {
    const { gate, target } = setup()
    const t = target()
    const handle = gate.add(t, true)
    handle.loaded()
    handle.navigated()
    handle.setVisible(false)
    gate.event('a')
    handle.loaded()
    expect(t.sent).toEqual([])
    handle.setVisible(true)
    expect(t.sent).toEqual([
      { kind: 'state', value: 0 },
      { kind: 'event', value: 'a' }
    ])
  })

  it('gates each window on its own and builds one snapshot per state push', () => {
    const { gate, target, setState } = setup()
    let built = 0
    const shown = target()
    const hidden = target()
    gate.add(shown, true).loaded()
    gate.add(hidden, false).loaded()
    gate.state(() => {
      built++
      return 3
    })
    setState(4)
    gate.event('a')
    expect(built).toBe(1)
    expect(shown.sent).toHaveLength(3)
    expect(hidden.sent).toEqual([])
  })

  it('does not build a snapshot when no window is visible', () => {
    const { gate, target } = setup()
    gate.add(target(), false).loaded()
    let built = 0
    gate.state(() => {
      built++
      return 1
    })
    expect(built).toBe(0)
  })

  it('sends nothing to an untrusted or destroyed page, also on show', () => {
    const { gate, target, snapshots } = setup()
    const t = target(false)
    const handle = gate.add(t, false)
    handle.loaded()
    gate.event('a')
    handle.setVisible(true)
    gate.event('b')
    gate.state(() => 1)
    expect(t.sent).toEqual([])
    expect(snapshots()).toBe(0)
  })

  it('forgets a destroyed window: no sends, and later handle calls are ignored', () => {
    const { gate, target, snapshots } = setup()
    const t = target()
    const handle = gate.add(t, true)
    handle.loaded()
    handle.setVisible(false)
    expect(gate.size()).toBe(1)
    handle.dispose()
    expect(gate.size()).toBe(0)
    gate.event('a')
    gate.state(() => 1)
    handle.setVisible(true)
    handle.loaded()
    expect(t.sent).toEqual([])
    expect(snapshots()).toBe(0)
  })
  describe('state push with a recheck (US-010 / US-006 m1)', () => {
    it('a target the recheck un-gates gets exactly one snapshot for that push', () => {
      const { gate, target, setState } = setup()
      setState(7)
      const t = target()
      const handle = gate.add(t, false)
      handle.loaded()
      gate.event('a')
      gate.state(
        () => 7,
        () => handle.setVisible(true)
      )
      expect(t.sent).toEqual([
        { kind: 'state', value: 7 },
        { kind: 'event', value: 'a' }
      ])
      // The next push reaches it as usual.
      gate.state(() => 8)
      expect(t.sent.filter((x) => x.kind === 'state')).toHaveLength(2)
    })

    it('other visible targets still get the push; a target hidden by the recheck gets nothing', () => {
      const { gate, target } = setup()
      const shown = target()
      const unGated = target()
      const hiding = target()
      gate.add(shown, true).loaded()
      const unGatedHandle = gate.add(unGated, false)
      unGatedHandle.loaded()
      const hidingHandle = gate.add(hiding, true)
      hidingHandle.loaded()
      let built = 0
      gate.state(
        () => {
          built++
          return 5
        },
        () => {
          unGatedHandle.setVisible(true)
          hidingHandle.setVisible(false)
        }
      )
      expect(built).toBe(1)
      expect(shown.sent).toEqual([{ kind: 'state', value: 5 }])
      expect(unGated.sent).toEqual([{ kind: 'state', value: 0 }])
      expect(hiding.sent).toEqual([])
    })

    it('an un-gate outside a push (show event) does not suppress the next push', () => {
      const { gate, target } = setup()
      const t = target()
      const handle = gate.add(t, false)
      handle.loaded()
      handle.setVisible(true)
      gate.state(
        () => 2,
        () => handle.setVisible(true) // already visible: a no-op
      )
      expect(t.sent).toEqual([
        { kind: 'state', value: 0 },
        { kind: 'state', value: 2 }
      ])
    })

    it('a push nested inside the recheck tracks its own un-gates', () => {
      const { gate, target } = setup()
      const t = target()
      const handle = gate.add(t, false)
      handle.loaded()
      gate.state(
        () => 1,
        () => {
          handle.setVisible(true)
          gate.state(() => 9) // e.g. a listener that pushes while visibility flips
        }
      )
      // Show snapshot + the nested push; the outer push skips the target it just un-gated.
      expect(t.sent).toEqual([
        { kind: 'state', value: 0 },
        { kind: 'state', value: 9 }
      ])
    })

    it('a throwing recheck propagates and leaves no un-gate tracking behind', () => {
      const { gate, target } = setup()
      const t = target()
      const handle = gate.add(t, false)
      handle.loaded()
      expect(() =>
        gate.state(
          () => 1,
          () => {
            throw new Error('boom')
          }
        )
      ).toThrow('boom')
      handle.setVisible(true)
      gate.state(() => 3)
      expect(t.sent).toEqual([
        { kind: 'state', value: 0 },
        { kind: 'state', value: 3 }
      ])
    })
  })
})

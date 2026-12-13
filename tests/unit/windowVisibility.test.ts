// maintenance US-006: the push gate follows the window's real state (`isVisible() &&
// !isMinimized()`), not the event name. A fake BrowserWindow drives the reconciler and the real
// push gate together.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPushGate, type PushGate } from '../../src/main/pushGate'
import {
  createVisibilityReconciler,
  MISSED_EVENT_GRACE_MS,
  type VisibilityMismatch,
  type VisibilityReconciler,
  type VisibilityTrigger
} from '../../src/main/windowVisibility'

type Sent = { kind: 'state'; value: number } | { kind: 'event'; value: string }

class FakeWindow {
  constructor(
    public visible = true,
    public minimized = false
  ) {}
  isVisible = (): boolean => this.visible
  isMinimized = (): boolean => this.minimized
}

interface Setup {
  win: FakeWindow
  gate: PushGate<number, string>
  sent: Sent[]
  flips: boolean[]
  mismatches: VisibilityMismatch[]
  fire: (trigger: VisibilityTrigger) => void
  setState: (value: number) => void
  reconciler: VisibilityReconciler
}

function setup(win = new FakeWindow()): Setup {
  let current = 0
  const sent: Sent[] = []
  const flips: boolean[] = []
  const mismatches: VisibilityMismatch[] = []
  const gate = createPushGate<number, string>({
    bufferSize: 10,
    snapshot: () => current,
    onVisibleChange: (visible) => flips.push(visible)
  })
  const handle = gate.add(
    {
      trusted: () => true,
      sendState: (value) => sent.push({ kind: 'state', value }),
      sendEvent: (value) => sent.push({ kind: 'event', value })
    },
    win.isVisible() && !win.isMinimized()
  )
  handle.loaded()
  const reconciler = createVisibilityReconciler((m) => mismatches.push(m))
  const fire = reconciler.track(win, handle.setVisible)
  const setState = (value: number): void => {
    current = value
    gate.state(() => value)
  }
  return { win, gate, sent, flips, mismatches, fire, setState, reconciler }
}

describe('window visibility reconciler', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('a hide event while the window is really visible keeps the gate visible (case b)', () => {
    const { fire, setState, gate, sent, flips, mismatches } = setup()
    fire('hide')
    setState(1)
    gate.event('a')
    expect(sent).toEqual([
      { kind: 'state', value: 1 },
      { kind: 'event', value: 'a' }
    ])
    expect(flips).toEqual([true])
    expect(mismatches).toEqual([{ event: 'hide', visible: true, minimized: false }])
  })

  it('a real hide gates; a real show un-gates with snapshot + replay, then live pushes', () => {
    const { win, fire, setState, gate, sent, flips, mismatches } = setup()
    win.visible = false
    fire('hide')
    setState(1)
    gate.event('a')
    expect(sent).toEqual([])
    win.visible = true
    fire('show')
    gate.event('b')
    expect(sent).toEqual([
      { kind: 'state', value: 1 },
      { kind: 'event', value: 'a' },
      { kind: 'event', value: 'b' }
    ])
    expect(flips).toEqual([true, false, true])
    expect(mismatches).toEqual([])
  })

  it('a blur on a visible window never hides', () => {
    const { fire, setState, sent, flips, mismatches } = setup()
    fire('blur')
    fire('blur')
    setState(1)
    expect(sent).toEqual([{ kind: 'state', value: 1 }])
    expect(flips).toEqual([true])
    expect(mismatches).toEqual([])
  })

  it('a minimised window that still reports isVisible() stays hidden', () => {
    const { win, fire, setState, sent, mismatches } = setup()
    win.minimized = true
    fire('minimize')
    for (const trigger of ['blur', 'focus', 'show', 'getState', 'push', 'poll'] as const) {
      fire(trigger)
    }
    setState(1)
    expect(sent).toEqual([])
    // A focus on a minimised window contradicts its name; a show (restore follows) does not.
    expect(mismatches.map((m) => m.event)).toEqual(['focus'])
    win.minimized = false
    fire('restore')
    expect(sent).toEqual([{ kind: 'state', value: 1 }])
  })

  it('win.hide() without a hide event: a focus on the hidden window gates it and is logged at once', () => {
    const { win, fire, setState, sent, mismatches } = setup()
    win.visible = false
    fire('focus')
    setState(1)
    expect(sent).toEqual([])
    expect(mismatches).toEqual([{ event: 'focus', visible: false, minimized: false }])
  })

  it.each(['blur', 'getState', 'push', 'poll'] as const)(
    'win.hide() without a hide event is reconciled at the next %s (case a)',
    (trigger) => {
      const { win, fire, setState, sent, flips, mismatches } = setup()
      win.visible = false // no `hide` event
      fire(trigger)
      setState(1)
      expect(sent).toEqual([])
      expect(flips).toEqual([true, false])
      // Logged once no `hide` explained it within the grace period.
      expect(mismatches).toEqual([])
      vi.advanceTimersByTime(MISSED_EVENT_GRACE_MS)
      expect(mismatches).toEqual([{ event: trigger, visible: false, minimized: false }])
    }
  )

  it('a flip whose window event follows within the grace period is not a mismatch (macOS race)', () => {
    const { win, fire, mismatches, flips } = setup(new FakeWindow(false))
    win.visible = true
    fire('getState') // the renderer asked before main got `show`
    vi.advanceTimersByTime(MISSED_EVENT_GRACE_MS / 2)
    fire('show')
    win.visible = false
    fire('push')
    vi.advanceTimersByTime(MISSED_EVENT_GRACE_MS / 2)
    fire('hide')
    vi.advanceTimersByTime(MISSED_EVENT_GRACE_MS * 3)
    expect(mismatches).toEqual([])
    expect(flips).toEqual([true, false])
  })

  it('a flip that is undone within the grace period is not reported', () => {
    const { win, fire, mismatches } = setup()
    win.visible = false
    fire('push')
    win.visible = true
    vi.advanceTimersByTime(MISSED_EVENT_GRACE_MS)
    expect(mismatches).toEqual([])
  })

  it('getState from a visible window the gate thought hidden un-gates it (OL-SRE-7)', () => {
    const { win, fire, setState, gate, sent, flips, mismatches } = setup()
    win.visible = false
    fire('hide')
    setState(1)
    gate.event('a')
    win.visible = true // shown, but `show` / `restore` never reached main
    fire('getState')
    gate.event('b')
    setState(2)
    expect(sent).toEqual([
      { kind: 'state', value: 1 },
      { kind: 'event', value: 'a' },
      { kind: 'event', value: 'b' },
      { kind: 'state', value: 2 }
    ])
    expect(flips).toEqual([true, false, true])
    vi.advanceTimersByTime(MISSED_EVENT_GRACE_MS)
    expect(mismatches).toEqual([{ event: 'getState', visible: true, minimized: false }])
  })

  it('getState from a hidden or minimised window changes nothing about the gate', () => {
    const { win, fire, setState, sent, flips, mismatches } = setup()
    win.visible = false
    fire('hide')
    fire('getState')
    win.visible = true
    win.minimized = true
    fire('minimize')
    fire('getState')
    setState(1)
    expect(sent).toEqual([])
    expect(flips).toEqual([true, false])
    expect(mismatches).toEqual([])
  })

  it('is idempotent: focus stealing and repeated triggers send one snapshot, not a storm', () => {
    const { win, fire, sent, flips } = setup(new FakeWindow(false))
    win.visible = true
    fire('show')
    for (let i = 0; i < 5; i++) {
      for (const t of ['focus', 'blur', 'getState', 'push', 'poll', 'select'] as const) fire(t)
    }
    expect(sent).toEqual([{ kind: 'state', value: 0 }])
    expect(flips).toEqual([true])
  })

  it('show / restore on a window main still thought visible re-run the show (hide went unnoticed)', () => {
    const { win, fire, gate, sent, flips, mismatches } = setup()
    // win.hide() + win.show() with no `hide` event and no check in between.
    gate.event('a')
    fire('show')
    expect(sent).toEqual([
      { kind: 'event', value: 'a' },
      { kind: 'state', value: 0 }
    ])
    expect(flips).toEqual([true, false, true])
    win.minimized = false
    fire('restore')
    expect(flips).toEqual([true, false, true, false, true])
    expect(mismatches).toEqual([])
  })

  it('a show that explains an earlier claimless flip does not re-run the show', () => {
    const { win, fire, sent, flips } = setup(new FakeWindow(false))
    win.visible = true
    fire('select') // main showed the window and un-gated it before `show` arrived
    fire('focus')
    fire('show')
    expect(sent).toEqual([{ kind: 'state', value: 0 }])
    expect(flips).toEqual([true])
    // Much later, a show with no hide noticed in between is a real unnoticed hide again.
    vi.advanceTimersByTime(MISSED_EVENT_GRACE_MS)
    fire('show')
    expect(flips).toEqual([true, false, true])
  })

  it('logs one mismatch per run per event kind, across windows', () => {
    const a = setup()
    const b = new FakeWindow()
    const fireB = a.reconciler.track(b, () => {})
    for (let i = 0; i < 3; i++) {
      a.fire('hide')
      fireB('hide')
    }
    b.visible = false
    fireB('show')
    fireB('show')
    expect(a.mismatches).toEqual([
      { event: 'hide', visible: true, minimized: false },
      { event: 'show', visible: false, minimized: false }
    ])
  })

  it('reports booleans only (no paths or other fields)', () => {
    const { fire, mismatches } = setup()
    fire('hide')
    expect(Object.keys(mismatches[0]!).sort()).toEqual(['event', 'minimized', 'visible'])
  })

  it('normal event sequences log nothing', () => {
    const { win, fire, mismatches } = setup()
    const step = (visible: boolean, minimized: boolean, trigger: VisibilityTrigger): void => {
      win.visible = visible
      win.minimized = minimized
      fire(trigger)
    }
    step(true, false, 'blur')
    step(false, false, 'hide')
    step(false, false, 'blur')
    step(true, false, 'show')
    step(true, false, 'focus')
    step(true, true, 'minimize')
    step(true, false, 'restore')
    step(true, false, 'getState')
    step(true, false, 'push')
    step(true, false, 'poll')
    expect(mismatches).toEqual([])
  })
})

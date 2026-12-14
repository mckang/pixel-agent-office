// glanceability US-003: tray model, throttled controller, code-drawn icons, ui:select handling.
import { inflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { attentionOf, QUIET_MS } from '../../src/shared/attention'
import type { OfficeState, SessionState, UiPrefs } from '../../src/shared/types'
import {
  createTrayController,
  MAX_TRAY_WAITING,
  officeToggles,
  TRAY_LABELS,
  trayModel,
  waitingLabel,
  type TrayItem,
  type TrayModel,
  type TrayTimers
} from '../../src/main/tray'
import { crc32, encodePng, iconMask, iconPng, iconRgba } from '../../src/main/trayIcon'
import { applySelectRequest, createSelectionStore } from '../../src/renderer/ui/selection'

const NOW = 10_000_000
const PREFS: UiPrefs = {
  notifications: true,
  alwaysOnTop: false,
  compact: false,
  hideTargets: false,
  ambientLife: true,
  dayNight: true,
  sound: false,
  recordSessions: true
}

function session(id: string, extra: Partial<SessionState> = {}): SessionState {
  return {
    id,
    project: `proj-${id}`,
    status: 'active',
    agents: {},
    lastEventAt: NOW - 1_000,
    ...extra
  } as SessionState
}

function waiting(id: string, sinceAgoMs: number, extra: Partial<SessionState> = {}): SessionState {
  return session(id, {
    waiting: 'approval',
    waitingSince: NOW - sinceAgoMs,
    approval: {
      agentIds: ['main'],
      tools: [
        {
          agentId: 'main',
          tool: 'Bash',
          toolUseId: 'tu1',
          target: 'SECRET-TARGET rm -rf'
        }
      ]
    } as unknown as SessionState['approval'],
    ...extra
  })
}

function stateOf(...sessions: SessionState[]): OfficeState {
  return { sessions: Object.fromEntries(sessions.map((s) => [s.id, s])), updatedAt: NOW }
}

const labels = (model: TrayModel): string[] =>
  model.items.map((item) => (item.type === 'separator' ? '---' : item.label))

const modelOf = (state: OfficeState, prefs = PREFS): TrayModel =>
  trayModel(attentionOf(state, NOW), prefs, state.sessions)

describe('trayModel', () => {
  it('nothing waiting: normal icon, empty title, active count then the fixed items', () => {
    const model = modelOf(stateOf(session('a'), session('b')))
    expect(model.title).toBe('')
    expect(model.icon).toBe('normal')
    expect(labels(model)).toEqual([
      '2 active',
      '---',
      TRAY_LABELS.show,
      '---',
      TRAY_LABELS.notifications,
      TRAY_LABELS.alwaysOnTop,
      TRAY_LABELS.compact,
      TRAY_LABELS.hideTargets,
      '---',
      TRAY_LABELS.office,
      TRAY_LABELS.ambientLife,
      TRAY_LABELS.dayNight,
      TRAY_LABELS.recordSessions,
      TRAY_LABELS.deleteRecordings,
      '---',
      TRAY_LABELS.quit
    ])
    expect(TRAY_LABELS).toMatchObject({
      show: 'Show Pixel Office',
      notifications: 'Notifications',
      alwaysOnTop: 'Always on top',
      quit: 'Quit Pixel Office'
    })
  })

  it('empty office: 0 active', () => {
    expect(labels(modelOf(stateOf()))[0]).toBe('0 active')
  })

  it('waiting sessions first (oldest wait first) with `project · age`; title = count; attention icon', () => {
    const model = modelOf(
      stateOf(session('busy'), waiting('new', 42_000), waiting('old', 5 * 60_000))
    )
    expect(model.title).toBe('2')
    expect(model.icon).toBe('attention')
    expect(labels(model).slice(0, 5)).toEqual([
      'proj-old · 5m',
      'proj-new · 0:42',
      TRAY_LABELS.mute,
      '---',
      '1 active'
    ])
    const first = model.items[0] as Extract<TrayItem, { type: 'item' }>
    expect(first.action).toEqual({ type: 'select', sessionId: 'old' })
    expect(first.enabled).toBe(true)
  })

  it('active count excludes waiting and quiet sessions', () => {
    const model = modelOf(
      stateOf(session('a'), session('q', { lastEventAt: NOW - 20 * 60_000 }), waiting('w', 1_000))
    )
    expect(labels(model)).toContain('1 active')
  })

  it('toggles reflect prefs as checkboxes with toggle actions; Show and Quit actions', () => {
    const model = modelOf(stateOf(), {
      notifications: false,
      alwaysOnTop: true,
      compact: true,
      hideTargets: true,
      ambientLife: true,
      dayNight: true,
      sound: false,
      recordSessions: true
    })
    const items = model.items.filter(
      (i): i is Extract<TrayItem, { type: 'item' }> => i.type === 'item'
    )
    const byLabel = Object.fromEntries(items.map((i) => [i.label, i]))
    expect(byLabel[TRAY_LABELS.notifications]).toMatchObject({
      checked: false,
      action: { type: 'toggle', key: 'notifications' }
    })
    expect(byLabel[TRAY_LABELS.alwaysOnTop]).toMatchObject({
      checked: true,
      action: { type: 'toggle', key: 'alwaysOnTop' }
    })
    expect(byLabel[TRAY_LABELS.hideTargets]).toMatchObject({
      checked: true,
      action: { type: 'toggle', key: 'hideTargets' }
    })
    expect(byLabel[TRAY_LABELS.show]!.action).toEqual({ type: 'show' })
    expect(byLabel[TRAY_LABELS.quit]!.action).toEqual({ type: 'quit' })
    expect(byLabel['0 active']).toMatchObject({ enabled: false })
    expect(byLabel['0 active']!.action).toBeUndefined()
    // US-007: Compact window toggles the compact preference.
    expect(byLabel[TRAY_LABELS.compact]).toMatchObject({
      checked: true,
      action: { type: 'toggle', key: 'compact' }
    })
  })

  it('never carries targets, tool names, agent ids or session ids in visible text', () => {
    const model = modelOf(
      stateOf(waiting('session-ID-123', 3_000, { project: 'web' }), session('other'))
    )
    const text = JSON.stringify(labels(model)) + model.title
    expect(text).not.toMatch(/SECRET|rm -rf|Bash|tu1|session-ID-123|main/)
  })

  it('project is re-sanitized (controls, bidi, length) and empty → "session"', () => {
    const RLO = String.fromCharCode(0x202e)
    const evil = `a${RLO}b${String.fromCharCode(0)}c\n${'x'.repeat(200)}`
    const label = waitingLabel(evil, 0)
    expect([...label].some((ch) => ch.charCodeAt(0) < 0x20 || ch === RLO)).toBe(false)
    expect(label.length).toBeLessThanOrEqual(64 + ' · 0:00'.length)
    expect(waitingLabel('', 61_000)).toBe('session · 1m')
    expect(waitingLabel(String.fromCharCode(0x200b, 0x200b), 0)).toBe('session · 0:00')
    expect(waitingLabel(undefined, undefined)).toBe('session · 0:00')
  })

  it('lists at most MAX_TRAY_WAITING sessions and sums up the rest', () => {
    const many = Array.from({ length: MAX_TRAY_WAITING + 3 }, (_, i) =>
      waiting(`w${String(i).padStart(2, '0')}`, 100_000 - i * 1000)
    )
    const model = modelOf(stateOf(...many))
    expect(model.title).toBe(String(MAX_TRAY_WAITING + 3))
    const ls = labels(model)
    expect(ls.filter((l) => l.startsWith('proj-w'))).toHaveLength(MAX_TRAY_WAITING)
    expect(ls[MAX_TRAY_WAITING]).toBe('+3 more waiting')
    expect(model.items[MAX_TRAY_WAITING]).toMatchObject({ enabled: false })
  })

  it('hostile session ids resolve safely', () => {
    const state = stateOf(waiting('__proto__', 1_000, { project: 'p' }), waiting('toString', 2_000))
    const model = modelOf(state)
    expect(labels(model).slice(0, 2)).toEqual(['proj-toString · 0:02', 'p · 0:01'])
  })
})

/** Manual timers: `advance(ms)` runs due callbacks in order. */
function fakeClock(): TrayTimers & {
  now: () => number
  advance: (ms: number) => void
  armed: () => number
} {
  let t = NOW
  let seq = 0
  const timers = new Map<number, { at: number; fn: () => void; every?: number }>()
  return {
    now: () => t,
    setTimeout: (fn, ms) => {
      timers.set(++seq, { at: t + ms, fn })
      return seq
    },
    clearTimeout: (h) => void timers.delete(h as number),
    setInterval: (fn, ms) => {
      timers.set(++seq, { at: t + ms, fn, every: ms })
      return seq
    },
    clearInterval: (h) => void timers.delete(h as number),
    armed: () => timers.size,
    advance: (ms) => {
      const end = t + ms
      for (;;) {
        let next: [number, { at: number; fn: () => void; every?: number }] | undefined
        for (const entry of timers) if (!next || entry[1].at < next[1].at) next = entry
        if (!next || next[1].at > end) break
        t = next[1].at
        if (next[1].every) next[1].at += next[1].every
        else timers.delete(next[0])
        next[1].fn()
      }
      t = end
    }
  }
}

describe('maintenance US-004: Notifications blocked by macOS', () => {
  it('absent by default; when blocked, a disabled item without action right above Notifications', () => {
    const state: Pick<OfficeState, 'sessions'> = {
      sessions: { a: waiting('a', 5_000), b: session('b') }
    }
    const attention = attentionOf(state, NOW)
    const plain = trayModel(attention, PREFS, state.sessions)
    expect(labels(plain)).not.toContain(TRAY_LABELS.notificationsBlocked)

    const blocked = trayModel(attention, PREFS, state.sessions, () => false, true)
    const at = labels(blocked).indexOf(TRAY_LABELS.notificationsBlocked)
    expect(TRAY_LABELS.notificationsBlocked).toBe('Notifications blocked by macOS')
    expect(at).toBeGreaterThan(0)
    expect(labels(blocked)[at + 1]).toBe(TRAY_LABELS.notifications)
    expect(blocked.items[at]).toEqual({
      type: 'item',
      label: 'Notifications blocked by macOS',
      enabled: false
    })
    // Everything else is unchanged.
    expect(labels(blocked).filter((l) => l !== TRAY_LABELS.notificationsBlocked)).toEqual(
      labels(plain)
    )
  })
})

describe('office-life US-007: Office section (Ambient life, Day/night, Sound)', () => {
  const state = stateOf(session('a'))
  const office = (model: TrayModel): Extract<TrayItem, { type: 'item' }>[] => {
    const at = labels(model).indexOf(TRAY_LABELS.office)
    const end = labels(model).indexOf('---', at)
    return model.items.slice(at + 1, end) as Extract<TrayItem, { type: 'item' }>[]
  }

  it('a disabled "Office" header then checkboxes with defaults on / on; Sound hidden', () => {
    const model = modelOf(state)
    const at = labels(model).indexOf(TRAY_LABELS.office)
    expect(model.items[at]).toEqual({ type: 'item', label: 'Office', enabled: false })
    expect(office(model)).toEqual([
      {
        type: 'item',
        label: 'Ambient life',
        enabled: true,
        checked: true,
        action: { type: 'toggle', key: 'ambientLife' }
      },
      {
        type: 'item',
        label: 'Day/night',
        enabled: true,
        checked: true,
        action: { type: 'toggle', key: 'dayNight' }
      },
      // replay US-005: Record sessions (default on) and the Delete all recordings… action.
      {
        type: 'item',
        label: 'Record sessions',
        enabled: true,
        checked: true,
        action: { type: 'toggle', key: 'recordSessions' }
      },
      {
        type: 'item',
        label: 'Delete all recordings…',
        enabled: true,
        action: { type: 'deleteRecordings' }
      }
    ])
    expect(labels(model)).not.toContain(TRAY_LABELS.sound)
    // The Office section sits between the window toggles and Quit.
    expect(labels(model).slice(-9)).toEqual([
      TRAY_LABELS.hideTargets,
      '---',
      'Office',
      'Ambient life',
      'Day/night',
      'Record sessions',
      'Delete all recordings…',
      '---',
      TRAY_LABELS.quit
    ])
  })

  it('checkmarks follow the prefs', () => {
    const model = modelOf(state, {
      ...PREFS,
      ambientLife: false,
      dayNight: false,
      recordSessions: false
    })
    expect(office(model).map((i) => i.checked)).toEqual([false, false, false, undefined])
  })

  it('Reduce motion: Ambient life says it is paused, still toggles the pref; others unchanged', () => {
    const attention = attentionOf(state, NOW)
    const plain = trayModel(attention, PREFS, state.sessions)
    const reduced = trayModel(attention, PREFS, state.sessions, () => false, false, true)
    expect(office(reduced)[0]).toMatchObject({
      label: 'Ambient life (paused: Reduce motion)',
      enabled: true,
      checked: true,
      action: { type: 'toggle', key: 'ambientLife' }
    })
    const rest = (m: TrayModel): string[] =>
      labels(m).filter((l) => !l.startsWith(TRAY_LABELS.ambientLife))
    expect(rest(reduced)).toEqual(rest(plain))
  })

  it('officeToggles: Sound only when the flag allows it (US-008)', () => {
    expect(officeToggles(false).map(([key]) => key)).toEqual([
      'ambientLife',
      'dayNight',
      'recordSessions'
    ])
    expect(officeToggles(false, true)).toEqual([
      ['ambientLife', 'Ambient life'],
      ['dayNight', 'Day/night'],
      ['sound', 'Sound'],
      ['recordSessions', 'Record sessions']
    ])
    expect(officeToggles(true, true)[0]).toEqual([
      'ambientLife',
      'Ambient life (paused: Reduce motion)'
    ])
  })

  it('the controller reads Reduce motion on every evaluation', () => {
    const clock = fakeClock()
    let reduced = false
    const rendered: TrayModel[] = []
    const controller = createTrayController({
      view: { render: (model) => rendered.push(model) },
      getState: () => state,
      getPrefs: () => PREFS,
      reducedMotion: () => reduced,
      now: clock.now,
      timers: clock
    })
    controller.update()
    expect(labels(rendered.at(-1)!)).toContain(TRAY_LABELS.ambientLife)
    reduced = true
    clock.advance(600)
    controller.update()
    expect(labels(rendered.at(-1)!)).toContain(TRAY_LABELS.ambientLifeReducedMotion)
    controller.stop()
  })
})

describe('createTrayController', () => {
  // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
  function setup(initial: OfficeState) {
    const clock = fakeClock()
    let state = initial
    let prefs = { ...PREFS }
    const rendered: { at: number; model: TrayModel }[] = []
    const controller = createTrayController({
      view: { render: (model) => rendered.push({ at: clock.now(), model }) },
      getState: () => state,
      getPrefs: () => prefs,
      now: clock.now,
      timers: clock
    })
    return {
      clock,
      controller,
      rendered,
      setState: (next: OfficeState) => (state = next),
      setPrefs: (next: UiPrefs) => (prefs = next)
    }
  }

  it('renders at once on the first update', () => {
    const t = setup(stateOf(session('a')))
    t.controller.update()
    expect(t.rendered).toHaveLength(1)
    expect(t.controller.current()).toEqual(t.rendered[0]!.model)
    expect(t.controller.renders()).toBe(1)
  })

  it('throttles to ≤ 2 renders/s under a burst, always ending with the latest state', () => {
    const t = setup(stateOf())
    t.controller.update()
    // 10 state changes per second for 3 s (the store's push rate), each a different count.
    for (let i = 1; i <= 30; i++) {
      t.clock.advance(100)
      const sessions = Array.from({ length: i }, (_, k) => session(`s${k}`))
      t.setState(stateOf(...sessions))
      t.controller.update()
    }
    t.clock.advance(1_000)
    const times = t.rendered.map((r) => r.at)
    for (let i = 1; i < times.length; i++)
      expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(500)
    expect(t.rendered.length).toBeLessThanOrEqual(1 + 3 * 2 + 1)
    expect(labels(t.rendered.at(-1)!.model)[0]).toBe('30 active')
  })

  it('skips renders that would draw the same model', () => {
    const t = setup(stateOf(session('a')))
    t.controller.update()
    for (let i = 0; i < 5; i++) {
      t.clock.advance(600)
      t.controller.update()
    }
    expect(t.rendered).toHaveLength(1)
  })

  it('maintenance US-004: the controller draws the blocked item while notificationsBlocked() is true', () => {
    const clock = fakeClock()
    let blocked = false
    const rendered: TrayModel[] = []
    const controller = createTrayController({
      view: { render: (model) => rendered.push(model) },
      getState: () => stateOf(session('a')),
      getPrefs: () => PREFS,
      notificationsBlocked: () => blocked,
      now: clock.now,
      timers: clock
    })
    controller.update()
    expect(labels(rendered.at(-1)!)).not.toContain(TRAY_LABELS.notificationsBlocked)
    blocked = true
    clock.advance(600)
    controller.update()
    expect(labels(rendered.at(-1)!)).toContain(TRAY_LABELS.notificationsBlocked)
    blocked = false
    clock.advance(600)
    controller.update()
    expect(labels(rendered.at(-1)!)).not.toContain(TRAY_LABELS.notificationsBlocked)
    expect(rendered).toHaveLength(3)
  })

  it('a prefs change re-renders the toggle state', () => {
    const t = setup(stateOf())
    t.controller.update()
    t.clock.advance(600)
    t.setPrefs({ ...PREFS, notifications: false })
    t.controller.update()
    const item = t.rendered
      .at(-1)!
      .model.items.find((i) => i.type === 'item' && i.label === TRAY_LABELS.notifications)
    expect(item).toMatchObject({ checked: false })
  })

  it('while a session waits, the age advances by itself; the ticker stops when the wait ends', () => {
    const t = setup(stateOf(waiting('w', 0)))
    t.controller.update()
    expect(labels(t.controller.current()!)[0]).toBe('proj-w · 0:00')
    t.clock.advance(5_000)
    expect(labels(t.controller.current()!)[0]).toBe('proj-w · 0:05')
    t.setState(stateOf(session('w')))
    t.controller.update()
    t.clock.advance(1_000)
    const count = t.rendered.length
    expect(t.controller.current()!.title).toBe('')
    t.clock.advance(60_000)
    expect(t.rendered.length).toBe(count)
  })

  // QA EPIC m1: the store pushes nothing when a session turns quiet, so the controller arms a
  // one-shot timer for the next crossing instead of polling.
  const activeOf = (m: TrayModel | undefined): string | undefined =>
    m?.items.flatMap((i) => (i.type === 'item' && / active$/.test(i.label) ? [i.label] : []))[0]

  it('re-evaluates at each quiet crossing with no event, one timer at a time, then sleeps', () => {
    const t = setup(
      stateOf(session('a', { lastEventAt: NOW }), session('b', { lastEventAt: NOW + 5 * 60_000 }))
    )
    t.controller.update()
    expect(activeOf(t.controller.current())).toBe('2 active')
    expect(t.clock.armed()).toBe(1)
    t.clock.advance(QUIET_MS - 1)
    expect(activeOf(t.controller.current())).toBe('2 active')
    t.clock.advance(1)
    expect(activeOf(t.controller.current())).toBe('1 active')
    expect(t.clock.armed()).toBe(1)
    t.clock.advance(5 * 60_000)
    expect(activeOf(t.controller.current())).toBe('0 active')
    // Everything quiet: nothing left to wait for, no timer and no further renders.
    expect(t.clock.armed()).toBe(0)
    const count = t.rendered.length
    t.clock.advance(60 * 60_000)
    expect(t.rendered.length).toBe(count)
  })

  it('a new event moves the quiet deadline (the timer is re-armed, not stacked)', () => {
    const t = setup(stateOf(session('a', { lastEventAt: NOW })))
    t.controller.update()
    t.clock.advance(10 * 60_000)
    t.setState(stateOf(session('a', { lastEventAt: t.clock.now() })))
    t.controller.update()
    expect(t.clock.armed()).toBe(1)
    t.clock.advance(QUIET_MS - 1)
    expect(activeOf(t.controller.current())).toBe('1 active')
    t.clock.advance(1)
    expect(activeOf(t.controller.current())).toBe('0 active')
  })

  it('arms no timer with no sessions; while waiting only the ticker runs', () => {
    const empty = setup(stateOf())
    empty.controller.update()
    expect(empty.clock.armed()).toBe(0)
    const busy = setup(stateOf(waiting('w', 0), session('a', { lastEventAt: NOW })))
    busy.controller.update()
    expect(busy.clock.armed()).toBe(1) // the 1 s age ticker
    busy.clock.advance(QUIET_MS)
    expect(activeOf(busy.controller.current())).toBe('0 active')
  })

  it('stop cancels pending renders and ticks', () => {
    const t = setup(stateOf(waiting('w', 0)))
    t.controller.update()
    t.clock.advance(100)
    t.setState(stateOf())
    t.controller.update() // pending (throttled)
    t.controller.stop()
    t.clock.advance(10_000)
    t.controller.update()
    expect(t.rendered).toHaveLength(1)
    expect(t.clock.armed()).toBe(0)
  })
})

describe('tray icons', () => {
  it('masks are 16 × 16; attention adds the `!` and keeps the worker', () => {
    const normal = iconMask('normal')
    const attention = iconMask('attention')
    expect(normal).toHaveLength(16)
    for (const row of [...normal, ...attention]) expect(row).toMatch(/^[#.]{16}$/)
    let added = 0
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) {
        if (normal[y]![x] === '#') expect(attention[y]![x]).toBe('#')
        else if (attention[y]![x] === '#') added++
      }
    }
    expect(added).toBeGreaterThanOrEqual(10)
  })

  it('RGBA is black with alpha 0/255 only (template image), @2x is a 2× nearest-neighbour copy', () => {
    const one = iconRgba('attention', 1)
    const two = iconRgba('attention', 2)
    expect(one.length).toBe(16 * 16 * 4)
    expect(two.length).toBe(32 * 32 * 4)
    for (let i = 0; i < two.length; i += 4) {
      expect([two[i], two[i + 1], two[i + 2]]).toEqual([0, 0, 0])
      expect([0, 255]).toContain(two[i + 3])
    }
    for (let y = 0; y < 32; y++) {
      for (let x = 0; x < 32; x++) {
        expect(two[(y * 32 + x) * 4 + 3]).toBe(one[((y >> 1) * 16 + (x >> 1)) * 4 + 3])
      }
    }
  })

  it('crc32 matches the reference value', () => {
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926)
  })

  it('PNG: signature, IHDR, chunk CRCs, and IDAT inflates back to the pixels', () => {
    for (const scale of [1, 2] as const) {
      const png = iconPng('normal', scale)
      const size = 16 * scale
      expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      let offset = 8
      const chunks: { type: string; data: Buffer }[] = []
      while (offset < png.length) {
        const length = png.readUInt32BE(offset)
        const type = png.toString('ascii', offset + 4, offset + 8)
        const data = png.subarray(offset + 8, offset + 8 + length)
        const crc = png.readUInt32BE(offset + 8 + length)
        expect(crc).toBe(crc32(png.subarray(offset + 4, offset + 8 + length)))
        chunks.push({ type, data })
        offset += 12 + length
      }
      expect(chunks.map((c) => c.type)).toEqual(['IHDR', 'IDAT', 'IEND'])
      const ihdr = chunks[0]!.data
      expect([ihdr.readUInt32BE(0), ihdr.readUInt32BE(4), ihdr[8], ihdr[9]]).toEqual([
        size,
        size,
        8,
        6
      ])
      const raw = inflateSync(chunks[1]!.data)
      const rgba = iconRgba('normal', scale)
      for (let y = 0; y < size; y++) {
        expect(raw[y * (size * 4 + 1)]).toBe(0)
        expect(
          raw
            .subarray(y * (size * 4 + 1) + 1, (y + 1) * (size * 4 + 1))
            .equals(rgba.subarray(y * size * 4, (y + 1) * size * 4))
        ).toBe(true)
      }
    }
  })

  it('encodePng refuses a size mismatch', () => {
    expect(() => encodePng(2, 2, Buffer.alloc(3))).toThrow(RangeError)
  })
})

describe('ui:select in the renderer', () => {
  it('selects the main agent of the session', () => {
    const store = createSelectionStore()
    applySelectRequest(store, { sessionId: 's1' })
    expect(store.get().selected).toEqual({ sessionId: 's1', agentId: 'main' })
  })

  it('ignores malformed requests', () => {
    const store = createSelectionStore()
    for (const bad of [null, undefined, 's1', 3, {}, { sessionId: '' }, { sessionId: 4 }]) {
      applySelectRequest(store, bad)
    }
    expect(store.get().selected).toBeNull()
  })
})

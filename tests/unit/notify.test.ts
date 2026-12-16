// glanceability US-004: approval notifications. The pure decision (`shouldNotify`), the content
// (sanitized project + tool name only), the notifier driven by real reducer sequences (new
// waits only, 60 s cooldown, mute, focus, global switch, packaged demo), the E2E recorder, the
// mute store's change events, the `muted` snapshot flag and the tray's mute submenu.
import { describe, expect, it, vi } from 'vitest'
import {
  createNotificationHealth,
  createNotificationRecorder,
  createNotifier,
  isNotificationFailureReason,
  MAX_RECORDED,
  NOTIFICATIONS_BLOCKED_LOG,
  monotonicNow,
  NOTIFICATION_TITLE,
  NOTIFY_COOLDOWN_MS,
  notificationContent,
  notifyDecision,
  shouldNotify,
  type NotificationContent,
  type NotifyContext
} from '../../src/main/notify'
import { createMuteStore } from '../../src/main/mutes'
import { initialState, reduce } from '../../src/main/state/reducer'
import { toSnapshot } from '../../src/main/state/snapshot'
import { TRAY_LABELS, trayModel, type TrayItem } from '../../src/main/tray'
import { detailModel } from '../../src/renderer/ui/detailModel'
import { attentionOf } from '../../src/shared/attention'
import type { IngestEvent, OfficeState, SessionState } from '../../src/shared/types'

const T0 = 1_764_806_400_000
const S = 'sess-1'

function ev(
  kind: IngestEvent['kind'],
  extra: Partial<IngestEvent> = {},
  sessionId = S
): IngestEvent {
  return { kind, name: kind, sessionId, project: 'acme', receivedAt: T0, ...extra }
}
const pre = (tool: string, id: string, extra: Partial<IngestEvent> = {}): IngestEvent =>
  ev('PreToolUse', { tool, toolUseId: id, target: 'cat SECRET-TARGET-FILE', ...extra })
const post = (tool: string, id: string, extra: Partial<IngestEvent> = {}): IngestEvent =>
  ev('PostToolUse', { tool, toolUseId: id, ...extra })
const prompt = (extra: Partial<IngestEvent> = {}): IngestEvent =>
  ev('Notification', { notificationType: 'permission_prompt', ...extra })

const CTX: NotifyContext = {
  now: T0,
  enabled: true,
  muted: false,
  focused: false,
  suppressed: false
}

function waitingSession(extra: Partial<SessionState> = {}): SessionState {
  return {
    id: S,
    project: 'acme',
    status: 'working',
    waiting: 'approval',
    waitingSince: T0,
    approval: { agentIds: ['main'], tools: [{ agentId: 'main', tool: 'Bash', toolUseId: 'b1' }] },
    agents: {},
    lastEventAt: T0,
    ...extra
  }
}

describe('notifyDecision / shouldNotify', () => {
  const idle: SessionState = { ...waitingSession(), waiting: undefined }
  delete idle.waitingSince
  delete idle.approval

  it('notifies a new approval wait (absent before, or not waiting before)', () => {
    expect(shouldNotify(undefined, waitingSession(), CTX)).toBe(true)
    expect(shouldNotify(idle, waitingSession(), CTX)).toBe(true)
    expect(
      shouldNotify({ ...idle, waiting: 'input' }, waitingSession({ waitingSince: T0 + 5 }), CTX)
    ).toBe(true)
  })

  it('a still-open wait (same waitingSince) is never re-notified', () => {
    const open = waitingSession()
    expect(notifyDecision(open, { ...open, lastEventAt: T0 + 90_000 }, CTX)).toBe('no-new-wait')
    // Even long after any cooldown.
    expect(notifyDecision(open, open, { ...CTX, now: T0 + 10 * 60_000, lastNotifiedAt: T0 })).toBe(
      'no-new-wait'
    )
  })

  it('a new waitingSince (the previous wait ended between pushes) is a new wait', () => {
    expect(notifyDecision(waitingSession(), waitingSession({ waitingSince: T0 + 1 }), CTX)).toBe(
      'notify'
    )
  })

  it('no wait, an input wait, or an approval without waitingSince → nothing', () => {
    expect(notifyDecision(undefined, undefined, CTX)).toBe('no-new-wait')
    expect(notifyDecision(undefined, idle, CTX)).toBe('no-new-wait')
    expect(notifyDecision(undefined, { ...idle, waiting: 'input' }, CTX)).toBe('no-new-wait')
    const noSince = waitingSession()
    delete noSince.waitingSince
    expect(notifyDecision(undefined, noSince, CTX)).toBe('no-new-wait')
  })

  it('gates: suppressed (packaged demo), disabled, muted, focused, cooldown', () => {
    const next = waitingSession()
    expect(notifyDecision(undefined, next, { ...CTX, suppressed: true })).toBe('suppressed')
    expect(notifyDecision(undefined, next, { ...CTX, enabled: false })).toBe('disabled')
    expect(notifyDecision(undefined, next, { ...CTX, muted: true })).toBe('muted')
    expect(notifyDecision(undefined, next, { ...CTX, focused: true })).toBe('focused')
    expect(
      notifyDecision(undefined, next, {
        ...CTX,
        now: T0 + NOTIFY_COOLDOWN_MS - 1,
        lastNotifiedAt: T0
      })
    ).toBe('cooldown')
    expect(
      notifyDecision(undefined, next, { ...CTX, now: T0 + NOTIFY_COOLDOWN_MS, lastNotifiedAt: T0 })
    ).toBe('notify')
    expect(
      notifyDecision(undefined, next, { ...CTX, now: T0 + 999, lastNotifiedAt: T0, cooldownMs: 1 })
    ).toBe('notify')
  })
})

describe('notificationContent', () => {
  it('title `Approval needed`, body `<project> — <tool>`', () => {
    expect(notificationContent(waitingSession())).toEqual({
      title: NOTIFICATION_TITLE,
      body: 'acme — Bash'
    })
    expect(NOTIFICATION_TITLE).toBe('Approval needed')
  })

  it('falls back to `session` / `tool`', () => {
    expect(notificationContent({ project: '', approval: undefined }).body).toBe('session — tool')
    expect(
      notificationContent({ project: '   ', approval: { agentIds: ['main'], tools: [] } }).body
    ).toBe('session — tool')
  })

  it('re-sanitizes: control / bidi characters stripped, length capped', () => {
    const body = notificationContent({
      project: 'evil‮\u0007​name\nnext',
      approval: { agentIds: ['main'], tools: [{ agentId: 'main', tool: 'Ba‮sh\u0000' }] }
    }).body
    expect(body).toBe('evilname next — Bash')
    const long = notificationContent({ project: 'p'.repeat(500), approval: undefined }).body
    expect(long).toBe(`${'p'.repeat(64)} — tool`)
  })

  it('never contains targets, tool use ids, agent ids or the session id', () => {
    const content = notificationContent({
      project: 'acme',
      approval: {
        agentIds: ['agent-secret-id'],
        tools: [
          {
            agentId: 'agent-secret-id',
            tool: 'Bash',
            toolUseId: 'toolu_secret',
            target: 'cat SECRET'
          } as never
        ]
      }
    })
    expect(JSON.stringify(content)).not.toMatch(/SECRET|secret|toolu|agent-|sess-/)
  })
})

interface Harness {
  shown: NotificationContent[]
  clicks: Array<() => void>
  clicked: string[]
  mutes: ReturnType<typeof createMuteStore>
  notifier: ReturnType<typeof createNotifier>
  push: (...events: IngestEvent[]) => void
  advance: (ms: number) => void
  setEnabled: (value: boolean) => void
  setFocused: (value: boolean) => void
}

/** A notifier over a scripted reducer run; returns what was shown and the clicks' targets. */
function harness(options: { cooldownMs?: number; suppressed?: boolean } = {}): Harness {
  let now = T0
  let state: OfficeState = initialState()
  let enabled = true
  let focused = false
  const mutes = createMuteStore()
  const shown: NotificationContent[] = []
  const clicks: Array<() => void> = []
  const clicked: string[] = []
  const notifier = createNotifier({
    sink: (content, onClick) => {
      shown.push(content)
      clicks.push(onClick)
    },
    enabled: () => enabled,
    isMuted: (id) => mutes.isMuted(id),
    isFocused: () => focused,
    suppressed: options.suppressed,
    onClick: (id) => clicked.push(id),
    now: () => now,
    cooldownMs: options.cooldownMs
  })
  return {
    shown,
    clicks,
    clicked,
    mutes,
    notifier,
    /** Applies the events at `now` and pushes the state (like the coalesced store push). */
    push(...events: IngestEvent[]) {
      for (const event of events) state = reduce(state, event, now)
      notifier.update(state)
    },
    advance(ms: number) {
      now += ms
    },
    setEnabled(value: boolean) {
      enabled = value
    },
    setFocused(value: boolean) {
      focused = value
    }
  }
}

describe('createNotifier (reducer sequences)', () => {
  it('AC1: one notification when a session starts waiting; never re-notified while open', () => {
    const h = harness()
    h.push(pre('Bash', 'b1'))
    expect(h.shown).toEqual([])
    h.advance(500)
    h.push(prompt())
    expect(h.shown).toEqual([{ title: 'Approval needed', body: 'acme — Bash' }])
    // The wait stays open: more pushes, other events, a second prompt merging in.
    for (let i = 0; i < 5; i++) {
      h.advance(30_000)
      h.push(pre('Read', `r${i}`, { agentId: 'sub-a', agentType: 'helper' }))
      h.push(prompt())
    }
    expect(h.shown).toHaveLength(1)
    expect(h.notifier.shown()).toBe(1)
  })

  it('AC2: a new wait within 60 s of the last notification is not notified; after 60 s it is', () => {
    const h = harness()
    h.push(pre('Bash', 'b1'), prompt())
    h.advance(10_000)
    h.push(post('Bash', 'b1')) // granted → wait clears
    h.advance(10_000)
    h.push(pre('Edit', 'e1'), prompt()) // waits again 20 s after the first notification
    expect(h.shown).toHaveLength(1)
    h.advance(10_000)
    h.push(post('Edit', 'e1'))
    h.advance(31_000) // 61 s after the first notification
    h.push(pre('Write', 'w1'), prompt())
    expect(h.shown.map((n) => n.body)).toEqual(['acme — Bash', 'acme — Write'])
  })

  it('QA m3: the default cooldown clock is monotonic — a wall-clock jump back does not suppress', () => {
    let mono = 5_000
    let wall = T0
    const perf = vi.spyOn(performance, 'now').mockImplementation(() => mono)
    const date = vi.spyOn(Date, 'now').mockImplementation(() => wall)
    try {
      expect(monotonicNow()).toBe(5_000)
      const shown: string[] = []
      const notifier = createNotifier({
        sink: (content) => shown.push(content.body),
        enabled: () => true,
        isMuted: () => false,
        isFocused: () => false,
        onClick: () => undefined
      })
      let state: OfficeState = initialState()
      const push = (...events: IngestEvent[]): void => {
        for (const event of events) state = reduce(state, event, wall)
        notifier.update(state)
      }
      push(pre('Bash', 'b1'), prompt())
      push(post('Bash', 'b1'))
      // The wall clock jumps back an hour while 61 s really pass.
      wall -= 60 * 60_000
      mono += NOTIFY_COOLDOWN_MS + 1_000
      push(pre('Edit', 'e1'), prompt())
      expect(shown).toEqual(['acme — Bash', 'acme — Edit'])
      // And a forward jump does not shorten the cooldown either.
      push(post('Edit', 'e1'))
      wall += 24 * 60 * 60_000
      mono += 1_000
      push(pre('Write', 'w1'), prompt())
      expect(shown).toHaveLength(2)
    } finally {
      perf.mockRestore()
      date.mockRestore()
    }
  })

  it('cooldown is per session: another session waiting meanwhile is notified', () => {
    const h = harness()
    h.push(pre('Bash', 'b1'), prompt())
    h.advance(1_000)
    h.push(
      ev('PreToolUse', { tool: 'Edit', toolUseId: 'x1', project: 'other' }, 's2'),
      ev('Notification', { notificationType: 'permission_prompt', project: 'other' }, 's2')
    )
    expect(h.shown.map((n) => n.body)).toEqual(['acme — Bash', 'other — Edit'])
  })

  it('a suppressed wait (focused) does not start the cooldown and is not notified later', () => {
    const h = harness()
    h.setFocused(true)
    h.push(pre('Bash', 'b1'), prompt())
    h.setFocused(false)
    h.advance(5_000)
    h.push(pre('Read', 'r1', { agentId: 'sub', agentType: 'x' })) // still the same wait
    expect(h.shown).toEqual([])
    h.push(post('Bash', 'b1'))
    h.advance(1_000)
    h.push(pre('Edit', 'e1'), prompt())
    expect(h.shown.map((n) => n.body)).toEqual(['acme — Edit'])
  })

  it('AC3: a muted session is not notified until it ends; SessionEnd clears the mute', () => {
    const h = harness({ cooldownMs: 0 })
    h.mutes.set(S, true)
    h.push(pre('Bash', 'b1'), prompt())
    h.push(post('Bash', 'b1'))
    h.push(pre('Edit', 'e1'), prompt())
    expect(h.shown).toEqual([])
    // What main does on SessionEnd (bus listener): clear the mute, forget the cooldown.
    h.push(ev('SessionEnd'))
    h.mutes.clear(S)
    h.notifier.forget(S)
    h.push(ev('SessionStart'), pre('Bash', 'b2'), prompt())
    expect(h.shown.map((n) => n.body)).toEqual(['acme — Bash'])
  })

  it('AC3: the global switch off → nothing; on again → the next new wait notifies', () => {
    const h = harness({ cooldownMs: 0 })
    h.setEnabled(false)
    h.push(pre('Bash', 'b1'), prompt())
    expect(h.shown).toEqual([])
    h.setEnabled(true)
    h.push(pre('Read', 'r1')) // the open wait is not notified late
    expect(h.shown).toEqual([])
    h.push(ev('Stop'))
    h.push(pre('Edit', 'e1'), prompt())
    expect(h.shown).toHaveLength(1)
  })

  it('AC4: the click handler selects that session', () => {
    const h = harness()
    h.push(pre('Bash', 'b1'), prompt())
    h.push(ev('PreToolUse', { tool: 'Edit', toolUseId: 'x' }, 's2'))
    h.push(ev('Notification', { notificationType: 'permission_prompt' }, 's2'))
    expect(h.clicks).toHaveLength(2)
    h.clicks[1]!()
    h.clicks[0]!()
    expect(h.clicked).toEqual(['s2', S])
  })

  it('AC5: focused window → none; packaged demo → none', () => {
    const focused = harness()
    focused.setFocused(true)
    focused.push(pre('Bash', 'b1'), prompt())
    expect(focused.shown).toEqual([])
    const demo = harness({ suppressed: true })
    demo.push(pre('Bash', 'b1'), prompt())
    expect(demo.shown).toEqual([])
  })

  it('AC5: subagent-only events never notify (start/stop, tools, scope changes of an open wait)', () => {
    const h = harness({ cooldownMs: 0 })
    const sub = { agentId: 'sub-a', agentType: 'helper' }
    h.push(
      ev('SubagentStart', sub),
      pre('Read', 'r1', sub),
      post('Read', 'r1', sub),
      ev('SubagentStop', sub),
      ev('Notification', { notificationType: 'idle_prompt' }),
      ev('UserPromptSubmit'),
      ev('Stop')
    )
    expect(h.shown).toEqual([])
    // A main wait, then a subagent's prompt merging into it and the scope shrinking.
    h.push(pre('Bash', 'b1'), prompt())
    expect(h.shown).toHaveLength(1)
    h.push(ev('SubagentStart', sub), pre('Grep', 'g1', sub), prompt(sub), post('Grep', 'g1', sub))
    expect(h.shown).toHaveLength(1)
  })

  it('a session that leaves the state drops its cooldown (bounded map)', () => {
    const h = harness()
    h.push(pre('Bash', 'b1'), prompt())
    h.push(ev('SessionEnd'))
    h.advance(1_000)
    h.push(pre('Bash', 'b2'), prompt()) // same id again: no cooldown carried over
    expect(h.shown).toHaveLength(2)
  })

  it('the first push after start notifies sessions that already wait (fresh notifier)', () => {
    const h = harness()
    h.push(pre('Bash', 'b1'), prompt())
    expect(h.shown).toHaveLength(1)
  })

  it('hostile session ids ("__proto__", "constructor") work as plain keys', () => {
    const h = harness()
    for (const id of ['__proto__', 'constructor', 'toString']) {
      h.push(
        ev('PreToolUse', { tool: 'Bash', toolUseId: `t-${id}` }, id),
        ev('Notification', { notificationType: 'permission_prompt' }, id)
      )
    }
    expect(h.shown).toHaveLength(3)
    h.clicks[0]!()
    expect(h.clicked).toEqual(['__proto__'])
  })
})

describe('createNotificationRecorder', () => {
  it('records title/body (oldest first, capped), click runs the handler', () => {
    const recorder = createNotificationRecorder()
    const clicked: number[] = []
    for (let i = 0; i < MAX_RECORDED + 5; i++) {
      recorder.sink(
        { title: 'Approval needed', body: `p${i} — Bash`, extra: 'x' } as NotificationContent,
        () => clicked.push(i)
      )
    }
    const list = recorder.list()
    expect(list).toHaveLength(MAX_RECORDED)
    expect(list[0]).toEqual({ title: 'Approval needed', body: 'p5 — Bash' })
    expect(recorder.click(0)).toBe(true)
    expect(recorder.click(MAX_RECORDED - 1)).toBe(true)
    expect(clicked).toEqual([5, MAX_RECORDED + 4])
    expect(recorder.click(MAX_RECORDED)).toBe(false)
    expect(recorder.click(-1)).toBe(false)
    expect(recorder.click(1.5)).toBe(false)
    expect(recorder.click(Number.NaN)).toBe(false)
  })
})

describe('maintenance US-004: notification health (GL-SRE-1)', () => {
  it('first failure: one warn line with the reason code only; blocked until a later show', () => {
    const warn = vi.fn()
    const health = createNotificationHealth({ warn })
    let changes = 0
    health.onChange(() => changes++)
    expect(health.blocked()).toBe(false)
    health.shown()
    expect(changes).toBe(0)

    health.failed('failed')
    health.failed('show-threw')
    health.failed('unsupported')
    expect(warn.mock.calls).toEqual([[NOTIFICATIONS_BLOCKED_LOG, { reason: 'failed' }]])
    expect(NOTIFICATIONS_BLOCKED_LOG).toBe('notifications blocked or failed')
    expect(health.blocked()).toBe(true)
    expect(changes).toBe(1)

    health.shown()
    expect(health.blocked()).toBe(false)
    expect(changes).toBe(2)
    // Blocked again later in the same run: the item comes back, the log stays at one line.
    health.failed('failed')
    expect(health.blocked()).toBe(true)
    expect(changes).toBe(3)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('an unknown reason is logged as `failed`; unsubscribe stops change calls', () => {
    const warn = vi.fn()
    const health = createNotificationHealth({ warn })
    const listener = vi.fn()
    const off = health.onChange(listener)
    off()
    health.failed('/secret/path' as 'failed')
    expect(warn.mock.calls).toEqual([[NOTIFICATIONS_BLOCKED_LOG, { reason: 'failed' }]])
    expect(listener).not.toHaveBeenCalled()
    expect(isNotificationFailureReason('show-threw')).toBe(true)
    expect(isNotificationFailureReason('denied')).toBe(false)
  })

  it('recorder: simulateFailure fails (not recorded) until cleared; the next one counts as shown', () => {
    const warn = vi.fn()
    const health = createNotificationHealth({ warn })
    const recorder = createNotificationRecorder(health)
    const content = { title: 'Approval needed', body: 'p — Bash' }
    recorder.sink(content, () => undefined)
    expect(health.blocked()).toBe(false)

    recorder.simulateFailure('show-threw')
    recorder.sink(content, () => undefined)
    recorder.sink(content, () => undefined)
    expect(recorder.list()).toHaveLength(1)
    expect(health.blocked()).toBe(true)
    expect(warn.mock.calls).toEqual([[NOTIFICATIONS_BLOCKED_LOG, { reason: 'show-threw' }]])

    recorder.simulateFailure(null)
    expect(health.blocked()).toBe(true)
    recorder.sink(content, () => undefined)
    expect(recorder.list()).toHaveLength(2)
    expect(health.blocked()).toBe(false)

    // A bogus reason clears the simulation instead of failing with it.
    recorder.simulateFailure('bogus' as 'failed')
    recorder.sink(content, () => undefined)
    expect(recorder.list()).toHaveLength(3)
  })
})

describe('mute store change events', () => {
  it('fires on real changes only (set, unset, clear); a throwing listener is contained', () => {
    const mutes = createMuteStore()
    let calls = 0
    mutes.onChange(() => {
      throw new Error('boom')
    })
    const off = mutes.onChange(() => calls++)
    mutes.set('a', true)
    mutes.set('a', true)
    mutes.set('a', false)
    mutes.set('a', false)
    mutes.clear('a')
    mutes.set('b', true)
    mutes.clear('b')
    expect(calls).toBe(4)
    off()
    mutes.set('c', true)
    expect(calls).toBe(4)
    expect(() => mutes.set('', true)).toThrow(TypeError)
    expect(calls).toBe(4)
  })
})

describe('snapshot muted flag', () => {
  it('is added from the mute store only (never from the reducer state)', () => {
    let state = initialState()
    state = reduce(state, ev('SessionStart'), T0)
    state = reduce(state, ev('SessionStart', {}, 's2'), T0)
    const forged = {
      ...state,
      sessions: { ...state.sessions, s2: { ...state.sessions['s2']!, muted: true as const } }
    }
    const snapshot = toSnapshot(forged, (id) => id === S)
    expect(snapshot.sessions[S]!.muted).toBe(true)
    expect('muted' in snapshot.sessions['s2']!).toBe(false)
    expect('muted' in toSnapshot(state).sessions[S]!).toBe(false)
  })
})

describe('tray mute submenu', () => {
  const NOW = T0 + 5_000
  const PREFS = {
    notifications: true,
    alwaysOnTop: false,
    compact: false,
    hideTargets: false,
    ambientLife: true,
    dayNight: true,
    sound: false,
    recordSessions: true
  }
  function stateWith(...ids: string[]): OfficeState {
    let state = initialState()
    for (const id of ids) {
      state = reduce(state, ev('PreToolUse', { tool: 'Bash', toolUseId: `t-${id}` }, id), T0)
      state = reduce(
        state,
        ev('Notification', { notificationType: 'permission_prompt', project: `proj-${id}` }, id),
        T0
      )
    }
    return state
  }
  const item = (
    items: TrayItem[],
    label: string
  ): Extract<TrayItem, { type: 'item' }> | undefined =>
    items.find(
      (i): i is Extract<TrayItem, { type: 'item' }> => i.type === 'item' && i.label === label
    )

  it('lists waiting sessions as checkboxes with mute actions; labels are project names only', () => {
    const state = stateWith('a', 'b')
    const model = trayModel(attentionOf(state, NOW), PREFS, state.sessions, (id) => id === 'b')
    const mute = item(model.items, TRAY_LABELS.mute)!
    expect(mute.enabled).toBe(true)
    expect(mute.submenu).toEqual([
      {
        type: 'item',
        label: 'proj-a',
        enabled: true,
        checked: false,
        action: { type: 'mute', sessionId: 'a', muted: true }
      },
      {
        type: 'item',
        label: 'proj-b',
        enabled: true,
        checked: true,
        action: { type: 'mute', sessionId: 'b', muted: false }
      }
    ])
    const labels = JSON.stringify(mute.submenu!.map((i) => (i.type === 'item' ? i.label : '')))
    expect(labels).not.toMatch(/Bash|t-|SECRET/)
  })

  it('absent when nothing waits; empty project → `session`', () => {
    const idle = reduce(initialState(), ev('SessionStart'), T0)
    expect(
      item(trayModel(attentionOf(idle, NOW), PREFS, idle.sessions).items, TRAY_LABELS.mute)
    ).toBeUndefined()
    let state = reduce(initialState(), ev('PreToolUse', { tool: 'Bash', project: '' }, 'x'), T0)
    state = reduce(
      state,
      ev('Notification', { notificationType: 'permission_prompt', project: '' }, 'x'),
      T0
    )
    const model = trayModel(attentionOf(state, NOW), PREFS, state.sessions)
    expect(item(model.items, TRAY_LABELS.mute)!.submenu![0]).toMatchObject({ label: 'session' })
  })
})

describe('detail panel model: muted', () => {
  it('reflects the snapshot flag of the selected session', () => {
    const state = reduce(initialState(), ev('SessionStart'), T0)
    const selection = { sessionId: S, agentId: 'main' }
    expect(detailModel(toSnapshot(state), selection, T0, [])!.muted).toBe(false)
    expect(
      detailModel(
        toSnapshot(state, () => true),
        selection,
        T0,
        []
      )!.muted
    ).toBe(true)
  })
})

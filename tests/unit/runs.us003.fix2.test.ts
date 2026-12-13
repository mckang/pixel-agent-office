// command-center US-003 T4 (fix round 2): the renderer-wide re-arm after any card goes away or
// moves (sec CC-US003-L2), no stale second notification when a run's wait falls back to the
// session's own wait (QA RV-1), and stacked cards at small office sizes (QA RV-2).
import { describe, expect, it } from 'vitest'
import { MAIN_AGENT_ID, type OfficeState, type SessionState } from '../../src/shared/types'
import { createApprovals } from '../../src/main/runs/approvals'
import {
  runWaitsOf,
  withRunApprovalWaits,
  type RunWait,
  type RunWaitMemory
} from '../../src/main/runs/attention'
import { createNotifier, NOTIFY_COOLDOWN_MS, type NotificationContent } from '../../src/main/notify'
import { createCardChanges } from '../../src/renderer/ui/approvalArming'
import {
  APPROVAL_ARM_DELAY_MS,
  armsAt,
  CARD_GAP,
  CARD_MARGIN,
  layoutCards,
  spotMoved,
  type CardBox
} from '../../src/renderer/ui/approvalModel'

describe('sec L2: every card re-arms after any card goes away or moves', () => {
  it('armsAt: the later of mount and last change, plus the delay', () => {
    expect(armsAt(1_000, Number.NEGATIVE_INFINITY)).toBe(1_000 + APPROVAL_ARM_DELAY_MS)
    expect(armsAt(1_000, 400)).toBe(1_000 + APPROVAL_ARM_DELAY_MS)
    // Card B armed long ago; card A went away at 9 000: B is unarmed until 9 500.
    expect(armsAt(1_000, 9_000)).toBe(9_000 + APPROVAL_ARM_DELAY_MS)
  })

  it('createCardChanges: notes the latest change and tells every listener', () => {
    let clock = 100
    const changes = createCardChanges(() => clock)
    expect(changes.last()).toBe(Number.NEGATIVE_INFINITY)
    const heard: string[] = []
    const off = changes.subscribe(() => heard.push('a'))
    changes.subscribe(() => heard.push('b'))
    changes.note()
    expect(changes.last()).toBe(100)
    clock = 50
    changes.note() // never goes back in time
    expect(changes.last()).toBe(100)
    off()
    changes.note(700)
    expect(changes.last()).toBe(700)
    expect(heard).toEqual(['a', 'b', 'a', 'b', 'b'])
  })

  it('spotMoved: only a placed card that changed spot counts', () => {
    expect(spotMoved(undefined, { left: 1, top: 2 })).toBe(false)
    expect(spotMoved({ left: 1, top: 2 }, { left: 1, top: 2 })).toBe(false)
    expect(spotMoved({ left: 1, top: 2 }, { left: 1, top: 3 })).toBe(true)
    expect(spotMoved({ left: 0, top: 2 }, { left: 1, top: 2 })).toBe(true)
  })
})

describe('QA RV-2: small offices stack the cards before any cascade', () => {
  const box = (key: string, x: number, top: number, width = 288, height = 107): CardBox => ({
    key,
    anchor: { x, top, bottom: top + 32 },
    width,
    height
  })
  type Spot = { left: number; top: number }
  const overlap = (a: Spot, ab: CardBox, b: Spot, bb: CardBox): boolean =>
    Math.min(a.left + ab.width, b.left + bb.width) > Math.max(a.left, b.left) &&
    Math.min(a.top + ab.height, b.top + bb.height) > Math.max(a.top, b.top)
  const check = (boxes: CardBox[], w: number, h: number): Map<string, Spot> => {
    const spots = layoutCards(boxes, w, h)
    for (let i = 0; i < boxes.length; i++) {
      const s = spots.get(boxes[i]!.key)!
      expect(s.left).toBeGreaterThanOrEqual(CARD_MARGIN)
      expect(s.top).toBeGreaterThanOrEqual(CARD_MARGIN)
      expect(s.left + boxes[i]!.width).toBeLessThanOrEqual(w - CARD_MARGIN)
      expect(s.top + boxes[i]!.height).toBeLessThanOrEqual(h - CARD_MARGIN)
      for (let j = i + 1; j < boxes.length; j++) {
        expect(overlap(s, boxes[i]!, spots.get(boxes[j]!.key)!, boxes[j]!)).toBe(false)
      }
    }
    return spots
  }

  it('minimum window (office 496×290): two cards in either order never overlap', () => {
    for (const [a, b] of [
      [box('a', 270, 192), box('b', 190, 196)],
      [box('b', 190, 196), box('a', 270, 192)],
      [box('a', 100, 60), box('b', 120, 240)],
      [box('a', 400, 250), box('b', 380, 250)]
    ] as const) {
      check([a, b], 496, 290)
    }
    const spots = check([box('a', 270, 192), box('b', 190, 196)], 496, 290)
    expect(spots.get('b')!.top - spots.get('a')!.top).toBe(107 + CARD_GAP)
  })

  it('a single column keeps each card near its character (natural left)', () => {
    const spots = check([box('a', 150, 200), box('b', 350, 200)], 496, 290)
    expect(spots.get('a')!.left).toBe(CARD_MARGIN)
    expect(spots.get('b')!.left).toBe(496 - 288 - CARD_MARGIN)
  })

  it('wide but short office: cards go side by side in columns', () => {
    const boxes = [box('a', 300, 60), box('b', 320, 60), box('c', 340, 60), box('d', 360, 60)]
    check(boxes, 900, 240)
  })

  it('no stack fits: falls back to the cascade (inside, never two on one spot)', () => {
    const boxes = [box('a', 200, 150, 288, 110), box('b', 240, 150, 288, 110)]
    boxes.push(box('c', 280, 160, 288, 110))
    const spots = layoutCards(boxes, 496, 280)
    expect(new Set([...spots.values()].map((s) => `${s.left},${s.top}`)).size).toBe(3)
  })

  it('normal sizes: the first card keeps its natural spot (no stacking needed)', () => {
    const spots = check([box('a', 500, 400), box('b', 540, 400)], 1100, 700)
    expect(spots.get('a')).toEqual({ left: 500 - 144, top: 400 - CARD_GAP - 107 })
  })
})

describe('QA RV-1: falling back to the session’s own wait is never a new wait', () => {
  const SID = 'aaaaaaaa-1111-4222-8333-dddddddddddd'
  const session = (extra: Partial<SessionState> = {}): SessionState => ({
    id: SID,
    project: 'proj',
    status: 'working',
    agents: { [MAIN_AGENT_ID]: { id: MAIN_AGENT_ID, type: 'main', isMain: true, startedAt: 1 } },
    lastEventAt: 1,
    ...extra
  })
  const ownWait = (since: number): SessionState =>
    session({
      waiting: 'approval',
      waitingSince: since,
      approval: { agentIds: [MAIN_AGENT_ID], tools: [] }
    })
  const wait: RunWait = { runId: 'run-1', sessionId: SID, projectName: 'proj', tool: 'Bash' }
  const st = (s: SessionState): Pick<OfficeState, 'sessions'> => ({ sessions: { [SID]: s } })

  it('keeps the run start after the run stops waiting, until the own wait clears', () => {
    const memory: RunWaitMemory = new Map()
    withRunApprovalWaits(st(session()), [wait], memory, 1_000)
    expect(
      withRunApprovalWaits(st(ownWait(2_000)), [wait], memory, 2_000).sessions[SID]
    ).toMatchObject({ waitingSince: 1_000 })
    // Answered / timed out: the session still waits by the same own event → still 1 000.
    const after = withRunApprovalWaits(st(ownWait(2_000)), [], memory, 90_000)
    expect(after.sessions[SID]!.waitingSince).toBe(1_000)
    // The own wait clears (next hook event): forgotten.
    const cleared = st(session())
    expect(withRunApprovalWaits(cleared, [], memory, 91_000)).toBe(cleared)
    expect(memory.size).toBe(0)
    // A genuinely new own wait later keeps its own start.
    const fresh = st(ownWait(95_000))
    expect(withRunApprovalWaits(fresh, [], memory, 95_000)).toBe(fresh)
  })

  it('a different own wait (a new prompt) is not carried', () => {
    const memory: RunWaitMemory = new Map()
    withRunApprovalWaits(st(ownWait(2_000)), [wait], memory, 1_000)
    const next = st(ownWait(50_000))
    expect(withRunApprovalWaits(next, [], memory, 60_000)).toBe(next)
    expect(memory.size).toBe(0)
  })

  it('an own wait that only appears after the run stopped waiting is its own wait', () => {
    const memory: RunWaitMemory = new Map()
    withRunApprovalWaits(st(session()), [wait], memory, 1_000)
    const later = st(ownWait(70_000))
    expect(withRunApprovalWaits(later, [], memory, 70_000)).toBe(later)
  })

  it('the wait started before init continues under the session id', () => {
    const memory: RunWaitMemory = new Map()
    const early: RunWait = { runId: 'run-1', projectName: 'proj', tool: 'Bash' }
    withRunApprovalWaits(st(session()), [early], memory, 1_000)
    const out = withRunApprovalWaits(st(session()), [wait], memory, 5_000)
    expect(out.sessions[SID]!.waitingSince).toBe(1_000)
    expect([...memory.keys()]).toEqual([SID])
  })

  it('user answers after the own prompt, past the cooldown: still one notification', () => {
    let now = 1_000_000
    const approvals = createApprovals({ now: () => now })
    const memory: RunWaitMemory = new Map()
    let base = st(session())
    const run = {
      id: 'run-1',
      projectName: 'proj',
      status: 'running' as const,
      startedAt: 1,
      sessionId: SID
    }
    const view = (): Pick<OfficeState, 'sessions'> =>
      withRunApprovalWaits(base, runWaitsOf([run], approvals.pendingFor), memory, now)
    const shown: NotificationContent[] = []
    const notifier = createNotifier({
      sink: (c) => shown.push(c),
      enabled: () => true,
      isMuted: () => false,
      isFocused: () => false,
      onClick: () => {},
      now: () => now
    })
    approvals.onChange(() => notifier.update(view()))
    notifier.update(view())
    approvals.submit(
      'run-1',
      { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } },
      () => {}
    )
    now += 1_000
    base = st(ownWait(now))
    notifier.update(view())
    now += NOTIFY_COOLDOWN_MS + 1_000
    approvals.decide('run-1', approvals.pendingFor('run-1')[0]!.requestId, true)
    notifier.update(view())
    expect(shown).toHaveLength(1)
    // The CLI's next hook event clears the own wait; a later new own prompt notifies again.
    base = st(session())
    notifier.update(view())
    now += NOTIFY_COOLDOWN_MS + 1_000
    base = st(ownWait(now))
    notifier.update(view())
    expect(shown).toHaveLength(2)
  })
})

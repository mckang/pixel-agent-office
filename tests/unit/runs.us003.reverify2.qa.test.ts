// QA re-verification round 2 (command-center US-003, fix T4): risk paths beyond the SDE's fix2
// tests.
// - QA RV-1: the full lifecycle with a real clock: run request → own prompt → timeout / stop
//   past the cooldown → no second notification; the own wait clears; a genuinely new CLI prompt
//   then still notifies. A changed own wait (new prompt without a clear between) notifies too.
// - QA RV-2: property check over many anchor positions and office sizes: whenever two cards fit
//   in the office (side by side or stacked) they never overlap and stay inside; at normal sizes
//   the first card keeps its natural spot (the stack fallback never kicks in there).
// - sec L2: a card whose character keeps moving re-arms 500 ms after the last move (never
//   permanently disarmed), modelled on the real clock record.
import { describe, expect, it } from 'vitest'
import {
  MAIN_AGENT_ID,
  type OfficeState,
  type RunView,
  type SessionState
} from '../../src/shared/types'
import { createApprovals } from '../../src/main/runs/approvals'
import { runWaitsOf, withRunApprovalWaits, type RunWaitMemory } from '../../src/main/runs/attention'
import { createNotifier, NOTIFY_COOLDOWN_MS, type NotificationContent } from '../../src/main/notify'
import { createCardChanges } from '../../src/renderer/ui/approvalArming'
import {
  APPROVAL_ARM_DELAY_MS,
  armsAt,
  CARD_GAP,
  CARD_MARGIN,
  cardPlacement,
  layoutCards,
  type CardBox
} from '../../src/renderer/ui/approvalModel'

const payload = (command: string): Record<string, unknown> => ({
  hook_event_name: 'PermissionRequest',
  tool_name: 'Bash',
  tool_input: { command }
})

describe('QA RV-1 round 2: lifecycle over the notifier with a real clock', () => {
  const SID = 'aaaaaaaa-1111-4222-8333-ffffffffffff'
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
      approval: { agentIds: [MAIN_AGENT_ID], tools: [{ agentId: MAIN_AGENT_ID, tool: 'Bash' }] }
    })
  const run: RunView = {
    id: 'run-1',
    projectName: 'proj',
    status: 'running',
    startedAt: 1,
    sessionId: SID
  }

  // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
  function harness() {
    const clock = { now: 5_000_000 }
    const timers: Array<() => void> = []
    const approvals = createApprovals({
      now: () => clock.now,
      timers: { setTimeout: (cb) => timers.push(cb), clearTimeout: () => {} }
    })
    const memory: RunWaitMemory = new Map()
    let base: Pick<OfficeState, 'sessions'> = { sessions: { [SID]: session() } }
    const view = (): Pick<OfficeState, 'sessions'> =>
      withRunApprovalWaits(
        base,
        approvals.pendingCount() > 0 ? runWaitsOf([run], approvals.pendingFor) : [],
        memory,
        clock.now
      )
    const shown: NotificationContent[] = []
    const notifier = createNotifier({
      sink: (c) => shown.push(c),
      enabled: () => true,
      isMuted: () => false,
      isFocused: () => false,
      onClick: () => {},
      now: () => clock.now
    })
    approvals.onChange(() => notifier.update(view()))
    const setBase = (s: SessionState): void => {
      base = { sessions: { [SID]: s } }
      notifier.update(view())
    }
    notifier.update(view())
    return {
      clock,
      approvals,
      memory,
      shown,
      view,
      setBase,
      fireTimers: () => {
        for (const cb of timers.splice(0)) cb()
      }
    }
  }

  it('timeout past the cooldown → one; own wait clears; a genuinely new CLI prompt → two', () => {
    const h = harness()
    h.approvals.submit('run-1', payload('ls'), () => {})
    expect(h.shown).toHaveLength(1)
    h.clock.now += 1_000
    h.setBase(ownWait(h.clock.now))
    h.clock.now += NOTIFY_COOLDOWN_MS + 1_000
    h.fireTimers()
    expect(h.approvals.pendingCount()).toBe(0)
    expect(h.shown).toHaveLength(1)
    // Still waiting by its own event: the tray keeps the wait, with the run's start.
    expect(h.view().sessions[SID]!.waiting).toBe('approval')
    // The CLI's next event clears its own wait: nothing waits, the memory is empty.
    h.clock.now += 1_000
    h.setBase(session())
    expect(h.view().sessions[SID]!.waiting).toBeUndefined()
    expect(h.memory.size).toBe(0)
    // Later, a new permission prompt of the CLI itself (not a run request) notifies.
    h.clock.now += NOTIFY_COOLDOWN_MS + 1_000
    h.setBase(ownWait(h.clock.now))
    expect(h.shown).toHaveLength(2)
  })

  it('run stopped (denyRun) past the cooldown while the own wait stays → still one', () => {
    const h = harness()
    h.approvals.submit('run-1', payload('ls'), () => {})
    h.clock.now += 500
    h.setBase(ownWait(h.clock.now))
    h.clock.now += NOTIFY_COOLDOWN_MS + 1_000
    h.approvals.denyRun('run-1', 'stopped')
    expect(h.approvals.pendingCount()).toBe(0)
    expect(h.shown).toHaveLength(1)
  })

  it('answered past the cooldown with the own prompt BEFORE the request → still one', () => {
    const h = harness()
    h.setBase(ownWait(h.clock.now))
    expect(h.shown).toHaveLength(1)
    h.clock.now += 2_000
    h.approvals.submit('run-1', payload('ls'), () => {})
    h.clock.now += NOTIFY_COOLDOWN_MS + 1_000
    h.approvals.decide('run-1', h.approvals.pendingFor('run-1')[0]!.requestId, false)
    expect(h.shown).toHaveLength(1)
  })

  it('after the run ended, a changed own wait (a new prompt, no clear between) notifies', () => {
    const h = harness()
    h.approvals.submit('run-1', payload('ls'), () => {})
    h.clock.now += 1_000
    h.setBase(ownWait(h.clock.now))
    h.clock.now += NOTIFY_COOLDOWN_MS + 1_000
    h.fireTimers()
    expect(h.shown).toHaveLength(1)
    h.clock.now += 5_000
    h.setBase(ownWait(h.clock.now))
    expect(h.shown).toHaveLength(2)
    expect(h.memory.size).toBe(0)
  })

  // INFO (not a regression): the run's next request while the CLI's own wait from the timed-out
  // call never cleared (no hook event between; with the real CLI a PreToolUse precedes each
  // PermissionRequest and clears it) continues the old wait, so it does not notify again. The
  // tray still lists it. Before T4 this case did not notify either (min with the same own start).
  it('INFO: a next request while the old own wait never cleared continues the old wait', () => {
    const h = harness()
    h.approvals.submit('run-1', payload('ls'), () => {})
    h.clock.now += 1_000
    h.setBase(ownWait(h.clock.now))
    h.clock.now += NOTIFY_COOLDOWN_MS + 1_000
    h.fireTimers()
    h.clock.now += NOTIFY_COOLDOWN_MS + 1_000
    h.approvals.submit('run-1', payload('pwd'), () => {})
    expect(h.view().sessions[SID]!.waiting).toBe('approval')
    expect(h.shown).toHaveLength(1)
  })
})

describe('QA RV-2 round 2: layout property over positions and sizes', () => {
  // Deterministic pseudo-random (mulberry32).
  function rng(seed: number): () => number {
    let a = seed >>> 0
    return () => {
      a = (a + 0x6d2b79f5) >>> 0
      let t = a
      t = Math.imul(t ^ (t >>> 15), t | 1)
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  }
  type Spot = { left: number; top: number }
  const overlap = (a: Spot, ab: CardBox, b: Spot, bb: CardBox): boolean =>
    a.left < b.left + bb.width &&
    b.left < a.left + ab.width &&
    a.top < b.top + bb.height &&
    b.top < a.top + ab.height
  const inside = (s: Spot, b: CardBox, w: number, h: number): boolean =>
    s.left >= CARD_MARGIN - 0.5 &&
    s.top >= CARD_MARGIN - 0.5 &&
    s.left + b.width <= w - CARD_MARGIN + 0.5 &&
    s.top + b.height <= h - CARD_MARGIN + 0.5

  const sizes: Array<[number, number]> = [
    [496, 290],
    [520, 320],
    [640, 360],
    [800, 500],
    [1100, 670],
    [1400, 870]
  ]

  it('two cards: whenever they fit (stacked or side by side) → no overlap, both inside', () => {
    const rand = rng(20261213)
    const failures: unknown[] = []
    for (const [w, h] of sizes) {
      for (let i = 0; i < 400; i++) {
        const mk = (key: string): CardBox => {
          const top = Math.round(rand() * (h - 40))
          return {
            key,
            anchor: { x: Math.round(rand() * w), top, bottom: top + 32 },
            width: 288,
            height: 90 + Math.round(rand() * 50)
          }
        }
        const boxes = [mk('a'), mk('b')]
        const fitsStacked = boxes[0]!.height + boxes[1]!.height + CARD_GAP <= h - 2 * CARD_MARGIN
        const fitsSide = 2 * 288 + CARD_GAP <= w - 2 * CARD_MARGIN
        if (!fitsStacked && !fitsSide) continue
        const spots = layoutCards(boxes, w, h)
        const a = spots.get('a')!
        const b = spots.get('b')!
        if (
          overlap(a, boxes[0]!, b, boxes[1]!) ||
          !inside(a, boxes[0]!, w, h) ||
          !inside(b, boxes[1]!, w, h)
        ) {
          failures.push({ w, h, boxes, a, b })
        }
      }
    }
    expect(failures.slice(0, 3)).toEqual([])
  })

  it('normal sizes (≥ 800×500): the first card always keeps its natural spot', () => {
    const rand = rng(7)
    const moved: unknown[] = []
    for (const [w, h] of sizes.filter(([sw]) => sw >= 800)) {
      for (let i = 0; i < 400; i++) {
        const mk = (key: string): CardBox => {
          const top = Math.round(40 + rand() * (h - 80))
          return {
            key,
            anchor: { x: Math.round(rand() * w), top, bottom: top + 32 },
            width: 288,
            height: 110
          }
        }
        const boxes = [mk('a'), mk('b')]
        const natural = cardPlacement({ ...boxes[0]!, areaWidth: w, areaHeight: h })
        const got = layoutCards(boxes, w, h).get('a')!
        if (got.left !== natural.left || got.top !== natural.top) moved.push({ w, h, boxes, got })
      }
    }
    expect(moved.slice(0, 3)).toEqual([])
  })
})

describe('sec L2 round 2: a card whose character keeps moving is never disarmed for good', () => {
  it('re-arms APPROVAL_ARM_DELAY_MS after the last move, however long it walked', () => {
    let clock = 0
    const changes = createCardChanges(() => clock)
    const mountedAt = 0
    // The character walks for 6 s; its card moves every 16 ms frame.
    for (clock = 100; clock <= 6_100; clock += 16) changes.note()
    const last = changes.last()
    expect(armsAt(mountedAt, last)).toBe(last + APPROVAL_ARM_DELAY_MS)
    // While walking it can never answer; once still for the delay it can.
    expect(clock - 16 < armsAt(mountedAt, last)).toBe(true)
    expect(last + APPROVAL_ARM_DELAY_MS - armsAt(mountedAt, changes.last())).toBe(0)
  })
})

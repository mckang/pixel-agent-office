// office-life US-004 QA: gaps found while verifying the chat routine.
// - heldTile covers chat goals (the sde reported that dropping chat from heldTile is not caught:
//   the target-tile reservation hides it except for one step after a join).
// - Both chatters interrupted by the same snapshot (subagents of one session) → no orphan state.
// - The partner leaves (SessionEnd) or gets an approval while both are still walking out.
// - hideTargets never changes a chat symbol; a chat request never carries anything but a symbol.
import { describe, expect, it } from 'vitest'
import type { AgentState, OfficeState, SessionState } from '../../src/shared/types'
import { CHAT_SYMBOLS, bubbleRequests } from '../../src/renderer/engine/bubbles'
import {
  CHAT_SPOTS,
  createRoutine,
  heldSpot,
  heldTile,
  joinChat,
  routineKind,
  type ChatGoal
} from '../../src/renderer/engine/routines'
import {
  createWorld,
  reconcile,
  step,
  type Character,
  type World
} from '../../src/renderer/engine/sim'
import { STEP_S } from './simSettle'

function agent(id: string, tool?: string): AgentState {
  return {
    id,
    type: id === 'main' ? 'main' : 'helper',
    isMain: id === 'main',
    startedAt: id === 'main' ? 1 : 2,
    ...(tool ? { activities: [{ tool, since: 1, toolUseId: `${id}-${tool}` }] } : {})
  }
}

function session(
  id: string,
  agents: AgentState[],
  extra: Partial<SessionState> = {}
): SessionState {
  return {
    id,
    project: id,
    status: 'idle',
    agents: Object.fromEntries(agents.map((a) => [a.id, a])),
    lastEventAt: 1,
    ...extra
  }
}

const office = (...sessions: SessionState[]): OfficeState => ({
  sessions: Object.fromEntries(sessions.map((s) => [s.id, s])),
  updatedAt: 1
})

function runUntil(world: World, until: () => boolean, max = 600): void {
  let t = 0
  while (!until()) {
    if (t > max) throw new Error(`condition not met within ${max} s`)
    step(world, STEP_S)
    t += STEP_S
  }
}

function run(world: World, seconds: number, each?: () => void): void {
  for (let i = 0; i < Math.round(seconds / STEP_S); i++) {
    step(world, STEP_S)
    each?.()
  }
}

const chatGoal = (c: Character): ChatGoal | undefined =>
  c.routine.goal?.kind === 'chat' ? c.routine.goal : undefined

function untilChatStarts(world: World): [Character, Character] {
  let pair: [Character, Character] | undefined
  runUntil(world, () => {
    for (const c of world.characters.values()) {
      const g = chatGoal(c)
      if (g?.lead && c.routine.phase === 'walkingOut') {
        pair = [c, world.characters.get(g.partner)!]
        return true
      }
    }
    return false
  })
  return pair!
}

const TWO = (): OfficeState => office(session('p', [agent('main')]), session('q', [agent('main')]))

describe('QA: heldTile / heldSpot for chat goals', () => {
  const lead: ChatGoal = {
    kind: 'chat',
    tile: CHAT_SPOTS[0][0],
    other: CHAT_SPOTS[0][1],
    partner: 'x/main',
    facing: 'right',
    lead: true,
    length: 4,
    topic: 0,
    since: undefined
  }

  it('a chat holds its own tile while walking out and lingering, not while returning / seated', () => {
    const r = createRoutine('y/main')
    joinChat(r, 'x/main', lead)
    // The partner holds the lead's `other` tile straight after the join, before it retargets.
    expect(heldTile(r)).toEqual(CHAT_SPOTS[0][1])
    expect(heldSpot(r)).toBeUndefined()
    r.phase = 'lingering'
    expect(heldTile(r)).toEqual(CHAT_SPOTS[0][1])
    r.phase = 'returning'
    expect(heldTile(r)).toBeUndefined()
    r.phase = 'seated'
    expect(heldTile(r)).toBeUndefined()
  })
})

describe('QA: AC2 edge cases', () => {
  it('both chatters interrupted by one snapshot (subagents of one session): no orphan, both home', () => {
    const world = createWorld()
    reconcile(world, office(session('s', [agent('main'), agent('helper')])))
    const [lead, partner] = untilChatStarts(world)
    runUntil(world, () => lead.chat !== undefined || partner.chat !== undefined, 30)
    // The user submits a prompt: the session is working, both agents stop resting together.
    reconcile(world, office(session('s', [agent('main'), agent('helper')], { status: 'working' })))
    expect([lead.routine.phase, partner.routine.phase]).toEqual(['seated', 'seated'])
    expect([lead.chat, partner.chat]).toEqual([undefined, undefined])
    expect([lead.target.kind, partner.target.kind]).toEqual(['home', 'home'])
    runUntil(world, () => lead.state === 'seated' && partner.state === 'seated', 30)
    run(world, 120, () => {
      expect(routineKind(lead.routine)).toBe('none')
      expect(routineKind(partner.routine)).toBe('none')
      expect([lead.chat, partner.chat]).toEqual([undefined, undefined])
    })
  })

  it('SessionEnd of the partner while both still walk out: the lead turns back within 1 s', () => {
    const world = createWorld()
    reconcile(world, TWO())
    const [lead, partner] = untilChatStarts(world)
    run(world, 0.2)
    expect(lead.routine.phase).toBe('walkingOut')
    const keep = lead.sessionId
    reconcile(world, office(session(keep, [agent('main')])))
    expect(partner.state).toBe('leaving')
    let returnedAt = -1
    const t0 = world.time
    run(world, 1, () => {
      if (returnedAt < 0 && lead.routine.phase !== 'walkingOut') returnedAt = world.time
      expect(lead.chat).toBeUndefined()
    })
    expect(returnedAt).toBeGreaterThan(0)
    expect(returnedAt - t0).toBeLessThanOrEqual(1)
    expect(lead.target.kind).toBe('home')
    runUntil(world, () => lead.state === 'seated' && !world.characters.has(partner.key), 30)
    expect(routineKind(lead.routine)).toBe('none')
  })

  it('an approval for the lead while both still walk out: hand up, partner turns back', () => {
    const world = createWorld()
    reconcile(world, TWO())
    const [lead, partner] = untilChatStarts(world)
    run(world, 0.2)
    const snap = TWO()
    snap.sessions[lead.sessionId] = session(lead.sessionId, [agent('main')], {
      status: 'working',
      waiting: 'approval',
      waitingSince: 1,
      approval: { agentIds: ['main'], tools: [] }
    })
    reconcile(world, snap)
    expect(lead.raisedHand).toBe(true)
    expect(lead.routine.phase).toBe('seated')
    step(world, STEP_S)
    expect(lead.anim).toBe('walkRaise')
    expect(partner.routine.phase).toBe('returning')
    runUntil(world, () => lead.state === 'seated' && partner.state === 'seated', 30)
    expect(lead.anim).toBe('raise')
    expect([lead.chat, partner.chat]).toEqual([undefined, undefined])
  })
})

describe('QA: AC3 chat text', () => {
  it('hideTargets does not change a chat symbol; non-symbols never make a chat request', () => {
    const base = { x: 0, y: 0, pose: 'standSide' as const, isMain: true }
    for (const hideTargets of [false, true]) {
      const out = bubbleRequests(
        [
          ...CHAT_SYMBOLS.map((chat, i) => ({ ...base, key: `k${i}`, chat })),
          { ...base, key: 'secret', chat: '/Users/dev/secret-project' },
          { ...base, key: 'empty', chat: '' }
        ],
        { hideTargets }
      )
      expect(out.map((r) => [r.kind, r.text])).toEqual(CHAT_SYMBOLS.map((s) => ['chat', s]))
    }
  })
})

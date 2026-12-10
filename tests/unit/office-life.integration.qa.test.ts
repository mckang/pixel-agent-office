// QA office-life integration (EPIC mode): cross-story behaviour of the simulation — chat
// (US-004), typing sparks (US-006), approval (glanceability) and the ambient settings (US-007)
// in one world, plus lighting settings (US-005) toggled while routines run.
import { describe, expect, it } from 'vitest'
import type { AgentState, OfficeState, SessionState } from '../../src/shared/types'
import { routineKind, type ChatGoal } from '../../src/renderer/engine/routines'
import {
  createWorld,
  reconcile,
  setAmbient,
  step,
  worldParticles,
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

/** Two resting chatters, a typist (Edit running) and a session waiting for an approval. */
const MIXED = (): OfficeState =>
  office(
    session('p', [agent('main')]),
    session('q', [agent('main')]),
    session('t', [agent('main', 'Edit')], { status: 'working' }),
    session('w', [agent('main', 'Edit')], {
      status: 'working',
      waiting: 'approval',
      approval: { agentIds: ['main'], tools: [] },
      waitingSince: 1
    })
  )

function runUntil(world: World, until: () => boolean, max = 600): void {
  let t = 0
  while (!until()) {
    if (t > max) throw new Error(`condition not met within ${max} s`)
    step(world, STEP_S)
    t += STEP_S
  }
}

const chatGoal = (c: Character): ChatGoal | undefined =>
  c.routine.goal?.kind === 'chat' ? c.routine.goal : undefined

function untilTalking(world: World): [Character, Character] {
  let pair: [Character, Character] | undefined
  runUntil(world, () => {
    for (const c of world.characters.values()) {
      const g = chatGoal(c)
      if (g?.lead && g.since !== undefined) {
        pair = [c, world.characters.get(g.partner)!]
        return true
      }
    }
    return false
  })
  return pair!
}

const ON = { life: true, dayNight: true, sound: false }

describe('QA integration: chat + sparks + approval + settings in one world', () => {
  it('Day/night and Sound toggles mid-chat change nothing in the routines, chat or sparks', () => {
    const world = createWorld()
    setAmbient(world, ON)
    reconcile(world, MIXED())
    const [lead, partner] = untilTalking(world)
    const typist = world.characters.get('t/main')!
    runUntil(world, () => worldParticles(world).length > 0, 5)
    const goals = [JSON.stringify(lead.routine.goal), JSON.stringify(partner.routine.goal)]
    for (const next of [{ ...ON, dayNight: false }, { ...ON, dayNight: false, sound: true }, ON]) {
      expect(setAmbient(world, next)).toBe(true)
      step(world, STEP_S)
      expect([lead.routine.phase, partner.routine.phase]).toEqual(['lingering', 'lingering'])
      expect([JSON.stringify(lead.routine.goal), JSON.stringify(partner.routine.goal)]).toEqual(
        goals
      )
      expect(typist.particles).toBeDefined()
    }
    // Sparks keep coming while the chat goes on.
    runUntil(world, () => worldParticles(world).length > 0, 2)
  })

  it('Ambient life off: chat over for both, sparks gone in the same step, the asker untouched', () => {
    const world = createWorld()
    setAmbient(world, ON)
    reconcile(world, MIXED())
    const ask = world.characters.get('w/main')!
    const home = { x: ask.x, y: ask.y }
    const [lead, partner] = untilTalking(world)
    runUntil(world, () => worldParticles(world).length > 0, 5)
    expect(ask.raisedHand).toBe(true)
    setAmbient(world, { ...ON, life: false })
    expect(worldParticles(world)).toEqual([])
    step(world, STEP_S)
    expect([routineKind(lead.routine), routineKind(partner.routine)]).toEqual(['none', 'none'])
    expect([lead.chat, partner.chat]).toEqual([undefined, undefined])
    runUntil(world, () => lead.state === 'seated' && partner.state === 'seated', 30)
    for (let i = 0; i < Math.round(60 / STEP_S); i++) {
      step(world, STEP_S)
      expect(worldParticles(world)).toEqual([])
      expect([routineKind(lead.routine), routineKind(partner.routine)]).toEqual(['none', 'none'])
    }
    // The approval session never left its seat and kept its hand up through all of it.
    expect({ x: ask.x, y: ask.y, state: ask.state, hand: ask.raisedHand }).toEqual({
      ...home,
      state: 'seated',
      hand: true
    })
    expect(routineKind(ask.routine)).toBe('none')
  })

  it('the asker never takes a break while the others chat and the typist sparks (10 min)', () => {
    const world = createWorld()
    setAmbient(world, ON)
    reconcile(world, MIXED())
    const ask = world.characters.get('w/main')!
    const typist = world.characters.get('t/main')!
    const home = { x: ask.x, y: ask.y }
    let chats = 0
    let wasChat = false
    for (let i = 0; i < Math.round(600 / STEP_S); i++) {
      step(world, STEP_S)
      expect(routineKind(ask.routine)).toBe('none')
      expect(routineKind(typist.routine)).toBe('none')
      expect({ x: ask.x, y: ask.y, hand: ask.raisedHand }).toEqual({ ...home, hand: true })
      const now = [...world.characters.values()].some((c) => c.chat !== undefined)
      if (now && !wasChat) chats++
      wasChat = now
    }
    expect(chats).toBeGreaterThan(0)
  })
})

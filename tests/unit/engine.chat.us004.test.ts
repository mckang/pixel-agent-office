// office-life US-004: resting characters chat. The pure chat pieces in routines.ts (chat spots,
// pairing choice, partner join, chat state machine, turns) and the sim integration on the fixed
// 60 Hz clock: two resting characters pair deterministically, meet at adjacent tiles, face each
// other and take turns showing a wordless bubble for 3–6 s, then walk back (AC1); either one
// interrupted leaves at once and the other ends the chat, with no orphan bubble (AC2); chat
// bubbles carry fixed symbols only and never take a real bubble's or an approval cue's place (AC3).
import { describe, expect, it } from 'vitest'
import type { AgentState, OfficeState, SessionState } from '../../src/shared/types'
import {
  CHAT_SYMBOLS,
  bubbleFontSize,
  bubbleRequests,
  headObstacles,
  layoutBubbles,
  withoutText,
  type Box,
  type BubbleRequest,
  type HeadObstacle
} from '../../src/renderer/engine/bubbles'
import { TILE } from '../../src/renderer/engine/layout'
import {
  drawBubbles,
  type OverlayContext,
  type OverlayView
} from '../../src/renderer/engine/render/overlay'
import {
  CHAT_JOIN_S,
  CHAT_MAX_S,
  CHAT_MIN_S,
  CHAT_SPOTS,
  CHAT_TURN_S,
  CHAT_WAIT_S,
  WANDER_TILES,
  chatLine,
  chooseGoal,
  createRoutine,
  joinChat,
  nextChatTurn,
  routineKind,
  spotsOf,
  updateRoutine,
  type Availability,
  type ChatGoal,
  type RoutineView
} from '../../src/renderer/engine/routines'
import {
  createWorld,
  reconcile,
  setAmbient,
  setQuietSessions,
  step,
  timeUntilChange,
  type Character,
  type World
} from '../../src/renderer/engine/sim'
import { graphemes } from '../../src/renderer/engine/text'
import { STEP_S } from './simSettle'

// --- helpers ---------------------------------------------------------------------------------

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

function run(world: World, seconds: number, each?: () => boolean | void): number {
  const steps = Math.round(seconds / STEP_S)
  for (let i = 0; i < steps; i++) {
    step(world, STEP_S)
    if (each?.()) return (i + 1) * STEP_S
  }
  return steps * STEP_S
}

function runUntil(world: World, until: () => boolean, max = 600): number {
  let t = 0
  while (!until()) {
    if (t > max) throw new Error(`condition not met within ${max} s`)
    step(world, STEP_S)
    t += STEP_S
  }
  return t
}

const chatGoal = (c: Character): ChatGoal | undefined =>
  c.routine.goal?.kind === 'chat' ? c.routine.goal : undefined

const onBreak = (c: Character): boolean =>
  c.routine.phase === 'walkingOut' || c.routine.phase === 'lingering'

/** The two characters of the first chat that starts (lead first). */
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

/** Two sessions with an idle main agent each (they chat at ~69 s, see the determinism test). */
const TWO = (): OfficeState => office(session('p', [agent('main')]), session('q', [agent('main')]))

function twoWorld(): World {
  const world = createWorld()
  reconcile(world, TWO())
  return world
}

/** Snapshot of TWO with session `id` replaced. */
function twoWith(id: 'p' | 'q', s: SessionState): OfficeState {
  const snap = TWO()
  snap.sessions[id] = s
  return snap
}

const sessionOf = (c: Character): 'p' | 'q' => c.sessionId as 'p' | 'q'

// --- pure module -------------------------------------------------------------------------------

describe('chat spots and choice (routines.ts)', () => {
  it('chat spots are pairs of horizontally adjacent wander tiles, each listed once', () => {
    expect(CHAT_SPOTS.length).toBeGreaterThan(10)
    const keys = new Set<string>()
    for (const [a, b] of CHAT_SPOTS) {
      expect(WANDER_TILES).toContainEqual(a)
      expect(WANDER_TILES).toContainEqual(b)
      expect(b).toEqual({ x: a.x + 1, y: a.y })
      const k = `${a.x},${a.y}`
      expect(keys.has(k)).toBe(false)
      keys.add(k)
    }
  })

  const withPartners = (left: boolean): Availability => ({
    freeSpots: (use) => spotsOf(use),
    freeTiles: () => WANDER_TILES,
    partners: () => [{ key: 'p/main', left }],
    chatSpots: () => CHAT_SPOTS
  })

  it('picks chat sometimes when a partner and a free pair exist; the goal faces the partner', () => {
    for (const left of [true, false]) {
      const r = createRoutine('chooser')
      let chats = 0
      for (let i = 0; i < 400; i++) {
        const goal = chooseGoal(r, withPartners(left))!
        if (goal.kind !== 'chat') continue
        chats++
        expect(goal.partner).toBe('p/main')
        expect(goal.lead).toBe(true)
        expect(goal.since).toBeUndefined()
        expect(goal.length).toBeGreaterThanOrEqual(CHAT_MIN_S)
        expect(goal.length).toBeLessThanOrEqual(CHAT_MAX_S)
        expect(goal.topic).toBeGreaterThanOrEqual(0)
        expect(goal.topic).toBeLessThan(CHAT_SYMBOLS.length)
        const pair = left ? [goal.tile, goal.other] : [goal.other, goal.tile]
        expect(CHAT_SPOTS).toContainEqual(pair)
        expect(goal.facing).toBe(left ? 'right' : 'left')
      }
      // Weight 3 of 13: "sometimes".
      expect(chats).toBeGreaterThan(400 * 0.12)
      expect(chats).toBeLessThan(400 * 0.35)
    }
  })

  it('no partner or no free pair → never a chat (falls back to wandering)', () => {
    const r = createRoutine('alone')
    const kinds = new Set<string>()
    for (const available of [
      { ...withPartners(true), partners: () => [] },
      { ...withPartners(true), chatSpots: () => [] },
      { freeSpots: () => [], freeTiles: () => WANDER_TILES }
    ] satisfies Availability[]) {
      for (let i = 0; i < 300; i++) kinds.add(chooseGoal(r, available)!.kind)
    }
    expect(kinds.has('chat')).toBe(false)
  })

  it('pairing is deterministic per key', () => {
    const picks = (key: string): string[] => {
      const r = createRoutine(key)
      return Array.from({ length: 60 }, () => JSON.stringify(chooseGoal(r, withPartners(true))))
    }
    expect(picks('k/main')).toEqual(picks('k/main'))
    expect(picks('k/main')).not.toEqual(picks('k/sub'))
  })

  it('joinChat: the partner gets up at once and mirrors the goal', () => {
    const lead: ChatGoal = {
      kind: 'chat',
      tile: { x: 10, y: 9 },
      other: { x: 11, y: 9 },
      partner: 'b/main',
      facing: 'right',
      lead: true,
      length: 4,
      topic: 1,
      since: undefined
    }
    const r = createRoutine('b/main')
    r.due = 123
    joinChat(r, 'a/main', lead)
    expect(r.phase).toBe('walkingOut')
    expect(r.due).toBeUndefined()
    expect(r.goal).toEqual({
      ...lead,
      tile: lead.other,
      other: lead.tile,
      partner: 'a/main',
      facing: 'left',
      lead: false
    })
    expect(routineKind(r)).toBe('chat')
  })

  it('state machine: waits for the partner, talks for the chat length, ends when either leaves', () => {
    const none: Availability = { freeSpots: () => [], freeTiles: () => [] }
    const v = (partner: RoutineView['partner'], arrived = false): RoutineView => ({
      resting: true,
      seated: false,
      arrived,
      partner
    })
    const fresh = (): ReturnType<typeof createRoutine> => {
      const r = createRoutine('m')
      r.phase = 'walkingOut'
      r.goal = {
        kind: 'chat',
        tile: { x: 3, y: 9 },
        other: { x: 4, y: 9 },
        partner: 'o',
        facing: 'right',
        lead: true,
        length: 5,
        topic: 0,
        since: undefined
      }
      return r
    }
    // Partner gone on the way → walks back without lingering.
    let r = fresh()
    expect(updateRoutine(r, 1, v('gone'), none)).toBe(true)
    expect(r.phase).toBe('returning')
    r = fresh()
    expect(updateRoutine(r, 1, v(undefined), none)).toBe(true)
    expect(r.phase).toBe('returning')
    // Arrives first: lingers, waiting at most CHAT_WAIT_S.
    r = fresh()
    expect(updateRoutine(r, 1, v('coming'), none)).toBe(false)
    expect(updateRoutine(r, 2, v('coming', true), none)).toBe(true)
    expect(r.phase).toBe('lingering')
    expect(r.due).toBe(2 + CHAT_WAIT_S)
    expect((r.goal as ChatGoal).since).toBeUndefined()
    // Partner arrives: talking for `length`.
    updateRoutine(r, 3, v('here', true), none)
    expect((r.goal as ChatGoal).since).toBe(3)
    expect(r.due).toBe(8)
    updateRoutine(r, 7.9, v('here', true), none)
    expect(r.phase).toBe('lingering')
    updateRoutine(r, 8, v('here', true), none)
    expect(r.phase).toBe('returning')
    // Partner leaves mid-chat → ends too.
    r = fresh()
    updateRoutine(r, 2, v('here', true), none)
    expect(r.due).toBe(7)
    expect(updateRoutine(r, 3, v('gone', true), none)).toBe(true)
    expect(r.phase).toBe('returning')
    // Partner never comes: gives up after the wait.
    r = fresh()
    updateRoutine(r, 2, v('coming', true), none)
    updateRoutine(r, 2 + CHAT_WAIT_S, v('coming', true), none)
    expect(r.phase).toBe('returning')
    // Not resting cancels like any break.
    r = fresh()
    updateRoutine(r, 2, { ...v('here', true), resting: false }, none)
    expect(r.phase).toBe('seated')
    expect(r.goal).toBeUndefined()
  })

  it('turns alternate every CHAT_TURN_S (lead first), symbols cycle through CHAT_SYMBOLS', () => {
    const g: ChatGoal = {
      kind: 'chat',
      tile: { x: 0, y: 0 },
      other: { x: 1, y: 0 },
      partner: 'o',
      facing: 'right',
      lead: true,
      length: 6,
      topic: 2,
      since: undefined
    }
    expect(chatLine(g, 5)).toBeUndefined()
    expect(nextChatTurn(g, 5)).toBe(Infinity)
    g.since = 10
    expect(chatLine(g, 10)).toEqual({ lead: true, symbol: CHAT_SYMBOLS[2] })
    expect(chatLine(g, 10 + CHAT_TURN_S)).toEqual({ lead: false, symbol: CHAT_SYMBOLS[0] })
    expect(chatLine(g, 10 + 2 * CHAT_TURN_S + 0.1)).toEqual({
      lead: true,
      symbol: CHAT_SYMBOLS[1]
    })
    expect(nextChatTurn(g, 10.2)).toBeCloseTo(10 + CHAT_TURN_S, 9)
  })
})

// --- sim: AC1 ----------------------------------------------------------------------------------

describe('AC1: two resting characters meet at adjacent tiles, face each other and chat', () => {
  it('pair, walk, face each other, alternate one wordless bubble for 3–6 s, walk back', () => {
    const world = twoWorld()
    const homes = new Map([...world.characters.values()].map((c) => [c.key, { x: c.x, y: c.y }]))
    const [lead, partner] = untilChatStarts(world)
    // Both were resting and seated; both are on the chat now.
    expect(routineKind(lead.routine)).toBe('chat')
    expect(routineKind(partner.routine)).toBe('chat')
    expect(chatGoal(partner)!.partner).toBe(lead.key)
    const lg = chatGoal(lead)!
    const pg = chatGoal(partner)!
    expect(lg.tile).toEqual(pg.other)
    expect(pg.tile).toEqual(lg.other)
    expect(Math.abs(lg.tile.x - pg.tile.x)).toBe(1)
    expect(lg.tile.y).toBe(pg.tile.y)

    runUntil(world, () => lg.since !== undefined && pg.since !== undefined, 30)
    const talkStart = world.time
    for (const c of [lead, partner]) {
      const g = chatGoal(c)!
      expect(c.state).toBe('atPlace')
      expect({ x: c.x, y: c.y }).toEqual({ x: g.tile.x * TILE, y: g.tile.y * TILE })
      expect(c.pose).toBe('standSide')
      // Facing the partner: the left one looks right, the right one left (mirrored frame).
      const other = c === lead ? partner : lead
      expect(c.facing).toBe(c.x < other.x ? 'right' : 'left')
      expect(c.flip).toBe(c.facing === 'left')
    }

    // One bubble at a time, alternating, fixed symbols only, until the chat ends.
    const speakers: string[] = []
    const symbols = new Set<string>()
    runUntil(
      world,
      () => {
        const talking = [lead, partner].filter((c) => c.chat !== undefined)
        expect(talking.length).toBeLessThanOrEqual(1)
        for (const c of talking) {
          expect(CHAT_SYMBOLS).toContain(c.chat)
          symbols.add(c.chat!)
          if (speakers[speakers.length - 1] !== c.key) speakers.push(c.key)
        }
        return lead.routine.phase === 'returning' || partner.routine.phase === 'returning'
      },
      10
    )
    const length = world.time - talkStart
    expect(length).toBeGreaterThanOrEqual(CHAT_MIN_S - STEP_S)
    expect(length).toBeLessThanOrEqual(CHAT_MAX_S + 2 * STEP_S)
    expect(speakers[0]).toBe(lead.key)
    expect(speakers.length).toBeGreaterThanOrEqual(2)
    expect(speakers[1]).toBe(partner.key)
    expect(symbols.size).toBeGreaterThanOrEqual(2)
    // The other one ends within a step; nobody shows a bubble from then on.
    step(world, STEP_S)
    expect(lead.routine.phase === 'returning' || lead.routine.phase === 'seated').toBe(true)
    expect(partner.routine.phase === 'returning' || partner.routine.phase === 'seated').toBe(true)
    expect([lead.chat, partner.chat]).toEqual([undefined, undefined])
    runUntil(world, () => lead.state === 'seated' && partner.state === 'seated', 30)
    for (const c of [lead, partner]) {
      expect({ x: c.x, y: c.y }).toEqual(homes.get(c.key))
      expect(routineKind(c.routine)).toBe('none')
      expect(c.chat).toBeUndefined()
    }
  })

  it('is deterministic: two worlds fed the same snapshots chat at the same time and tiles', () => {
    const log = (): string[] => {
      const world = twoWorld()
      const out: string[] = []
      run(world, 400, () => {
        for (const c of world.characters.values()) {
          const g = chatGoal(c)
          if (g && onBreak(c))
            out.push(`${world.time.toFixed(3)} ${c.key} ${g.tile.x},${g.tile.y} ${c.chat ?? ''}`)
        }
      })
      return out
    }
    const a = log()
    expect(a.length).toBeGreaterThan(0)
    expect(log()).toEqual(a)
  })

  it('subagents of one idle session chat with each other too', () => {
    const world = createWorld()
    reconcile(world, office(session('chat', [agent('main'), agent('helper')])))
    const [lead, partner] = untilChatStarts(world)
    expect(new Set([lead.key, partner.key])).toEqual(new Set(['chat/main', 'chat/helper']))
  })

  it('a single resting character never chats', () => {
    const world = createWorld()
    reconcile(world, office(session('solo', [agent('main')])))
    run(world, 600, () => {
      for (const c of world.characters.values()) expect(routineKind(c.routine)).not.toBe('chat')
    })
  })

  it('a working or waiting character is never pulled into a chat', () => {
    const world = createWorld()
    reconcile(
      world,
      office(
        session('idle', [agent('main')]),
        session('busy', [agent('main', 'Edit')], { status: 'working' }),
        session('ask', [agent('main')], {
          status: 'working',
          waiting: 'approval',
          waitingSince: 1,
          approval: { agentIds: ['main'], tools: [] }
        })
      )
    )
    run(world, 600, () => {
      for (const c of world.characters.values()) expect(routineKind(c.routine)).not.toBe('chat')
    })
  })

  it('only partners whose next break is within CHAT_JOIN_S are picked (both choosing)', () => {
    // The same world that chats at ~69 s (see above), but every seated character's next break
    // is kept more than CHAT_JOIN_S away whenever another one chooses: nobody qualifies.
    const w2 = twoWorld()
    let chats = 0
    run(w2, 600, () => {
      for (const c of w2.characters.values()) {
        if (c.routine.phase === 'seated' && c.routine.due !== undefined) {
          c.routine.due = Math.max(c.routine.due, w2.routineTime + CHAT_JOIN_S + 1)
        }
        if (routineKind(c.routine) === 'chat') chats++
      }
    })
    expect(chats).toBe(0)
  })

  it('timeUntilChange never sleeps past a chat bubble change (turns, start, end)', () => {
    const world = twoWorld()
    untilChatStarts(world)
    let before = new Map([...world.characters.values()].map((c) => [c.key, c.chat]))
    let wait = timeUntilChange(world)
    let since = world.time
    let changes = 0
    run(world, 20, () => {
      const now = new Map([...world.characters.values()].map((c) => [c.key, c.chat]))
      const changed = [...now].some(([k, v]) => before.get(k) !== v)
      if (changed) {
        changes++
        expect(world.time - since).toBeLessThanOrEqual(wait + STEP_S + 1e-9)
      }
      if (changed || wait <= world.time - since) {
        wait = timeUntilChange(world)
        since = world.time
      }
      before = now
    })
    expect(changes).toBeGreaterThanOrEqual(3)
  })

  it('timeUntilChange includes the next turn change while two are talking', () => {
    const world = twoWorld()
    const [lead] = untilChatStarts(world)
    const goal = chatGoal(lead)!
    runUntil(world, () => goal.since !== undefined, 30)
    let checked = 0
    run(world, CHAT_MIN_S - 0.1, () => {
      const turn = nextChatTurn(goal, world.routineTime) - world.routineTime
      expect(timeUntilChange(world)).toBeLessThanOrEqual(turn + 1e-9)
      checked++
    })
    expect(checked).toBeGreaterThan(100)
  })
})

describe('reservation: chat tiles are held by the pair', () => {
  it('12 resting characters for 10 minutes: no tile shared, pairs consistent, chats happen', () => {
    const world = createWorld()
    const ids = ['main', 's1', 's2', 's3']
    reconcile(
      world,
      office(
        session(
          'a',
          ids.map((id) => agent(id))
        ),
        session(
          'b',
          ids.map((id) => agent(id))
        ),
        session(
          'c',
          ids.map((id) => agent(id))
        )
      )
    )
    const pairs = new Set<string>()
    run(world, 600, () => {
      const tiles = new Map<string, string>()
      for (const c of world.characters.values()) {
        if (!onBreak(c)) continue
        const g = c.routine.goal!
        if (g.kind === 'wander' || g.kind === 'chat') {
          const k = `${g.tile.x},${g.tile.y}`
          expect(tiles.get(k), `${c.key} shares ${k}`).toBeUndefined()
          tiles.set(k, c.key)
        }
        if (g.kind === 'chat') {
          const p = world.characters.get(g.partner)
          // While both are out, each names the other; a gone partner ends it within a step.
          const pg = p && onBreak(p) ? chatGoal(p) : undefined
          if (pg) expect(pg.partner).toBe(c.key)
          pairs.add([c.key, g.partner].sort().join('+'))
        }
      }
      // Never two still characters on one position.
      const still = [...world.characters.values()].filter((c) => c.state === 'atPlace')
      expect(new Set(still.map((c) => `${c.x},${c.y}`)).size).toBe(still.length)
    })
    expect(pairs.size).toBeGreaterThanOrEqual(3)
  })

  it('a chat never picks a tile someone else holds: it chooses another pair instead', () => {
    // Same world twice; a third agent is parked on a wander tile. In the second run it holds
    // the tile the first run's chat used, so the chat must go elsewhere.
    const lone = WANDER_TILES.find(
      (t) => !CHAT_SPOTS.some(([a, b]) => (a.x === t.x || b.x === t.x) && a.y === t.y)
    )!
    const firstChat = (park: { x: number; y: number }): { at: number; tiles: string[] } => {
      const world = createWorld()
      reconcile(
        world,
        office(
          session(
            'chat',
            ['main', 'helper', 'blocker'].map((id) => agent(id))
          )
        )
      )
      const blocker = world.characters.get('chat/blocker')!
      blocker.routine.phase = 'lingering'
      blocker.routine.due = Infinity
      blocker.routine.goal = { kind: 'wander', tile: park }
      const [lead, partner] = untilChatStarts(world)
      return {
        at: world.time,
        tiles: [lead, partner].map((c) => `${chatGoal(c)!.tile.x},${chatGoal(c)!.tile.y}`)
      }
    }
    const free = firstChat(lone)
    const [x, y] = free.tiles[0].split(',').map(Number)
    const blocked = firstChat({ x, y })
    expect(blocked.at).toBeCloseTo(free.at, 6)
    expect(blocked.tiles).not.toContain(`${x},${y}`)
  })
})

// --- sim: AC2 ----------------------------------------------------------------------------------

describe('AC2: either chatter interrupted leaves within 1 s; the other ends the chat', () => {
  for (const who of ['lead', 'partner'] as const) {
    for (const when of ['walking', 'talking'] as const) {
      it(`${who} gets a tool while ${when}: it heads to its desk, the other walks back, no bubble`, () => {
        const world = twoWorld()
        const [lead, partner] = untilChatStarts(world)
        if (when === 'talking') {
          runUntil(world, () => lead.chat !== undefined || partner.chat !== undefined, 30)
        } else {
          run(world, 0.3)
        }
        const hit = who === 'lead' ? lead : partner
        const other = hit === lead ? partner : lead
        const at = { x: hit.px, y: hit.py }
        reconcile(
          world,
          twoWith(
            sessionOf(hit),
            session(sessionOf(hit), [agent('main', 'Edit')], { status: 'working' })
          )
        )
        // In the same snapshot: the interrupted one is off its break, heading home; no bubbles.
        expect(hit.routine.phase).toBe('seated')
        expect(hit.target.kind).toBe('home')
        expect([hit.chat, other.chat]).toEqual([undefined, undefined])
        // Within 1 s: moving, and the other one has ended the chat (returning to its seat).
        let ended = -1
        run(world, 1, () => {
          if (ended < 0 && !onBreak(other)) ended = world.time
          expect([hit.chat, other.chat]).toEqual([undefined, undefined])
        })
        expect(Math.hypot(hit.px - at.x, hit.py - at.y)).toBeGreaterThan(0)
        expect(ended).toBeGreaterThan(0)
        expect(other.target.kind).toBe('home')
        runUntil(world, () => hit.state === 'seated' && other.state === 'seated', 30)
        expect(hit.anim).toBe('type')
        expect(routineKind(other.routine)).toBe('none')
      })
    }
  }

  it('an approval for one chatter: it returns with the hand up, the other ends the chat', () => {
    const world = twoWorld()
    const [lead, partner] = untilChatStarts(world)
    runUntil(world, () => lead.chat !== undefined || partner.chat !== undefined, 30)
    reconcile(
      world,
      twoWith(
        sessionOf(partner),
        session(sessionOf(partner), [agent('main')], {
          status: 'working',
          waiting: 'approval',
          waitingSince: 1,
          approval: { agentIds: ['main'], tools: [] }
        })
      )
    )
    expect(partner.raisedHand).toBe(true)
    expect(partner.routine.phase).toBe('seated')
    expect([lead.chat, partner.chat]).toEqual([undefined, undefined])
    step(world, STEP_S)
    expect(partner.anim).toBe('walkRaise')
    expect(lead.routine.phase).toBe('returning')
    runUntil(world, () => partner.state === 'seated' && lead.state === 'seated', 30)
    expect(partner.anim).toBe('raise')
  })

  it('ambient life off (preference / Reduce motion) ends a chat for both at once', () => {
    const world = twoWorld()
    const [lead, partner] = untilChatStarts(world)
    runUntil(world, () => lead.chat !== undefined || partner.chat !== undefined, 30)
    setAmbient(world, { life: false, dayNight: true, sound: false })
    step(world, STEP_S)
    expect([lead.routine.phase, partner.routine.phase]).toEqual(['seated', 'seated'])
    expect([lead.chat, partner.chat]).toEqual([undefined, undefined])
    run(world, 120, () => {
      expect(routineKind(lead.routine)).toBe('none')
      expect(routineKind(partner.routine)).toBe('none')
    })
  })

  it('a quiet session ends its chatter’s chat; the other walks back', () => {
    const world = twoWorld()
    const [lead, partner] = untilChatStarts(world)
    runUntil(world, () => lead.chat !== undefined || partner.chat !== undefined, 30)
    setQuietSessions(world, new Set([lead.sessionId]))
    step(world, STEP_S)
    step(world, STEP_S)
    expect(routineKind(lead.routine)).toBe('none')
    expect(partner.routine.phase).toBe('returning')
    expect([lead.chat, partner.chat]).toEqual([undefined, undefined])
  })

  it('SessionEnd of one chatter: it leaves through the door, the other walks back', () => {
    const world = twoWorld()
    const [lead, partner] = untilChatStarts(world)
    runUntil(world, () => lead.chat !== undefined || partner.chat !== undefined, 30)
    const keep = sessionOf(partner)
    reconcile(world, office(session(keep, [agent('main')])))
    expect(lead.state).toBe('leaving')
    expect([lead.chat, partner.chat]).toEqual([undefined, undefined])
    step(world, STEP_S)
    expect(partner.routine.phase).toBe('returning')
    runUntil(world, () => !world.characters.has(lead.key), 30)
    runUntil(world, () => partner.state === 'seated', 30)
  })
})

// --- AC3: bubbles --------------------------------------------------------------------------------

const view = (scale: number, dpr: number): OverlayView => ({
  scale,
  dpr,
  left: 0,
  top: 0,
  width: Math.round((480 * scale) / dpr) * dpr,
  height: Math.round((272 * scale) / dpr) * dpr
})
const measureFor =
  (v: OverlayView) =>
  (text: string): number =>
    graphemes(text).length * bubbleFontSize(v) * 0.62

function req(key: string, x: number, y: number, extra: Partial<BubbleRequest> = {}): BubbleRequest {
  return {
    key,
    kind: 'tool',
    text: 'Edit main.ts',
    x,
    y,
    pose: 'standDown',
    isMain: false,
    ...extra
  }
}
const chatReq = (key: string, x: number, y: number): BubbleRequest =>
  req(key, x, y, { kind: 'chat', text: '…' })

const intersects = (a: Box, b: Box): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

describe('AC3: chat bubbles are wordless and real bubbles / approval cues win', () => {
  it('bubbleRequests: a chat symbol becomes a `chat` request; anything else is ignored', () => {
    const base = { x: 10, y: 20, pose: 'standSide' as const, isMain: false }
    const requests = bubbleRequests(
      [
        { ...base, key: 'a', chat: '…' },
        { ...base, key: 'b', chat: 'secret-project /Users/me' },
        { ...base, key: 'c', chat: '☕', bubble: { kind: 'tool', text: 'Edit x.ts' } },
        { ...base, key: 'd', chat: '♪' }
      ],
      { hideTargets: true }
    )
    expect(requests.map((r) => [r.key, r.kind, r.text])).toEqual([
      ['a', 'chat', '…'],
      ['c', 'tool', 'Edit x.ts'],
      ['d', 'chat', '♪']
    ])
  })

  it('a chat never takes a tool bubble’s spot, even if it was shown there before', () => {
    const v = view(2, 2)
    const m = measureFor(v)
    const alone = layoutBubbles([req('t', 160, 120)], [], v, m)
    const both = layoutBubbles(
      [chatReq('c', 160, 120), req('t', 160, 120)],
      [],
      v,
      m,
      new Map([['c', 0]])
    )
    const tool = both.find((b) => b.key === 't')!
    expect(withoutText(tool)).toEqual(withoutText(alone[0]))
    const chat = both.find((b) => b.key === 'c')
    if (chat) expect(intersects(chat, tool)).toBe(false)
  })

  it('a chat bubble with no spot clear of real bubbles is skipped; real ones are unchanged', () => {
    const v = view(2, 2)
    const m = measureFor(v)
    const tools = Array.from({ length: 9 }, (_, i) => req(`t${i}`, 160, 120))
    const without = layoutBubbles(tools, [], v, m)
    const withChat = layoutBubbles([...tools, chatReq('z', 160, 120)], [], v, m)
    expect(withChat.find((b) => b.key === 'z')).toBeUndefined()
    expect(withChat.map(withoutText)).toEqual(without.map(withoutText))
  })

  it('an approval cue (marker / raised hand) never gets covered by a chat bubble; tool bubbles keep the old soft rule', () => {
    const v = view(2, 2)
    const m = measureFor(v)
    // A waiting character's head + marker right where every candidate above the chatter lies.
    const heads: HeadObstacle[] = [{ key: 'w', x: 130, y: 60, w: 80, h: 60, cue: true }]
    expect(layoutBubbles([chatReq('c', 160, 120)], [], v, m, new Map(), heads)).toEqual([])
    expect(layoutBubbles([req('t', 160, 120)], [], v, m, new Map(), heads)).toHaveLength(1)
    // Without the cue flag the same box is only a soft obstacle for chat bubbles too.
    const soft = [{ ...heads[0], cue: undefined }]
    expect(layoutBubbles([chatReq('c', 160, 120)], [], v, m, new Map(), soft)).toHaveLength(1)
  })

  it('headObstacles marks waiting / raised-hand characters as cues', () => {
    const base = { x: 100, y: 60, pose: 'standDown' as const, state: 'seated', present: true }
    const hs = headObstacles([
      { ...base, key: 'a', raisedHand: false },
      { ...base, key: 'b', raisedHand: true },
      { ...base, key: 'c', raisedHand: true, attention: 'waiting' }
    ])
    expect(hs.map((h) => h.cue === true)).toEqual([false, true, true])
  })

  it('random scenes: real bubbles identical with or without chats; chats never on a real bubble or a cue', () => {
    let seed = 7
    const rnd = (): number => (seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32
    for (let trial = 0; trial < 300; trial++) {
      const v = [view(1, 1), view(2, 2), view(3, 2)][trial % 3]
      const m = measureFor(v)
      const reals: BubbleRequest[] = []
      const chats: BubbleRequest[] = []
      const heads: HeadObstacle[] = []
      const n = 1 + Math.floor(rnd() * 8)
      for (let i = 0; i < n; i++) {
        const x = Math.floor(rnd() * 440)
        const y = 20 + Math.floor(rnd() * 220)
        const kind = rnd()
        if (kind < 0.4) chats.push(chatReq(`c${i}`, x, y))
        else
          reals.push(
            req(`r${i}`, x, y, kind < 0.6 ? { kind: 'approval', text: '? approve Bash' } : {})
          )
        if (rnd() < 0.4) heads.push({ key: `h${i}`, x, y: y - 10, w: 13, h: 22, cue: true })
      }
      const obstacles: Box[] = [{ x: 0, y: 0, w: 40 * v.scale, h: 20 * v.scale }]
      const without = layoutBubbles(reals, obstacles, v, m, new Map(), heads)
      const all = layoutBubbles([...chats, ...reals], obstacles, v, m, new Map(), heads)
      const real = all.filter((b) => b.kind !== 'chat')
      expect(real.map(withoutText)).toEqual(without.map(withoutText))
      const cueBoxes = heads.map((h) => ({
        x: Math.round(h.x * v.scale),
        y: Math.round(h.y * v.scale),
        w: Math.round((h.x + h.w) * v.scale) - Math.round(h.x * v.scale),
        h: Math.round((h.y + h.h) * v.scale) - Math.round(h.y * v.scale)
      }))
      for (const c of all.filter((b) => b.kind === 'chat')) {
        expect(CHAT_SYMBOLS).toContain(c.text)
        for (const r of real) expect(intersects(c, r)).toBe(false)
        for (const h of cueBoxes) expect(intersects(c, h)).toBe(false)
        for (const o of obstacles) expect(intersects(c, o)).toBe(false)
      }
      // Draw order: chat bubbles under (before) every real one.
      const kinds = all.map((b) => b.kind)
      const firstReal = kinds.findIndex((k) => k !== 'chat')
      if (firstReal >= 0) expect(kinds.slice(firstReal)).not.toContain('chat')
    }
  })

  it('drawBubbles draws a chat bubble as its symbol sprite only (fillRect, never fillText; T2)', () => {
    const texts: string[] = []
    const ctx = {
      canvas: { width: 960, height: 544 },
      font: '',
      fillStyle: '',
      textBaseline: 'alphabetic',
      clearRect: () => undefined,
      fillRect: () => undefined,
      fillText: (t: string) => texts.push(t),
      measureText: (t: string) => ({ width: graphemes(t).length * 12 })
    } as unknown as OverlayContext
    const drawn = drawBubbles(ctx, [chatReq('c', 160, 120)], [], view(2, 2))
    expect(drawn.map((b) => b.kind)).toEqual(['chat'])
    // US-004 T2 (QA F1): the symbol is a pixel sprite, no text at all (see engine.chat.us004.t2).
    expect(texts).toEqual([])
  })

  it('no session data: over a long run every chat symbol is one of CHAT_SYMBOLS', () => {
    const world = createWorld()
    const secret = (id: string): SessionState =>
      session(id, [agent('main'), agent('sub-secret')], { project: `/Users/me/${id}-token-XYZ` })
    reconcile(world, office(secret('alpha'), secret('beta')))
    const seen = new Set<string>()
    run(world, 600, () => {
      const requests = bubbleRequests(world.characters.values())
      for (const r of requests) {
        expect(r.kind).toBe('chat')
        expect(CHAT_SYMBOLS).toContain(r.text)
        seen.add(r.text)
      }
      for (const c of world.characters.values()) {
        if (c.chat !== undefined) expect(CHAT_SYMBOLS).toContain(c.chat)
      }
    })
    expect(seen.size).toBeGreaterThanOrEqual(2)
  })
})

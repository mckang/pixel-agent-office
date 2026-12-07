// office-renderer US-003: tool → action mapping, current activity, raised-hand scope, action
// frames for both seat rows, lit PCs, and the north-row seated look (QA US-002 m6).
import { describe, expect, it } from 'vitest'
import {
  currentActivity,
  type AgentActivity,
  type AgentState,
  type OfficeState,
  type SessionState
} from '../../src/shared/types'
import {
  ACTIONS,
  actionFor,
  agentAction,
  currentActivityOf,
  isHandRaised,
  placeFor,
  type Action
} from '../../src/renderer/engine/actions'
import {
  ANIM_FRAMES,
  CHARACTER_ANIMS,
  CHARACTER_HEIGHT,
  CHARACTER_WIDTH,
  POSE_OFFSET,
  POSES,
  characterRows,
  renderCharacter,
  templateProblems,
  type CharacterAnim,
  type Pose
} from '../../src/renderer/engine/characters'
import { CLUSTERS, TILE } from '../../src/renderer/engine/layout'
import { PALETTES } from '../../src/renderer/engine/palette'
import { FOREGROUND_PROPS, drawOrder, sceneProps } from '../../src/renderer/engine/scene'
import {
  ANIM_FRAME_S,
  animFor,
  animFrame,
  createWorld,
  reconcile,
  step,
  type Character
} from '../../src/renderer/engine/sim'
import { PC_BACK, PC_BACK_ON, PC_FRONT_ON } from '../../src/renderer/engine/sprites'
import { settle } from './simSettle'

const activity = (tool: string, since: number, toolUseId?: string): AgentActivity => ({
  tool,
  since,
  ...(toolUseId ? { toolUseId } : {})
})

let started = 1

function agent(id: string, activities?: AgentActivity[], isMain = id === 'main'): AgentState {
  return {
    id,
    type: isMain ? 'main' : 'helper',
    isMain,
    // Subagents take seats in creation order.
    startedAt: isMain ? 1 : ++started,
    ...(activities ? { activities } : {})
  }
}

function session(
  id: string,
  agents: AgentState[],
  extra: Partial<SessionState> = {}
): SessionState {
  return {
    id,
    project: `p-${id}`,
    status: 'working',
    agents: Object.fromEntries(agents.map((a) => [a.id, a])),
    lastEventAt: 1,
    ...extra
  }
}

const office = (...sessions: SessionState[]): OfficeState => ({
  sessions: Object.fromEntries(sessions.map((s) => [s.id, s])),
  updatedAt: 1
})

describe('actionFor: tool → action (AC1, AC2, AC4, AC5)', () => {
  const table: [string | undefined, Action][] = [
    ['Edit', 'type'],
    ['Write', 'type'],
    ['MultiEdit', 'type'],
    ['NotebookEdit', 'type'],
    ['Read', 'read'],
    ['Grep', 'read'],
    ['Glob', 'read'],
    ['LS', 'read'],
    ['Bash', 'rack'],
    ['BashOutput', 'rack'],
    ['KillShell', 'rack'],
    ['WebFetch', 'shelf'],
    ['WebSearch', 'shelf'],
    ['Task', 'work'],
    ['Agent', 'work'],
    ['mcp__github__create_issue', 'work'],
    ['mcp__playwright__browser_click', 'work'],
    ['SomeFutureTool', 'work'],
    ['edit', 'work'],
    ['', 'work'],
    ['constructor', 'work'],
    ['__proto__', 'work'],
    ['hasOwnProperty', 'work'],
    [undefined, 'idle']
  ]
  for (const [tool, action] of table) {
    it(`${JSON.stringify(tool)} → ${action}`, () => expect(actionFor(tool)).toBe(action))
  }

  it('non-string tools are idle, never throw', () => {
    for (const odd of [null, 42, {}, [], true, Symbol('x')]) {
      expect(() => actionFor(odd)).not.toThrow()
      expect(actionFor(odd)).toBe('idle')
    }
    expect(actionFor()).toBe('idle')
  })

  it('placeFor: rack → RACK, shelf → BOOKSHELF, everything else at the desk', () => {
    const places = Object.fromEntries(ACTIONS.map((a) => [a, placeFor(a)]))
    expect(places).toEqual({
      type: 'desk',
      read: 'desk',
      rack: 'RACK',
      shelf: 'BOOKSHELF',
      work: 'desk',
      idle: 'desk'
    })
  })
})

describe('currentActivityOf: newest activity (same rule as shared currentActivity)', () => {
  it('no activities → undefined (idle)', () => {
    expect(currentActivityOf(agent('main'))).toBeUndefined()
    expect(currentActivityOf(agent('main', []))).toBeUndefined()
    expect(currentActivityOf(undefined)).toBeUndefined()
    expect(agentAction(agent('main'))).toBe('idle')
  })

  it('picks the last entry of the oldest-first list, whatever the `since` values (m10)', () => {
    const a = agent('main', [
      activity('Read', 30, 'r'),
      activity('Bash', 10, 'b'),
      activity('Edit', 5, 'e')
    ])
    expect(currentActivityOf(a)?.tool).toBe('Edit')
    expect(currentActivityOf(a)).toEqual(currentActivity(a))
    expect(agentAction(a)).toBe('type')
  })

  it('equal `since`: the later entry wins', () => {
    const a = agent('main', [activity('Read', 10, 'r'), activity('Bash', 10, 'b')])
    expect(currentActivityOf(a)?.tool).toBe('Bash')
  })

  it('ignores a `currentActivity` field (snapshots never carry one; the list decides)', () => {
    const a = {
      ...agent('main', [activity('Read', 99, 'r')]),
      currentActivity: activity('Write', 1, 'w')
    } as AgentState
    expect(currentActivityOf(a)?.tool).toBe('Read')
  })

  it('ignores malformed entries and a malformed currentActivity', () => {
    const a = {
      ...agent('main'),
      currentActivity: { tool: 7 },
      activities: [null, { tool: 'Edit' }, { since: 5 }, 'x', activity('Grep', 3, 'g')]
    } as unknown as AgentState
    expect(currentActivityOf(a)?.tool).toBe('Grep')
    const b = { ...agent('main'), activities: 'nope' } as unknown as AgentState
    expect(currentActivityOf(b)).toBeUndefined()
  })
})

describe('isHandRaised: approval scope (AC3)', () => {
  const sub = agent('sub-1', [activity('Bash', 5, 'b')])
  const main = agent('main', [activity('Task', 1, 't')])

  it('raised for agents in approval.agentIds while waiting for approval', () => {
    const s = session('s', [main, sub], {
      waiting: 'approval',
      approval: { agentIds: ['sub-1'], tools: [{ agentId: 'sub-1', tool: 'Bash', toolUseId: 'b' }] }
    })
    expect(isHandRaised(s, 'sub-1', false)).toBe(true)
    // The lead's open Task spawner call is not in the scope (main narrowed it): no hand.
    expect(isHandRaised(s, 'main', true)).toBe(false)
  })

  it('main agent in agentIds (no subagents involved)', () => {
    const s = session('s', [main], {
      waiting: 'approval',
      approval: { agentIds: ['main'], tools: [] }
    })
    expect(isHandRaised(s, 'main', true)).toBe(true)
  })

  it('orphaned wait → main agent only', () => {
    const s = session('s', [main, sub], {
      waiting: 'approval',
      approval: { agentIds: ['main'], tools: [], orphaned: true }
    })
    expect(isHandRaised(s, 'main', true)).toBe(true)
    expect(isHandRaised(s, 'sub-1', false)).toBe(false)
    // Even when agentIds still names someone else, the orphaned wait shows on main.
    const odd = session('s', [main, sub], {
      waiting: 'approval',
      approval: { agentIds: ['gone'], tools: [], orphaned: true }
    })
    expect(isHandRaised(odd, 'main', true)).toBe(true)
    expect(isHandRaised(odd, 'sub-1', false)).toBe(false)
  })

  it('not raised without an approval wait (input wait, no wait, missing scope)', () => {
    expect(isHandRaised(session('s', [main]), 'main', true)).toBe(false)
    expect(isHandRaised(session('s', [main], { waiting: 'input' }), 'main', true)).toBe(false)
    expect(isHandRaised(session('s', [main], { waiting: 'approval' }), 'main', true)).toBe(false)
    expect(
      isHandRaised(
        session('s', [main], {
          waiting: 'input',
          approval: { agentIds: ['main'], tools: [] }
        }),
        'main',
        true
      )
    ).toBe(false)
    expect(isHandRaised(undefined, 'main', true)).toBe(false)
    const malformed = {
      ...session('s', [main]),
      waiting: 'approval',
      approval: { agentIds: 'main' }
    } as unknown as SessionState
    expect(isHandRaised(malformed, 'main', true)).toBe(false)
  })
})

/** Rows of a frame that hold at least one opaque pixel. */
function opaqueRows(rows: string[]): number[] {
  return rows.flatMap((row, y) => (/[^.]/.test(row) ? [y] : []))
}

describe('character frames per action and seat row', () => {
  it('every pose / animation / frame is a valid 16 × 24 map', () => {
    expect(templateProblems()).toEqual([])
    for (const anim of CHARACTER_ANIMS) expect(ANIM_FRAMES[anim]).toBe(2)
  })

  for (const pose of POSES) {
    it(`${pose}: each animation has 2 distinct frames and differs from the others`, () => {
      const seen = new Map<string, string>()
      for (const anim of CHARACTER_ANIMS) {
        const f0 = characterRows(pose, 0, anim).join('\n')
        const f1 = characterRows(pose, 1, anim).join('\n')
        expect(f0, `${pose}/${anim}`).not.toBe(f1)
        // Frames wrap.
        expect(characterRows(pose, 2, anim).join('\n')).toBe(f0)
        for (const frame of [f0, f1]) {
          if (pose === 'standDown' && (anim === 'type' || anim === 'work')) continue
          expect(seen.get(frame), `${pose}/${anim} duplicates ${seen.get(frame)}`).toBeUndefined()
          seen.set(frame, anim)
        }
      }
    })

    it(`${pose}: the raised hand reaches above the head in both frames`, () => {
      const headTop = opaqueRows(characterRows(pose, 0, 'idle'))[0]
      for (const frame of [0, 1]) {
        const rows = characterRows(pose, frame, 'raise')
        const top = opaqueRows(rows)[0]
        expect(headTop - top, `${pose} frame ${frame}`).toBeGreaterThanOrEqual(4)
        // Skin (the hand) above the head.
        expect(rows.slice(0, headTop).some((row) => row.includes('s'))).toBe(true)
      }
    })
  }

  it('typing frames put the hands down at the keyboard (north) / beside the head (south)', () => {
    const north0 = characterRows('sitDown', 0, 'type')
    const north1 = characterRows('sitDown', 1, 'type')
    // Hands (skin) on the two lowest rows, alternating sides.
    expect(north0[18].slice(4, 6)).toBe('ss')
    expect(north1[19].slice(4, 6)).toBe('ss')
    expect(north0[19].slice(10, 12)).toBe('ss')
    expect(north1[18].slice(10, 12)).toBe('ss')
    const south0 = characterRows('sitUp', 0, 'type')
    const south1 = characterRows('sitUp', 1, 'type')
    expect(south0[8][13]).toBe('s')
    expect(south1[8][2]).toBe('s')
  })

  it('reading frames show a page (paper keys) in both seat rows', () => {
    for (const pose of ['sitDown', 'sitUp'] as Pose[]) {
      for (const frame of [0, 1]) {
        expect(characterRows(pose, frame, 'read').join('')).toMatch(/w/)
      }
    }
  })

  it('renderCharacter renders action frames; the default is the idle frame', () => {
    const palette = PALETTES[2]
    const idle = renderCharacter(palette, 'sitDown', 0)
    expect(renderCharacter(palette, 'sitDown', 0, 'idle').data).toEqual(idle.data)
    const typing = renderCharacter(palette, 'sitDown', 0, 'type')
    expect(typing.width).toBe(CHARACTER_WIDTH)
    expect(typing.height).toBe(CHARACTER_HEIGHT)
    expect(typing.data).not.toEqual(idle.data)
  })
})

describe('m6: north-row characters look seated behind the desk', () => {
  for (const anim of CHARACTER_ANIMS) {
    it(`sitDown/${anim}: nothing below the monitor top except what the monitor hides; no legs`, () => {
      const seat = CLUSTERS[0].seats[0]
      const prop = FOREGROUND_PROPS.find(
        (p) => p.x === seat.tile.x * TILE && p.y === seat.desk.y * TILE - 3
      )!
      const monitorTop = prop.y + PC_BACK.rows.findIndex((row) => /[^.]/.test(row))
      for (const frame of [0, 1]) {
        const rows = characterRows('sitDown', frame, anim)
        expect(rows.join('')).not.toMatch(/[bP]/) // no shoes, no shaded trouser legs
        const bottom = opaqueRows(rows).at(-1)!
        const worldBottom = seat.tile.y * TILE + POSE_OFFSET.sitDown.y + bottom
        expect(worldBottom, `${anim}/${frame}`).toBeLessThan(monitorTop)
        // The body ends right at the monitor (no gap showing the chair below the waist).
        expect(monitorTop - worldBottom).toBe(1)
      }
    })
  }

  it('sitUp: no legs either; the backrest covers the lower back', () => {
    for (const anim of CHARACTER_ANIMS) {
      for (const frame of [0, 1]) {
        expect(characterRows('sitUp', frame, anim).join('')).not.toMatch(/[bP]/)
      }
    }
  })
})

describe('sim: actions, raised hand, screens (AC1–AC4)', () => {
  it('animFor: type/read/idle as is, rack/shelf/work → work, raised hand overrides', () => {
    const expected: Record<Action, CharacterAnim> = {
      type: 'type',
      read: 'read',
      rack: 'work',
      shelf: 'work',
      work: 'work',
      idle: 'idle'
    }
    for (const action of ACTIONS) {
      expect(animFor(action, false)).toBe(expected[action])
      expect(animFor(action, true)).toBe('raise')
    }
  })

  it('animFrame cycles action frames at their cadence', () => {
    expect(animFrame('type', 0, 0)).toBe(0)
    expect(animFrame('type', ANIM_FRAME_S.type, 0)).toBe(1)
    expect(animFrame('type', ANIM_FRAME_S.type * 2, 0)).toBe(0)
    expect(animFrame('raise', ANIM_FRAME_S.raise + 0.01, 0)).toBe(1)
    expect(animFrame('read', ANIM_FRAME_S.read - 0.01, 0)).toBe(0)
  })

  function actingOffice(): OfficeState {
    return office(
      session('s', [
        agent('main', [activity('Edit', 10, 'e')]),
        agent('reader', [activity('Read', 11, 'r')]),
        agent('shell', [activity('Bash', 12, 'b')]),
        agent('web', [activity('WebFetch', 13, 'w')]),
        agent('mcp', [activity('mcp__x__y', 14, 'm')]),
        agent('idle')
      ])
    )
  }

  it('reconcile maps every character to its current action and animation', () => {
    const world = createWorld()
    reconcile(world, actingOffice())
    const by = (id: string): Character => world.characters.get(`s/${id}`)!
    expect([by('main').action, by('main').anim]).toEqual(['type', 'type'])
    expect([by('reader').action, by('reader').anim]).toEqual(['read', 'read'])
    // US-004 (QA US-003 m12): shell / web tools walk to the rack / bookshelf and work there.
    expect([by('shell').action, by('shell').state, by('shell').anim]).toEqual([
      'rack',
      'walkingToPlace',
      'walk'
    ])
    expect([by('web').action, by('web').state, by('web').anim]).toEqual([
      'shelf',
      'walkingToPlace',
      'walk'
    ])
    expect([by('mcp').action, by('mcp').anim]).toEqual(['work', 'work'])
    expect([by('idle').action, by('idle').anim]).toEqual(['idle', 'idle'])
    settle(world)
    expect([by('shell').state, by('shell').pose, by('shell').anim]).toEqual([
      'atPlace',
      'standUp',
      'work'
    ])
    expect([by('web').state, by('web').pose, by('web').anim]).toEqual([
      'atPlace',
      'standUp',
      'read'
    ])
    for (const c of world.characters.values()) expect(c.raisedHand).toBe(false)
    // Screens: seated characters running a tool; overflow spots have no PC; away = off.
    expect(by('main').screenOn).toBe(true)
    expect(by('reader').screenOn).toBe(true)
    expect(by('web').screenOn).toBe(false)
    expect(by('mcp').seat.kind).toBe('overflow')
    expect(by('mcp').screenOn).toBe(false)
    expect(by('idle').screenOn).toBe(false)
  })

  it('activity changes update the action without moving the character', () => {
    const world = createWorld()
    reconcile(world, office(session('s', [agent('main', [activity('Read', 1, 'r')])])))
    const c = world.characters.get('s/main')!
    const where = [c.x, c.y, c.cluster, c.pose]
    expect(c.anim).toBe('read')
    reconcile(
      world,
      office(session('s', [agent('main', [activity('Read', 1, 'r'), activity('Write', 2, 'w')])]))
    )
    expect(c.anim).toBe('type')
    reconcile(world, office(session('s', [agent('main')])))
    expect([c.action, c.anim, c.screenOn]).toEqual(['idle', 'idle', false])
    expect([c.x, c.y, c.cluster, c.pose]).toEqual(where)
    expect(world.characters.get('s/main')).toBe(c)
  })

  it('raised hand on the scoped agent until the wait clears; overrides its action', () => {
    const world = createWorld()
    const agents = [
      agent('main', [activity('Task', 1, 't')]),
      agent('sub-1', [activity('Bash', 2, 'b')])
    ]
    reconcile(
      world,
      office(
        session('s', agents, {
          waiting: 'approval',
          approval: {
            agentIds: ['sub-1'],
            tools: [{ agentId: 'sub-1', tool: 'Bash', toolUseId: 'b' }]
          }
        })
      )
    )
    const sub = world.characters.get('s/sub-1')!
    const main = world.characters.get('s/main')!
    // Walking to the rack with the hand up (US-004), then raised there.
    expect([sub.raisedHand, sub.anim, sub.action]).toEqual([true, 'walkRaise', 'rack'])
    settle(world)
    expect([sub.raisedHand, sub.anim, sub.state]).toEqual([true, 'raise', 'atPlace'])
    expect([main.raisedHand, main.anim]).toEqual([false, 'work'])
    reconcile(world, office(session('s', agents)))
    expect([sub.raisedHand, sub.anim]).toEqual([false, 'work'])
  })

  it('orphaned wait raises the main agent', () => {
    const world = createWorld()
    reconcile(
      world,
      office(
        session('s', [agent('main'), agent('sub-1')], {
          waiting: 'approval',
          approval: { agentIds: ['main'], tools: [], orphaned: true }
        })
      )
    )
    expect(world.characters.get('s/main')!.anim).toBe('raise')
    expect(world.characters.get('s/sub-1')!.anim).toBe('idle')
  })

  it('step advances action frames and bumps the version only on change', () => {
    const world = createWorld()
    reconcile(world, office(session('s', [agent('main', [activity('Edit', 1, 'e')])])))
    const c = world.characters.get('s/main')!
    const seen = new Set<number>()
    let changes = 0
    for (let i = 0; i < 60; i++) {
      const before = world.version
      if (step(world, 1 / 60)) changes++
      if (world.version !== before) expect(world.version).toBe(before + 1)
      seen.add(c.frame)
    }
    expect(seen).toEqual(new Set([0, 1]))
    // 1 s of typing at ~6.7 fps → ≥ 5 frame changes.
    expect(changes).toBeGreaterThanOrEqual(5)
  })

  it('malformed agents / approval never throw', () => {
    const world = createWorld()
    const s = {
      ...session('s', [agent('main')]),
      waiting: 'approval',
      approval: null
    } as unknown as SessionState
    const broken = {
      ...s,
      agents: { main: { ...agent('main'), activities: [{ tool: null, since: 'x' }] } }
    } as unknown as SessionState
    expect(() => reconcile(world, office(s))).not.toThrow()
    expect(() => reconcile(world, office(broken))).not.toThrow()
    expect(world.characters.get('s/main')!.anim).toBe('idle')
  })
})

describe('scene props: lit PCs for seats running a tool', () => {
  it('idle office → exactly FOREGROUND_PROPS (static room look)', () => {
    const world = createWorld()
    reconcile(world, office(session('s', [agent('main'), agent('a'), agent('b'), agent('c')])))
    expect(sceneProps(world.characters.values())).toBe(FOREGROUND_PROPS)
  })

  it('north seat → lit monitor back in place of the dark one; south seat → lit screen behind the character', () => {
    const world = createWorld()
    reconcile(
      world,
      office(
        session('s', [
          agent('main', [activity('Edit', 1, 'e')]), // seat 0, north
          agent('a'), // seat 1, idle
          agent('b', [activity('Read', 1, 'r')]) // seat 2, south
        ])
      )
    )
    const props = sceneProps(world.characters.values())
    const seats = CLUSTERS[0].seats
    const north = props.filter((p) => p.sprite === PC_BACK_ON)
    expect(north).toHaveLength(1)
    expect([north[0].x, north[0].y]).toEqual([seats[0].tile.x * TILE, seats[0].desk.y * TILE - 3])
    expect(props.filter((p) => p.sprite === PC_BACK)).toHaveLength(
      FOREGROUND_PROPS.filter((p) => p.sprite === PC_BACK).length - 1
    )
    const south = props.filter((p) => p.sprite === PC_FRONT_ON)
    expect(south).toHaveLength(1)
    expect([south[0].x, south[0].y]).toEqual([seats[2].tile.x * TILE, seats[2].desk.y * TILE - 10])
    // The lit screen is drawn before the character sitting in front of it.
    const order = drawOrder(world.characters.values())
    const screenAt = order.findIndex((d) => d.kind === 'prop' && d.prop.sprite === PC_FRONT_ON)
    const charAt = order.findIndex((d) => d.kind === 'character' && d.character.agentId === 'b')
    expect(screenAt).toBeLessThan(charAt)
    // FOREGROUND_PROPS itself is untouched.
    expect(FOREGROUND_PROPS.some((p) => p.sprite === PC_BACK_ON)).toBe(false)
  })

  it('PC_BACK_ON keeps the PC_BACK shape (covers the same pixels) plus glow', () => {
    for (let y = 0; y < PC_BACK.h; y++) {
      for (let x = 0; x < PC_BACK.w; x++) {
        if (PC_BACK.rows[y][x] !== '.') expect(PC_BACK_ON.rows[y][x]).not.toBe('.')
      }
    }
    expect(PC_BACK_ON.rows.join('')).toMatch(/c/)
  })
})

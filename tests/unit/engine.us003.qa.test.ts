// office-renderer US-003 — independent QA tests (qa-engineer). The whole pipeline main → renderer
// (parse → schema → reducer → toSnapshot → structuredClone like IPC → reconcile) replayed with the
// real-session fixtures, checking who acts out what and whose hand is up at each checkpoint;
// orphaned waits; the renderer's "current activity" vs the shared/Sessions-panel definition;
// full-office frame geometry for every animation (no character covers another, raised arms stay
// in the frame), and action props staying distinguishable on every palette (incl. the white
// shirt).
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseEventBody } from '../../src/main/ingest/parse'
import { toIngestEvent } from '../../src/main/ingest/schema'
import { initialState, reduce, STATE_TIMING, tick } from '../../src/main/state/reducer'
import { toSnapshot } from '../../src/main/state/snapshot'
import { agentAction, currentActivityOf } from '../../src/renderer/engine/actions'
import {
  CHARACTER_ANIMS,
  CHARACTER_HEIGHT,
  CHARACTER_WIDTH,
  POSE_OFFSET,
  POSES,
  characterColours,
  characterRows,
  type CharacterAnim
} from '../../src/renderer/engine/characters'
import { PALETTES } from '../../src/renderer/engine/palette'
import { createWorld, reconcile, type World } from '../../src/renderer/engine/sim'
import { settle } from './simSettle'
import { currentActivity, type IngestEvent, type OfficeState } from '../../src/shared/types'

const SEQUENCES = join(import.meta.dirname, '..', 'fixtures', 'sequences')
const T0 = 1_764_806_400_000

type Step = { at: number; event: unknown } | { at: number; tick: true } | { checkpoint: string }

/** Who does what in the world: `agentId → anim[!]` per session ('!' = hand raised). */
type View = Record<string, string>

function view(world: World): View {
  const out: View = {}
  for (const c of [...world.characters.values()].sort((a, b) => a.key.localeCompare(b.key))) {
    out[c.agentId] = `${c.anim}${c.raisedHand ? '!' : ''}`
  }
  return out
}

/** Replays a fixture through main's pipeline into a renderer world; the view at each checkpoint. */
function replay(name: string): Record<string, View> {
  const parsed = parseEventBody(readFileSync(join(SEQUENCES, `${name}.json`), 'utf8'))
  if (!parsed.ok) throw new Error(parsed.error)
  const world = createWorld()
  let state = initialState()
  const out: Record<string, View> = {}
  // US-004: characters walk (in, out, to the rack / shelf and back); each view is taken once
  // everyone has arrived.
  const push = (): void => {
    reconcile(world, structuredClone(toSnapshot(state)))
    settle(world)
  }
  for (const step of parsed.value['steps'] as Step[]) {
    if ('checkpoint' in step) {
      out[step.checkpoint] = view(world)
    } else if ('tick' in step) {
      state = tick(state, T0 + step.at)
      push()
    } else {
      const r = toIngestEvent(step.event, T0 + step.at)
      if (!r.ok) throw new Error(r.error)
      state = reduce(state, r.event, T0 + step.at)
      push()
    }
  }
  return out
}

describe('QA US-003: real-session fixtures through main → renderer', () => {
  it('real-parallel-subagents: spawner works, subagents read, latest activity wins, no hands', () => {
    const A1 = 'a4d2c7e9b1f30586'
    const A2 = 'a91f6b03c5e8d274'
    const at = replay('real-parallel-subagents')
    expect(at['agents-started']).toEqual({ [A1]: 'idle', [A2]: 'idle', main: 'work' })
    expect(at['subagent-reading']).toEqual({ [A1]: 'read', [A2]: 'idle', main: 'work' })
    // Main runs Glob while both Agent calls are still open: the newest call (Glob) is acted out.
    expect(at['main-parallel']).toEqual({ [A1]: 'idle', [A2]: 'idle', main: 'read' })
    expect(at['math-agent-stopped']).toEqual({ [A1]: 'idle', [A2]: 'read', main: 'work' })
    expect(at['all-agents-returned']).toEqual({ [A1]: 'idle', [A2]: 'idle', main: 'idle' })
    expect(at['ended']).toEqual({})
  })

  it('real-approval-approved: main raises during the prompt, lowers on PostToolUse; ghost SubagentStop adds no character', () => {
    const at = replay('real-approval-approved')
    expect(at['bash-started']).toEqual({ main: 'work' })
    expect(at['waiting-approval']).toEqual({ main: 'raise!' })
    expect(at['approved']).toEqual({ main: 'idle' })
    expect(at['stopped']).toEqual({ main: 'idle' })
    expect(at['internal-agent-stopped']).toEqual({ main: 'idle' })
  })

  it('real-approval-denied: no end event — the hand stays up (even after 57 s of ticks) until SessionEnd', () => {
    const at = replay('real-approval-denied')
    expect(at['waiting-approval']).toEqual({ main: 'raise!' })
    expect(at['denied-still-waiting']).toEqual({ main: 'raise!' })
    expect(at['ended']).toEqual({})
  })

  it('real-approval-denied-then-prompt: the new prompt lowers the hand and ends the denied call', () => {
    const at = replay('real-approval-denied-then-prompt')
    expect(at['denied-still-waiting']).toEqual({ main: 'raise!' })
    // Store rule (glanceability US-002, m11): UserPromptSubmit closes the main agent's call the
    // cleared approval was tied to, so main stops the working animation at once.
    expect(at['prompted']).toEqual({ main: 'idle' })
    expect(at['stopped']).toEqual({ main: 'idle' })
  })

  it('parallel-approval (prompt without agent_id): open-call subagents raise, the Task spawner does not; scope narrows', () => {
    const at = replay('parallel-approval')
    expect(at['waiting-approval']).toEqual({
      'agent-build': 'raise!',
      'agent-read': 'raise!',
      main: 'work'
    })
    // agent-read's scoped Read ended and it moved on → only agent-build stays raised.
    expect(at['others-busy']).toEqual({
      'agent-build': 'raise!',
      'agent-read': 'idle',
      main: 'work'
    })
    expect(at['approved']).toEqual({ 'agent-build': 'idle', 'agent-read': 'idle', main: 'work' })
  })
})

describe('QA US-003: orphaned wait through the reducer', () => {
  const SID = 'orph'
  const ev = (kind: IngestEvent['kind'], extra: Partial<IngestEvent> = {}): IngestEvent => ({
    kind,
    name: kind,
    sessionId: SID,
    project: 'p',
    receivedAt: T0,
    ...extra
  })

  it('prompt names a subagent that then expires → main raises (spawner open), F gone; UPS clears', () => {
    let state = initialState()
    let now = T0
    const world = createWorld()
    const push = (): void => {
      reconcile(world, structuredClone(toSnapshot(state)))
      settle(world) // US-004: arrivals / departures walk
    }
    for (const e of [
      ev('UserPromptSubmit'),
      ev('PreToolUse', { tool: 'Task', toolUseId: 'task' }),
      ev('SubagentStart', { agentId: 'B', agentType: 'Explore' }),
      ev('SubagentStart', { agentId: 'F', agentType: 'Plan' }),
      ev('SubagentStop', { agentId: 'F' }),
      ev('Notification', { notificationType: 'permission_prompt', agentId: 'F' })
    ]) {
      state = reduce(state, e, ++now)
      push()
    }
    expect(view(world)).toEqual({ B: 'idle', F: 'raise!', main: 'work' })
    now += STATE_TIMING.doneGraceMs
    state = tick(state, now)
    push()
    expect(state.sessions[SID].approval?.orphaned).toBe(true)
    expect(view(world)).toEqual({ B: 'idle', main: 'raise!' })
    // Other traffic does not end it; a new prompt does.
    state = reduce(state, ev('PreToolUse', { agentId: 'B', tool: 'Read', toolUseId: 'r' }), ++now)
    push()
    expect(view(world)).toEqual({ B: 'read', main: 'raise!' })
    state = reduce(state, ev('UserPromptSubmit'), now + 1)
    push()
    expect(view(world)).toEqual({ B: 'read', main: 'work' })
  })
})

describe('QA US-003: "current activity" matches the shared definition (Sessions panel)', () => {
  const ev = (kind: IngestEvent['kind'], extra: Partial<IngestEvent> = {}): IngestEvent => ({
    kind,
    name: kind,
    sessionId: 's',
    project: 'p',
    receivedAt: T0,
    ...extra
  })

  it('monotonic clock: renderer and shared currentActivity agree for every agent after random tool streams', () => {
    const tools = ['Edit', 'Read', 'Bash', 'WebFetch', 'mcp__x__y', 'Task', 'Grep']
    let seed = 7
    const rnd = (n: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed % n
    }
    let state = initialState()
    let now = T0
    const open: string[] = []
    for (let i = 0; i < 2000; i++) {
      const agentId = ['main', 'x', 'y'][rnd(3)]
      const sub = agentId === 'main' ? {} : { agentId }
      if (open.length > 0 && rnd(3) === 0) {
        const id = open.splice(rnd(open.length), 1)[0]
        const [who, tool] = id.split(':')
        state = reduce(
          state,
          ev('PostToolUse', { tool, toolUseId: id, ...(who === 'main' ? {} : { agentId: who }) }),
          (now += rnd(3))
        )
      } else {
        const tool = tools[rnd(tools.length)]
        const id = `${agentId}:${tool}:${i}`
        open.push(id)
        state = reduce(state, ev('PreToolUse', { tool, toolUseId: id, ...sub }), (now += rnd(3)))
      }
      const snap = structuredClone(toSnapshot(state)) as OfficeState
      for (const agent of Object.values(snap.sessions['s']?.agents ?? {})) {
        expect(currentActivityOf(agent)).toEqual(currentActivity(agent))
      }
    }
  })

  // QA US-003 m10 (MINOR, fixed in US-006): the renderer used max(`since`) while the store and the
  // Sessions panel use the newest entry (`activities.at(-1)`); they differed when the wall clock
  // stepped back between two PreToolUse events. The renderer now uses the list order too.
  it('m10: wall clock stepping back — the office still acts out the newest call', () => {
    let state = initialState()
    state = reduce(state, ev('PreToolUse', { tool: 'Read', toolUseId: 'r' }), T0 + 10_000)
    state = reduce(state, ev('PreToolUse', { tool: 'Edit', toolUseId: 'e' }), T0 + 5_000)
    const main = toSnapshot(state).sessions['s'].agents['main']
    expect(currentActivity(main)?.tool).toBe('Edit')
    expect(agentAction(main)).toBe('type')
  })
})

describe('QA US-003: frame geometry in a full office (every anim × frame × palette)', () => {
  /** A full office: 8 sessions × (main + 5 subagents), every agent running `tool` (or waiting). */
  function fullOffice(tool: string | undefined, waiting: boolean): World {
    const sessions: OfficeState['sessions'] = {}
    for (let s = 0; s < 8; s++) {
      const id = `full-${s}`
      const agents: OfficeState['sessions'][string]['agents'] = {}
      const ids = ['main', ...[1, 2, 3, 4, 5].map((a) => `${id}-a${a}`)]
      ids.forEach((agentId, i) => {
        agents[agentId] = {
          id: agentId,
          type: i === 0 ? 'main' : 'helper',
          isMain: i === 0,
          startedAt: T0 + i,
          ...(tool !== undefined && {
            activities: [{ tool, toolUseId: `${agentId}-t`, since: T0 }]
          })
        }
      })
      sessions[id] = {
        id,
        project: id,
        status: 'working',
        agents,
        lastEventAt: T0,
        ...(waiting && { waiting: 'approval' as const, approval: { agentIds: ids, tools: [] } })
      }
    }
    const world = createWorld()
    reconcile(world, { sessions })
    return world
  }

  const cases: [string, string | undefined, boolean, CharacterAnim][] = [
    ['idle', undefined, false, 'idle'],
    ['type', 'Edit', false, 'type'],
    ['read', 'Grep', false, 'read'],
    ['work', 'mcp__srv__do', false, 'work'],
    // A desk tool: a shell tool would send everyone to the rack (US-004).
    ['raise', 'Edit', true, 'raise']
  ]
  for (const [name, tool, waiting, anim] of cases) {
    it(`${name}: 48 characters, all poses, no two characters' opaque pixels overlap in either frame`, () => {
      const world = fullOffice(tool, waiting)
      const chars = [...world.characters.values()]
      expect(chars).toHaveLength(48)
      expect(new Set(chars.map((c) => c.anim))).toEqual(new Set([anim]))
      expect(new Set(chars.map((c) => c.pose))).toEqual(new Set(POSES))
      for (const frame of [0, 1]) {
        const owner = new Map<number, string>()
        const clashes: string[] = []
        for (const c of chars) {
          const rows = characterRows(c.pose, frame, anim)
          const ox = c.x + POSE_OFFSET[c.pose].x
          const oy = c.y + POSE_OFFSET[c.pose].y
          for (let y = 0; y < CHARACTER_HEIGHT; y++) {
            for (let x = 0; x < CHARACTER_WIDTH; x++) {
              if (rows[y][x] === '.') continue
              const k = (oy + y) * 10_000 + ox + x
              const prev = owner.get(k)
              // Characters sharing an overflow spot (≤ 4 px offsets) are a known, disclosed pile-up
              // (US-002 m7); only distinct spots must stay apart.
              if (prev && prev !== c.key) clashes.push(`${prev} × ${c.key} @${ox + x},${oy + y}`)
              owner.set(k, c.key)
            }
          }
        }
        expect(clashes.slice(0, 5), `${clashes.length} overlapping pixels`).toEqual([])
      }
    })
  }

  it('raised arms stay inside the 16 × 24 frame and above the head in every pose', () => {
    for (const pose of POSES) {
      for (const frame of [0, 1]) {
        const idle = characterRows(pose, 0, 'idle')
        const raise = characterRows(pose, frame, 'raise')
        const headTop = idle.findIndex((r) => r.includes('k'))
        const above = raise.slice(0, headTop).join('')
        expect(above, `${pose}/${frame}`).toMatch(/s/)
        expect(raise).toHaveLength(CHARACTER_HEIGHT)
        for (const r of raise) expect(r).toHaveLength(CHARACTER_WIDTH)
      }
    }
  })
})

describe('QA US-003: action props are distinguishable on every palette (incl. white shirt)', () => {
  it('white-shirt palette exists (index 8) and is the lightest shirt', () => {
    expect(PALETTES[8].shirt).toBe('#cbd2ea')
  })

  /** Colour distance (sum of channel differences). */
  const dist = (a: string, b: string): number =>
    [1, 3, 5].reduce(
      (sum, i) => sum + Math.abs(parseInt(a.slice(i, i + 2), 16) - parseInt(b.slice(i, i + 2), 16)),
      0
    )

  it('paper, glow and device colours never equal any palette colour; paper/glow are outlined', () => {
    for (const [i, palette] of PALETTES.entries()) {
      const c = characterColours(palette)
      for (const key of ['w', 'W', 'c', 'C', 'g']) {
        for (const body of ['s', 'S', 'h', 'H', 't', 'T', 'p', 'P']) {
          expect(c[key], `palette ${i} ${key} vs ${body}`).not.toBe(c[body])
        }
      }
      // The page on a white shirt must still stand out (≥ 60 summed channel difference).
      expect(dist(c['w'], c['t']), `palette ${i} paper vs shirt`).toBeGreaterThanOrEqual(60)
    }
    // Every paper / glow pixel in every frame touches an outline pixel or another prop pixel
    // (the prop is framed, never a bare patch on the shirt).
    for (const pose of POSES) {
      for (const anim of CHARACTER_ANIMS) {
        for (const frame of [0, 1]) {
          const rows = characterRows(pose, frame, anim)
          rows.forEach((row, y) =>
            [...row].forEach((k, x) => {
              if (!'wWcC'.includes(k)) return
              const n = [rows[y - 1]?.[x], rows[y + 1]?.[x], row[x - 1], row[x + 1]]
              expect(
                n.some((m) => m !== undefined && 'kwWcCg'.includes(m)),
                `${pose}/${anim}/${frame} ${x},${y}`
              ).toBe(true)
            })
          )
        }
      }
    }
  })
})

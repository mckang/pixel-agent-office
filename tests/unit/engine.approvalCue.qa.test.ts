// QA (glanceability US-001): the approval cue driven end to end by real-shaped hook payloads
// (event-ingest US-008 captures) through the real schema → reducer → snapshot → sim pipeline,
// instead of hand-built session states. Covers AC1 (marker on exactly the scoped characters,
// orphaned → main, tint cluster), AC2 (age / stale? text), AC3 (chip text) and AC5 (every clear
// path — UserPromptSubmit, idle_prompt, Stop, matched PostToolUse — removes marker, tint, age and
// chip in the very next snapshot).
import { describe, expect, it } from 'vitest'
import { toIngestEvent } from '../../src/main/ingest/schema'
import { initialState, reduce } from '../../src/main/state/reducer'
import { toSnapshot } from '../../src/main/state/snapshot'
import { sessionCues } from '../../src/renderer/engine/cues'
import {
  createWorld,
  reconcile,
  setSessionAttention,
  waitingClusters,
  type World
} from '../../src/renderer/engine/sim'
import { attentionOf } from '../../src/shared/attention'
import type { OfficeState } from '../../src/shared/types'

const T0 = 1_764_806_400_000
const SID = '7d2c9e4a-1b3f-4a6e-8c5d-0f9e2a7b4c61'
const OTHER = '0b9a8c7d-6e5f-4a3b-2c1d-0e9f8a7b6c5d'
const SUB = 'a1b2c3d4e5f60718'
const SUB2 = 'b1b2c3d4e5f60719'

type Body = Record<string, unknown>

const raw = (name: string, extra: Body = {}, sid = SID): Body => ({
  session_id: sid,
  transcript_path: `/Users/dev/.claude/projects/-Users-dev-demo/${sid}.jsonl`,
  cwd: sid === SID ? '/Users/dev/demo' : '/Users/dev/other',
  permission_mode: 'default',
  hook_event_name: name,
  ...extra
})
const sub = (id: string): Body => ({ agent_id: id, agent_type: 'general-purpose' })
const pre = (id: string, extra: Body = {}, sid = SID): Body =>
  raw(
    'PreToolUse',
    { tool_name: 'Bash', tool_use_id: id, tool_input: { command: 'x' }, ...extra },
    sid
  )
const post = (id: string, extra: Body = {}): Body =>
  raw('PostToolUse', {
    tool_name: 'Bash',
    tool_use_id: id,
    tool_input: { command: 'x' },
    tool_response: { stdout: '', stderr: '', interrupted: false },
    ...extra
  })
// Real permission_prompt captures carry no agent_id.
const perm = (sid = SID): Body =>
  raw(
    'Notification',
    { message: 'Claude needs your permission to use Bash', notification_type: 'permission_prompt' },
    sid
  )

function play(steps: Array<[Body, number]>, state: OfficeState = initialState()): OfficeState {
  for (const [body, at] of steps) {
    const r = toIngestEvent(body, T0 + at)
    if (!r.ok) throw new Error(`rejected: ${r.error}`)
    state = reduce(state, r.event, T0 + at)
  }
  return state
}

/** What OfficeView does on every snapshot push: reconcile, then the attention cues. */
function push(world: World, state: OfficeState, now: number): OfficeState {
  const snap = toSnapshot(state)
  reconcile(world, snap)
  const cues = sessionCues(snap, now)
  setSessionAttention(world, cues.quiet, cues.waits)
  return snap
}

const marked = (w: World): string[] =>
  [...w.characters.values()]
    .filter((c) => c.attention === 'waiting' && c.marker >= 0)
    .map((c) => c.key.replace(SID, 'S').replace(OTHER, 'O'))
    .sort()
const waitText = (w: World, sid = SID): string | undefined =>
  w.nameplates.find((p) => p.sessionId === sid)?.wait
const chip = (snap: OfficeState, now: number): number => attentionOf(snap, now).totals.waiting

/** Main + 2 subagents; SUB runs Bash and is blocked; OTHER session busy, not waiting. */
const SETUP: Array<[Body, number]> = [
  [raw('SessionStart', { source: 'startup' }), 0],
  [raw('SubagentStart', sub(SUB)), 100],
  [raw('SubagentStart', sub(SUB2)), 200],
  [raw('SessionStart', { source: 'startup' }, OTHER), 300],
  [pre('o1', {}, OTHER), 400],
  [pre('s1', sub(SUB)), 1000],
  [perm(), 2000]
]

describe('QA US-001: cue from real event shapes', () => {
  it('AC1/AC2/AC3: marker on the blocked subagent only, its cluster tinted, age + chip', () => {
    const world = createWorld()
    const snap = push(world, play(SETUP), T0 + 44_000)
    expect(marked(world)).toEqual([`S/${SUB}`])
    expect(waitingClusters(world)).toEqual([world.seating.clusters.indexOf(SID)])
    expect(waitText(world)).toBe('0:42')
    expect(waitText(world, OTHER)).toBeUndefined()
    expect(chip(snap, T0 + 44_000)).toBe(1)
  })

  it('AC2: minutes then stale? from 10 min, with no new event', () => {
    const world = createWorld()
    const state = play(SETUP)
    push(world, state, T0 + 2000 + 3 * 60_000 + 5000)
    expect(waitText(world)).toBe('3m')
    push(world, state, T0 + 2000 + 10 * 60_000)
    expect(waitText(world)).toBe('10m stale?')
  })

  it('AC1/AC5: the blocked subagent stopping ends its marker; cues stay consistent (no chip/age without a marked character)', () => {
    const world = createWorld()
    const state = play([
      ...SETUP,
      [raw('SubagentStop', { ...sub(SUB), stop_hook_active: false }), 3000]
    ])
    const snap = push(world, state, T0 + 4000)
    expect(marked(world)).toEqual([])
    expect({ chip: chip(snap, T0 + 4000), wait: waitText(world) }).toEqual({
      chip: 0,
      wait: undefined
    })
  })

  it('AC1: a main-scoped wait marks main only (permission_prompt without agent_id)', () => {
    const world = createWorld()
    const state = play([
      [raw('SessionStart', { source: 'startup' }), 0],
      [raw('SubagentStart', sub(SUB)), 100],
      [pre('m1'), 1000],
      [perm(), 2000]
    ])
    push(world, state, T0 + 3000)
    expect(marked(world)).toEqual(['S/main'])
  })

  const clears: Array<[string, Body]> = [
    ['UserPromptSubmit', raw('UserPromptSubmit', { prompt: 'go on' })],
    [
      'idle_prompt',
      raw('Notification', {
        message: 'Claude is waiting for your input',
        notification_type: 'idle_prompt'
      })
    ],
    ['Stop', raw('Stop', { stop_hook_active: false })],
    ['matched PostToolUse (approved)', post('s1', sub(SUB))]
  ]
  for (const [name, body] of clears) {
    it(`AC5: ${name} clears marker, tint, age and chip in one snapshot`, () => {
      const world = createWorld()
      const before = push(world, play(SETUP), T0 + 5000)
      expect(marked(world)).toHaveLength(1)
      expect(chip(before, T0 + 5000)).toBe(1)
      const after = push(world, play([[body, 6000]], play(SETUP)), T0 + 6000)
      expect(marked(world)).toEqual([])
      expect([...world.characters.values()].every((c) => c.marker === -1)).toBe(true)
      expect(waitingClusters(world)).toEqual([])
      expect(waitText(world)).toBeUndefined()
      expect(chip(after, T0 + 6000)).toBe(0)
    })
  }

  it('AC3: two waiting sessions → chip 2; one clears → 1', () => {
    const world = createWorld()
    let state = play([...SETUP, [perm(OTHER), 2500]])
    let snap = push(world, state, T0 + 3000)
    expect(chip(snap, T0 + 3000)).toBe(2)
    expect(marked(world)).toEqual([`O/main`, `S/${SUB}`])
    expect(waitingClusters(world)).toHaveLength(2)
    state = play([[raw('UserPromptSubmit', { prompt: 'x' }, OTHER), 4000]], state)
    snap = push(world, state, T0 + 4000)
    expect(chip(snap, T0 + 4000)).toBe(1)
    expect(marked(world)).toEqual([`S/${SUB}`])
  })
})

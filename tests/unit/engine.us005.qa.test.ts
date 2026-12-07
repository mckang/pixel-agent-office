// office-renderer US-005 — QA (qa-engineer): speech bubbles through the REAL pipeline
// (raw hook body → toIngestEvent → reduce → toSnapshot → structuredClone like IPC → reconcile)
// plus layout invariants under random crowding.
// - fixtures (real approval sessions, parallel approval) → bubble text per checkpoint, secrets
//   never in the text;
// - hostile tool names / targets through ingest + renderer: no control / format / bidi chars;
// - approval on walkers, orphaned waits (plain `? approve`), agent-level waits, leavers;
// - layoutBubbles fuzz at many scale/DPR combos: no tool bubble overlaps a bubble or obstacle,
//   all inside the canvas, every approval shown exactly once, one bubble per character.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseEventBody } from '../../src/main/ingest/parse'
import { toIngestEvent } from '../../src/main/ingest/schema'
import { initialState, reduce, STATE_TIMING, tick } from '../../src/main/state/reducer'
import { toSnapshot } from '../../src/main/state/snapshot'
import type { OfficeState } from '../../src/shared/types'
import {
  APPROVAL_TOOL_CHARS,
  bubbleRequests,
  layoutBubbles,
  type Box,
  type BubbleRequest
} from '../../src/renderer/engine/bubbles'
import { WORLD_HEIGHT, WORLD_WIDTH } from '../../src/renderer/engine/layout'
import type { OverlayView } from '../../src/renderer/engine/render/overlay'
import { createWorld, reconcile, step, type World } from '../../src/renderer/engine/sim'
import { graphemes } from '../../src/renderer/engine/text'
import { settle } from './simSettle'

const T0 = 1_764_806_400_000
const SEQUENCES = join(import.meta.dirname, '..', 'fixtures', 'sequences')
const FORBIDDEN = /[\p{Cc}\p{Cf}\p{Bidi_Control}\p{Cs}\p{Zl}\p{Zp}ᅟᅠㅤﾠ⠀]/u

type Step = { at: number; event: unknown } | { at: number; tick: true } | { checkpoint: string }

/** agentId → bubble (`kind:text`) or '-' for none, per character. */
function bubbles(world: World): Record<string, string> {
  const out: Record<string, string> = {}
  for (const c of [...world.characters.values()].sort((a, b) => a.key.localeCompare(b.key))) {
    out[c.agentId] = c.bubble ? `${c.bubble.kind}:${c.bubble.text}` : '-'
  }
  return out
}

function replay(name: string): Record<string, Record<string, string>> {
  const parsed = parseEventBody(readFileSync(join(SEQUENCES, `${name}.json`), 'utf8'))
  if (!parsed.ok) throw new Error(parsed.error)
  const world = createWorld()
  let state = initialState()
  const out: Record<string, Record<string, string>> = {}
  const push = (): void => {
    reconcile(world, structuredClone(toSnapshot(state)))
    settle(world)
  }
  for (const s of parsed.value['steps'] as Step[]) {
    if ('checkpoint' in s) out[s.checkpoint] = bubbles(world)
    else if ('tick' in s) {
      state = tick(state, T0 + s.at)
      push()
    } else {
      const r = toIngestEvent(s.event, T0 + s.at)
      if (!r.ok) throw new Error(r.error)
      state = reduce(state, r.event, T0 + s.at)
      push()
    }
  }
  return out
}

/** A tiny driver: raw hook bodies into a world. */
function driver(sessionId = 'qa-s'): {
  world: World
  send: (name: string, extra?: Record<string, unknown>) => void
  advance: (ms: number) => void
  state: () => OfficeState
} {
  const world = createWorld()
  let state = initialState()
  let now = T0
  const push = (): void => reconcile(world, structuredClone(toSnapshot(state)))
  return {
    world,
    send(name, extra = {}) {
      const r = toIngestEvent(
        { hook_event_name: name, session_id: sessionId, cwd: '/Users/dev/work/qa', ...extra },
        ++now
      )
      if (!r.ok) throw new Error(r.error)
      state = reduce(state, r.event, now)
      push()
    },
    advance(ms) {
      now += ms
      state = tick(state, now)
      push()
    },
    state: () => state
  }
}

describe('QA US-005: fixtures through main → renderer', () => {
  it('real-approval-approved: tool bubble, approval bubble on main, then none', () => {
    const at = replay('real-approval-approved')
    expect(at['bash-started']).toEqual({ main: 'tool:Bash for f' })
    expect(at['waiting-approval']).toEqual({ main: 'approval:? approve Bash' })
    expect(at['approved']).toEqual({ main: '-' })
    expect(at['stopped']).toEqual({ main: '-' })
  })

  it('real-approval-denied-then-prompt: approval persists over the tick until the prompt', () => {
    const at = replay('real-approval-denied-then-prompt')
    expect(at['waiting-approval']).toEqual({ main: 'approval:? approve Bash' })
    expect(at['denied-still-waiting']).toEqual({ main: 'approval:? approve Bash' })
    // Denied: the Bash call never got a PostToolUse, so it is still the current activity.
    expect(at['prompted']?.main).not.toMatch(/^approval:/)
  })

  it('parallel-approval: approval on exactly the scoped subagents, secrets never in text', () => {
    const at = replay('parallel-approval')
    expect(at['waiting-approval']).toEqual({
      main: 'tool:Task general-purpose',
      'agent-build': 'approval:? approve Bash',
      'agent-read': 'approval:? approve Read'
    })
    // agent-read's scoped call ended → it is no longer blocked (and stopped → no tool bubble).
    expect(at['others-busy']?.['agent-build']).toBe('approval:? approve Bash')
    expect(at['others-busy']?.['agent-read'] ?? '-').toBe('-')
    expect(at['approved']?.['agent-build']).toBe('-')
    expect(JSON.stringify(at)).not.toContain('SECRET')
  })
})

describe('QA US-005: hostile input through ingest + renderer', () => {
  const cases: [string, string, Record<string, unknown>][] = [
    ['bidi override in a file name', 'Edit', { file_path: '/a/b/‮gnp.exe‬.ts' }],
    ['isolates + ZW in a file name', 'Read', { file_path: '/a/⁦x​y⁩‍.md' }],
    [
      'C0/C1/DEL in a file name',
      'Write',
      { file_path: '/a/\u0007na\u001bme\u0085\u009b\u007f.ts' }
    ],
    ['line separators', 'Edit', { file_path: '/a/one two three.ts' }],
    ['markup literal', 'Write', { file_path: '/a/<img src=x onerror=alert(1)>.html' }],
    ['Zalgo', 'Edit', { file_path: '/a/ź̂̃̄̅̆à́̂.ts' }],
    ['emoji + ZWJ sequence', 'Read', { file_path: '/a/\u{1F469}‍\u{1F4BB} notes.md' }],
    ['Hangul (precomposed + fillers)', 'Read', { file_path: '/a/한글ㅤᅟ.md' }],
    ['tag characters', 'Read', { file_path: '/a/x\u{E0041}\u{E0042}y.md' }],
    ['Bash head with escapes', 'Bash', { command: 'printf\u001b[31m "‮hi"; rm -rf /' }],
    ['WebFetch hostile host', 'WebFetch', { url: 'https://ev‮il.example.com/secret?q=1' }],
    ['Task type markup', 'Task', { subagent_type: '<script>alert(1)</script>‮' }],
    ['very long', 'Edit', { file_path: `/a/${'x'.repeat(5000)}.ts` }]
  ]
  for (const [name, tool, input] of cases) {
    it(name, () => {
      const d = driver()
      d.send('PreToolUse', { tool_name: tool, tool_use_id: 't1', tool_input: input })
      const c = d.world.characters.get('qa-s/main')!
      expect(c.bubble?.kind).toBe('tool')
      const text = c.bubble!.text
      expect(text).not.toMatch(FORBIDDEN)
      expect(text === tool || text.startsWith(`${tool} `)).toBe(true)
      expect(Array.from(text).length).toBeLessThanOrEqual(64 + tool.length + 1)
      // At most two combining marks in a row.
      expect(text).not.toMatch(/\p{M}{3}/u)
      // Never more than the minimised target (no URL path / query, no command args).
      expect(text).not.toContain('secret')
      expect(text).not.toContain('rm -rf')
    })
  }

  it('hostile MCP / tool names are sanitized and MCP-shortened', () => {
    const d = driver()
    d.send('PreToolUse', {
      tool_name: 'mcp__ev‮il​__do<b>it\u0007',
      tool_use_id: 'm1',
      tool_input: {}
    })
    const text = d.world.characters.get('qa-s/main')!.bubble!.text
    expect(text).toBe('evil:do<b>it')
  })

  it('concrete expectations (what the user actually sees)', () => {
    const d = driver()
    d.send('PreToolUse', {
      tool_name: 'Edit',
      tool_use_id: 'e1',
      tool_input: { file_path: '/x/‮gnp.exe‬.ts' }
    })
    expect(d.world.characters.get('qa-s/main')!.bubble!.text).toBe('Edit gnp.exe.ts')
    d.send('PreToolUse', {
      tool_name: 'WebFetch',
      tool_use_id: 'w1',
      tool_input: { url: 'https://docs.example.com/a/b?token=1' }
    })
    // The newest call wins and the URL keeps the host only.
    expect(d.world.characters.get('qa-s/main')!.bubble!.text).toBe('WebFetch docs.example.com')
    d.send('PostToolUse', { tool_name: 'WebFetch', tool_use_id: 'w1' })
    expect(d.world.characters.get('qa-s/main')!.bubble!.text).toBe('Edit gnp.exe.ts')
    d.send('PostToolUse', { tool_name: 'Edit', tool_use_id: 'e1' })
    expect(d.world.characters.get('qa-s/main')!.bubble).toBeUndefined()
  })
})

describe('QA US-005: approval scoping in the live pipeline', () => {
  it('a walker to the rack that gets blocked shows `? approve Bash` while walking and at the rack', () => {
    const d = driver()
    d.send('SessionStart')
    settle(d.world)
    d.send('PreToolUse', {
      tool_name: 'Bash',
      tool_use_id: 'b1',
      tool_input: { command: 'npm test' }
    })
    const c = d.world.characters.get('qa-s/main')!
    expect(c.state).toBe('walkingToPlace')
    d.send('Notification', { notification_type: 'permission_prompt', message: 'needs Bash' })
    expect(c.bubble).toEqual({ kind: 'approval', text: '? approve Bash' })
    let walkingFrames = 0
    for (let i = 0; i < 60 * 20 && c.state !== 'atPlace'; i++) {
      step(d.world, 1 / 60)
      if (c.state === 'walkingToPlace') walkingFrames++
      const [r] = bubbleRequests(d.world.characters.values())
      expect(r).toMatchObject({ key: c.key, kind: 'approval', x: c.x, y: c.y })
    }
    expect(walkingFrames).toBeGreaterThan(0)
    expect(c.bubble?.kind).toBe('approval')
  })

  it('agent-level prompt (nothing running) → plain `? approve` on main only', () => {
    const d = driver()
    d.send('SessionStart')
    d.send('SubagentStart', { agent_id: 'sub', agent_type: 'Explore' })
    d.send('Notification', { notification_type: 'permission_prompt' })
    expect(bubbles(d.world)).toEqual({ main: 'approval:? approve', sub: '-' })
  })

  it('orphaned wait (scoped subagent expired) → plain `? approve` on main, never on others', () => {
    const d = driver()
    d.send('UserPromptSubmit')
    d.send('PreToolUse', {
      tool_name: 'Task',
      tool_use_id: 'task',
      tool_input: { subagent_type: 'Plan' }
    })
    d.send('SubagentStart', { agent_id: 'B', agent_type: 'Explore' })
    d.send('SubagentStart', { agent_id: 'F', agent_type: 'Plan' })
    d.send('PreToolUse', {
      tool_name: 'Write',
      tool_use_id: 'w',
      tool_input: { file_path: '/x/f.ts' },
      agent_id: 'F'
    })
    d.send('Notification', { notification_type: 'permission_prompt', agent_id: 'F' })
    expect(bubbles(d.world)).toMatchObject({
      F: 'approval:? approve Write',
      main: 'tool:Task Plan',
      B: '-'
    })
    // F stops without its call ending, then a prompt names it again (as in US-003 QA).
    d.send('SubagentStop', { agent_id: 'F' })
    d.send('Notification', { notification_type: 'permission_prompt', agent_id: 'F' })
    expect(bubbles(d.world)['F']).not.toMatch(/^tool:/)
    d.advance(STATE_TIMING.doneGraceMs + 1)
    expect(d.state().sessions['qa-s']?.approval?.orphaned).toBe(true)
    const now = bubbles(d.world)
    expect(now['main']).toBe('approval:? approve')
    expect(now['B']).toBe('-')
    // F walks out (or is gone): never a bubble while leaving.
    expect(now['F'] ?? '-').toBe('-')
    for (const c of d.world.characters.values()) {
      if (!c.present) expect(c.bubble).toBeUndefined()
    }
  })

  it('a busy session that ends: leavers walk out without bubbles', () => {
    const d = driver()
    d.send('SessionStart')
    d.send('SubagentStart', { agent_id: 'S', agent_type: 'Explore' })
    settle(d.world)
    d.send('PreToolUse', {
      tool_name: 'Read',
      tool_use_id: 'r',
      tool_input: { file_path: '/x/a.ts' },
      agent_id: 'S'
    })
    d.send('PreToolUse', {
      tool_name: 'Edit',
      tool_use_id: 'e',
      tool_input: { file_path: '/x/b.ts' }
    })
    expect(bubbleRequests(d.world.characters.values())).toHaveLength(2)
    d.send('SessionEnd')
    expect(d.world.characters.size).toBeGreaterThan(0)
    for (let i = 0; i < 60 * 10 && d.world.characters.size > 0; i++) {
      expect(bubbleRequests(d.world.characters.values())).toEqual([])
      step(d.world, 1 / 60)
    }
  })
})

describe('QA US-005: layoutBubbles under random crowding', () => {
  // Deterministic PRNG.
  let seed = 0x5eed
  const rnd = (): number => {
    seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff
    return seed / 0x7fffffff
  }
  const measure = (text: string): number => graphemes(text).length * 6
  const overlaps = (a: Box, b: Box): boolean =>
    a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
  const poses = ['standDown', 'standUp', 'standSide', 'sitDown', 'sitUp'] as const

  for (const [scale, dpr] of [
    [1, 1],
    [1, 1.5],
    [1, 2],
    [2, 1],
    [2, 2],
    [3, 2],
    [4, 1]
  ]) {
    it(`scale ${scale} dpr ${dpr}: 300 random crowds keep the invariants`, () => {
      const width = Math.round(WORLD_WIDTH * scale + 40 * dpr)
      const height = Math.round(WORLD_HEIGHT * scale + 30 * dpr)
      const view: OverlayView = {
        scale,
        dpr,
        left: 20 / 1,
        top: 15 / 1,
        width,
        height
      } as OverlayView
      for (let round = 0; round < 300; round++) {
        const n = 1 + Math.floor(rnd() * 40)
        const requests: BubbleRequest[] = []
        for (let i = 0; i < n; i++) {
          requests.push({
            key: `k${Math.floor(rnd() * 45)}`, // duplicates on purpose
            kind: rnd() < 0.2 ? 'approval' : 'tool',
            text: 'x'.repeat(1 + Math.floor(rnd() * 30)),
            x: Math.floor(rnd() * (WORLD_WIDTH - 16)),
            y: Math.floor(rnd() * (WORLD_HEIGHT - 24)) - 4,
            pose: poses[Math.floor(rnd() * poses.length)],
            isMain: rnd() < 0.3
          })
        }
        const obstacles: Box[] = Array.from({ length: Math.floor(rnd() * 8) }, () => ({
          x: Math.floor(rnd() * width * 0.9),
          y: Math.floor(rnd() * height * 0.9),
          w: Math.floor(20 + rnd() * 60 * scale),
          h: Math.round(12 * dpr)
        }))
        const placed = layoutBubbles(requests, obstacles, view, measure)
        const keys = placed.map((b) => b.key)
        expect(new Set(keys).size).toBe(keys.length)
        // Every approval request (last one per key wins in dedupe) is shown.
        const last = new Map(requests.map((r) => [r.key, r]))
        for (const r of last.values()) {
          if (r.kind === 'approval') expect(keys).toContain(r.key)
        }
        for (const b of placed) {
          expect(b.x).toBeGreaterThanOrEqual(0)
          expect(b.y).toBeGreaterThanOrEqual(0)
          expect(b.x + b.w).toBeLessThanOrEqual(width)
          expect(b.y + b.h).toBeLessThanOrEqual(height)
          // Approval bubbles may be wider so their tool stays readable (m19, fixed).
          const cap =
            b.kind === 'approval'
              ? Math.max(
                  80 * scale,
                  measure(`? approve ${'M'.repeat(APPROVAL_TOOL_CHARS)}`) + 2 * (b.textX - b.x)
                )
              : 80 * scale
          expect(b.w).toBeLessThanOrEqual(cap + 1)
          expect(b.tailX).toBeGreaterThanOrEqual(b.x)
          expect(b.tailX).toBeLessThanOrEqual(b.x + b.w)
          if (b.kind !== 'tool') continue
          // A tool bubble never covers anything (it is dropped instead).
          for (const o of obstacles) expect(overlaps(b, o)).toBe(false)
          for (const p of placed) if (p !== b) expect(overlaps(b, p)).toBe(false)
        }
        // Approval bubbles are drawn last (on top).
        const firstApproval = placed.findIndex((b) => b.kind === 'approval')
        if (firstApproval >= 0) {
          expect(placed.slice(firstApproval).every((b) => b.kind === 'approval')).toBe(true)
        }
      }
    })
  }
})

describe('QA US-005 m19: approval text at scale 1', () => {
  // ~6 device px per character at the 10 px bubble font (DPR 1), as measured in the built app.
  const measure = (text: string): number => graphemes(text).length * 6
  const view = {
    scale: 1,
    dpr: 1,
    left: 0,
    top: 0,
    width: WORLD_WIDTH,
    height: WORLD_HEIGHT
  } as OverlayView
  const request = (text: string): BubbleRequest => ({
    key: 's/main',
    kind: 'approval',
    text,
    x: 100,
    y: 100,
    pose: 'sitDown',
    isMain: true
  })

  // Was a known MINOR (the 80-world-px cap cut the tool away at scale 1); fixed: approval
  // bubbles get a wider cap and only the tool part is truncated.
  it('`? approve Write` keeps its tool name at scale 1', () => {
    const [b] = layoutBubbles([request('? approve Write')], [], view, measure)
    expect(b.text).toContain('Write')
  })

  it('the word "approve" itself survives at scale 1 DPR 1', () => {
    const [b] = layoutBubbles([request('? approve WebFetch')], [], view, measure)
    expect(b.text.startsWith('? approve')).toBe(true)
  })
})

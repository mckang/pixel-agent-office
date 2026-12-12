// Demo scenario (ADR-003 §7, design §6; office-renderer US-006 AC1). Electron-free.
//
// A deterministic (seeded), looping timeline of Claude Code hook payloads for 6 sessions / 20
// agents. Each payload goes through the same parse + allowlist schema as a POSTed hook body and
// is then emitted on the event bus, so the reducer, the store, the `pixel:state` push and the
// renderer all run exactly as for live sessions. Nothing is sent over the network and the
// Claude Code settings / hooks are never touched.
//
// One cycle (DEMO_CYCLE_MS) contains, besides varied tool calls by every agent:
// - a subagent finishing (SubagentStop) and a new one being spawned (Task + SubagentStart),
// - one approval wait (permission_prompt on a subagent's Bash) that clears when the call ends,
// - a main agent ending its turn (Stop) and getting a new prompt,
// - a session ending (SessionEnd) and a new one starting in its place.
import type { IngestEvent } from '../../shared/types'
import { parseEventBody } from '../ingest/parse'
import { toIngestEvent } from '../ingest/schema'
import { extractCwd } from '../tenx/cwd'

export const DEMO_SEED = 20261205
/** Setup (sessions start, subagents spawn) before the first cycle. */
export const DEMO_PRELUDE_MS = 1_500
export const DEMO_CYCLE_MS = 20_000

/** A raw hook payload as Claude Code POSTs it (snake_case fields). */
export type HookPayload = Record<string, unknown>

export interface DemoStep {
  /** ms from the start of the prelude / cycle the step belongs to. */
  at: number
  payload: HookPayload
}

interface SlotSpec {
  project: string
  /** Agent types of the subagents present all the time. */
  subagents: string[]
}

/** Sessions 0–4 run for the whole demo; session 5 is replaced every cycle (ROTATING_*). */
const SLOTS: readonly SlotSpec[] = [
  { project: 'checkout-service', subagents: ['code-reviewer', 'test-runner', 'Explore'] },
  { project: 'pixel-office', subagents: ['Explore', 'test-runner', 'docs-writer'] },
  { project: 'ml-pipeline', subagents: ['data-engineer', 'general-purpose', 'Explore'] },
  { project: 'infra-terraform', subagents: ['security-auditor', 'Plan'] },
  { project: '블로그-리뉴얼', subagents: ['general-purpose'] }
]
/** Session 0 also has one subagent that is replaced every cycle (5 agents in session 0). */
const ROTATING_SUBAGENT_TYPE = 'general-purpose'
const ROTATING_PROJECTS = ['mobile-app', 'docs-site', 'api-gateway', 'design-system'] as const
const ROTATING_SESSION_SUBAGENT = 'Explore'

/** Session 2's first subagent asks for an approval each cycle. */
const APPROVAL_SLOT = 2
/** Session 4's main agent ends its turn and gets a new prompt each cycle. */
const STOP_SLOT = 4

/** Agents at steady state: 1+4, 1+3, 1+3, 1+2, 1+1 and the rotating session's 1+1. */
export const DEMO_AGENT_COUNT = 20
export const DEMO_SESSION_COUNT = 6

// Cycle timeline (ms within a cycle).
const T_SUB_STOP = 1_000
const T_TASK_END = 900
const T_SPAWN_TASK = 6_500
const T_SPAWN = 7_000
const T_APPROVAL_CALL = 2_800
const T_APPROVAL_PROMPT = 3_200
const T_APPROVAL_END = 6_500
const T_TURN_STOP = 12_000
const T_TURN_PROMPT = 14_800
const T_SESSION_END = 9_000
const T_SESSION_START = 10_500

const FILES = [
  'index.ts',
  'App.tsx',
  'reducer.ts',
  'README.md',
  'schema.sql',
  'handler.py',
  'main.go',
  'styles.css',
  'package.json',
  'Dockerfile',
  'checkout.test.ts',
  'variables.tf'
]
const COMMANDS = [
  'npm test',
  'git status',
  'pnpm lint',
  'go build ./...',
  'pytest -q',
  'terraform plan',
  'cargo check',
  'docker compose ps'
]
const URLS = [
  'https://developer.mozilla.org/en-US/docs/Web/API/Canvas_API',
  'https://docs.python.org/3/library/asyncio.html',
  'https://registry.terraform.io/providers/hashicorp/aws/latest',
  'https://react.dev/reference/react/useEffect'
]
const MCP_TOOLS = ['mcp__github__search_issues', 'mcp__linear__get_issue', 'mcp__x__lookup']

interface ToolCall {
  tool: string
  input: Record<string, unknown>
}

/** Weighted tool catalogue for random calls (Task is only used for real spawns). */
const CALLS: ReadonlyArray<[weight: number, make: (rng: Rng, cwd: string) => ToolCall]> = [
  [5, (r, cwd) => ({ tool: 'Edit', input: { file_path: `${cwd}/src/${r.pick(FILES)}` } })],
  [2, (r, cwd) => ({ tool: 'Write', input: { file_path: `${cwd}/src/${r.pick(FILES)}` } })],
  [5, (r, cwd) => ({ tool: 'Read', input: { file_path: `${cwd}/${r.pick(FILES)}` } })],
  [3, (_r, cwd) => ({ tool: 'Grep', input: { pattern: 'TODO', path: `${cwd}/src` } })],
  [1, () => ({ tool: 'Glob', input: { pattern: '**/*.ts' } })],
  [4, (r) => ({ tool: 'Bash', input: { command: r.pick(COMMANDS) } })],
  [2, (r) => ({ tool: 'WebFetch', input: { url: r.pick(URLS), prompt: 'summarize' } })],
  [1, () => ({ tool: 'WebSearch', input: { query: 'canvas pixel art scaling' } })],
  [2, (r) => ({ tool: r.pick(MCP_TOOLS), input: { query: 'flaky test' } })]
]
const CALLS_TOTAL = CALLS.reduce((sum, [weight]) => sum + weight, 0)

/** mulberry32: small seeded PRNG. */
export class Rng {
  private state: number

  constructor(seed: number) {
    this.state = seed >>> 0
  }

  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0
    let t = this.state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }

  /** Integer in [min, max]. */
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1))
  }

  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.next() * items.length)]!
  }
}

function sessionId(slot: number): string {
  return `demo-session-${slot}`
}

function rotatingSessionId(generation: number): string {
  return `demo-session-5-g${generation}`
}

function subagentId(slot: number, index: number): string {
  return `demo-${slot}-agent-${index + 1}`
}

function rotatingSubagentId(n: number): string {
  return `demo-0-spawn-${n}`
}

function cwdOf(project: string): string {
  return `/Users/demo/work/${project}`
}

function rotatingProject(generation: number): string {
  return ROTATING_PROJECTS[generation % ROTATING_PROJECTS.length]!
}

interface Agent {
  session: string
  cwd: string
  /** Undefined for the main agent. */
  agentId?: string
  agentType?: string
}

/** Builds the steps of one prelude or cycle. */
class Timeline {
  readonly steps: DemoStep[] = []
  private calls = 0

  constructor(
    readonly rng: Rng,
    private readonly idPrefix: string
  ) {}

  add(at: number, payload: HookPayload): void {
    this.steps.push({ at, payload })
  }

  base(name: string, agent: Agent): HookPayload {
    return {
      hook_event_name: name,
      session_id: agent.session,
      cwd: agent.cwd,
      ...(agent.agentId !== undefined && { agent_id: agent.agentId }),
      ...(agent.agentType !== undefined && { agent_type: agent.agentType })
    }
  }

  /** One tool call from `start` to `end`; returns its tool_use_id. */
  call(agent: Agent, call: ToolCall, start: number, end: number, failed = false): string {
    const id = `toolu_${this.idPrefix}_${this.calls++}`
    const fields = { tool_name: call.tool, tool_use_id: id }
    this.add(start, { ...this.base('PreToolUse', agent), ...fields, tool_input: call.input })
    const post = failed ? 'PostToolUseFailure' : 'PostToolUse'
    this.add(end, { ...this.base(post, agent), ...fields })
    return id
  }

  /** Back-to-back random tool calls with short pauses, all ended before `to`. */
  busy(agent: Agent, from: number, to: number): void {
    let t = from + this.rng.int(0, 800)
    while (t + 900 < to) {
      const end = Math.min(t + this.rng.int(1_200, 4_500), to - 100)
      this.call(agent, this.randomCall(agent.cwd), t, end, this.rng.next() < 0.08)
      t = end + this.rng.int(250, 1_800)
    }
  }

  randomCall(cwd: string): ToolCall {
    let roll = this.rng.next() * CALLS_TOTAL
    for (const [weight, make] of CALLS) {
      roll -= weight
      if (roll < 0) return make(this.rng, cwd)
    }
    return CALLS[0]![1](this.rng, cwd)
  }

  sorted(): DemoStep[] {
    // Stable: steps at the same time keep their insertion order (Pre before its Post, etc.).
    return this.steps
      .map((step, i) => ({ step, i }))
      .sort((a, b) => a.step.at - b.step.at || a.i - b.i)
      .map(({ step }) => step)
  }
}

function mainOf(slot: number): Agent {
  const spec = SLOTS[slot]!
  return { session: sessionId(slot), cwd: cwdOf(spec.project) }
}

function subOf(slot: number, index: number): Agent {
  const spec = SLOTS[slot]!
  return {
    session: sessionId(slot),
    cwd: cwdOf(spec.project),
    agentId: subagentId(slot, index),
    agentType: spec.subagents[index]
  }
}

function rotatingSubOf(n: number): Agent {
  return {
    ...mainOf(0),
    agentId: rotatingSubagentId(n),
    agentType: ROTATING_SUBAGENT_TYPE
  }
}

function rotatingMainOf(generation: number): Agent {
  return { session: rotatingSessionId(generation), cwd: cwdOf(rotatingProject(generation)) }
}

function rotatingSessionSubOf(generation: number): Agent {
  return {
    ...rotatingMainOf(generation),
    agentId: `demo-5-g${generation}-agent-1`,
    agentType: ROTATING_SESSION_SUBAGENT
  }
}

function taskCallId(n: number): string {
  return `toolu_demo_task_${n}`
}

function taskCall(n: number): ToolCall {
  return {
    tool: 'Task',
    input: { subagent_type: ROTATING_SUBAGENT_TYPE, description: `fix batch ${n}` }
  }
}

/** Starts a session: SessionStart, a prompt, its subagents. */
function startSession(t: Timeline, at: number, main: Agent, subs: Agent[]): void {
  t.add(at, { ...t.base('SessionStart', main), source: 'startup' })
  t.add(at + 30, { ...t.base('UserPromptSubmit', main), prompt: 'demo' })
  subs.forEach((sub, k) => t.add(at + 200 + 60 * k, t.base('SubagentStart', sub)))
}

/** Sessions start and subagents spawn (6 sessions / 20 agents), before cycle 0. */
export function demoPrelude(seed: number = DEMO_SEED): DemoStep[] {
  const t = new Timeline(new Rng(seed), 'demo_p')
  SLOTS.forEach((spec, slot) => {
    startSession(
      t,
      100 * slot,
      mainOf(slot),
      spec.subagents.map((_, k) => subOf(slot, k))
    )
  })
  // The spawner call stays open while the spawned subagent runs (ended in cycle 0).
  const main0 = mainOf(0)
  t.add(700, {
    ...t.base('PreToolUse', main0),
    tool_name: 'Task',
    tool_use_id: taskCallId(0),
    tool_input: taskCall(0).input
  })
  t.add(800, t.base('SubagentStart', rotatingSubOf(0)))
  startSession(t, 600, rotatingMainOf(0), [rotatingSessionSubOf(0)])
  return t.sorted()
}

/** One cycle (`cycle` ≥ 0), deterministic for (seed, cycle). */
export function demoCycle(cycle: number, seed: number = DEMO_SEED): DemoStep[] {
  const rng = new Rng((seed ^ Math.imul(cycle + 1, 0x9e3779b1)) >>> 0)
  const t = new Timeline(rng, `demo_${cycle}`)
  const end = DEMO_CYCLE_MS

  // Session 0: the subagent spawned last cycle finishes; a new one is spawned.
  const main0 = mainOf(0)
  t.add(T_TASK_END, {
    ...t.base('PostToolUse', main0),
    tool_name: 'Task',
    tool_use_id: taskCallId(cycle)
  })
  t.add(T_SUB_STOP, t.base('SubagentStop', rotatingSubOf(cycle)))
  t.add(T_SPAWN_TASK, {
    ...t.base('PreToolUse', main0),
    tool_name: 'Task',
    tool_use_id: taskCallId(cycle + 1),
    tool_input: taskCall(cycle + 1).input
  })
  t.add(T_SPAWN, t.base('SubagentStart', rotatingSubOf(cycle + 1)))
  t.busy(rotatingSubOf(cycle + 1), T_SPAWN + 400, end)

  SLOTS.forEach((spec, slot) => {
    const main = mainOf(slot)
    if (slot === STOP_SLOT) {
      // The main agent ends its turn (idle), then gets a new prompt.
      t.busy(main, 0, T_TURN_STOP)
      t.add(T_TURN_STOP + 200, t.base('Stop', main))
      t.add(T_TURN_PROMPT, { ...t.base('UserPromptSubmit', main), prompt: 'demo' })
      t.busy(main, T_TURN_PROMPT + 200, end)
    } else {
      t.busy(main, 0, end)
    }
    spec.subagents.forEach((_, k) => {
      const sub = subOf(slot, k)
      if (slot === APPROVAL_SLOT && k === 0) {
        // Blocked on a permission prompt for a shell command until the call ends.
        t.busy(sub, 0, T_APPROVAL_CALL - 200)
        t.call(
          sub,
          { tool: 'Bash', input: { command: 'dbt run --full-refresh' } },
          T_APPROVAL_CALL,
          T_APPROVAL_END
        )
        t.add(T_APPROVAL_PROMPT, {
          ...t.base('Notification', sub),
          notification_type: 'permission_prompt',
          message: 'Claude needs your permission to use Bash'
        })
        t.busy(sub, T_APPROVAL_END + 300, end)
      } else {
        t.busy(sub, 0, end)
      }
    })
  })

  // Session 5: this generation ends, the next one starts in its place.
  const oldMain = rotatingMainOf(cycle)
  t.busy(oldMain, 0, T_SESSION_END - 200)
  t.busy(rotatingSessionSubOf(cycle), 0, T_SESSION_END - 200)
  t.add(T_SESSION_END, { ...t.base('SessionEnd', oldMain), reason: 'prompt_input_exit' })
  const newMain = rotatingMainOf(cycle + 1)
  const newSub = rotatingSessionSubOf(cycle + 1)
  startSession(t, T_SESSION_START, newMain, [newSub])
  t.busy(newMain, T_SESSION_START + 500, end)
  t.busy(newSub, T_SESSION_START + 900, end)

  return t.sorted()
}

/** A payload through the same parse + schema as a POSTed hook body. */
export function toDemoEvent(
  payload: HookPayload,
  receivedAt: number
): { ok: true; event: IngestEvent } | { ok: false; error: string } {
  const parsed = parseEventBody(JSON.stringify(payload))
  if (!parsed.ok) return { ok: false, error: parsed.error }
  return toIngestEvent(parsed.value, receivedAt)
}

export interface DemoTimers {
  setTimeout: (callback: () => void, ms: number) => unknown
  clearTimeout: (handle: unknown) => void
}

export interface DemoOptions {
  /** Receives each validated event (main: `bus.emit('event', …)`). */
  emit: (event: IngestEvent) => void
  /** Like the server's `onCwd`: the payload's validated cwd, just before `emit` (tenx-board). */
  onCwd?: (event: IngestEvent, cwd: string) => void
  /** Called if a scripted payload is ever refused by the schema (a bug). */
  onInvalid?: (error: string) => void
  seed?: number
  now?: () => number
  timers?: DemoTimers
}

export interface DemoScenario {
  stop: () => void
}

const defaultTimers: DemoTimers = {
  setTimeout: (callback, ms) => {
    const handle = setTimeout(callback, ms)
    handle.unref?.()
    return handle
  },
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout)
}

/** Overdue by more than this → the timeline is shifted rather than caught up. */
const MAX_LAG_MS = 2_000

/** Plays the prelude, then cycle 0, 1, 2, … until `stop()`. */
export function startDemoScenario(options: DemoOptions): DemoScenario {
  const seed = options.seed ?? DEMO_SEED
  const now = options.now ?? Date.now
  const timers = options.timers ?? defaultTimers
  let start = now()
  /** Pending steps with absolute times (ms since `start`). */
  let queue: DemoStep[] = demoPrelude(seed)
  let cycle = 0
  let timer: unknown
  let stopped = false

  const refill = (): void => {
    const offset = DEMO_PRELUDE_MS + cycle * DEMO_CYCLE_MS
    queue = demoCycle(cycle, seed).map((step) => ({ at: offset + step.at, payload: step.payload }))
    cycle++
  }

  const run = (): void => {
    timer = undefined
    if (stopped) return
    if (queue.length === 0) refill()
    // Far behind (system sleep, stalled main thread): shift the timeline instead of replaying
    // a burst of overdue steps, so the scenario simply resumes where it was.
    const lag = now() - start - queue[0]!.at
    if (lag > MAX_LAG_MS) start += lag
    const elapsed = now() - start
    while (!stopped) {
      if (queue.length === 0) refill()
      const next = queue[0]!
      if (next.at > elapsed) break
      queue.shift()
      const result = toDemoEvent(next.payload, now())
      if (result.ok) {
        const cwd = extractCwd(next.payload)
        try {
          if (cwd !== undefined) options.onCwd?.(result.event, cwd)
        } catch {
          // The 10x registry never stands between an event and the bus.
        }
        options.emit(result.event)
      } else options.onInvalid?.(result.error)
    }
    if (stopped) return
    timer = timers.setTimeout(run, Math.max(0, queue[0]!.at - (now() - start)))
  }

  run()
  return {
    stop: () => {
      stopped = true
      if (timer !== undefined) timers.clearTimeout(timer)
      timer = undefined
    }
  }
}

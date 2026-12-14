// command-center US-003 T2: approval card model (cards per run, countdown, queue, placement on
// the character), the office's cue view of a waiting run, and the anchor store.
import { describe, expect, it, vi } from 'vitest'
import {
  APPROVAL_PREVIEW_MAX_CHARS,
  MAIN_AGENT_ID,
  type ApprovalView,
  type OfficeState,
  type RunView,
  type SessionState
} from '../../src/shared/types'
import { createApprovalAnchors } from '../../src/renderer/ui/approvalAnchors'
import {
  APPROVAL_TOOL_MAX_CHARS,
  approvalCards,
  CARD_GAP,
  CARD_MARGIN,
  cardPlacement,
  countdownText,
  queueText,
  waitingRunSessions,
  withRunApprovals
} from '../../src/renderer/ui/approvalModel'
import { isHandRaised } from '../../src/renderer/engine/actions'
import { sessionCues } from '../../src/renderer/engine/cues'

const SID = 'aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb'
const REQ = '0f8fad5b-d9cb-469f-a165-70867728950e'

const approval = (requestId = REQ, extra: Record<string, unknown> = {}): ApprovalView =>
  ({
    requestId,
    tool: 'Bash',
    preview: 'ls -la',
    deadline: 1_000_000,
    ...extra
  }) as ApprovalView

const run = (extra: Partial<RunView> = {}): RunView => ({
  id: 'run-1',
  projectName: 'proj',
  status: 'running',
  startedAt: 1,
  sessionId: SID,
  pending: [approval()],
  ...extra
})

const session = (extra: Partial<SessionState> = {}): SessionState => ({
  id: SID,
  project: 'proj',
  status: 'working',
  agents: {
    [MAIN_AGENT_ID]: { id: MAIN_AGENT_ID, type: 'main', isMain: true, startedAt: 1 }
  },
  lastEventAt: 1,
  ...extra
})

const state = (
  runs: RunView[],
  sessions: Record<string, SessionState> = { [SID]: session() }
): OfficeState => ({ sessions, updatedAt: 1, runs }) as OfficeState

describe('approvalCards', () => {
  it('one card per live run with pending: the oldest request and the count', () => {
    const cards = approvalCards([
      run({ pending: [approval(), approval('req-2', { tool: 'Write' })] }),
      run({ id: 'run-2', pending: undefined }),
      run({ id: 'run-3', pending: [] })
    ])
    expect(cards).toEqual([
      {
        runId: 'run-1',
        project: 'proj',
        sessionId: SID,
        requestId: REQ,
        tool: 'Bash',
        preview: 'ls -la',
        deadline: 1_000_000,
        count: 2
      }
    ])
  })

  it('ended runs never show a card (main denied their requests)', () => {
    for (const status of ['done', 'failed', 'stopped'] as const) {
      expect(approvalCards([run({ status })])).toEqual([])
    }
    expect(approvalCards([run({ status: 'starting' })])).toHaveLength(1)
    expect(approvalCards(undefined)).toEqual([])
  })

  it('no session yet → no sessionId (the card goes to the panel)', () => {
    expect(approvalCards([run({ sessionId: undefined })])[0]).not.toHaveProperty('sessionId')
    expect(approvalCards([run({ sessionId: '' })])[0]).not.toHaveProperty('sessionId')
  })

  it('skips malformed requests and runs', () => {
    const bad = [
      null,
      'x',
      approval('has space'),
      approval('a'.repeat(65)),
      approval(REQ, { deadline: 'soon' }),
      approval(REQ, { deadline: Number.NaN })
    ] as unknown as RunView['pending']
    expect(approvalCards([run({ pending: bad })])).toEqual([])
    expect(approvalCards([run({ id: '../x' })])).toEqual([])
    expect(approvalCards([null as unknown as RunView])).toEqual([])
    const mixed = [...(bad ?? []), approval('req-ok')]
    expect(approvalCards([run({ pending: mixed })])[0]).toMatchObject({
      requestId: 'req-ok',
      count: 1
    })
  })

  it('re-sanitises tool, preview and project (text only, capped)', () => {
    const [card] = approvalCards([
      run({
        projectName: 'p\u202eroj\u0007',
        pending: [
          approval(REQ, {
            tool: `Ba\u0000sh${'x'.repeat(100)}`,
            preview: `rm\u202e -rf\n/\u200b ${'y'.repeat(400)}`
          })
        ]
      })
    ])
    expect(card.project).toBe('proj')
    expect(card.tool.startsWith('Bash')).toBe(true)
    expect(Array.from(card.tool)).toHaveLength(APPROVAL_TOOL_MAX_CHARS)
    expect(card.preview.startsWith('rm -rf /')).toBe(true)
    // eslint-disable-next-line no-control-regex
    expect(card.preview).not.toMatch(/[\u0000-\u001f\u202e\u200b]/)
    expect(Array.from(card.preview).length).toBeLessThanOrEqual(APPROVAL_PREVIEW_MAX_CHARS)
  })

  it('empty tool → "Tool"; non-string preview → ""', () => {
    const [card] = approvalCards([
      run({ pending: [approval(REQ, { tool: '\u0000', preview: { x: 1 } })] })
    ])
    expect(card.tool).toBe('Tool')
    expect(card.preview).toBe('')
  })
})

describe('countdownText / queueText', () => {
  it('rounds up to whole seconds, never negative', () => {
    expect(countdownText(300_000, 0)).toBe('5:00')
    expect(countdownText(300_000, 1)).toBe('5:00')
    expect(countdownText(300_000, 1000)).toBe('4:59')
    expect(countdownText(7_001, 0)).toBe('0:08')
    expect(countdownText(500, 0)).toBe('0:01')
    expect(countdownText(0, 0)).toBe('0:00')
    expect(countdownText(0, 5000)).toBe('0:00')
    expect(countdownText(Number.NaN, 0)).toBe('0:00')
    expect(countdownText(3_600_000, 0)).toBe('60:00')
  })

  it('shows the queue only when more wait', () => {
    expect(queueText(1)).toBe('')
    expect(queueText(0)).toBe('')
    expect(queueText(3)).toBe('1 of 3')
    expect(queueText(Number.NaN)).toBe('')
  })
})

describe('withRunApprovals (existing approval cue on the run character)', () => {
  it('marks the run session waiting for its main agent, with a stable wait start', () => {
    const seen = new Map<string, number>()
    const input = state([run()])
    const out = withRunApprovals(input, seen, 5000)
    expect(out).not.toBe(input)
    expect(input.sessions[SID].waiting).toBeUndefined()
    const s = out.sessions[SID]
    expect(s).toMatchObject({
      waiting: 'approval',
      approval: { agentIds: [MAIN_AGENT_ID], tools: [] },
      waitingSince: 5000
    })
    expect(isHandRaised(s, MAIN_AGENT_ID, true)).toBe(true)
    expect(sessionCues(out, 7000).waits.get(SID)).toBe('0:02')
    // The next snapshot keeps the first sighting.
    expect(withRunApprovals(state([run()]), seen, 9000).sessions[SID].waitingSince).toBe(5000)
  })

  it('leaves a session already waiting (its own Notification) and unknown sessions alone', () => {
    const waiting = session({
      waiting: 'approval',
      approval: { agentIds: ['sub'], tools: [] },
      waitingSince: 42
    })
    const input = state([run()], { [SID]: waiting })
    expect(withRunApprovals(input, new Map(), 1)).toBe(input)
    const noSession = state([run({ sessionId: 'other' })])
    expect(withRunApprovals(noSession, new Map(), 1)).toBe(noSession)
    const noSid = state([run({ sessionId: undefined })])
    expect(withRunApprovals(noSid, new Map(), 1)).toBe(noSid)
  })

  it('no pending → unchanged, and the sighting is forgotten', () => {
    const seen = new Map([['run-1', 5]])
    const input = state([run({ pending: undefined })])
    expect(withRunApprovals(input, seen, 9)).toBe(input)
    expect(seen.size).toBe(0)
    const stopped = state([run({ status: 'stopped' })])
    expect(withRunApprovals(stopped, seen, 9)).toBe(stopped)
  })

  it('a terminal session (not a run) is never touched', () => {
    const input = state([], { [SID]: session(), terminal: session({ id: 'terminal' }) })
    expect(withRunApprovals(input, new Map(), 1)).toBe(input)
  })

  it('waitingRunSessions lists only sessions of live waiting runs', () => {
    expect([
      ...waitingRunSessions([
        run(),
        run({ id: 'r2', sessionId: 's2', pending: undefined }),
        run({ id: 'r3', sessionId: 's3', status: 'done' }),
        run({ id: 'r4', sessionId: undefined })
      ])
    ]).toEqual([SID])
    expect(waitingRunSessions(undefined).size).toBe(0)
  })
})

describe('cardPlacement', () => {
  const area = { areaWidth: 800, areaHeight: 500 }
  it('centred above the head (clear of the marker)', () => {
    const at = cardPlacement({
      anchor: { x: 400, top: 300, bottom: 360 },
      width: 200,
      height: 100,
      ...area
    })
    expect(at).toEqual({ left: 300, top: 300 - CARD_GAP - 100 })
  })

  it('below the feet when there is no room above', () => {
    const at = cardPlacement({
      anchor: { x: 400, top: 60, bottom: 120 },
      width: 200,
      height: 100,
      ...area
    })
    expect(at.top).toBe(120 + CARD_GAP / 2)
  })

  it('clamped inside the office', () => {
    const left = cardPlacement({
      anchor: { x: 10, top: 300, bottom: 360 },
      width: 200,
      height: 100,
      ...area
    })
    expect(left.left).toBe(CARD_MARGIN)
    const right = cardPlacement({
      anchor: { x: 795, top: 300, bottom: 360 },
      width: 200,
      height: 100,
      ...area
    })
    expect(right.left).toBe(800 - 200 - CARD_MARGIN)
    const low = cardPlacement({
      anchor: { x: 400, top: 20, bottom: 495 },
      width: 200,
      height: 100,
      ...area
    })
    expect(low.top).toBe(500 - 100 - CARD_MARGIN)
    // An area smaller than the card: pinned to the top-left margin.
    const tiny = cardPlacement({
      anchor: { x: 50, top: 10, bottom: 40 },
      width: 200,
      height: 100,
      areaWidth: 100,
      areaHeight: 60
    })
    expect(tiny).toEqual({ left: CARD_MARGIN, top: CARD_MARGIN })
  })
})

describe('approval anchors store', () => {
  it('notifies only on change; signature tracks the anchored sessions only', () => {
    const store = createApprovalAnchors()
    const listener = vi.fn()
    const off = store.subscribe(listener)
    expect(store.signature()).toBe('')
    store.set(new Map())
    expect(listener).not.toHaveBeenCalled()
    store.set(new Map([['b', { x: 1, top: 2, bottom: 3 }]]))
    expect(listener).toHaveBeenCalledTimes(1)
    expect(store.signature()).toBe('b')
    store.set(new Map([['b', { x: 1, top: 2, bottom: 3 }]]))
    expect(listener).toHaveBeenCalledTimes(1)
    store.set(new Map([['b', { x: 5, top: 2, bottom: 3 }]]))
    expect(listener).toHaveBeenCalledTimes(2)
    expect(store.signature()).toBe('b')
    expect(store.get('b')).toEqual({ x: 5, top: 2, bottom: 3 })
    store.set(
      new Map([
        ['b', { x: 5, top: 2, bottom: 3 }],
        ['a', { x: 0, top: 0, bottom: 0 }]
      ])
    )
    expect(store.signature()).toBe('a\u0000b')
    off()
    store.set(new Map())
    expect(listener).toHaveBeenCalledTimes(3)
    expect(store.get('a')).toBeUndefined()
  })
})

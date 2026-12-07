import { describe, expect, it } from 'vitest'
import {
  DEBUG_LOG_MAX_ROWS,
  detailOf,
  EMPTY_CELL,
  formatTime,
  holdRow,
  prependRow,
  prependRows,
  toRow,
  type DebugLogRow
} from '../../src/renderer/ui/debugLogModel'
import type { IngestEvent } from '../../src/shared/types'

const event = (fields: Partial<IngestEvent> = {}): IngestEvent => ({
  kind: 'Stop',
  name: 'Stop',
  sessionId: 's-1',
  project: 'acme-api',
  receivedAt: 0,
  ...fields
})

describe('formatTime', () => {
  it('formats local time as HH:MM:SS with zero padding', () => {
    const epoch = new Date(2026, 11, 4, 9, 5, 7).getTime()
    expect(formatTime(epoch)).toBe('09:05:07')
  })

  it('handles an invalid time', () => {
    expect(formatTime(Number.NaN)).toBe('--:--:--')
  })
})

describe('detailOf', () => {
  it.each<[string, Partial<IngestEvent>, string]>([
    ['tool and target', { tool: 'Edit', target: 'invoice.ts' }, 'Edit · invoice.ts'],
    ['tool only', { tool: 'mcp__x__y' }, 'mcp__x__y'],
    ['notification type', { kind: 'Notification', notificationType: 'idle_prompt' }, 'idle_prompt'],
    ['nothing', {}, '']
  ])('%s', (_label, fields, expected) => {
    expect(detailOf(event(fields))).toBe(expected)
  })
})

describe('detailOf with hideTargets (US-008)', () => {
  it('replaces the target with `hidden`, keeps tool-only and notification details', () => {
    expect(detailOf(event({ tool: 'Edit', target: 'invoice.ts' }), true)).toBe('Edit · hidden')
    expect(detailOf(event({ tool: 'Edit', target: '' }), true)).toBe('Edit · hidden')
    // QA US-008 m2: shown, an empty target is the tool alone (no trailing `Edit · `).
    expect(detailOf(event({ tool: 'Edit', target: '' }))).toBe('Edit')
    expect(detailOf(event({ tool: 'mcp__x__y' }), true)).toBe('mcp__x__y')
    expect(detailOf(event({ kind: 'Notification', notificationType: 'idle_prompt' }), true)).toBe(
      'idle_prompt'
    )
  })
})

describe('toRow', () => {
  it('shows time, name, project, agent and tool · target', () => {
    const row = toRow(
      event({
        kind: 'PreToolUse',
        name: 'PreToolUse',
        agentId: 'agent-1',
        agentType: 'code-reviewer',
        tool: 'Read',
        target: 'invoice.ts'
      }),
      7
    )
    expect(row).toMatchObject({
      id: 7,
      name: 'PreToolUse',
      project: 'acme-api',
      agent: 'code-reviewer',
      detail: 'Read · invoice.ts',
      hiddenDetail: 'Read · hidden'
    })
    expect(row.time).toMatch(/^\d{2}:\d{2}:\d{2}$/)
  })

  it('shows "main" for the main agent and the id when a subagent has no type', () => {
    expect(toRow(event(), 1).agent).toBe('main')
    expect(toRow(event({ agentId: 'agent-9' }), 1).agent).toBe('agent-9')
  })

  it(`shows "${EMPTY_CELL}" for an empty project and detail`, () => {
    const row = toRow(event({ project: '' }), 1)
    expect(row.project).toBe(EMPTY_CELL)
    expect(row.detail).toBe(EMPTY_CELL)
  })

  it('shows unknown events by name, flagged as unknown (EI-US002-I1)', () => {
    const row = toRow(event({ kind: 'unknown', name: 'FutureEvent' }), 1)
    expect(row.name).toBe('FutureEvent')
    expect(row.unknown).toBe(true)
  })

  it('flags a look-alike of a known name as unknown; known kinds are not flagged', () => {
    expect(toRow(event({ kind: 'unknown', name: 'PreToolUse' }), 1).unknown).toBe(true)
    expect(toRow(event({ kind: 'PreToolUse', name: 'PreToolUse' }), 1).unknown).toBe(false)
  })

  it('keeps markup as plain text (rendering is React text only)', () => {
    const row = toRow(event({ name: '<img src=x onerror=alert(1)>' }), 1)
    expect(row.name).toBe('<img src=x onerror=alert(1)>')
  })
})

describe('prependRow', () => {
  const row = (id: number): DebugLogRow => ({
    id,
    time: '00:00:00',
    name: 'n',
    unknown: false,
    project: 'p',
    agent: 'main',
    detail: EMPTY_CELL,
    hiddenDetail: EMPTY_CELL
  })

  it('puts the new row first without mutating the input', () => {
    const rows = [row(1)]
    expect(prependRow(rows, row(2)).map((r) => r.id)).toEqual([2, 1])
    expect(rows.map((r) => r.id)).toEqual([1])
  })

  it('keeps only the latest 200 rows', () => {
    let rows: DebugLogRow[] = []
    for (let i = 0; i < 205; i++) rows = prependRow(rows, row(i))
    expect(DEBUG_LOG_MAX_ROWS).toBe(200)
    expect(rows).toHaveLength(200)
    expect(rows[0]!.id).toBe(204)
    expect(rows.at(-1)!.id).toBe(5)
  })

  // office-life US-001 AC4: rows held while the window is hidden are added in one update on show.
  it('prependRows equals prepending the held rows one by one (order and cap)', () => {
    for (const [before, added] of [
      [0, 0],
      [3, 2],
      [150, 80],
      [200, 200],
      [10, 250]
    ] as const) {
      let rows: DebugLogRow[] = []
      for (let i = 0; i < before; i++) rows = prependRow(rows, row(i))
      const held = Array.from({ length: added }, (_, i) => row(1000 + i))
      let oneByOne = rows
      for (const r of held) oneByOne = prependRow(oneByOne, r)
      expect(prependRows(rows, held).map((r) => r.id)).toEqual(oneByOne.map((r) => r.id))
    }
  })

  it('prependRows with nothing held returns the same rows', () => {
    const rows = [row(1)]
    expect(prependRows(rows, [])).toBe(rows)
  })

  it('holdRow keeps only the newest 200 held rows, oldest first', () => {
    let held: DebugLogRow[] = []
    for (let i = 0; i < 230; i++) held = holdRow(held, row(i))
    expect(held).toHaveLength(200)
    expect(held[0]!.id).toBe(30)
    expect(held.at(-1)!.id).toBe(229)
  })
})

// QA probes for the Debug event log (foundation US-003/US-004), re-targeted for event-ingest
// US-002: the log now shows validated IngestEvents, so odd shapes and unicode are probed through
// the whole main-side pipeline (parse → schema) and then the row model.
import { describe, expect, it } from 'vitest'
import { parseEventBody } from '../../src/main/ingest/parse'
import { LIMITS, toIngestEvent } from '../../src/main/ingest/schema'
import { toRow, type DebugLogRow } from '../../src/renderer/ui/debugLogModel'

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/

/** Body text → the row the Debug log would show, or the rejection reason. */
function rowOf(body: string): DebugLogRow | string {
  const parsed = parseEventBody(body)
  if (!parsed.ok) return parsed.error
  const result = toIngestEvent(parsed.value, Date.UTC(2026, 11, 4))
  return result.ok ? toRow(result.event, 1) : result.error
}

describe('odd hook_event_name values are rejected, not shown', () => {
  it.each([
    ['number', 42],
    ['boolean', true],
    ['null', null],
    ['object', { a: 1 }],
    ['array', ['PreToolUse']],
    ['empty string', '']
  ])('a %s name → 400 reason', (_label, value) => {
    expect(rowOf(JSON.stringify({ hook_event_name: value, session_id: 's' }))).toBe(
      'missing hook_event_name'
    )
  })

  it('keeps unicode names as-is', () => {
    const row = rowOf(JSON.stringify({ hook_event_name: '세션 🚀', session_id: 's' }))
    expect((row as DebugLogRow).name).toBe('세션 🚀')
  })

  it('treats an own "__proto__" key as data that never reaches the row', () => {
    const row = rowOf('{"hook_event_name":"P","session_id":"s","__proto__":{"agent_id":"x"}}')
    expect(row).toMatchObject({ name: 'P', agent: 'main' })
    expect(JSON.stringify(row)).not.toContain('__proto__')
  })

  it('rejects a ~100k-deep nested event without throwing', () => {
    const depth = 100_000
    const body = `{"hook_event_name":"D","session_id":"s","d":${'['.repeat(depth)}${']'.repeat(depth)}}`
    expect(rowOf(body)).toBe('too deep')
  })
})

describe('unicode caps never split a surrogate pair', () => {
  // Shift a run of emoji across the cap one unit at a time.
  it.each(Array.from({ length: 6 }, (_, shift) => shift + 58))(
    'name with a prefix of %i chars before the emoji run',
    (prefix) => {
      const name = 'a'.repeat(prefix) + '😀👩\u200d💻'.repeat(30)
      const row = rowOf(JSON.stringify({ hook_event_name: name, session_id: 's' })) as DebugLogRow
      expect(row.name.length).toBeLessThanOrEqual(LIMITS.name)
      expect(row.name).not.toMatch(LONE_SURROGATE)
      expect(Buffer.from(row.name, 'utf8').toString('utf8')).toBe(row.name)
    }
  )

  it('a lone surrogate escape in the input is removed', () => {
    const row = rowOf('{"hook_event_name":"A\\ud800B","session_id":"s"}') as DebugLogRow
    expect(row.name).toBe('AB')
  })
})

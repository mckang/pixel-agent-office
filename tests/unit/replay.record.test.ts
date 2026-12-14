// Replay record allow-list (replay US-001 AC1, AC2, AC6).
import { describe, expect, it } from 'vitest'
import { toIngestEvent } from '../../src/main/ingest/schema'
import {
  encodeRecord,
  parseRecord,
  PROJECT_MEMO_MAX,
  recordFields,
  RECORD_MAX_LINE_BYTES
} from '../../src/main/replay/record'
import type { IngestEvent } from '../../src/shared/types'

const NOW = 1_765_000_000_000

function ingest(raw: Record<string, unknown>): IngestEvent {
  const result = toIngestEvent(raw, NOW)
  if (!result.ok) throw new Error(result.error)
  return result.event
}

describe('recordFields', () => {
  it('copies only the allow-listed fields of a tool event, never the target', () => {
    const event = ingest({
      hook_event_name: 'PreToolUse',
      session_id: 'sess-1',
      cwd: '/Users/someone/work/acme',
      agent_id: 'agent-7',
      agent_type: 'general-purpose',
      permission_mode: 'default',
      tool_name: 'Bash',
      tool_use_id: 'toolu_01',
      tool_input: { command: 'npm test --token=abc' }
    })
    expect(event.target).toBe('npm test')
    expect(recordFields(event)).toStrictEqual({
      t: NOW,
      k: 'PreToolUse',
      s: 'sess-1',
      p: 'acme',
      a: 'agent-7',
      at: 'general-purpose',
      tool: 'Bash',
      u: 'toolu_01',
      pm: 'default'
    })
  })

  it('records the notification type (approval waits)', () => {
    const event = ingest({
      hook_event_name: 'Notification',
      session_id: 's',
      notification_type: 'permission_prompt',
      message: 'Claude needs your permission to use Bash: rm -rf /'
    })
    expect(recordFields(event)).toStrictEqual({
      t: NOW,
      k: 'Notification',
      s: 's',
      p: '',
      n: 'permission_prompt'
    })
  })

  it('does not record unknown events', () => {
    expect(recordFields(ingest({ hook_event_name: 'FutureThing', session_id: 's' }))).toBe(
      undefined
    )
  })

  it('drops a record whose session id is not id-like and omits odd labels/ids', () => {
    const base: IngestEvent = {
      kind: 'Stop',
      name: 'Stop',
      sessionId: 's',
      project: 'p',
      receivedAt: NOW
    }
    expect(recordFields({ ...base, sessionId: '/Users/victim/secret' })).toBe(undefined)
    expect(recordFields({ ...base, sessionId: 'has space' })).toBe(undefined)
    expect(recordFields({ ...base, receivedAt: Number.NaN })).toBe(undefined)
    const record = recordFields({
      ...base,
      kind: 'PreToolUse',
      tool: '/bin/sh',
      agentType: 'rm -rf',
      agentId: '../../etc',
      toolUseId: 'id with space',
      project: '/Users/victim/private/project-x'
    })
    expect(record).toStrictEqual({ t: NOW, k: 'PreToolUse', s: 's', p: 'project-x' })
  })

  it('never carries keys outside the allow-list, whatever the event holds', () => {
    const event = {
      kind: 'PostToolUse',
      name: 'PostToolUse',
      sessionId: 's',
      project: 'p',
      tool: 'Edit',
      target: 'secret.env',
      receivedAt: NOW,
      prompt: 'x',
      task: 'run task text',
      preview: 'approval preview',
      result: 'run result'
    } as unknown as IngestEvent
    const record = recordFields(event)!
    expect(Object.keys(record).sort()).toEqual(['k', 'p', 's', 't', 'tool'])
    expect(encodeRecord(record)).not.toMatch(/secret|task|preview|result|target/)
  })
})

describe('encodeRecord / parseRecord', () => {
  it('round-trips a record as one JSON line', () => {
    const record = recordFields(
      ingest({ hook_event_name: 'SessionStart', session_id: 'abc', cwd: '/w/p' })
    )!
    const line = encodeRecord(record)
    expect(line.endsWith('\n')).toBe(true)
    expect(line.indexOf('\n')).toBe(line.length - 1)
    expect(parseRecord(line.trimEnd())).toStrictEqual(record)
  })

  it('rejects malformed, oversize and foreign lines and keeps only allow-listed keys', () => {
    expect(parseRecord('')).toBe(undefined)
    expect(parseRecord('{"t":1,"k":"Stop","s":"a"')).toBe(undefined)
    expect(parseRecord('[1,2]')).toBe(undefined)
    expect(parseRecord('{"t":1,"k":"Bogus","s":"a","p":""}')).toBe(undefined)
    expect(parseRecord('{"t":-5,"k":"Stop","s":"a","p":""}')).toBe(undefined)
    expect(parseRecord('{"t":1,"k":"Stop","s":"a b","p":""}')).toBe(undefined)
    const big = `{"t":1,"k":"Stop","s":"a","p":"${'x'.repeat(RECORD_MAX_LINE_BYTES)}"}`
    expect(parseRecord(big)).toBe(undefined)
    expect(
      parseRecord('{"t":5,"k":"Stop","s":"a","p":"/x/y","target":"secret","tool":"a b"}')
    ).toStrictEqual({ t: 5, k: 'Stop', s: 'a', p: 'y' })
  })
})

describe('project memo (QA-US002-m1)', () => {
  it('stays correct past its size, interleaved, and keeps over-long keys out', () => {
    const n = PROJECT_MEMO_MAX + 300
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < n; i++) {
        const line = `{"t":1,"k":"Stop","s":"a","p":"/w/${round % 2 ? 'b' : 'a'}/proj-${i}"}`
        expect(parseRecord(line)?.p).toBe(`proj-${i}`)
      }
    }
    const long = `/${'d'.repeat(300)}/tail`
    expect(parseRecord(`{"t":1,"k":"Stop","s":"a","p":"${long}"}`)?.p).toBe('tail')
    expect(parseRecord(`{"t":1,"k":"Stop","s":"a","p":"${long}"}`)?.p).toBe('tail')
  })
})

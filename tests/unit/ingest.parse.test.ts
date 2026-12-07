// event-ingest US-002 AC1: bounded-depth parsing of untrusted bodies.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MAX_JSON_DEPTH, nestingDepth, parseEventBody } from '../../src/main/ingest/parse'

const fixture = (name: string): string =>
  readFileSync(join(import.meta.dirname, '..', 'fixtures', 'hooks', `${name}.json`), 'utf8')

/** `{"d":[[[…]]]}` with the given total depth (the outer object counts as 1). */
const nested = (depth: number): string => `{"d":${'['.repeat(depth - 1)}${']'.repeat(depth - 1)}}`

describe('nestingDepth', () => {
  it.each([
    ['{}', 1],
    ['{"a":{"b":[1,{"c":2}]}}', 4],
    ['"plain"', 0],
    ['[[],[[]]]', 3]
  ])('%s → %i', (text, depth) => {
    expect(nestingDepth(text)).toBe(depth)
  })

  it('ignores brackets inside strings, including after escaped quotes and backslashes', () => {
    expect(nestingDepth('{"s":"[[[{{{"}')).toBe(1)
    expect(nestingDepth('{"s":"a\\"[[[[\\"]"}')).toBe(1)
    expect(nestingDepth('{"s":"\\\\","t":[[1]]}')).toBe(3)
  })
})

describe('parseEventBody', () => {
  it(`accepts exactly ${MAX_JSON_DEPTH} levels and rejects ${MAX_JSON_DEPTH + 1}`, () => {
    expect(MAX_JSON_DEPTH).toBe(32)
    expect(parseEventBody(nested(32)).ok).toBe(true)
    expect(parseEventBody(nested(33))).toEqual({ ok: false, error: 'too deep' })
  })

  it('rejects ~128k levels (under the 256 KB cap) quickly without recursing', () => {
    const depth = 128 * 1024 - 8
    const started = performance.now()
    expect(parseEventBody(nested(depth))).toEqual({ ok: false, error: 'too deep' })
    expect(performance.now() - started).toBeLessThan(200)
  })

  it('rejects deep nesting that is also malformed JSON as too deep', () => {
    expect(parseEventBody('{"a":' + '['.repeat(1000))).toEqual({ ok: false, error: 'too deep' })
  })

  it('rejects the deep-nesting fixture', () => {
    expect(parseEventBody(fixture('hostile-deep-nesting'))).toEqual({
      ok: false,
      error: 'too deep'
    })
  })

  it('accepts deep-looking text inside a string value', () => {
    const result = parseEventBody(JSON.stringify({ s: '['.repeat(10_000) }))
    expect(result.ok).toBe(true)
  })

  it.each([
    ['invalid JSON', '{not json', 'invalid json'],
    ['empty body', '', 'invalid json'],
    ['array', '[1,2]', 'not an object'],
    ['null', 'null', 'not an object'],
    ['number', '42', 'not an object'],
    ['string', '"hello"', 'not an object']
  ])('rejects %s', (_label, text, error) => {
    expect(parseEventBody(text)).toEqual({ ok: false, error })
  })

  it('returns the parsed object for a realistic payload', () => {
    const result = parseEventBody(fixture('session-start'))
    expect(result.ok && result.value['hook_event_name']).toBe('SessionStart')
  })
})

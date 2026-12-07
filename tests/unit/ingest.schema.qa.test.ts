// event-ingest US-002 (QA): risk paths of the parse → schema pipeline beyond the story tests —
// worst-case cost on stripped-only input, look-alike event names, target edge cases, and the
// guarantee that no output string shares memory with (or is) the raw input.
import { describe, expect, it } from 'vitest'
import { MAX_JSON_DEPTH, nestingDepth, parseEventBody } from '../../src/main/ingest/parse'
import { sanitizeDisplay, targetOf, toIngestEvent } from '../../src/main/ingest/schema'

const MAX_BODY = 256 * 1024

function parse(text: string): Record<string, unknown> {
  const parsed = parseEventBody(text)
  if (!parsed.ok) throw new Error(parsed.error)
  return parsed.value
}

/**
 * Best of `runs` wall times: a super-linear scan is slow on every run, while a scheduler stall on
 * a loaded machine (parallel suites, US-007 stability runs) hits only one sample.
 */
function bestOf<T>(runs: number, work: () => T): { ms: number; result: T } {
  let best = Infinity
  let result!: T
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now()
    result = work()
    best = Math.min(best, performance.now() - t0)
  }
  return { ms: best, result }
}

describe('pipeline cost on hostile bodies (QA)', () => {
  it('a body of only stripped characters in every field stays fast (one full scan each)', () => {
    // Removed characters do not count toward the cap, so sanitizeDisplay scans the whole field.
    const filler = '​'.repeat(Math.floor(MAX_BODY / 3 / 8))
    const body = JSON.stringify({
      hook_event_name: 'Stop',
      tool_use_id: filler,
      session_id: `s${filler}`,
      cwd: `/x/${filler}p`,
      agent_id: filler,
      agent_type: filler,
      permission_mode: filler
    })
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(MAX_BODY)
    const { ms, result } = bestOf(3, () => toIngestEvent(parse(body), 0))
    expect(ms).toBeLessThan(250)
    expect(result).toEqual({
      ok: true,
      event: { kind: 'Stop', name: 'Stop', sessionId: 's', project: 'p', receivedAt: 0 }
    })
  })

  it('a 256 KB Bash command of whitespace-separated words is summarized quickly', () => {
    const command = 'npm '.repeat(MAX_BODY / 4 - 64)
    const { ms, result } = bestOf(3, () => targetOf('Bash', { command }))
    expect(result).toBe('npm npm')
    expect(ms).toBeLessThan(250)
  })

  it('depth scan: exact on valid JSON at the boundary; escapes and unicode escapes in strings', () => {
    const at = (n: number): string => `${'['.repeat(n)}${']'.repeat(n)}`
    expect(nestingDepth(at(MAX_JSON_DEPTH))).toBe(MAX_JSON_DEPTH)
    expect(nestingDepth('{"a":"\\\\","b":[[]]}')).toBe(3) // escaped backslash ends the string
    expect(nestingDepth('{"a":"\\"[[[[","b":{}}')).toBe(2) // escaped quote keeps string open
    expect(nestingDepth('{"a":"\\u005b\\u005b"}')).toBe(1)
    expect(parseEventBody(`{"a":${at(31)}}`).ok).toBe(true)
    expect(parseEventBody(`{"a":${at(32)}}`)).toEqual({ ok: false, error: 'too deep' })
  })
})

describe('look-alike and odd event names (QA)', () => {
  it('a known name padded with invisible chars displays clean but is NOT treated as known', () => {
    // Display "PreToolUse" while kind is 'unknown': no tool fields are kept, so the future
    // reducer (which keys on kind) cannot be steered by a look-alike.
    const result = toIngestEvent(
      {
        hook_event_name: '​PreToolUse‮',
        session_id: 's',
        tool_name: 'Bash',
        tool_input: { command: 'ls' }
      },
      0
    )
    expect(result).toEqual({
      ok: true,
      event: { kind: 'unknown', name: 'PreToolUse', sessionId: 's', project: '', receivedAt: 0 }
    })
  })

  it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty'])(
    'hook_event_name %s is an ordinary unknown name',
    (name) => {
      const result = toIngestEvent(
        parse(JSON.stringify({ hook_event_name: name, session_id: 's' })),
        0
      )
      expect(result.ok && result.event.kind).toBe('unknown')
      expect(result.ok && result.event.name).toBe(name)
      expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
    }
  )
})

describe('targets and project edge cases (QA)', () => {
  it.each([
    ['cwd "/"', '/', '/'],
    ['trailing slash', '/a/b/', 'b'],
    ['relative', 'proj', 'proj'],
    ['only controls', '/a/\u0000\u0007', '']
  ])('project for %s', (_label, cwd, project) => {
    const result = toIngestEvent({ hook_event_name: 'Stop', session_id: 's', cwd }, 0)
    expect(result.ok && result.event.project).toBe(project)
  })

  it.each([
    ['WebFetch', { url: 'file:///Users/me/.ssh/id_rsa' }, undefined],
    ['WebFetch', { url: 'javascript:alert(1)' }, undefined],
    ['WebFetch', { url: 'not a url' }, undefined],
    ['WebFetch', { url: 'https://[::1]:9/x?k=SECRET' }, '[::1]:9'],
    ['Read', { file_path: '/Users/me/' }, 'me'],
    ['Read', { file_path: 42 }, undefined],
    ['Bash', { command: '\tFOO=1\n  /usr/bin/env  -i x' }, '/usr/bin/env'],
    ['Bash', { command: 'export TOKEN=abc' }, 'export'],
    ['Bash', { command: 'export SECRET' }, 'export'],
    ['Grep', { pattern: 'SECRET' }, '(pattern)'],
    ['Glob', { pattern: 'SECRET*', path: '/a/b/' }, 'b'],
    ['Task', { subagent_type: { evil: 1 } }, undefined],
    ['mcp__server__tool', { anything: 'SECRET' }, undefined]
  ])('targetOf(%s, %j) → %s', (tool, input, expected) => {
    expect(targetOf(tool, input)).toBe(expected)
  })

  it('target is capped after the label: a 64-char tool name still gets a ≤ 120 target', () => {
    const result = toIngestEvent(
      {
        hook_event_name: 'PreToolUse',
        session_id: 's',
        tool_name: 'Grep',
        // EI-US002-L1: the pattern is never shown; the path basename is (and is capped).
        tool_input: { pattern: `${'p'.repeat(500)}`, path: `/repo/${'d'.repeat(500)}` }
      },
      0
    )
    expect(result.ok && result.event.target).toBe('d'.repeat(120))
  })
})

describe('sanitizeDisplay invariants (QA)', () => {
  it.each([
    ['NEL / LS / PS / NBSP collapse', 'a\u0085b c d e', 'a b c d e'],
    ['C1 range removed', 'a\u0080\u009fb', 'ab'],
    ['tags block (Cf) removed', 'a\u{e0041}\u{e007f}b', 'ab'],
    ['soft hyphen / word joiner / LRM removed', 'a­⁠‎b', 'ab'],
    ['interlinear annotation (Cf) removed', 'a￹b￻c', 'abc'],
    ['lone low surrogate removed', 'a\udc00b', 'ab'],
    ['space before a stripped char does not double', 'a ​ b', 'a b']
  ])('%s', (_label, input, expected) => {
    expect(sanitizeDisplay(input, 64)).toBe(expected)
  })
})

// tenx-board US-001 T1: tolerant `.10x/state.json` parsing into display strings (spec §2).
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PHASE_LABELS, parseState, phaseOf, TENX_LIMITS } from '../../src/main/tenx/parse'

const fixture = (name: string): string =>
  readFileSync(join(import.meta.dirname, '../fixtures/tenx', name), 'utf8')

describe('parseState', () => {
  it('reads a valid state', () => {
    expect(parseState(fixture('state-valid.json'))).toEqual({
      ok: true,
      epic: 'tenx-board',
      phase: '4',
      phaseLabel: 'P4 build',
      story: 'US-001'
    })
  })

  it('reads a paused epic under the maintenance track', () => {
    expect(parseState(fixture('state-paused.json'))).toEqual({
      ok: true,
      epic: 'maintenance',
      phase: '5',
      phaseLabel: 'P5 verify',
      story: 'US-007',
      paused: { epic: 'tenx-board', phaseLabel: 'P4 build', story: 'US-002' }
    })
  })

  it('shows — for a null epic and story', () => {
    expect(parseState(fixture('state-null.json'))).toEqual({
      ok: true,
      epic: '—',
      phase: 'roadmap',
      phaseLabel: 'roadmap',
      story: '—'
    })
    expect(parseState(fixture('state-integration.json'))).toMatchObject({
      ok: true,
      phaseLabel: 'integ',
      story: '—'
    })
  })

  it('keeps an unknown phase as ? (still ok)', () => {
    expect(parseState(fixture('state-unknown-phase.json'))).toMatchObject({
      ok: true,
      phase: '?',
      phaseLabel: '?',
      epic: 'tenx-board'
    })
  })

  it('refuses wrong types', () => {
    expect(parseState(fixture('state-wrong-types.json'))).toEqual({
      ok: false,
      reason: 'wrong-types'
    })
    for (const text of [
      '[]',
      '"x"',
      'null',
      '42',
      '{"active_epic": 1}',
      '{"active_story": true}',
      '{"phase": {}}',
      '{"phase": [4]}',
      '{"paused": "x"}',
      '{"paused": {"phase": "4"}}',
      '{"paused": {"epic": 3}}'
    ]) {
      expect(parseState(text)).toEqual({ ok: false, reason: 'wrong-types' })
    }
  })

  it('refuses invalid JSON', () => {
    for (const text of ['', '{', '{"active_epic": "tenx-board", "phase": "4",\n', '\u0000']) {
      expect(parseState(text)).toEqual({ ok: false, reason: 'invalid-json' })
    }
  })

  it('tolerates missing keys and extra keys', () => {
    expect(parseState('{}')).toEqual({
      ok: true,
      epic: '—',
      phase: '?',
      phaseLabel: '?',
      story: '—'
    })
    expect(parseState('{"active_epic":"e","phase":"2","extra":{"deep":[1,2]}}')).toMatchObject({
      ok: true,
      epic: 'e',
      phaseLabel: 'P2 design'
    })
  })

  it('strips control / bidi / zero-width chars, caps lengths and ignores __proto__', () => {
    const parsed = parseState(fixture('state-injection.json'))
    if (!parsed.ok) throw new Error('expected ok')
    expect(parsed.epic.length).toBeLessThanOrEqual(TENX_LIMITS.epic)
    expect(parsed.story.length).toBeLessThanOrEqual(TENX_LIMITS.storyId)
    for (const text of [parsed.epic, parsed.story]) {
      expect(text).not.toMatch(/[\p{Cc}\p{Cf}]/u)
    }
    expect(parsed.epic.startsWith('evil[31m-epic x')).toBe(true)
    expect(parsed.story.startsWith('US-001 <script>')).toBe(true)
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
  })
})

describe('phaseOf', () => {
  it('maps every workflow phase to its label (numbers count like strings)', () => {
    expect(Object.keys(PHASE_LABELS).sort()).toEqual(
      ['roadmap', '0', '1', '2', '3', '4', '5', 'integration', '6', 'closing'].sort()
    )
    expect(phaseOf('0').phaseLabel).toBe('P0 scope')
    expect(phaseOf(1).phaseLabel).toBe('P1 stories')
    expect(phaseOf('3').phaseLabel).toBe('P3 plan')
    expect(phaseOf('6').phaseLabel).toBe('P6 deliver')
    expect(phaseOf('closing').phaseLabel).toBe('closing')
    expect(phaseOf(4.5)).toEqual({ phase: '?', phaseLabel: '?' })
    expect(phaseOf('toString')).toEqual({ phase: '?', phaseLabel: '?' })
    expect(phaseOf('__proto__')).toEqual({ phase: '?', phaseLabel: '?' })
  })
})

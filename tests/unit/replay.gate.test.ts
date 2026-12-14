// Recorder test overrides are gated like the other E2E switches (replay US-001).
import { describe, expect, it } from 'vitest'
import {
  TEST_RECORD_CAPS_ENV,
  TEST_RECORD_FLUSH_ENV,
  TEST_RECORD_NOW_ENV,
  testRecordOverridesFor
} from '../../src/main/demo/gate'

const ALL = {
  [TEST_RECORD_FLUSH_ENV]: '50',
  [TEST_RECORD_CAPS_ENV]: '4096,8192',
  [TEST_RECORD_NOW_ENV]: '1765000000000'
}

describe('testRecordOverridesFor', () => {
  it('applies only unpackaged with the scene probe', () => {
    expect(testRecordOverridesFor(ALL, true, { scene: true })).toEqual({})
    expect(testRecordOverridesFor(ALL, false, { scene: false })).toEqual({})
    expect(testRecordOverridesFor(ALL, false, { scene: true }, 1_764_000_000_000)).toEqual({
      flushMs: 50,
      dayCapBytes: 4096,
      totalCapBytes: 8192,
      clockOffsetMs: 1_000_000_000
    })
  })

  it('ignores malformed or out-of-range values', () => {
    const bad = (env: Record<string, string>): unknown =>
      testRecordOverridesFor(env, false, { scene: true })
    expect(bad({ [TEST_RECORD_FLUSH_ENV]: '5' })).toEqual({})
    expect(bad({ [TEST_RECORD_FLUSH_ENV]: '99999' })).toEqual({})
    expect(bad({ [TEST_RECORD_FLUSH_ENV]: '1e3' })).toEqual({})
    expect(bad({ [TEST_RECORD_CAPS_ENV]: '100,8192' })).toEqual({})
    expect(bad({ [TEST_RECORD_CAPS_ENV]: '4096' })).toEqual({})
    expect(bad({ [TEST_RECORD_CAPS_ENV]: '99999999,4096' })).toEqual({})
    expect(bad({ [TEST_RECORD_NOW_ENV]: 'tomorrow' })).toEqual({})
    expect(bad({ [TEST_RECORD_NOW_ENV]: '-1765000000000' })).toEqual({})
  })
})

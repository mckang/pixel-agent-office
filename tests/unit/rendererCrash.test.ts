// Renderer crash reload loop guard (maintenance US-001 AC3).
import { describe, expect, it } from 'vitest'
import { CRASH_RELOAD_WINDOW_MS, createCrashGuard } from '../../src/main/rendererCrash'

describe('createCrashGuard', () => {
  it('reloads the first crash and gives up on a second within 10 s', () => {
    let now = 1_000
    const guard = createCrashGuard(CRASH_RELOAD_WINDOW_MS, () => now)
    expect(CRASH_RELOAD_WINDOW_MS).toBe(10_000)
    expect(guard.onCrash()).toBe('reload')
    now += 9_999
    expect(guard.onCrash()).toBe('give-up')
  })

  it('reloads again when crashes are at least 10 s apart', () => {
    let now = 0
    const guard = createCrashGuard(undefined, () => now)
    expect(guard.onCrash()).toBe('reload')
    now += 10_000
    expect(guard.onCrash()).toBe('reload')
    now += 30_000
    expect(guard.onCrash()).toBe('reload')
  })

  it('measures from the previous crash, also after giving up', () => {
    let now = 0
    const guard = createCrashGuard(10_000, () => now)
    guard.onCrash()
    now = 5_000
    expect(guard.onCrash()).toBe('give-up')
    now = 14_000 // 9 s after the last crash
    expect(guard.onCrash()).toBe('give-up')
    now = 30_000
    expect(guard.onCrash()).toBe('reload')
  })
})

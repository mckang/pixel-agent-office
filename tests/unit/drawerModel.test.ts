// office-renderer US-001 AC3: drawer shortcut.
import { describe, expect, it } from 'vitest'
import { drawerKeyAction } from '../../src/renderer/ui/drawerModel'

const key = (
  extra: Partial<Parameters<typeof drawerKeyAction>[0]>
): Parameters<typeof drawerKeyAction>[0] => ({
  key: '',
  code: '',
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...extra
})

describe('drawerKeyAction', () => {
  it('toggles on Cmd+\\ and Ctrl+\\, by key or by physical key', () => {
    expect(drawerKeyAction(key({ key: '\\', code: 'Backslash', metaKey: true }))).toBe('toggle')
    expect(drawerKeyAction(key({ key: '\\', code: 'Backslash', ctrlKey: true }))).toBe('toggle')
    // Korean layout: the key prints ₩ but is still the Backslash key.
    expect(drawerKeyAction(key({ key: '₩', code: 'Backslash', metaKey: true }))).toBe('toggle')
  })

  it('ignores a plain backslash and other modifier combinations', () => {
    expect(drawerKeyAction(key({ key: '\\', code: 'Backslash' }))).toBeUndefined()
    expect(
      drawerKeyAction(key({ key: '|', code: 'Backslash', metaKey: true, shiftKey: true }))
    ).toBeUndefined()
    expect(
      drawerKeyAction(key({ key: '\\', code: 'Backslash', metaKey: true, altKey: true }))
    ).toBeUndefined()
    expect(drawerKeyAction(key({ key: 'b', code: 'KeyB', metaKey: true }))).toBeUndefined()
  })

  it('closes on Escape (without modifiers)', () => {
    expect(drawerKeyAction(key({ key: 'Escape', code: 'Escape' }))).toBe('close')
    expect(drawerKeyAction(key({ key: 'Escape', code: 'Escape', metaKey: true }))).toBeUndefined()
  })
})

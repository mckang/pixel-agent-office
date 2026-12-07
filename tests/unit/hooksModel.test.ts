import { describe, expect, it } from 'vitest'
import {
  appliedMessage,
  canRequest,
  describeChange,
  describeHooksState,
  planSummary
} from '../../src/renderer/ui/hooksModel'
import type { HooksPlan, HooksStatus } from '../../src/shared/types'

const base: HooksStatus = { state: 'not-installed', settingsPath: '/s.json' }
const plan: HooksPlan = {
  id: 'x',
  action: 'install',
  settingsPath: '/s.json',
  changes: [{ event: 'Stop', change: 'add' }],
  command: 'cmd',
  noop: false
}

describe('hooksModel', () => {
  it('labels every state (AC1)', () => {
    expect(describeHooksState(undefined)).toBe('checking…')
    expect(describeHooksState(base)).toBe('Not installed')
    expect(describeHooksState({ ...base, state: 'installed-current' })).toBe('Installed (current)')
    expect(describeHooksState({ ...base, state: 'installed-outdated' })).toBe(
      'Installed (outdated)'
    )
    expect(describeHooksState({ ...base, state: 'error', message: 'bad json' })).toBe(
      'Error: bad json'
    )
  })

  it('enables buttons by state', () => {
    expect(canRequest(undefined, 'install')).toBe(false)
    expect(canRequest(base, 'install')).toBe(true)
    expect(canRequest(base, 'uninstall')).toBe(false)
    expect(canRequest({ ...base, installBlocked: 'no socket' }, 'install')).toBe(false)
    expect(canRequest({ ...base, state: 'installed-outdated' }, 'uninstall')).toBe(true)
    expect(canRequest({ ...base, state: 'error' }, 'install')).toBe(false)
    expect(canRequest({ ...base, state: 'error' }, 'uninstall')).toBe(false)
  })

  it('describes the preview', () => {
    expect(describeChange({ event: 'Stop', change: 'remove' })).toBe('remove Stop')
    expect(planSummary(plan)).toContain('1 event(s) in /s.json')
    expect(planSummary({ ...plan, noop: true })).toContain('already installed')
    expect(planSummary({ ...plan, action: 'uninstall', noop: true })).toContain(
      'nothing will change'
    )
  })

  it('the result message shows the backup and where backups are kept (EI-US004-L1)', () => {
    expect(appliedMessage('install', undefined)).toBe('Hooks installed. Backup: none (new file)')
    expect(appliedMessage('uninstall', '/home/u/.claude/settings.json.pixel-office-backup-x')).toBe(
      'Hooks uninstalled. Backup: /home/u/.claude/settings.json.pixel-office-backup-x (the newest 3 backups are kept in /home/u/.claude)'
    )
  })
})

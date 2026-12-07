// QA (maintenance US-004 / GL-SRE-4): fail-closed edge for an object whose `hideTargets` value is
// invalid. QA finding m1 (security MT-US004-L1), fixed in fix round 1: Hide targets on for the run.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createPrefsStore, PREFS_FILE_NAME } from '../../src/main/prefs'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'pixel-prefs-qa-'))
  dirs.push(dir)
  return dir
}

describe('QA US-004: invalid hideTargets value', () => {
  it('an invalid hideTargets value ("yes") turns Hide targets on', () => {
    const dir = tempDir()
    writeFileSync(join(dir, PREFS_FILE_NAME), JSON.stringify({ hideTargets: 'yes' }))
    expect(createPrefsStore({ dir }).get().hideTargets).toBe(true)
  })

  it('m1: a present but invalid hideTargets value fails closed (Hide targets on)', () => {
    const dir = tempDir()
    writeFileSync(join(dir, PREFS_FILE_NAME), JSON.stringify({ hideTargets: 'true' }))
    expect(createPrefsStore({ dir }).get().hideTargets).toBe(true)
  })
})

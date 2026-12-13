// QA (command-center US-002): the PREFS_MAX_BYTES bound holds for every escaping JSON can do to
// a valid stored path. `"` / `\` double; a lone surrogate (3 UTF-8 bytes by Buffer.byteLength)
// becomes a 6-char `\udXXX` escape, also ≤ 2× its byte budget. Full trusted + remembered lists
// of such paths must still load after a restart (a refused file would turn Hide targets on).
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createPrefsStore,
  PREFS_FILE_NAME,
  PREFS_MAX_BYTES,
  REMEMBERED_FOLDERS_MAX,
  TRUSTED_FOLDERS_MAX,
  TRUSTED_PATH_MAX_CHARS
} from '../../src/main/prefs'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const max = Number.MAX_SAFE_INTEGER
const fillers: Record<string, (tag: string) => string> = {
  quote: (tag) => tag.padEnd(TRUSTED_PATH_MAX_CHARS, '"'),
  backslash: (tag) => tag.padEnd(TRUSTED_PATH_MAX_CHARS, '\\'),
  // Lone high surrogates: 3 bytes each by Buffer.byteLength, `\ud800` (6) in JSON.
  surrogate: (tag) => tag + '\uD800'.repeat(Math.floor((TRUSTED_PATH_MAX_CHARS - tag.length) / 3)),
  // Mixed: 2-byte, 3-byte and 4-byte UTF-8 characters plus quotes.
  mixed: (tag) => {
    let out = tag
    const parts = ['é', '"', '漢', '😀', '\\']
    let i = 0
    while (Buffer.byteLength(out + parts[i % parts.length]!) <= TRUSTED_PATH_MAX_CHARS)
      out += parts[i++ % parts.length]!
    return out
  }
}

describe('QA: worst-case escaped paths still fit and reload', () => {
  for (const [kind, fill] of Object.entries(fillers)) {
    it(`${kind}: ${TRUSTED_FOLDERS_MAX} trusted + ${REMEMBERED_FOLDERS_MAX} remembered`, () => {
      const dir = mkdtempSync(join(tmpdir(), 'pixel-prefs-qa-'))
      dirs.push(dir)
      const store = createPrefsStore({ dir })
      const entry = (tag: string): { path: string; dev: number; ino: number } => ({
        path: fill(`/${tag}`),
        dev: max,
        ino: max
      })
      store.set(
        'commandTrusted',
        Array.from({ length: TRUSTED_FOLDERS_MAX }, (_, i) => entry(`t${i}`))
      )
      store.set(
        'commandProjects',
        Array.from({ length: REMEMBERED_FOLDERS_MAX }, (_, i) => entry(`r${i}`))
      )
      store.set('bounds', { x: -99_999, y: -99_999, width: 99_999, height: 99_999 })
      store.set('normalBounds', { x: -99_999, y: -99_999, width: 99_999, height: 99_999 })
      const bytes = readFileSync(join(dir, PREFS_FILE_NAME)).length
      expect(bytes).toBeLessThanOrEqual(PREFS_MAX_BYTES)
      const reloaded = createPrefsStore({ dir }).get()
      expect(reloaded.commandTrusted).toHaveLength(TRUSTED_FOLDERS_MAX)
      expect(reloaded.commandProjects).toHaveLength(REMEMBERED_FOLDERS_MAX)
      expect(reloaded.hideTargets).toBe(false)
    })
  }
})

// maintenance US-010 (QA-F4): the token mask covers a whole hex run of 64 or more, also when it is
// glued to more hex or to word chars, in both the file logger and the renderer-health path.
// Short hex (hashes, ids) is unchanged; the mask runs before any length cut and stays linear.
import { describe, expect, it } from 'vitest'
import { formatLogLine, LOG_MAX_LINE_BYTES } from '../../src/main/logger'
import { RENDERER_MESSAGE_MAX, sanitizeRendererMessage } from '../../src/main/rendererHealth'

const TOKEN = '0123456789abcdef'.repeat(4)
const longestHexRun = (text: string): number =>
  Math.max(0, ...(text.match(/[0-9a-f]+/gi) ?? []).map((run) => run.length))
const msgOf = (line: string): string => (JSON.parse(line) as { msg: string }).msg

const glued: Array<[string, string]> = [
  ['hex prefix (QA-F4 example)', 'id=' + 'abcdef0123456789abcdef01' + TOKEN],
  ['hex suffix', TOKEN + 'deadbeef'],
  ['hex on both sides', 'ff'.repeat(13) + TOKEN + 'ab'.repeat(11)],
  ['65 hex', TOKEN + 'a'],
  ['127 hex (one char short of two tokens)', TOKEN + TOKEN.slice(1)],
  ['two tokens back to back', TOKEN + TOKEN],
  ['upper case, hex prefix', 'ABC' + TOKEN.toUpperCase()],
  ['mixed case', 'aB' + 'A1b2C3d4'.repeat(8) + 'Ee'],
  ['word chars around', 'x' + TOKEN + 'z'],
  ['underscore and letters around', 'token_' + TOKEN + '_tail'],
  ['inside a path', '/tmp/' + 'cafe' + TOKEN + '.json']
]

describe('US-010 token mask: file logger', () => {
  it.each(glued)('masks the whole run: %s', (_name, text) => {
    const line = formatLogLine('warn', 'test', `value ${text}`, { detail: text })
    expect(longestHexRun(line.replace(/"time":"[^"]*"/, ''))).toBeLessThan(16)
    expect(line).toContain('[redacted]')
  })

  it('leaves short hex unchanged (sha-1, sha-256 prefix, 63 hex, ids)', () => {
    const sha1 = 'da39a3ee5e6b4b0d3255bfef95601890afd80709'
    const hex63 = TOKEN.slice(1)
    const line = formatLogLine('info', 'test', `hash ${sha1} run ${hex63} id 1a2b`)
    expect(msgOf(line)).toBe(`hash ${sha1} run ${hex63} id 1a2b`)
  })

  it('masks before the line cut: a long hex run at the head cut leaves no partial run', () => {
    const run = 'a'.repeat(LOG_MAX_LINE_BYTES) // one run far longer than the line limit
    const line = formatLogLine('warn', 'test', `x ${run} ${'y'.repeat(LOG_MAX_LINE_BYTES)}`)
    expect(longestHexRun(line.replace(/"time":"[^"]*"/, ''))).toBeLessThan(16)
  })

  it('stays linear on adversarial input (many 63-hex runs, one huge run)', () => {
    const near = (TOKEN.slice(1) + 'g').repeat(16_000) // ~1 MB, never 64 in a row
    const huge = 'f'.repeat(1_000_000)
    const start = performance.now()
    const a = formatLogLine('info', 'test', near)
    const b = formatLogLine('info', 'test', huge)
    expect(performance.now() - start).toBeLessThan(1000)
    expect(longestHexRun(b.replace(/"time":"[^"]*"/, ''))).toBeLessThan(16)
    expect(a).toContain('line truncated') // unmasked, only cut: nothing token-shaped in it
  })
})

describe('US-010 token mask: renderer-health path', () => {
  it.each(glued)('masks the whole run: %s', (_name, text) => {
    const out = sanitizeRendererMessage(`err ${text}`)
    expect(longestHexRun(out)).toBeLessThan(16)
    expect(out).toContain('[redacted]')
  })

  it('masks a run longer than the output cap before the cut', () => {
    const out = sanitizeRendererMessage('e ' + 'b'.repeat(RENDERER_MESSAGE_MAX * 2) + ' end')
    expect(out).toBe('e [redacted] end')
  })

  it('leaves short hex unchanged', () => {
    const sha1 = 'da39a3ee5e6b4b0d3255bfef95601890afd80709'
    expect(sanitizeRendererMessage(`hash ${sha1} id 1a2b`)).toBe(`hash ${sha1} id 1a2b`)
    expect(sanitizeRendererMessage(`run ${TOKEN.slice(1)}`)).toBe(`run ${TOKEN.slice(1)}`)
  })
})

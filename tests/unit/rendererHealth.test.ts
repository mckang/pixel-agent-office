// maintenance US-002 AC1/AC4: renderer console-error forwarding (sanitizer, rate limit) and
// did-fail-load filtering.
import { describe, expect, it } from 'vitest'
import type { Logger, LogMeta } from '../../src/main/logger'
import {
  createConsoleErrorForwarder,
  ERR_ABORTED,
  loadFailure,
  loadFailureUrl,
  RENDERER_ERROR_LIMIT,
  RENDERER_MESSAGE_MAX,
  sanitizeRendererMessage
} from '../../src/main/rendererHealth'

interface Line {
  level: string
  message: string
  meta?: LogMeta
}

function captureLogger(): { logger: Logger; lines: Line[] } {
  const lines: Line[] = []
  const at =
    (level: string) =>
    (message: string, meta?: LogMeta): void =>
      void lines.push({ level, message, meta })
  return {
    lines,
    logger: { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') }
  }
}

const HEX64 = 'ab'.repeat(32)

describe('sanitizeRendererMessage', () => {
  it('masks the hex run cut by the scan window, only when the window cut the first line', () => {
    const head = 'cafe0123'
    // Collapsing padding brings the cut-off head of a token into the output: masked.
    expect(sanitizeRendererMessage(`id ${' '.repeat(990)}${head}${'9'.repeat(100)}`)).toBe(
      'id [redacted]'
    )
    // Not cut (the whole line fits, or a line break ends it inside the window): kept.
    expect(sanitizeRendererMessage(`id ${head}`)).toBe(`id ${head}`)
    expect(sanitizeRendererMessage(`id ${head}\n${'x'.repeat(2000)}`)).toBe(`id ${head}`)
  })

  it('keeps a plain message', () => {
    expect(sanitizeRendererMessage('[pixel-office] getState failed Error: x')).toBe(
      '[pixel-office] getState failed Error: x'
    )
  })

  it('keeps only the first line (drops a stack)', () => {
    const text = 'Uncaught TypeError: boom\n    at draw (app://pixel-office/assets/index.js:1:2)'
    expect(sanitizeRendererMessage(text)).toBe('Uncaught TypeError: boom')
    expect(sanitizeRendererMessage('a\r\nb')).toBe('a')
    expect(sanitizeRendererMessage('a\u2028b')).toBe('a')
  })

  it('strips control, bidi and zero-width characters and collapses whitespace', () => {
    expect(sanitizeRendererMessage('a\u0000b\u001bc\u007fd\u009be')).toBe('abcde')
    expect(sanitizeRendererMessage('evil\u202egnp.exe\u2066x\u2069')).toBe('evilgnp.exex')
    expect(sanitizeRendererMessage('zero\u200bwidth\ufeff')).toBe('zerowidth')
    expect(sanitizeRendererMessage('  tab\t\tsep  ')).toBe('tab sep')
  })

  it(`caps at ${RENDERER_MESSAGE_MAX} characters without splitting a surrogate pair`, () => {
    expect(sanitizeRendererMessage('x'.repeat(5000))).toHaveLength(RENDERER_MESSAGE_MAX)
    const emoji = sanitizeRendererMessage('x' + '\u{1F600}'.repeat(150))
    expect(emoji.length).toBeLessThanOrEqual(RENDERER_MESSAGE_MAX)
    expect(emoji).not.toMatch(/[\ud800-\udbff]$/)
  })

  it('masks 64-hex runs, also when the cap would cut through them or zero-widths split them', () => {
    expect(sanitizeRendererMessage(`token ${HEX64} end`)).toBe('token [redacted] end')
    expect(sanitizeRendererMessage(`${'y'.repeat(180)}${HEX64}`)).toBe(
      `${'y'.repeat(180)}[redacted]`
    )
    const split = `${HEX64.slice(0, 30)}\u200b${HEX64.slice(30)}`
    expect(sanitizeRendererMessage(split)).toBe('[redacted]')
  })

  it('returns an empty string for non-strings', () => {
    expect(sanitizeRendererMessage(undefined)).toBe('')
    expect(sanitizeRendererMessage({ body: 'secret' })).toBe('')
  })
})

describe('createConsoleErrorForwarder', () => {
  it('forwards error level only, at warn, sanitized', () => {
    const { logger, lines } = captureLogger()
    const forwarder = createConsoleErrorForwarder(logger)
    for (const level of ['debug', 'info', 'warning', 0, 3, undefined]) {
      forwarder.onConsoleMessage(level, 'ignored')
    }
    forwarder.onConsoleMessage('error', `boom ${HEX64}\nstack`)
    expect(lines).toEqual([
      { level: 'warn', message: 'renderer console error', meta: { message: 'boom [redacted]' } }
    ])
  })

  it(`forwards ${RENDERER_ERROR_LIMIT} per run, then counts; flush writes one suppressed line`, () => {
    const { logger, lines } = captureLogger()
    const forwarder = createConsoleErrorForwarder(logger)
    for (let i = 0; i < RENDERER_ERROR_LIMIT + 7; i++) forwarder.onConsoleMessage('error', `e${i}`)
    expect(lines).toHaveLength(RENDERER_ERROR_LIMIT)
    expect(lines.at(-1)?.meta).toEqual({ message: `e${RENDERER_ERROR_LIMIT - 1}` })
    expect(forwarder.suppressed()).toBe(7)
    forwarder.flush()
    forwarder.flush()
    expect(lines).toHaveLength(RENDERER_ERROR_LIMIT + 1)
    expect(lines.at(-1)).toEqual({
      level: 'warn',
      message: 'renderer console errors suppressed',
      meta: { count: 7 }
    })
  })

  it('flush writes nothing when nothing was suppressed', () => {
    const { logger, lines } = captureLogger()
    const forwarder = createConsoleErrorForwarder(logger, 2)
    forwarder.onConsoleMessage('error', 'one')
    forwarder.flush()
    expect(lines).toHaveLength(1)
  })
})

describe('loadFailure', () => {
  it('reports main-frame failures with code and an app:// path', () => {
    expect(loadFailure(-6, 'app://pixel-office/index.html?x=1#y', true)).toEqual({
      code: -6,
      url: 'app://pixel-office/index.html'
    })
  })

  it('ignores aborted navigations and sub-frames', () => {
    expect(loadFailure(ERR_ABORTED, 'app://pixel-office/index.html', true)).toBeUndefined()
    expect(loadFailure(-6, 'app://pixel-office/index.html', false)).toBeUndefined()
  })

  it('never logs a non-app URL as-is', () => {
    expect(loadFailureUrl('http://localhost:5173/?token=abc')).toBe('(not app://)')
    expect(loadFailureUrl('file:///Users/me/secret')).toBe('(not app://)')
    expect(loadFailureUrl('app://evil/index.html')).toBe('(not app://)')
    expect(loadFailureUrl('not a url')).toBe('(not app://)')
    expect(loadFailureUrl(`app://pixel-office/${'a'.repeat(500)}`)).toHaveLength(
      'app://pixel-office'.length + 200
    )
  })
})

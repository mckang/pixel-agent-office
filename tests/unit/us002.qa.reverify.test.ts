// QA re-verify (maintenance US-002, fix round 1): bypass attempts against the QA-F1/F2/F3 fixes.
// Written independently of the SDE tests.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { APP_INDEX_URL, createAppProtocolHandler } from '../../src/main/appProtocol'
import type { Logger, LogMeta } from '../../src/main/logger'
import { sanitizeRendererMessage } from '../../src/main/rendererHealth'
import {
  createLoop,
  FRAME_ERROR_UNREADABLE,
  FRAME_FAILED_MESSAGE,
  type LoopHost
} from '../../src/renderer/engine/loop'

const HEX64 = '0123456789abcdef'.repeat(4)
const longestHexRun = (text: string): number =>
  Math.max(0, ...(text.match(/[0-9a-f]+/gi) ?? []).map((run) => run.length))

describe('QA-F1 re-verify: no partial token across the 1000-char scan cut', () => {
  // Every cut position inside the token (k = token chars inside the window), for each padding.
  const paddings: Array<[string, string]> = [
    ['spaces', ' '],
    ['tabs', '\t'],
    ['NBSP', ' '],
    ['zero-width space', '​'],
    ['zero-width joiner', '⁠'],
    ['bidi override', '‮'],
    ['NUL', '\u0000'],
    ['combining mark', '́']
  ]
  it.each(paddings)('padding of %s: no hex run >= 16 for any cut position', (_label, pad) => {
    for (let k = 1; k <= 64; k++) {
      const text = 'x' + pad.repeat(999 - k) + HEX64 + 'tail'
      expect(text.length).toBeGreaterThan(1000)
      const out = sanitizeRendererMessage(text)
      expect(longestHexRun(out), `k=${k}`).toBeLessThan(16)
    }
  })

  it('mixed-case and upper-case tokens straddling the cut are masked', () => {
    const mixed = '0123456789AbCdEf'.repeat(4)
    for (const token of [mixed, HEX64.toUpperCase()]) {
      for (const k of [1, 20, 49, 63]) {
        const out = sanitizeRendererMessage('x' + ' '.repeat(999 - k) + token)
        expect(longestHexRun(out), `k=${k}`).toBeLessThan(16)
      }
    }
  })

  it('a surrogate pair split at the cut (lone high surrogate at the end) does not unmask', () => {
    // Window: x, spaces, 40 hex, then the high half of an emoji as char 1000.
    const head = 'x' + ' '.repeat(1000 - 1 - 40 - 1) + HEX64.slice(0, 40)
    const text = head + '😀' + HEX64.slice(40)
    expect(text.slice(0, 1000).endsWith('\ud83d')).toBe(true)
    expect(longestHexRun(sanitizeRendererMessage(text))).toBeLessThan(16)
    // Emoji padding (pairs) before the token, cut inside the token.
    const emoji = 'x' + '😀'.repeat(480) + HEX64
    expect(longestHexRun(sanitizeRendererMessage(emoji))).toBeLessThan(16)
  })

  it('trailing whitespace after the hex run inside the window still masks the run', () => {
    const text = 'x' + ' '.repeat(900) + HEX64.slice(0, 49) + ' '.repeat(50) + 'more'
    expect(longestHexRun(sanitizeRendererMessage(text))).toBeLessThan(16)
  })

  // QA-F4 (MINOR, pre-existing, same regex as src/main/logger.ts): a hex prefix glued to a token
  // shifted the 64-hex window, so the token's last k chars stayed visible. Fixed in US-010 (the
  // whole run of 64+ hex is masked).
  it('QA-F4: a token preceded by hex characters is not partially leaked', () => {
    const out = sanitizeRendererMessage('id=' + 'abcdef0123456789abcdef01' + HEX64)
    expect(longestHexRun(out)).toBeLessThan(16)
  })

  it('no masking when the message fits (no cut) or the line ends in the window', () => {
    expect(sanitizeRendererMessage('build abc123')).toBe('build abc123')
    expect(sanitizeRendererMessage('build abc123\n' + 'y'.repeat(2000))).toBe('build abc123')
  })
})

describe('QA-F3 re-verify: the loop keeps scheduling after unreadable thrown values', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>
  afterEach(() => errorSpy?.mockRestore())

  class Host implements LoopHost {
    time = 0
    private id = 1
    frames = new Map<number, () => void>()
    timers = new Map<number, { cb: () => void; at: number }>()
    now = (): number => this.time
    requestFrame = (cb: () => void): number => (this.frames.set(this.id, cb), this.id++)
    cancelFrame = (id: number): void => void this.frames.delete(id)
    setTimer = (cb: () => void, ms: number): number => (
      this.timers.set(this.id, { cb, at: this.time + ms }),
      this.id++
    )
    clearTimer = (id: number): void => void this.timers.delete(id)
    vsync(): void {
      this.time += 17
      for (const [id, t] of [...this.timers]) {
        if (t.at <= this.time) {
          this.timers.delete(id)
          t.cb()
        }
      }
      const pending = [...this.frames]
      this.frames.clear()
      for (const [, cb] of pending) cb()
    }
  }

  const revoked = (): unknown => {
    const { proxy, revoke } = Proxy.revocable(new Error('x'), {})
    revoke()
    return proxy
  }
  const throwingName = (): unknown => {
    const e = new Error('x')
    Object.defineProperty(e, 'name', {
      get() {
        throw new Error('name getter')
      }
    })
    return e
  }
  const symbolMessage = (): unknown => {
    const e = new Error('x')
    Object.defineProperty(e, 'message', { value: Symbol('s') })
    return e
  }
  const trapProto = (): unknown =>
    new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('proto trap')
        }
      }
    )

  it.each([
    ['revoked Proxy', revoked],
    ['throwing name getter', throwingName],
    ['Symbol message', symbolMessage],
    ['getPrototypeOf trap that throws', trapProto]
  ])('%s from draw: logged once as unreadable, walk still finishes', (_label, make) => {
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const host = new Host()
    let position = 0
    let draws = 0
    let failures = 0
    const loop = createLoop(
      {
        step: () => {
          if (position < 30) position++
          return true
        },
        msUntilChange: () => (position < 30 ? 0 : Infinity),
        draw: () => {
          draws++
          // Throw on every third draw, many times.
          if (draws % 3 === 0) {
            failures++
            throw make()
          }
        }
      },
      host
    )
    loop.start()
    for (let i = 0; i < 200 && position < 30; i++) {
      expect(() => host.vsync()).not.toThrow()
    }
    expect(position).toBe(30)
    expect(failures).toBeGreaterThan(3)
    const calls = errorSpy.mock.calls.filter((c: unknown[]) => c[0] === FRAME_FAILED_MESSAGE)
    expect(calls).toEqual([[FRAME_FAILED_MESSAGE, FRAME_ERROR_UNREADABLE]])
    // Still responsive afterwards.
    loop.markDirty()
    expect(() => host.vsync()).not.toThrow()
  })

  it('an unreadable value from step keeps the loop scheduled', () => {
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const host = new Host()
    let steps = 0
    const loop = createLoop(
      {
        step: () => {
          steps++
          if (steps === 2) throw revoked()
          return true
        },
        msUntilChange: () => (steps < 10 ? 0 : Infinity),
        draw: () => undefined
      },
      host
    )
    loop.start()
    for (let i = 0; i < 50 && steps < 10; i++) expect(() => host.vsync()).not.toThrow()
    expect(steps).toBeGreaterThanOrEqual(10)
  })
})

interface Captured {
  logger: Logger
  warnings: LogMeta[]
}
const capture = (): Captured => {
  const warnings: LogMeta[] = []
  const noop = (): void => undefined
  return {
    warnings,
    logger: { debug: noop, info: noop, error: noop, warn: (_m, meta) => void warnings.push(meta!) }
  }
}

describe('QA-F2 re-verify: Response.error() only for GET/HEAD of app://pixel-office/index.html', () => {
  let dir: string
  let broken: (r: Request) => Promise<Response>
  let healthyDir: string
  let healthy: (r: Request) => Promise<Response>

  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'pixel-qa-reverify-')))
    broken = createAppProtocolHandler({ root: join(dir, 'renderer'), logger: capture().logger })
    healthyDir = realpathSync(mkdtempSync(join(tmpdir(), 'pixel-qa-reverify-ok-')))
    mkdirSync(join(healthyDir, 'renderer', 'index.html', 'x'), { recursive: true })
    writeFileSync(join(healthyDir, 'renderer', 'a.js'), '1')
    healthy = createAppProtocolHandler({
      root: join(healthyDir, 'renderer'),
      logger: capture().logger
    })
  })
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true })
    rmSync(healthyDir, { recursive: true, force: true })
  })

  it.each([
    ['GET', APP_INDEX_URL],
    ['HEAD', APP_INDEX_URL],
    ['GET', `${APP_INDEX_URL}?a=1#h`]
  ])('%s %s on a broken install is a network error', async (method, url) => {
    const response = await broken(new Request(url, { method }))
    expect(response.type).toBe('error')
  })

  it.each(['POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'])(
    '%s of the document stays a bodiless 405',
    async (method) => {
      const response = await broken(new Request(APP_INDEX_URL, { method }))
      expect(response.type).not.toBe('error')
      expect(response.status).toBe(405)
      expect(await response.text()).toBe('')
    }
  )

  it.each([
    'app://pixel-office/assets/index-1.js',
    'app://pixel-office/Index.html',
    'app://pixel-office/index.html/',
    'app://pixel-office//index.html',
    'app://pixel-office/sub/index.html',
    'app://pixel-office/index.htm',
    'app://evil/index.html',
    'app://pixel-office.evil/index.html'
  ])('%s on a broken install stays a bodiless 404 with nosniff', async (url) => {
    const response = await broken(new Request(url))
    expect(response.type).not.toBe('error')
    expect(response.status).toBe(404)
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await response.text()).toBe('')
  })

  it('index.html that is a directory (not a file) is a network error; a sub-resource is served', async () => {
    expect((await healthy(new Request(APP_INDEX_URL))).type).toBe('error')
    const asset = await healthy(new Request('app://pixel-office/a.js'))
    expect(asset.status).toBe(200)
  })
})

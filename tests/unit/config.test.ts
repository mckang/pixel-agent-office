import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  alreadyRunningMessage,
  DEFAULT_PORT,
  DEV_USER_DATA_NAME,
  LOGS_DIR_NAME,
  resolveLogsDir,
  resolvePort,
  resolveUserDataDir
} from '../../src/main/config'

// Injected stand-in for Electron's appData dir; never the real ~/Library/Application Support.
const fakeAppData = '/nonexistent/pixel-office-test/AppData'

describe('resolveUserDataDir', () => {
  it('returns undefined when PIXEL_OFFICE_USER_DATA is unset', () => {
    expect(resolveUserDataDir({})).toBeUndefined()
  })

  it('returns undefined when PIXEL_OFFICE_USER_DATA is blank', () => {
    expect(resolveUserDataDir({ PIXEL_OFFICE_USER_DATA: '' })).toBeUndefined()
    expect(resolveUserDataDir({ PIXEL_OFFICE_USER_DATA: '   ' })).toBeUndefined()
  })

  it('returns an absolute path unchanged', () => {
    expect(resolveUserDataDir({ PIXEL_OFFICE_USER_DATA: '/tmp/pixel-office-test' })).toBe(
      '/tmp/pixel-office-test'
    )
  })

  it('trims surrounding whitespace', () => {
    expect(resolveUserDataDir({ PIXEL_OFFICE_USER_DATA: '  /tmp/pixel  ' })).toBe('/tmp/pixel')
  })

  it('resolves a relative path against the current working directory', () => {
    expect(resolveUserDataDir({ PIXEL_OFFICE_USER_DATA: 'tmp/data' })).toBe(resolve('tmp/data'))
  })

  it('ignores unrelated variables', () => {
    expect(resolveUserDataDir({ HOME: '/Users/someone' })).toBeUndefined()
  })
})

describe('resolveUserDataDir with app info (dev isolation)', () => {
  const dev = { isPackaged: false, appDataDir: fakeAppData }
  const packaged = { isPackaged: true, appDataDir: fakeAppData }

  it('gives an unpackaged run its own "Pixel Office (dev)" dir next to the default', () => {
    expect(DEV_USER_DATA_NAME).toBe('Pixel Office (dev)')
    expect(resolveUserDataDir({}, dev)).toBe(join(fakeAppData, 'Pixel Office (dev)'))
  })

  it('keeps the Electron default (undefined) for a packaged run', () => {
    expect(resolveUserDataDir({}, packaged)).toBeUndefined()
  })

  it('treats a blank PIXEL_OFFICE_USER_DATA as unset', () => {
    expect(resolveUserDataDir({ PIXEL_OFFICE_USER_DATA: '  ' }, dev)).toBe(
      join(fakeAppData, DEV_USER_DATA_NAME)
    )
    expect(resolveUserDataDir({ PIXEL_OFFICE_USER_DATA: '' }, packaged)).toBeUndefined()
  })

  it('lets PIXEL_OFFICE_USER_DATA override both packaged and unpackaged runs', () => {
    const env = { PIXEL_OFFICE_USER_DATA: '/tmp/pixel-office-test' }
    expect(resolveUserDataDir(env, dev)).toBe('/tmp/pixel-office-test')
    expect(resolveUserDataDir(env, packaged)).toBe('/tmp/pixel-office-test')
    expect(resolveUserDataDir({ PIXEL_OFFICE_USER_DATA: 'rel/dir' }, dev)).toBe(resolve('rel/dir'))
  })
})

describe('alreadyRunningMessage', () => {
  it('names the userData dir and says the existing window is focused', () => {
    expect(alreadyRunningMessage('/x/Pixel Office (dev)')).toBe(
      'Pixel Office is already running (userData: /x/Pixel Office (dev)) — focusing the existing window'
    )
  })
})

describe('resolvePort', () => {
  it('defaults to 47821 when PIXEL_OFFICE_PORT is unset or blank', () => {
    expect(DEFAULT_PORT).toBe(47821)
    expect(resolvePort({})).toEqual({ port: 47821 })
    expect(resolvePort({ PIXEL_OFFICE_PORT: '' })).toEqual({ port: 47821 })
    expect(resolvePort({ PIXEL_OFFICE_PORT: '  ' })).toEqual({ port: 47821 })
  })

  it('uses a valid port', () => {
    expect(resolvePort({ PIXEL_OFFICE_PORT: '50000' })).toEqual({ port: 50000 })
    expect(resolvePort({ PIXEL_OFFICE_PORT: ' 50000 ' })).toEqual({ port: 50000 })
  })

  it('accepts the range boundaries 1024 and 65535', () => {
    expect(resolvePort({ PIXEL_OFFICE_PORT: '1024' })).toEqual({ port: 1024 })
    expect(resolvePort({ PIXEL_OFFICE_PORT: '65535' })).toEqual({ port: 65535 })
  })

  it.each([
    '0',
    '80',
    '1023',
    '65536',
    '99999',
    '-1',
    '50000.5',
    '5e4',
    '0x1F90',
    'abc',
    '50000abc'
  ])('falls back to the default with a warning for %j', (value) => {
    const result = resolvePort({ PIXEL_OFFICE_PORT: value })
    expect(result.port).toBe(DEFAULT_PORT)
    expect(result.warning).toContain('PIXEL_OFFICE_PORT')
    expect(result.warning).toContain(String(DEFAULT_PORT))
  })

  it('does not throw on invalid input', () => {
    expect(() => resolvePort({ PIXEL_OFFICE_PORT: 'nope' })).not.toThrow()
  })
})

describe('resolveLogsDir', () => {
  const realLogs = '/nonexistent/pixel-office-test/Library/Logs/Pixel Office'
  const userDataDir = '/nonexistent/pixel-office-test/ud'
  const defaultLogsDir = (): string => realLogs

  it("uses Electron's logs dir for a packaged run with the default userData", () => {
    expect(resolveLogsDir({}, { isPackaged: true, userDataDir, defaultLogsDir })).toBe(realLogs)
  })

  it('uses <userData>/logs when unpackaged, without asking Electron', () => {
    const never = (): string => {
      throw new Error('must not be called')
    }
    expect(resolveLogsDir({}, { isPackaged: false, userDataDir, defaultLogsDir: never })).toBe(
      join(userDataDir, LOGS_DIR_NAME)
    )
  })

  it('uses <userData>/logs when PIXEL_OFFICE_USER_DATA overrides userData, even packaged', () => {
    expect(
      resolveLogsDir(
        { PIXEL_OFFICE_USER_DATA: userDataDir },
        { isPackaged: true, userDataDir, defaultLogsDir }
      )
    ).toBe(join(userDataDir, 'logs'))
    expect(
      resolveLogsDir(
        { PIXEL_OFFICE_USER_DATA: '  ' },
        { isPackaged: true, userDataDir, defaultLogsDir }
      )
    ).toBe(realLogs)
  })
})

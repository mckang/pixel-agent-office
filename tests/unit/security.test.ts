import { describe, expect, it } from 'vitest'
import { isAllowedNavigation, loopbackDevServerUrl } from '../../src/main/security'

describe('isAllowedNavigation', () => {
  describe('dev server (http origin)', () => {
    const appUrl = 'http://localhost:5173'

    it('allows same-origin URLs', () => {
      expect(isAllowedNavigation('http://localhost:5173/', appUrl)).toBe(true)
      expect(isAllowedNavigation('http://localhost:5173/some/path?x=1#y', appUrl)).toBe(true)
    })

    it('denies other origins', () => {
      expect(isAllowedNavigation('https://example.com/', appUrl)).toBe(false)
      expect(isAllowedNavigation('http://localhost:5174/', appUrl)).toBe(false)
      expect(isAllowedNavigation('https://localhost:5173/', appUrl)).toBe(false)
      expect(isAllowedNavigation('http://127.0.0.1:5173/', appUrl)).toBe(false)
    })

    it('denies file and app URLs', () => {
      expect(isAllowedNavigation('file:///etc/passwd', appUrl)).toBe(false)
      expect(isAllowedNavigation('app://pixel-office/index.html', appUrl)).toBe(false)
    })
  })

  describe('production (app://pixel-office)', () => {
    const appUrl = 'app://pixel-office/index.html'

    it('allows any path on the app origin, with query and hash', () => {
      expect(isAllowedNavigation(appUrl, appUrl)).toBe(true)
      expect(isAllowedNavigation('app://pixel-office/', appUrl)).toBe(true)
      expect(isAllowedNavigation('app://pixel-office/assets/x.js', appUrl)).toBe(true)
      expect(isAllowedNavigation(`${appUrl}?view=debug#section`, appUrl)).toBe(true)
    })

    it('denies other app hosts, ports and credentials', () => {
      expect(isAllowedNavigation('app://evil/index.html', appUrl)).toBe(false)
      expect(isAllowedNavigation('app://pixel-office.evil/index.html', appUrl)).toBe(false)
      expect(isAllowedNavigation('app://pixel-office:8080/index.html', appUrl)).toBe(false)
      expect(isAllowedNavigation('app://user:pw@pixel-office/index.html', appUrl)).toBe(false)
      expect(isAllowedNavigation('app:pixel-office/index.html', appUrl)).toBe(false)
    })

    it('denies file URLs, including the old bundled index.html', () => {
      expect(isAllowedNavigation('file:///etc/passwd', appUrl)).toBe(false)
      expect(
        isAllowedNavigation(
          'file:///Applications/Pixel%20Office.app/Contents/Resources/app.asar/out/renderer/index.html',
          appUrl
        )
      ).toBe(false)
    })

    it('denies web and other schemes', () => {
      expect(isAllowedNavigation('https://pixel-office/index.html', appUrl)).toBe(false)
      expect(isAllowedNavigation('http://localhost:5173/', appUrl)).toBe(false)
      expect(isAllowedNavigation('data:text/html,hi', appUrl)).toBe(false)
      expect(isAllowedNavigation('about:blank', appUrl)).toBe(false)
      expect(isAllowedNavigation('javascript:alert(1)', appUrl)).toBe(false)
    })
  })

  describe('untrusted app URLs fail closed', () => {
    it('trusts nothing when the app URL is a file URL', () => {
      const appUrl = 'file:///Applications/Pixel%20Office.app/out/renderer/index.html'
      expect(isAllowedNavigation(appUrl, appUrl)).toBe(false)
      expect(isAllowedNavigation('file:///etc/passwd', appUrl)).toBe(false)
    })

    it('trusts nothing for opaque-origin app URLs (no "null" === "null" match)', () => {
      expect(isAllowedNavigation('data:text/html,x', 'about:blank')).toBe(false)
      expect(isAllowedNavigation('about:blank', 'data:text/html,x')).toBe(false)
    })

    it('trusts nothing for https app URLs (the dev server is plain http)', () => {
      expect(isAllowedNavigation('https://localhost:5173/', 'https://localhost:5173/')).toBe(false)
    })
  })

  describe('malformed input', () => {
    it('denies a malformed target URL', () => {
      expect(isAllowedNavigation('not a url', 'http://localhost:5173')).toBe(false)
      expect(isAllowedNavigation('', 'http://localhost:5173')).toBe(false)
    })

    it('denies when the app URL is malformed', () => {
      expect(isAllowedNavigation('http://localhost:5173/', '::bad::')).toBe(false)
    })
  })
})

describe('loopbackDevServerUrl', () => {
  it.each([
    ['http://localhost:5173', 'http://localhost:5173/'],
    ['http://127.0.0.1:5173/', 'http://127.0.0.1:5173/'],
    ['http://[::1]:5173', 'http://[::1]:5173/'],
    ['http://LOCALHOST:5173', 'http://localhost:5173/']
  ])('accepts loopback http URL %s', (raw, expected) => {
    expect(loopbackDevServerUrl(raw)).toBe(expected)
  })

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['malformed', 'not a url'],
    ['remote host', 'http://example.com:5173'],
    ['https', 'https://localhost:5173'],
    ['file', 'file:///tmp/index.html'],
    ['credentials', 'http://user:pw@localhost:5173'],
    ['lookalike host', 'http://localhost.example.com:5173'],
    ['other loopback-ish', 'http://0.0.0.0:5173']
  ])('rejects %s', (_label, raw) => {
    expect(loopbackDevServerUrl(raw)).toBeUndefined()
  })
})

// Shared E2E launch helpers: every launched app gets its own temp userData dir and a free port,
// so tests never touch the real profile or the default port 47821.
import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  _electron as electron,
  expect,
  type ElectronApplication,
  type Locator,
  type Page
} from '@playwright/test'
import {
  assertNotRealSettings,
  REAL_SETTINGS_GUARD_ENV,
  SETTINGS_PATH_ENV
} from '../src/main/hooks/installer'
import type { UiPrefs } from '../src/shared/types'

export const projectRoot = resolve(import.meta.dirname, '..')

// Ports handed out by `freePort` (maintenance US-003): each Playwright worker owns its own block
// below the macOS ephemeral range (49152+), so two workers can never pick the same port between
// the probe and the app's listen, and an OS-assigned outgoing port cannot land on it either.
const PORT_BASE = 20_000
const PORT_BLOCK = 1_000
const PORT_BLOCKS = 20
let portCursor = Math.floor(Math.random() * PORT_BLOCK)

function canListen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer()
    probe.once('error', () => resolve(false))
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)))
  })
}

/** A port in this worker's block that was free a moment ago (probed on 127.0.0.1). */
export async function freePort(): Promise<number> {
  const worker = Number(process.env['TEST_PARALLEL_INDEX'] ?? 0) % PORT_BLOCKS
  for (let tries = 0; tries < PORT_BLOCK; tries++) {
    const port = PORT_BASE + worker * PORT_BLOCK + (portCursor++ % PORT_BLOCK)
    if (await canListen(port)) return port
  }
  throw new Error(`no free port in block ${worker}`)
}

export function makeUserDataDir(): string {
  return mkdtempSync(join(tmpdir(), 'pixel-office-e2e-'))
}

/** Claude Code settings path an app launched with `appEnv(userDataDir)` uses (never the real one). */
export function settingsPathOf(userDataDir: string): string {
  return join(userDataDir, 'claude-settings.json')
}

/** Variables from the developer's shell that must never leak into a launched test app. */
const DROPPED_ENV = new Set([
  'ELECTRON_RENDERER_URL',
  'PIXEL_OFFICE_DEMO',
  'PIXEL_OFFICE_SCENE_PROBE'
])

/**
 * process.env (minus a stray dev-server URL or demo switch) plus the app's isolation variables.
 * The Claude Code settings path always points into the temp userData dir, with the app-side
 * guard on, so no E2E run reads or writes the real ~/.claude/settings.json (event-ingest US-004
 * AC6). The scene probe (`pixelOfficeScene` on the office canvas) is on; pass
 * `PIXEL_OFFICE_SCENE_PROBE: ''` to launch without it, `PIXEL_OFFICE_DEMO: '1'` for the demo.
 */
export function appEnv(userDataDir: string, port: number): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !DROPPED_ENV.has(key)) env[key] = value
  }
  env['PIXEL_OFFICE_SCENE_PROBE'] = '1'
  // Day/night lighting pinned to noon (office-life US-005) so pixel checks don't depend on the
  // time of day; a spec (or the caller's environment) may set another time.
  env['PIXEL_OFFICE_LOCAL_TIME'] ??= '720'
  env['PIXEL_OFFICE_USER_DATA'] = userDataDir
  env['PIXEL_OFFICE_PORT'] = String(port)
  env[SETTINGS_PATH_ENV] = settingsPathOf(userDataDir)
  env[REAL_SETTINGS_GUARD_ENV] = '1'
  assertNotRealSettings(env[SETTINGS_PATH_ENV], env)
  return env
}

/**
 * Writes `<userData>/preferences.json` (mode 0600, as the app writes it) before a launch; keys
 * left out keep their defaults.
 */
export function writePrefs(userDataDir: string, prefs: Partial<UiPrefs>): void {
  writeFileSync(join(userDataDir, 'preferences.json'), JSON.stringify(prefs), { mode: 0o600 })
}

/**
 * Preferences for specs that keep idle (resting) characters on screen and assert where they are
 * or that nothing moves: Ambient life off, so they never get up for a break (office-life US-003;
 * breaks start 15–25 s after an agent goes idle). Breaks are covered by office-life-routines.
 */
export const NO_BREAKS: Partial<UiPrefs> = { ambientLife: false }

export interface LaunchedApp {
  app: ElectronApplication
  userDataDir: string
  port: number
  /** Closes the app and removes its userData dir. Safe to call twice. */
  dispose: () => Promise<void>
}

/** Launches the built app (package.json `main`) isolated in a fresh userData dir on a free port. */
export async function launchApp(
  options: {
    userDataDir?: string
    port?: number
    env?: Record<string, string>
    /** Written to preferences.json before the launch (see `writePrefs`). */
    prefs?: Partial<UiPrefs>
  } = {}
): Promise<LaunchedApp> {
  const userDataDir = options.userDataDir ?? makeUserDataDir()
  if (options.prefs) writePrefs(userDataDir, options.prefs)
  const port = options.port ?? (await freePort())
  const app = await electron.launch({
    args: [projectRoot],
    cwd: projectRoot,
    env: { ...appEnv(userDataDir, port), ...options.env }
  })
  let disposed = false
  return {
    app,
    userDataDir,
    port,
    dispose: async () => {
      if (disposed) return
      disposed = true
      await app.close()
      rmSync(userDataDir, { recursive: true, force: true })
    }
  }
}

export function readToken(userDataDir: string): string {
  return readFileSync(join(userDataDir, 'token'), 'utf8').trim()
}

/** `<userData>/pixel.sock`, where the app listens when that path is short enough. */
export function socketPathOf(userDataDir: string): string {
  return join(userDataDir, 'pixel.sock')
}

/** The status line of an app listening on both endpoints. */
export function listeningStatus(port: number, socketPath: string): string {
  return `listening on 127.0.0.1:${port} · socket ${socketPath}`
}

export interface LocalResponse {
  status: number
  text: () => Promise<string>
  json: () => Promise<unknown>
}

/**
 * Minimal `fetch` stand-in on node:http. Node's own fetch always sends `Sec-Fetch-Mode: cors`,
 * which the TCP endpoint rejects like a browser (EPIC-L1); curl and hooks send none, nor does
 * this. Rejects when nothing listens, like fetch.
 */
export function localFetch(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<LocalResponse> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: init.method ?? 'GET', headers: init.headers, agent: false })
    req.on('response', (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({
          status: res.statusCode ?? 0,
          text: async () => text,
          json: async () => JSON.parse(text) as unknown
        })
      })
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end(init.body)
  })
}

/** Session id and project used by `hookEvent`. */
export const E2E_SESSION = 'e2e-session'
export const E2E_PROJECT = 'e2e-project'

/** A minimal valid hook payload (the app rejects events without session_id with 400). */
export function hookEvent(
  name: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return { hook_event_name: name, session_id: E2E_SESSION, cwd: `/tmp/${E2E_PROJECT}`, ...extra }
}

/** `hookEvent` as a JSON string, for curl bodies. */
export function hookBody(name: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify(hookEvent(name, extra))
}

export function postEvent(port: number, token: string, body: unknown): Promise<LocalResponse> {
  return localFetch(`http://127.0.0.1:${port}/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Pixel-Office-Token': token },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  })
}

/** `curl --unix-socket <path> ... http://localhost/events` (the hook transport); returns the HTTP code. */
export function curlSocketPost(socketPath: string, token: string, body: string): Promise<number> {
  return new Promise((resolve, reject) => {
    execFile(
      'curl',
      [
        '-s',
        '-o',
        '/dev/null',
        '-w',
        '%{http_code}',
        '--unix-socket',
        socketPath,
        '-H',
        'Content-Type: application/json',
        '-H',
        `X-Pixel-Office-Token: ${token}`,
        '--data-binary',
        body,
        'http://localhost/events'
      ],
      (error, stdout) => (error ? reject(error) : resolve(Number(stdout)))
    )
  })
}

/**
 * Opens the panel drawer (Sessions, Hooks, Debug log) over the office, if it is closed
 * (office-renderer US-001: the panels live in a drawer that starts closed).
 */
export async function openDrawer(window: Page): Promise<void> {
  const toggle = window.getByRole('button', { name: 'Toggle panels' })
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click()
  await expect(window.getByRole('complementary', { name: 'Panels' })).toBeVisible()
}

/**
 * Clicks an approval card's button once the card is in view and armed (command-center INT-1).
 * A card re-arms whenever its own on-screen rect changes, scrolling included, so Playwright's
 * own scroll-into-view right before a click would land inside the re-arm delay: scroll first,
 * let the scroll event reach the card (two frames), wait until it is armed again, then click.
 */
export async function clickCardButton(card: Locator, name: 'Allow' | 'Deny'): Promise<void> {
  const button = card.getByRole('button', { name, exact: true })
  await button.scrollIntoViewIfNeeded()
  await card
    .page()
    .evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        )
    )
  await expect(card).toHaveAttribute('data-armed', 'true')
  await button.click()
}

/**
 * Waits until no character on the office canvas is walking (office-renderer US-004: newcomers
 * walk in from the door, removed agents walk out, shell / web tools walk to the rack / shelf).
 * Needs the scene probe (`appEnv` turns it on).
 */
export async function waitSettled(window: Page, timeout = 30_000): Promise<void> {
  await expect
    .poll(
      () =>
        window.evaluate(() => {
          const el = document.querySelector('[data-testid="office-canvas"]') as unknown as {
            pixelOfficeScene?: { characters: { key: string; state: string }[] }
          }
          return (el.pixelOfficeScene?.characters ?? [])
            .filter((c) => c.state !== 'seated' && c.state !== 'atPlace')
            .map((c) => `${c.key}:${c.state}`)
        }),
      { timeout, message: 'characters still walking' }
    )
    .toEqual([])
}

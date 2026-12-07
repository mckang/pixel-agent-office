// event-ingest US-004 (QA): the Hooks panel of the BUILT app against temp settings only
// (PIXEL_OFFICE_CLAUDE_SETTINGS + guard, set by appEnv). Covers what the SDE spec does not:
// realistic settings behind a symlink chain (link kept, mode kept, backup mode, byte-identical
// uninstall), the command written to settings.json delivering a real event to the running app
// via `/bin/sh -c`, outdated → replace, read-only refused, socket not listening → install refused
// with an explanation while uninstall still works, a plan id replayed, the file deleted mid-preview.
import { spawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { buildHookCommand, HOOK_EVENTS, HOOK_MARKER } from '../src/main/hooks/command'
import { BACKUP_INFIX } from '../src/main/hooks/installer'
import { SOCKET_NOT_LISTENING_REASON } from '../src/main/hooks/service'
import type { PixelOfficeApi } from '../src/shared/types'
import {
  launchApp,
  type LaunchedApp,
  listeningStatus,
  makeUserDataDir,
  openDrawer,
  readToken,
  settingsPathOf,
  socketPathOf
} from './helpers'

const REALISTIC = JSON.stringify(
  {
    model: 'opus',
    permissions: { allow: ['Bash(npm run test:*)'], deny: ['Read(./.env)'] },
    env: { CLAUDE_CODE_ENABLE_TELEMETRY: '0', GREETING: '안녕 ✨' },
    statusLine: { type: 'command', command: '~/.claude/statusline.sh' },
    hooks: {
      PreToolUse: [
        {
          matcher: 'Bash',
          hooks: [{ type: 'command', command: '~/.claude/guard.sh', timeout: 10 }]
        }
      ],
      Stop: [{ hooks: [{ type: 'command', command: 'afplay Glass.aiff' }] }]
    }
  },
  null,
  4
) // 4-space indent, no final newline

let launched: LaunchedApp | undefined
const cleanup: string[] = []
const blockers: Server[] = []

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
  for (const server of blockers.splice(0)) await new Promise((done) => server.close(done))
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true })
})

type WithApi = { pixelOffice: PixelOfficeApi }

const hooksStatus = (window: Page): Locator => window.getByTestId('hooks-status')
const installButton = (window: Page): Locator =>
  window.getByRole('button', { name: 'Install hooks', exact: true })
const uninstallButton = (window: Page): Locator =>
  window.getByRole('button', { name: 'Uninstall hooks', exact: true })
const backupsIn = (where: string): string[] =>
  readdirSync(where).filter((name) => name.includes(BACKUP_INFIX))

async function launch(userDataDir: string, expectListening = true): Promise<Page> {
  launched = await launchApp({ userDataDir })
  const window = await launched.app.firstWindow()
  if (expectListening)
    await expect(window.getByRole('status')).toHaveText(
      listeningStatus(launched.port, socketPathOf(userDataDir))
    )
  await openDrawer(window)
  return window
}

async function confirm(window: Page, button: 'Install hooks' | 'Uninstall hooks'): Promise<void> {
  await window.getByRole('button', { name: button, exact: true }).click()
  const dialog = window.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect(dialog).toBeHidden()
}

function runHook(command: string, input: string): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', ['-c', command], { stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (c: Buffer) => (out += c.toString()))
    child.stderr.on('data', (c: Buffer) => (out += c.toString()))
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, out }))
    child.stdin.end(input)
  })
}

test('symlinked realistic settings: preview, install, the written command delivers, uninstall restores bytes', async () => {
  const userDataDir = makeUserDataDir()
  const dotfiles = mkdtempSync(join(tmpdir(), 'pixel-office-dotfiles-'))
  cleanup.push(dotfiles)
  const realFile = join(dotfiles, 'settings.json')
  writeFileSync(realFile, REALISTIC)
  chmodSync(realFile, 0o640)
  const link = settingsPathOf(userDataDir)
  symlinkSync(realFile, link)

  const window = await launch(userDataDir)
  const token = readToken(userDataDir)
  await expect(hooksStatus(window)).toHaveText('Not installed')

  await installButton(window).click()
  const dialog = window.getByRole('dialog')
  await expect(dialog).toBeVisible()
  const text = (await dialog.textContent()) ?? ''
  expect(text).not.toContain(token)
  expect(text).toContain(`${HOOK_EVENTS.length} event(s)`)
  expect(await window.content()).not.toContain(token)
  expect(readFileSync(realFile, 'utf8')).toBe(REALISTIC)
  await dialog.getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect(hooksStatus(window)).toHaveText('Installed (current)')
  await expect(window.getByText(/^Hooks installed\. Backup: /)).toBeVisible()

  // Link kept, target replaced with its mode, backup next to the link with the same mode.
  expect(lstatSync(link).isSymbolicLink()).toBe(true)
  expect(readlinkSync(link)).toBe(realFile)
  expect(statSync(realFile).mode & 0o777).toBe(0o640)
  const written = readFileSync(realFile, 'utf8')
  expect(written).not.toContain(token)
  expect(written.startsWith('{\n    "model"')).toBe(true)
  expect(written.endsWith('}')).toBe(true)
  const [backup] = backupsIn(userDataDir)
  expect(readFileSync(join(userDataDir, backup!), 'utf8')).toBe(REALISTIC)
  // Backups are owner-only (0640 & 0600, security EI-US004-L1).
  expect(statSync(join(userDataDir, backup!)).mode & 0o777).toBe(0o600)
  expect(readdirSync(dotfiles)).toEqual(['settings.json'])

  // End to end: the command exactly as written for Stop, run like Claude Code runs it.
  const settings = JSON.parse(written) as {
    hooks: Record<string, { hooks: { command: string; type: string }[] }[]>
  }
  const ours = settings.hooks
    .Stop!.flatMap((g) => g.hooks)
    .find((h) => h.command.endsWith(HOOK_MARKER))!
  const result = await runHook(
    ours.command,
    JSON.stringify({ hook_event_name: 'Stop', session_id: 'qa-us004', cwd: '/tmp/qa-us004' })
  )
  expect(result).toEqual({ code: 0, out: '' })
  await expect(window.locator('.debug-log-row')).toHaveCount(1)
  await expect(window.locator('.debug-log-name').first()).toHaveText('Stop')

  await confirm(window, 'Uninstall hooks')
  await expect(hooksStatus(window)).toHaveText('Not installed')
  expect(lstatSync(link).isSymbolicLink()).toBe(true)
  expect(readFileSync(realFile, 'utf8')).toBe(REALISTIC)
  expect(statSync(realFile).mode & 0o777).toBe(0o640)
  expect(backupsIn(userDataDir)).toHaveLength(2)
})

test('outdated install (other socket path) → preview shows replace → current', async () => {
  const userDataDir = makeUserDataDir()
  const old = buildHookCommand({
    tokenPath: join(userDataDir, 'token'),
    socketPath: '/old/place/pixel.sock'
  })
  const seeded = {
    model: 'opus',
    hooks: { Stop: [{ hooks: [{ type: 'command', command: old, async: true, timeout: 5 }] }] }
  }
  writeFileSync(settingsPathOf(userDataDir), JSON.stringify(seeded, null, 2))
  const window = await launch(userDataDir)
  await expect(hooksStatus(window)).toHaveText('Installed (outdated)')
  await installButton(window).click()
  const dialog = window.getByRole('dialog')
  await expect(dialog.getByText('replace Stop', { exact: true })).toBeVisible()
  await expect(dialog.getByText('add PreToolUse', { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect(hooksStatus(window)).toHaveText('Installed (current)')
  const after = readFileSync(settingsPathOf(userDataDir), 'utf8')
  expect(after).not.toContain('/old/place/')
  expect(after.split(HOOK_MARKER)).toHaveLength(HOOK_EVENTS.length + 1)
})

test('read-only settings → install refused with an explanation, untouched, no backup', async () => {
  const userDataDir = makeUserDataDir()
  const settings = settingsPathOf(userDataDir)
  writeFileSync(settings, REALISTIC)
  chmodSync(settings, 0o444)
  const window = await launch(userDataDir)
  await expect(hooksStatus(window)).toHaveText('Not installed')
  await confirm(window, 'Install hooks')
  await expect(window.getByRole('alert')).toHaveText(/read-only/)
  await expect(hooksStatus(window)).toHaveText('Not installed')
  expect(readFileSync(settings, 'utf8')).toBe(REALISTIC)
  expect(statSync(settings).mode & 0o777).toBe(0o444)
  expect(backupsIn(userDataDir)).toEqual([])
  expect(readdirSync(userDataDir).filter((n) => n.endsWith('.tmp'))).toEqual([])
})

test('socket not listening → install refused with the reason; uninstall still works', async () => {
  const userDataDir = makeUserDataDir()
  const socketPath = socketPathOf(userDataDir)
  const squatter = createServer((connection) => connection.end())
  blockers.push(squatter)
  await new Promise<void>((done) => squatter.listen(socketPath, done))
  const settings = settingsPathOf(userDataDir)
  const ours = buildHookCommand({ tokenPath: join(userDataDir, 'token'), socketPath })
  const seededText = `${JSON.stringify(
    { model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: ours }] }] } },
    null,
    2
  )}\n`
  writeFileSync(settings, seededText)

  const window = await launch(userDataDir, false)
  await expect(window.getByRole('status')).toHaveText(/in use by another process/)
  await expect(hooksStatus(window)).toHaveText('Installed (outdated)')
  await expect(window.getByText(SOCKET_NOT_LISTENING_REASON)).toBeVisible()
  await expect(installButton(window)).toBeDisabled()
  // Even a direct IPC call cannot get an install plan.
  const plan = (await window.evaluate(() =>
    (globalThis as unknown as WithApi).pixelOffice.planHooks('install')
  )) as { ok: boolean; error?: string }
  expect(plan).toEqual({ ok: false, error: SOCKET_NOT_LISTENING_REASON })
  expect(readFileSync(settings, 'utf8')).toBe(seededText)

  await expect(uninstallButton(window)).toBeEnabled()
  await confirm(window, 'Uninstall hooks')
  await expect(hooksStatus(window)).toHaveText('Not installed')
  expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ model: 'opus' })
})

test('IPC: a plan id is single use; the file deleted mid-preview → "settings changed"', async () => {
  const userDataDir = makeUserDataDir()
  const settings = settingsPathOf(userDataDir)
  writeFileSync(settings, REALISTIC)
  const window = await launch(userDataDir)
  await expect(hooksStatus(window)).toHaveText('Not installed')

  const replay = (await window.evaluate(async () => {
    const a = (globalThis as unknown as WithApi).pixelOffice
    const plan = await a.planHooks('install')
    if (!plan.ok) return { plan }
    const first = await a.applyHooks(plan.plan.id)
    const second = await a.applyHooks(plan.plan.id)
    return { first, second }
  })) as { first: { ok: boolean; changed: boolean }; second: { ok: boolean; error: string } }
  expect(replay.first).toMatchObject({ ok: true, changed: true })
  expect(replay.second).toMatchObject({
    ok: false,
    error: 'This preview has expired; open it again.'
  })
  expect(backupsIn(userDataDir)).toHaveLength(1)

  // The panel re-reads status only on mount and on server-status pushes (QA MINOR: stale after
  // an external change), so reload to pick up the install done over IPC above.
  await window.reload()
  await expect(hooksStatus(window)).toHaveText('Installed (current)')
  // A reload starts with the panel drawer closed (office-renderer US-001).
  await openDrawer(window)
  // UI: preview uninstall, delete the file, confirm.
  await uninstallButton(window).click()
  await expect(window.getByRole('dialog')).toBeVisible()
  rmSync(settings)
  await window.getByRole('dialog').getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect(window.getByRole('alert')).toHaveText('settings changed, try again')
  expect(existsSync(settings)).toBe(false)
  expect(dirname(settings)).toBe(userDataDir)
})

test('preview Cancel on uninstall writes nothing', async () => {
  const userDataDir = makeUserDataDir()
  mkdirSync(userDataDir, { recursive: true })
  const settings = settingsPathOf(userDataDir)
  writeFileSync(settings, REALISTIC)
  const window = await launch(userDataDir)
  await confirm(window, 'Install hooks')
  await expect(hooksStatus(window)).toHaveText('Installed (current)')
  const installed = readFileSync(settings, 'utf8')
  const mtime = statSync(settings).mtimeMs
  await uninstallButton(window).click()
  await window.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(window.getByRole('dialog')).toBeHidden()
  expect(readFileSync(settings, 'utf8')).toBe(installed)
  expect(statSync(settings).mtimeMs).toBe(mtime)
  expect(backupsIn(userDataDir)).toHaveLength(1)
  await expect(hooksStatus(window)).toHaveText('Installed (current)')
})

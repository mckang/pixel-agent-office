// event-ingest US-004: Install / Uninstall hooks from the built app against a temp settings file
// (PIXEL_OFFICE_CLAUDE_SETTINGS, set by appEnv; the real ~/.claude/settings.json is never used).
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { HOOK_EVENTS, HOOK_MARKER } from '../src/main/hooks/command'
import { BACKUP_INFIX } from '../src/main/hooks/installer'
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

const ORIGINAL = {
  model: 'opus',
  env: { FOO: 'bar' },
  hooks: {
    PreToolUse: [
      { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo user-pre' }] },
      { hooks: [{ type: 'command', command: 'echo same-shape', timeout: 3 }] }
    ],
    PreCompact: [{ hooks: [{ type: 'command', command: 'echo compact' }] }]
  }
}
const ORIGINAL_TEXT = `${JSON.stringify(ORIGINAL, null, 2)}\n`

let launched: LaunchedApp | undefined

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
})

async function start(settingsText?: string): Promise<{ window: Page; settings: string }> {
  const userDataDir = makeUserDataDir()
  const settings = settingsPathOf(userDataDir)
  if (settingsText !== undefined) writeFileSync(settings, settingsText)
  launched = await launchApp({ userDataDir })
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(userDataDir))
  )
  await openDrawer(window)
  return { window, settings }
}

const hooksStatus = (window: Page): ReturnType<Page['getByTestId']> =>
  window.getByTestId('hooks-status')
const backupsOf = (settings: string): string[] =>
  readdirSync(dirname(settings)).filter((name) => name.includes(BACKUP_INFIX))

async function confirmAction(
  window: Page,
  button: 'Install hooks' | 'Uninstall hooks'
): Promise<void> {
  await window.getByRole('button', { name: button, exact: true }).click()
  const dialog = window.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect(dialog).toBeHidden()
}

test('install → current → idempotent → uninstall restores the original file', async () => {
  const { window, settings } = await start(ORIGINAL_TEXT)
  const token = readToken(launched!.userDataDir)
  await expect(hooksStatus(window)).toHaveText('Not installed')
  await expect(window.getByText(`settings: ${settings}`)).toBeVisible()
  await expect(window.getByRole('button', { name: 'Uninstall hooks', exact: true })).toBeDisabled()

  // Preview: events and the command (token path, never the token); nothing written yet.
  await window.getByRole('button', { name: 'Install hooks', exact: true }).click()
  const dialog = window.getByRole('dialog')
  await expect(dialog).toBeVisible()
  for (const event of HOOK_EVENTS)
    await expect(dialog.getByText(`add ${event}`, { exact: true })).toBeVisible()
  const command = await dialog.locator('.hooks-command').textContent()
  expect(command).toContain(`${launched!.userDataDir}/token`)
  expect(command).toContain(socketPathOf(launched!.userDataDir))
  expect(command).toContain(HOOK_MARKER)
  expect(command).not.toContain(token)
  expect(await window.content()).not.toContain(token)
  expect(readFileSync(settings, 'utf8')).toBe(ORIGINAL_TEXT)

  // Cancel writes nothing.
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog).toBeHidden()
  expect(readFileSync(settings, 'utf8')).toBe(ORIGINAL_TEXT)
  expect(backupsOf(settings)).toEqual([])

  await confirmAction(window, 'Install hooks')
  await expect(hooksStatus(window)).toHaveText('Installed (current)')
  await expect(window.getByText(/^Hooks installed\. Backup: /)).toBeVisible()
  const installed = readFileSync(settings, 'utf8')
  expect(installed).toContain(HOOK_MARKER)
  expect(installed).not.toContain(token)
  const parsed = JSON.parse(installed) as typeof ORIGINAL
  expect(parsed.model).toBe('opus')
  expect(parsed.hooks.PreToolUse.slice(0, 2)).toEqual(ORIGINAL.hooks.PreToolUse)
  expect(backupsOf(settings)).toHaveLength(1)
  expect(readFileSync(`${dirname(settings)}/${backupsOf(settings)[0]}`, 'utf8')).toBe(ORIGINAL_TEXT)

  // Second install: preview says nothing changes; confirm writes nothing (no new backup).
  await window.getByRole('button', { name: 'Install hooks', exact: true }).click()
  await expect(window.getByRole('dialog').getByText(/already installed and current/)).toBeVisible()
  await window.getByRole('dialog').getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect(window.getByText('Nothing to change.')).toBeVisible()
  expect(readFileSync(settings, 'utf8')).toBe(installed)
  expect(backupsOf(settings)).toHaveLength(1)

  await confirmAction(window, 'Uninstall hooks')
  await expect(hooksStatus(window)).toHaveText('Not installed')
  const restored = readFileSync(settings, 'utf8')
  expect(JSON.stringify(JSON.parse(restored))).toBe(JSON.stringify(ORIGINAL))
  expect(restored).toBe(ORIGINAL_TEXT)
})

test('the panel re-reads status when the window regains focus (QA-US004-L1)', async () => {
  const { window, settings } = await start(ORIGINAL_TEXT)
  await expect(hooksStatus(window)).toHaveText('Not installed')
  // Install outside the panel (straight over IPC): the panel does not know yet.
  const applied = await window.evaluate(async () => {
    const api = (globalThis as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    const plan = await api.planHooks('install')
    return plan.ok ? (await api.applyHooks(plan.plan.id)).ok : false
  })
  expect(applied).toBe(true)
  expect(readFileSync(settings, 'utf8')).toContain(HOOK_MARKER)
  await expect(hooksStatus(window)).toHaveText('Not installed')
  await window.evaluate(() => globalThis.dispatchEvent(new Event('focus')))
  await expect(hooksStatus(window)).toHaveText('Installed (current)')
  await expect(window.getByRole('button', { name: 'Uninstall hooks', exact: true })).toBeEnabled()

  // An external edit (back to the original), then the page becomes visible again.
  writeFileSync(settings, ORIGINAL_TEXT)
  await window.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await expect(hooksStatus(window)).toHaveText('Not installed')
})

test('the result message names the backup and where backups are kept', async () => {
  const { window, settings } = await start(ORIGINAL_TEXT)
  await confirmAction(window, 'Install hooks')
  const [backup] = backupsOf(settings)
  await expect(
    window.getByText(
      `Hooks installed. Backup: ${dirname(settings)}/${backup} (the newest 3 backups are kept in ${dirname(settings)})`,
      { exact: true }
    )
  ).toBeVisible()
})

test('missing settings file → created on install, removed entries on uninstall leave {}', async () => {
  const { window, settings } = await start()
  expect(existsSync(settings)).toBe(false)
  await expect(hooksStatus(window)).toHaveText('Not installed')
  await confirmAction(window, 'Install hooks')
  await expect(hooksStatus(window)).toHaveText('Installed (current)')
  await expect(window.getByText('Hooks installed. Backup: none (new file)')).toBeVisible()
  await confirmAction(window, 'Uninstall hooks')
  await expect(hooksStatus(window)).toHaveText('Not installed')
  expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({})
})

test('invalid settings JSON → Error status, buttons disabled, file untouched', async () => {
  const broken = '{ "model": "opus", '
  const { window, settings } = await start(broken)
  await expect(hooksStatus(window)).toHaveText(/^Error: settings\.json is not valid JSON/)
  await expect(window.getByRole('button', { name: 'Install hooks', exact: true })).toBeDisabled()
  await expect(window.getByRole('button', { name: 'Uninstall hooks', exact: true })).toBeDisabled()
  // Even a direct call cannot get a plan for a file it cannot parse.
  const plan = await window.evaluate(() =>
    (globalThis as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.planHooks('install')
  )
  expect(plan.ok).toBe(false)
  expect(readFileSync(settings, 'utf8')).toBe(broken)
  expect(backupsOf(settings)).toEqual([])
})

test('an external edit between preview and confirm → "settings changed, try again"', async () => {
  const { window, settings } = await start(ORIGINAL_TEXT)
  await expect(hooksStatus(window)).toHaveText('Not installed')
  await window.getByRole('button', { name: 'Install hooks', exact: true }).click()
  await expect(window.getByRole('dialog')).toBeVisible()
  const edited = `${JSON.stringify({ ...ORIGINAL, model: 'sonnet' }, null, 2)}\n`
  writeFileSync(settings, edited)
  await window.getByRole('dialog').getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect(window.getByRole('alert')).toHaveText('settings changed, try again')
  expect(readFileSync(settings, 'utf8')).toBe(edited)
  expect(backupsOf(settings)).toEqual([])
})

test('IPC: apply needs a fresh plan id from a preview; bad arguments are rejected', async () => {
  const { window, settings } = await start(ORIGINAL_TEXT)
  await expect(hooksStatus(window)).toHaveText('Not installed')
  const results = await window.evaluate(async () => {
    const api = (globalThis as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    const outcome = async (p: Promise<unknown>): Promise<{ value: unknown } | { error: string }> =>
      p.then(
        (value) => ({ value }),
        (error: unknown) => ({ error: String(error) })
      )
    return {
      badAction: await outcome(api.planHooks('rm -rf' as never)),
      badId: await outcome(api.applyHooks('../../settings')),
      unknownId: await outcome(api.applyHooks('00000000-0000-4000-8000-000000000000'))
    }
  })
  expect(results.badAction).toMatchObject({
    error: expect.stringContaining('invalid hooks action')
  })
  expect(results.badId).toMatchObject({ error: expect.stringContaining('invalid plan id') })
  expect(results.unknownId).toMatchObject({ value: { ok: false } })
  expect(readFileSync(settings, 'utf8')).toBe(ORIGINAL_TEXT)
})

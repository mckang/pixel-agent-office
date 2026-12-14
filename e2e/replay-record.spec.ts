// replay US-001: the built app records accepted events to `<userData>/recordings/<day>.ndjson`
// (allow-listed fields, 0700 dir / 0600 file), written after the 202.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { hookEvent, launchApp, postEvent, readToken, type LaunchedApp } from './helpers'

let launched: LaunchedApp | undefined

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
})

test('records allow-listed fields of accepted events, nothing secret, private perms', async () => {
  // A fake "now" far from today proves the test clock override names the day file.
  const fakeNow = new Date(2030, 0, 15, 12, 0, 0).getTime()
  launched = await launchApp({
    env: {
      PIXEL_OFFICE_SCENE_PROBE: '1',
      PIXEL_OFFICE_TEST_RECORD_FLUSH_MS: '50',
      PIXEL_OFFICE_TEST_RECORD_NOW: String(fakeNow)
    }
  })
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toContainText('listening')
  const token = readToken(launched.userDataDir)
  const bodies = [
    hookEvent('SessionStart'),
    hookEvent('UserPromptSubmit', { prompt: 'TOPSECRETPROMPT' }),
    hookEvent('PreToolUse', {
      tool_name: 'Bash',
      tool_use_id: 'toolu_e2e',
      tool_input: { command: 'rm -rf /Users/victim' }
    }),
    hookEvent('PostToolUse', {
      tool_name: 'Read',
      tool_input: { file_path: '/etc/victim-file' }
    })
  ]
  for (const body of bodies) expect((await postEvent(launched.port, token, body)).status).toBe(202)

  const dir = join(launched.userDataDir, 'recordings')
  const file = join(dir, '2030-01-15.ndjson')
  await expect
    .poll(() => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').length - 1 : 0))
    .toBe(bodies.length)
  expect(readdirSync(dir)).toEqual(['2030-01-15.ndjson'])
  expect(statSync(dir).mode & 0o777).toBe(0o700)
  expect(statSync(file).mode & 0o777).toBe(0o600)
  const text = readFileSync(file, 'utf8')
  for (const secret of ['TOPSECRETPROMPT', 'rm -rf', 'victim', '/tmp', 'target']) {
    expect(text).not.toContain(secret)
  }
  const records = text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
  expect(records.map((record) => record['k'])).toEqual([
    'SessionStart',
    'UserPromptSubmit',
    'PreToolUse',
    'PostToolUse'
  ])
  expect(records[2]).toMatchObject({ s: 'e2e-session', p: 'e2e-project', tool: 'Bash' })
})

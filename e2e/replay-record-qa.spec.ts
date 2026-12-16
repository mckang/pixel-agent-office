// QA (replay US-001): records accepted in the last second before a normal quit are not lost —
// the recorder's quit task flushes the queue (default 1 s flush interval, no flush override).
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { hookEvent, launchApp, postEvent, readToken, type LaunchedApp } from './helpers'

let launched: LaunchedApp | undefined

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
})

test('a normal quit right after events flushes them to the day file', async () => {
  const fakeNow = new Date(2030, 0, 16, 12, 0, 0).getTime()
  launched = await launchApp({
    env: { PIXEL_OFFICE_SCENE_PROBE: '1', PIXEL_OFFICE_TEST_RECORD_NOW: String(fakeNow) }
  })
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toContainText('listening')
  const token = readToken(launched.userDataDir)
  const bodies = [
    hookEvent('SessionStart'),
    hookEvent('PreToolUse', { tool_name: 'Read', tool_use_id: 'toolu_q1' }),
    hookEvent('Stop')
  ]
  for (const body of bodies) expect((await postEvent(launched.port, token, body)).status).toBe(202)
  const file = join(launched.userDataDir, 'recordings', '2030-01-16.ndjson')
  // Quit well inside the 1 s flush window.
  await launched.app.close()
  const userDataDir = launched.userDataDir
  launched = undefined
  try {
    expect(existsSync(file)).toBe(true)
    const kinds = readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map((line) => (JSON.parse(line) as { k: string }).k)
    expect(kinds).toEqual(['SessionStart', 'PreToolUse', 'Stop'])
  } finally {
    rmSync(userDataDir, { recursive: true, force: true })
  }
})

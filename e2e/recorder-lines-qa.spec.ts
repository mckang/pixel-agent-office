// maintenance US-008 (QA): the built app writes the launch and quit recorder lines to main.log —
// `recording state {state}` once per launch (preference as loaded) and `recording stats
// {written, dropped, capped}` at quit, counts only.
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { hookEvent, launchApp, makeUserDataDir, postEvent, readToken } from './helpers'

interface Line {
  level: string
  scope?: string
  msg: string
  meta?: Record<string, unknown>
}

function logLines(userDataDir: string): Line[] {
  const file = join(userDataDir, 'logs', 'main.log')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Line)
}

const pick = (lines: Line[], msg: string): Line[] => lines.filter((line) => line.msg === msg)

test('off at launch: one `recording state {off}`; quit logs `recording stats` with zeros', async () => {
  test.setTimeout(60_000)
  const userDataDir = makeUserDataDir()
  const launched = await launchApp({ userDataDir, prefs: { recordSessions: false } })
  try {
    const window = await launched.app.firstWindow()
    await expect(window.getByRole('status')).toContainText('listening')
    const state = pick(logLines(userDataDir), 'recording state')
    expect(state).toEqual([
      expect.objectContaining({ level: 'info', scope: 'replay', meta: { state: 'off' } })
    ])
    await launched.app.close()
    const lines = logLines(userDataDir)
    expect(pick(lines, 'recording state')).toHaveLength(1)
    expect(pick(lines, 'recording stats')).toEqual([
      expect.objectContaining({
        level: 'info',
        scope: 'replay',
        meta: { written: 0, dropped: 0, capped: 0 }
      })
    ])
  } finally {
    await launched.app.close().catch(() => {})
    rmSync(userDataDir, { recursive: true, force: true })
  }
})

test('on at launch: `recording state {on}`; quit stats count the written record, no path', async () => {
  test.setTimeout(60_000)
  const userDataDir = makeUserDataDir()
  const launched = await launchApp({
    userDataDir,
    env: { PIXEL_OFFICE_TEST_RECORD_FLUSH_MS: '50' }
  })
  try {
    const window = await launched.app.firstWindow()
    await expect(window.getByRole('status')).toContainText('listening')
    expect(pick(logLines(userDataDir), 'recording state')).toEqual([
      expect.objectContaining({ level: 'info', meta: { state: 'on' } })
    ])
    const response = await postEvent(
      launched.port,
      readToken(userDataDir),
      hookEvent('UserPromptSubmit', { session_id: 'us008-qa-0001', cwd: '/tmp/us008-proj' })
    )
    expect(response.status).toBe(202)
    await launched.app.close()
    const lines = logLines(userDataDir)
    const stats = pick(lines, 'recording stats')
    expect(stats).toHaveLength(1)
    expect(stats[0]).toMatchObject({ level: 'info', scope: 'replay' })
    expect(Object.keys(stats[0]!.meta ?? {})).toEqual(['written', 'dropped', 'capped'])
    expect(stats[0]!.meta).toMatchObject({ dropped: 0, capped: 0 })
    expect(stats[0]!.meta!['written']).toBeGreaterThanOrEqual(1)
    // No warn-level recorder lines in a normal run, no path in the new lines.
    const recorderWarns = lines.filter(
      (line) => line.scope === 'replay' && line.level === 'warn' && !line.msg.includes('override')
    )
    expect(recorderWarns).toEqual([])
    const text = JSON.stringify([...pick(lines, 'recording state'), ...stats])
    expect(text).not.toContain(userDataDir)
    expect(text).not.toContain('us008')
  } finally {
    await launched.app.close().catch(() => {})
    rmSync(userDataDir, { recursive: true, force: true })
  }
})

// replay US-003 AC6 (@perf, serial project, run alone): replay at 16× keeps the office's frame
// work p95 within the office budget (≤ 4 ms), and after leaving replay the app returns to idle
// (renderer + main CPU low, the render loop idle, no more replay frames).
// - 16×: the demo (perf probe gate) records its sessions; the biggest recorded session is
//   replayed at 16× and restarted from the start whenever it reaches the end, for ≥ 5 s.
// - idle: no demo; a recorded session with subagents is replayed at 16×, Back to live, then the
//   renderer and main CPU are measured over 10 s with an empty live office.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import type { PerfSnapshot, PixelOfficeApi } from '../src/shared/types'
import { hookEvent, launchApp, openDrawer, postEvent, projectRoot, readToken } from './helpers'
import { cpuSeconds, screenLocked } from './inspected'

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence')
const FRAME_P95_BUDGET_MS = 4
/** Idle after exit: renderer and main each (one decimal, `ps` centisecond resolution). */
const IDLE_CPU_BUDGET = 2

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

const report: Record<string, unknown> = {}
function writeReport(): void {
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  writeFileSync(
    join(EVIDENCE_DIR, 'replay-US-003-perf.json'),
    `${JSON.stringify(report, null, 2)}\n`
  )
}

function perf(window: Page): Promise<PerfSnapshot> {
  return window.evaluate(() => {
    const p = (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.perf?.read()
    if (!p) throw new Error('perf probe unavailable')
    return p
  })
}

function percentile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!
}

test.beforeEach(() => {
  test.skip(screenLocked(), 'needs an unlocked screen (real rendering)')
})

test('AC6: replay at 16× — frame work p95 ≤ 4 ms @perf', async () => {
  test.setTimeout(150_000)
  const launched = await launchApp({
    env: { PIXEL_OFFICE_DEMO: '1', PIXEL_OFFICE_TEST_RECORD_FLUSH_MS: '50' }
  })
  try {
    const window = await launched.app.firstWindow()
    await expect(window.getByTestId('office-canvas')).toHaveAttribute('data-characters', '20', {
      timeout: 20_000
    })
    // Let the demo record ~25 s of its sessions.
    await sleep(25_000)
    await openDrawer(window)
    const rows = window.getByTestId('history-row')
    await expect.poll(() => rows.count(), { timeout: 15_000 }).toBeGreaterThan(0)
    // The row with the most agents (the busiest session).
    const agents = await rows.evaluateAll((els) =>
      els.map((el) => Number(/(\d+) agent/.exec(el.textContent ?? '')?.[1] ?? 0))
    )
    const best = agents.indexOf(Math.max(...agents))
    await rows.nth(best).getByRole('button').click()
    await expect(window.getByTestId('replay-bar')).toBeVisible()
    await window.getByTestId('replay-speed-16').click()
    await expect(window.getByTestId('replay-bar')).toHaveAttribute('data-speed', '16')

    const a = await perf(window)
    const until = Date.now() + 6_000
    let restarts = 0
    while (Date.now() < until) {
      // At the end: play again from the start (cancels the end hold).
      if ((await window.getByTestId('replay-bar').getAttribute('data-holding')) === 'true') {
        await window.getByTestId('replay-play').click()
        restarts++
      }
      await sleep(250)
    }
    const b = await perf(window)
    const frames = b.draws - a.draws
    const samples = b.samples.slice(-Math.min(frames, b.samples.length)).sort((x, y) => x - y)
    const p95 = percentile(samples, 0.95)
    const result = {
      seconds: (b.at - a.at) / 1000,
      frames,
      p50: percentile(samples, 0.5),
      p95,
      max: samples.at(-1) ?? 0,
      restarts,
      characters: b.characters
    }
    console.log('[replay US-003 perf] 16×:', JSON.stringify(result))
    report['replay16x'] = result
    writeReport()
    expect(frames).toBeGreaterThan(20)
    expect(p95).toBeLessThanOrEqual(FRAME_P95_BUDGET_MS)
    // Still in replay (never fell back to live during the measurement).
    await expect(window.getByTestId('office-view')).toHaveAttribute('data-view', 'replay')
  } finally {
    await launched.dispose()
  }
})

test('AC6: after leaving a 16× replay the app is idle again @perf', async () => {
  test.setTimeout(120_000)
  const launched = await launchApp({ env: { PIXEL_OFFICE_TEST_RECORD_FLUSH_MS: '50' } })
  try {
    const { app } = launched
    const window = await app.firstWindow()
    await expect(window.getByRole('status')).toContainText('listening')
    const token = readToken(launched.userDataDir)
    const send = async (name: string, extra: Record<string, unknown>): Promise<void> => {
      expect((await postEvent(launched.port, token, hookEvent(name, extra))).status).toBe(202)
    }
    const rec = { session_id: 'replay-perf-0001', cwd: '/Users/someone/work/perf-project' }
    await send('SessionStart', rec)
    for (let i = 0; i < 4; i++) {
      await send('SubagentStart', { ...rec, agent_id: `sub-${i}`, agent_type: 'Explore' })
      await send('PreToolUse', { ...rec, tool_name: 'Edit', tool_use_id: `tu-${i}` })
      await sleep(400)
    }
    await send('SessionEnd', rec)
    await openDrawer(window)
    await window.getByTestId('history-row').first().getByRole('button').click()
    await expect(window.getByTestId('replay-bar')).toBeVisible()
    await window.getByTestId('replay-speed-16').click()
    await sleep(1_000)
    await window.getByTestId('replay-exit').click()
    await expect(window.getByTestId('office-view')).toHaveAttribute('data-view', 'live')

    // No replay frames after the exit.
    await window.evaluate(() => {
      const w = window as unknown as { pixelOffice: PixelOfficeApi; __frames: number }
      w.__frames = 0
      w.pixelOffice.onReplayState(() => w.__frames++)
    })
    const rendererPid = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.getOSProcessId()
    )
    const mainPid = app.process().pid!
    await expect(window.getByTestId('office-canvas')).toHaveAttribute('data-loop', /idle|sleeping/)
    await sleep(2_000)
    const r0 = cpuSeconds(rendererPid)
    const m0 = cpuSeconds(mainPid)
    const t0 = Date.now()
    await sleep(10_000)
    const secs = (Date.now() - t0) / 1000
    const renderer = Math.round(((cpuSeconds(rendererPid) - r0) / secs) * 1000) / 10
    const main = Math.round(((cpuSeconds(mainPid) - m0) / secs) * 1000) / 10
    const frames = await window.evaluate(() => (window as unknown as { __frames: number }).__frames)
    const result = { rendererCpu: renderer, mainCpu: main, framesAfterExit: frames }
    console.log('[replay US-003 perf] idle after exit:', JSON.stringify(result))
    report['idleAfterExit'] = result
    writeReport()
    expect(frames).toBe(0)
    expect(renderer).toBeLessThanOrEqual(IDLE_CPU_BUDGET)
    expect(main).toBeLessThanOrEqual(IDLE_CPU_BUDGET)
  } finally {
    await launched.dispose()
  }
})

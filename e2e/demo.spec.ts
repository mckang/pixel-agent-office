// office-renderer US-006: demo scenario and performance, in the built app with isolated userData.
// - AC1: PIXEL_OFFICE_DEMO=1 feeds the scripted scenario through the normal state path
//   (6 sessions / 20 agents, varied tools, an approval, enter/leave), logged at info.
// - AC2: frame work time p95 ≤ 16.7 ms with 20 animated characters (read from the gated
//   `window.pixelOffice.perf`); with only idle characters the loop sleeps between sprite frames.
// - AC3: unfocused → ≤ 15 fps; drawer open → office keeps rendering normally (ADR-003 §5).
// - AC4: screenshots for the user review.
// Numbers are printed and written to .10x/evidence/office-renderer/US-006-perf.json.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { SceneSummary } from '../src/renderer/engine/scene'
import type { PerfSnapshot } from '../src/shared/types'
import {
  E2E_SESSION,
  hookEvent,
  launchApp,
  openDrawer,
  postEvent,
  projectRoot,
  readToken,
  waitSettled,
  type LaunchedApp
} from './helpers'

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'office-renderer')
const FRAME_BUDGET_MS = 16.7

let launched: LaunchedApp | undefined

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
})

const canvas = (window: Page): Locator => window.getByTestId('office-canvas')
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

function readPerf(window: Page): Promise<PerfSnapshot | null | undefined> {
  return window.evaluate(
    () =>
      (
        window as unknown as { pixelOffice: { perf?: { read: () => PerfSnapshot | null } } }
      ).pixelOffice.perf?.read() ?? undefined
  )
}

async function perfNow(window: Page): Promise<PerfSnapshot> {
  const perf = await readPerf(window)
  if (!perf) throw new Error('window.pixelOffice.perf is not available')
  return perf
}

function scene(window: Page): Promise<SceneSummary> {
  return canvas(window).evaluate(
    (el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene
  )
}

interface WindowStats {
  seconds: number
  frames: number
  ticksPerSecond: number
  drawsPerSecond: number
  p50: number
  p95: number
  max: number
}

function percentile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!
}

/** Frame stats between two perf snapshots (the ring keeps the last 600 drawn frames). */
function between(a: PerfSnapshot, b: PerfSnapshot): WindowStats {
  const frames = b.draws - a.draws
  const samples = b.samples.slice(-Math.min(frames, b.samples.length))
  const sorted = [...samples].sort((x, y) => x - y)
  const seconds = (b.at - a.at) / 1000
  const round = (n: number): number => Math.round(n * 1000) / 1000
  return {
    seconds: round(seconds),
    frames,
    ticksPerSecond: round((b.ticks - a.ticks) / seconds),
    drawsPerSecond: round(frames / seconds),
    p50: round(percentile(sorted, 0.5)),
    p95: round(percentile(sorted, 0.95)),
    max: round(sorted[sorted.length - 1] ?? 0)
  }
}

async function measure(window: Page, ms: number): Promise<WindowStats> {
  const a = await perfNow(window)
  await sleep(ms)
  return between(a, await perfNow(window))
}

const report: Record<string, unknown> = {}

function writeReport(): void {
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  writeFileSync(join(EVIDENCE_DIR, 'US-006-perf.json'), `${JSON.stringify(report, null, 2)}\n`)
}

test('AC1/AC2/AC4: demo office — 20 characters, frame time within budget, screenshots @perf', async () => {
  test.setTimeout(120_000)
  launched = await launchApp({ env: { PIXEL_OFFICE_DEMO: '1' } })
  const window = await launched.app.firstWindow()

  // AC1: the scenario reaches 6 sessions / 20 agents through the normal state path.
  await expect(canvas(window)).toHaveAttribute('data-characters', '20', { timeout: 15_000 })
  const first = await scene(window)
  expect(new Set(first.characters.map((c) => c.sessionId)).size).toBe(6)
  expect(first.overflow).toBe(0)
  expect(first.labels.map((l) => l.text)).toEqual(
    expect.arrayContaining(['checkout-service', '블로그-리뉴얼'])
  )
  const logPath = join(launched.userDataDir, 'logs', 'main.log')
  await expect.poll(() => readFileSync(logPath, 'utf8')).toContain('demo scenario enabled')

  const perf0 = await perfNow(window)
  expect(perf0.characters).toBeGreaterThanOrEqual(18)
  const focused = await window.evaluate(() => document.hasFocus())

  // Watch the scenario's variety while measuring: actions, raised hand, enter/leave.
  const seen = { actions: new Set<string>(), raised: false, sessions: new Set<string>() }
  let watching = true
  const watcher = (async () => {
    while (watching) {
      const s = await scene(window).catch(() => undefined)
      for (const c of s?.characters ?? []) {
        seen.actions.add(c.action)
        if (c.raisedHand) seen.raised = true
        seen.sessions.add(c.sessionId)
      }
      await sleep(200)
    }
  })()

  // AC2: ≥ 5 s with the demo running.
  const demo = await measure(window, 6_000)
  console.log('[US-006 perf] demo, 20 characters:', JSON.stringify({ focused, ...demo }))
  report['demo'] = { focused, ...demo }
  writeReport()
  expect(demo.seconds).toBeGreaterThanOrEqual(5)
  expect(demo.frames).toBeGreaterThan(50)
  expect(demo.p95).toBeLessThanOrEqual(FRAME_BUDGET_MS)

  // Approval wait + clear, a session leaving and a new one arriving (cycle = 20 s).
  await expect.poll(() => seen.raised, { timeout: 30_000 }).toBe(true)
  await expect.poll(() => seen.sessions.size, { timeout: 30_000 }).toBeGreaterThanOrEqual(7)
  for (const action of ['type', 'read', 'rack', 'shelf', 'work']) {
    expect([...seen.actions]).toContain(action)
  }

  // AC4: a screenshot with a raised hand on screen if possible.
  await expect
    .poll(async () => (await scene(window)).characters.length, { timeout: 20_000 })
    .toBeGreaterThanOrEqual(19)
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await window.screenshot({ path: join(EVIDENCE_DIR, 'US-006-demo.png') })

  // AC3: drawer open → the office keeps rendering at the normal rate behind it.
  await openDrawer(window)
  await expect(window.locator('.sessions-list > li.session')).toHaveCount(6, { timeout: 10_000 })
  const drawer = await measure(window, 3_000)
  console.log('[US-006 perf] drawer open:', JSON.stringify(drawer))
  report['drawerOpen'] = drawer
  writeReport()
  expect(drawer.frames).toBeGreaterThan(20)
  expect(drawer.p95).toBeLessThanOrEqual(FRAME_BUDGET_MS)
  await window.screenshot({ path: join(EVIDENCE_DIR, 'US-006-demo-drawer.png') })

  watching = false
  await watcher
})

test('AC3: unfocused window → at most 15 fps (demo running) @perf', async () => {
  test.setTimeout(60_000)
  launched = await launchApp({ env: { PIXEL_OFFICE_DEMO: '1' } })
  const window = await launched.app.firstWindow()
  await expect(canvas(window)).toHaveAttribute('data-characters', '20', { timeout: 15_000 })
  // Playwright turns on focus emulation, so `document.hasFocus()` stays true even when another
  // window has the focus (checked: a second focused BrowserWindow does not change it). The blur is
  // emulated instead, like the hidden state in office.spec (the loop logic is unit-tested).
  await window.evaluate(() => {
    document.hasFocus = () => false
    globalThis.dispatchEvent(new Event('blur'))
  })
  await sleep(500)
  const unfocused = await measure(window, 4_000)
  console.log('[US-006 perf] unfocused:', JSON.stringify(unfocused))
  report['unfocused'] = unfocused
  writeReport()
  expect(unfocused.ticksPerSecond).toBeLessThanOrEqual(16)
  expect(unfocused.drawsPerSecond).toBeLessThanOrEqual(16)
  expect(unfocused.frames).toBeGreaterThan(20)

  // Focus back → the normal rate again.
  await window.evaluate(() => {
    delete (document as { hasFocus?: unknown }).hasFocus
    globalThis.dispatchEvent(new Event('focus'))
  })
  const refocused = await measure(window, 2_000)
  console.log('[US-006 perf] focused again:', JSON.stringify(refocused))
  report['refocused'] = refocused
  writeReport()
  expect(refocused.ticksPerSecond).toBeGreaterThan(unfocused.ticksPerSecond)
})

/**
 * Counts rAF callbacks from the page itself; frames are read from the world renderer's own draw
 * counter (scene-probe getter `pixelOfficeDrawStats`), not drawImage calls: since office-life
 * US-001 a partial redraw uploads one rect per drawImage, or none when no pixel changed.
 */
const COUNTERS = `(() => {
  const w = window
  w.__perf = { raf: 0, states: [] }
  const raf = w.requestAnimationFrame.bind(w)
  w.requestAnimationFrame = (cb) => raf((t) => { w.__perf.raf++; cb(t) })
  const c = document.querySelector('[data-testid="office-canvas"]')
  new MutationObserver(() => w.__perf.states.push(c.dataset.loop))
    .observe(c, { attributes: true, attributeFilter: ['data-loop'] })
  return true
})()`

interface PageCounters {
  raf: number
  draws: number
  states: string[]
}

const counters = (window: Page): Promise<PageCounters> =>
  window.evaluate(() => {
    const p = (window as unknown as { __perf: Omit<PageCounters, 'draws'> }).__perf
    const world = document.querySelector('[data-testid="office-canvas"]') as unknown as {
      pixelOfficeDrawStats: { draws: number }
    }
    return { raf: p.raf, draws: world.pixelOfficeDrawStats.draws, states: [...p.states] }
  })

test('AC2: idle characters only → the loop sleeps between sprite frames (no 60 Hz ticking) @perf', async () => {
  test.setTimeout(60_000)
  launched = await launchApp()
  const window = await launched.app.firstWindow()
  await expect(canvas(window)).toHaveAttribute('data-loop', 'idle', { timeout: 15_000 })
  const token = readToken(launched.userDataDir)
  await window.evaluate(COUNTERS)

  // Empty office: nothing scheduled at all. `data-loop="idle"` can show up while a start-up frame
  // (first layout, resize) is still queued, so wait for a quiet 1 s window first (maintenance
  // US-003 AC5), then require a further 2 s with no rAF callback and no draw.
  await expect
    .poll(
      async () => {
        const before = await counters(window)
        await sleep(1_000)
        const after = await counters(window)
        return after.raf - before.raf + (after.draws - before.draws)
      },
      { timeout: 10_000, intervals: [0], message: 'empty office never went quiet' }
    )
    .toBe(0)
  const quiet = await counters(window)
  await sleep(2_000)
  const empty = await counters(window)
  expect(empty.raf - quiet.raf).toBe(0)
  expect(empty.draws - quiet.draws).toBe(0)

  // Two idle characters (a session and one subagent, no tool running).
  for (const body of [
    hookEvent('SessionStart'),
    hookEvent('SubagentStart', { agent_id: 'sub-idle', agent_type: 'Explore' })
  ]) {
    expect((await postEvent(launched.port, token, body)).status).toBe(202)
  }
  await expect(canvas(window)).toHaveAttribute('data-characters', '2')
  // US-004: they walk in from the door first (the loop runs every step meanwhile).
  await waitSettled(window)
  const chars = (await scene(window)).characters
  expect(chars.every((c) => c.anim === 'idle' && c.sessionId === E2E_SESSION)).toBe(true)
  await sleep(500)

  const a = await counters(window)
  const seconds = 5
  await sleep(seconds * 1000)
  const b = await counters(window)
  const idle = {
    characters: 2,
    seconds,
    rafPerSecond: (b.raf - a.raf) / seconds,
    drawsPerSecond: (b.draws - a.draws) / seconds
  }
  console.log('[US-006 perf] idle characters:', JSON.stringify(idle))
  report['idle'] = idle
  writeReport()
  // Each idle character flips its frame twice per 1.6 s cycle: ≤ 2.5 changes/s for two.
  expect(idle.drawsPerSecond).toBeLessThanOrEqual(3)
  expect(idle.drawsPerSecond).toBeGreaterThan(0)
  // At most ~2 loop callbacks per change, nowhere near 60 Hz.
  expect(idle.rafPerSecond).toBeLessThanOrEqual(6)
  expect(b.states).toContain('sleeping')
})

test('gate off: no perf, no scene summary, no demo without PIXEL_OFFICE_DEMO=1', async () => {
  launched = await launchApp({
    env: { PIXEL_OFFICE_SCENE_PROBE: '', PIXEL_OFFICE_DEMO: 'true' }
  })
  const window = await launched.app.firstWindow()
  await expect(canvas(window)).toHaveAttribute('data-loop', 'idle', { timeout: 15_000 })
  const api = await window.evaluate(() => {
    const office = (window as unknown as { pixelOffice: Record<string, unknown> }).pixelOffice
    return {
      perf: typeof office['perf'],
      sceneProbe: typeof office['sceneProbe'],
      keys: Object.keys(office)
    }
  })
  expect(api.perf).toBe('undefined')
  expect(api.sceneProbe).toBe('undefined')
  expect(api.keys).not.toContain('perf')
  expect(api.keys).not.toContain('sceneProbe')
  expect(await readPerf(window)).toBeUndefined()
  expect(
    await canvas(window).evaluate((el) => 'pixelOfficeScene' in (el as unknown as object))
  ).toBe(false)
  // No scripted events: the office stays empty.
  await sleep(3_000)
  await expect(canvas(window)).toHaveAttribute('data-characters', '0')
  const log = readFileSync(join(launched.userDataDir, 'logs', 'main.log'), 'utf8')
  expect(log).not.toContain('demo scenario enabled')
})

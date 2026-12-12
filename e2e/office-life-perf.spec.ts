// office-life US-001 standing perf checks (serial `perf` project; built app spawned directly with
// Chromium's normal backgrounding and real OS focus / hide / minimise, driven over the Node
// inspector — see e2e/inspected.ts). Skipped while the macOS screen is locked.
//
// Frames are counted with the world renderer's own draw counter (perf probe `redraw.draws`, or
// the scene-probe getter `pixelOfficeDrawStats` without the demo), never with drawImage calls:
// a partial redraw uploads one rect per drawImage, or none when nothing changed.
//
// - AC2 (regression): visible + unfocused, nothing animates → no ticks, no draws.
// - AC3: 5 resting agents, visible + unfocused, 60 s → renderer CPU median ≤ 4 %. Since US-003
//   (AC8) the resting agents take breaks (real timings: first after 20 ± 5 s) and the window
//   starts once one is on a break, so it includes walking to / lingering at / returning from the
//   lounge; breaks are counted in the window and must have happened. Budget ≤ 4 % (design §1,
//   relaxed from 3 % by the user on 2026-12-08: walking breaks measured 2.65–3.0 %).
// - AC5: approval pulse → partial-only redrawn ratio ≤ 0.02 (Ambient life off first, so only the
//   pulse animates — the case this budget is about; breaks are covered by AC3).
// - AC6: demo (20 working characters) focused → frame p95 ≤ 4 ms.
// - AC1: demo visible + unfocused → tick interval 100–150 ms, partial-only redrawn ratio ≤ 0.1.
// - AC4: demo hidden (60 s) and minimised (30 s) → renderer CPU median ≤ 1 %, main sends no
//   state/event pushes; after show / restore every current agent is in the office within 1 s.
// - US-006 AC3: 20 typing characters (injected events: 5 sessions × 4 agents, all on Edit; the
//   demo mixes tools) with sparks and monitor glows, focused → frame work p95 ≤ 4 ms (rAF
//   callback time of the ticks that drew; the perf probe needs the demo gate); unfocused →
//   frame work p95 ≤ 4 ms, renderer CPU reported; the same office without sparks (Ambient life
//   off) reported for comparison. Twenty characters changing typing frames on every draw are
//   more than 12 damage rects, so these draws are full redraws (US-001 rule, unchanged).
//
// - tenx-board US-001 AC7: the AC3 / AC5 sessions run in a temp 10x project (`.10x/state.json`),
//   so the whiteboard row is on the wall (and main polls it) while they are measured.
//
// Runtime ≈ 5–6 min for all three tests (CPU windows: 60 s + 60 s + 30 s + 30 s).
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import type { PerfSnapshot, RedrawStats } from '../src/shared/types'
import type { SceneSummary } from '../src/renderer/engine/scene'
import { redrawRatios, type RedrawCounts } from '../src/renderer/engine/render/damage'
import { hookEvent, postEvent, readToken } from './helpers'
import {
  blurOffice,
  cpuPercent,
  focusOffice,
  inPage,
  median,
  onWindow,
  percentile,
  rendererPid,
  screenLocked,
  sleep,
  spawnInspected,
  WIN,
  type Inspected
} from './inspected'

/** Budgets from the story's acceptance criteria (not tighter: launches vary 0.6–2.2 % CPU). */
/**
 * Visible + unfocused, 5 resting agents: ≤ 4 % (design §1). Relaxed from 3 % by the user on
 * 2026-12-08 after office-life US-003 measured 2.65–3.0 % with agents walking on breaks.
 */
const VISIBLE_IDLE_CPU = 4
const HIDDEN_CPU = 1
const FRAME_P95_MS = 4
const AC1_PARTIAL_RATIO = 0.1
const PULSE_PARTIAL_RATIO = 0.02
const CATCH_UP_MS = 1_000
/** CPU sample length: ps has centisecond resolution, so 10 s resolves 0.1 %. */
const SAMPLE_MS = 10_000

let app: Inspected | undefined

test.beforeEach(() => {
  test.skip(screenLocked(), 'macOS screen is locked: real focus/hide/occlusion cannot be observed')
})

const tenxRoots: string[] = []

test.afterEach(async () => {
  await app?.dispose()
  app = undefined
  for (const dir of tenxRoots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A temp project directory with a valid `.10x/state.json` (tenx-board US-001 AC7). */
function tenxProject(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tenx-perf-')))
  tenxRoots.push(root)
  const dir = join(root, 'perf-project')
  mkdirSync(join(dir, '.10x'), { recursive: true })
  writeFileSync(
    join(dir, '.10x', 'state.json'),
    JSON.stringify({ active_epic: 'tenx-board', phase: '4', active_story: 'US-001' })
  )
  return dir
}

const CANVAS = `document.querySelector('[data-testid="office-canvas"]')`

// Page instrumentation: the time of every loop tick (rAF callback) and whether the world
// renderer drew in it (its draw counter moved), read from the scene-probe getter.
const INSTRUMENT = `(() => {
  const w = window
  if (w.__ol) return true
  const c = ${CANVAS}
  const qa = (w.__ol = { ticks: [] })
  const raf = w.requestAnimationFrame.bind(w)
  w.requestAnimationFrame = (cb) => raf((t) => {
    const before = c.pixelOfficeDrawStats.draws
    const at = performance.now()
    cb(t)
    const ms = performance.now() - at
    qa.ticks.push({ at, ms, drew: c.pixelOfficeDrawStats.draws > before })
  })
  return true
})()`

// US-003 AC8: once a second, which characters are on a break (cheap; 5 characters).
const BREAK_SAMPLER = `(() => {
  const c = ${CANVAS}
  const b = (window.__olBreaks = { samples: 0, samplesOnBreak: 0, keys: [] })
  setInterval(() => {
    const on = c.pixelOfficeScene.characters.filter((x) => x.routine !== 'none')
    b.samples++
    if (on.length > 0) b.samplesOnBreak++
    for (const x of on) if (!b.keys.includes(x.key)) b.keys.push(x.key)
  }, 1000)
  return true
})()`

interface BreakCounts {
  samples: number
  samplesOnBreak: number
  keys: string[]
}

interface PageState {
  ticks: number
  tickTimes: number[]
  redraw: RedrawCounts
  now: number
  focus: boolean
  vis: string
  loop: string
  characters: number
}

const PAGE_STATE = `(() => {
  const c = ${CANVAS}
  const s = c.pixelOfficeDrawStats
  return { ticks: window.__ol.ticks.length, tickTimes: window.__ol.ticks.slice(-400).map((t) => t.at),
           redraw: { draws: s.draws, fullDraws: s.fullDraws, ratioSum: s.ratioSum },
           now: performance.now(), focus: document.hasFocus(), vis: document.visibilityState,
           loop: c.dataset.loop, characters: Number(c.dataset.characters) }
})()`

const pageState = async (a: Inspected): Promise<PageState> => {
  const s = await inPage<PageState | null>(a, PAGE_STATE)
  if (!s) throw new Error('office page not loaded')
  return s
}
const hasFocus = (a: Inspected) => async (): Promise<boolean> => (await pageState(a)).focus

const scene = (a: Inspected): Promise<SceneSummary> =>
  inPage<SceneSummary>(a, `${CANVAS}.pixelOfficeScene`)

interface RedrawWindow extends RedrawCounts {
  seconds: number
  drawsPerSecond: number
  redrawnRatio: number
  partialRatio: number
}

function redrawBetween(
  a: { redraw: RedrawCounts; now: number },
  b: { redraw: RedrawCounts; now: number }
): RedrawWindow {
  const counts = {
    draws: b.redraw.draws - a.redraw.draws,
    fullDraws: b.redraw.fullDraws - a.redraw.fullDraws,
    ratioSum: b.redraw.ratioSum - a.redraw.ratioSum
  }
  const seconds = (b.now - a.now) / 1000
  const r = (n: number, d = 1000): number => Math.round(n * d) / d
  const ratios = redrawRatios(counts)
  return {
    ...counts,
    ratioSum: r(counts.ratioSum),
    seconds: r(seconds),
    drawsPerSecond: r(counts.draws / seconds),
    redrawnRatio: r(ratios.redrawnRatio, 10_000),
    partialRatio: r(ratios.partialRatio, 10_000)
  }
}

/** `count` CPU samples of `SAMPLE_MS` each of the renderer process. */
async function cpuSamples(pid: number, count: number): Promise<number[]> {
  const samples: number[] = []
  for (let i = 0; i < count; i++) samples.push(await cpuPercent(pid, SAMPLE_MS))
  return samples
}

async function waitForOffice(a: Inspected): Promise<void> {
  await expect
    .poll(async () => (await inPage<string | null>(a, `${CANVAS}?.dataset.loop ?? null`)) ?? null, {
      timeout: 30_000
    })
    .not.toBeNull()
  await inPage(a, INSTRUMENT)
}

async function waitSettled(a: Inspected): Promise<void> {
  await expect
    .poll(
      async () =>
        (await scene(a)).characters
          .filter((c) => c.state !== 'seated' && c.state !== 'atPlace')
          .map((c) => `${c.key}:${c.state}`),
      { timeout: 30_000, message: 'characters still walking' }
    )
    .toEqual([])
}

const results: Record<string, unknown> = {}

test('US-001 AC2/AC3/AC5 + US-003 AC8: unfocused idle office — no draws when nothing animates, 5 resting agents on breaks ≤ 4 % CPU, approval pulse redrawn partially @perf', async () => {
  test.setTimeout(240_000)
  app = await spawnInspected()
  const a = app
  await waitForOffice(a)
  const pid = await rendererPid(a)
  const token = readToken(a.userDataDir)
  await focusOffice(a, hasFocus(a))
  await blurOffice(a, hasFocus(a))

  // AC2: empty office, visible + unfocused → the loop goes idle and nothing is drawn.
  await expect.poll(async () => (await pageState(a)).loop, { timeout: 10_000 }).toBe('idle')
  await sleep(1_000)
  const e0 = await pageState(a)
  await sleep(15_000)
  const e1 = await pageState(a)
  const empty = { seconds: (e1.now - e0.now) / 1000, ticks: e1.ticks - e0.ticks }
  console.log('[office-life US-001 AC2] unfocused, nothing animates:', JSON.stringify(empty))
  results['ac2'] = { ...empty, draws: e1.redraw.draws - e0.redraw.draws }
  expect(e1.vis).toBe('visible')
  expect(e1.focus).toBe(false)
  expect(e1.ticks - e0.ticks).toBe(0)
  expect(e1.redraw.draws - e0.redraw.draws).toBe(0)

  // AC3: five resting agents (main + 4 subagents, seated, no tool), in a 10x project (tenx-board
  // US-001 AC7: the whiteboard row is shown while measuring).
  const cwd = tenxProject()
  expect((await postEvent(a.port, token, hookEvent('SessionStart', { cwd }))).status).toBe(202)
  // tenx-board US-004 AC5: two of them are 10x role subagents (tags drawn while measuring).
  const restingTypes: Record<string, string> = { a: 'sde', b: 'qa-engineer', c: 'Explore', d: 'x' }
  for (const id of ['a', 'b', 'c', 'd']) {
    const body = hookEvent('SubagentStart', {
      cwd,
      agent_id: `sub-${id}`,
      agent_type: restingTypes[id]
    })
    expect((await postEvent(a.port, token, body)).status).toBe(202)
  }
  // The turn is over (session idle): resting in the US-003 sense, so they take breaks.
  expect((await postEvent(a.port, token, hookEvent('Stop', { cwd }))).status).toBe(202)
  await expect.poll(async () => (await pageState(a)).characters, { timeout: 15_000 }).toBe(5)
  await expect
    .poll(async () => (await scene(a)).characters.filter((c) => c.role !== null).length)
    .toBe(2)
  await expect
    .poll(async () => (await scene(a)).board?.rows.map((r) => r.phaseLabel), { timeout: 10_000 })
    .toEqual(['P4 build'])
  expect((await scene(a)).ambient).toMatchObject({ life: true, prefsKnown: true })
  // US-003 AC8: measure while the resting agents take breaks (real routine timings).
  await expect
    .poll(async () => (await scene(a)).characters.some((c) => c.routine !== 'none'), {
      timeout: 40_000,
      intervals: [500],
      message: 'no resting agent took a break'
    })
    .toBe(true)
  await inPage(a, BREAK_SAMPLER)
  const r0 = await pageState(a)
  expect(r0.vis).toBe('visible')
  expect(r0.focus).toBe(false)
  const restingCpu = await cpuSamples(pid, 6)
  const r1 = await pageState(a)
  const breaks = await inPage<BreakCounts>(a, `window.__olBreaks`)
  const resting = {
    cpuSamples: restingCpu,
    cpuMedian: median(restingCpu),
    breaks,
    ...redrawBetween(r0, r1)
  }
  console.log('[office-life US-001 AC3] 5 resting, unfocused:', JSON.stringify(resting))
  results['ac3'] = resting
  // Still visible and unfocused the whole time (an occluded window would stop drawing).
  expect(r1.vis).toBe('visible')
  expect(r1.focus).toBe(false)
  expect(resting.draws).toBeGreaterThan(0)
  // Breaks were going on in the window: someone was away from the desk most of the time and
  // several agents went on a break.
  expect(breaks.samplesOnBreak).toBeGreaterThan(breaks.samples / 2)
  expect(breaks.keys.length).toBeGreaterThanOrEqual(3)
  expect(resting.cpuMedian).toBeLessThanOrEqual(VISIBLE_IDLE_CPU)

  // AC5 measures the pulse alone: Ambient life off ends the breaks (everyone walks back).
  await inPage(a, `window.pixelOffice.setPref('ambientLife', false)`)
  await expect.poll(async () => (await scene(a)).ambient.life).toBe(false)

  // AC5: main waits for an approval → the pulsing marker; only its region is redrawn.
  const edit = hookEvent('PreToolUse', {
    cwd,
    tool_name: 'Edit',
    tool_use_id: 'edit-1',
    tool_input: {}
  })
  expect((await postEvent(a.port, token, edit)).status).toBe(202)
  const prompt = hookEvent('Notification', {
    cwd,
    notification_type: 'permission_prompt',
    message: 'Claude needs your permission to use Edit'
  })
  expect((await postEvent(a.port, token, prompt)).status).toBe(202)
  await expect
    .poll(async () => (await scene(a)).characters.find((c) => c.agentId === 'main')?.attention)
    .toBe('waiting')
  await waitSettled(a)
  await sleep(1_000)
  const p0 = await pageState(a)
  await sleep(10_000)
  const p1 = await pageState(a)
  const pulse = redrawBetween(p0, p1)
  console.log('[office-life US-001 AC5] approval pulse, unfocused:', JSON.stringify(pulse))
  results['ac5'] = pulse
  expect(p1.vis).toBe('visible')
  expect(pulse.draws).toBeGreaterThan(pulse.fullDraws)
  expect(pulse.partialRatio).toBeLessThanOrEqual(PULSE_PARTIAL_RATIO)
  // Full draws only from the 2 s safety net (plus one for slack at the window edges).
  expect(pulse.fullDraws).toBeLessThanOrEqual(Math.ceil(pulse.seconds / 2) + 1)
  console.log('[office-life US-001] results:', JSON.stringify(results))
})

const readPerf = async (a: Inspected): Promise<PerfSnapshot> => {
  const p = await inPage<PerfSnapshot | null>(a, `window.pixelOffice.perf.read()`)
  if (!p) throw new Error('perf probe not attached')
  return p
}

/** Agents in main's state that have no character in the office (empty = caught up). */
const MISSING = `(async () => {
  const state = await window.pixelOffice.getState()
  const scene = ${CANVAS}.pixelOfficeScene
  const present = new Set(scene.characters.map((c) => c.sessionId + '/' + c.agentId))
  const missing = []
  for (const [sid, s] of Object.entries(state.sessions))
    for (const id of Object.keys(s.agents)) if (!present.has(sid + '/' + id)) missing.push(sid + '/' + id)
  return { missing, agents: present.size, overflow: scene.overflow }
})()`

// Counts main's `pixel:state` / `pixel:event` sends to the office window.
const COUNT_SENDS = onWindow(`
  const wc = w.webContents
  if (!wc.__olSends) {
    wc.__olSends = { state: 0, event: 0 }
    const send = wc.send
    wc.send = function (channel, ...args) {
      if (channel === 'pixel:state') wc.__olSends.state++
      if (channel === 'pixel:event') wc.__olSends.event++
      return send.call(this, channel, ...args)
    }
  }`)
const SENDS = `(() => ({ ...${WIN}.webContents.__olSends }))()`

interface Sends {
  state: number
  event: number
}

test('US-001 AC6/AC1/AC4: demo — focused frame p95, unfocused 8 fps with partial redraws, hidden/minimised CPU and no pushes, catch-up on show @perf', async () => {
  test.setTimeout(300_000)
  app = await spawnInspected({ PIXEL_OFFICE_DEMO: '1' })
  const a = app
  await waitForOffice(a)
  await expect.poll(async () => (await pageState(a)).characters, { timeout: 20_000 }).toBe(20)
  const pid = await rendererPid(a)
  await focusOffice(a, hasFocus(a))
  await sleep(1_000)

  // AC6: 20 working characters, focused → frame work p95 ≤ 4 ms (loop's own frame stats).
  const f0 = await readPerf(a)
  await sleep(6_000)
  const f1 = await readPerf(a)
  const frames = f1.draws - f0.draws
  const samples = f1.samples.slice(-Math.min(frames, f1.samples.length))
  const focused = {
    seconds: (f1.at - f0.at) / 1000,
    frames,
    p50: percentile(samples, 0.5),
    p95: percentile(samples, 0.95),
    max: Math.max(0, ...samples),
    characters: f1.characters
  }
  console.log('[office-life US-001 AC6] demo focused:', JSON.stringify(focused))
  results['ac6'] = focused
  expect(f1.characters).toBe(20)
  expect(frames).toBeGreaterThan(60)
  expect(focused.p95).toBeLessThanOrEqual(FRAME_P95_MS)

  // AC1: really unfocused while everything animates → ~8 fps, only dirty regions redrawn.
  await blurOffice(a, hasFocus(a))
  await sleep(1_000)
  const u0 = await pageState(a)
  const q0 = await readPerf(a)
  await sleep(15_000)
  const u1 = await pageState(a)
  const q1 = await readPerf(a)
  const newTicks = u1.ticks - u0.ticks
  const times = u1.tickTimes.slice(-newTicks)
  const gaps = times.slice(1).map((t, i) => t - times[i]!)
  const probe = (p: PerfSnapshot): { redraw: RedrawStats; now: number } => ({
    redraw: p.redraw,
    now: p.at
  })
  const unfocused = {
    ticks: newTicks,
    gapP10: Math.round(percentile(gaps, 0.1)),
    gapMedian: Math.round(median(gaps)),
    gapP90: Math.round(percentile(gaps, 0.9)),
    ...redrawBetween(probe(q0), probe(q1))
  }
  console.log('[office-life US-001 AC1] demo unfocused:', JSON.stringify(unfocused))
  results['ac1'] = unfocused
  expect(u1.vis).toBe('visible')
  expect(u1.focus).toBe(false)
  expect(gaps.length).toBeGreaterThan(80)
  expect(unfocused.gapMedian).toBeGreaterThanOrEqual(100)
  expect(unfocused.gapMedian).toBeLessThanOrEqual(150)
  // The cadence floor holds for nearly every tick (timer slack only).
  expect(unfocused.gapP10).toBeGreaterThanOrEqual(100)
  expect(unfocused.drawsPerSecond).toBeGreaterThan(6)
  expect(unfocused.draws).toBeGreaterThan(unfocused.fullDraws)
  expect(unfocused.partialRatio).toBeLessThanOrEqual(AC1_PARTIAL_RATIO)

  // AC4: hidden / minimised at the demo rate → ≤ 1 % renderer CPU, no state/event pushes;
  // shown again → every current agent is in the office within 1 s.
  await a.evaluate(COUNT_SENDS)
  await sleep(1_000)
  const visibleSends = await a.evaluate<Sends>(SENDS)
  // Sanity: the counter sees the demo's pushes while visible.
  expect(visibleSends.state).toBeGreaterThan(0)
  for (const [name, hide, show, samplesCount] of [
    ['hidden', 'w.hide()', 'w.show(); w.focus()', 6],
    ['minimised', 'w.minimize()', 'w.restore(); w.focus()', 3]
  ] as const) {
    await a.evaluate(onWindow(hide))
    await expect.poll(async () => (await pageState(a)).vis, { timeout: 10_000 }).toBe('hidden')
    await sleep(1_000)
    const s0 = await a.evaluate<Sends>(SENDS)
    const cpu = await cpuSamples(pid, samplesCount)
    const s1 = await a.evaluate<Sends>(SENDS)
    const stillHidden = (await pageState(a)).vis
    const shownAt = Date.now()
    await a.evaluate(onWindow(`${show}; w.moveTop()`))
    let caughtUp: number | undefined
    let last: { missing: string[]; agents: number; overflow: number } | undefined
    await expect
      .poll(
        async () => {
          last = await inPage<{ missing: string[]; agents: number; overflow: number }>(a, MISSING)
          if (last.missing.length === 0) caughtUp = Date.now() - shownAt
          return caughtUp !== undefined
        },
        { timeout: 5_000, intervals: [25] }
      )
      .toBe(true)
    const hidden = {
      cpuSamples: cpu,
      cpuMedian: median(cpu),
      statePushes: s1.state - s0.state,
      eventPushes: s1.event - s0.event,
      catchUpMs: caughtUp,
      agents: last?.agents
    }
    console.log(`[office-life US-001 AC4] demo ${name}:`, JSON.stringify(hidden))
    results[`ac4 ${name}`] = hidden
    expect(stillHidden).toBe('hidden')
    expect(hidden.cpuMedian).toBeLessThanOrEqual(HIDDEN_CPU)
    expect(hidden.statePushes).toBe(0)
    expect(hidden.eventPushes).toBe(0)
    expect(last?.overflow).toBe(0)
    expect(caughtUp!).toBeLessThanOrEqual(CATCH_UP_MS)
    await expect.poll(async () => (await pageState(a)).vis, { timeout: 10_000 }).toBe('visible')
    await sleep(1_000)
  }
  console.log('[office-life US-001] results:', JSON.stringify(results))
})

// US-006 AC3: the rAF callback times (ms) of the ticks that drew since tick `from`.
const DRAW_TICK_MS = (from: number): string =>
  `window.__ol.ticks.slice(${from}).filter((t) => t.drew).map((t) => t.ms)`

test('US-006 AC3: 20 typing characters with sparks and glows — focused and unfocused frame p95 ≤ 4 ms @perf', async () => {
  test.setTimeout(180_000)
  app = await spawnInspected()
  const a = app
  await waitForOffice(a)
  const pid = await rendererPid(a)
  const token = readToken(a.userDataDir)
  const post = async (body: Record<string, unknown>): Promise<void> => {
    expect((await postEvent(a.port, token, body)).status).toBe(202)
  }
  for (const s of ['t1', 't2', 't3', 't4', 't5']) {
    const at = { session_id: s, cwd: `/tmp/${s}` }
    await post(hookEvent('SessionStart', at))
    // tenx-board US-004 AC5: 10 of the 15 subagents are 10x roles (tags drawn), 5 other types.
    const types: Record<string, string> = { a: 'sde', b: 'security-engineer', c: 'x' }
    for (const id of ['a', 'b', 'c']) {
      await post(
        hookEvent('SubagentStart', { ...at, agent_id: `${s}-${id}`, agent_type: types[id] })
      )
    }
    for (const agent of [undefined, `${s}-a`, `${s}-b`, `${s}-c`]) {
      await post(
        hookEvent('PreToolUse', {
          ...at,
          tool_name: 'Edit',
          tool_use_id: `${s}-${agent ?? 'main'}-edit`,
          tool_input: { file_path: `/tmp/${s}/src/app.ts` },
          ...(agent && { agent_id: agent })
        })
      )
    }
  }
  await expect.poll(async () => (await pageState(a)).characters, { timeout: 20_000 }).toBe(20)
  await waitSettled(a)
  await expect
    .poll(async () => (await scene(a)).characters.filter((c) => c.anim === 'type').length)
    .toBe(20)
  await expect.poll(async () => (await scene(a)).characters.filter((c) => c.tag).length).toBe(10)
  await focusOffice(a, hasFocus(a))
  await sleep(1_000)

  // Focused: every tick that drew, its rAF callback time (step + draw).
  const t0 = await pageState(a)
  const effects: { particles: number; glows: number }[] = []
  for (let i = 0; i < 6; i++) {
    await sleep(1_000)
    effects.push((await scene(a)).effects)
  }
  const t1 = await pageState(a)
  const work = await inPage<number[]>(a, DRAW_TICK_MS(t0.ticks))
  const focused = {
    ticks: t1.ticks - t0.ticks,
    frames: work.length,
    p50: Math.round(percentile(work, 0.5) * 100) / 100,
    p95: Math.round(percentile(work, 0.95) * 100) / 100,
    max: Math.round(Math.max(0, ...work) * 100) / 100,
    effects,
    ...redrawBetween(t0, t1)
  }
  console.log('[office-life US-006 AC3] 20 typing, focused:', JSON.stringify(focused))
  results['us006 focused'] = focused
  expect(t1.focus).toBe(true)
  expect(focused.frames).toBeGreaterThan(20)
  for (const e of effects) {
    expect(e.glows).toBe(20)
    expect(e.particles).toBeGreaterThan(0)
  }
  expect(focused.p95).toBeLessThanOrEqual(FRAME_P95_MS)

  // Unfocused: the ambient cadence with only small rects redrawn; CPU reported.
  await blurOffice(a, hasFocus(a))
  await sleep(1_000)
  const u0 = await pageState(a)
  const cpu = await cpuSamples(pid, 3)
  const u1 = await pageState(a)
  const uwork = await inPage<number[]>(a, DRAW_TICK_MS(u0.ticks))
  const unfocused = {
    cpuSamples: cpu,
    cpuMedian: median(cpu),
    p95: Math.round(percentile(uwork, 0.95) * 100) / 100,
    ...redrawBetween(u0, u1)
  }
  console.log('[office-life US-006 AC3] 20 typing, unfocused:', JSON.stringify(unfocused))
  results['us006 unfocused'] = unfocused
  expect(u1.vis).toBe('visible')
  expect(u1.focus).toBe(false)
  expect(unfocused.draws).toBeGreaterThan(0)
  expect(unfocused.p95).toBeLessThanOrEqual(FRAME_P95_MS)

  // Reference without sparks (Ambient life off; glows stay): what the sparks add, reported.
  await inPage(a, `window.pixelOffice.setPref('ambientLife', false)`)
  await expect.poll(async () => (await scene(a)).ambient.life).toBe(false)
  await focusOffice(a, hasFocus(a))
  await sleep(1_000)
  const n0 = await pageState(a)
  await sleep(6_000)
  const n1 = await pageState(a)
  const nwork = await inPage<number[]>(a, DRAW_TICK_MS(n0.ticks))
  const noSparks = {
    frames: nwork.length,
    p50: Math.round(percentile(nwork, 0.5) * 100) / 100,
    p95: Math.round(percentile(nwork, 0.95) * 100) / 100,
    effects: (await scene(a)).effects,
    ...redrawBetween(n0, n1)
  }
  console.log('[office-life US-006 AC3] 20 typing, no sparks, focused:', JSON.stringify(noSparks))
  results['us006 no sparks'] = noSparks
  expect(noSparks.effects).toEqual({ particles: 0, glows: 20 })
  console.log('[office-life US-006] results:', JSON.stringify(results))
})

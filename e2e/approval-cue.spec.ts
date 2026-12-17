// glanceability US-001: the approval cue in the built app (isolated userData, real hook events
// over TCP). A blocked character shows a pulsing `!` marker, its cluster's floor is tinted in the
// reserved highlight colour, the wait age (then `stale?`) follows the nameplate, the status bar
// shows `N waiting`; everything clears within one snapshot when the wait ends. The pulse keeps
// animating unfocused (15 fps) while the loop sleeps between changes, and the renderer stays
// within the idle CPU budget with 20 seated characters + 1 waiting.
// Screenshots: .10x/evidence/glanceability/US-001-*.png; numbers: US-001-perf.json.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { _electron as electron, expect, test, type Locator, type Page } from '@playwright/test'
import { STALE_WAIT_MS } from '../src/shared/attention'
import type { Pose } from '../src/renderer/engine/characters'
import { clusterTintRect, markerPosition } from '../src/renderer/engine/cues'
import { HIGHLIGHT, HIGHLIGHT_LIGHT } from '../src/renderer/engine/palette'
import { paintFloorOnly, paintRoom } from '../src/renderer/engine/room'
import type { SceneSummary } from '../src/renderer/engine/scene'
import {
  appEnv,
  freePort,
  launchApp,
  listeningStatus,
  makeUserDataDir,
  postEvent,
  projectRoot,
  readToken,
  socketPathOf,
  waitSettled,
  type LaunchedApp
} from './helpers'

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'glanceability')
/** The office-renderer idle budget (glanceability AC4); measured and recorded in US-001-perf.json. */
const IDLE_CPU_BUDGET_PCT = 2
/**
 * Regression ceiling the gate enforces. Four draws/s (the 2 Hz pulse) cost a per-frame
 * Chromium price, not a scene-size one (21 idle characters without a wait cost the same), and
 * the measured CPU varies between runs (below), so a hard 2 % gate flakes; the structural budget
 * (≤ 4 draws/s, design §6) is asserted exactly instead.
 * Maintenance US-009 re-baseline (2.5 % → 3.5 %): with no code change the same scene (test alone,
 * 4 draws/s in every run) is bimodal per run — focused medians cluster at 0.8–1.8 % or at
 * 2.4–2.8 % (QA 2026-12-17, 13 runs: median 1.6 %, 3 runs at 2.6 %, independent of load
 * average; 6 more runs: 2.6 / 2.8 / 2.4 / 2.6 / 2.8 / 2.6 %), and US-006 QA measured 2.6 /
 * 3.4 % on a clean HEAD build. The windows of a run mostly sit in the same mode (e.g. 2.8 / 2.6 /
 * 2.6; one run had 2.8 / 2.8 / 1.8), so a lower quantile over more windows would not reliably
 * remove it. 3.5 % clears the worst observed value and stays under the office-life idle budget
 * of 4 %. The precise regression guard is the structural check below (≤ 4.3 draws/s, ≤ 9
 * ticks/s, asserted exactly), which does not depend on CPU: a renderer that stops sleeping
 * between frames breaks it whatever the CPU reading (a QA mutation failed CPU, ticks and draws
 * together; unfocused, where ticks are capped at 8 fps, the draws check catches it).
 */
const IDLE_CPU_CEILING_PCT = 3.5

let launched: LaunchedApp | undefined
let token = ''
const errors: string[] = []

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
  expect(errors).toEqual([])
})

async function start(): Promise<Page> {
  errors.length = 0
  launched = await launchApp()
  const window = await launched.app.firstWindow()
  window.on('pageerror', (error) => errors.push(String(error)))
  window.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(launched.userDataDir))
  )
  token = readToken(launched.userDataDir)
  await window.setViewportSize({ width: 1000, height: 640 }).catch(() => undefined)
  return window
}

const canvas = (window: Page): Locator => window.getByTestId('office-canvas')
const chip = (window: Page): Locator => window.getByTestId('waiting-chip')
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

async function send(body: Record<string, unknown>): Promise<void> {
  expect((await postEvent(launched!.port, token, body)).status).toBe(202)
}

/** Shaped like the real Claude Code captures (event-ingest US-008). */
function ev(
  name: string,
  sessionId: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    hook_event_name: name,
    session_id: sessionId,
    cwd: `/Users/dev/work/${sessionId}`,
    permission_mode: 'default',
    ...extra
  }
}

const bash = (sessionId: string, id: string, agentId?: string): Record<string, unknown> =>
  ev('PreToolUse', sessionId, {
    tool_name: 'Bash',
    tool_use_id: id,
    tool_input: { command: 'rm -rf build' },
    ...(agentId && { agent_id: agentId, agent_type: 'helper' })
  })
const permission = (sessionId: string): Record<string, unknown> =>
  ev('Notification', sessionId, {
    notification_type: 'permission_prompt',
    message: 'Claude needs your permission to use Bash'
  })

function scene(window: Page): Promise<SceneSummary> {
  return canvas(window).evaluate(
    (el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene
  )
}

type Char = SceneSummary['characters'][number]

async function setClockOffset(window: Page, ms: number): Promise<void> {
  await canvas(window).evaluate((el, offset) => {
    ;(
      el as unknown as { pixelOfficeSetClockOffset: (ms: number) => void }
    ).pixelOfficeSetClockOffset(offset)
  }, ms)
}

/** Colour (#rrggbb) of world pixel (wx, wy) on the visible world canvas. */
function worldPixel(window: Page, wx: number, wy: number): Promise<string> {
  return canvas(window).evaluate(
    (el, [x, y]) => {
      const c = el as HTMLCanvasElement
      const s = Number(c.dataset['scale'])
      const d = c
        .getContext('2d')!
        .getImageData(Math.floor((x + 0.5) * s), Math.floor((y + 0.5) * s), 1, 1).data
      return `#${[d[0], d[1], d[2]].map((v) => v!.toString(16).padStart(2, '0')).join('')}`
    },
    [wx, wy] as const
  )
}

/**
 * A world pixel inside the marker's fill that frame 0 paints in HIGHLIGHT and frame 1 (lighter,
 * 1 px higher) in HIGHLIGHT_LIGHT: column 2, row 2 of frame 0.
 */
function markerProbe(c: Char): { x: number; y: number } {
  const at = markerPosition({ x: c.x, y: c.y, pose: c.pose as Pose }, 0)
  return { x: at.x + 2, y: at.y + 2 }
}

/** A bare-floor pixel on the bottom edge of a cluster's tint rect (solid highlight when tinted). */
function tintProbe(cluster: number): { x: number; y: number } {
  const rect = clusterTintRect(cluster)!
  const room = paintRoom()
  const floor = paintFloorOnly()
  const y = rect.y + rect.h - 1
  for (let x = rect.x + 4; x < rect.x + rect.w - 4; x++) {
    const i = (y * room.width + x) * 4
    if ([0, 1, 2].every((k) => room.data[i + k] === floor.data[i + k])) return { x, y }
  }
  throw new Error(`no bare floor on the tint edge of cluster ${cluster}`)
}

const intersects = (
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number }
): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

/** office-renderer QA invariants: labels apart, tool bubbles off labels/bubbles, inside. */
function layoutProblems(s: SceneSummary): string[] {
  const problems: string[] = []
  const v = s.view!
  for (const l of s.labels) {
    for (const o of s.labels)
      if (o !== l && intersects(l, o)) problems.push(`label ${l.sessionId} x ${o.sessionId}`)
  }
  for (const b of s.bubbles) {
    if (b.x < 0 || b.y < 0 || b.x + b.w > v.width || b.y + b.h > v.height) {
      problems.push(`${b.key} outside the canvas`)
    }
    if (b.kind === 'approval') continue
    for (const l of s.labels) if (intersects(b, l)) problems.push(`${b.key} over ${l.sessionId}`)
    for (const o of s.bubbles) if (o !== b && intersects(b, o)) problems.push(`${b.key} x ${o.key}`)
  }
  for (const c of s.characters) {
    if (c.raisedHand && !s.bubbles.some((b) => b.key === c.key && b.kind === 'approval')) {
      problems.push(`raised ${c.key} without approval bubble`)
    }
  }
  return problems
}

/** Emulated blur (Playwright keeps `document.hasFocus()` true; see demo.spec AC3). */
async function blur(window: Page): Promise<void> {
  await window.evaluate(() => {
    document.hasFocus = () => false
    globalThis.dispatchEvent(new Event('blur'))
  })
}

/** Samples a world pixel in the page every `everyMs` for `ms`; returns the colours seen. */
function samplePixel(
  window: Page,
  probe: { x: number; y: number },
  ms: number,
  everyMs = 25
): Promise<string[]> {
  return canvas(window).evaluate(
    (el, [x, y, total, every]) =>
      new Promise<string[]>((done) => {
        const c = el as HTMLCanvasElement
        const ctx = c.getContext('2d')!
        const out: string[] = []
        const started = performance.now()
        const timer = setInterval(() => {
          const s = Number(c.dataset['scale'])
          const d = ctx.getImageData(
            Math.floor((x + 0.5) * s),
            Math.floor((y + 0.5) * s),
            1,
            1
          ).data
          out.push(`#${[d[0], d[1], d[2]].map((v) => v!.toString(16).padStart(2, '0')).join('')}`)
          if (performance.now() - started >= total) {
            clearInterval(timer)
            done(out)
          }
        }, every)
      }),
    [probe.x, probe.y, ms, everyMs] as const
  )
}

const transitions = (colours: string[]): number =>
  colours.reduce((n, colour, i) => (i > 0 && colour !== colours[i - 1] ? n + 1 : n), 0)

/** CPU seconds (user+sys) of a process, from ps (centisecond resolution). */
function cpuSeconds(pid: number): number {
  const out = execFileSync('ps', ['-o', 'time=', '-p', String(pid)], { encoding: 'utf8' }).trim()
  return out
    .split(':')
    .map(Number)
    .reduce((acc, part) => acc * 60 + part, 0)
}

async function cpuPercent(pid: number, ms: number): Promise<number> {
  const a = cpuSeconds(pid)
  const t = Date.now()
  await sleep(ms)
  return Math.round(((cpuSeconds(pid) - a) / ((Date.now() - t) / 1000)) * 1000) / 10
}

const report: Record<string, unknown> = {}
/**
 * Merges this process's results into the evidence file: the parallel and @perf phases run in
 * different processes, so each keeps the other's keys (maintenance US-003 QA m2).
 */
function writeReport(): void {
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  const file = join(EVIDENCE_DIR, 'US-001-perf.json')
  let previous: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      previous = parsed as Record<string, unknown>
    }
  } catch {
    // Missing or unreadable: start fresh.
  }
  writeFileSync(file, `${JSON.stringify({ ...previous, ...report }, null, 2)}\n`)
}

// ---------------------------------------------------------------------------------------------

test('AC1-AC3/AC5: marker on the blocked character only, floor tint, age → stale?, chip; all clear on the next prompt', async () => {
  test.setTimeout(120_000)
  const window = await start()
  // cue-a: main + a subagent; the subagent's Bash waits for approval (scope: the subagent).
  await send(ev('SessionStart', 'cue-a'))
  await send(ev('SubagentStart', 'cue-a', { agent_id: 'helper-1', agent_type: 'helper' }))
  await send(bash('cue-a', 'b1', 'helper-1'))
  await send(
    ev('Notification', 'cue-a', {
      notification_type: 'permission_prompt',
      message: 'Claude needs your permission to use Bash',
      agent_id: 'helper-1'
    })
  )
  // cue-b: busy, not waiting.
  await send(ev('SessionStart', 'cue-b'))
  await send(bash('cue-b', 'b2'))
  await expect(canvas(window)).toHaveAttribute('data-characters', '3')
  await waitSettled(window)
  await expect(chip(window)).toHaveText('1 waiting')

  // AC1: the marker is on exactly the scoped character.
  await expect
    .poll(async () =>
      Object.fromEntries((await scene(window)).characters.map((c) => [c.key, c.attention]))
    )
    .toEqual({ 'cue-a/main': null, 'cue-a/helper-1': 'waiting', 'cue-b/main': null })
  let s = await scene(window)
  const blocked = s.characters.find((c) => c.key === 'cue-a/helper-1')!
  const calm = s.characters.find((c) => c.key === 'cue-b/main')!
  const probe = markerProbe(blocked)
  await expect
    .poll(() => worldPixel(window, probe.x, probe.y))
    .toMatch(new RegExp(`^(${HIGHLIGHT}|${HIGHLIGHT_LIGHT})$`))
  const calmProbe = markerProbe(calm)
  expect([HIGHLIGHT, HIGHLIGHT_LIGHT]).not.toContain(
    await worldPixel(window, calmProbe.x, calmProbe.y)
  )
  // Floor tint on the waiting cluster only.
  const tintA = tintProbe(blocked.cluster)
  const tintB = tintProbe(calm.cluster)
  expect(await worldPixel(window, tintA.x, tintA.y)).toBe(HIGHLIGHT)
  expect(await worldPixel(window, tintB.x, tintB.y)).not.toBe(HIGHLIGHT)

  // AC2: the age follows the waiting session's nameplate only.
  const waitOf = (sum: SceneSummary, id: string): string | undefined =>
    (sum.labels.find((l) => l.sessionId === id) as { wait?: string } | undefined)?.wait
  expect(waitOf(s, 'cue-a')).toMatch(/^· 0:\d\d$/)
  expect(waitOf(s, 'cue-b')).toBeUndefined()
  expect(s.labels.find((l) => l.sessionId === 'cue-a')?.text).toBe('cue-a')
  expect(layoutProblems(s)).toEqual([])

  // AC3: the chip uses the highlight colour.
  const colour = await chip(window).evaluate((el) => getComputedStyle(el).color)
  expect(colour).toBe('rgb(255, 159, 28)')
  // The status line itself is unchanged.
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched!.port, socketPathOf(launched!.userDataDir))
  )

  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await window.screenshot({ path: join(EVIDENCE_DIR, 'US-001-cue.png') })

  // Minutes later, then stale (≥ 10 min): the label changes without any new event.
  await setClockOffset(window, 3 * 60_000)
  await expect.poll(async () => waitOf(await scene(window), 'cue-a')).toBe('· 3m')
  await setClockOffset(window, STALE_WAIT_MS)
  await expect.poll(async () => waitOf(await scene(window), 'cue-a')).toBe('· 10m stale?')
  s = await scene(window)
  expect(layoutProblems(s)).toEqual([])
  await window.screenshot({ path: join(EVIDENCE_DIR, 'US-001-cue-stale.png') })
  await setClockOffset(window, 0)

  // AC5: the next prompt ends the wait — marker, tint, age and chip go with that snapshot.
  await send(ev('UserPromptSubmit', 'cue-a', { prompt: 'continue' }))
  await expect
    .poll(
      async () => {
        const now = await scene(window)
        return {
          attention: now.characters.find((c) => c.key === 'cue-a/helper-1')?.attention ?? null,
          wait: waitOf(now, 'cue-a') ?? null
        }
      },
      { timeout: 1_000, intervals: [20] }
    )
    .toEqual({ attention: null, wait: null })
  await expect(chip(window)).toHaveCount(0, { timeout: 1_000 })
  expect([HIGHLIGHT, HIGHLIGHT_LIGHT]).not.toContain(await worldPixel(window, probe.x, probe.y))
  expect(await worldPixel(window, tintA.x, tintA.y)).not.toBe(HIGHLIGHT)
  await window.screenshot({ path: join(EVIDENCE_DIR, 'US-001-cleared.png') })
})

test('AC4: the pulse animates (≥ 2 Hz) unfocused and while otherwise idle; the loop sleeps between changes @perf', async () => {
  test.setTimeout(90_000)
  const window = await start()
  // One idle seated character, waiting (main blocked, no tool animation besides the hand).
  await send(ev('SessionStart', 'pulse'))
  await send(permission('pulse'))
  await expect(canvas(window)).toHaveAttribute('data-characters', '1')
  await waitSettled(window)
  await expect(chip(window)).toHaveText('1 waiting')
  const c = (await scene(window)).characters[0]!
  expect(c.attention).toBe('waiting')
  const probe = markerProbe(c)

  for (const focus of ['focused', 'unfocused'] as const) {
    if (focus === 'unfocused') {
      await blur(window)
      await sleep(300)
    }
    const colours = await samplePixel(window, probe, 2_000)
    const flips = transitions(colours)
    const states: string[] = []
    for (let i = 0; i < 10; i++) {
      states.push((await canvas(window).getAttribute('data-loop')) ?? '')
      await sleep(30)
    }
    report[`pulse-${focus}`] = { samples: colours.length, flips, states }
    writeReport()
    console.log(`[US-001 pulse ${focus}]`, JSON.stringify({ flips, states }))
    // 2 s at 4 flips/s = 8; allow sampling jitter.
    expect(new Set(colours)).toEqual(new Set([HIGHLIGHT, HIGHLIGHT_LIGHT]))
    expect(flips).toBeGreaterThanOrEqual(6)
    expect(flips).toBeLessThanOrEqual(10)
    // Between flips the loop sleeps (a timer, no rAF ticking).
    expect(states).toContain('sleeping')
  }
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await window.screenshot({ path: join(EVIDENCE_DIR, 'US-001-pulse-unfocused.png') })
})

test('AC4: idle CPU within budget with 20 seated characters + 1 waiting @perf', async () => {
  test.setTimeout(150_000)
  const window = await start()
  // 5 idle sessions × (main + 3 subagents) = 20 seated, plus a 6th session whose main waits.
  for (let i = 0; i < 5; i++) {
    const s = `idle-${i}`
    await send(ev('SessionStart', s))
    for (const a of ['a1', 'a2', 'a3']) {
      await send(ev('SubagentStart', s, { agent_id: `${s}-${a}`, agent_type: 'helper' }))
    }
  }
  await send(ev('SessionStart', 'waiter'))
  await send(permission('waiter'))
  await expect(canvas(window)).toHaveAttribute('data-characters', '21', { timeout: 20_000 })
  await waitSettled(window, 60_000)
  await expect(chip(window)).toHaveText('1 waiting')
  const s = await scene(window)
  expect(s.characters.filter((c) => c.attention === 'waiting').map((c) => c.key)).toEqual([
    'waiter/main'
  ])
  expect(s.characters.every((c) => c.state === 'seated')).toBe(true)
  expect(layoutProblems(s)).toEqual([])

  const pid = await launched!.app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.webContents.getOSProcessId()
  )
  // Settle-down after the burst of events and the walk-in (JIT, GC, sprite caches): measured
  // windows right after setup read several % higher than the steady state.
  await sleep(6_000)
  // rAF callbacks counted in the page (demo.spec AC2); frames with the world renderer's own draw
  // counter (scene-probe getter), not drawImage calls: since office-life US-001 a partial redraw
  // uploads one rect per drawImage, or none when no pixel changed (demo-qa.spec).
  await window.evaluate(() => {
    const g = globalThis as unknown as Window & { __cue: { raf: number } }
    g.__cue = { raf: 0 }
    const raf = g.requestAnimationFrame.bind(g)
    g.requestAnimationFrame = (cb: FrameRequestCallback): number =>
      raf((t: number) => {
        g.__cue.raf++
        cb(t)
      })
  })
  const perfRead = (): Promise<{ ticks: number; draws: number; at: number }> =>
    window.evaluate(() => {
      const c = (globalThis as unknown as { __cue: { raf: number } }).__cue
      const world = document.querySelector('[data-testid="office-canvas"]') as unknown as {
        pixelOfficeDrawStats: { draws: number }
      }
      return { ticks: c.raf, draws: world.pixelOfficeDrawStats.draws, at: performance.now() }
    })
  const results: Record<string, unknown> = {}
  for (const focus of ['focused', 'unfocused'] as const) {
    if (focus === 'unfocused') {
      await blur(window)
      await sleep(2_000)
    }
    const a = await perfRead()
    // Three 5 s windows; the median is compared with the budget (ps has 10 ms resolution).
    const windows: number[] = []
    for (let i = 0; i < 3; i++) windows.push(await cpuPercent(pid, 5_000))
    const b = await perfRead()
    const seconds = (b.at - a.at) / 1000
    results[focus] = {
      rendererCpuPct: [...windows].sort((x, y) => x - y)[1],
      rendererCpuWindows: windows,
      ticksPerSecond: Math.round(((b.ticks - a.ticks) / seconds) * 10) / 10,
      drawsPerSecond: Math.round(((b.draws - a.draws) / seconds) * 10) / 10
    }
  }
  report['idle20plus1'] = results
  writeReport()
  console.log('[US-001 idle 20 + 1 waiting]', JSON.stringify(results))
  await window.screenshot({ path: join(EVIDENCE_DIR, 'US-001-idle-20-plus-1.png') })
  for (const focus of ['focused', 'unfocused'] as const) {
    const r = results[focus] as {
      rendererCpuPct: number
      ticksPerSecond: number
      drawsPerSecond: number
    }
    if (r.rendererCpuPct > IDLE_CPU_BUDGET_PCT) {
      console.log(`[US-001 idle] ${focus}: ${r.rendererCpuPct} % is above the 2 % budget`)
    }
    expect(r.rendererCpuPct, focus).toBeLessThanOrEqual(IDLE_CPU_CEILING_PCT)
    // Design §6: ≤ 4 draws/s for the pulse (+ the age rides on those draws); the loop sleeps
    // between them (about one tick per draw), nowhere near continuous 60 fps.
    expect(r.drawsPerSecond, focus).toBeLessThanOrEqual(4.3)
    expect(r.ticksPerSecond, focus).toBeLessThanOrEqual(9)
  }
})

/** The drawer toggle (≡) in overlay device px: tool bubbles must not sit under it (m20). */
const toggleBox = (window: Page): Promise<{ x: number; y: number; w: number; h: number }> =>
  window.evaluate(() => {
    const o = document.querySelector('[data-testid="office-overlay"]')!.getBoundingClientRect()
    const t = document.querySelector('.drawer-toggle')!.getBoundingClientRect()
    const d = devicePixelRatio
    return { x: (t.left - o.left) * d, y: (t.top - o.top) * d, w: t.width * d, h: t.height * d }
  })

for (const dpr of ['1', '2']) {
  test(`dpr ${dpr}: waiting nameplates (age, stale?) keep the overlay invariants at every size`, async () => {
    test.setTimeout(180_000)
    errors.length = 0
    const userDataDir = makeUserDataDir()
    const port = await freePort()
    const app = await electron.launch({
      args: [`--force-device-scale-factor=${dpr}`, projectRoot],
      cwd: projectRoot,
      env: appEnv(userDataDir, port)
    })
    let disposed = false
    launched = {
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
    const window = await app.firstWindow()
    window.on('pageerror', (error) => errors.push(String(error)))
    window.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text())
    })
    await expect(window.getByRole('status')).toContainText('listening on')
    token = readToken(userDataDir)
    // 8 sessions with long project names, main + a subagent each, all busy; 4 wait (main).
    for (let i = 0; i < 8; i++) {
      const id = `lay-${i}`
      const cwd = `/Users/dev/work/${'very-long-project-name-'.repeat(2)}${i}`
      await send({ ...ev('SessionStart', id), cwd })
      await send({ ...ev('SubagentStart', id, { agent_id: `${id}-s`, agent_type: 'helper' }), cwd })
      await send({ ...bash(id, `${id}-b`), cwd })
      await send({
        ...ev('PreToolUse', id, {
          tool_name: 'Edit',
          tool_use_id: `${id}-e`,
          tool_input: { file_path: '/x/src/components/long-component-name.tsx' },
          agent_id: `${id}-s`,
          agent_type: 'helper'
        }),
        cwd
      })
      if (i % 2 === 0) await send({ ...permission(id), cwd })
    }
    await expect(canvas(window)).toHaveAttribute('data-characters', '16', { timeout: 20_000 })
    await waitSettled(window, 60_000)
    await expect(chip(window)).toHaveText('4 waiting')
    const problems: string[] = []
    const rows: Record<string, unknown>[] = []
    for (const offset of [0, 65 * 60_000]) {
      await setClockOffset(window, offset)
      for (const [cw, ch] of [
        [496, 320],
        [640, 420],
        [1000, 640],
        [1440, 900]
      ] as const) {
        await app.evaluate(
          ({ BrowserWindow }, size) =>
            BrowserWindow.getAllWindows()[0]!.setContentSize(size[0], size[1]),
          [cw, ch]
        )
        await sleep(400)
        const s = await scene(window)
        const where = `${cw}x${ch}@${s.view!.dpr} +${offset / 60_000}m`
        const toggle = await toggleBox(window)
        for (const p of layoutProblems(s)) problems.push(`${where}: ${p}`)
        for (const b of s.bubbles) {
          if (b.kind === 'tool' && intersects(b, toggle))
            problems.push(`${where}: ${b.key} under toggle`)
        }
        for (const l of s.labels) {
          if (intersects(l, toggle)) problems.push(`${where}: label ${l.sessionId} under toggle`)
        }
        const waits = s.labels
          .map((l) => (l as { wait?: string }).wait)
          .filter((w): w is string => Boolean(w))
        if (waits.length !== 4) problems.push(`${where}: ${waits.length} wait labels`)
        if (offset > 0 && !waits.every((w) => w.includes('stale?') || /^\d+h/.test(w))) {
          problems.push(`${where}: not stale ${JSON.stringify(waits)}`)
        }
        rows.push({
          size: `${cw}x${ch}`,
          dpr: s.view!.dpr,
          scale: s.view!.scale,
          offsetMin: offset / 60_000,
          waits,
          approvals: s.bubbles.filter((b) => b.kind === 'approval').length,
          bubbles: s.bubbles.length
        })
        if (cw === 496 || cw === 1000) {
          mkdirSync(EVIDENCE_DIR, { recursive: true })
          await window.getByTestId('office-view').screenshot({
            path: join(
              EVIDENCE_DIR,
              `US-001-layout-dpr${dpr}-${cw}x${ch}-${offset ? 'stale' : 'fresh'}.png`
            )
          })
        }
      }
    }
    report[`layout-dpr${dpr}`] = rows
    writeReport()
    expect(problems).toEqual([])
    // Every raised hand has its approval bubble (layoutProblems); at least one per waiting session.
    for (const r of rows) expect(r['approvals']).toBeGreaterThanOrEqual(4)
  })
}

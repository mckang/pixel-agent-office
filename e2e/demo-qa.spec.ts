// QA (office-renderer US-006): gaps beyond e2e/demo.spec.ts, observed with Chromium's normal
// backgrounding and real window focus (the built app spawned directly and driven over the Node
// inspector, as in e2e/office-qa.spec.ts — Playwright's Electron loader emulates focus and
// disables backgrounding):
// - AC2: frame work with 20 demo characters measured independently of the loop's own stats
//   (wall time of every requestAnimationFrame callback, plus Long Animation Frame entries), and
//   the renderer process CPU with idle characters vs the empty office vs the demo.
// - AC2/m8: a snapshot that arrives while the loop sleeps until a later sprite frame is drawn
//   promptly (event POST → changed frame on the canvas), focused and really unfocused.
// - AC3: a real blur (another window takes the focus) → ≤ 15 fps; focus back → normal rate.
// - ADR-000 hidden: hide()/minimize() with 20 animating characters → stopped, nothing drawn.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import {
  appEnv,
  freePort,
  hookEvent,
  localFetch,
  makeUserDataDir,
  postEvent,
  projectRoot,
  readToken
} from './helpers'

interface Inspected {
  child: ChildProcess
  ws: WebSocket
  userDataDir: string
  port: number
  evaluate: <T>(expression: string) => Promise<T>
}

let inspected: Inspected | undefined

test.afterEach(async () => {
  if (!inspected) return
  const { child, ws, userDataDir } = inspected
  inspected = undefined
  ws.close()
  if (child.exitCode === null && child.signalCode === null) {
    const exited = new Promise<void>((done) => child.once('exit', () => done()))
    child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 5_000)
    await exited
    clearTimeout(timer)
  }
  rmSync(userDataDir, { recursive: true, force: true })
})

async function spawnInspected(env: Record<string, string> = {}): Promise<Inspected> {
  const electronBin = createRequire(join(projectRoot, 'package.json'))('electron') as string
  const userDataDir = makeUserDataDir()
  const port = await freePort()
  const child = spawn(electronBin, ['--inspect=0', projectRoot], {
    cwd: projectRoot,
    env: { ...appEnv(userDataDir, port), ...env },
    stdio: ['ignore', 'ignore', 'pipe']
  })
  const wsUrl = await new Promise<string>((resolve, reject) => {
    let buffer = ''
    const timer = setTimeout(() => reject(new Error(`no inspector URL: ${buffer}`)), 20_000)
    child.stderr!.on('data', (chunk: Buffer) => {
      buffer += chunk.toString()
      const match = buffer.match(/Debugger listening on (ws:\/\/\S+)/)
      if (match) {
        clearTimeout(timer)
        resolve(match[1]!)
      }
    })
  })
  await expect
    .poll(
      async () => (await localFetch(`http://127.0.0.1:${port}/health`).catch(() => null))?.status,
      { timeout: 20_000 }
    )
    .toBe(200)
  const ws = new WebSocket(wsUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve)
    ws.addEventListener('error', reject)
  })
  let nextId = 0
  const pending = new Map<number, (message: { result?: unknown; error?: unknown }) => void>()
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data)) as {
      id?: number
      result?: unknown
      error?: unknown
    }
    if (message.id !== undefined) pending.get(message.id)?.(message)
  })
  const evaluate = async <T>(expression: string): Promise<T> => {
    const id = ++nextId
    const reply = new Promise<{ result?: unknown; error?: unknown }>((done) =>
      pending.set(id, done)
    )
    ws.send(
      JSON.stringify({
        id,
        method: 'Runtime.evaluate',
        params: { expression, includeCommandLineAPI: true, awaitPromise: true, returnByValue: true }
      })
    )
    const message = (await Promise.race([
      reply,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`inspector timeout: ${expression.slice(0, 80)}`)), 8_000)
      )
    ])) as {
      result?: { result?: { value?: T }; exceptionDetails?: unknown }
      error?: unknown
    }
    if (message.error || message.result?.exceptionDetails) {
      throw new Error(JSON.stringify(message.error ?? message.result?.exceptionDetails))
    }
    return message.result!.result!.value as T
  }
  inspected = { child, ws, userDataDir, port, evaluate }
  return inspected
}

const WIN = `require('electron').BrowserWindow.getAllWindows().find((w) => !w.__qaOther)`

/** Runs `code` (an expression) in the office page. */
function inPage<T>(app: Inspected, code: string): Promise<T> {
  return app.evaluate<T>(`(async () => {
    const w = ${WIN}
    if (!w || w.webContents.isLoading()) return null
    return w.webContents.executeJavaScript(${JSON.stringify(code)})
  })()`)
}

const onWindow = (code: string): string => `(() => { const w = ${WIN}; ${code}; return true })()`

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

// Instruments the page: wall time of every rAF callback (the loop's whole tick), whether it drew
// (the world renderer's draw counter moved), the epoch time of every draw, and LoAF entries.
// QA office-life US-001: draws were counted as drawImage calls on the office canvas; with partial
// redraws a frame uploads one rect per call, or none when no pixel changed, so a frame drawn on
// time with nothing visible to upload looked like a late draw (unfocused latency 300–700 ms).
// The renderer's own counter (scene-probe getter) counts each drawn frame once.
const INSTRUMENT = `(() => {
  const w = window
  if (w.__qa) return true
  const qa = (w.__qa = { ticks: [], drawsAt: [], loaf: [], states: [] })
  // Snapshot arrivals in the page (a second onState subscriber), with main's current tool.
  w.pixelOffice.onState((s) => {
    const session = s && s.sessions && s.sessions['e2e-session']
    const main = session && session.agents && session.agents.main
    const list = (main && main.activities) || []
    qa.states.push({ at: performance.timeOrigin + performance.now(), tool: list.length ? list[list.length - 1].tool : null })
  })
  const canvas = document.querySelector('[data-testid="office-canvas"]')
  const raf = w.requestAnimationFrame.bind(w)
  w.requestAnimationFrame = (cb) => raf((t) => {
    const before = canvas.pixelOfficeDrawStats.draws
    const begin = performance.now()
    cb(t)
    const drew = canvas.pixelOfficeDrawStats.draws > before
    if (drew) qa.drawsAt.push(performance.timeOrigin + performance.now())
    qa.ticks.push({ at: begin, ms: performance.now() - begin, drew })
  })
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) qa.loaf.push({ at: e.startTime, ms: e.duration })
    }).observe({ type: 'long-animation-frame' })
  } catch {}
  return true
})()`

interface QaSample {
  at: number
  ms: number
  drew: boolean
}
interface QaState {
  ticks: QaSample[]
  drawsAt: number[]
  loaf: { at: number; ms: number }[]
  states: { at: number; tool: string | null }[]
  now: number
  focus: boolean
  vis: string
  loop: string
  characters: number
}

const QA_STATE = `(() => {
  const c = document.querySelector('[data-testid="office-canvas"]')
  const qa = window.__qa
  return { ticks: qa.ticks.slice(), drawsAt: qa.drawsAt.slice(), loaf: qa.loaf.slice(),
           states: qa.states.slice(), now: performance.now(), focus: document.hasFocus(), vis: document.visibilityState,
           loop: c.dataset.loop, characters: Number(c.dataset.characters) }
})()`

const qaState = (app: Inspected): Promise<QaState> => inPage<QaState>(app, QA_STATE)

function percentile(values: number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  if (sorted.length === 0) return 0
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!
}

interface Window {
  seconds: number
  ticksPerSecond: number
  drawsPerSecond: number
  drawnTickP50: number
  drawnTickP95: number
  drawnTickMax: number
  longFrames: number
}

function windowOf(a: QaState, b: QaState): Window {
  const seconds = (b.now - a.now) / 1000
  const ticks = b.ticks.slice(a.ticks.length)
  const drawn = ticks.filter((t) => t.drew).map((t) => t.ms)
  const r = (n: number): number => Math.round(n * 100) / 100
  return {
    seconds: r(seconds),
    ticksPerSecond: r(ticks.length / seconds),
    drawsPerSecond: r(drawn.length / seconds),
    drawnTickP50: r(percentile(drawn, 0.5)),
    drawnTickP95: r(percentile(drawn, 0.95)),
    drawnTickMax: r(Math.max(0, ...drawn)),
    longFrames: b.loaf.length - a.loaf.length
  }
}

async function measure(app: Inspected, ms: number): Promise<Window> {
  const a = await qaState(app)
  await sleep(ms)
  return windowOf(a, await qaState(app))
}

/** CPU seconds (user+sys) of a process, from ps (centisecond resolution). */
function cpuSeconds(pid: number): number {
  const out = execFileSync('ps', ['-o', 'time=', '-p', String(pid)], { encoding: 'utf8' }).trim()
  // [[hh:]mm:]ss.cc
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

async function waitForOffice(app: Inspected): Promise<void> {
  await expect
    .poll(
      async () =>
        (await inPage<string | null>(
          app,
          `document.querySelector('[data-testid="office-canvas"]')?.dataset.loop ?? null`
        ).catch(() => null)) !== null,
      { timeout: 30_000 }
    )
    .toBe(true)
  await inPage(app, INSTRUMENT)
}

/** Gives the office window the real (OS) focus. */
async function focusOffice(app: Inspected): Promise<void> {
  await app.evaluate(
    `(() => { require('electron').app.focus({ steal: true }); const w = ${WIN}; w.show(); w.moveTop(); w.focus(); return true })()`
  )
  await expect.poll(async () => (await qaState(app)).focus, { timeout: 10_000 }).toBe(true)
}

/** Another window of the app takes the real focus (no emulation). */
async function blurOffice(app: Inspected): Promise<void> {
  await app.evaluate(`(() => {
    const { BrowserWindow } = require('electron')
    let o = BrowserWindow.getAllWindows().find((w) => w.__qaOther)
    if (!o) {
      o = new BrowserWindow({ width: 240, height: 160, x: 0, y: 0, show: false })
      o.__qaOther = true
      o.loadURL('data:text/html,<title>other</title>')
    }
    o.show(); o.focus()
    return true
  })()`)
  await expect.poll(async () => (await qaState(app)).focus, { timeout: 10_000 }).toBe(false)
}

const results: Record<string, unknown> = {}

/**
 * Real window focus / occlusion needs an unlocked console session: with the screen locked macOS
 * refuses activation and Chromium stops tracking occlusion, so these tests would fail for reasons
 * unrelated to the app.
 */
function screenLocked(): boolean {
  try {
    const out = execFileSync('ioreg', ['-n', 'Root', '-d1', '-a'], { encoding: 'utf8' })
    return /<key>CGSSessionScreenIsLocked<\/key>\s*<true\/>/.test(out)
  } catch {
    return false
  }
}

test.beforeEach(() => {
  test.skip(screenLocked(), 'macOS screen is locked: real focus/occlusion cannot be observed')
})

test('QA AC2/AC3/hidden: demo with real focus, real blur and real hide — independent frame timing @perf', async () => {
  test.setTimeout(120_000)
  const app = await spawnInspected({ PIXEL_OFFICE_DEMO: '1' })
  await waitForOffice(app)
  await expect.poll(async () => (await qaState(app)).characters, { timeout: 20_000 }).toBe(20)
  await focusOffice(app)
  const rendererPid = await app.evaluate<number>(`${WIN}.webContents.getOSProcessId()`)
  await sleep(500)

  // AC2: ≥ 5 s, 20 animated characters, focused.
  const cpuDemo = cpuPercent(rendererPid, 6_000)
  const focused = await measure(app, 6_000)
  const demoCpu = await cpuDemo
  console.log('[QA US-006] demo focused:', JSON.stringify({ ...focused, rendererCpu: demoCpu }))
  results['demoFocused'] = { ...focused, rendererCpu: demoCpu }
  expect(focused.seconds).toBeGreaterThanOrEqual(5)
  expect(focused.drawsPerSecond).toBeGreaterThan(10)
  expect(focused.drawnTickP95).toBeLessThanOrEqual(16.7)
  expect(focused.longFrames).toBe(0)
  // Never above the display refresh (the loop must not double-schedule).
  expect(focused.ticksPerSecond).toBeLessThanOrEqual(125)
  // The loop's own stats tell the same story.
  const perf = await inPage<{ p95: number; characters: number } | null>(
    app,
    `window.pixelOffice.perf.read()`
  )
  expect(perf!.characters).toBe(20)
  expect(perf!.p95).toBeLessThanOrEqual(16.7)

  // AC3: a real blur — another window has the OS focus.
  await blurOffice(app)
  await sleep(300)
  const blurred = await measure(app, 4_000)
  console.log('[QA US-006] demo really unfocused:', JSON.stringify(blurred))
  results['demoUnfocused'] = blurred
  expect(blurred.ticksPerSecond).toBeLessThanOrEqual(15.5)
  expect(blurred.drawsPerSecond).toBeLessThanOrEqual(15.5)
  expect(blurred.drawsPerSecond).toBeGreaterThan(5)
  const unfocusedTicks = (await qaState(app)).ticks
  // The last ~3 s only: at 8 fps (office-life US-001) 40 ticks would reach back before the blur.
  const gaps = unfocusedTicks
    .slice(-25)
    .map((t, i, all) => (i === 0 ? Infinity : t.at - all[i - 1]!.at))
    .slice(1)
  // No two loop callbacks closer than the unfocused cadence (small timer jitter allowed).
  expect(Math.min(...gaps)).toBeGreaterThan(60)

  await focusOffice(app)
  await sleep(300)
  const refocused = await measure(app, 2_000)
  console.log('[QA US-006] demo focused again:', JSON.stringify(refocused))
  results['demoRefocused'] = refocused
  expect(refocused.ticksPerSecond).toBeGreaterThan(blurred.ticksPerSecond * 1.5)

  // Hidden: hide()/minimize() with 20 animating characters → stopped, nothing drawn.
  for (const [hide, show] of [
    ['w.hide()', 'w.show(); w.focus()'],
    ['w.minimize()', 'w.restore(); w.focus()']
  ] as const) {
    await app.evaluate(onWindow(hide))
    await expect.poll(async () => (await qaState(app)).vis, { timeout: 10_000 }).toBe('hidden')
    await expect.poll(async () => (await qaState(app)).loop).toBe('stopped')
    const a = await qaState(app)
    const cpuHidden = await cpuPercent(rendererPid, 2_000)
    const b = await qaState(app)
    console.log('[QA US-006] hidden with demo:', hide, JSON.stringify({ rendererCpu: cpuHidden }))
    results[`hidden ${hide}`] = {
      rendererCpu: cpuHidden,
      draws: b.drawsAt.length - a.drawsAt.length
    }
    expect(b.loop).toBe('stopped')
    expect(b.ticks.length - a.ticks.length).toBe(0)
    expect(b.drawsAt.length - a.drawsAt.length).toBe(0)
    // Snapshots keep arriving while hidden (the demo runs): still nothing is drawn.
    expect(b.characters).toBeGreaterThanOrEqual(18)
    await app.evaluate(onWindow(`${show}; w.moveTop()`))
    await expect.poll(async () => (await qaState(app)).vis, { timeout: 10_000 }).toBe('visible')
    await expect
      .poll(async () => (await qaState(app)).drawsAt.length)
      .toBeGreaterThan(b.drawsAt.length)
    await expect.poll(async () => (await qaState(app)).loop).not.toBe('stopped')
  }
  console.log('[QA US-006] results:', JSON.stringify(results))
})

interface Latency {
  /** Event POST → snapshot delivered to the page (main: 50 ms emit delay, ≤ 10 pushes/s). */
  delivered: number
  /** Snapshot delivered → first frame drawn after it (the render loop's part). */
  drawn: number
  /** Event POST → changed frame visible. */
  total: number
}

/** Latency of a snapshot posted while the loop sleeps until a later sprite frame. */
async function sleepingLatency(
  app: Inspected,
  token: string,
  rounds: number,
  restore: () => Promise<void>
): Promise<Latency[]> {
  const latencies: Latency[] = []
  for (let i = 0; i < rounds; i++) {
    // With normal backgrounding another app's window can occlude ours (page hidden → loop
    // stopped, correctly); bring it back so the round measures a sleeping loop.
    if ((await qaState(app)).vis !== 'visible') {
      console.log('[QA US-006] window was occluded/hidden before round', i, '- restoring')
      await restore()
    }
    // Back to idle, then wait until the loop is asleep on a long timer (idle frames: ≤ 1.25 s).
    const end = hookEvent('PostToolUse', { tool_name: 'Edit', tool_use_id: `t${i}` })
    expect((await postEvent(app.port, token, end)).status).toBe(202)
    await sleep(400 + ((i * 137) % 500))
    await expect
      .poll(
        async () => {
          const s = await qaState(app)
          if (s.vis !== 'visible') await restore()
          return s.loop
        },
        { timeout: 10_000 }
      )
      .toBe('sleeping')
    const before = await qaState(app)
    const sent = Date.now()
    const start = hookEvent('PreToolUse', {
      tool_name: 'Edit',
      tool_use_id: `t${i + 1}`,
      tool_input: {}
    })
    expect((await postEvent(app.port, token, start)).status).toBe(202)
    let arrived: number | undefined
    let drawnAt: number | undefined
    await expect
      .poll(
        async () => {
          const s = await qaState(app)
          arrived = s.states.slice(before.states.length).find((x) => x.tool === 'Edit')?.at
          drawnAt = arrived === undefined ? undefined : s.drawsAt.find((at) => at >= arrived!)
          return drawnAt !== undefined
        },
        { timeout: 3_000 }
      )
      .toBe(true)
    const anim = await inPage<string>(
      app,
      `document.querySelector('[data-testid="office-canvas"]').pixelOfficeScene.characters.find((c) => c.agentId === 'main').anim`
    )
    expect(anim).toBe('type')
    latencies.push({
      delivered: Math.round(arrived! - sent),
      drawn: Math.round(drawnAt! - arrived!),
      total: Math.round(drawnAt! - sent)
    })
  }
  return latencies
}

test('QA AC2/m8: idle characters — loop sleeps, CPU stays low, a snapshot during a long sleep is drawn promptly @perf', async () => {
  test.setTimeout(120_000)
  const app = await spawnInspected()
  await waitForOffice(app)
  await focusOffice(app)
  const rendererPid = await app.evaluate<number>(`${WIN}.webContents.getOSProcessId()`)
  const token = readToken(app.userDataDir)

  // Empty office: nothing scheduled.
  await expect.poll(async () => (await qaState(app)).loop).toBe('idle')
  const e0 = await qaState(app)
  const cpuEmpty = await cpuPercent(rendererPid, 5_000)
  const e1 = await qaState(app)
  expect(e1.ticks.length - e0.ticks.length).toBe(0)
  expect(e1.drawsAt.length - e0.drawsAt.length).toBe(0)

  // Four idle characters (main + 3 subagents, no tool running).
  expect((await postEvent(app.port, token, hookEvent('SessionStart'))).status).toBe(202)
  for (const id of ['a', 'b', 'c']) {
    const body = hookEvent('SubagentStart', { agent_id: `sub-${id}`, agent_type: 'Explore' })
    expect((await postEvent(app.port, token, body)).status).toBe(202)
  }
  await expect.poll(async () => (await qaState(app)).characters).toBe(4)
  // US-004: they walk in from the door first (the loop runs every step meanwhile).
  await expect
    .poll(
      () =>
        inPage<number>(
          app,
          `document.querySelector('[data-testid="office-canvas"]').pixelOfficeScene.characters.filter((c) => c.state !== 'seated').length`
        ),
      { timeout: 30_000 }
    )
    .toBe(0)
  await sleep(500)
  const i0 = await qaState(app)
  const cpuIdle = await cpuPercent(rendererPid, 8_000)
  const i1 = await qaState(app)
  const idle = windowOf(i0, i1)
  console.log('[QA US-006] cpu empty / 4 idle:', cpuEmpty, cpuIdle, JSON.stringify(idle))
  results['empty'] = { rendererCpu: cpuEmpty }
  results['idle4'] = { ...idle, rendererCpu: cpuIdle }
  // Each idle character changes frame twice per 1.6 s → ≤ 5 draws/s for four (+ slack).
  expect(idle.drawsPerSecond).toBeGreaterThan(0)
  expect(idle.drawsPerSecond).toBeLessThanOrEqual(5.5)
  expect(idle.ticksPerSecond).toBeLessThanOrEqual(11)

  // One character: the longest sleeps (up to 1.25 s between idle frames).
  for (const id of ['a', 'b', 'c']) {
    const body = hookEvent('SubagentStop', { agent_id: `sub-${id}`, agent_type: 'Explore' })
    expect((await postEvent(app.port, token, body)).status).toBe(202)
  }
  await expect.poll(async () => (await qaState(app)).characters, { timeout: 15_000 }).toBe(1)
  const focusedLatency = await sleepingLatency(app, token, 8, () => focusOffice(app))
  console.log('[QA US-006] focused latency (ms):', JSON.stringify(focusedLatency))
  results['latencyFocused'] = focusedLatency
  for (const l of focusedLatency) {
    // About one display refresh after the snapshot, not the rest of the sleep (≤ 1.25 s).
    expect(l.drawn).toBeLessThanOrEqual(50)
    expect(l.total).toBeLessThanOrEqual(1_000)
  }

  // Really unfocused: still prompt (≤ one unfocused frame plus delivery).
  await blurOffice(app)
  const blurredLatency = await sleepingLatency(app, token, 6, async () => {
    await focusOffice(app)
    await blurOffice(app)
  })
  console.log('[QA US-006] unfocused latency (ms):', JSON.stringify(blurredLatency))
  results['latencyUnfocused'] = blurredLatency
  for (const l of blurredLatency) {
    // At most one unfocused frame (8 fps since office-life US-001: 125 ms) plus timer slack.
    expect(l.drawn).toBeLessThanOrEqual(160)
    expect(l.total).toBeLessThanOrEqual(1_000)
  }
  console.log('[QA US-006] results:', JSON.stringify(results))
})

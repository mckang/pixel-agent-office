// QA (office-renderer, EPIC integration): cross-story journeys in the built app (isolated
// userData, real hook events over the Unix socket via curl and over TCP, alternating).
// - Journey: two real-session fixtures (tests/fixtures/sequences/real-parallel-subagents.json and
//   real-approval-approved.json, payloads verbatim, timing compressed) interleaved in one office:
//   session start → walk in → seated → read / type at the desk → subagents spawn next to their lead
//   → a second session joins mid-session with Bash → walks to the rack → approval: raised hand +
//   approval bubble → renderer crash mid-scene → G2 reload, no entrance parade, hand still up →
//   approval cleared → back to the seat → subagents finish and walk out → sessions end and walk
//   out → empty office, loop idle. Drawer opened/closed (button + Cmd+\), real window resizes and
//   device-pixel-ratio changes (zoom factor) along the way, each checked for a consistent layout.
// - Success criteria: appear latency (POST → character in the scene and drawn) with the loop
//   asleep (idle office) and with the 20-character demo running; frame time p95 with 20+; idle
//   office with 20 seated characters → loop sleeping, low renderer CPU.
// Scene reads go through the main process (webContents.executeJavaScript) so they survive the
// renderer crash. Numbers go to .10x/evidence/office-renderer/integration-qa.json.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { DOOR_TILE, PLACES, TILE, WORLD_HEIGHT, WORLD_WIDTH } from '../src/renderer/engine/layout'
import type { SceneSummary } from '../src/renderer/engine/scene'
import type { PerfSnapshot } from '../src/shared/types'
import {
  curlSocketPost,
  launchApp,
  listeningStatus,
  postEvent,
  projectRoot,
  readToken,
  socketPathOf,
  type LaunchedApp
} from './helpers'

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'office-renderer')
const FIXTURES = join(projectRoot, 'tests', 'fixtures', 'sequences')
const FRAME_BUDGET_MS = 16.7
const APPEAR_BUDGET_MS = 1000

type Ev = Record<string, unknown>
interface Step {
  at?: number
  event?: Ev
  checkpoint?: string
  tick?: boolean
}
const fixture = (name: string): Ev[] =>
  (JSON.parse(readFileSync(join(FIXTURES, name), 'utf8')) as { steps: Step[] }).steps
    .filter((s) => s.event)
    .map((s) => s.event!)

let launched: LaunchedApp | undefined
let token = ''
const pageErrors: string[] = []
const report: Record<string, unknown> = {}

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
})

/**
 * Merges this process's results into the evidence file: the parallel and @perf phases run in
 * different processes, so each keeps the other's keys (maintenance US-003 QA m2).
 */
function writeReport(): void {
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  const file = join(EVIDENCE_DIR, 'integration-qa.json')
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

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

async function start(env?: Record<string, string>): Promise<Page> {
  pageErrors.length = 0
  launched = await launchApp(env ? { env } : {})
  const window = await launched.app.firstWindow()
  window.on('pageerror', (error) => pageErrors.push(String(error)))
  window.on('console', (message) => {
    if (message.type() === 'error') pageErrors.push(message.text())
  })
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(launched.userDataDir))
  )
  token = readToken(launched.userDataDir)
  return window
}

let viaSocket = false
async function send(body: Ev): Promise<void> {
  viaSocket = !viaSocket
  if (viaSocket) {
    const code = await curlSocketPost(
      socketPathOf(launched!.userDataDir),
      token,
      JSON.stringify(body)
    )
    expect(code).toBe(202)
  } else {
    expect((await postEvent(launched!.port, token, body)).status).toBe(202)
  }
}

/** Runs page script in the (current) renderer through main; survives renderer crashes. */
async function js<T>(expression: string): Promise<T> {
  return (await launched!.app.evaluate(
    ({ BrowserWindow }, expr) =>
      BrowserWindow.getAllWindows()[0]!.webContents.executeJavaScript(expr),
    expression
  )) as T
}

const SCENE_EXPR = `document.querySelector('[data-testid="office-canvas"]')?.pixelOfficeScene`
async function scene(): Promise<SceneSummary> {
  for (let i = 0; i < 50; i++) {
    const s = await js<SceneSummary | null>(SCENE_EXPR).catch(() => null)
    if (s) return s
    await sleep(100)
  }
  throw new Error('no scene summary')
}
const char = async (key: string): Promise<SceneSummary['characters'][number] | undefined> =>
  (await scene()).characters.find((c) => c.key === key)

async function settled(timeout = 30_000): Promise<void> {
  await expect
    .poll(
      async () =>
        (await scene()).characters
          .filter((c) => c.state !== 'seated' && c.state !== 'atPlace')
          .map((c) => `${c.key}:${c.state}`),
      { timeout, message: 'characters still walking' }
    )
    .toEqual([])
}

/**
 * Arms a page watcher for `key`: a MutationObserver on the world canvas (data-characters /
 * data-overflow change on every applied snapshot) plus a rAF check. Records Date.now() when the
 * key is first in the scene and at the next animation frame (drawn), plus whether the world
 * canvas pixels changed by then. Date.now() shares the wall clock with this Node process.
 */
async function armAppear(key: string): Promise<void> {
  await js(`(() => {
    const key = ${JSON.stringify(key)}
    const el = document.querySelector('[data-testid="office-canvas"]')
    const ctx = el.getContext('2d')
    const sum = () => { const d = ctx.getImageData(0, 0, el.width, el.height).data; let h = 0; for (let i = 0; i < d.length; i += 4) h = (h * 31 + d[i] + d[i + 1] * 7 + d[i + 2] * 13) | 0; return h }
    window.__qaAppear = window.__qaAppear || {}
    const rec = { before: sum() }
    window.__qaAppear[key] = rec
    const hit = () => {
      if (rec.inScene) return
      if (!(el.pixelOfficeScene.characters || []).some((c) => c.key === key)) return
      rec.inScene = Date.now()
      obs.disconnect()
      requestAnimationFrame(() => requestAnimationFrame(() => { rec.drawn = Date.now(); rec.changed = sum() !== rec.before }))
    }
    const obs = new MutationObserver(hit)
    obs.observe(el, { attributes: true })
    const poll = () => { hit(); if (!rec.inScene) requestAnimationFrame(poll) }
    requestAnimationFrame(poll)
    return true
  })()`)
}

interface Appear {
  postedAt: number
  inSceneMs: number
  drawnMs: number
  changed: boolean
}
async function appearAfterPost(key: string, body: Ev): Promise<Appear> {
  await armAppear(key)
  const postedAt = Date.now()
  await send(body)
  let rec: { inScene?: number; drawn?: number; changed?: boolean } | undefined
  await expect
    .poll(
      async () => {
        rec = await js(`window.__qaAppear[${JSON.stringify(key)}]`)
        return rec?.drawn !== undefined
      },
      { timeout: 10_000, message: `${key} never appeared` }
    )
    .toBe(true)
  return {
    postedAt,
    inSceneMs: rec!.inScene! - postedAt,
    drawnMs: rec!.drawn! - postedAt,
    changed: rec!.changed!
  }
}

interface Layout {
  dpr: number
  scale: number
  world: [number, number]
  overlay: [number, number]
  client: [number, number]
  view: SceneSummary['view']
}
async function layout(): Promise<Layout> {
  const l = await js<Omit<Layout, 'view'>>(`(() => {
    const w = document.querySelector('[data-testid="office-canvas"]')
    const o = document.querySelector('[data-testid="office-overlay"]')
    const v = document.querySelector('[data-testid="office-view"]')
    return { dpr: devicePixelRatio, scale: Number(w.dataset.scale), world: [w.width, w.height],
      overlay: [o.width, o.height], client: [v.clientWidth, v.clientHeight] }
  })()`)
  return { ...l, view: (await scene()).view }
}
/** The office fits the window at an integer device scale and both canvases match the DPR. */
async function expectConsistentLayout(label: string): Promise<Layout> {
  let l: Layout | undefined
  await expect
    .poll(
      async () => {
        l = await layout()
        return (
          Number.isInteger(l.scale) &&
          l.scale >= 1 &&
          l.world[0] === WORLD_WIDTH * l.scale &&
          l.world[1] === WORLD_HEIGHT * l.scale &&
          l.overlay[0] === Math.round(l.client[0] * l.dpr) &&
          l.overlay[1] === Math.round(l.client[1] * l.dpr) &&
          l.view?.dpr === l.dpr &&
          l.view?.scale === l.scale
        )
      },
      { message: `${label}: layout consistent`, timeout: 10_000 }
    )
    .toBe(true)
  return l!
}

const setWindowSize = (w: number, h: number): Promise<void> =>
  launched!.app.evaluate(
    ({ BrowserWindow }, [width, height]) =>
      BrowserWindow.getAllWindows()[0]!.setSize(width!, height!),
    [w, h]
  )
const setZoom = (factor: number): Promise<void> =>
  launched!.app.evaluate(
    ({ BrowserWindow }, f) => BrowserWindow.getAllWindows()[0]!.webContents.setZoomFactor(f),
    factor
  )

const drawerOpen = (): Promise<boolean> =>
  js(
    `document.querySelector('[aria-label="Toggle panels"]').getAttribute('aria-expanded') === 'true' && !document.querySelector('aside[aria-label="Panels"]').hidden`
  )

const atRack = (c: { x: number; y: number }): boolean =>
  PLACES.some((p) => p.kind === 'RACK' && p.tile.x * TILE === c.x && p.tile.y * TILE === c.y)

const FIRST_FRAMES_SAMPLER = `(() => {
  window.__qaFirst = []
  const begin = performance.now()
  const tick = () => {
    const el = document.querySelector('[data-testid="office-canvas"]')
    const s = el && el.pixelOfficeScene
    const chars = (s && s.characters) || []
    if (chars.length) {
      window.__qaFirst.push({ chars: chars.map((c) => ({ key: c.key, x: c.x, y: c.y, state: c.state, raisedHand: c.raisedHand })),
        approvals: s.bubbles.filter((b) => b.kind === 'approval').map((b) => b.key) })
    }
    if (performance.now() - begin < 3000) requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
})()`
type FirstFrame = {
  chars: { key: string; x: number; y: number; state: string; raisedHand: boolean }[]
  approvals: string[]
}

// ---------------------------------------------------------------------------------------------

test('QA EPIC journey: two real sessions end to end — walk in, act, rack, approval, crash-reload, subagents and sessions walk out; drawer, resize and DPR changes along the way', async () => {
  test.setTimeout(240_000)
  const window = await start()
  await window.setViewportSize({ width: 1000, height: 660 }).catch(() => undefined)
  const A = fixture('real-parallel-subagents.json')
  const B = fixture('real-approval-approved.json')
  const sa = String(A[0]!['session_id'])
  const sb = String(B[0]!['session_id'])
  const [ag1, ag2] = [String(A[3]!['agent_id']), String(A[5]!['agent_id'])]
  const keyA = `${sa}/main`
  const keyB = `${sb}/main`
  const timeline: string[] = []
  const note = (s: string): void => {
    timeline.push(s)
  }

  // 1. Drawer open (button), session A starts → appears within 1 s, enters at the door.
  await window.getByRole('button', { name: 'Toggle panels' }).click()
  expect(await drawerOpen()).toBe(true)
  await expectConsistentLayout('start')
  const appearA = await appearAfterPost(keyA, A[0]!)
  note(`A appeared in scene ${appearA.inSceneMs} ms, drawn ${appearA.drawnMs} ms`)
  expect(appearA.drawnMs).toBeLessThanOrEqual(APPEAR_BUDGET_MS)
  expect(appearA.changed, 'world canvas pixels changed when A appeared').toBe(true)
  const enteringA = (await char(keyA))!
  expect(enteringA.state).toBe('entering')
  expect(
    Math.hypot(enteringA.x - DOOR_TILE.x * TILE, enteringA.y - DOOR_TILE.y * TILE)
  ).toBeLessThanOrEqual(2 * TILE)
  // The Sessions panel in the open drawer lists it too.
  await expect(window.locator('.sessions-list > li.session')).toHaveCount(1)
  // Drawer closed with the shortcut while A walks.
  await window.keyboard.press('Meta+Backslash')
  await expect.poll(drawerOpen).toBe(false)
  await settled()
  const seatedA = (await char(keyA))!
  expect(seatedA.state).toBe('seated')
  expect(seatedA.seat).toBe('seat:0') // lead seat

  // 2. Prompt, two Agent calls, two subagents start; a real window resize while they walk in.
  for (const e of A.slice(1, 6)) {
    await send(e)
    await sleep(80)
  }
  await expect.poll(async () => (await scene()).characters.length).toBe(3)
  await setWindowSize(1280, 820)
  await expectConsistentLayout('resize 1280x820 while walking')
  await setWindowSize(940, 640)
  await expectConsistentLayout('resize 940x640 while walking')
  await settled()
  const s2 = await scene()
  const lead = s2.characters.find((c) => c.key === keyA)!
  for (const id of [ag1, ag2]) {
    const sub = s2.characters.find((c) => c.key === `${sa}/${id}`)!
    expect(sub, id).toBeDefined()
    expect(sub.cluster, `${id} sits in its lead's cluster`).toBe(lead.cluster)
    expect(sub.seat, `${id} not on the lead seat`).not.toBe('seat:0')
    expect(sub.state).toBe('seated')
  }
  expect(new Set(s2.characters.map((c) => `${c.x},${c.y}`)).size).toBe(3)
  expect(lead.action).toBe('work') // Agent tool open on main
  // Subagent reads, main runs Glob (read), then a main Edit types at the desk.
  await send(A[6]!) // PreToolUse Read (ag1)
  await expect.poll(async () => (await char(`${sa}/${ag1}`))?.anim).toBe('read')
  await send(A[7]!) // PostToolUse Read (ag1)
  await send(A[8]!) // PreToolUse Glob (main)
  await expect.poll(async () => (await char(keyA))?.anim).toBe('read')
  await send(A[9]!) // PostToolUse Glob
  await send({
    ...A[8]!,
    tool_name: 'Edit',
    tool_use_id: 'toolu_QA_Edit',
    tool_input: { file_path: '/Users/dev/demo-proj/src/a.ts' }
  })
  await expect.poll(async () => (await char(keyA))?.anim).toBe('type')
  expect((await char(keyA))!.screenOn).toBe(true)
  await send({
    ...A[9]!,
    hook_event_name: 'PostToolUse',
    tool_name: 'Edit',
    tool_use_id: 'toolu_QA_Edit'
  })
  await send(A[10]!) // PreToolUse Read (ag2)
  await expect.poll(async () => (await char(`${sa}/${ag2}`))?.anim).toBe('read')
  note('A: subagents seated in cluster, read/type acted out')

  // 3. Session B joins mid-session with Bash: appears within 1 s, walks in and on to the rack.
  const appearB = await appearAfterPost(keyB, B[0]!)
  note(`B appeared in scene ${appearB.inSceneMs} ms, drawn ${appearB.drawnMs} ms`)
  expect(appearB.drawnMs).toBeLessThanOrEqual(APPEAR_BUDGET_MS)
  const bFirst = (await char(keyB))!
  // A newcomer with Bash walks from the door straight to the rack.
  expect(['entering', 'walkingToPlace']).toContain(bFirst.state)
  expect(
    Math.hypot(bFirst.x - DOOR_TILE.x * TILE, bFirst.y - DOOR_TILE.y * TILE),
    'B starts at the door'
  ).toBeLessThanOrEqual(2 * TILE)
  expect(bFirst.cluster).not.toBe(lead.cluster)
  expect(bFirst.palette, 'sessions get distinct palettes').not.toBe(lead.palette)
  // DPR changes while B walks: 1 → 1.5 → 2 (zoom factor changes devicePixelRatio), drawer toggled.
  const dpr0 = (await layout()).dpr
  await setZoom(1.5)
  const l15 = await expectConsistentLayout('zoom 1.5 while walking')
  expect(l15.dpr).toBeCloseTo(dpr0 * 1.5, 5)
  await window.getByRole('button', { name: 'Toggle panels' }).click()
  await expect.poll(drawerOpen).toBe(true)
  await setZoom(2)
  const l2 = await expectConsistentLayout('zoom 2, drawer open')
  expect(l2.dpr).toBeCloseTo(dpr0 * 2, 5)
  await window.keyboard.press('Meta+Backslash')
  await expect.poll(drawerOpen).toBe(false)
  await settled()
  const bAtRack = (await char(keyB))!
  expect(bAtRack.state).toBe('atPlace')
  expect(bAtRack.action).toBe('rack')
  expect(atRack(bAtRack), 'B stands at a rack spot').toBe(true)
  note('B walked door → rack')

  // 4. Approval: B's hand goes up at the rack, an approval bubble is drawn (not dropped at any scale).
  await send(B[1]!) // Notification permission_prompt
  await expect.poll(async () => (await char(keyB))?.raisedHand).toBe(true)
  await expect
    .poll(async () =>
      (await scene()).bubbles.filter((b) => b.kind === 'approval').map((b) => b.key)
    )
    .toEqual([keyB])
  await setZoom(1)
  const l1 = await expectConsistentLayout('zoom back to 1 with a raised hand')
  expect(l1.dpr).toBeCloseTo(dpr0, 5)
  expect((await scene()).bubbles.some((b) => b.kind === 'approval' && b.key === keyB)).toBe(true)
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await window
    .screenshot({ path: join(EVIDENCE_DIR, 'integration-qa-approval.png') })
    .catch(() => undefined)
  const before = new Map((await scene()).characters.map((c) => [c.key, c]))

  // 5. Renderer crash mid-scene → maintenance G2 reload; first frames: nobody at the door, the
  //    seated stay seated where they were, B's hand is still up with its approval bubble.
  await launched!.app.evaluate(({ BrowserWindow }, sampler) => {
    const wc = BrowserWindow.getAllWindows()[0]!.webContents
    wc.once('dom-ready', () => void wc.executeJavaScript(sampler))
    wc.forcefullyCrashRenderer()
  }, FIRST_FRAMES_SAMPLER)
  let frames: FirstFrame[] = []
  await expect
    .poll(
      async () => {
        frames = (await js<FirstFrame[]>('window.__qaFirst || []').catch(() => [])) ?? []
        return frames.length
      },
      { timeout: 20_000, message: 'first frames after the crash reload' }
    )
    .toBeGreaterThan(30)
  expect(frames[0]!.chars.length, 'all four characters in the first frame').toBe(4)
  for (const f of frames) {
    for (const c of f.chars) {
      expect(c.state, `${c.key} after crash`).not.toBe('entering')
      expect(
        Math.hypot(c.x - DOOR_TILE.x * TILE, c.y - DOOR_TILE.y * TILE),
        `${c.key} not at the door`
      ).toBeGreaterThan(2 * TILE)
      if (c.key !== keyB) {
        expect(c.state, c.key).toBe('seated')
        expect([c.x, c.y], `${c.key} at its seat`).toEqual([
          before.get(c.key)!.x,
          before.get(c.key)!.y
        ])
      } else {
        expect(c.raisedHand, 'B hand still up after reload').toBe(true)
      }
    }
  }
  await expect
    .poll(async () => (await scene()).bubbles.some((b) => b.kind === 'approval' && b.key === keyB))
    .toBe(true)
  const crashLog = readFileSync(join(launched!.userDataDir, 'logs', 'main.log'), 'utf8')
  expect(crashLog).toContain('reloading the window after a renderer crash')
  await settled()
  const bAfter = (await char(keyB))!
  report['journeyBAfterCrash'] = {
    state: bAfter.state,
    atRack: atRack(bAfter),
    raised: bAfter.raisedHand
  }
  note(
    `crash reload: B back ${bAfter.state}${atRack(bAfter) ? ' at rack' : ''} (m17 re-walk accepted)`
  )
  await expectConsistentLayout('after crash reload')

  // 6. Approval cleared → hand down, bubble gone, B returns to its seat; Stop; an internal
  //    SubagentStop that never started adds nobody.
  await send(B[2]!) // PostToolUse Bash
  await expect.poll(async () => (await char(keyB))?.raisedHand).toBe(false)
  await expect
    .poll(async () => (await scene()).bubbles.filter((b) => b.kind === 'approval').length)
    .toBe(0)
  // It lingers at the rack (PLACE_LINGER_S 1.5 s), then walks back to its seat.
  await expect.poll(async () => (await char(keyB))?.state, { timeout: 20_000 }).toBe('seated')
  expect((await char(keyB))!.seat).toBe('seat:0')
  await send(B[3]!) // Stop
  await send(B[4]!) // SubagentStop of an internal agent
  await sleep(500)
  expect((await scene()).characters.length).toBe(4)

  // 7. Subagents finish (SubagentStop) → after the 5 s grace they walk out of the door, then leave.
  for (const e of A.slice(11, 16)) {
    await send(e)
    await sleep(60)
  }
  const sawLeaving = new Set<string>()
  await expect
    .poll(
      async () => {
        const s = await scene()
        for (const c of s.characters) if (c.state === 'leaving') sawLeaving.add(c.key)
        return s.characters.map((c) => c.key).sort()
      },
      { timeout: 30_000, intervals: [100] }
    )
    .toEqual([keyA, keyB].sort())
  expect([...sawLeaving].sort()).toEqual([`${sa}/${ag1}`, `${sa}/${ag2}`].sort())
  note('subagents walked out')

  // 8. Sessions end → both leads walk out, the office empties and the loop goes idle.
  await send(A[16]!) // Stop
  await send(A[17]!) // SessionEnd A
  await send({ hook_event_name: 'SessionEnd', session_id: sb, cwd: B[0]!['cwd'], reason: 'exit' })
  const sawLeads = new Set<string>()
  await expect
    .poll(
      async () => {
        const s = await scene()
        for (const c of s.characters) if (c.state === 'leaving') sawLeads.add(c.key)
        return s.characters.length
      },
      { timeout: 30_000, intervals: [100] }
    )
    .toBe(0)
  expect([...sawLeads].sort()).toEqual([keyA, keyB].sort())
  await expect
    .poll(() => js<string>(`document.querySelector('[data-testid="office-canvas"]').dataset.loop`))
    .toBe('idle')
  expect((await scene()).labels.length).toBe(0)
  note('both sessions walked out; office empty, loop idle')

  report['journey'] = { appearA, appearB, timeline }
  writeReport()
  // Console noise around the crash itself is not a journey failure; anything else is.
  const crashNoise = /crash|Render frame was disposed|Target closed/i
  expect(pageErrors.filter((e) => !crashNoise.test(e))).toEqual([])
  // main.log: the only error is the renderer-gone line of the crash this test caused.
  const errorLines = readFileSync(join(launched!.userDataDir, 'logs', 'main.log'), 'utf8')
    .split('\n')
    .filter((line) => line.includes('"level":"error"'))
  expect(errorLines.length).toBe(1)
  expect(errorLines[0]).toContain('renderer process gone')
})

// ---------------------------------------------------------------------------------------------

function readPerf(): Promise<PerfSnapshot | null> {
  return js('window.pixelOffice.perf ? window.pixelOffice.perf.read() : null')
}
function p95Between(
  a: PerfSnapshot,
  b: PerfSnapshot
): { frames: number; p95: number; max: number; seconds: number } {
  const frames = b.draws - a.draws
  const samples = b.samples.slice(-Math.min(frames, b.samples.length)).sort((x, y) => x - y)
  const p95 = samples[Math.min(samples.length - 1, Math.ceil(0.95 * samples.length) - 1)] ?? 0
  return { frames, p95, max: samples[samples.length - 1] ?? 0, seconds: (b.at - a.at) / 1000 }
}
async function rendererCpu(ms: number): Promise<number> {
  const metrics = (): Promise<{ type: string; cpu: { percentCPUUsage: number } }[]> =>
    launched!.app.evaluate(({ app }) =>
      app.getAppMetrics().map((m) => ({ type: m.type, cpu: m.cpu }))
    )
  await metrics() // resets the per-call window
  await sleep(ms)
  const m = await metrics()
  return m.filter((x) => x.type === 'Tab').reduce((s, x) => s + x.cpu.percentCPUUsage, 0)
}

test('QA EPIC success criteria: appear ≤ 1 s with the 20-character demo running; frame p95 with 21 characters @perf', async () => {
  test.setTimeout(150_000)
  await start({ PIXEL_OFFICE_DEMO: '1' })
  await expect
    .poll(async () => (await scene()).characters.length, { timeout: 20_000 })
    .toBeGreaterThanOrEqual(19)
  const rounds: Appear[] = []
  for (let i = 0; i < 6; i++) {
    const s = `qa-load-${i}`
    rounds.push(
      await appearAfterPost(`${s}/main`, {
        hook_event_name: 'SessionStart',
        session_id: s,
        cwd: `/Users/dev/load-${i}`
      })
    )
    if (i === 0) {
      // Measure frames with the demo plus one live session.
      const a = (await readPerf())!
      await sleep(5_000)
      const b = (await readPerf())!
      const stats = p95Between(a, b)
      report['demoPlusLive'] = { ...stats, characters: b.characters }
      expect(b.characters).toBeGreaterThanOrEqual(20)
      expect(stats.frames).toBeGreaterThan(50)
      expect(stats.p95).toBeLessThanOrEqual(FRAME_BUDGET_MS)
      report['demoRendererCpu'] = await rendererCpu(3_000)
    }
    await send({ hook_event_name: 'SessionEnd', session_id: s, cwd: `/Users/dev/load-${i}` })
    // Wait until it walked out, so its held cluster is free for the next round.
    await expect
      .poll(async () => (await scene()).characters.some((c) => c.key === `${s}/main`), {
        timeout: 30_000
      })
      .toBe(false)
  }
  report['appearUnderDemo'] = rounds.map((r) => ({
    inScene: r.inSceneMs,
    drawn: r.drawnMs,
    changed: r.changed
  }))
  writeReport()
  for (const r of rounds) expect(r.drawnMs).toBeLessThanOrEqual(APPEAR_BUDGET_MS)
  expect(pageErrors).toEqual([])
})

test('QA EPIC success criteria: idle office with 20 seated characters — loop sleeps, low renderer CPU, a newcomer during the sleep appears ≤ 1 s @perf', async () => {
  test.setTimeout(150_000)
  await start()
  // 6 sessions, 14 subagents (20 characters), all seated idle — the "typical peak" load at rest.
  const subs = [3, 3, 2, 2, 2, 2]
  for (let i = 0; i < 6; i++) {
    const s = `qa-idle-${i}`
    await send({ hook_event_name: 'SessionStart', session_id: s, cwd: `/Users/dev/proj-${i}` })
    for (let k = 0; k < subs[i]!; k++) {
      await send({
        hook_event_name: 'SubagentStart',
        session_id: s,
        cwd: `/Users/dev/proj-${i}`,
        agent_id: `${s}-a${k}`,
        agent_type: 'helper'
      })
    }
  }
  await expect.poll(async () => (await scene()).characters.length, { timeout: 20_000 }).toBe(20)
  await settled(40_000)
  const s = await scene()
  expect(s.overflow).toBe(0)
  expect(new Set(s.characters.map((c) => `${c.x},${c.y}`)).size).toBe(20)
  expect(new Set(s.characters.map((c) => c.cluster)).size).toBe(6)
  await sleep(1_000)
  // Count loop callbacks / world draws and loop-state changes over 5 s (idle sprite frames only).
  await js(`(() => {
    const w = window
    w.__idle = { raf: 0, draws: 0, states: [] }
    const raf = w.requestAnimationFrame.bind(w)
    w.requestAnimationFrame = (cb) => raf((t) => { w.__idle.raf++; cb(t) })
    const original = CanvasRenderingContext2D.prototype.drawImage
    CanvasRenderingContext2D.prototype.drawImage = function (...args) {
      if (this.canvas && this.canvas.dataset && this.canvas.dataset.testid === 'office-canvas') w.__idle.draws++
      return original.apply(this, args)
    }
    const c = document.querySelector('[data-testid="office-canvas"]')
    new MutationObserver(() => w.__idle.states.push(c.dataset.loop)).observe(c, { attributes: true, attributeFilter: ['data-loop'] })
    return true
  })()`)
  const cpu = await rendererCpu(5_000)
  const idle = await js<{ raf: number; draws: number; states: string[] }>('window.__idle')
  const idleStats = {
    rafPerSecond: idle.raf / 5,
    drawsPerSecond: idle.draws / 5,
    sleepingEntries: idle.states.filter((x) => x === 'sleeping').length,
    rendererCpuPercent: cpu
  }
  report['idle20'] = idleStats
  writeReport()
  // 20 idle characters flip a sprite frame twice per 1.6 s cycle each: ≤ 25 changes/s; the loop
  // sleeps between them (sleeping entered repeatedly), never ticks at display rate.
  expect(idleStats.sleepingEntries).toBeGreaterThan(5)
  expect(idleStats.drawsPerSecond).toBeLessThanOrEqual(27)
  expect(idleStats.rafPerSecond).toBeLessThan(55)
  // Generous ceiling: the US-006 real-window measurement was ~2 %; this only guards against a
  // regression to continuous ticking.
  expect(cpu).toBeLessThan(15)
  const rounds: Appear[] = []
  for (let i = 0; i < 2; i++) {
    await sleep(1_500) // let the loop fall asleep again
    rounds.push(
      await appearAfterPost(`qa-late-${i}/main`, {
        hook_event_name: 'SessionStart',
        session_id: `qa-late-${i}`,
        cwd: `/Users/dev/late-${i}`
      })
    )
  }
  report['appearWhileSleeping'] = rounds.map((r) => ({
    inScene: r.inSceneMs,
    drawn: r.drawnMs,
    changed: r.changed
  }))
  writeReport()
  for (const r of rounds) {
    expect(r.drawnMs).toBeLessThanOrEqual(APPEAR_BUDGET_MS)
    expect(r.changed).toBe(true)
  }
  // 22 characters in all 8 clusters, nothing crashed.
  expect((await scene()).characters.length).toBe(22)
  expect(pageErrors).toEqual([])
})

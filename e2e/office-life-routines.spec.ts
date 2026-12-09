// office-life US-003: resting agents take breaks. Built app, isolated userData, real hook events
// over TCP. Breaks start after a 20 s ± 5 s rest; the gated routine speed probe
// (`pixelOfficeSetRoutineSpeed`, same gate as the scene summary) runs the routine timers (rest,
// linger, cooldown) ×10 so a break shows within seconds — walking keeps its normal speed.
// An in-page sampler (every 20 ms) records each character's routine / state / anim changes with
// the page clock, so "within 1 s" is measured from just before the event was sent, not from the
// test's polling.
// - AC1: an idle agent starts a break after the delay, reaches a lounge spot or a wander tile,
//   lingers and returns to its seat; breaks repeat.
// - AC2: a tool use / prompt submit during a break → heading to its new target within 1 s.
// - AC3: approval pending never leaves; an approval during a break → back to the seat at once,
//   hand raised there.
// - AC4: a quiet session stays seated (a quiet turn during a break walks back).
// - AC5: 8 resting agents: never two still on one tile; lounge spots never shared (chats, US-004,
//   stand on wander tiles).
// - AC6: Ambient life off (preference) and Reduce motion keep everyone seated; turning life off
//   mid-break walks back.
// - AC7: SessionEnd during a break → leaves through the door.
// Stale sessions (30 min without events in main) cannot be produced in E2E; unit-tested.
import { expect, test, type Locator, type Page } from '@playwright/test'
import { DOOR_TILE, LOUNGE_SPOTS, SOFA_SIT_DY, TILE } from '../src/renderer/engine/layout'
import { WANDER_TILES } from '../src/renderer/engine/routines'
import type { SceneSummary } from '../src/renderer/engine/scene'
import { QUIET_MS } from '../src/shared/attention'
import { launchApp, postEvent, readToken, waitSettled, type LaunchedApp } from './helpers'

/** Routine timers ×10: rest 1.5–2.5 s, linger 0.4–1 s, cooldown 1.5–4 s. */
const SPEED = 10
const REST_MIN_MS = (15 / SPEED) * 1000
const REST_MAX_MS = (25 / SPEED) * 1000
/** AC2 / AC3: a character on a break heads to its new target within this long. */
const RESPONSE_MS = 1_000

let launched: LaunchedApp | undefined
let token = ''
const errors: string[] = []

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
})

const canvas = (window: Page): Locator => window.getByTestId('office-canvas')

async function start(): Promise<Page> {
  errors.length = 0
  launched = await launchApp()
  const window = await launched.app.firstWindow()
  window.on('pageerror', (error) => errors.push(String(error)))
  window.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  token = readToken(launched.userDataDir)
  await expect(canvas(window)).toHaveAttribute('data-loop', /.+/, { timeout: 15_000 })
  // The test machine's own Reduce motion setting must not decide the outcome.
  await window.emulateMedia({ reducedMotion: 'no-preference' })
  await expect
    .poll(async () => (await scene(window)).ambient)
    .toMatchObject({ life: true, prefsKnown: true, reducedMotion: false })
  await setSpeed(window, SPEED)
  await installSampler(window)
  return window
}

/** Routine timers × `speed` (gated probe; walking is unaffected). */
async function setSpeed(window: Page, speed: number): Promise<void> {
  await canvas(window).evaluate((el, value) => {
    ;(
      el as unknown as { pixelOfficeSetRoutineSpeed: (s: number) => void }
    ).pixelOfficeSetRoutineSpeed(value)
  }, speed)
}

async function send(body: Record<string, unknown>): Promise<void> {
  expect((await postEvent(launched!.port, token, body)).status).toBe(202)
}

const ev = (
  name: string,
  sessionId: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> => ({
  hook_event_name: name,
  session_id: sessionId,
  cwd: `/Users/dev/work/${sessionId}`,
  ...extra
})
const pre = (s: string, tool: string, id: string): Record<string, unknown> =>
  ev('PreToolUse', s, {
    tool_name: tool,
    tool_use_id: id,
    tool_input: { command: 'echo hi', file_path: '/tmp/x' }
  })
const permission = (s: string): Record<string, unknown> =>
  ev('Notification', s, {
    notification_type: 'permission_prompt',
    message: 'Claude needs your permission to use Edit'
  })

type Char = SceneSummary['characters'][number]

function scene(window: Page): Promise<SceneSummary> {
  return canvas(window).evaluate(
    (el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene
  )
}

async function char(window: Page, key: string): Promise<Char | undefined> {
  return (await scene(window)).characters.find((c) => c.key === key)
}

interface Sample {
  t: number
  routine: string
  state: string
  anim: string
  raisedHand: boolean
  x: number
  y: number
}

interface Trace {
  /** Per character key: a sample at every routine / state / anim / hand change. */
  log: Record<string, Sample[]>
  /** Last sample per key (positions included) before it disappeared. */
  gone: Record<string, Sample>
  /** Two still (seated / atPlace) characters on one position at one sample. */
  shared: string[]
  /** Most characters on a break at once. */
  maxOnBreak: number
}

/** Records every character's routine / state / anim changes with the page clock. */
async function installSampler(window: Page): Promise<void> {
  await canvas(window).evaluate((el) => {
    const w = window as unknown as { __rt?: Trace & { last: Record<string, Sample> } }
    if (w.__rt) return
    const rt: Trace & { last: Record<string, Sample> } = (w.__rt = {
      log: {},
      gone: {},
      shared: [],
      maxOnBreak: 0,
      last: {}
    })
    setInterval(() => {
      const s = (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene
      const t = performance.now()
      const seen = new Set<string>()
      const still = new Map<string, string>()
      let onBreak = 0
      for (const c of s.characters) {
        seen.add(c.key)
        const sample: Sample = {
          t,
          routine: c.routine,
          state: c.state,
          anim: c.anim,
          raisedHand: c.raisedHand,
          x: c.x,
          y: c.y
        }
        const prev = rt.last[c.key]
        if (
          !prev ||
          prev.routine !== sample.routine ||
          prev.state !== sample.state ||
          prev.anim !== sample.anim ||
          prev.raisedHand !== sample.raisedHand
        ) {
          ;(rt.log[c.key] ??= []).push(sample)
        }
        rt.last[c.key] = sample
        if (c.routine !== 'none') onBreak++
        if (c.state === 'seated' || c.state === 'atPlace') {
          const at = `${c.x},${c.y}`
          const other = still.get(at)
          if (other !== undefined && rt.shared.length < 20)
            rt.shared.push(`${other}+${c.key}@${at}`)
          still.set(at, c.key)
        }
      }
      rt.maxOnBreak = Math.max(rt.maxOnBreak, onBreak)
      for (const key of Object.keys(rt.last)) {
        if (!seen.has(key)) {
          rt.gone[key] = rt.last[key]!
          delete rt.last[key]
        }
      }
    }, 20)
  })
}

function readTrace(window: Page): Promise<Trace> {
  return window.evaluate(() => {
    const rt = (window as unknown as { __rt: Trace }).__rt
    return { log: rt.log, gone: rt.gone, shared: rt.shared, maxOnBreak: rt.maxOnBreak }
  })
}

const pageNow = (window: Page): Promise<number> => window.evaluate(() => performance.now())

/** Spots a character on a break may stand on (world px of its scene position). */
const BREAK_SPOTS: ReadonlyMap<string, string> = new Map([
  ...LOUNGE_SPOTS.map(
    (s) =>
      [`${s.tile.x * TILE},${s.tile.y * TILE + (s.use === 'sofa' ? SOFA_SIT_DY : 0)}`, s.use] as [
        string,
        string
      ]
  ),
  ...WANDER_TILES.map((t) => [`${t.x * TILE},${t.y * TILE}`, 'wander'] as [string, string])
])

/**
 * Waits (routine timers ×SPEED) until `key` is on a break and still walking out to it, then puts
 * the timers back to normal speed so the break lasts (linger 4–10 s) while the test interrupts
 * it — a short walk out plus a 0.4 s linger could otherwise end it on its own first.
 */
async function waitWalkingOut(window: Page, key: string, timeout = 15_000): Promise<Char> {
  await setSpeed(window, SPEED)
  let found: Char | undefined
  await expect
    .poll(
      async () => {
        const c = await char(window, key)
        found = c
        return c !== undefined && c.routine !== 'none' && c.state === 'walkingToPlace'
      },
      { timeout, intervals: [50], message: `${key} never set out on a break` }
    )
    .toBe(true)
  // The in-page sampler (every 20 ms) may not have logged the walk out yet: wait until it has,
  // so a test's "after t0" samples never include it (the old AC7 flake: `walkingToPlace` before
  // `leaving`, logged after the SessionEnd was sent).
  await expect
    .poll(async () => {
      const last = (await readTrace(window)).log[key]?.at(-1)
      return last !== undefined && last.routine !== 'none' && last.state === 'walkingToPlace'
    })
    .toBe(true)
  await setSpeed(window, 1)
  return found!
}

/** Routine timers ×SPEED, then waits `rests` × the longest rest delay (no break may start). */
async function restFor(window: Page, rests: number): Promise<void> {
  await setSpeed(window, SPEED)
  await window.waitForTimeout(REST_MAX_MS * rests)
}

/** The first sample of `key` after page time `t0` that satisfies `ok`. */
async function firstAfter(
  window: Page,
  key: string,
  t0: number,
  ok: (s: Sample) => boolean
): Promise<Sample | undefined> {
  const trace = await readTrace(window)
  return (trace.log[key] ?? []).find((s) => s.t >= t0 && ok(s))
}

/**
 * The first sample of `key` after page time `t0` with its break over (`routine: none`), waiting
 * for the sampler to record it (it runs every 20 ms, so it may lag the scene by a sample).
 */
async function breakEndAfter(window: Page, key: string, t0: number): Promise<Sample> {
  let found: Sample | undefined
  await expect
    .poll(
      async () => {
        found = await firstAfter(window, key, t0, (s) => s.routine === 'none')
        return found !== undefined
      },
      { message: `${key}: break never ended` }
    )
    .toBe(true)
  return found!
}

/** One idle session (`SessionStart` only), settled at its seat; returns its home position. */
async function oneResting(
  window: Page,
  id: string
): Promise<{ key: string; x: number; y: number }> {
  await send(ev('SessionStart', id))
  const key = `${id}/main`
  await expect.poll(async () => (await char(window, key))?.state).toBe('seated')
  const c = (await char(window, key))!
  return { key, x: c.x, y: c.y }
}

test('AC1: an idle agent takes a break after the rest delay, lingers at a lounge spot or wander tile, comes back; breaks repeat', async () => {
  test.setTimeout(60_000)
  const window = await start()
  const home = await oneResting(window, 'rest')
  const phasesOf = (log: Sample[]): string[] =>
    log
      .map((s) => `${s.routine === 'none' ? 'none' : 'break'}:${s.state}`)
      .filter((p, i, all) => i === 0 || all[i - 1] !== p)
  // Repeats: a second break starts after the first one ended at the seat.
  await expect
    .poll(
      async () =>
        phasesOf((await readTrace(window)).log[home.key] ?? []).filter(
          (p) => p === 'break:walkingToPlace'
        ).length,
      { timeout: 40_000, message: 'no second break' }
    )
    .toBeGreaterThanOrEqual(2)
  const log = (await readTrace(window)).log[home.key]!
  expect(phasesOf(log).slice(0, 7)).toEqual([
    'none:entering',
    'none:seated',
    'break:walkingToPlace',
    'break:atPlace',
    'break:returning',
    'none:seated',
    'break:walkingToPlace'
  ])
  // The rest delay (×10: 1.5–2.5 s) passed seated before it set out (sampler slack 50 ms).
  const seatedAt = log.find((s) => s.state === 'seated')!.t
  const firstOut = log.find((s) => s.routine !== 'none')!
  expect(firstOut.t - seatedAt).toBeGreaterThanOrEqual(REST_MIN_MS - 50)
  expect(firstOut.t - seatedAt).toBeLessThanOrEqual(REST_MAX_MS + 500)
  // The stop is a lounge spot of its kind or a wander tile; it lingered there (0.4–1 s ×10).
  const stop = log.find((s) => s.routine !== 'none' && s.state === 'atPlace')!
  expect(BREAK_SPOTS.get(`${stop.x},${stop.y}`), JSON.stringify(stop)).toBe(stop.routine)
  const away = log.find((s) => s.t > stop.t && s.state === 'returning')!
  expect(away.t - stop.t).toBeGreaterThanOrEqual(400 - 50)
  // Back at the very same seat, the routine over.
  for (const s of log.filter((x) => x.state === 'seated')) {
    expect({ x: s.x, y: s.y, routine: s.routine }).toEqual({
      x: home.x,
      y: home.y,
      routine: 'none'
    })
  }
  expect(errors).toEqual([])
})

test('AC2: a tool use or a prompt during a break heads to the new target within 1 s', async () => {
  test.setTimeout(90_000)
  const window = await start()
  const home = await oneResting(window, 'busy')

  // Read during a break → back to the desk (state returning, routine over) within 1 s.
  await waitWalkingOut(window, home.key)
  let t0 = await pageNow(window)
  await send(pre('busy', 'Read', 'read-1'))
  await expect.poll(async () => (await char(window, home.key))?.routine).toBe('none')
  let back = await breakEndAfter(window, home.key, t0)
  expect(back.state).toBe('returning')
  expect(back.t - t0).toBeLessThanOrEqual(RESPONSE_MS)
  await expect
    .poll(async () => {
      const c = await char(window, home.key)
      return c && { state: c.state, x: c.x, y: c.y, anim: c.anim }
    })
    .toEqual({ state: 'seated', x: home.x, y: home.y, anim: 'read' })
  await send(ev('PostToolUse', 'busy', { tool_name: 'Read', tool_use_id: 'read-1' }))
  await send(ev('Stop', 'busy'))

  // Bash during a break → the server rack (the action / place mapping applies).
  await waitWalkingOut(window, home.key)
  t0 = await pageNow(window)
  await send(pre('busy', 'Bash', 'bash-1'))
  await expect.poll(async () => (await char(window, home.key))?.action).toBe('rack')
  back = await breakEndAfter(window, home.key, t0)
  expect(back.state).toBe('walkingToPlace')
  expect(back.t - t0).toBeLessThanOrEqual(RESPONSE_MS)
  await send(ev('PostToolUse', 'busy', { tool_name: 'Bash', tool_use_id: 'bash-1' }))
  await send(ev('Stop', 'busy'))
  await expect
    .poll(async () => {
      const c = await char(window, home.key)
      return c && { state: c.state, x: c.x, y: c.y }
    })
    .toEqual({ state: 'seated', x: home.x, y: home.y })

  // A prompt submit (working, no tool) during a break → back to the seat within 1 s, stays.
  await waitWalkingOut(window, home.key)
  t0 = await pageNow(window)
  await send(ev('UserPromptSubmit', 'busy', { prompt: 'go on' }))
  await expect.poll(async () => (await char(window, home.key))?.routine).toBe('none')
  back = await breakEndAfter(window, home.key, t0)
  expect(back.state).toBe('returning')
  expect(back.t - t0).toBeLessThanOrEqual(RESPONSE_MS)
  await waitSettled(window)
  // Working (no Stop): no new break, however long the rest delay would be.
  const settledAt = await pageNow(window)
  await restFor(window, 2)
  expect(await firstAfter(window, home.key, settledAt, (s) => s.routine !== 'none')).toBeUndefined()
  expect(await char(window, home.key)).toMatchObject({ state: 'seated', x: home.x, y: home.y })
  expect(errors).toEqual([])
})

test('AC3: a pending approval never leaves the seat; an approval during a break returns and raises the hand', async () => {
  test.setTimeout(60_000)
  const window = await start()
  // Waiting for an approval from the start: never sets out.
  await send(ev('SessionStart', 'ask'))
  await send(pre('ask', 'Edit', 'edit-1'))
  await send(permission('ask'))
  await expect.poll(async () => (await char(window, 'ask/main'))?.raisedHand).toBe(true)
  await waitSettled(window)
  const since = await pageNow(window)
  await restFor(window, 3)
  expect(await firstAfter(window, 'ask/main', since, (s) => s.routine !== 'none')).toBeUndefined()
  expect(await char(window, 'ask/main')).toMatchObject({
    state: 'seated',
    routine: 'none',
    raisedHand: true,
    anim: 'raise',
    attention: 'waiting'
  })

  // An idle agent on a break gets a permission prompt (no tool event first): it turns back at
  // once with its hand up and raises it at its seat.
  const home = await oneResting(window, 'break')
  await waitWalkingOut(window, home.key)
  const t0 = await pageNow(window)
  await send(permission('break'))
  await expect.poll(async () => (await char(window, home.key))?.raisedHand).toBe(true)
  const back = await breakEndAfter(window, home.key, t0)
  expect(back.state).toBe('returning')
  expect(back.t - t0).toBeLessThanOrEqual(RESPONSE_MS)
  await expect
    .poll(async () => {
      const c = await char(window, home.key)
      return c && { state: c.state, x: c.x, y: c.y, anim: c.anim, routine: c.routine }
    })
    .toEqual({ state: 'seated', x: home.x, y: home.y, anim: 'raise', routine: 'none' })
  // Walking back it already shows the raised hand.
  const log = (await readTrace(window)).log[home.key]!
  expect(log.some((s) => s.t >= t0 && s.state === 'returning' && s.anim === 'walkRaise')).toBe(true)
  // And stays seated while the approval is pending.
  const seated = await pageNow(window)
  await restFor(window, 2)
  expect(await firstAfter(window, home.key, seated, (s) => s.routine !== 'none')).toBeUndefined()
  expect(errors).toEqual([])
})

test('AC4: a quiet session stays seated; turning quiet during a break walks back', async () => {
  test.setTimeout(60_000)
  const window = await start()
  const home = await oneResting(window, 'calm')
  await waitWalkingOut(window, home.key)
  const t0 = await pageNow(window)
  // 15 min without events (attention clock offset): quiet, drawn dimmed.
  await canvas(window).evaluate((el, ms) => {
    ;(
      el as unknown as { pixelOfficeSetClockOffset: (ms: number) => void }
    ).pixelOfficeSetClockOffset(ms)
  }, QUIET_MS + 60_000)
  await expect.poll(async () => (await char(window, home.key))?.attention).toBe('quiet')
  expect((await breakEndAfter(window, home.key, t0)).state).toBe('returning')
  await expect
    .poll(async () => {
      const c = await char(window, home.key)
      return c && { state: c.state, x: c.x, y: c.y, routine: c.routine }
    })
    .toEqual({ state: 'seated', x: home.x, y: home.y, routine: 'none' })
  const seated = await pageNow(window)
  await restFor(window, 3)
  expect(await firstAfter(window, home.key, seated, (s) => s.routine !== 'none')).toBeUndefined()
  expect(await char(window, home.key)).toMatchObject({ attention: 'quiet', state: 'seated' })
  expect(errors).toEqual([])
})

test('AC5: 8 resting agents — no two ever still on one spot, lounge spots never shared', async () => {
  test.setTimeout(90_000)
  const window = await start()
  for (const id of ['crowd-a', 'crowd-b']) {
    await send(ev('SessionStart', id))
    for (const sub of ['s1', 's2', 's3']) {
      await send(ev('SubagentStart', id, { agent_id: sub, agent_type: 'helper' }))
    }
    await send(ev('Stop', id))
  }
  await expect(canvas(window)).toHaveAttribute('data-characters', '8')
  await window.waitForTimeout(25_000)
  const trace = await readTrace(window)
  expect(trace.shared).toEqual([])
  // Breaks really overlapped (several characters on a break at once).
  expect(trace.maxOnBreak).toBeGreaterThanOrEqual(4)
  const stops = Object.values(trace.log).flatMap((log) =>
    log.filter((s) => s.routine !== 'none' && s.state === 'atPlace')
  )
  expect(new Set(stops.map((s) => s.routine)).size).toBeGreaterThanOrEqual(3)
  for (const stop of stops) {
    // A chat (US-004) stands on wander tiles too.
    const kind = stop.routine === 'chat' ? 'wander' : stop.routine
    expect(BREAK_SPOTS.get(`${stop.x},${stop.y}`), JSON.stringify(stop)).toBe(kind)
  }
  expect(Object.keys(trace.log)).toHaveLength(8)
  expect(errors).toEqual([])
})

test('AC6: Ambient life off and Reduce motion keep agents seated; life off mid-break walks back', async () => {
  test.setTimeout(90_000)
  const window = await start()
  const setLife = (on: boolean): Promise<unknown> =>
    window.evaluate(
      (value) =>
        (
          window as unknown as {
            pixelOffice: { setPref: (k: string, v: boolean) => Promise<unknown> }
          }
        ).pixelOffice.setPref('ambientLife', value),
      on
    )
  const home = await oneResting(window, 'still')

  // Preference off mid-break → walks back at once and stays seated.
  await waitWalkingOut(window, home.key)
  let t0 = await pageNow(window)
  await setLife(false)
  await expect.poll(async () => (await scene(window)).ambient.life).toBe(false)
  let back = await breakEndAfter(window, home.key, t0)
  expect(back.state).toBe('returning')
  expect(back.t - t0).toBeLessThanOrEqual(RESPONSE_MS)
  await expect
    .poll(async () => {
      const c = await char(window, home.key)
      return c && { state: c.state, x: c.x, y: c.y }
    })
    .toEqual({ state: 'seated', x: home.x, y: home.y })
  let since = await pageNow(window)
  await restFor(window, 3)
  expect(await firstAfter(window, home.key, since, (s) => s.routine !== 'none')).toBeUndefined()

  // Life on again: breaks resume.
  await setLife(true)
  await waitWalkingOut(window, home.key)

  // Reduce motion mid-break → walks back, stays seated while it is on.
  t0 = await pageNow(window)
  await window.emulateMedia({ reducedMotion: 'reduce' })
  await expect.poll(async () => (await scene(window)).ambient.life).toBe(false)
  back = await breakEndAfter(window, home.key, t0)
  expect(back.state).toBe('returning')
  expect(back.t - t0).toBeLessThanOrEqual(RESPONSE_MS)
  await expect
    .poll(async () => {
      const c = await char(window, home.key)
      return c && { state: c.state, x: c.x, y: c.y }
    })
    .toEqual({ state: 'seated', x: home.x, y: home.y })
  since = await pageNow(window)
  await restFor(window, 3)
  expect(await firstAfter(window, home.key, since, (s) => s.routine !== 'none')).toBeUndefined()
  expect(errors).toEqual([])
})

test('AC7: SessionEnd during a break leaves through the door', async () => {
  test.setTimeout(60_000)
  const window = await start()
  const home = await oneResting(window, 'bye')
  await waitWalkingOut(window, home.key)
  const t0 = await pageNow(window)
  await send(ev('SessionEnd', 'bye'))
  await expect(canvas(window)).toHaveAttribute('data-characters', '0')
  const log = (await readTrace(window)).log[home.key]!
  const leaving = log.find((s) => s.t >= t0 && s.state === 'leaving')
  expect(leaving?.routine).toBe('none')
  // Straight to the door from where it was: no detour back to the seat or the lounge.
  expect(log.filter((s) => s.t >= t0).map((s) => s.state)).toEqual(['leaving'])
  // Its last position was at the door.
  await expect.poll(async () => (await readTrace(window)).gone[home.key]).toBeDefined()
  const last = (await readTrace(window)).gone[home.key]!
  expect(Math.abs(last.x - DOOR_TILE.x * TILE)).toBeLessThanOrEqual(TILE)
  expect(Math.abs(last.y - DOOR_TILE.y * TILE)).toBeLessThanOrEqual(TILE)
  expect(errors).toEqual([])
})

test('the routine speed probe is absent without the scene probe', async () => {
  launched = await launchApp({ env: { PIXEL_OFFICE_SCENE_PROBE: '' } })
  const window = await launched.app.firstWindow()
  await expect(canvas(window)).toHaveAttribute('data-loop', /.+/, { timeout: 15_000 })
  expect(
    await canvas(window).evaluate((el) => ({
      speed: 'pixelOfficeSetRoutineSpeed' in el,
      scene: 'pixelOfficeScene' in el
    }))
  ).toEqual({ speed: false, scene: false })
})

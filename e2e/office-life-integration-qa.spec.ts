// QA office-life integration (EPIC mode): cross-story journeys the story specs check one at a
// time. Built app, isolated userData, real hook events over TCP.
//
// J1 (night, 22:00): a chat (US-004) next to a typist with sparks + glow (US-006) and a session
//    waiting for an approval (glanceability US-001), all under night lighting (US-005). Mid-chat:
//    Day/night off → day, on → night, the probe clock to noon → day — the chat goes on through
//    every lighting change; then Ambient life off (US-007) mid-chat → both chatters head back
//    within 1 s, the chat bubble and the sparks go within 1 s, the glow stays. The approval
//    session never leaves its seat, its hand stays up and its approval bubble stays on throughout.
// J2: Reduce motion on mid-chat (US-007 AC3) ends the chat within 1 s; off again → breaks resume
//    live without a relaunch.
// J3 (@perf, real hide): routines in flight when the window is hidden (ADR-006 push gating,
//    US-001 AC4): while hidden one character on a break gets a tool use, the other an approval,
//    and the lighting clock moves; on show both leave their break within 1 s (the approval one
//    raises its hand), the lighting matches the new time, nothing threw.
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { SceneSummary } from '../src/renderer/engine/scene'
import { NO_BREAKS, launchApp, postEvent, readToken, type LaunchedApp } from './helpers'
import {
  inPage,
  onWindow,
  screenLocked,
  sleep,
  spawnInspected,
  WIN,
  type Inspected
} from './inspected'

const SPEED = 10
const RESPONSE_MS = 1_000
/** Two idle sessions whose agents pick a chat on their first break (deterministic seeds). */
const A = 'talk-a'
const B = 'talk-b'
const KEYS = [`${A}/main`, `${B}/main`]
const ASK = 'qa-ask'
const TYPE = 'qa-type'

let launched: LaunchedApp | undefined
let inspected: Inspected | undefined
let token = ''
const errors: string[] = []

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
  await inspected?.dispose()
  inspected = undefined
})

const canvas = (window: Page): Locator => window.getByTestId('office-canvas')

function scene(window: Page): Promise<SceneSummary> {
  return canvas(window).evaluate(
    (el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene
  )
}

const setSpeed = (window: Page, speed: number): Promise<void> =>
  canvas(window).evaluate((el, value) => {
    ;(
      el as unknown as { pixelOfficeSetRoutineSpeed: (s: number) => void }
    ).pixelOfficeSetRoutineSpeed(value)
  }, speed)

const setLocalTime = (window: Page, minutes: number | null): Promise<void> =>
  canvas(window).evaluate((el, value) => {
    ;(
      el as unknown as { pixelOfficeSetLocalTime: (m: number | null) => void }
    ).pixelOfficeSetLocalTime(value)
  }, minutes)

const setPref = (window: Page, key: string, on: boolean): Promise<unknown> =>
  window.evaluate(
    ([k, value]) =>
      (
        window as unknown as {
          pixelOffice: { setPref: (k: string, v: boolean) => Promise<unknown> }
        }
      ).pixelOffice.setPref(k as string, value as boolean),
    [key, on] as const
  )

async function send(port: number, body: Record<string, unknown>): Promise<void> {
  expect((await postEvent(port, token, body)).status).toBe(202)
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

interface Trace {
  /** Routine / state changes of the chatters (page clock). */
  log: Record<string, { t: number; routine: string; state: string }[]>
  /** Chat bubble owners at every change. */
  chats: { t: number; keys: string[] }[]
  /** Sparks drawn at every change. */
  sparks: { t: number; n: number }[]
  /** The approval session's character leaving its seat / hand / bubble (should stay empty). */
  askBroken: string[]
  /** Chat bubbles over the approval bubble or a cue head (should stay empty). */
  overlaps: string[]
}

/** Samples the scene every 20 ms in the page (characters, chat bubbles, sparks, the asker). */
async function installSampler(window: Page, ask: string | undefined): Promise<void> {
  await canvas(window).evaluate((el, askKey) => {
    const w = window as unknown as { __qa?: Trace & { last: Record<string, string> } }
    if (w.__qa) return
    const rt: Trace & { last: Record<string, string> } = (w.__qa = {
      log: {},
      chats: [],
      sparks: [],
      askBroken: [],
      overlaps: [],
      last: {}
    })
    let lastChats = ''
    let lastSparks = -1
    let home: { x: number; y: number } | undefined
    const hit = (
      a: { x: number; y: number; w: number; h: number },
      b: { x: number; y: number; w: number; h: number }
    ): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
    setInterval(() => {
      const s = (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene
      const t = performance.now()
      for (const c of s.characters) {
        const sig = `${c.routine}:${c.state}`
        if (rt.last[c.key] !== sig)
          (rt.log[c.key] ??= []).push({ t, routine: c.routine, state: c.state })
        rt.last[c.key] = sig
      }
      const chats = s.bubbles.filter((b) => b.kind === 'chat')
      const keys = chats.map((b) => b.key).sort()
      if (keys.join(',') !== lastChats) {
        lastChats = keys.join(',')
        rt.chats.push({ t, keys })
      }
      if (s.effects.particles !== lastSparks) {
        lastSparks = s.effects.particles
        rt.sparks.push({ t, n: lastSparks })
      }
      if (askKey && rt.askBroken.length < 20) {
        const c = s.characters.find((x) => x.key === askKey)
        if (c && c.state === 'seated') {
          home ??= { x: c.x, y: c.y }
          if (c.x !== home.x || c.y !== home.y) rt.askBroken.push(`moved ${c.x},${c.y}`)
          if (c.routine !== 'none') rt.askBroken.push(`routine ${c.routine}`)
          if (!c.raisedHand) rt.askBroken.push('hand down')
          const approval = s.bubbles.find((b) => b.key === askKey && b.kind === 'approval')
          if (!approval) rt.askBroken.push('no approval bubble')
          for (const b of chats) {
            if (approval && hit(b, approval) && rt.overlaps.length < 20)
              rt.overlaps.push(`${b.key} over approval`)
          }
        } else if (home) rt.askBroken.push(`state ${c?.state}`)
      }
    }, 20)
  }, ask)
}

const readTrace = (window: Page): Promise<Trace> =>
  window.evaluate(() => {
    const rt = (window as unknown as { __qa: Trace }).__qa
    return {
      log: rt.log,
      chats: rt.chats,
      sparks: rt.sparks,
      askBroken: rt.askBroken,
      overlaps: rt.overlaps
    }
  })

const pageNow = (window: Page): Promise<number> => window.evaluate(() => performance.now())

const chatters = async (window: Page): Promise<string> =>
  (await scene(window)).characters
    .filter((c) => KEYS.includes(c.key))
    .map((c) => `${c.routine}:${c.state}`)
    .join(',')

async function launch(env: Record<string, string> = {}): Promise<Page> {
  errors.length = 0
  launched = await launchApp({ prefs: NO_BREAKS, env })
  const window = await launched.app.firstWindow()
  window.on('pageerror', (error) => errors.push(String(error)))
  window.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  token = readToken(launched.userDataDir)
  await expect(canvas(window)).toHaveAttribute('data-loop', /.+/, { timeout: 15_000 })
  await window.emulateMedia({ reducedMotion: 'no-preference' })
  await expect
    .poll(async () => (await scene(window)).ambient)
    .toMatchObject({ life: false, prefsKnown: true, reducedMotion: false })
  return window
}

/** Seats the two chatters, then turns Ambient life on with routine timers ×SPEED. */
async function startChat(window: Page): Promise<Map<string, { x: number; y: number }>> {
  for (const id of [A, B]) await send(launched!.port, ev('SessionStart', id))
  await expect.poll(() => chatters(window)).toBe('none:seated,none:seated')
  const homes = new Map(
    (await scene(window)).characters.map((c) => [c.key, { x: c.x, y: c.y }] as const)
  )
  await setSpeed(window, SPEED)
  await setPref(window, 'ambientLife', true)
  await expect.poll(async () => (await scene(window)).ambient.life).toBe(true)
  await expect
    .poll(() => chatters(window), {
      timeout: 45_000,
      intervals: [50],
      message: 'the two never paired up for a chat'
    })
    .toMatch(/^chat:\w+,chat:\w+$/)
  await setSpeed(window, 1)
  await expect
    .poll(async () => (await scene(window)).bubbles.some((b) => b.kind === 'chat'), {
      timeout: 20_000,
      intervals: [50],
      message: 'no chat bubble'
    })
    .toBe(true)
  return homes
}

/** First sample at or after `t0` where `pred` holds, from a change log. */
function firstAfter<T extends { t: number }>(list: T[], t0: number, pred: (x: T) => boolean): T {
  const found = list.find((x) => x.t >= t0 && pred(x))
  expect(found, 'no matching sample after the change').toBeDefined()
  return found!
}

test('QA J1 night: chat beside a typist and an approval — lighting changes mid-chat keep it, Ambient life off ends it ≤ 1 s, sparks stop, glow and the approval cue stay', async () => {
  test.setTimeout(120_000)
  const window = await launch({ PIXEL_OFFICE_LOCAL_TIME: '1320' })
  const port = launched!.port
  expect((await scene(window)).lighting.phase).toBe('night')
  // An agent typing (Edit, still running) and a session waiting for an approval.
  await send(port, ev('SessionStart', TYPE))
  await send(port, pre(TYPE, 'Edit', 'qa-edit-1'))
  await send(port, ev('SessionStart', ASK))
  await send(port, pre(ASK, 'Edit', 'qa-edit-ask'))
  await send(port, permission(ASK))
  const askKey = `${ASK}/main`
  await expect
    .poll(async () => {
      const s = await scene(window)
      const ask = s.characters.find((c) => c.key === askKey)
      const typist = s.characters.find((c) => c.key === `${TYPE}/main`)
      return [ask?.state, ask?.raisedHand, typist?.state, typist?.action].join(',')
    })
    .toBe('seated,true,seated,type')
  // Life is off: the typist's PC glows, no sparks.
  await expect.poll(async () => (await scene(window)).effects.glows).toBeGreaterThanOrEqual(1)
  expect((await scene(window)).effects.particles).toBe(0)
  await installSampler(window, askKey)

  const homes = await startChat(window)
  // Life on: the typist sparks at night while the two chat.
  await expect.poll(async () => (await scene(window)).effects.particles).toBeGreaterThan(0)
  const night = await scene(window)
  expect(night.lighting.phase).toBe('night')
  const nightLevel = night.lighting.level

  // ---- Lighting changes mid-chat: Day/night off → day; on → night; probe clock noon → day ----
  const fullBefore = await canvas(window).evaluate(
    (el) =>
      (el as unknown as { pixelOfficeDrawStats: { fullDraws: number } }).pixelOfficeDrawStats
        .fullDraws
  )
  await setPref(window, 'dayNight', false)
  await expect
    .poll(async () => (await scene(window)).lighting.phase, { timeout: RESPONSE_MS })
    .toBe('day')
  expect(await chatters(window)).toMatch(/^chat:\w+,chat:\w+$/)
  await setPref(window, 'dayNight', true)
  await expect
    .poll(async () => (await scene(window)).lighting.level, { timeout: RESPONSE_MS })
    .toBe(nightLevel)
  expect(await chatters(window)).toMatch(/^chat:\w+,chat:\w+$/)
  await setLocalTime(window, 720)
  await expect
    .poll(async () => (await scene(window)).lighting.phase, { timeout: RESPONSE_MS })
    .toBe('day')
  // Each lighting change redraws the whole frame (US-005), even mid-chat with partial redraws.
  await expect
    .poll(() =>
      canvas(window).evaluate(
        (el) =>
          (el as unknown as { pixelOfficeDrawStats: { fullDraws: number } }).pixelOfficeDrawStats
            .fullDraws
      )
    )
    .toBeGreaterThanOrEqual(fullBefore + 3)
  await setLocalTime(window, 1320)

  // ---- Ambient life off mid-chat ----
  expect(await chatters(window), 'chat still on when life goes off').toMatch(
    /^chat:atPlace,chat:atPlace$/
  )
  const t0 = await pageNow(window)
  await setPref(window, 'ambientLife', false)
  await expect
    .poll(() => chatters(window), { timeout: RESPONSE_MS, intervals: [25] })
    .toMatch(/^none:(returning|seated),none:(returning|seated)$/)
  await expect
    .poll(async () => (await readTrace(window)).sparks.some((x) => x.t >= t0 && x.n === 0))
    .toBe(true)
  await expect
    .poll(async () => (await readTrace(window)).chats.some((c) => c.t >= t0 && c.keys.length === 0))
    .toBe(true)
  const trace = await readTrace(window)
  // Neither chatter left the chat before life went off (lighting toggles never ended it).
  for (const key of KEYS) {
    const before = trace.log[key]!.filter((x) => x.t < t0)
    expect(before.at(-1), key).toMatchObject({ routine: 'chat', state: 'atPlace' })
    const left = firstAfter(trace.log[key]!, t0, (x) => x.routine === 'none')
    expect(left.t - t0, `${key} left the chat`).toBeLessThanOrEqual(RESPONSE_MS)
  }
  expect(firstAfter(trace.chats, t0, (c) => c.keys.length === 0).t - t0).toBeLessThanOrEqual(
    RESPONSE_MS
  )
  expect(firstAfter(trace.sparks, t0, (x) => x.n === 0).t - t0).toBeLessThanOrEqual(RESPONSE_MS)
  // Back at their own seats; the glow stays (state, not ambience); still night.
  await expect
    .poll(
      async () =>
        (await scene(window)).characters
          .filter((c) => KEYS.includes(c.key))
          .map((c) => ({ key: c.key, state: c.state, x: c.x, y: c.y })),
      { timeout: 20_000 }
    )
    .toEqual(KEYS.map((key) => ({ key, state: 'seated', ...homes.get(key)! })))
  const after = await scene(window)
  expect(after.effects.glows).toBeGreaterThanOrEqual(1)
  expect(after.effects.particles).toBe(0)
  expect(after.lighting.phase).toBe('night')
  // The approval session never moved, kept its hand up and its approval bubble the whole time.
  const final = await readTrace(window)
  expect(final.askBroken).toEqual([])
  expect(final.overlaps).toEqual([])
  expect(errors).toEqual([])
})

test('QA J2: Reduce motion on mid-chat ends it within 1 s; off again resumes breaks live', async () => {
  test.setTimeout(120_000)
  const window = await launch()
  await installSampler(window, undefined)
  await startChat(window)
  expect(await chatters(window)).toMatch(/^chat:\w+,chat:\w+$/)
  const t0 = await pageNow(window)
  await window.emulateMedia({ reducedMotion: 'reduce' })
  await expect
    .poll(async () => (await scene(window)).ambient, { timeout: RESPONSE_MS })
    .toMatchObject({ life: false, reducedMotion: true })
  await expect
    .poll(async () => (await readTrace(window)).chats.some((c) => c.t >= t0 && c.keys.length === 0))
    .toBe(true)
  const trace = await readTrace(window)
  for (const key of KEYS) {
    const left = firstAfter(trace.log[key]!, t0, (x) => x.routine === 'none')
    expect(left.t - t0, `${key} left the chat`).toBeLessThanOrEqual(RESPONSE_MS)
  }
  expect(firstAfter(trace.chats, t0, (c) => c.keys.length === 0).t - t0).toBeLessThanOrEqual(
    RESPONSE_MS
  )
  // The preference is untouched; everyone sits down and stays down while Reduce motion is on.
  await expect.poll(() => chatters(window), { timeout: 20_000 }).toBe('none:seated,none:seated')
  await setSpeed(window, SPEED)
  await sleep(4_000) // ≥ 40 s of routine time: a break would have started with life on
  expect(await chatters(window)).toBe('none:seated,none:seated')
  // Reduce motion off: life comes back live (the preference still says on), breaks resume.
  await window.emulateMedia({ reducedMotion: 'no-preference' })
  await expect
    .poll(async () => (await scene(window)).ambient, { timeout: RESPONSE_MS })
    .toMatchObject({ life: true, reducedMotion: false })
  await expect
    .poll(
      async () =>
        (await scene(window)).characters.some((c) => KEYS.includes(c.key) && c.routine !== 'none'),
      { timeout: 45_000, intervals: [100] }
    )
    .toBe(true)
  expect(errors).toEqual([])
})

const CANVAS = `document.querySelector('[data-testid="office-canvas"]')`

/** Runs `code` on the office window and waits until main has emitted `event` for it. */
async function afterEvent(a: Inspected, event: string, code: string): Promise<void> {
  await a.evaluate(
    onWindow(`w.__qaSeen = false; w.once('${event}', () => { w.__qaSeen = true }); ${code}`)
  )
  await expect
    .poll(() => a.evaluate<boolean>(`${WIN}.__qaSeen === true`), { timeout: 10_000 })
    .toBe(true)
}

interface Brief {
  key: string
  routine: string
  state: string
  raisedHand: boolean
  action: string
}

test('QA J3: routines in flight while hidden — a tool use and an approval arrive hidden; on show both leave their break within 1 s, lighting follows the moved clock @perf', async () => {
  test.skip(screenLocked(), 'macOS screen is locked: real hide cannot be observed')
  test.setTimeout(180_000)
  inspected = await spawnInspected({ PIXEL_OFFICE_LOCAL_TIME: '1320' })
  const a = inspected
  token = readToken(a.userDataDir)
  await expect
    .poll(() => inPage<string | null>(a, `${CANVAS}?.dataset.loop ?? null`), { timeout: 30_000 })
    .not.toBeNull()
  await a.evaluate(onWindow('w.show(); w.focus()'))
  const brief = (): Promise<Brief[] | null> =>
    inPage<Brief[] | null>(
      a,
      `${CANVAS}.pixelOfficeScene.characters.map((c) => ({ key: c.key, routine: c.routine, state: c.state, raisedHand: c.raisedHand, action: c.action })).sort((x, y) => x.key < y.key ? -1 : 1)`
    )
  const H1 = 'qa-h1'
  const H2 = 'qa-h2'
  for (const id of [H1, H2]) await send(a.port, ev('SessionStart', id))
  await expect
    .poll(async () => (await brief())?.map((c) => c.state).join(','), { timeout: 20_000 })
    .toBe('seated,seated')
  expect(await inPage<boolean>(a, `${CANVAS}.pixelOfficeScene.ambient.life`)).toBe(true)
  await inPage(a, `${CANVAS}.pixelOfficeSetRoutineSpeed(${SPEED})`)
  // Both on a break (any kind, walking or lingering).
  await expect
    .poll(async () => (await brief())?.every((c) => c.routine !== 'none'), {
      timeout: 60_000,
      intervals: [100]
    })
    .toBe(true)
  await inPage(a, `${CANVAS}.pixelOfficeSetRoutineSpeed(1)`)
  expect((await brief())!.map((c) => c.routine)).not.toContain('none')

  await afterEvent(a, 'hide', 'w.hide()')
  await expect
    .poll(() => inPage<string>(a, 'document.visibilityState'), { timeout: 10_000 })
    .toBe('hidden')
  // While hidden: a tool use for one, an approval for the other, and the clock moves to noon.
  await send(a.port, pre(H1, 'Edit', 'qa-h1-edit'))
  await send(a.port, pre(H2, 'Edit', 'qa-h2-edit'))
  await send(a.port, permission(H2))
  await inPage(a, `${CANVAS}.pixelOfficeSetLocalTime(720)`)
  await sleep(2_500)
  // Nothing reached the renderer: both still on their breaks there.
  expect((await brief())!.map((c) => c.routine)).not.toContain('none')

  const shownAt = Date.now()
  await a.evaluate(onWindow('w.show(); w.focus()'))
  const left: Record<string, number> = {}
  await expect
    .poll(
      async () => {
        const list = (await brief()) ?? []
        for (const c of list) {
          const done = c.routine === 'none' && (c.key.startsWith(H2) ? c.raisedHand : true)
          if (done && left[c.key] === undefined) left[c.key] = Date.now() - shownAt
        }
        return Object.keys(left).sort()
      },
      { timeout: 5_000, intervals: [25] }
    )
    .toEqual([`${H1}/main`, `${H2}/main`])
  console.log('[QA office-life J3] left the break after show (ms):', JSON.stringify(left))
  for (const [key, ms] of Object.entries(left)) {
    expect(ms, `${key} left its break after show`).toBeLessThanOrEqual(RESPONSE_MS)
  }
  // They end up where their new state puts them: typing at the desk, hand up at the desk.
  await expect
    .poll(async () => (await brief())?.map((c) => [c.key, c.state, c.action, c.raisedHand]), {
      timeout: 20_000
    })
    .toEqual([
      [`${H1}/main`, 'seated', 'type', false],
      [`${H2}/main`, 'seated', 'type', true]
    ])
  expect(await inPage<string>(a, `${CANVAS}.pixelOfficeScene.lighting.phase`)).toBe('day')
  // No break starts for the asker; the typist is working, so neither leaves again.
  await inPage(a, `${CANVAS}.pixelOfficeSetRoutineSpeed(${SPEED})`)
  await sleep(4_000)
  expect((await brief())!.map((c) => [c.routine, c.state])).toEqual([
    ['none', 'seated'],
    ['none', 'seated']
  ])
})

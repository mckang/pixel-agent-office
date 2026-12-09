// office-life US-004: resting agents chat. Built app, isolated userData, real hook events over
// TCP, Ambient life off at launch (so every agent is seated first) and turned on once all are
// seated: their rest timers start together. The gated routine speed probe runs the routine timers
// ×10 until the chat has started (walking keeps its normal speed), then back to ×1 so the chat
// lasts its real 3–6 s. An in-page sampler (every 20 ms) records each character's routine / state
// and the chat bubbles shown, with the page clock.
// - AC1: two resting agents pair up, stand on adjacent wander tiles facing each other, and take
//   turns showing a `chat` bubble for 3–6 s; then both walk back to their seats.
// - AC2: a tool use for one chatter → it heads back within 1 s, the other ends the chat, the
//   chat bubble is gone within 1 s and never comes back during the interrupt.
// - AC3: chat bubbles never overlap a real bubble, a nameplate or an approval cue; a permission
//   request for a chatter replaces its chat bubble with the approval bubble. The scene summary
//   never carries bubble text. US-004 T2: chat symbols are pixel sprites (box sized to them).
import { expect, test, type Locator, type Page } from '@playwright/test'
import { headObstacles } from '../src/renderer/engine/bubbles'
import { TILE } from '../src/renderer/engine/layout'
import { WANDER_TILES } from '../src/renderer/engine/routines'
import type { SceneSummary } from '../src/renderer/engine/scene'
import { CHAT_SPRITES } from '../src/renderer/engine/sprites'
import { NO_BREAKS, launchApp, postEvent, readToken, type LaunchedApp } from './helpers'

const SPEED = 10
const RESPONSE_MS = 1_000
/** Two idle sessions whose agents pick a chat on their first break (deterministic seeds). */
const A = 'talk-a'
const B = 'talk-b'
const KEYS = [`${A}/main`, `${B}/main`]

let launched: LaunchedApp | undefined
let token = ''
const errors: string[] = []

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
})

const canvas = (window: Page): Locator => window.getByTestId('office-canvas')

function scene(window: Page): Promise<SceneSummary> {
  return canvas(window).evaluate(
    (el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene
  )
}

async function setSpeed(window: Page, speed: number): Promise<void> {
  await canvas(window).evaluate((el, value) => {
    ;(
      el as unknown as { pixelOfficeSetRoutineSpeed: (s: number) => void }
    ).pixelOfficeSetRoutineSpeed(value)
  }, speed)
}

const setLife = (window: Page, on: boolean): Promise<unknown> =>
  window.evaluate(
    (value) =>
      (
        window as unknown as {
          pixelOffice: { setPref: (k: string, v: boolean) => Promise<unknown> }
        }
      ).pixelOffice.setPref('ambientLife', value),
    on
  )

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

interface Sample {
  t: number
  routine: string
  state: string
}

interface Trace {
  log: Record<string, Sample[]>
  /** Chat bubble owners at every change (page time). */
  chats: { t: number; keys: string[] }[]
  /** Chat bubbles found overlapping a real bubble or a label (should stay empty). */
  overlaps: string[]
  /**
   * Chat bubbles still shown more than STALE_MS after their owner stopped lingering on a chat
   * (should stay empty). The summary's bubbles are the ones last drawn while its characters are
   * live, so a snapshot shows up in `characters` up to a frame (125 ms unfocused) before the
   * overlay redraw drops the bubble.
   */
  stray: string[]
}

async function installSampler(window: Page): Promise<void> {
  await canvas(window).evaluate((el) => {
    const w = window as unknown as { __chat?: Trace & { last: Record<string, string> } }
    if (w.__chat) return
    const rt: Trace & { last: Record<string, string> } = (w.__chat = {
      log: {},
      chats: [],
      overlaps: [],
      stray: [],
      last: {}
    })
    const hit = (
      a: { x: number; y: number; w: number; h: number },
      b: { x: number; y: number; w: number; h: number }
    ): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
    let lastChats = ''
    const strayFrom: Record<string, number> = {}
    const STALE_MS = 250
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
      for (const b of chats) {
        for (const r of s.bubbles) {
          if (r.kind !== 'chat' && hit(b, r) && rt.overlaps.length < 20) {
            rt.overlaps.push(`${b.key} over ${r.kind} ${r.key}`)
          }
        }
        for (const l of s.labels) {
          if (hit(b, l) && rt.overlaps.length < 20) rt.overlaps.push(`${b.key} over label`)
        }
        const owner = s.characters.find((c) => c.key === b.key)
        if (!owner || owner.routine !== 'chat' || owner.state !== 'atPlace') {
          strayFrom[b.key] ??= t
          if (t - strayFrom[b.key]! > STALE_MS && rt.stray.length < 20) {
            rt.stray.push(`${b.key}:${owner?.routine}:${owner?.state}`)
          }
        } else delete strayFrom[b.key]
      }
      for (const key of Object.keys(strayFrom)) {
        if (!chats.some((b) => b.key === key)) delete strayFrom[key]
      }
    }, 20)
  })
}

function readTrace(window: Page): Promise<Trace> {
  return window.evaluate(() => {
    const rt = (window as unknown as { __chat: Trace }).__chat
    return { log: rt.log, chats: rt.chats, overlaps: rt.overlaps, stray: rt.stray }
  })
}

const pageNow = (window: Page): Promise<number> => window.evaluate(() => performance.now())

/**
 * Launches with Ambient life off, seats the sessions (`extra` first: e.g. one waiting for an
 * approval), then turns life on with the routine timers ×SPEED.
 */
async function start(extra: (window: Page) => Promise<void> = async () => {}): Promise<Page> {
  errors.length = 0
  launched = await launchApp({ prefs: NO_BREAKS })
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
  await installSampler(window)
  await extra(window)
  for (const id of [A, B]) await send(ev('SessionStart', id))
  await expect
    .poll(async () =>
      (await scene(window)).characters
        .filter((c) => KEYS.includes(c.key))
        .map((c) => c.state)
        .join(',')
    )
    .toBe('seated,seated')
  await setSpeed(window, SPEED)
  await setLife(window, true)
  await expect.poll(async () => (await scene(window)).ambient.life).toBe(true)
  return window
}

/** Waits until both agents are on the chat and one shows a chat bubble (timers back to ×1). */
async function waitTalking(window: Page): Promise<SceneSummary> {
  await expect
    .poll(
      async () =>
        (await scene(window)).characters
          .filter((c) => KEYS.includes(c.key))
          .map((c) => c.routine)
          .join(','),
      { timeout: 45_000, intervals: [50], message: 'the two never paired up for a chat' }
    )
    .toBe('chat,chat')
  await setSpeed(window, 1)
  let found: SceneSummary | undefined
  await expect
    .poll(
      async () => {
        found = await scene(window)
        return found.bubbles.some((b) => b.kind === 'chat')
      },
      { timeout: 20_000, intervals: [50], message: 'no chat bubble' }
    )
    .toBe(true)
  return found!
}

const SPRITE_WIDTHS = Object.values(CHAT_SPRITES).map((sprite) => sprite.w)

const WANDER = new Set(WANDER_TILES.map((t) => `${t.x * TILE},${t.y * TILE}`))

test('AC1: two resting agents meet on adjacent tiles, face each other, chat 3–6 s, walk back', async () => {
  test.setTimeout(90_000)
  const window = await start()
  const homes = new Map(
    (await scene(window)).characters.map((c) => [c.key, { x: c.x, y: c.y }] as const)
  )
  const s = await waitTalking(window)
  const pair = s.characters.filter((c) => KEYS.includes(c.key)).sort((a, b) => a.x - b.x)
  const [left, right] = pair
  expect(pair.map((c) => [c.routine, c.state])).toEqual([
    ['chat', 'atPlace'],
    ['chat', 'atPlace']
  ])
  expect(right.x - left.x).toBe(TILE)
  expect(right.y).toBe(left.y)
  expect([left.facing, right.facing]).toEqual(['right', 'left'])
  for (const c of pair) expect(WANDER.has(`${c.x},${c.y}`), `${c.x},${c.y}`).toBe(true)
  const chat = s.bubbles.filter((b) => b.kind === 'chat')
  expect(chat).toHaveLength(1)
  expect(KEYS).toContain(chat[0].key)
  // The summary carries no bubble text.
  expect('text' in chat[0]).toBe(false)
  // T2 (QA F1): the symbol is a 7-row pixel sprite at the world scale with a 2 world px margin,
  // so the box is a whole number of world px: 11 tall, 11–12 wide (sprites 7–8 wide).
  const scale = s.view!.scale
  expect(chat[0].iconScale).toBe(scale)
  expect(chat[0].h).toBe(11 * scale)
  expect(SPRITE_WIDTHS.map((w) => (w + 4) * scale)).toContain(chat[0].w)

  // Both back at their seats, the chat over.
  await expect
    .poll(
      async () =>
        (await scene(window)).characters
          .filter((c) => KEYS.includes(c.key))
          .map((c) => ({ key: c.key, state: c.state, routine: c.routine, x: c.x, y: c.y })),
      { timeout: 30_000 }
    )
    .toEqual(KEYS.map((key) => ({ key, state: 'seated', routine: 'none', ...homes.get(key)! })))
  const trace = await readTrace(window)
  // Chat bubbles: shown 3–6 s in all (page clock, sampler slack), always one at a time, both
  // took a turn, and never on anyone not standing at the chat.
  const shown = trace.chats.filter((c) => c.keys.length > 0)
  expect(shown.length).toBeGreaterThanOrEqual(2)
  for (const c of shown) expect(c.keys).toHaveLength(1)
  expect(new Set(shown.map((c) => c.keys[0]))).toEqual(new Set(KEYS))
  const firstOn = shown[0].t
  const lastOff = trace.chats.find((c) => c.t > firstOn && c.keys.length === 0)!.t
  expect(lastOff - firstOn).toBeGreaterThanOrEqual(3_000 - 100)
  expect(lastOff - firstOn).toBeLessThanOrEqual(6_000 + 300)
  expect(trace.stray).toEqual([])
  expect(trace.overlaps).toEqual([])
  expect(errors).toEqual([])
})

test('AC2: a tool use for one chatter sends it back within 1 s; the other ends the chat, the bubble goes', async () => {
  test.setTimeout(90_000)
  const window = await start()
  const s = await waitTalking(window)
  // Interrupt the one showing the bubble (its bubble must go too).
  const speaker = s.bubbles.find((b) => b.kind === 'chat')!.key
  const other = KEYS.find((k) => k !== speaker)!
  const sid = speaker.split('/')[0]
  const t0 = await pageNow(window)
  await send(pre(sid, 'Edit', 'edit-1'))
  // The interrupted one: routine over at once, walking back. The other: its chat ended, walking
  // back too (its routine stays `chat` while it returns, like any break).
  const isBack = (x: Sample): boolean => x.state === 'returning'
  const hitBack = (x: Sample): boolean => isBack(x) && x.routine === 'none'
  await expect
    .poll(async () => {
      const t = await readTrace(window)
      const after = (key: string, ok: (x: Sample) => boolean): boolean =>
        (t.log[key] ?? []).some((x) => x.t >= t0 && ok(x))
      return (
        after(speaker, hitBack) &&
        after(other, isBack) &&
        t.chats.some((c) => c.t >= t0 && c.keys.length === 0)
      )
    })
    .toBe(true)
  const trace = await readTrace(window)
  const first = (key: string, ok: (x: Sample) => boolean): Sample =>
    trace.log[key]!.find((x) => x.t >= t0 && ok(x))!
  expect(first(speaker, hitBack).t - t0).toBeLessThanOrEqual(RESPONSE_MS)
  expect(first(other, isBack).t - t0).toBeLessThanOrEqual(RESPONSE_MS)
  const gone = trace.chats.find((c) => c.t >= t0 && c.keys.length === 0)!
  expect(gone.t - t0).toBeLessThanOrEqual(RESPONSE_MS)
  // No chat bubble after that while they walk back.
  expect(trace.chats.filter((c) => c.t > gone.t && c.keys.length > 0)).toEqual([])
  await expect
    .poll(async () => {
      const c = (await scene(window)).characters.find((x) => x.key === speaker)
      return c && { state: c.state, anim: c.anim }
    })
    .toEqual({ state: 'seated', anim: 'type' })
  expect(trace.stray).toEqual([])
  expect(errors).toEqual([])
})

test('AC3: chat bubbles never cover an approval bubble or cue; an approval for a chatter replaces its chat bubble', async () => {
  test.setTimeout(90_000)
  // A third session waits for an approval the whole time (approval bubble, marker, raised hand).
  const window = await start(async (w) => {
    await send(ev('SessionStart', 'ask'))
    await send(pre('ask', 'Edit', 'edit-ask'))
    await send(permission('ask'))
    await expect
      .poll(async () => (await scene(w)).bubbles.some((b) => b.kind === 'approval'))
      .toBe(true)
  })
  await waitTalking(window)
  // While they chat: chat bubbles clear of every approval cue (marker + raised hand box) too.
  const cueChecks = async (): Promise<number> => {
    const s = await scene(window)
    const v = s.view!
    const toDevice = (h: { x: number; y: number; w: number; h: number }): typeof h => {
      const ox = Math.round(v.left * v.dpr)
      const oy = Math.round(v.top * v.dpr)
      const x = Math.round(ox + h.x * v.scale)
      const y = Math.round(oy + h.y * v.scale)
      return {
        x,
        y,
        w: Math.round(ox + (h.x + h.w) * v.scale) - x,
        h: Math.round(oy + (h.y + h.h) * v.scale) - y
      }
    }
    const cues = headObstacles(
      s.characters.map((c) => ({ ...c, pose: c.pose as never, present: true }))
    )
      .filter((h) => h.cue)
      .map(toDevice)
    let checked = 0
    for (const b of s.bubbles.filter((x) => x.kind === 'chat')) {
      for (const h of cues) {
        expect(b.x < h.x + h.w && h.x < b.x + b.w && b.y < h.y + h.h && h.y < b.y + b.h).toBe(false)
        checked++
      }
    }
    return checked
  }
  let checked = 0
  // Well inside the chat (≥ 3 s from its first bubble), so it is still on below.
  const until = Date.now() + 800
  while (Date.now() < until) checked += await cueChecks()
  expect(checked).toBeGreaterThan(0)

  // A permission request for the speaker: its approval bubble shows, its chat bubble goes.
  const s = await scene(window)
  const speaker = s.bubbles.find((b) => b.kind === 'chat')?.key
  expect(speaker, 'chat still on').toBeDefined()
  const t0 = await pageNow(window)
  await send(permission(speaker!.split('/')[0]))
  await expect
    .poll(async () =>
      (await scene(window)).bubbles
        .filter((b) => KEYS.includes(b.key))
        .map((b) => `${b.key}:${b.kind}`)
    )
    .toEqual([`${speaker}:approval`])
  // The sampler may lag the scene by a tick: wait for it to record the bubble going.
  await expect
    .poll(async () => (await readTrace(window)).chats.some((c) => c.t >= t0 && !c.keys.length))
    .toBe(true)
  const trace = await readTrace(window)
  const gone = trace.chats.find((c) => c.t >= t0 && c.keys.length === 0)!
  expect(gone.t - t0).toBeLessThanOrEqual(RESPONSE_MS)
  expect(trace.overlaps).toEqual([])
  expect(trace.stray).toEqual([])
  expect(errors).toEqual([])
})

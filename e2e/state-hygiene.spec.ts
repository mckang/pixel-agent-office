// glanceability US-002: denied approvals (Esc sends no hook event) end on the next proof that
// the prompt is over, the main agent's denied call stops its working animation (m11), and quiet
// sessions are drawn dimmed. Real hook events go into the built app (isolated userData) over
// TCP; the scene summary, `pixelOffice.getState()` and the canvas pixels are checked. The quiet
// threshold (15 min) is reached with the scene probe's test-only clock offset.
import { expect, test, type Locator, type Page } from '@playwright/test'
import {
  CHARACTER_HEIGHT,
  CHARACTER_WIDTH,
  POSE_OFFSET,
  renderCharacter,
  type CharacterAnim,
  type Pose
} from '../src/renderer/engine/characters'
import { PALETTES } from '../src/renderer/engine/palette'
import type { SceneSummary } from '../src/renderer/engine/scene'
import { QUIET_MS } from '../src/shared/attention'
import type { OfficeState, PixelOfficeApi } from '../src/shared/types'
import {
  launchApp,
  listeningStatus,
  postEvent,
  readToken,
  socketPathOf,
  waitSettled,
  type LaunchedApp,
  NO_BREAKS
} from './helpers'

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
  // Idle characters stay seated (no US-003 breaks): this spec asserts seats and stillness.
  launched = await launchApp({ prefs: NO_BREAKS })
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

async function send(body: Record<string, unknown>): Promise<void> {
  expect((await postEvent(launched!.port, token, body)).status).toBe(202)
}

/** Shaped like the real Claude Code captures (event-ingest US-008): no agent_id on prompts. */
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

const bash = (sessionId: string, id: string): Record<string, unknown> =>
  ev('PreToolUse', sessionId, {
    tool_name: 'Bash',
    tool_use_id: id,
    tool_input: { command: 'rm -rf build', description: 'SECRET-DESC' }
  })
const permission = (sessionId: string): Record<string, unknown> =>
  ev('Notification', sessionId, {
    notification_type: 'permission_prompt',
    message: 'SECRET-MESSAGE Claude needs your permission to use Bash'
  })

function scene(window: Page): Promise<SceneSummary> {
  return window.evaluate(() => {
    const el = document.querySelector('[data-testid="office-canvas"]') as HTMLCanvasElement & {
      pixelOfficeScene: SceneSummary
    }
    return el.pixelOfficeScene
  })
}

type Char = SceneSummary['characters'][number]

async function character(window: Page, key: string): Promise<Char | undefined> {
  return (await scene(window)).characters.find((c) => c.key === key)
}

function getState(window: Page): Promise<OfficeState> {
  return window.evaluate(() =>
    (globalThis as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.getState()
  )
}

async function setClockOffset(window: Page, ms: number): Promise<void> {
  await window.evaluate((offset) => {
    const el = document.querySelector('[data-testid="office-canvas"]') as unknown as {
      pixelOfficeSetClockOffset: (ms: number) => void
    }
    el.pixelOfficeSetClockOffset(offset)
  }, ms)
}

/** Polls the listed fields of one character. */
async function expectChar(
  window: Page,
  key: string,
  want: Partial<Pick<Char, 'action' | 'anim' | 'raisedHand' | 'attention' | 'state'>>
): Promise<void> {
  await expect
    .poll(async () => {
      const c = await character(window, key)
      return c ? Object.fromEntries(Object.keys(want).map((f) => [f, c[f as keyof Char]])) : null
    })
    .toEqual(want)
}

test('AC1/AC3: a denied approval clears on UserPromptSubmit and main stops working', async () => {
  const window = await start()
  const sid = 'deny-ups'
  await send(ev('SessionStart', sid))
  await send(bash(sid, 'toolu_deny_1'))
  await send(permission(sid))
  await expectChar(window, `${sid}/main`, { raisedHand: true, action: 'rack' })
  const waiting = (await getState(window)).sessions[sid]
  expect(waiting?.waiting).toBe('approval')
  expect(typeof waiting?.waitingSince).toBe('number')
  expect(waiting?.waitingSince).toBe(waiting?.lastEventAt)

  // The user presses Esc: no hook event. Then they type a new prompt.
  await send(ev('UserPromptSubmit', sid, { prompt: 'SECRET-PROMPT do something else' }))
  await expectChar(window, `${sid}/main`, { raisedHand: false, action: 'idle' })
  await waitSettled(window)
  await expectChar(window, `${sid}/main`, {
    raisedHand: false,
    action: 'idle',
    anim: 'idle',
    state: 'seated'
  })
  const after = (await getState(window)).sessions[sid]
  expect(after?.waiting).toBeUndefined()
  expect(after?.waitingSince).toBeUndefined()
  expect(after?.agents['main']?.activities).toBeUndefined()
})

test('AC1: a denied approval clears on a later idle_prompt notification', async () => {
  const window = await start()
  const sid = 'deny-idle'
  await send(ev('SessionStart', sid))
  await send(bash(sid, 'toolu_deny_2'))
  await send(permission(sid))
  await expectChar(window, `${sid}/main`, { raisedHand: true })
  await send(
    ev('Notification', sid, {
      notification_type: 'idle_prompt',
      message: 'SECRET-MESSAGE Claude is waiting for your input'
    })
  )
  await expectChar(window, `${sid}/main`, { raisedHand: false, action: 'idle' })
  const after = (await getState(window)).sessions[sid]
  expect(after).toMatchObject({ waiting: 'input', status: 'idle' })
  expect(after?.approval).toBeUndefined()
  expect(after?.waitingSince).toBeUndefined()
  expect(after?.agents['main']?.activities).toBeUndefined()
})

/** World pixels (r,g,b) of the world canvas, sampled at pixel centres. */
async function worldPixels(window: Page): Promise<{ w: number; data: number[] }> {
  return window.evaluate(() => {
    const el = document.querySelector<HTMLCanvasElement>('[data-testid="office-canvas"]')!
    const s = Number(el.dataset['scale'])
    const w = el.width / s
    const h = el.height / s
    const src = el.getContext('2d')!.getImageData(0, 0, el.width, el.height).data
    const data: number[] = new Array(w * h * 3)
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = ((y * s + (s >> 1)) * el.width + (x * s + (s >> 1))) * 4
        const o = (y * w + x) * 3
        data[o] = src[i]
        data[o + 1] = src[i + 1]
        data[o + 2] = src[i + 2]
      }
    }
    return { w, data }
  })
}

/** Frame rows not covered by furniture drawn in front (monitor back / chair backrest). */
const VISIBLE_ROWS: Record<Pose, number> = {
  sitDown: 20,
  sitUp: 21,
  standDown: CHARACTER_HEIGHT,
  standUp: CHARACTER_HEIGHT,
  standSide: CHARACTER_HEIGHT
}

/** True when the canvas shows one of `anim`'s frames for `c` at full opacity. */
function drawnOpaque(pixels: { w: number; data: number[] }, c: Char): boolean {
  const pose = c.pose as Pose
  for (const frame of [0, 1]) {
    const img = renderCharacter(PALETTES[c.palette], pose, frame, c.anim as CharacterAnim)
    let ok = true
    for (let y = 0; y < VISIBLE_ROWS[pose] && ok; y++) {
      for (let x = 0; x < CHARACTER_WIDTH; x++) {
        const s = (y * CHARACTER_WIDTH + x) * 4
        if (img.data[s + 3] === 0) continue
        const o = ((c.y + POSE_OFFSET[pose].y + y) * pixels.w + c.x + POSE_OFFSET[pose].x + x) * 3
        if (
          pixels.data[o] !== img.data[s] ||
          pixels.data[o + 1] !== img.data[s + 1] ||
          pixels.data[o + 2] !== img.data[s + 2]
        ) {
          ok = false
          break
        }
      }
    }
    if (ok) return true
  }
  return false
}

async function quietLabel(window: Page, sessionId: string): Promise<boolean | undefined> {
  const label = (await scene(window)).labels.find((l) => l.sessionId === sessionId)
  return label?.quiet
}

test('AC4: a quiet session dims after the threshold and undims on the next event', async () => {
  const window = await start()
  await send(ev('SessionStart', 'calm'))
  await send(ev('SessionStart', 'busy'))
  await expect(canvas(window)).toHaveAttribute('data-characters', '2')
  await waitSettled(window)
  await expectChar(window, 'calm/main', { attention: null })
  expect(drawnOpaque(await worldPixels(window), (await character(window, 'calm/main'))!)).toBe(true)

  // The offset clock reads 15 min − 10 s ahead: events older than 10 s look quiet, a new
  // event does not (for 10 s). Let both sessions' last events age past that first.
  const last = Math.max(
    ...Object.values((await getState(window)).sessions).map((x) => x.lastEventAt)
  )
  await expect.poll(() => Date.now() - last, { timeout: 30_000 }).toBeGreaterThan(12_000)
  await setClockOffset(window, QUIET_MS - 10_000)
  await expectChar(window, 'calm/main', { attention: 'quiet' })
  await expectChar(window, 'busy/main', { attention: 'quiet' })
  await expect.poll(() => quietLabel(window, 'calm')).toBe(true)
  await expect
    .poll(async () =>
      drawnOpaque(await worldPixels(window), (await character(window, 'calm/main'))!)
    )
    .toBe(false)
  await window.screenshot({ path: test.info().outputPath('quiet-dimmed.png') })

  // A new event for one session undims it at once; the other stays dim.
  await send(ev('UserPromptSubmit', 'busy', { prompt: 'SECRET-PROMPT go' }))
  const soon = { timeout: 5_000 }
  await expect.poll(async () => (await character(window, 'busy/main'))?.attention, soon).toBeNull()
  await expect.poll(() => quietLabel(window, 'busy'), soon).toBeUndefined()
  expect((await character(window, 'calm/main'))?.attention).toBe('quiet')
  await expect
    .poll(
      async () => drawnOpaque(await worldPixels(window), (await character(window, 'busy/main'))!),
      soon
    )
    .toBe(true)

  // Back to the real clock: nothing is quiet.
  await setClockOffset(window, 0)
  await expectChar(window, 'calm/main', { attention: null })
  await expect
    .poll(async () =>
      drawnOpaque(await worldPixels(window), (await character(window, 'calm/main'))!)
    )
    .toBe(true)
})

test('AC4: the loop wakes by itself when a session crosses the quiet threshold', async () => {
  const window = await start()
  await send(ev('SessionStart', 'drift'))
  await expect(canvas(window)).toHaveAttribute('data-characters', '1')
  await waitSettled(window)
  const last = (await getState(window)).sessions['drift']!.lastEventAt
  // Put the crossing ~2 s ahead of the (offset) clock; nothing else happens meanwhile.
  const offset = last + QUIET_MS - 2000 - Date.now()
  await setClockOffset(window, offset)
  expect((await character(window, 'drift/main'))?.attention).toBeNull()
  // Between frames the loop sleeps (no 60 fps polling while waiting for the crossing).
  await expect(canvas(window)).toHaveAttribute('data-loop', 'sleeping')
  await expectChar(window, 'drift/main', { attention: 'quiet' })
  await expect.poll(() => quietLabel(window, 'drift')).toBe(true)
  await expect(canvas(window)).toHaveAttribute('data-loop', 'sleeping')
})

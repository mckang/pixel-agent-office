// office-renderer US-005: speech bubbles, in the built app with real hook events (Unix socket via
// curl and TCP, alternating) and the demo.
// - AC1: a busy character shows `<tool> <target>` above its head (text checked by re-drawing the
//   expected string the same way and comparing pixels; the scene summary never has the text).
// - AC2: idle characters have no bubble; bubbles don't overlap each other or the nameplates and
//   stay inside the canvas (demo, 20 characters, also at scale 1); a bubble follows its walker.
// - AC3: the approval bubble (`? approve <tool>`) sits on the blocked character.
// - AC4: a hostile target is drawn sanitized, on the canvas only; no bubble text in the DOM.
// - Bubbles don't wake the loop: with seated busy characters the overlay is not redrawn.
// Evidence: .10x/evidence/office-renderer/US-005-bubbles.png (demo, 20 characters),
// US-005-bubbles-scale1.png (smallest window), US-005-bubbles.json (counts, perf).
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { bubbleFontSize } from '../src/renderer/engine/bubbles'
import { POSE_OFFSET, type Pose } from '../src/renderer/engine/characters'
import { MARKER_BUBBLE_LIFT } from '../src/renderer/engine/cues'
import { overlayFont } from '../src/renderer/engine/render/overlay'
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
  waitSettled,
  type LaunchedApp
} from './helpers'

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'office-renderer')
/** Same colours as render/overlay.ts BUBBLE_COLOURS. */
const COLOURS = {
  tool: { box: '#f4f1ea', text: '#1c1826' },
  approval: { box: '#fbd34d', text: '#2a1a00' }
} as const
const rgb = (hex: string): number[] => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))

let launched: LaunchedApp | undefined
let token = ''
const errors: string[] = []

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
})

const canvas = (window: Page): Locator => window.getByTestId('office-canvas')
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

async function start(env: Record<string, string> = {}): Promise<Page> {
  errors.length = 0
  launched = await launchApp({ env })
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

let viaSocket = false
/** Posts one hook event, alternating between the Unix socket (curl) and TCP. */
async function send(body: Record<string, unknown>): Promise<void> {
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

const pre = (
  s: string,
  tool: string,
  id: string,
  input: Record<string, unknown>,
  agentId?: string
): Record<string, unknown> =>
  ev('PreToolUse', s, {
    tool_name: tool,
    tool_use_id: id,
    tool_input: input,
    ...(agentId ? { agent_id: agentId, agent_type: 'helper' } : {})
  })

const post = (s: string, tool: string, id: string, agentId?: string): Record<string, unknown> =>
  ev('PostToolUse', s, {
    tool_name: tool,
    tool_use_id: id,
    ...(agentId ? { agent_id: agentId, agent_type: 'helper' } : {})
  })

function scene(window: Page): Promise<SceneSummary> {
  return canvas(window).evaluate(
    (el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene
  )
}

type BubbleBox = SceneSummary['bubbles'][number]
type Char = SceneSummary['characters'][number]

/** Overlay pixel colours at a list of device-px points. */
function overlayPixels(window: Page, points: [number, number][]): Promise<number[][]> {
  return window.evaluate((points) => {
    const overlay = document.querySelector<HTMLCanvasElement>('[data-testid="office-overlay"]')!
    const ctx = overlay.getContext('2d')!
    return points.map(([x, y]) => Array.from(ctx.getImageData(x, y, 1, 1).data))
  }, points)
}

/**
 * Re-draws `expected` the way the overlay draws bubble text (same font, colours, origin) on a
 * scratch canvas and counts differing pixels in the bubble's text area: 0 means the overlay shows
 * exactly that text, in that order (a bidi reordering or an extra character would differ).
 */
function textMismatch(
  window: Page,
  b: BubbleBox,
  expected: string,
  font: string,
  colours: { box: string; text: string }
): Promise<{ differing: number; dark: number; total: number }> {
  return window.evaluate(
    ({ b, expected, font, colours }) => {
      const overlay = document.querySelector<HTMLCanvasElement>('[data-testid="office-overlay"]')!
      const scratch = document.createElement('canvas')
      scratch.width = overlay.width
      scratch.height = overlay.height
      const ctx = scratch.getContext('2d')!
      ctx.fillStyle = colours.box
      ctx.fillRect(b.x, b.y, b.w, b.h)
      ctx.font = font
      ctx.textBaseline = 'middle'
      ctx.fillStyle = colours.text
      ctx.fillText(expected, b.textX, b.textY)
      const pad = b.textX - b.x
      const x = Math.round(b.textX)
      const y = Math.round(b.y + 2)
      const w = Math.max(1, Math.round(b.w - 2 * pad))
      const h = Math.max(1, Math.round(b.h - 4))
      const want = ctx.getImageData(x, y, w, h).data
      const got = overlay.getContext('2d')!.getImageData(x, y, w, h).data
      let differing = 0
      let dark = 0
      for (let i = 0; i < want.length; i += 4) {
        if (got[i] + got[i + 1] + got[i + 2] < 200) dark++
        if (
          Math.abs(want[i] - got[i]) > 8 ||
          Math.abs(want[i + 1] - got[i + 1]) > 8 ||
          Math.abs(want[i + 2] - got[i + 2]) > 8
        ) {
          differing++
        }
      }
      return { differing, dark, total: want.length / 4 }
    },
    { b, expected, font, colours }
  )
}

const intersects = (
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number }
): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

/** Bubbles vs bubbles / labels and the canvas bounds. */
function layoutProblems(s: SceneSummary): string[] {
  const problems: string[] = []
  const v = s.view!
  for (const b of s.bubbles) {
    if (b.x < 0 || b.y < 0 || b.x + b.w > v.width || b.y + b.h > v.height) {
      problems.push(`${b.key} outside the canvas`)
    }
    for (const l of s.labels) if (intersects(b, l)) problems.push(`${b.key} over ${l.text}`)
    for (const o of s.bubbles) {
      if (o.key < b.key && intersects(b, o)) problems.push(`${b.key} x ${o.key}`)
    }
  }
  return problems
}

/**
 * Where the bubble tail of a character must point (device px): its head, or the top of its
 * approval marker while it is blocked (glanceability US-001).
 */
function expectedTip(view: NonNullable<SceneSummary['view']>, c: Char): { x: number; y: number } {
  const off = POSE_OFFSET[c.pose as Pose]
  const lift = c.attention === 'waiting' ? MARKER_BUBBLE_LIFT : 0
  return {
    x: Math.round(Math.round(view.left * view.dpr) + (c.x + off.x + 8) * view.scale),
    y: Math.round(Math.round(view.top * view.dpr) + (c.y + off.y + 1 - lift) * view.scale)
  }
}

const busy = (c: Char): boolean => c.action !== 'idle' || c.raisedHand

// ---------------------------------------------------------------------------------------------

test('AC1-AC4: bubbles for busy characters only, approval on the right one, text on canvas only', async () => {
  test.setTimeout(120_000)
  const window = await start()
  await send(ev('SessionStart', 'bub-a'))
  // Hostile target: markup + bidi override + zero-width in the file name (ingest keeps the
  // basename, sanitized; the renderer sanitizes again and draws it as plain canvas text).
  await send(
    pre('bub-a', 'Edit', 'e1', { file_path: '/Users/dev/work/bub-a/src/<b>ma\u202ein\u200b.ts' })
  )
  // A subagent that runs a tool and finishes it: idle, no bubble.
  await send(pre('bub-a', 'Read', 'r1', { file_path: '/x/notes.md' }, 'a-sub'))
  await send(post('bub-a', 'Read', 'r1', 'a-sub'))
  await send(ev('SessionStart', 'bub-b'))
  await send(pre('bub-b', 'mcp__github__create_issue', 'm1', { title: 'x' }))
  await send(pre('bub-b', 'Write', 'w1', { file_path: '/tmp/out.txt' }, 'b-sub'))
  await send(
    ev('Notification', 'bub-b', {
      notification_type: 'permission_prompt',
      message: 'Claude needs your permission to use Write',
      agent_id: 'b-sub'
    })
  )
  await expect(canvas(window)).toHaveAttribute('data-characters', '4')
  await waitSettled(window)

  const want: Record<string, { kind: 'tool' | 'approval'; text: string } | undefined> = {
    'bub-a/main': { kind: 'tool', text: 'Edit <b>main.ts' },
    'bub-a/a-sub': undefined,
    'bub-b/main': { kind: 'tool', text: 'github:create_issue' },
    'bub-b/b-sub': { kind: 'approval', text: '? approve Write' }
  }
  await expect
    .poll(async () => (await scene(window)).bubbles.map((b) => `${b.key}:${b.kind}`).sort())
    .toEqual(['bub-a/main:tool', 'bub-b/b-sub:approval', 'bub-b/main:tool'])
  const s = await scene(window)
  expect(layoutProblems(s)).toEqual([])
  const font = overlayFont(bubbleFontSize(s.view!))
  const byKey = new Map(s.bubbles.map((b) => [b.key, b]))
  const keys = Object.keys(want).filter((k) => want[k])
  for (const key of keys) {
    const b = byKey.get(key)!
    // The tail points at the character's head, the box is above it.
    const c = s.characters.find((ch) => ch.key === key)!
    expect({ x: b.tipX, y: b.tipY }, key).toEqual(expectedTip(s.view!, c))
    expect(b.y + b.h, key).toBeLessThanOrEqual(b.tipY)
    // AC1/AC3/AC4: the text area is pixel-identical to the expected (sanitized) text.
    const match = await textMismatch(window, b, want[key]!.text, font, COLOURS[want[key]!.kind])
    expect(match.dark, key).toBeGreaterThan(5)
    expect(match.differing, `${key}: ${JSON.stringify(match)}`).toBe(0)
  }
  // Control: the unsanitized (bidi-reordered) string draws differently.
  const wrong = await textMismatch(
    window,
    byKey.get('bub-a/main')!,
    'Edit <b>ma\u202ein.ts',
    font,
    COLOURS.tool
  )
  expect(wrong.differing).toBeGreaterThan(0)
  // Box colours: approval bubbles stand out.
  const inner = (b: BubbleBox): [number, number] => [b.x + Math.max(2, b.textX - b.x - 2), b.y + 3]
  const [toolPx, approvalPx] = await overlayPixels(window, [
    inner(byKey.get('bub-a/main')!),
    inner(byKey.get('bub-b/b-sub')!)
  ])
  expect(toolPx.slice(0, 3)).toEqual(rgb(COLOURS.tool.box))
  expect(approvalPx.slice(0, 3)).toEqual(rgb(COLOURS.approval.box))

  // AC4: no bubble text anywhere in the office's DOM (canvas only), no new elements.
  const dom = await window.evaluate(() => {
    const view = document.querySelector('[data-testid="office-view"]')!
    // glanceability US-005: the off-canvas character list (accessible names only) is the one
    // DOM text inside the office; everything else is canvas.
    const list = view.querySelector('ul.office-characters')
    const names = Array.from(view.querySelectorAll('ul.office-characters button')).map(
      (el) => el.getAttribute('aria-label') ?? ''
    )
    return {
      text: (view.textContent ?? '').replace(names.join(''), ''),
      names,
      children: Array.from(view.children).map((el) => el.tagName),
      listText: list?.textContent ?? '',
      overlayChildren: document.querySelector('[data-testid="office-overlay"]')!.childElementCount,
      bodyText: document.body.innerText
    }
  })
  expect(dom.text).toBe('')
  expect(dom.children).toEqual(['CANVAS', 'CANVAS', 'UL'])
  expect(dom.names.sort()).toEqual([
    'helper subagent, bub-a',
    'helper subagent, bub-b',
    'main agent, bub-a',
    'main agent, bub-b'
  ])
  for (const text of ['main.ts', 'create_issue', 'approve', 'Write', 'Edit']) {
    expect(dom.listText).not.toContain(text)
  }
  expect(dom.overlayChildren).toBe(0)
  for (const text of ['main.ts', 'create_issue', 'approve']) {
    expect(dom.bodyText).not.toContain(text)
  }
  // The scene summary has boxes and kinds, never the text.
  const json = JSON.stringify(s.bubbles)
  for (const text of ['main.ts', 'github', 'Write', 'Edit', 'approve']) {
    expect(json).not.toContain(text)
  }

  // Bubbles don't wake the loop: seated busy characters animate (the world redraws) but the
  // overlay is not redrawn while nothing moves or changes. glanceability US-001: the waiting
  // session's age label redraws the overlay once a second under a minute, so the attention clock
  // is moved to a few minutes (the label then changes once a minute).
  await canvas(window).evaluate((el) => {
    ;(
      el as unknown as { pixelOfficeSetClockOffset: (ms: number) => void }
    ).pixelOfficeSetClockOffset(5 * 60_000)
  })
  await sleep(300)
  const clears = await window.evaluate(async () => {
    const overlay = document.querySelector<HTMLCanvasElement>('[data-testid="office-overlay"]')!
    const ctx = overlay.getContext('2d')!
    let count = 0
    const original = ctx.clearRect.bind(ctx)
    ctx.clearRect = (...args: Parameters<CanvasRenderingContext2D['clearRect']>) => {
      count++
      original(...args)
    }
    await new Promise((r) => setTimeout(r, 2000))
    ctx.clearRect = original
    return count
  })
  expect(clears).toBe(0)
  await canvas(window).evaluate((el) => {
    ;(
      el as unknown as { pixelOfficeSetClockOffset: (ms: number) => void }
    ).pixelOfficeSetClockOffset(0)
  })

  // The approval ends with its call → no bubble for that agent (nothing runs any more).
  await send(post('bub-b', 'Write', 'w1', 'b-sub'))
  await expect
    .poll(async () => (await scene(window)).bubbles.map((b) => b.key).sort())
    .toEqual(['bub-a/main', 'bub-b/main'])
  // Idle again → no bubbles at all.
  await send(post('bub-a', 'Edit', 'e1'))
  await send(post('bub-b', 'mcp__github__create_issue', 'm1'))
  await expect.poll(async () => (await scene(window)).bubbles.length).toBe(0)
  expect(errors).toEqual([])
})

test('AC2: a bubble follows its walker to the rack', async () => {
  test.setTimeout(90_000)
  const window = await start()
  await send(ev('SessionStart', 'walk-b'))
  await send(pre('walk-b', 'Read', 'r0', { file_path: '/x/a.ts' }))
  await send(post('walk-b', 'Read', 'r0'))
  await expect(canvas(window)).toHaveAttribute('data-characters', '1')
  await waitSettled(window)

  // Record the character and its bubble on every animation frame.
  await window.evaluate(() => {
    const w = window as unknown as { __bs: unknown[]; __on: boolean }
    w.__bs = []
    w.__on = true
    const el = document.querySelector('[data-testid="office-canvas"]') as unknown as {
      pixelOfficeScene: SceneSummary
    }
    const tick = (): void => {
      const s = el.pixelOfficeScene
      w.__bs.push({ c: s.characters[0], b: s.bubbles[0], view: s.view })
      if (w.__on) requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
  await send(pre('walk-b', 'Bash', 'b1', { command: 'npm test' }))
  await expect
    .poll(async () => (await scene(window)).characters[0]?.state, { timeout: 20_000 })
    .toBe('atPlace')
  await sleep(300)
  const samples = (await window.evaluate(() => {
    const w = window as unknown as { __bs: unknown[]; __on: boolean }
    w.__on = false
    return w.__bs
  })) as { c?: Char; b?: BubbleBox; view: SceneSummary['view'] }[]
  const walking = samples.filter((s) => s.c?.state === 'walkingToPlace')
  expect(walking.length).toBeGreaterThan(30)
  const positions = new Set<string>()
  let matched = 0
  for (const s of walking) {
    if (!s.b || !s.view) continue
    const tip = expectedTip(s.view, s.c!)
    if (s.b.tipX === tip.x && s.b.tipY === tip.y) matched++
    positions.add(`${s.b.tipX},${s.b.tipY}`)
  }
  // The bubble is there on (almost) every frame, its tail on the walker's head.
  expect(matched / walking.length).toBeGreaterThan(0.95)
  expect(positions.size).toBeGreaterThan(20)
  const atRack = await scene(window)
  expect(atRack.bubbles.map((b) => b.key)).toEqual(['walk-b/main'])
  expect(atRack.bubbles[0].tipX).toBe(expectedTip(atRack.view!, atRack.characters[0]).x)

  // Back at the desk with no tool: no bubble.
  await send(post('walk-b', 'Bash', 'b1'))
  await expect.poll(async () => (await scene(window)).bubbles.length).toBe(0)
  await waitSettled(window)
  expect(errors).toEqual([])
})

test('AC2/AC3: demo with 20 characters - no overlaps, approval shown, scale 1, perf @perf', async () => {
  test.setTimeout(150_000)
  const window = await start({ PIXEL_OFFICE_DEMO: '1' })
  await expect(canvas(window)).toHaveAttribute('data-characters', '20', { timeout: 15_000 })
  await sleep(3_000)

  /** Bubble / character consistency problems of one summary. */
  const mismatches = (s: SceneSummary): string[] => {
    const out: string[] = []
    const chars = new Map(s.characters.map((c) => [c.key, c]))
    for (const b of s.bubbles) {
      const c = chars.get(b.key)
      if (c && !busy(c) && c.state === 'seated') out.push(`idle ${b.key} has a bubble`)
      if (b.kind === 'approval' && c && !c.raisedHand) out.push(`approval on ${b.key}, hand down`)
    }
    for (const c of s.characters) {
      if (c.raisedHand && !s.bubbles.some((b) => b.key === c.key && b.kind === 'approval')) {
        out.push(`raised hand ${c.key} without an approval bubble`)
      }
    }
    return out
  }
  const nextFrames = (): Promise<void> =>
    window.evaluate(
      () =>
        new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done()))
        )
    )

  const layoutIssues: string[] = []
  const persistent: string[] = []
  let sawApproval = false
  let samples = 0
  const until = Date.now() + 25_000
  // Sample for up to a full demo cycle (20 s): the approval wait happens once per cycle.
  while (Date.now() < until && (!sawApproval || samples < 40)) {
    const first = await scene(window)
    await nextFrames()
    const second = await scene(window)
    samples++
    layoutIssues.push(...layoutProblems(first), ...layoutProblems(second))
    // A snapshot can land between the overlay's draw and the read: only a mismatch still there
    // two frames later counts.
    const again = new Set(mismatches(second))
    persistent.push(...mismatches(first).filter((m) => again.has(m)))
    if (second.bubbles.some((b) => b.kind === 'approval')) sawApproval = true
    await sleep(250)
  }
  expect(sawApproval).toBe(true)
  expect(layoutIssues).toEqual([])
  expect(persistent).toEqual([])

  // Perf with bubbles on (frame work = step + world draw + overlay draw).
  const read = (): Promise<PerfSnapshot> =>
    window.evaluate(() =>
      (
        window as unknown as { pixelOffice: { perf: { read: () => PerfSnapshot } } }
      ).pixelOffice.perf.read()
    )
  const a = await read()
  await sleep(6_000)
  const b = await read()
  const frames = b.draws - a.draws
  const sorted = b.samples.slice(-Math.min(frames, b.samples.length)).sort((x, y) => x - y)
  const at = (q: number): number =>
    sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))] ?? 0
  const perf = {
    frames,
    seconds: (b.at - a.at) / 1000,
    p50: at(0.5),
    p95: at(0.95),
    max: sorted[sorted.length - 1] ?? 0
  }
  console.log('[US-005 perf] demo with bubbles:', JSON.stringify(perf))
  expect(frames).toBeGreaterThan(50)
  expect(perf.p95).toBeLessThanOrEqual(4)

  // Screenshot with plenty of bubbles.
  await expect
    .poll(async () => (await scene(window)).bubbles.length, { timeout: 15_000 })
    .toBeGreaterThanOrEqual(8)
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  const shot = await scene(window)
  await window
    .getByTestId('office-view')
    .screenshot({ path: join(EVIDENCE_DIR, 'US-005-bubbles.png') })

  // Smallest window: scale 1 at DPR 1 (scale 2 on a 2x display). Still inside, no overlaps.
  await window.setViewportSize({ width: 496, height: 320 })
  const dpr = await window.evaluate(() => devicePixelRatio)
  await expect
    .poll(async () => Number(await canvas(window).getAttribute('data-scale')))
    .toBeLessThanOrEqual(Math.max(1, Math.floor(dpr)))
  await sleep(1_000)
  const small = await scene(window)
  expect(layoutProblems(small)).toEqual([])
  expect(small.bubbles.length).toBeGreaterThan(0)
  await window
    .getByTestId('office-view')
    .screenshot({ path: join(EVIDENCE_DIR, 'US-005-bubbles-scale1.png') })
  const counts = (x: SceneSummary): Record<string, unknown> => ({
    scale: x.view?.scale,
    dpr: x.view?.dpr,
    characters: x.characters.length,
    busy: x.characters.filter(busy).length,
    bubbles: x.bubbles.length,
    approval: x.bubbles.filter((bb) => bb.kind === 'approval').length
  })
  writeFileSync(
    join(EVIDENCE_DIR, 'US-005-bubbles.json'),
    `${JSON.stringify({ perf, demo: counts(shot), smallest: counts(small) }, null, 2)}\n`
  )
  expect(errors).toEqual([])
})

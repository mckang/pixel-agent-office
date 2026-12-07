// office-renderer US-005 — QA (qa-engineer): speech bubbles in the built app with real hook
// events over TCP.
// 1. Text follows the current activity (newest call, back to the older one, none when done) and
//    hostile targets (bidi, ZW, C0/C1, Zalgo, emoji ZWJ, Hangul fillers, markup, very long) are
//    drawn exactly as the hand-written sanitized + truncated string (pixel-identical re-render),
//    canvas only (no DOM text anywhere).
// 2. Approval on a walker to the rack (`? approve Bash` while walking and at the rack), an
//    orphaned wait (`? approve` plain on main), and leavers walk out without bubbles.
// 3. A crowded full office (8 clusters × 4 busy agents, "+1", rack/shelf walkers, 3 approvals)
//    at DPR 1 / 1.5 / 2 and several window sizes: tool bubbles never overlap a bubble or a label,
//    all inside the canvas, approval bubbles exactly on the raised hands. Screenshots for the
//    legibility judgement (scale 1 and 2) and m18.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page
} from '@playwright/test'
import { bubbleFontSize } from '../src/renderer/engine/bubbles'
import { overlayFont } from '../src/renderer/engine/render/overlay'
import type { SceneSummary } from '../src/renderer/engine/scene'
import {
  appEnv,
  freePort,
  makeUserDataDir,
  postEvent,
  projectRoot,
  readToken,
  waitSettled
} from './helpers'

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'office-renderer')
const COLOURS = {
  tool: { box: '#f4f1ea', text: '#1c1826' },
  approval: { box: '#fbd34d', text: '#2a1a00' }
} as const

let app: ElectronApplication | undefined
let userDataDir = ''
const errors: string[] = []

test.afterEach(async () => {
  await app?.close()
  app = undefined
  if (userDataDir) rmSync(userDataDir, { recursive: true, force: true })
  userDataDir = ''
})

async function launch(
  args: string[] = []
): Promise<{ window: Page; send: (b: Record<string, unknown>) => Promise<void> }> {
  errors.length = 0
  userDataDir = makeUserDataDir()
  const port = await freePort()
  app = await electron.launch({
    args: [...args, projectRoot],
    cwd: projectRoot,
    env: appEnv(userDataDir, port)
  })
  const window = await app.firstWindow()
  window.on('pageerror', (e) => errors.push(String(e)))
  window.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  await expect(window.getByRole('status')).toContainText('listening on')
  const token = readToken(userDataDir)
  const send = async (body: Record<string, unknown>): Promise<void> => {
    expect((await postEvent(port, token, body)).status).toBe(202)
  }
  return { window, send }
}

async function resize(window: Page, w: number, h: number): Promise<void> {
  await app!.evaluate(
    ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(size[0], size[1]),
    [w, h]
  )
  await expect.poll(async () => (await scene(window)).view?.width ?? 0).toBeGreaterThan(0)
  await window.waitForTimeout(400)
}

const scene = (window: Page): Promise<SceneSummary> =>
  window.evaluate(
    () =>
      (
        document.querySelector('[data-testid="office-canvas"]') as unknown as {
          pixelOfficeScene: SceneSummary
        }
      ).pixelOfficeScene
  )

type BubbleBox = SceneSummary['bubbles'][number]

/**
 * Re-draws `expected` (truncated exactly like the overlay: longest grapheme prefix + "…" within
 * 80 world px minus padding) on a scratch canvas and counts differing pixels in the text area.
 */
function textMismatch(
  window: Page,
  b: BubbleBox,
  expected: string,
  font: string,
  colours: { box: string; text: string },
  scale: number
): Promise<{ differing: number; dark: number; drawn: string }> {
  return window.evaluate(
    ({ b, expected, font, colours, scale }) => {
      const overlay = document.querySelector<HTMLCanvasElement>('[data-testid="office-overlay"]')!
      const scratch = document.createElement('canvas')
      scratch.width = overlay.width
      scratch.height = overlay.height
      const ctx = scratch.getContext('2d')!
      ctx.font = font
      const pad = b.textX - b.x
      const max = 80 * scale - 2 * pad
      let drawn = expected
      if (ctx.measureText(expected).width > max) {
        const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
        const parts = Array.from(seg.segment(expected), (p) => p.segment)
        let n = parts.length
        while (n > 0 && ctx.measureText(parts.slice(0, n).join('').trimEnd() + '…').width > max) n--
        drawn = parts.slice(0, n).join('').trimEnd() + '…'
      }
      ctx.fillStyle = colours.box
      ctx.fillRect(b.x, b.y, b.w, b.h)
      ctx.textBaseline = 'middle'
      ctx.fillStyle = colours.text
      ctx.fillText(drawn, b.textX, b.textY)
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
        )
          differing++
      }
      return { differing, dark, drawn }
    },
    { b, expected, font, colours, scale }
  )
}

async function expectBubbleText(
  window: Page,
  key: string,
  kind: 'tool' | 'approval',
  expected: string
): Promise<void> {
  let last = ''
  await expect
    .poll(
      async () => {
        const s = await scene(window)
        const b = s.bubbles.find((x) => x.key === key)
        if (!b) return (last = 'no bubble')
        if (b.kind !== kind) return (last = `kind ${b.kind}`)
        const r = await textMismatch(
          window,
          b,
          expected,
          overlayFont(bubbleFontSize(s.view!)),
          COLOURS[kind],
          s.view!.scale
        )
        last = JSON.stringify(r)
        return r.dark > 5 && r.differing === 0 ? 'ok' : last
      },
      { timeout: 10_000, message: `${key}: ${expected}` }
    )
    .toBe('ok')
}

// The (closed, mounted) drawer's Sessions panel shows the current activity as React text by
// design (event-ingest); the office view and everything visible must not.
const domHas = (window: Page, needles: string[]): Promise<string[]> =>
  window.evaluate((needles) => {
    const office = document.querySelector('[data-testid="office-view"]')!
    const text = `${document.body.innerText}\n${office.textContent}\n${document.title}`
    // No markup from an event ever became an element anywhere (escaped text only).
    if (document.querySelector('img[onerror], b, script:not([src])')) return ['element injected']
    const attrs = Array.from(office.querySelectorAll('*'))
      .flatMap((el) => Array.from(el.attributes).map((a) => a.value))
      .join('\n')
    return needles.filter((n) => text.includes(n) || attrs.includes(n))
  }, needles)

// ---------------------------------------------------------------------------------------------

test('QA US-005: text tracks the current activity; hostile targets drawn sanitized, canvas only', async () => {
  test.setTimeout(150_000)
  const { window, send } = await launch()
  await resize(window, 1000, 640)
  const base = { session_id: 'qa-txt', cwd: '/Users/dev/work/qa-txt' }
  const pre = (id: string, tool: string, input: Record<string, unknown>): Promise<void> =>
    send({
      ...base,
      hook_event_name: 'PreToolUse',
      tool_name: tool,
      tool_use_id: id,
      tool_input: input
    })
  const post = (id: string, tool: string): Promise<void> =>
    send({ ...base, hook_event_name: 'PostToolUse', tool_name: tool, tool_use_id: id })
  await send({ ...base, hook_event_name: 'SessionStart' })
  await expect(window.getByTestId('office-canvas')).toHaveAttribute('data-characters', '1')
  await waitSettled(window)
  const key = 'qa-txt/main'

  // Updates: newest call wins, ending it falls back to the older one, ending all → no bubble.
  await pre('r1', 'Read', { file_path: '/x/alpha.ts' })
  await expectBubbleText(window, key, 'tool', 'Read alpha.ts')
  await pre('g1', 'Grep', { pattern: 'AKIA-SECRET', path: '/x/src' })
  await expectBubbleText(window, key, 'tool', 'Grep src')
  await post('g1', 'Grep')
  await expectBubbleText(window, key, 'tool', 'Read alpha.ts')
  await post('r1', 'Read')
  await expect.poll(async () => (await scene(window)).bubbles.length).toBe(0)

  // Hostile targets, one after the other (expected strings written by hand).
  const cases: [string, Record<string, unknown>, string][] = [
    ['Edit', { file_path: '/a/‮gnp.exe‬.ts' }, 'Edit gnp.exe.ts'],
    ['Read', { file_path: '/a/⁦x​y⁩‍.md' }, 'Read xy.md'],
    ['Write', { file_path: '/a/\u0007na\u001bme\u009b\u007f.ts' }, 'Write name.ts'],
    ['Edit', { file_path: '/a/ź̂̃̄̅à́̂.ts' }, 'Edit ź̂à́.ts'],
    ['Read', { file_path: '/a/\u{1F469}‍\u{1F4BB}.md' }, 'Read \u{1F469}\u{1F4BB}.md'],
    ['Read', { file_path: '/a/한글ㅤᅟ.md' }, 'Read 한글.md'],
    [
      'Write',
      { file_path: '/a/<img src=x onerror=alert(1)>.html' },
      'Write <img src=x onerror=alert(1)>.html'
    ],
    ['Edit', { file_path: `/a/${'long'.repeat(400)}.ts` }, `Edit ${'long'.repeat(400)}.ts`],
    ['mcp__ev‮il​__do<b>it', {}, 'evil:do<b>it'],
    [
      'WebFetch',
      { url: 'https://docs.example.com/private/path?token=SECRET' },
      'WebFetch docs.example.com'
    ]
  ]
  let i = 0
  for (const [tool, input, expected] of cases) {
    const id = `h${i++}`
    await pre(id, tool, input)
    await expectBubbleText(window, key, 'tool', expected)
    // Bubble box never wider than 80 world px.
    const s = await scene(window)
    expect(s.bubbles[0].w).toBeLessThanOrEqual(80 * s.view!.scale)
    await post(id, tool)
    await expect.poll(async () => (await scene(window)).bubbles.length).toBe(0)
  }
  // Control: the raw (unsanitized) bidi string would draw differently.
  await pre('ctl', 'Edit', { file_path: '/a/‮gnp.exe‬.ts' })
  await expectBubbleText(window, key, 'tool', 'Edit gnp.exe.ts')
  const s = await scene(window)
  const raw = await textMismatch(
    window,
    s.bubbles[0],
    'Edit ‮gnp.exe‬.ts',
    overlayFont(bubbleFontSize(s.view!)),
    COLOURS.tool,
    s.view!.scale
  )
  expect(raw.differing).toBeGreaterThan(0)

  // Canvas only: none of the bubble texts in the DOM (text or attributes), summary text-free.
  expect(
    await domHas(window, [
      'gnp',
      'onerror',
      '한글',
      'alpha.ts',
      'do<b>it',
      'docs.example',
      'longlong',
      'approve'
    ])
  ).toEqual([])
  const json = JSON.stringify((await scene(window)).bubbles)
  for (const t of ['gnp', 'Edit', 'alpha', 'evil']) expect(json).not.toContain(t)
  expect(errors).toEqual([])
})

test('QA US-005: approval on a walker / at the rack, orphaned → plain, leavers have no bubble', async () => {
  test.setTimeout(150_000)
  const { window, send } = await launch()
  await resize(window, 1000, 640)
  const base = { session_id: 'qa-ap', cwd: '/Users/dev/work/qa-ap' }
  await send({ ...base, hook_event_name: 'SessionStart' })
  await send({ ...base, hook_event_name: 'SubagentStart', agent_id: 'B', agent_type: 'Explore' })
  await send({ ...base, hook_event_name: 'SubagentStart', agent_id: 'F', agent_type: 'Plan' })
  await expect(window.getByTestId('office-canvas')).toHaveAttribute('data-characters', '3')
  await waitSettled(window)

  // Record (kind, state) for main on every frame while it walks to the rack.
  await window.evaluate(() => {
    const w = window as unknown as { __qa: string[]; __on: boolean }
    w.__qa = []
    w.__on = true
    const el = document.querySelector('[data-testid="office-canvas"]') as unknown as {
      pixelOfficeScene: SceneSummary
    }
    const tick = (): void => {
      const s = el.pixelOfficeScene
      const c = s.characters.find((x) => x.key === 'qa-ap/main')
      const b = s.bubbles.find((x) => x.key === 'qa-ap/main')
      w.__qa.push(
        `${c?.state}|${b?.kind ?? '-'}|${s.bubbles.filter((x) => x.kind === 'approval').length}`
      )
      if (w.__on) requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
  await send({
    ...base,
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_use_id: 'b1',
    tool_input: { command: 'npm test' }
  })
  await send({
    ...base,
    hook_event_name: 'Notification',
    notification_type: 'permission_prompt',
    message: 'Bash'
  })
  await expectBubbleText(window, 'qa-ap/main', 'approval', '? approve Bash')
  await expect
    .poll(async () => (await scene(window)).characters.find((c) => c.key === 'qa-ap/main')?.state, {
      timeout: 20_000
    })
    .toBe('atPlace')
  await expectBubbleText(window, 'qa-ap/main', 'approval', '? approve Bash')
  const frames = (await window.evaluate(() => {
    const w = window as unknown as { __qa: string[]; __on: boolean }
    w.__on = false
    return w.__qa
  })) as string[]
  const walking = frames.filter((f) => f.startsWith('walkingToPlace'))
  expect(walking.length).toBeGreaterThan(20)
  // Once the approval landed it is on every walking frame, and only on main.
  const firstApproval = walking.findIndex((f) => f.includes('|approval|'))
  expect(firstApproval).toBeGreaterThanOrEqual(0)
  expect(walking.slice(firstApproval).every((f) => f.endsWith('|approval|1'))).toBe(true)
  // Other characters (idle) have none.
  expect((await scene(window)).bubbles.map((b) => b.key)).toEqual(['qa-ap/main'])

  // Approval answered; now orphaned: F gets a prompt, stops, expires after the grace period.
  await send({ ...base, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'b1' })
  await send({ ...base, hook_event_name: 'UserPromptSubmit' })
  await expect.poll(async () => (await scene(window)).bubbles.length).toBe(0)
  await send({ ...base, hook_event_name: 'SubagentStop', agent_id: 'F', agent_type: 'Plan' })
  await send({
    ...base,
    hook_event_name: 'Notification',
    notification_type: 'permission_prompt',
    agent_id: 'F'
  })
  // While F still exists (done, within grace) it may hold the hand; after expiry main does.
  await expect
    .poll(async () => (await scene(window)).characters.some((c) => c.key === 'qa-ap/F'), {
      timeout: 20_000
    })
    .toBe(false)
  await expectBubbleText(window, 'qa-ap/main', 'approval', '? approve')
  expect((await scene(window)).bubbles.map((b) => `${b.key}:${b.kind}`)).toEqual([
    'qa-ap/main:approval'
  ])

  // Busy agents, then the session ends: nobody walks out with a bubble.
  await send({ ...base, hook_event_name: 'UserPromptSubmit' })
  await send({
    ...base,
    hook_event_name: 'PreToolUse',
    tool_name: 'Read',
    tool_use_id: 'r',
    tool_input: { file_path: '/x/a.ts' },
    agent_id: 'B',
    agent_type: 'Explore'
  })
  await send({
    ...base,
    hook_event_name: 'PreToolUse',
    tool_name: 'Edit',
    tool_use_id: 'e',
    tool_input: { file_path: '/x/b.ts' }
  })
  await expect.poll(async () => (await scene(window)).bubbles.length).toBe(2)
  await send({ ...base, hook_event_name: 'SessionEnd' })
  const leaving: string[] = []
  let leavingFrames = 0
  // The summary's `bubbles` are those of the last overlay draw while `characters` are live, so a
  // sample taken between the SessionEnd snapshot and the next draw may show a leaver with its
  // previous bubble (integration QA: flaked once). Only a bubble seen on a leaver in two
  // consecutive samples (≥ 30 ms apart, i.e. after a draw) counts.
  const seenOnce = new Set<string>()
  const until = Date.now() + 20_000
  while (Date.now() < until) {
    const s = await scene(window)
    if (s.characters.length === 0) break
    const now = new Set<string>()
    for (const c of s.characters) {
      if (c.state !== 'leaving') continue
      leavingFrames++
      if (s.bubbles.some((b) => b.key === c.key)) {
        now.add(c.key)
        if (seenOnce.has(c.key)) leaving.push(`${c.key} leaving with a bubble`)
      }
    }
    seenOnce.clear()
    for (const key of now) seenOnce.add(key)
    await window.waitForTimeout(30)
  }
  expect(leavingFrames).toBeGreaterThan(5)
  expect(leaving).toEqual([])
  expect((await scene(window)).characters.length).toBe(0)
  expect(errors).toEqual([])
})

async function fillBusyOffice(
  send: (b: Record<string, unknown>) => Promise<void>,
  window: Page
): Promise<void> {
  const names = [
    'billing-service-api-gateway',
    'pixel',
    'frontend-dashboard-react-app',
    'infra',
    'data-pipeline-etl-jobs-nightly',
    'docs',
    'mobile-client-ios-swift-ui',
    'ml-training-cluster',
    'waiting-project'
  ]
  const tools: [string, Record<string, unknown>][] = [
    ['Edit', { file_path: '/x/src/components/very-long-component-name-for-testing.tsx' }],
    ['Read', { file_path: '/x/README.md' }],
    ['Bash', { command: 'npm run test:e2e -- --grep bubbles' }],
    ['WebFetch', { url: 'https://developer.mozilla.org/en-US/docs/Web' }],
    ['mcp__github__create_pull_request', {}],
    ['Grep', { pattern: 'x', path: '/x/src/renderer/engine' }],
    ['Write', { file_path: '/x/한글-파일이름.md' }],
    ['Task', { subagent_type: 'general-purpose' }]
  ]
  let n = 0
  for (let i = 0; i < names.length; i++) {
    const s = `crowd-${i}`
    const base = { session_id: s, cwd: `/Users/dev/work/${names[i]}` }
    await send({ ...base, hook_event_name: 'SessionStart' })
    for (const a of ['a1', 'a2', 'a3']) {
      await send({
        ...base,
        hook_event_name: 'SubagentStart',
        agent_id: `${s}-${a}`,
        agent_type: 'helper'
      })
    }
    for (const a of ['main', 'a1', 'a2', 'a3']) {
      const [tool, input] = tools[n++ % tools.length]
      await send({
        ...base,
        hook_event_name: 'PreToolUse',
        tool_name: tool,
        tool_use_id: `${s}-${a}-t`,
        tool_input: input,
        ...(a === 'main' ? {} : { agent_id: `${s}-${a}`, agent_type: 'helper' })
      })
    }
  }
  // Three approvals on named subagents (one at the rack / shelf possibly).
  for (const [s, a] of [
    [1, 'a2'],
    [4, 'a1'],
    [6, 'a3']
  ] as const) {
    await send({
      session_id: `crowd-${s}`,
      cwd: `/Users/dev/work/${names[s]}`,
      hook_event_name: 'Notification',
      notification_type: 'permission_prompt',
      agent_id: `crowd-${s}-${a}`
    })
  }
  await expect(window.getByTestId('office-canvas')).toHaveAttribute('data-characters', '32', {
    timeout: 30_000
  })
  await waitSettled(window, 60_000)
}

const intersects = (
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number }
): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

/** The drawer toggle (≡) in overlay device px (SDE m20: bubbles must not sit under it). */
const toggleBox = (window: Page): Promise<{ x: number; y: number; w: number; h: number }> =>
  window.evaluate(() => {
    const o = document.querySelector('[data-testid="office-overlay"]')!.getBoundingClientRect()
    const t = document.querySelector('.drawer-toggle')!.getBoundingClientRect()
    const d = devicePixelRatio
    return {
      x: (t.left - o.left) * d,
      y: (t.top - o.top) * d,
      w: t.width * d,
      h: t.height * d
    }
  })

for (const dprArg of ['1', '1.5', '2']) {
  test(`QA US-005: crowded office at dpr ${dprArg} and many sizes — layout invariants, approvals exact`, async () => {
    test.setTimeout(240_000)
    const { window, send } = await launch([`--force-device-scale-factor=${dprArg}`])
    await resize(window, 1000, 640)
    await fillBusyOffice(send, window)
    const rows: Record<string, unknown>[] = []
    const problems: string[] = []
    for (const [cw, ch] of [
      [496, 320],
      [640, 420],
      [1000, 640],
      [1440, 900]
    ]) {
      await resize(window, cw, ch)
      // Sample a few frames (seated typing animations; walkers already at their places).
      for (let k = 0; k < 5; k++) {
        const s = await scene(window)
        const v = s.view!
        const chars = new Map(s.characters.map((c) => [c.key, c]))
        const toggle = await toggleBox(window)
        for (const b of s.bubbles) {
          const where = `${cw}x${ch}@${v.dpr}: ${b.key}`
          if (b.kind === 'tool' && intersects(b, toggle)) problems.push(`${where} under the toggle`)
          if (b.x < 0 || b.y < 0 || b.x + b.w > v.width || b.y + b.h > v.height)
            problems.push(`${where} outside`)
          const c = chars.get(b.key)
          if (!c) problems.push(`${where} without a character`)
          if (b.kind === 'approval' && !c?.raisedHand) problems.push(`${where} approval, hand down`)
          if (b.kind === 'tool') {
            for (const l of s.labels)
              if (intersects(b, l)) problems.push(`${where} over label ${l.kind}`)
            for (const o of s.bubbles)
              if (o !== b && intersects(b, o)) problems.push(`${where} x ${o.key}`)
          }
        }
        for (const c of s.characters) {
          if (c.raisedHand && !s.bubbles.some((b) => b.key === c.key && b.kind === 'approval'))
            problems.push(`${cw}x${ch}: raised ${c.key} without approval bubble`)
        }
        if (k === 0) {
          const approvals = s.bubbles.filter((b) => b.kind === 'approval')
          rows.push({
            size: `${cw}x${ch}`,
            dpr: v.dpr,
            scale: v.scale,
            characters: s.characters.length,
            busy: s.characters.filter((c) => c.action !== 'idle' || c.raisedHand).length,
            bubbles: s.bubbles.length,
            approvals: approvals.length,
            approvalOverlaps: approvals.filter(
              (a) =>
                s.labels.some((l) => intersects(a, l)) ||
                s.bubbles.some((o) => o !== a && intersects(a, o))
            ).length
          })
        }
        await window.waitForTimeout(120)
      }
      if (cw === 496 || cw === 1000) {
        mkdirSync(EVIDENCE_DIR, { recursive: true })
        await window
          .getByTestId('office-view')
          .screenshot({ path: join(EVIDENCE_DIR, `US-005-qa-crowd-dpr${dprArg}-${cw}x${ch}.png`) })
      }
    }
    mkdirSync(EVIDENCE_DIR, { recursive: true })
    writeFileSync(
      join(EVIDENCE_DIR, `US-005-qa-crowd-dpr${dprArg}.json`),
      `${JSON.stringify(rows, null, 2)}\n`
    )
    console.log(`[US-005 QA crowd dpr ${dprArg}]`, JSON.stringify(rows))
    expect(problems).toEqual([])
    for (const r of rows) expect(r['approvals']).toBe(3)
    expect(errors).toEqual([])
  })
}

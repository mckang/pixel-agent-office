// glanceability US-008 (bubble polish), in the built app with real hook events:
// - AC1: in a crowded office (8 sessions × main at the rack / desk with Bash + 3 busy subagents,
//   4 approval waits → markers), a bubble covers another character's head or a waiting
//   character's `!` marker only when none of its candidate spots was clear (checked against an
//   oracle that re-runs the pure layout with the real bubble widths), at DPR 1 and 2, small and
//   large windows and both compact scales.
// - AC3: the office-renderer invariants still hold there (tool bubbles overlap nothing, every
//   approval bubble is shown, all inside the canvas, no tool bubble under the ≡ toggle).
// - AC2: the `Hide targets` toggle (drawer; tray in sync) → bubbles draw the tool name only
//   (pixel-compared), `? approve <tool>` unchanged; the detail panel shows `hidden` for the
//   current and recent targets; no target anywhere in the DOM text, attributes or accessible
//   names (off-canvas character list included), the drawer's Sessions panel and Debug log
//   included; it persists across a relaunch.
// Evidence: .10x/evidence/glanceability/US-008-*.png.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page
} from '@playwright/test'
import {
  bubbleFontSize,
  headObstacles,
  layoutBubbles,
  type Box,
  type BubbleRequest,
  type HeadObstacle
} from '../src/renderer/engine/bubbles'
import type { Pose } from '../src/renderer/engine/characters'
import { MARKER_BUBBLE_LIFT } from '../src/renderer/engine/cues'
import { domObstacle, overlayFont, type OverlayView } from '../src/renderer/engine/render/overlay'
import type { SceneSummary } from '../src/renderer/engine/scene'
import type { PixelOfficeApi } from '../src/shared/types'
import {
  appEnv,
  freePort,
  makeUserDataDir,
  openDrawer,
  postEvent,
  projectRoot,
  readToken,
  waitSettled
} from './helpers'

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'glanceability')
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))
const intersects = (a: Box, b: Box): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

interface Started {
  app: ElectronApplication
  window: Page
  send: (body: Record<string, unknown>) => Promise<void>
  close: () => Promise<void>
}

const cleanup: (() => Promise<void>)[] = []
test.afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn().catch(() => undefined)
})

async function start(
  options: { dpr?: string; userDataDir?: string; keepDir?: boolean } = {}
): Promise<Started & { userDataDir: string }> {
  const userDataDir = options.userDataDir ?? makeUserDataDir()
  const port = await freePort()
  const app = await electron.launch({
    args: [...(options.dpr ? [`--force-device-scale-factor=${options.dpr}`] : []), projectRoot],
    cwd: projectRoot,
    env: appEnv(userDataDir, port)
  })
  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    await Promise.race([app.close().catch(() => undefined), sleep(10_000)])
  }
  cleanup.push(async () => {
    await close()
    if (!options.keepDir) rmSync(userDataDir, { recursive: true, force: true })
  })
  const window = await app.firstWindow()
  await expect(window.getByRole('status')).toContainText('listening on')
  const token = readToken(userDataDir)
  const send = async (body: Record<string, unknown>): Promise<void> => {
    expect((await postEvent(port, token, body)).status).toBe(202)
  }
  return { app, window, send, close, userDataDir }
}

function scene(window: Page): Promise<SceneSummary> {
  return window
    .getByTestId('office-canvas')
    .evaluate((el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene)
}

function setContentSize(app: ElectronApplication, w: number, h: number): Promise<void> {
  return app.evaluate(
    ({ BrowserWindow }, [cw, ch]) => BrowserWindow.getAllWindows()[0]!.setContentSize(cw, ch),
    [w, h] as const
  )
}

const resizable = (app: ElectronApplication): Promise<boolean> =>
  app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isResizable())

async function setPref(window: Page, key: 'compact' | 'hideTargets', on: boolean): Promise<void> {
  await window.evaluate(
    ([k, v]) =>
      (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.setPref(k, v as boolean),
    [key, on] as const
  )
}

// ---- AC1 / AC3: crowded office ---------------------------------------------------------------

async function crowd(send: Started['send']): Promise<void> {
  const subTools: [string, Record<string, unknown>][] = [
    ['Edit', { file_path: '/Users/dev/work/x/src/renderer/very-long-file-name.ts' }],
    ['Read', { file_path: '/x/docs/overview.md' }],
    ['Grep', { pattern: 'needle' }],
    ['WebFetch', { url: 'https://docs.example.com/page' }]
  ]
  for (let i = 0; i < 8; i++) {
    const sid = `bp-${i}`
    const base = {
      session_id: sid,
      cwd: `/Users/dev/work/${'long-project-name-'.repeat(2)}${i}`,
      permission_mode: 'default'
    }
    await send({ ...base, hook_event_name: 'SessionStart' })
    await send({
      ...base,
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_use_id: `${sid}-b`,
      tool_input: { command: 'make' }
    })
    for (let s = 1; s <= 3; s++) {
      const agentId = `${sid}-s${s}`
      const [tool, input] = subTools[(i + s) % 4]!
      await send({
        ...base,
        hook_event_name: 'SubagentStart',
        agent_id: agentId,
        agent_type: 'helper'
      })
      await send({
        ...base,
        hook_event_name: 'PreToolUse',
        tool_name: tool,
        tool_use_id: `${agentId}-t`,
        tool_input: input,
        agent_id: agentId,
        agent_type: 'helper'
      })
    }
    if (i % 2 === 0) {
      // Main's own prompt (agent_id absent → main, which has no open subagent prompt here: the
      // scope is the main agent's Bash call).
      await send({
        ...base,
        hook_event_name: 'Notification',
        notification_type: 'permission_prompt',
        message: 'Claude needs your permission to use Bash'
      })
    }
  }
}

/**
 * Problems of the current layout: AC3 invariants, and AC1 — a bubble over another character's
 * head / marker although a clear candidate existed (oracle: the pure layout re-run with each
 * bubble's real width, asking for every candidate slot in turn).
 */
async function layoutProblems(
  window: Page,
  where: string
): Promise<{ problems: string[]; covered: number }> {
  const s = await scene(window)
  const v = s.view!
  const toggleRect = await window.getByRole('button', { name: 'Toggle panels' }).evaluate((el) => {
    const r = el.getBoundingClientRect()
    const o = document.querySelector('[data-testid="office-view"]')!.getBoundingClientRect()
    return {
      el: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
      office: { left: o.left, top: o.top, right: o.right, bottom: o.bottom }
    }
  })
  const toggle = domObstacle(toggleRect.el, toggleRect.office, v)
  const problems: string[] = []
  const heads: HeadObstacle[] = headObstacles(
    s.characters.map((c) => ({ ...c, pose: c.pose as Pose, present: c.state !== 'leaving' }))
  )
  const headBox = (h: HeadObstacle): Box => {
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
  const raised = s.characters.filter((c) => c.raisedHand).map((c) => c.key)
  const approvals = s.bubbles.filter((b) => b.kind === 'approval').map((b) => b.key)
  if (raised.sort().join() !== approvals.sort().join()) {
    problems.push(`${where}: approvals ${approvals.join()} ≠ raised ${raised.join()}`)
  }
  const hard: Box[] = [...s.labels, ...(toggle ? [toggle] : [])]
  for (const b of s.bubbles) {
    if (b.x < 0 || b.y < 0 || b.x + b.w > v.width || b.y + b.h > v.height) {
      problems.push(`${where}: ${b.key} outside`)
    }
    if (b.kind !== 'tool') continue
    for (const o of hard)
      if (intersects(b, o)) problems.push(`${where}: ${b.key} over a label/toggle`)
    for (const o of s.bubbles)
      if (o !== b && intersects(b, o)) problems.push(`${where}: ${b.key} × ${o.key}`)
  }

  // AC1 oracle.
  const size = bubbleFontSize(v)
  const padX = Math.max(2, Math.round(size * 0.4))
  const gap = Math.max(1, Math.round(v.dpr))
  const near = (a: Box, b: Box): boolean =>
    a.x < b.x + b.w + gap && b.x < a.x + a.w + gap && a.y < b.y + b.h + gap && b.y < a.y + a.h + gap
  const view: OverlayView = { ...v }
  let covered = 0
  for (const b of s.bubbles) {
    const others = heads.filter((h) => h.key !== b.key).map(headBox)
    const over = others.filter((h) => intersects(b, h))
    if (over.length === 0) continue
    covered++
    const c = s.characters.find((x) => x.key === b.key)!
    const r: BubbleRequest = {
      key: b.key,
      kind: b.kind,
      text: b.key,
      x: c.x,
      y: c.y,
      pose: c.pose as Pose,
      isMain: false,
      ...(c.attention === 'waiting' && { lift: MARKER_BUBBLE_LIFT })
    }
    const measure = (t: string): number =>
      t === b.key ? b.w - 2 * padX : t.startsWith('? approve') ? 1e9 : 0
    const blockers = [...hard, ...s.bubbles.filter((o) => o !== b)]
    for (let i = 0; i < 9; i++) {
      const [cand] = layoutBubbles([r], [], view, measure, new Map([[b.key, i]]))
      if (!cand || cand.w !== b.w) {
        problems.push(`${where}: oracle mismatch for ${b.key}`)
        break
      }
      if (i === b.slot && (cand.x !== b.x || cand.y !== b.y)) {
        problems.push(`${where}: oracle slot ${i} of ${b.key} differs`)
      }
      if (blockers.every((o) => !near(cand, o)) && others.every((h) => !intersects(cand, h))) {
        problems.push(`${where}: ${b.kind} ${b.key} covers a head; slot ${i} was clear`)
        break
      }
    }
  }
  return { problems, covered }
}

for (const dpr of ['1', '2']) {
  test(`AC1/AC3 dpr ${dpr}: crowded office — heads and markers avoided when possible; invariants hold (normal + compact)`, async () => {
    test.setTimeout(180_000)
    const { app, window, send } = await start({ dpr })
    const errors: string[] = []
    window.on('pageerror', (e) => errors.push(String(e)))
    window.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text())
    })
    await crowd(send)
    await expect(window.getByTestId('office-canvas')).toHaveAttribute('data-characters', '32', {
      timeout: 30_000
    })
    await waitSettled(window, 60_000)
    await expect(window.getByTestId('waiting-chip')).toHaveText('4 waiting')

    const problems: string[] = []
    const coveredBy: string[] = []
    mkdirSync(EVIDENCE_DIR, { recursive: true })
    for (const [w, h] of [
      [496, 320],
      [1000, 640]
    ] as const) {
      await setContentSize(app, w, h)
      await sleep(600)
      const where = `${w}x${h}@${dpr}`
      const found = await layoutProblems(window, where)
      problems.push(...found.problems)
      coveredBy.push(`${where}: ${found.covered}`)
      await window
        .getByTestId('office-view')
        .screenshot({ path: join(EVIDENCE_DIR, `US-008-crowd-dpr${dpr}-${w}x${h}.png`) })
      // Compact from this size (scale 1 from the small window, 2 from the large one).
      await setPref(window, 'compact', true)
      await expect.poll(() => resizable(app)).toBe(false)
      await sleep(800)
      const cs = (await scene(window)).view!
      const cwhere = `compact x${cs.scale / Number(dpr)} @${dpr}`
      expect(cs.left).toBe(0)
      const cfound = await layoutProblems(window, cwhere)
      problems.push(...cfound.problems)
      coveredBy.push(`${cwhere}: ${cfound.covered}`)
      await window
        .getByTestId('office-view')
        .screenshot({ path: join(EVIDENCE_DIR, `US-008-crowd-compact-dpr${dpr}-from-${w}.png`) })
      await setPref(window, 'compact', false)
      await expect.poll(() => resizable(app)).toBe(true)
    }
    test.info().annotations.push({
      type: 'bubbles over another head (no clear spot)',
      description: coveredBy.join('; ')
    })
    expect(problems).toEqual([])
    expect(errors).toEqual([])
  })
}

// ---- AC2: hide targets -----------------------------------------------------------------------

const TOOL_COLOURS = { box: '#f4f1ea', text: '#1c1826' }
const APPROVAL_COLOURS = { box: '#fbd34d', text: '#2a1a00' }

/** Differing pixels between the overlay's bubble text and `expected` drawn the same way. */
function textMismatch(
  window: Page,
  b: SceneSummary['bubbles'][number],
  expected: string,
  font: string,
  colours: { box: string; text: string }
): Promise<number> {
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
      for (let i = 0; i < want.length; i += 4) {
        if (
          Math.abs(want[i]! - got[i]!) > 8 ||
          Math.abs(want[i + 1]! - got[i + 1]!) > 8 ||
          Math.abs(want[i + 2]! - got[i + 2]!) > 8
        ) {
          differing++
        }
      }
      return differing
    },
    { b, expected, font, colours }
  )
}

/** Every DOM string a screen reader or a screen share could show: text, attributes, names. */
function domStrings(window: Page): Promise<string> {
  return window.evaluate(() => {
    const parts: string[] = [document.body.innerText, document.body.textContent ?? '']
    for (const el of Array.from(document.querySelectorAll('*'))) {
      for (const attr of Array.from(el.attributes)) parts.push(attr.value)
    }
    return parts.join('\n')
  })
}

function trayChecked(app: ElectronApplication, label: string): Promise<boolean | undefined> {
  return app.evaluate(
    (_electron, text) =>
      (
        globalThis as unknown as {
          __pixelOfficeTest?: {
            tray: () => { items: { label: string; checked?: boolean }[] } | undefined
          }
        }
      ).__pixelOfficeTest
        ?.tray()
        ?.items.find((i) => i.label === text)?.checked,
    label
  )
}

const trayHideChecked = (app: ElectronApplication): Promise<boolean | undefined> =>
  trayChecked(app, 'Hide targets')

function clickTray(app: ElectronApplication, label: string): Promise<boolean> {
  return app.evaluate(
    (_electron, text) =>
      (
        globalThis as unknown as { __pixelOfficeTest: { clickTrayItem: (l: string) => boolean } }
      ).__pixelOfficeTest.clickTrayItem(text),
    label
  )
}

const SECRETS = ['secret-plan.md', 'private-notes.txt', 'pnpm']

async function hideScene(send: Started['send']): Promise<void> {
  const base = { session_id: 'ht-a', cwd: '/Users/dev/work/ht-a', permission_mode: 'default' }
  await send({ ...base, hook_event_name: 'SessionStart' })
  // A finished call (recent tools), then the current one.
  await send({
    ...base,
    hook_event_name: 'PreToolUse',
    tool_name: 'Read',
    tool_use_id: 'r1',
    tool_input: { file_path: '/Users/dev/work/ht-a/private-notes.txt' }
  })
  await send({ ...base, hook_event_name: 'PostToolUse', tool_name: 'Read', tool_use_id: 'r1' })
  await send({
    ...base,
    hook_event_name: 'PreToolUse',
    tool_name: 'Edit',
    tool_use_id: 'e1',
    tool_input: { file_path: '/Users/dev/work/ht-a/docs/secret-plan.md' }
  })
  const b = { session_id: 'ht-b', cwd: '/Users/dev/work/ht-b', permission_mode: 'default' }
  await send({ ...b, hook_event_name: 'SessionStart' })
  await send({
    ...b,
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_use_id: 'b1',
    tool_input: { command: 'pnpm install' }
  })
  await send({
    ...b,
    hook_event_name: 'Notification',
    notification_type: 'permission_prompt',
    message: 'Claude needs your permission to use Bash'
  })
}

async function expectBubbleTexts(
  window: Page,
  want: Record<string, { text: string; kind: 'tool' | 'approval' }>
): Promise<void> {
  await expect
    .poll(async () => {
      const s = await scene(window)
      const font = overlayFont(bubbleFontSize(s.view!))
      const out: Record<string, number | string> = {}
      for (const [key, w] of Object.entries(want)) {
        const b = s.bubbles.find((x) => x.key === key)
        if (!b) {
          out[key] = 'missing'
          continue
        }
        out[key] =
          b.kind !== w.kind
            ? `kind ${b.kind}`
            : await textMismatch(
                window,
                b,
                w.text,
                font,
                w.kind === 'tool' ? TOOL_COLOURS : APPROVAL_COLOURS
              )
      }
      return out
    })
    .toEqual(Object.fromEntries(Object.keys(want).map((k) => [k, 0])))
}

test('AC2: Hide targets (drawer + tray) — tool-only bubbles, `hidden` in the panel, no target in the DOM; persists', async () => {
  test.setTimeout(150_000)
  const userDataDir = makeUserDataDir()
  cleanup.push(async () => rmSync(userDataDir, { recursive: true, force: true }))
  const first = await start({ userDataDir, keepDir: true })
  const { app, window, send } = first
  const errors: string[] = []
  window.on('pageerror', (e) => errors.push(String(e)))
  await window.setViewportSize({ width: 1000, height: 640 }).catch(() => undefined)
  await hideScene(send)
  await expect(window.getByTestId('office-canvas')).toHaveAttribute('data-characters', '2')
  await waitSettled(window)

  // Off: targets are shown (bubble, panel, sessions, debug log).
  await expectBubbleTexts(window, {
    'ht-a/main': { kind: 'tool', text: 'Edit secret-plan.md' },
    'ht-b/main': { kind: 'approval', text: '? approve Bash' }
  })
  // Keyboard path of the off-canvas character list (the button itself is visually hidden).
  await window.locator('[data-character-key="ht-a/main"]').focus()
  await window.keyboard.press('Enter')
  const panel = window.getByTestId('detail-panel')
  await expect(panel.locator('[data-field="current"]')).toContainText('Edit · secret-plan.md')
  await expect(panel.locator('[data-field="recent"]')).toContainText('private-notes.txt')

  // On from the drawer: the tray follows.
  await openDrawer(window)
  const box = window.getByTestId('setting-hide-targets')
  await expect(box).not.toBeChecked()
  await box.click()
  await expect(box).toBeChecked()
  await expect.poll(() => trayHideChecked(app)).toBe(true)
  await expectBubbleTexts(window, {
    'ht-a/main': { kind: 'tool', text: 'Edit' },
    'ht-b/main': { kind: 'approval', text: '? approve Bash' }
  })
  await expect(panel.locator('[data-field="current"]')).toContainText('Edit · hidden')
  await expect(panel.locator('[data-field="recent"]')).toContainText('Read · hidden')
  await expect(panel.locator('[data-field="recent"]')).not.toContainText('private-notes')
  // Drawer open: the Sessions panel and the Debug log show `hidden` too.
  await expect(window.locator('.debug-log-detail', { hasText: 'Edit · hidden' })).toHaveCount(1)
  await expect(window.locator('.agent-activity', { hasText: 'Edit · hidden' })).toHaveCount(1)
  const dom = await domStrings(window)
  for (const secret of SECRETS) expect(dom, secret).not.toContain(secret)
  // Off-canvas character list: accessible names never carry targets.
  const names = await window
    .locator('.office-characters button')
    .evaluateAll((els) => els.map((el) => el.getAttribute('aria-label') ?? ''))
  expect(names.length).toBe(2)
  for (const n of names) for (const secret of SECRETS) expect(n).not.toContain(secret)
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await window.screenshot({ path: join(EVIDENCE_DIR, 'US-008-hide-targets-on.png') })

  // A new call while hidden: tool only from the first frame.
  await send({
    session_id: 'ht-a',
    cwd: '/Users/dev/work/ht-a',
    hook_event_name: 'PreToolUse',
    tool_name: 'Write',
    tool_use_id: 'w1',
    tool_input: { file_path: '/Users/dev/work/ht-a/private-notes.txt' }
  })
  await expectBubbleTexts(window, { 'ht-a/main': { kind: 'tool', text: 'Write' } })
  for (const secret of SECRETS) expect(await domStrings(window), secret).not.toContain(secret)

  // Off from the tray: the drawer checkbox follows and targets come back.
  expect(await clickTray(app, 'Hide targets')).toBe(true)
  await expect(box).not.toBeChecked()
  await expectBubbleTexts(window, {
    'ht-a/main': { kind: 'tool', text: 'Write private-notes.txt' }
  })
  await expect(panel.locator('[data-field="current"]')).toContainText('private-notes.txt')

  // On again, then relaunch: still on (persisted), tool-only bubbles after new events.
  await box.click()
  await expect(box).toBeChecked()
  await expect
    .poll(
      () =>
        (
          JSON.parse(readFileSync(join(userDataDir, 'preferences.json'), 'utf8')) as {
            hideTargets?: boolean
          }
        ).hideTargets
    )
    .toBe(true)
  expect(errors).toEqual([])
  await first.close()

  const second = await start({ userDataDir, keepDir: true })
  await second.window.setViewportSize({ width: 1000, height: 640 }).catch(() => undefined)
  await expect.poll(() => trayHideChecked(second.app)).toBe(true)
  await openDrawer(second.window)
  await expect(second.window.getByTestId('setting-hide-targets')).toBeChecked()
  await second.window.getByRole('button', { name: 'Toggle panels' }).click()
  await hideScene(second.send)
  await expect(second.window.getByTestId('office-canvas')).toHaveAttribute('data-characters', '2')
  await waitSettled(second.window)
  await expectBubbleTexts(second.window, {
    'ht-a/main': { kind: 'tool', text: 'Edit' },
    'ht-b/main': { kind: 'approval', text: '? approve Bash' }
  })
  for (const secret of SECRETS)
    expect(await domStrings(second.window), secret).not.toContain(secret)
})

// ---- US-007 carry-over m3 --------------------------------------------------------------------

test('carry-over QA US-007 m3: starting compact, the first prefs push does not close an open drawer', async () => {
  test.setTimeout(60_000)
  const userDataDir = makeUserDataDir()
  cleanup.push(async () => rmSync(userDataDir, { recursive: true, force: true }))
  writeFileSync(
    join(userDataDir, 'preferences.json'),
    `${JSON.stringify({ notifications: true, alwaysOnTop: false, compact: true, hideTargets: false })}\n`,
    { mode: 0o600 }
  )
  const { app, window } = await start({ userDataDir, keepDir: true })
  await expect.poll(() => resizable(app)).toBe(false)
  await openDrawer(window)
  // Any preference change pushes `prefs` to the renderer: compact stays on, the drawer stays.
  expect(await clickTray(app, 'Always on top')).toBe(true)
  await expect.poll(() => trayChecked(app, 'Always on top')).toBe(true)
  await sleep(300)
  await expect(window.getByRole('complementary', { name: 'Panels' })).toBeVisible()
  // Compact off → on still closes it (US-007 AC2).
  await setPref(window, 'compact', false)
  await expect.poll(() => resizable(app)).toBe(true)
  await openDrawer(window)
  await setPref(window, 'compact', true)
  await expect(window.getByRole('complementary', { name: 'Panels' })).toBeHidden()
})

test('carry-over QA US-007 m2: compact panel at scale 1 keeps each recent tool on one line', async () => {
  test.setTimeout(60_000)
  const { app, window, send } = await start()
  await setContentSize(app, 560, 360)
  const base = { session_id: 'm2', cwd: '/Users/dev/work/m2', permission_mode: 'default' }
  await send({ ...base, hook_event_name: 'SessionStart' })
  for (let i = 0; i < 4; i++) {
    await send({
      ...base,
      hook_event_name: 'PreToolUse',
      tool_name: 'Read',
      tool_use_id: `r${i}`,
      tool_input: { file_path: `/x/a-rather-long-file-name-number-${i}.ts` }
    })
    await send({ ...base, hook_event_name: 'PostToolUse', tool_name: 'Read', tool_use_id: `r${i}` })
  }
  await expect(window.getByTestId('office-canvas')).toHaveAttribute('data-characters', '1')
  await waitSettled(window)
  await setPref(window, 'compact', true)
  await expect.poll(() => resizable(app)).toBe(false)
  await expect
    .poll(async () => (await scene(window)).view?.scale)
    .toBe(await window.evaluate(() => globalThis.devicePixelRatio))
  await window.locator('[data-character-key="m2/main"]').focus()
  await window.keyboard.press('Enter')
  const rows = window.locator('[data-testid="detail-panel"] .detail-recent li')
  await expect(rows).toHaveCount(4)
  const lines = await rows.evaluateAll((els) =>
    els.map((el) => {
      const tool = el.querySelector('.detail-recent-tool')!.getBoundingClientRect()
      const age = el.querySelector('.detail-dim')!.getBoundingClientRect()
      return {
        sameLine: Math.abs(tool.top - age.top) < 2,
        ageInside: age.right <= el.getBoundingClientRect().right + 0.5,
        height: el.getBoundingClientRect().height,
        lineHeight: parseFloat(getComputedStyle(el).lineHeight) || 0
      }
    })
  )
  for (const l of lines) {
    expect(l.sameLine).toBe(true)
    expect(l.ageInside).toBe(true)
  }
  expect(new Set(lines.map((l) => Math.round(l.height))).size).toBe(1)
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await window.screenshot({ path: join(EVIDENCE_DIR, 'US-008-compact-panel-scale1.png') })
})

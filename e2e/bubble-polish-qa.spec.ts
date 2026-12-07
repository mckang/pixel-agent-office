// QA (glanceability US-008): independent end-to-end probes of the bubble polish.
// - AC2 privacy at (re)load: with `Hide targets` already on and live sessions with targets, a
//   window reload must never paint a target on a canvas (fillText / strokeText recorded from the
//   first script) nor put one in the DOM (MutationObserver from the first script), before or
//   after the preferences arrive. Then the drawer (Sessions + replayed Debug log) shows `hidden`.
// - AC1 on the US-001 QA crowd (16 characters, the subagents scoped → 8 markers): the
//   "tool bubble covers a marker" annotation of approval-cue-qa becomes a check — another
//   character's bubble may cover a marker or head only when none of its candidates was clear.
import { rmSync } from 'node:fs'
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
import { domObstacle, type OverlayView } from '../src/renderer/engine/render/overlay'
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

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))
const intersects = (a: Box, b: Box): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

const cleanup: (() => Promise<void>)[] = []
test.afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn().catch(() => undefined)
})

async function start(dpr?: string): Promise<{
  app: ElectronApplication
  window: Page
  send: (body: Record<string, unknown>) => Promise<void>
}> {
  const userDataDir = makeUserDataDir()
  const port = await freePort()
  const app = await electron.launch({
    args: [...(dpr ? [`--force-device-scale-factor=${dpr}`] : []), projectRoot],
    cwd: projectRoot,
    env: appEnv(userDataDir, port)
  })
  cleanup.push(async () => {
    await Promise.race([app.close().catch(() => undefined), sleep(10_000)])
    rmSync(userDataDir, { recursive: true, force: true })
  })
  const window = await app.firstWindow()
  await expect(window.getByRole('status')).toContainText('listening on')
  const token = readToken(userDataDir)
  const send = async (body: Record<string, unknown>): Promise<void> => {
    expect((await postEvent(port, token, body)).status).toBe(202)
  }
  return { app, window, send }
}

function scene(window: Page): Promise<SceneSummary> {
  return window
    .getByTestId('office-canvas')
    .evaluate((el) => (el as unknown as { pixelOfficeScene: SceneSummary }).pixelOfficeScene)
}

// ---- AC2: no target leaks while a reloaded window waits for its preferences ---------------------

const SECRETS = ['qa-secret-file.md', 'qa-private-dir', 'qa-hidden-cmd']

/** Installed before any page script: records every canvas text and every DOM string seen. */
const LEAK_RECORDER = `(() => {
  const SECRETS = ${JSON.stringify(SECRETS)};
  const seen = (window.__qaLeaks = []); window.__qaHiddenAt = undefined;
  const check = (where, text) => {
    if (typeof text !== 'string') return;
    for (const s of SECRETS) if (text.includes(s)) seen.push(where + ': ' + text.slice(0, 120) + ' @' + Math.round(performance.now()) + 'ms');
    if (where === 'fillText' && text === 'Edit' && window.__qaHiddenAt === undefined) window.__qaHiddenAt = Math.round(performance.now());
  };
  for (const proto of [CanvasRenderingContext2D.prototype, OffscreenCanvasRenderingContext2D.prototype]) {
    for (const name of ['fillText', 'strokeText', 'measureText']) {
      const orig = proto[name];
      proto[name] = function (text, ...rest) {
        check(name, String(text));
        return orig.call(this, text, ...rest);
      };
    }
  }
  const scan = (node) => {
    if (node.nodeType === Node.TEXT_NODE) check('text', node.data);
    if (node.nodeType === Node.ELEMENT_NODE) {
      for (const a of Array.from(node.attributes)) check('attr ' + a.name, a.value);
      for (const child of Array.from(node.childNodes)) scan(child);
    }
  };
  new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === 'characterData') check('text', r.target.data);
      else if (r.type === 'attributes') check('attr ' + r.attributeName, r.target.getAttribute(r.attributeName));
      else for (const n of Array.from(r.addedNodes)) scan(n);
    }
  }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
})()`

test('QA AC2: Hide targets on → a reload with live targets never paints or renders one (before or after prefs arrive); drawer + replayed Debug log hidden', async () => {
  // QA US-008 M1 (fixed in fix round 1): until the first prefs answer (~50–85 ms after a reload)
  // targets must count as hidden (`targetsHidden` fails closed), so neither the Sessions panel
  // DOM nor the bubbles may show one.
  test.setTimeout(120_000)
  const { window, send } = await start()
  const base = { session_id: 'qa-leak', cwd: '/Users/dev/work/qa-leak', permission_mode: 'default' }
  await send({ ...base, hook_event_name: 'SessionStart' })
  await send({
    ...base,
    hook_event_name: 'PreToolUse',
    tool_name: 'Read',
    tool_use_id: 'r0',
    tool_input: { file_path: '/Users/dev/work/qa-leak/qa-private-dir/notes.txt' }
  })
  await send({ ...base, hook_event_name: 'PostToolUse', tool_name: 'Read', tool_use_id: 'r0' })
  await send({
    ...base,
    hook_event_name: 'PreToolUse',
    tool_name: 'Edit',
    tool_use_id: 'e0',
    tool_input: { file_path: '/Users/dev/work/qa-leak/qa-secret-file.md' }
  })
  for (const s of ['a', 'b']) {
    await send({
      ...base,
      hook_event_name: 'SubagentStart',
      agent_id: `qa-sub-${s}`,
      agent_type: 'helper'
    })
    await send({
      ...base,
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_use_id: `b-${s}`,
      tool_input: { command: 'qa-hidden-cmd --flag' },
      agent_id: `qa-sub-${s}`,
      agent_type: 'helper'
    })
  }
  await expect(window.getByTestId('office-canvas')).toHaveAttribute('data-characters', '3')
  await waitSettled(window)

  // Sanity: with the toggle off the recorder would see a target (proves it records).
  await window.addInitScript({ content: LEAK_RECORDER })
  await window.reload()
  await expect(window.getByTestId('office-canvas')).toHaveAttribute('data-characters', '3')
  await expect
    .poll(() => window.evaluate(() => (window as unknown as { __qaLeaks: string[] }).__qaLeaks))
    .not.toEqual([])

  // Hide targets on, then reload: nothing may ever show a target.
  await window.evaluate(() =>
    (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.setPref('hideTargets', true)
  )
  await sleep(300)
  for (let round = 0; round < 3; round++) {
    await window.reload()
    await expect(window.getByTestId('office-canvas')).toHaveAttribute('data-characters', '3')
    await waitSettled(window)
    // Let the first frames, the prefs answer and the 200-event replay land.
    await sleep(1500)
    const leaks = await window.evaluate(
      () => (window as unknown as { __qaLeaks: string[] }).__qaLeaks
    )
    const hiddenAt = await window.evaluate(
      () => (window as unknown as { __qaHiddenAt?: number }).__qaHiddenAt
    )
    console.log(`[US-008 QA] round ${round}: tool-only bubble first painted @${hiddenAt}ms`)
    expect(leaks, `round ${round}`).toEqual([])
    const s = await scene(window)
    expect(s.bubbles.length, `round ${round}: bubbles still drawn (tool name only)`).toBe(3)
  }
  // The drawer: Sessions panel and the replayed Debug log show `hidden`, still no leak.
  await openDrawer(window)
  await expect(window.locator('.agent-activity', { hasText: 'Edit · hidden' })).toHaveCount(1)
  await expect(window.locator('.debug-log-detail', { hasText: 'Edit · hidden' })).toHaveCount(1)
  await expect(window.locator('.debug-log-detail', { hasText: 'Bash · hidden' })).toHaveCount(2)
  await window.locator('[data-character-key="qa-leak/main"]').focus()
  await window.keyboard.press('Escape')
  await window.locator('[data-character-key="qa-leak/main"]').focus()
  await window.keyboard.press('Enter')
  await expect(window.getByTestId('detail-panel').locator('[data-field="current"]')).toContainText(
    'Edit · hidden'
  )
  expect(
    await window.evaluate(() => (window as unknown as { __qaLeaks: string[] }).__qaLeaks)
  ).toEqual([])
})

test('QA re-verify r1: Hide targets off → right after a reload targets show at once in bubbles, Sessions, Debug log and detail panel (no stuck-hidden state)', async () => {
  // Fix round 1 makes `targetsHidden` fail closed until prefs arrive; this checks the other side:
  // once prefs say `hideTargets: false`, the hidden state is left at once everywhere.
  test.setTimeout(120_000)
  const { window, send } = await start()
  const base = { session_id: 'qa-show', cwd: '/Users/dev/work/qa-show', permission_mode: 'default' }
  await send({ ...base, hook_event_name: 'SessionStart' })
  await send({
    ...base,
    hook_event_name: 'PreToolUse',
    tool_name: 'Edit',
    tool_use_id: 'e0',
    tool_input: { file_path: '/Users/dev/work/qa-show/qa-secret-file.md' }
  })
  await expect(window.getByTestId('office-canvas')).toHaveAttribute('data-characters', '1')
  await waitSettled(window)
  // Turn it on, then off again (persisted false), so the reload starts from an explicit `false`.
  for (const v of [true, false]) {
    await window.evaluate(
      (value) =>
        (window as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.setPref(
          'hideTargets',
          value
        ),
      v
    )
    await sleep(200)
  }
  await window.addInitScript({ content: LEAK_RECORDER })
  for (let round = 0; round < 3; round++) {
    await window.reload()
    await expect(window.getByTestId('office-canvas')).toHaveAttribute('data-characters', '1')
    // The full bubble (with target) must be painted soon after load, not only after a later event.
    await expect
      .poll(
        () =>
          window.evaluate(() =>
            (window as unknown as { __qaLeaks: string[] }).__qaLeaks.some((l) =>
              /^(fillText|strokeText): .*qa-secret-file\.md/.test(l)
            )
          ),
        { timeout: 2000 }
      )
      .toBe(true)
    const first = await window.evaluate(() => {
      const l = (window as unknown as { __qaLeaks: string[] }).__qaLeaks.find((x) =>
        /^(fillText|strokeText): /.test(x)
      )
      return l ? Number(/@(\d+)ms$/.exec(l)?.[1]) : undefined
    })
    console.log(`[US-008 QA r1] round ${round}: target bubble first painted @${first}ms`)
    expect(first, `round ${round}: target painted within 1 s of navigation`).toBeLessThan(1000)
  }
  await openDrawer(window)
  await expect(
    window.locator('.agent-activity', { hasText: 'Edit · qa-secret-file.md' })
  ).toHaveCount(1)
  await expect(
    window.locator('.debug-log-detail', { hasText: 'Edit · qa-secret-file.md' })
  ).toHaveCount(1)
  await expect(window.locator('.agent-activity', { hasText: 'hidden' })).toHaveCount(0)
  await expect(window.locator('.debug-log-detail', { hasText: 'hidden' })).toHaveCount(0)
  await window.locator('[data-character-key="qa-show/main"]').focus()
  await window.keyboard.press('Enter')
  const current = window.getByTestId('detail-panel').locator('[data-field="current"]')
  await expect(current).toContainText('qa-secret-file.md')
  await expect(current).not.toContainText('hidden')
})

// ---- AC1: the US-001 QA crowd (subagents scoped, 8 markers) ----------------------------------

async function markerCrowd(send: (b: Record<string, unknown>) => Promise<void>): Promise<void> {
  for (let i = 0; i < 8; i++) {
    const sid = `qa-${i}`
    const base = {
      session_id: sid,
      cwd: `/Users/dev/work/${'long-project-name-'.repeat(2)}${i}`,
      permission_mode: 'default'
    }
    await send({ ...base, hook_event_name: 'SessionStart' })
    await send({
      ...base,
      hook_event_name: 'SubagentStart',
      agent_id: `${sid}-s`,
      agent_type: 'helper'
    })
    await send({
      ...base,
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_use_id: `${sid}-b`,
      tool_input: { command: 'make' }
    })
    await send({
      ...base,
      hook_event_name: 'PreToolUse',
      tool_name: 'Read',
      tool_use_id: `${sid}-r`,
      tool_input: { file_path: '/x/README.md' },
      agent_id: `${sid}-s`,
      agent_type: 'helper'
    })
    if (i % 2 === 1) {
      await send({
        ...base,
        hook_event_name: 'Notification',
        notification_type: 'permission_prompt',
        message: 'Claude needs your permission to use Bash'
      })
    }
  }
}

/** Bubbles over another head / marker although a candidate clear of everything existed. */
async function avoidableCovers(
  window: Page,
  where: string
): Promise<{ bad: string[]; covered: string[] }> {
  const s = await scene(window)
  const v = s.view!
  const rects = await window.getByRole('button', { name: 'Toggle panels' }).evaluate((el) => {
    const r = el.getBoundingClientRect()
    const o = document.querySelector('[data-testid="office-view"]')!.getBoundingClientRect()
    return {
      el: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
      office: { left: o.left, top: o.top, right: o.right, bottom: o.bottom }
    }
  })
  const toggle = domObstacle(rects.el, rects.office, v)
  const hard: Box[] = [...s.labels, ...(toggle ? [toggle] : [])]
  const heads: HeadObstacle[] = headObstacles(
    s.characters.map((c) => ({ ...c, pose: c.pose as Pose, present: c.state !== 'leaving' }))
  )
  const ox = Math.round(v.left * v.dpr)
  const oy = Math.round(v.top * v.dpr)
  const dev = (h: HeadObstacle): Box => {
    const x = Math.round(ox + h.x * v.scale)
    const y = Math.round(oy + h.y * v.scale)
    return {
      x,
      y,
      w: Math.round(ox + (h.x + h.w) * v.scale) - x,
      h: Math.round(oy + (h.y + h.h) * v.scale) - y
    }
  }
  const padX = Math.max(2, Math.round(bubbleFontSize(v) * 0.4))
  const gap = Math.max(1, Math.round(v.dpr))
  const near = (a: Box, b: Box): boolean =>
    a.x < b.x + b.w + gap && b.x < a.x + a.w + gap && a.y < b.y + b.h + gap && b.y < a.y + a.h + gap
  const bad: string[] = []
  const covered: string[] = []
  for (const b of s.bubbles) {
    const others = heads.filter((h) => h.key !== b.key)
    const over = others.filter((h) => intersects(b, dev(h)))
    if (over.length === 0) continue
    covered.push(`${where}: ${b.kind} ${b.key} > ${over.map((h) => h.key).join('+')}`)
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
    // Approval bubbles may grow past the tool-bubble cap: give the approval cap room (as the SDE
    // oracle does) so the real width is reproduced.
    const measure = (t: string): number =>
      t === b.key ? b.w - 2 * padX : t.startsWith('? approve') ? 1e9 : 0
    const blockers = [...hard, ...s.bubbles.filter((o) => o !== b)]
    for (let i = 0; i < 9; i++) {
      const [cand] = layoutBubbles([r], [], { ...v } as OverlayView, measure, new Map([[b.key, i]]))
      expect(cand?.w, `${where}: oracle width of ${b.key}`).toBe(b.w)
      if (i === b.slot) expect({ x: cand!.x, y: cand!.y }).toEqual({ x: b.x, y: b.y })
      if (
        blockers.every((o) => !near(cand!, o)) &&
        others.every((h) => !intersects(cand!, dev(h)))
      ) {
        bad.push(`${where}: ${b.kind} ${b.key} covers a head/marker; slot ${i} was clear`)
        break
      }
    }
  }
  return { bad, covered }
}

for (const dpr of ['1', '2']) {
  test(`QA AC1 dpr ${dpr}: US-001 QA crowd (8 markers) — a bubble covers another head or marker only without a clear spot`, async () => {
    test.setTimeout(120_000)
    const { app, window, send } = await start(dpr)
    await markerCrowd(send)
    await expect(window.getByTestId('office-canvas')).toHaveAttribute('data-characters', '16', {
      timeout: 20_000
    })
    await waitSettled(window, 60_000)
    await expect(window.getByTestId('waiting-chip')).toHaveText('4 waiting')
    const bad: string[] = []
    const covered: string[] = []
    for (const [w, h] of [
      [496, 320],
      [1000, 640],
      [1440, 900]
    ] as const) {
      await app.evaluate(
        ({ BrowserWindow }, size) =>
          BrowserWindow.getAllWindows()[0]!.setContentSize(size[0], size[1]),
        [w, h]
      )
      await sleep(600)
      const s = await scene(window)
      expect(s.characters.filter((c) => c.attention === 'waiting').length).toBe(8)
      // Approvals: one per raised hand, never dropped.
      const raised = s.characters
        .filter((c) => c.raisedHand)
        .map((c) => c.key)
        .sort()
      const approvals = s.bubbles
        .filter((b) => b.kind === 'approval')
        .map((b) => b.key)
        .sort()
      expect(approvals, `${w}x${h}@${dpr}`).toEqual(raised)
      const found = await avoidableCovers(window, `${w}x${h}@${dpr}`)
      bad.push(...found.bad)
      covered.push(...found.covered)
    }
    test.info().annotations.push({
      type: 'covers left (no clear spot)',
      description: covered.join('; ') || 'none'
    })
    expect(bad).toEqual([])
  })
}

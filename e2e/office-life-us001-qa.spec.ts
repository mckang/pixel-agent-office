// QA office-life US-001 (independent of the sde's office-life-perf.spec.ts): ADR-006 push gating
// through the real window lifecycle in main (ipc.ts `trackWindows` + pushGate), observed at
// main's `webContents.send` of the office window. The unit tests cover pushGate on its own; this
// covers the Electron wiring (hide / minimise / show / restore / reload events) end to end.
//
// - hide → no `pixel:state` / `pixel:event` sends, `pixel:prefs` still sent; on show exactly one
//   snapshot, then the missed events once each in order, then live; the office catches up.
// - minimise, then hide (both while hidden), shown the way the app does it (restore + show +
//   focus) → one snapshot, missed events once each, no duplicates from show + restore + focus.
// - reload while hidden → nothing pushed until show; on show snapshot + whole buffer, no dupes.
// - > 200 missed while hidden → snapshot + exactly the newest 200, and one gap line in main.log.
// - the perf probe is absent without PIXEL_OFFICE_DEMO=1; the draw-stats getter follows the
//   scene-probe gate.
//
// Real hide / minimise needs the inspector-spawned app (Playwright's Electron loader keeps the
// page "visible"), so the gating test is `@perf` (serial) and skipped while the screen is locked.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { hookEvent, launchApp, postEvent, readToken, type LaunchedApp } from './helpers'
import {
  inPage,
  onWindow,
  screenLocked,
  sleep,
  spawnInspected,
  WIN,
  type Inspected
} from './inspected'

const CANVAS = `document.querySelector('[data-testid="office-canvas"]')`

// Main-side record of what is sent to the office window: `S:<sessions>` for a state push,
// `E:<name>:<toolUseId>` for an event, the channel name for anything else.
const RECORD = onWindow(`
  const wc = w.webContents
  if (!wc.__qaSends) {
    wc.__qaSends = []
    const send = wc.send
    wc.send = function (channel, ...args) {
      const p = args[0]
      if (channel === 'pixel:state') wc.__qaSends.push('S:' + Object.keys(p.sessions).length)
      else if (channel === 'pixel:event') wc.__qaSends.push('E:' + p.name + ':' + (p.toolUseId ?? ''))
      else wc.__qaSends.push(channel)
      return send.call(this, channel, ...args)
    }
  }
  wc.__qaSends.length = 0`)
const SENDS = `require('electron').BrowserWindow.getAllWindows()[0].webContents.__qaSends.slice()`

let app: Inspected | undefined
let launched: LaunchedApp | undefined

test.afterEach(async () => {
  await app?.dispose()
  app = undefined
  await launched?.dispose()
  launched = undefined
})

/**
 * Runs `code` on the office window and waits until main has emitted `event` for it. The page can
 * report `hidden` ~0.3 s before main's `hide` / `minimize` event (measured), and the push gate
 * only stops on that event; a listener added now runs after the gate's (registered at creation).
 */
async function afterEvent(a: Inspected, event: string, code: string): Promise<void> {
  await a.evaluate(
    onWindow(`w.__qaSeen = false; w.once('${event}', () => { w.__qaSeen = true }); ${code}`)
  )
  await expect
    .poll(() => a.evaluate<boolean>(`${WIN}.__qaSeen === true`), { timeout: 10_000 })
    .toBe(true)
}

const visibility = (a: Inspected): Promise<string | null> =>
  inPage<string | null>(a, 'document.visibilityState')

/** Session ids that have a character in the office (walking in counts). */
const officeSessions = async (a: Inspected): Promise<string[]> => {
  const ids = await inPage<string[] | null>(
    a,
    `[...new Set(${CANVAS}.pixelOfficeScene.characters.map((c) => c.sessionId))].sort()`
  )
  return ids ?? []
}

test('QA US-001 ADR-006: hide, minimise-then-hide, reload while hidden, > 200 missed — no state/event pushes while hidden, snapshot + missed events once each in order on show; prefs still pushed @perf', async () => {
  test.skip(screenLocked(), 'macOS screen is locked: real hide/minimise cannot be observed')
  test.setTimeout(180_000)
  app = await spawnInspected()
  const a = app
  const token = readToken(a.userDataDir)
  await expect
    .poll(() => inPage<string | null>(a, `${CANVAS}?.dataset.loop ?? null`), { timeout: 30_000 })
    .not.toBeNull()

  // Perf probe gate: absent without PIXEL_OFFICE_DEMO=1 (scene probe on, as in every E2E launch).
  expect(await inPage<string>(a, 'typeof window.pixelOffice.perf')).toBe('undefined')
  expect(await inPage<boolean>(a, `'pixelOfficeDrawStats' in ${CANVAS}`)).toBe(true)

  let n = 0
  /** Posts PreToolUse + PostToolUse for a new id on `session`; returns their send records. */
  const toolPair = async (session = 'qa-one'): Promise<string[]> => {
    const id = `q${++n}`
    for (const name of ['PreToolUse', 'PostToolUse']) {
      const body = hookEvent(name, {
        session_id: session,
        tool_name: 'Read',
        tool_use_id: id,
        tool_input: { file_path: '/tmp/x.txt' }
      })
      expect((await postEvent(a.port, token, body)).status).toBe(202)
    }
    return [`E:PreToolUse:${id}`, `E:PostToolUse:${id}`]
  }
  const start = async (session: string): Promise<string> => {
    const body = hookEvent('SessionStart', { session_id: session })
    expect((await postEvent(a.port, token, body)).status).toBe(202)
    return 'E:SessionStart:'
  }
  const sends = (): Promise<string[]> => a.evaluate<string[]>(SENDS)
  const pushes = (list: string[]): string[] =>
    list.filter((s) => s.startsWith('S:') || s.startsWith('E:'))

  await start('qa-one')
  await expect.poll(() => officeSessions(a)).toEqual(['qa-one'])
  await a.evaluate(onWindow('w.show(); w.focus()'))
  await a.evaluate(RECORD)
  // Sanity: the recorder sees live pushes while visible.
  const live0 = await toolPair()
  await expect.poll(async () => (await sends()).filter((s) => s.startsWith('E:'))).toEqual(live0)

  // ---- 1. hide → nothing pushed; prefs still pushed; show → snapshot, missed events, live ----
  await afterEvent(a, 'hide', 'w.hide()')
  await expect.poll(() => visibility(a), { timeout: 10_000 }).toBe('hidden')
  await a.evaluate(RECORD)
  const missed1 = [await start('qa-two'), ...(await toolPair()), ...(await toolPair('qa-two'))]
  // A preference change while hidden is still pushed (only state/event are gated).
  await inPage(a, `window.pixelOffice.setPref('hideTargets', true)`)
  await sleep(1_500) // > the store's state push interval: a state push would have happened
  const hidden1 = await sends()
  expect(await visibility(a)).toBe('hidden')
  expect(pushes(hidden1)).toEqual([])
  expect(hidden1).toContain('pixel:prefs')
  // The renderer has not seen qa-two (nothing reached it while hidden).
  expect(await officeSessions(a)).toEqual(['qa-one'])

  const shownAt = Date.now()
  await a.evaluate(onWindow('w.show(); w.focus()'))
  let caughtUp: number | undefined
  await expect
    .poll(
      async () => {
        const ids = await officeSessions(a)
        if (ids.includes('qa-two') && caughtUp === undefined) caughtUp = Date.now() - shownAt
        return ids
      },
      { timeout: 5_000, intervals: [25] }
    )
    .toEqual(['qa-one', 'qa-two'])
  expect(caughtUp!).toBeLessThanOrEqual(1_000)
  const live1 = await toolPair()
  await expect
    .poll(async () => pushes(await sends()).filter((s) => s.startsWith('E:')))
    .toEqual([...missed1, ...live1])
  const after1 = pushes(await sends())
  // Exactly one snapshot first (state after both sessions), then the missed events in order.
  expect(after1[0]).toBe('S:2')
  expect(after1.slice(1, 1 + missed1.length)).toEqual(missed1)

  // ---- 2. minimise, then hide; shown like the app's showWindow (restore, show, focus) ----
  await a.evaluate(RECORD)
  await afterEvent(a, 'minimize', 'w.minimize()')
  await expect.poll(() => visibility(a), { timeout: 10_000 }).toBe('hidden')
  const missed2a = await toolPair()
  await a.evaluate(onWindow('w.hide()'))
  await sleep(500)
  const missed2b = [await start('qa-three'), ...(await toolPair('qa-three'))]
  await sleep(1_500)
  expect(pushes(await sends())).toEqual([])
  await a.evaluate(onWindow('if (w.isMinimized()) w.restore(); w.show(); w.focus()'))
  await expect.poll(() => visibility(a), { timeout: 10_000 }).toBe('visible')
  await expect.poll(() => officeSessions(a)).toEqual(['qa-one', 'qa-three', 'qa-two'])
  const live2 = await toolPair()
  await expect
    .poll(async () => pushes(await sends()).filter((s) => s.startsWith('E:')))
    .toEqual([...missed2a, ...missed2b, ...live2])
  const after2 = pushes(await sends())
  expect(after2[0]).toBe('S:3')
  // restore + show + focus → one replay, not three.
  expect(after2.filter((s) => s.startsWith('S:')).length).toBeLessThanOrEqual(3)
  expect(after2.slice(1, 1 + missed2a.length + missed2b.length)).toEqual([...missed2a, ...missed2b])

  // ---- 3. reload while hidden: nothing pushed until show, then snapshot + whole buffer ----
  await afterEvent(a, 'hide', 'w.hide()')
  await expect.poll(() => visibility(a), { timeout: 10_000 }).toBe('hidden')
  await a.evaluate(RECORD)
  await a.evaluate(onWindow('w.webContents.reload()'))
  await expect
    .poll(
      () =>
        a.evaluate<boolean>(
          `!require('electron').BrowserWindow.getAllWindows()[0].webContents.isLoading()`
        ),
      { timeout: 15_000 }
    )
    .toBe(true)
  await sleep(500)
  const missed3 = await toolPair()
  await sleep(1_500)
  expect(pushes(await sends())).toEqual([])
  await a.evaluate(onWindow('w.show(); w.focus()'))
  await expect.poll(() => visibility(a), { timeout: 10_000 }).toBe('visible')
  await expect.poll(async () => pushes(await sends()).slice(-missed3.length)).toEqual(missed3)
  const after3 = pushes(await sends())
  expect(after3[0]).toBe('S:3')
  const replay3 = after3.filter((s) => s.startsWith('E:'))
  // The whole buffer (everything posted so far: < 200), each event once, oldest first.
  expect(replay3).toEqual([
    'E:SessionStart:',
    ...live0,
    ...missed1,
    ...live1,
    ...missed2a,
    ...missed2b,
    ...live2,
    ...missed3
  ])
  await expect.poll(() => officeSessions(a)).toEqual(['qa-one', 'qa-three', 'qa-two'])

  // ---- 4. > 200 missed while hidden: snapshot + the newest 200 in order, one gap log line ----
  await afterEvent(a, 'hide', 'w.hide()')
  await expect.poll(() => visibility(a), { timeout: 10_000 }).toBe('hidden')
  await a.evaluate(RECORD)
  const missed4: string[] = []
  for (let i = 0; i < 115; i++) missed4.push(...(await toolPair())) // 230 events
  await sleep(1_000)
  expect(pushes(await sends())).toEqual([])
  await a.evaluate(onWindow('w.show(); w.focus()'))
  await expect
    .poll(async () => (await sends()).filter((s) => s.startsWith('E:')).length, {
      timeout: 10_000
    })
    .toBe(200)
  const after4 = pushes(await sends())
  expect(after4[0]).toBe('S:3')
  expect(after4.filter((s) => s.startsWith('E:'))).toEqual(missed4.slice(-200))
  await expect
    .poll(() => {
      const log = readFileSync(join(a.userDataDir, 'logs', 'main.log'), 'utf8')
      return log.split('\n').filter((l) => l.includes('missed more events than buffered'))
    })
    .toHaveLength(1)
  const gapLine = readFileSync(join(a.userDataDir, 'logs', 'main.log'), 'utf8')
    .split('\n')
    .find((l) => l.includes('missed more events than buffered'))!
  expect(gapLine).toContain('30')
})

test('QA US-001: the draw-stats getter and the perf probe are absent with the scene probe off and no demo', async () => {
  launched = await launchApp({ env: { PIXEL_OFFICE_SCENE_PROBE: '' } })
  const window = await launched.app.firstWindow()
  const canvas = window.getByTestId('office-canvas')
  await expect(canvas).toHaveAttribute('data-loop', /.+/, { timeout: 15_000 })
  expect(await canvas.evaluate((el) => 'pixelOfficeDrawStats' in el)).toBe(false)
  expect(
    await window.evaluate(
      () => typeof (window as unknown as { pixelOffice: Record<string, unknown> }).pixelOffice.perf
    )
  ).toBe('undefined')
})

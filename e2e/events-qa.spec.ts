// QA probes for US-003 beyond the SDE's specs: bursts during reload, odd event shapes,
// and the 1 s latency claim. Every launch uses a temp userData dir and a free port.
import { expect, test, type Locator, type Page } from '@playwright/test'
import {
  hookEvent,
  launchApp,
  type LaunchedApp,
  listeningStatus,
  openDrawer,
  postEvent,
  readToken,
  socketPathOf
} from './helpers'

let launched: LaunchedApp | undefined

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
})

async function start(): Promise<{ window: Page; port: number; token: string }> {
  launched = await launchApp()
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(launched.userDataDir))
  )
  await openDrawer(window)
  return { window, port: launched.port, token: readToken(launched.userDataDir) }
}

const rows = (window: Page): Locator => window.locator('.debug-log-row')
const names = (window: Page): Promise<string[]> =>
  rows(window).locator('.debug-log-name').allTextContents()

test('a burst of events across several reloads: every event shown exactly once, in order', async () => {
  const { window, port, token } = await start()
  const total = 150
  // Fire events sequentially from the test while main reloads the page repeatedly.
  const posting = (async () => {
    for (let i = 0; i < total; i++) {
      expect((await postEvent(port, token, hookEvent(`b-${i}`))).status).toBe(202)
    }
  })()
  for (let r = 0; r < 5; r++) {
    await launched!.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.reload()
    )
    await new Promise((done) => setTimeout(done, 40))
  }
  await posting
  await expect(rows(window)).toHaveCount(total)
  const expected = Array.from({ length: total }, (_, i) => `b-${total - 1 - i}`)
  expect(await names(window)).toEqual(expected)
})

test('a burst beyond the cap during a reload keeps exactly the latest 200, no duplicates', async () => {
  const { window, port, token } = await start()
  const total = 260
  const posting = (async () => {
    for (let i = 0; i < total; i++) await postEvent(port, token, hookEvent(`c-${i}`))
  })()
  await new Promise((done) => setTimeout(done, 50))
  await launched!.app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.webContents.reload()
  )
  await posting
  await expect(rows(window).first().locator('.debug-log-name')).toHaveText(`c-${total - 1}`)
  await expect(rows(window)).toHaveCount(200)
  const expected = Array.from({ length: 200 }, (_, i) => `c-${total - 1 - i}`)
  expect(await names(window)).toEqual(expected)
})

test('concurrent posts while reloading: the set of shown events equals the set posted', async () => {
  const { window, port, token } = await start()
  const total = 180
  // 16 posters in parallel. (Not all 180 at once: macOS caps the listen backlog at
  // kern.ipc.somaxconn = 128, so >128 simultaneous connects can be reset by the kernel.)
  // Results (status or error text) are collected, so a failed request cannot surface as an
  // unrelated rejection elsewhere in the test.
  const results: (number | string)[] = []
  let next = 0
  const poster = async (): Promise<void> => {
    while (next < total) {
      const i = next++
      try {
        results.push((await postEvent(port, token, hookEvent(`p-${i}`))).status)
      } catch (error) {
        results.push(`p-${i}: ${String((error as Error).cause ?? error)}`)
      }
    }
  }
  const posting = Promise.all(Array.from({ length: 16 }, poster))
  for (let r = 0; r < 3; r++) {
    await launched!.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.reload()
    )
    await new Promise((done) => setTimeout(done, 25))
  }
  await posting
  expect(results.filter((r) => r !== 202)).toEqual([])
  await expect(rows(window)).toHaveCount(total)
  const shown = await names(window)
  expect(new Set(shown).size).toBe(total)
  expect([...shown].sort()).toEqual(Array.from({ length: total }, (_, i) => `p-${i}`).sort())
})

test('odd event shapes are rejected or shown without breaking the log', async () => {
  const { window, port, token } = await start()
  // event-ingest US-002: an unusable hook_event_name or session_id is a 400, never a row.
  const rejected: unknown[] = [
    hookEvent('x', { hook_event_name: 42 }),
    hookEvent('x', { hook_event_name: { nested: true } }),
    hookEvent('x', { hook_event_name: ['x'] }),
    hookEvent('x', { hook_event_name: null }),
    hookEvent('x', { hook_event_name: '' }),
    hookEvent('x', { session_id: 7 }),
    {}
  ]
  for (const body of rejected) expect((await postEvent(port, token, body)).status).toBe(400)
  const accepted: { body: unknown; name: string }[] = [
    { body: hookEvent('세션 시작 🚀', { msg: 'ünïcødé ✓' }), name: '세션 시작 🚀' },
    { body: hookEvent('Spoof', { receivedAt: 0 }), name: 'Spoof' }
  ]
  for (const { body } of accepted) expect((await postEvent(port, token, body)).status).toBe(202)
  await expect(rows(window)).toHaveCount(accepted.length)
  expect(await names(window)).toEqual(accepted.map((c) => c.name).reverse())

  // Client-supplied receivedAt is overridden by main (time is not 1970 / epoch 0 local time).
  const spoofTime = await rows(window).first().locator('.debug-log-time').textContent()
  expect(spoofTime).not.toBe(new Date(0).toTimeString().slice(0, 8))
  // An own `__proto__` key is ignored: it neither sets fields nor pollutes prototypes.
  await postEvent(
    port,
    token,
    '{"hook_event_name":"Proto","session_id":"s","__proto__":{"agent_id":"x","polluted":1}}'
  )
  await expect(rows(window).first().locator('.debug-log-name')).toHaveText('Proto')
  await expect(rows(window).first().locator('.debug-log-agent')).toHaveText('main')
  expect(await window.evaluate(() => (({}) as Record<string, unknown>)['polluted'])).toBeUndefined()
})

test('a near-cap (≈250 KB) event is reduced to its allowlisted fields', async () => {
  const { window, port, token } = await start()
  const big = hookEvent('PreToolUse', {
    tool_name: 'Write',
    tool_input: { file_path: '/tmp/big.txt', content: 'z'.repeat(250 * 1024) }
  })
  expect((await postEvent(port, token, big)).status).toBe(202)
  await expect(rows(window).first().locator('.debug-log-detail')).toHaveText('Write · big.txt')
  expect(await rows(window).first().textContent()).not.toContain('zzz')
})

test('a deeply nested event is rejected and does not stop later events or the replay', async () => {
  const { window, port, token } = await start()
  // ~100k levels of nesting, under the 256 KB body cap.
  const depth = 100_000
  const body = `{"hook_event_name":"Deep","session_id":"s","d":${'['.repeat(depth)}${']'.repeat(depth)}}`
  expect((await postEvent(port, token, body)).status).toBe(400)
  await postEvent(port, token, hookEvent('AfterDeep'))
  await expect(rows(window).first().locator('.debug-log-name')).toHaveText('AfterDeep')

  // The buffered events must also survive a reload replay.
  await window.reload()
  await expect(rows(window).first().locator('.debug-log-name')).toHaveText('AfterDeep')
  await postEvent(port, token, hookEvent('AfterReload'))
  await expect(rows(window).first().locator('.debug-log-name')).toHaveText('AfterReload')
  await expect(rows(window)).toHaveCount(2)
})

test('latency: each posted event is visible within 1 s (20 samples) @perf', async () => {
  const { window, port, token } = await start()
  const samples: number[] = []
  for (let i = 0; i < 20; i++) {
    const t0 = Date.now()
    expect((await postEvent(port, token, hookEvent(`lat-${i}`))).status).toBe(202)
    await expect(rows(window).first().locator('.debug-log-name')).toHaveText(`lat-${i}`, {
      timeout: 1_000
    })
    samples.push(Date.now() - t0)
  }
  console.log(`latency ms: max=${Math.max(...samples)} samples=${samples.join(',')}`)
  expect(Math.max(...samples)).toBeLessThan(1_000)
})

test('a window hidden by close (glanceability US-003 hide-to-tray) keeps receiving events once; activate shows it', async () => {
  const { port, token } = await start()
  for (const name of ['X', 'Y']) await postEvent(port, token, hookEvent(name))
  const app = launched!.app
  const window = await app.firstWindow()
  await expect(rows(window).locator('.debug-log-name')).toHaveText(['Y', 'X'])
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close())
  // Close hides the window instead of destroying it; the app keeps running in the tray.
  await expect
    .poll(() =>
      app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().map((w) => (w.isVisible() ? 'visible' : 'hidden'))
      )
    )
    .toEqual(['hidden'])
  // An event while the window is hidden reaches the page live.
  await postEvent(port, token, hookEvent('Z'))
  await app.evaluate(({ app: electronApp }) => electronApp.emit('activate', {}, false))
  await expect
    .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isVisible()))
    .toBe(true)
  await expect(rows(window).locator('.debug-log-name')).toHaveText(['Z', 'Y', 'X'])
  await postEvent(port, token, hookEvent('Live'))
  await expect(rows(window).locator('.debug-log-name')).toHaveText(['Live', 'Z', 'Y', 'X'])
})

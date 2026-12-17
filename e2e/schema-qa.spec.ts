// event-ingest US-002 (QA): the validated event schema in the built app, end to end.
// Realistic + hostile fixtures over the Unix socket and TCP; the IPC payloads main sends
// (live and replayed from its ring buffer) and the DOM never hold dropped fields; depth
// boundaries; unknown / invalid events; per-event size; Debug log columns; US-001 carry-overs
// (TCP maxConnections recovery, README curl example).
import { execFile } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { toIngestEvent } from '../src/main/ingest/schema'
import {
  curlSocketPost,
  hookBody,
  launchApp,
  type LaunchedApp,
  listeningStatus,
  openDrawer,
  postEvent,
  projectRoot,
  readToken,
  socketPathOf
} from './helpers'

const FIXTURES = join(projectRoot, 'tests', 'fixtures', 'hooks')
const ALLOWED_KEYS = new Set([
  'kind',
  'name',
  'sessionId',
  'project',
  'agentId',
  'agentType',
  'tool',
  'toolUseId',
  'target',
  'notificationType',
  'permissionMode',
  'receivedAt'
])
const DROPPED_KEYS = [
  'prompt',
  'message',
  'tool_input',
  'tool_response',
  'transcript_path',
  'hook_event_name',
  'session_id',
  'cwd',
  '__proto__',
  'constructor'
]

let launched: LaunchedApp | undefined
const held: Socket[] = []

test.afterEach(async () => {
  for (const socket of held.splice(0)) socket.destroy()
  await launched?.dispose()
  launched = undefined
})

interface Started {
  window: Page
  port: number
  token: string
  sock: string
}

async function start(): Promise<Started> {
  launched = await launchApp()
  const window = await launched.app.firstWindow()
  const sock = socketPathOf(launched.userDataDir)
  await expect(window.getByRole('status')).toHaveText(listeningStatus(launched.port, sock))
  await openDrawer(window)
  // Record every payload main sends on pixel:event (live and replay) at the IPC boundary.
  await launched.app.evaluate(({ BrowserWindow }) => {
    const g = globalThis as unknown as { __ipcEvents: unknown[] }
    g.__ipcEvents = []
    for (const win of BrowserWindow.getAllWindows()) {
      const contents = win.webContents
      const original = contents.send.bind(contents)
      contents.send = (channel: string, ...args: unknown[]) => {
        if (channel === 'pixel:event') g.__ipcEvents.push(JSON.parse(JSON.stringify(args)))
        original(channel, ...args)
      }
    }
  })
  return { window, port: launched.port, token: readToken(launched.userDataDir), sock }
}

async function ipcEvents(): Promise<Record<string, unknown>[][]> {
  return launched!.app.evaluate(
    () => (globalThis as unknown as { __ipcEvents: Record<string, unknown>[][] }).__ipcEvents
  )
}

/** Every IPC payload is exactly one IngestEvent: allowlisted keys, no secrets, ≤ 2 KB. */
function assertClean(payloads: Record<string, unknown>[][]): void {
  for (const args of payloads) {
    expect(args).toHaveLength(1)
    const event = args[0]!
    for (const key of Object.keys(event)) expect(ALLOWED_KEYS.has(key), key).toBe(true)
    for (const key of DROPPED_KEYS) expect(Object.hasOwn(event, key), key).toBe(false)
    const json = JSON.stringify(event)
    expect(json).not.toContain('SECRET')
    expect(json).not.toContain('transcript')
    expect(json).not.toContain('/Users/')
    // UTF-16 bytes of the serialized form, a generous upper bound on the strings held.
    expect(json.length * 2).toBeLessThanOrEqual(2048)
    for (const value of Object.values(event)) {
      if (typeof value === 'string') {
        // eslint-disable-next-line no-control-regex
        expect(value).not.toMatch(/[\u0000-\u001f\u007f-\u009f\p{Cf}\p{Bidi_Control}]/u)
      }
    }
  }
}

const rows = (window: Page): Locator => window.locator('.debug-log-row')

test('every fixture over socket and TCP: only allowlisted IngestEvents reach IPC, replay and DOM', async () => {
  const { window, port, token, sock } = await start()
  const files = readdirSync(FIXTURES)
    .filter((f) => f.endsWith('.json'))
    .sort()
  expect(files.length).toBeGreaterThanOrEqual(24)

  const expected: Record<string, unknown>[] = []
  let i = 0
  for (const file of files) {
    const body = readFileSync(join(FIXTURES, file), 'utf8')
    const viaSocket = i++ % 2 === 0
    // Each fixture goes over both transports across the two runs below.
    for (const transport of viaSocket ? ['socket', 'tcp'] : ['tcp', 'socket']) {
      const status =
        transport === 'socket'
          ? await curlSocketPost(sock, token, body)
          : (await postEvent(port, token, body)).status
      const reference = toIngestEvent(JSON.parse(body), 0)
      if (file === 'hostile-deep-nesting.json') {
        expect(status, `${file} via ${transport}`).toBe(400)
      } else if (!reference.ok) {
        expect(status, `${file} via ${transport}`).toBe(400)
      } else {
        expect(status, `${file} via ${transport}`).toBe(202)
        expected.push({ ...reference.event, receivedAt: expect.any(Number) })
      }
    }
  }
  await expect.poll(async () => (await ipcEvents()).length).toBe(expected.length)
  const live = await ipcEvents()
  assertClean(live)
  expect(live.map((args) => args[0])).toEqual(expected)
  await expect(rows(window)).toHaveCount(expected.length)
  const dom = (await window.locator('body').textContent()) ?? ''
  expect(dom).not.toContain('SECRET')
  expect(dom).not.toContain('transcript')

  // The replay comes from main's ring buffer: it must hold the same clean IngestEvents.
  await window.reload()
  await expect.poll(async () => (await ipcEvents()).length).toBe(expected.length * 2)
  const replayed = (await ipcEvents()).slice(expected.length)
  assertClean(replayed)
  expect(replayed).toEqual(live)
  await expect(rows(window)).toHaveCount(expected.length)
  expect((await window.locator('body').textContent()) ?? '').not.toContain('SECRET')
})

test('depth limit in the app: 32 accepted, 33 rejected, brackets in strings ignored, huge depth fast @perf', async () => {
  const { window, port, token, sock } = await start()
  const nested = (levels: number): string =>
    `{"hook_event_name":"Depth${levels}","session_id":"s","cwd":"/p/depth","d":${'['.repeat(levels - 1)}${']'.repeat(levels - 1)}}`
  expect(await curlSocketPost(sock, token, nested(32))).toBe(202)
  expect(await curlSocketPost(sock, token, nested(33))).toBe(400)
  expect((await postEvent(port, token, nested(32))).status).toBe(202)
  const deep33 = await postEvent(port, token, nested(33))
  expect(deep33.status).toBe(400)
  expect(await deep33.text()).not.toContain('Depth33')

  // Objects nest the same way as arrays.
  const objects = (levels: number): string =>
    `{"hook_event_name":"Obj${levels}","session_id":"s","a":${'{"a":'.repeat(levels - 2)}{}${'}'.repeat(levels - 2)}}`
  expect((await postEvent(port, token, objects(32))).status).toBe(202)
  expect((await postEvent(port, token, objects(33))).status).toBe(400)

  // Brackets inside strings (and escaped quotes) do not count as nesting.
  const inString = JSON.stringify({
    hook_event_name: 'Brackets',
    session_id: 's',
    note: `\\"${'['.repeat(5000)}"{{{`
  })
  expect((await postEvent(port, token, inString)).status).toBe(202)

  // ~250 KB of nesting (just under the 256 KB cap) is rejected quickly, app still responsive.
  const huge = `{"hook_event_name":"Huge","session_id":"s","d":${'['.repeat(125_000)}${']'.repeat(125_000)}}`
  const t0 = Date.now()
  expect(await curlSocketPost(sock, token, huge)).toBe(400)
  expect(Date.now() - t0).toBeLessThan(2_000)
  // Over the size cap → 413 before parsing.
  const tooBig = `{"hook_event_name":"Big","session_id":"s","d":"${'x'.repeat(300_000)}"}`
  expect((await postEvent(port, token, tooBig)).status).toBe(413)

  await expect(rows(window).locator('.debug-log-name')).toHaveText([
    'Brackets',
    'Obj32',
    'Depth32',
    'Depth32'
  ])
})

test('unknown and invalid events: unknown shown by name only; missing ids → 400 and not shown', async () => {
  const { window, port, token, sock } = await start()
  const unknown = JSON.stringify({
    hook_event_name: 'FutureEvent',
    session_id: 'sess-u',
    cwd: '/work/future-proj',
    agent_type: 'should-not-show',
    tool_name: 'Bash',
    tool_input: { command: 'rm -rf SECRET' },
    notification_type: 'permission_prompt',
    message: 'SECRET-MESSAGE'
  })
  expect(await curlSocketPost(sock, token, unknown)).toBe(202)
  const top = rows(window).first()
  await expect(top.locator('.debug-log-name')).toHaveText('FutureEvent')
  // EI-US002-I1: unknown kinds are visibly marked.
  await expect(top).toHaveClass(/\bdebug-log-row-unknown\b/)
  await expect(top.locator('.debug-log-project')).toHaveText('future-proj')
  await expect(top.locator('.debug-log-agent')).toHaveText('main')
  await expect(top.locator('.debug-log-detail')).toHaveText('—')
  const [args] = await ipcEvents()
  expect(args![0]).toEqual({
    kind: 'unknown',
    name: 'FutureEvent',
    sessionId: 'sess-u',
    project: 'future-proj',
    receivedAt: expect.any(Number)
  })

  const invalid: [string, string][] = [
    ['no session_id', JSON.stringify({ hook_event_name: 'Stop', cwd: '/x' })],
    ['null session_id', JSON.stringify({ hook_event_name: 'Stop', session_id: null })],
    ['numeric session_id', JSON.stringify({ hook_event_name: 'Stop', session_id: 7 })],
    [
      'invisible session_id',
      JSON.stringify({ hook_event_name: 'Stop', session_id: '\u200b\u202e ' })
    ],
    ['no hook_event_name', JSON.stringify({ session_id: 's' })],
    [
      'invisible hook_event_name',
      JSON.stringify({ hook_event_name: '\u2066\u0000', session_id: 's' })
    ],
    ['session_id only on prototype', '{"hook_event_name":"Stop","__proto__":{"session_id":"p"}}'],
    ['array', '[{"hook_event_name":"Stop","session_id":"s"}]'],
    ['malformed', '{"hook_event_name":"Stop",'],
    ['empty', '']
  ]
  for (const [label, body] of invalid) {
    expect(await curlSocketPost(sock, token, body), `socket: ${label}`).toBe(400)
    const res = await postEvent(port, token, body)
    expect(res.status, `tcp: ${label}`).toBe(400)
    expect(await res.text()).not.toMatch(/Stop|\u202e/)
  }
  // Still exactly the one unknown row and one IPC send.
  expect(await ipcEvents()).toHaveLength(1)
  await expect(rows(window)).toHaveCount(1)
})

test('per-event size and display caps hold for maximal hostile input; columns stay literal', async () => {
  const { window, port, token } = await start()
  const big = (seed: string): string => `\u202e${seed}\u200b\u0007`.repeat(2_000)
  const body = JSON.stringify({
    hook_event_name: 'PreToolUse',
    session_id: big('S'),
    cwd: `/x/${big('<b>proj</b>')}`,
    agent_id: big('A'),
    agent_type: big('T'),
    permission_mode: big('M'),
    tool_name: 'Read',
    tool_use_id: big('U'),
    tool_input: { file_path: `/etc/${big('<img src=x onerror=alert(1)>')}` }
  })
  expect(body.length).toBeLessThan(256 * 1024)
  expect((await postEvent(port, token, body)).status).toBe(202)
  await expect.poll(async () => (await ipcEvents()).length).toBe(1)
  const payloads = await ipcEvents()
  assertClean(payloads)
  const event = payloads[0]![0]!
  expect((event['sessionId'] as string).length).toBeLessThanOrEqual(128)
  expect((event['project'] as string).length).toBeLessThanOrEqual(64)
  expect((event['agentType'] as string).length).toBeLessThanOrEqual(64)
  expect((event['target'] as string).length).toBeLessThanOrEqual(120)

  const top = rows(window).first()
  await expect(top.locator('.debug-log-name')).toHaveText('PreToolUse')
  await expect(top.locator('.debug-log-agent')).toHaveText(/^T{64}$/)
  // basename of the cwd: the last segment after `</b>`'s slash, stripped.
  expect(event['project']).toBe('b>')
  await expect(top.locator('.debug-log-project')).toHaveText('b>')
  await expect(top.locator('.debug-log-detail')).toHaveText(
    /^Read · <img src=x onerror=alert\(1\)>/
  )
  // Rendered as text, not markup.
  expect(await window.locator('.debug-log-row img, .debug-log-row b').count()).toBe(0)
})

test('US-001 carry-over: TCP refuses connection 33 while 32 are held, socket unaffected, then recovers', async () => {
  const { window, port, token, sock } = await start()
  for (let i = 0; i < 32; i++) {
    const socket = connect(port, '127.0.0.1')
    socket.on('error', () => {})
    held.push(socket)
    await new Promise<void>((done) => socket.once('connect', () => done()))
  }
  await new Promise((done) => setTimeout(done, 300))
  // Connection 33 is dropped with no HTTP response.
  await expect(postEvent(port, token, hookBody('Blocked'))).rejects.toThrow()
  // The hook transport (socket) is not capped and keeps working.
  expect(await curlSocketPost(sock, token, hookBody('ViaSocket'))).toBe(202)

  for (const socket of held.splice(0)) socket.destroy()
  await expect
    .poll(() =>
      postEvent(port, token, hookBody('Recovered')).then(
        (res) => res.status,
        () => 0
      )
    )
    .toBe(202)
  await expect(rows(window).locator('.debug-log-name')).toHaveText(['Recovered', 'ViaSocket'])
})

test('US-001 carry-over: the README curl example works as written (port/token path substituted)', async () => {
  const { window, port } = await start()
  const userDataDir = launched!.userDataDir
  const readme = readFileSync(join(projectRoot, 'README.md'), 'utf8')
  const block = /```sh\n(curl -s -X POST http:\/\/127\.0\.0\.1:47821\/events[\s\S]*?)\n# →/.exec(
    readme
  )
  expect(block, 'README curl example').not.toBeNull()
  // README documents the installed (release) app's token path; the test app's userData is a temp
  // dir, so swap exactly that path. If README drifts (path, header), the curl below fails.
  const releaseTokenPath = '$HOME/Library/Application Support/Pixel Office/token'
  expect(block![1], 'README curl reads the release token path').toContain(`"${releaseTokenPath}"`)
  const command = block![1]!
    .replace('127.0.0.1:47821', `127.0.0.1:${port}`)
    .replace(releaseTokenPath, join(userDataDir, 'token'))
  expect(command).not.toContain('Library/Application Support')
  const output = await new Promise<string>((resolve, reject) =>
    execFile('sh', ['-c', command], (error, stdout) => (error ? reject(error) : resolve(stdout)))
  )
  expect(output.trim()).toBe('{"accepted":true}')
  // The row shows the README body's event (hook_event_name SessionStart, cwd /tmp/demo).
  const top = rows(window).first()
  await expect(top.locator('.debug-log-name')).toHaveText('SessionStart')
  await expect(top.locator('.debug-log-project')).toHaveText('demo')

  // README note: Node's built-in fetch sends Sec-Fetch-Mode and gets 403 on TCP.
  const res = await fetch(`http://127.0.0.1:${port}/events`, {
    method: 'POST',
    headers: { 'X-Pixel-Office-Token': readToken(userDataDir) },
    body: hookBody('ViaFetch')
  })
  expect(res.status).toBe(403)
})

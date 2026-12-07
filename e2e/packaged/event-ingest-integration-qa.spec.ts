// QA integration probes for the event-ingest epic, run against the packaged app (dist/) with
// `npm run test:package`. They walk the epic's main journey across story boundaries in the
// shipped build:
//   US-004 Install via the Hooks panel (preview → Confirm) on an isolated settings file
//   → US-003 the command written to that file, run with `/bin/sh -c` and a real-session fixture
//     body (US-008) on stdin → US-001 Unix socket → US-002 schema → US-005 reducer →
//     US-006 Sessions panel / Debug log and US-007 ingest counters, which must all agree
//   → zero impact: app hung (SIGSTOP) and closed → US-004 Uninstall restores the file bytes.
// Plus the cross-story regression US-007 (hook command text changed) × US-004 ("outdated"
// detection): the exact pre-US-007 command must show as outdated and be replaced in place.
// Every launch uses a temp userData dir, a free port and an isolated settings file with the
// real-settings guard on (appEnv); the real ~/.claude/settings.json is never read or written.
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, expect, test, type Browser, type Page } from '@playwright/test'
import { buildHookCommand } from '../../src/main/hooks/command'
import { parseEventBody } from '../../src/main/ingest/parse'
import { toIngestEvent } from '../../src/main/ingest/schema'
import { initialState, reduce } from '../../src/main/state/reducer'
import { sessionRows } from '../../src/renderer/ui/sessionsModel'
import type { OfficeState } from '../../src/shared/types'
import {
  appEnv,
  freePort,
  localFetch,
  makeUserDataDir,
  openDrawer,
  projectRoot,
  settingsPathOf,
  socketPathOf
} from '../helpers'

const PRODUCT_NAME = 'Pixel Office'
const SEQUENCES = join(projectRoot, 'tests', 'fixtures', 'sequences')
const REAL_SEQUENCES = [
  'real-parallel-subagents',
  'real-approval-approved',
  'real-approval-denied',
  'real-approval-denied-then-prompt'
] as const
const ALL_EVENTS = [
  'SessionStart',
  'SessionEnd',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'SubagentStart',
  'SubagentStop',
  'Notification',
  'Stop'
]

/** A realistic user settings file: other keys, the user's own hooks on events we also use. */
const USER_SETTINGS =
  JSON.stringify(
    {
      model: 'opus',
      permissions: { allow: ['Bash(npm test:*)'], deny: [] },
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo user-pre >/dev/null' }] }
        ],
        Stop: [
          { hooks: [{ type: 'command', command: 'afplay /System/Library/Sounds/Glass.aiff' }] }
        ]
      },
      statusLine: { type: 'command', command: '~/bin/status.sh' },
      feedbackSurveyState: { lastShownTime: 1764806400000 }
    },
    null,
    2
  ) + '\n'

function findPackagedApp(): string {
  const dist = join(projectRoot, 'dist')
  const candidates = existsSync(dist)
    ? readdirSync(dist)
        .filter((name) => name.startsWith('mac'))
        .map((name) => join(dist, name, `${PRODUCT_NAME}.app`))
        .filter((path) => existsSync(path))
    : []
  if (candidates.length === 0) throw new Error('no packaged app in dist/ — run `npm run package`')
  return candidates[0]!
}

const executable = join(findPackagedApp(), 'Contents', 'MacOS', PRODUCT_NAME)

interface Running {
  child: ChildProcess
  port: number
  cdpPort: number
  userDataDir: string
  output: () => string
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
}

const running: Running[] = []
const browsers: Browser[] = []

async function launch(userDataDir: string): Promise<Running> {
  const port = await freePort()
  const cdpPort = await freePort()
  const child = spawn(executable, [`--remote-debugging-port=${cdpPort}`], {
    env: appEnv(userDataDir, port),
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let output = ''
  const collect = (chunk: Buffer): void => {
    output += chunk.toString()
  }
  child.stdout?.on('data', collect)
  child.stderr?.on('data', collect)
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) =>
    child.once('exit', (code, signal) => done({ code, signal }))
  )
  const app: Running = { child, port, cdpPort, userDataDir, output: () => output, exited }
  running.push(app)
  const deadline = Date.now() + 20_000
  for (;;) {
    if (child.exitCode !== null) throw new Error(`app exited early: ${output}`)
    try {
      if ((await localFetch(`http://127.0.0.1:${port}/health`)).status === 200) break
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) throw new Error('health never became 200')
    await new Promise((done) => setTimeout(done, 50))
  }
  return app
}

async function appPage(app: Running): Promise<Page> {
  const deadline = Date.now() + 15_000
  let browser: Browser
  for (;;) {
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${app.cdpPort}`)
      browsers.push(browser)
      break
    } catch (error) {
      if (Date.now() > deadline) throw error
      await new Promise((done) => setTimeout(done, 200))
    }
  }
  await expect
    .poll(() => browser.contexts().flatMap((c) => c.pages()).length, { timeout: 15_000 })
    .toBeGreaterThan(0)
  const page = browser.contexts().flatMap((c) => c.pages())[0]!
  // The panels live in the drawer (office-renderer US-001).
  await openDrawer(page)
  await expect(page.getByTestId('hooks-status')).not.toHaveText('checking…')
  return page
}

async function stop(app: Running): Promise<void> {
  if (app.child.exitCode === null && app.child.signalCode === null) {
    app.child.kill('SIGCONT')
    app.child.kill('SIGTERM')
    const timer = setTimeout(() => app.child.kill('SIGKILL'), 5_000)
    await app.exited
    clearTimeout(timer)
  }
}

test.afterEach(async () => {
  for (const browser of browsers.splice(0)) await browser.close().catch(() => undefined)
  const dirs = new Set<string>()
  for (const app of running.splice(0)) {
    await stop(app)
    dirs.add(app.userDataDir)
  }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

interface HookRun {
  code: number | null
  stdout: string
  stderr: string
  ms: number
}

/** Runs the installed hook command exactly as Claude Code does: `/bin/sh -c`, event on stdin. */
function runHook(command: string, body: string): Promise<HookRun> {
  return new Promise((resolve, reject) => {
    const started = performance.now()
    const child = spawn('/bin/sh', ['-c', command], { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()))
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()))
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout, stderr, ms: performance.now() - started }))
    child.stdin.end(body)
  })
}

async function clickHooks(
  page: Page,
  action: 'Install hooks' | 'Uninstall hooks'
): Promise<string> {
  await page.getByRole('button', { name: action, exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  const text = (await dialog.textContent()) ?? ''
  await dialog.getByRole('button', { name: 'Confirm' }).click()
  await expect(dialog).toHaveCount(0)
  return text
}

/** Our handlers in a settings object, per event. */
function ourHandlers(settings: Record<string, unknown>): Map<string, Record<string, unknown>[]> {
  const found = new Map<string, Record<string, unknown>[]>()
  const hooks = (settings['hooks'] ?? {}) as Record<string, { hooks: Record<string, unknown>[] }[]>
  for (const [event, groups] of Object.entries(hooks)) {
    for (const group of groups) {
      for (const handler of group.hooks) {
        if (String(handler['command']).endsWith('# pixel-office-hook v1')) {
          found.set(event, [...(found.get(event) ?? []), handler])
        }
      }
    }
  }
  return found
}

type Step = { at: number; event: Record<string, unknown> } | { tick: true } | { checkpoint: string }

function loadSteps(name: string): Step[] {
  const parsed = parseEventBody(readFileSync(join(SEQUENCES, `${name}.json`), 'utf8'))
  if (!parsed.ok) throw new Error(`sequence ${name}: ${parsed.error}`)
  return parsed.value['steps'] as Step[]
}

/**
 * The state with every timestamp replaced by a marker, so the app (real clock) and the pure
 * reducer (synthetic clock) can be compared structurally.
 */
function shape(state: OfficeState): unknown {
  return JSON.parse(
    JSON.stringify(state, (key, value: unknown) =>
      ['since', 'startedAt', 'lastEventAt', 'updatedAt', 'done', 'waitingSince'].includes(key)
        ? 't'
        : value
    )
  ) as unknown
}

async function appState(page: Page): Promise<OfficeState> {
  return page.evaluate(() =>
    (
      window as unknown as { pixelOffice: { getState: () => Promise<OfficeState> } }
    ).pixelOffice.getState()
  )
}

/** The Sessions panel as text rows (project | status | agents "type: activity [badge]"). */
async function panelRows(page: Page): Promise<string[]> {
  return page.locator('.sessions-list > li.session').evaluateAll((items) =>
    items.map((item) => {
      const head = [
        item.querySelector('.session-project')?.textContent,
        item.querySelector('.session-status')?.textContent
      ].join(' | ')
      const agents = Array.from(item.querySelectorAll('.session-agents > li')).map((agent) =>
        [
          agent.querySelector('.agent-type')?.textContent,
          agent.querySelector('.agent-activity')?.textContent,
          agent.querySelector('.agent-badge')?.textContent ?? ''
        ].join(' ')
      )
      return [head, ...agents].join(' / ').trim()
    })
  )
}

function modelRows(state: OfficeState): string[] {
  return sessionRows(state, Date.now()).map((row) =>
    [
      `${row.project} | ${row.statusLabel}`,
      ...row.agents.map((agent) => `${agent.type} ${agent.activity} ${agent.badge ?? ''}`)
    ]
      .join(' / ')
      .trim()
  )
}

function stats(page: Page, transport: 'socket' | 'tcp'): Promise<string> {
  return page.locator(`[data-transport="${transport}"]`).innerText()
}

test('journey: install in app → installed command × real-session fixtures → panel, log, counters agree; hung/closed zero impact; uninstall restores bytes', async () => {
  test.setTimeout(180_000)
  const userDataDir = makeUserDataDir()
  const settingsPath = settingsPathOf(userDataDir)
  writeFileSync(settingsPath, USER_SETTINGS, { mode: 0o640 })
  const app = await launch(userDataDir)
  const page = await appPage(app)
  const token = readFileSync(join(userDataDir, 'token'), 'utf8').trim()

  // ---- US-004: install from the Hooks panel (preview → Confirm) ----
  await expect(page.getByTestId('hooks-status')).toHaveText('Not installed')
  const preview = await clickHooks(page, 'Install hooks')
  expect(preview).not.toContain(token)
  for (const event of ALL_EVENTS) expect(preview).toContain(`add ${event}`)
  await expect(page.getByTestId('hooks-status')).toHaveText('Installed (current)')
  await expect(page.getByText(/Hooks installed\. Backup: /)).toBeVisible()

  const installedText = readFileSync(settingsPath, 'utf8')
  expect(installedText).not.toContain(token)
  expect(statSync(settingsPath).mode & 0o777).toBe(0o640)
  const installed = JSON.parse(installedText) as Record<string, unknown>
  // The user's other keys and hooks are kept exactly.
  const original = JSON.parse(USER_SETTINGS) as Record<string, unknown>
  for (const key of ['model', 'permissions', 'statusLine', 'feedbackSurveyState']) {
    expect(installed[key]).toEqual(original[key])
  }
  const hooks = installed['hooks'] as Record<string, unknown[]>
  expect(hooks['PreToolUse']![0]).toEqual(
    (original['hooks'] as Record<string, unknown[]>)['PreToolUse']![0]
  )
  expect(hooks['Stop']![0]).toEqual((original['hooks'] as Record<string, unknown[]>)['Stop']![0])
  const ours = ourHandlers(installed)
  expect([...ours.keys()].sort()).toEqual([...ALL_EVENTS].sort())
  const commands = new Set<string>()
  for (const handlers of ours.values()) {
    expect(handlers).toHaveLength(1)
    expect(handlers[0]).toMatchObject({ type: 'command', async: true })
    expect(handlers[0]).not.toHaveProperty('onFailure')
    commands.add(String(handlers[0]!['command']))
  }
  expect(commands.size).toBe(1)
  const command = [...commands][0]!
  expect(command).toContain(socketPathOf(userDataDir))
  // A backup of the pre-install bytes, owner-only.
  const backups = readdirSync(userDataDir).filter((name) =>
    name.startsWith('claude-settings.json.pixel-office-backup-')
  )
  expect(backups).toHaveLength(1)
  expect(readFileSync(join(userDataDir, backups[0]!), 'utf8')).toBe(USER_SETTINGS)
  expect(statSync(join(userDataDir, backups[0]!)).mode & 0o077).toBe(0)

  // ---- US-003 → US-001/002 → US-005/006/007: each real fixture through the installed command ----
  let posted = 0
  const hookTimes: number[] = []
  const latencies: number[] = []
  const names: string[] = []
  const bodies: string[] = []
  // One model across all sequences: the app keeps sessions that did not end.
  let model = initialState()
  let clock = 1_764_806_400_000
  for (const sequence of REAL_SEQUENCES) {
    for (const step of loadSteps(sequence)) {
      if ('tick' in step) continue // the app's own clock runs; ticks are covered by unit tests
      if ('checkpoint' in step) {
        // The app's state equals the pure reducer's for the same events (timestamps aside) ...
        await expect
          .poll(async () => shape(await appState(page)), {
            timeout: 1_000,
            message: `${sequence} @ ${step.checkpoint}: app state vs reducer`
          })
          .toEqual(shape(model))
        // ... and the panel shows exactly that state.
        await expect
          .poll(() => panelRows(page), {
            timeout: 1_000,
            message: `${sequence} @ ${step.checkpoint}: panel vs state`
          })
          .toEqual(modelRows(await appState(page)))
        continue
      }
      const body = JSON.stringify(step.event)
      bodies.push(body)
      const rowsBefore = posted
      const started = performance.now()
      const run = await runHook(command, body)
      expect(run, `${sequence}: ${String(step.event['hook_event_name'])}`).toMatchObject({
        code: 0,
        stdout: '',
        stderr: ''
      })
      hookTimes.push(run.ms)
      posted++
      names.push(String(step.event['hook_event_name']))
      await expect(page.locator('.debug-log-row')).toHaveCount(rowsBefore + 1, { timeout: 1_000 })
      latencies.push(performance.now() - started)
      const result = toIngestEvent(step.event, (clock += 10))
      if (!result.ok) throw new Error(`${sequence}: fixture event rejected: ${result.error}`)
      model = reduce(model, result.event, clock)
    }
  }

  // Debug log: every event, newest first, in the order the hooks ran.
  const logNames = await page.locator('.debug-log-row .debug-log-name').allTextContents()
  expect(logNames).toEqual([...names].reverse())
  // Counters: everything arrived over the socket, nothing rejected, nothing on TCP.
  await expect
    .poll(() => stats(page, 'socket'), { timeout: 2_000 })
    .toMatch(new RegExp(`^socket: ${posted} accepted · rejected none · last \\d+s ago$`))
  expect(await stats(page, 'tcp')).toBe('tcp: 0 accepted · rejected none · last never')

  // Privacy: no prompt, message, tool output, tool input description or transcript path past
  // ingest — not in the DOM, not in the state snapshot.
  const pageText = (await page.locator('body').innerText()) + (await page.content())
  const stateText = JSON.stringify(await appState(page))
  for (const secret of [
    'SECRET-',
    'transcript',
    '.jsonl',
    'Count lines in each TypeScript file',
    'claude-sonnet',
    token
  ]) {
    expect(pageText, secret).not.toContain(secret)
    expect(stateText, secret).not.toContain(secret)
  }

  // Latency: hook run → row on screen.
  const max = (values: number[]): number => Math.max(...values)
  const median = (values: number[]): number =>
    [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!
  console.log(
    `[qa] ${posted} events; hook run median ${median(hookTimes).toFixed(0)} ms max ${max(hookTimes).toFixed(0)} ms; ` +
      `hook start → Debug log row median ${median(latencies).toFixed(0)} ms max ${max(latencies).toFixed(0)} ms`
  )
  expect(max(latencies)).toBeLessThan(1_000)

  // ---- Approval wait unmissable: a live permission prompt is highlighted, sorted first, counted ----
  const waitBody = (name: string, extra: Record<string, unknown>): string =>
    JSON.stringify({
      session_id: 'qa-approval',
      cwd: '/Users/dev/qa-approval',
      hook_event_name: name,
      ...extra
    })
  for (const body of [
    waitBody('PreToolUse', {
      tool_name: 'Bash',
      tool_use_id: 'toolu_qa',
      tool_input: { command: 'rm -rf build' }
    }),
    waitBody('Notification', { notification_type: 'permission_prompt', message: 'SECRET-MESSAGE' })
  ]) {
    expect(await runHook(command, body)).toMatchObject({ code: 0, stdout: '', stderr: '' })
    posted++
  }
  const first = page.locator('.sessions-list > li.session').first()
  await expect(first).toHaveClass(/session-approval/, { timeout: 1_000 })
  await expect(first.locator('.session-project')).toHaveText('qa-approval')
  await expect(first.locator('.session-status')).toHaveText('waiting approval')
  await expect(first.locator('.agent-blocked .agent-badge')).toHaveText('needs approval')
  await expect(page.getByTestId('sessions-counts')).toContainText('1 needs approval')

  // ---- Zero impact, app hung: curl gives up after 1 s, silent, exit 0 ----
  app.child.kill('SIGSTOP')
  const hung = await runHook(command, waitBody('Stop', {}))
  app.child.kill('SIGCONT')
  expect(hung).toMatchObject({ code: 0, stdout: '', stderr: '' })
  expect(hung.ms).toBeGreaterThan(800)
  expect(hung.ms).toBeLessThan(1_300)
  console.log(`[qa] hung app: hook ${hung.ms.toFixed(0)} ms`)
  // The app recovers; the request queued while it was stopped may or may not be processed.
  const after = await runHook(command, waitBody('UserPromptSubmit', { prompt: 'SECRET-PROMPT' }))
  expect(after).toMatchObject({ code: 0, stdout: '', stderr: '' })
  await expect(first.locator('.session-status')).not.toHaveText('waiting approval', {
    timeout: 1_000
  })

  // ---- US-004: uninstall from the Hooks panel restores the file byte for byte ----
  const uninstallPreview = await clickHooks(page, 'Uninstall hooks')
  for (const event of ALL_EVENTS) expect(uninstallPreview).toContain(`remove ${event}`)
  await expect(page.getByTestId('hooks-status')).toHaveText('Not installed')
  expect(readFileSync(settingsPath, 'utf8')).toBe(USER_SETTINGS)
  expect(statSync(settingsPath).mode & 0o777).toBe(0o640)

  // Nor in the main process log (stdout/stderr).
  expect(app.output()).not.toContain('SECRET-')
  expect(app.output()).not.toContain(token)

  // ---- Zero impact, app closed: socket gone, command still silent, exit 0, fast ----
  app.child.kill('SIGTERM')
  expect(await app.exited).toEqual({ code: 0, signal: null })
  expect(existsSync(socketPathOf(userDataDir))).toBe(false)
  const closedTimes: number[] = []
  for (let i = 0; i < 5; i++) {
    const closed = await runHook(command, bodies[i]!)
    expect(closed).toMatchObject({ code: 0, stdout: '', stderr: '' })
    closedTimes.push(closed.ms)
  }
  console.log(`[qa] closed app: hook max ${max(closedTimes).toFixed(0)} ms`)
  expect(Math.min(...closedTimes)).toBeLessThan(100)
  expect(max(closedTimes)).toBeLessThan(300)
})

test('US-007 × US-004: the exact pre-US-007 hook command shows "Installed (outdated)" and Install replaces it in place', async () => {
  test.setTimeout(60_000)
  const userDataDir = makeUserDataDir()
  const settingsPath = settingsPathOf(userDataDir)
  const current = buildHookCommand({
    tokenPath: join(userDataDir, 'token'),
    socketPath: socketPathOf(userDataDir)
  })
  // The only text change of US-007 T1 (git diff 4c68d74..75d24ab -- src/main/hooks/command.ts).
  const fallback = '[ -e /dev/fd/0 ] || (exec 3<&0) 2>/dev/null || exit 0'
  expect(current).toContain(fallback)
  const previous = current.replace(fallback, '[ -e /dev/fd/0 ] || exit 0')
  const settings = JSON.parse(USER_SETTINGS) as { hooks: Record<string, unknown[]> }
  for (const event of ALL_EVENTS) {
    settings.hooks[event] = [
      ...(settings.hooks[event] ?? []),
      { hooks: [{ type: 'command', command: previous, async: true, timeout: 5 }] }
    ]
  }
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 })

  const app = await launch(userDataDir)
  const page = await appPage(app)
  await expect(page.getByTestId('hooks-status')).toHaveText('Installed (outdated)')
  // The token file was missing at startup while (outdated) hooks were installed, so the
  // one-time token notice is expected (US-007 AC1).
  await expect(page.getByTestId('hooks-token-notice')).toBeVisible()

  const preview = await clickHooks(page, 'Install hooks')
  for (const event of ALL_EVENTS) expect(preview).toContain(`replace ${event}`)
  await expect(page.getByTestId('hooks-status')).toHaveText('Installed (current)')
  const after = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
  const ours = ourHandlers(after)
  expect([...ours.keys()].sort()).toEqual([...ALL_EVENTS].sort())
  for (const handlers of ours.values()) {
    expect(handlers).toHaveLength(1)
    expect(handlers[0]!['command']).toBe(current)
  }
  // The user's own handlers on PreToolUse/Stop are untouched and still first.
  const hooks = after['hooks'] as Record<string, unknown[]>
  const original = JSON.parse(USER_SETTINGS) as { hooks: Record<string, unknown[]> }
  expect(hooks['PreToolUse']![0]).toEqual(original.hooks['PreToolUse']![0])
  expect(hooks['Stop']![0]).toEqual(original.hooks['Stop']![0])

  // The replaced command delivers.
  const run = await runHook(
    current,
    JSON.stringify({ session_id: 's-outdated', cwd: '/x/outdated-proj', hook_event_name: 'Stop' })
  )
  expect(run).toMatchObject({ code: 0, stdout: '', stderr: '' })
  await expect(page.locator('.debug-log-row').first()).toContainText('outdated-proj', {
    timeout: 1_000
  })

  // Uninstall leaves exactly the user's original settings.
  await clickHooks(page, 'Uninstall hooks')
  await expect(page.getByTestId('hooks-status')).toHaveText('Not installed')
  expect(readFileSync(settingsPath, 'utf8')).toBe(USER_SETTINGS)
})

// QA event-ingest US-006: independent checks of the Sessions panel and `pixel:state` in the built
// app, beyond e2e/sessions.spec.ts — several sessions/projects with parallel subagents and an
// approval scoped to one subagent (other agents' and sessions' events must not clear it), the
// orphaned-scope path (US-005 R3) live, a 500-event burst over the Unix socket (≤ 10 pushes/s,
// final state delivered, getState == last push), prototype-like ids and hostile strings as text,
// no `pixel:state` to an untrusted window, and panel usability with many sessions (40% cap).
import { mkdirSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import {
  hookEvent,
  launchApp,
  type LaunchedApp,
  listeningStatus,
  openDrawer,
  projectRoot,
  readToken,
  socketPathOf
} from './helpers'
import type { OfficeState, PixelOfficeApi } from '../src/shared/types'

let launched: LaunchedApp | undefined

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
})

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence')

interface Started {
  window: Page
  sock: string
  token: string
}

async function start(): Promise<Started> {
  launched = await launchApp()
  const window = await launched.app.firstWindow()
  const sock = socketPathOf(launched.userDataDir)
  await expect(window.getByRole('status')).toHaveText(listeningStatus(launched.port, sock))
  await openDrawer(window)
  return { window, sock, token: readToken(launched.userDataDir) }
}

/** POST over the Unix socket with node:http (fast enough for bursts; same endpoint as curl). */
function socketPost(sock: string, token: string, payload: unknown): Promise<number> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload)
    const req = request({
      socketPath: sock,
      path: '/events',
      method: 'POST',
      agent: false,
      headers: {
        'Content-Type': 'application/json',
        'X-Pixel-Office-Token': token,
        'Content-Length': Buffer.byteLength(body)
      }
    })
    req.on('response', (res) => {
      res.resume()
      res.on('end', () => resolve(res.statusCode ?? 0))
    })
    req.on('error', reject)
    req.end(body)
  })
}

/** A hook for session `sid` in project `project`. */
function hook(
  sid: string,
  project: string,
  name: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return hookEvent(name, { session_id: sid, cwd: `/tmp/qa/${project}`, ...extra })
}

function sessionRow(panel: Locator, sid: string): Locator {
  return panel.locator(`.session[data-session-id="${sid}"]`)
}

function agentRow(session: Locator, type: string): Locator {
  return session
    .locator('.agent')
    .filter({ has: session.page().locator(`.agent-type`, { hasText: new RegExp(`^${type}$`) }) })
}

test('QA: several sessions, parallel subagents, approval scoped to one subagent; others do not clear it; ≤ 1 s per step @perf', async () => {
  const { window, sock, token } = await start()
  const panel = window.getByRole('region', { name: 'Sessions' })
  const s1 = sessionRow(panel, 'qa-s1')
  const s2 = sessionRow(panel, 'qa-s2')
  const s3 = sessionRow(panel, 'qa-s3')
  const timings: number[] = []

  async function step(
    payload: Record<string, unknown>,
    check: (timeout: number) => Promise<void>
  ): Promise<void> {
    const postedAt = Date.now()
    expect(await socketPost(sock, token, payload)).toBe(202)
    await check(Math.max(1, 1_000 - (Date.now() - postedAt)))
    timings.push(Date.now() - postedAt)
  }
  const A = { agent_id: 'qa-A', agent_type: 'Explore' }
  const B = { agent_id: 'qa-B', agent_type: 'code-reviewer' }

  // Three sessions in three projects.
  await step(hook('qa-s1', 'alpha', 'UserPromptSubmit'), async (t) => {
    await expect(s1.locator('.session-status')).toHaveText('working', { timeout: t })
  })
  await step(hook('qa-s2', 'beta', 'UserPromptSubmit'), async (t) => {
    await expect(s2.locator('.session-project')).toHaveText('beta', { timeout: t })
  })
  await step(hook('qa-s3', 'gamma', 'Stop'), async (t) => {
    await expect(s3.locator('.session-status')).toHaveText('idle', { timeout: t })
  })
  await step(
    hook('qa-s2', 'beta', 'Notification', { notification_type: 'idle_prompt' }),
    async (t) => {
      await expect(s2.locator('.session-status')).toHaveText('waiting input', { timeout: t })
    }
  )
  await expect(s1.locator('.session-project')).toHaveText('alpha')

  // qa-s1: main spawns two parallel subagents, each with a tool call.
  await step(
    hook('qa-s1', 'alpha', 'PreToolUse', { tool_name: 'Task', tool_use_id: 'm-task' }),
    async (t) => {
      await expect(s1.locator('.agent-main .agent-activity')).toHaveText('Task', { timeout: t })
    }
  )
  await step(hook('qa-s1', 'alpha', 'SubagentStart', A), async (t) => {
    await expect(s1.locator('.agent')).toHaveCount(2, { timeout: t })
  })
  await step(hook('qa-s1', 'alpha', 'SubagentStart', B), async (t) => {
    await expect(s1.locator('.agent')).toHaveCount(3, { timeout: t })
  })
  await step(
    hook('qa-s1', 'alpha', 'PreToolUse', {
      ...A,
      tool_name: 'Bash',
      tool_use_id: 'a1',
      tool_input: { command: 'rm -rf build' }
    }),
    async (t) => {
      await expect(agentRow(s1, 'Explore').locator('.agent-activity')).toHaveText(/^Bash/, {
        timeout: t
      })
    }
  )
  await step(
    hook('qa-s1', 'alpha', 'PreToolUse', {
      ...B,
      tool_name: 'Read',
      tool_use_id: 'b1',
      tool_input: { file_path: '/x/one.ts' }
    }),
    async (t) => {
      await expect(agentRow(s1, 'code-reviewer').locator('.agent-activity')).toHaveText(
        'Read · one.ts',
        { timeout: t }
      )
    }
  )

  // A asks for approval (agent_id path).
  await step(
    hook('qa-s1', 'alpha', 'Notification', {
      ...A,
      notification_type: 'permission_prompt',
      message: 'Allow Bash?'
    }),
    async (t) => {
      await expect(s1.locator('.session-status')).toHaveText('waiting approval', { timeout: t })
    }
  )
  const assertOnlyABlocked = async (): Promise<void> => {
    await expect(s1).toHaveClass(/\bsession-approval\b/)
    await expect(s1.locator('.agent-blocked')).toHaveCount(1)
    await expect(agentRow(s1, 'Explore')).toHaveClass(/\bagent-blocked\b/)
    await expect(agentRow(s1, 'Explore').locator('.agent-badge')).toHaveText('needs approval')
    await expect(panel.locator('.session-approval')).toHaveCount(1)
    await expect(s2.locator('.session-status')).toHaveText('waiting input')
    await expect(s3.locator('.session-status')).toHaveText('idle')
  }
  await assertOnlyABlocked()

  await window.locator('.sessions-panel').screenshot({
    path: join(EVIDENCE_DIR, '2026-12-04-event-ingest-US-006-sessions-panel-approval.png')
  })

  // Other agents' and other sessions' events must not clear it.
  const noise: Record<string, unknown>[] = [
    hook('qa-s1', 'alpha', 'PostToolUse', { ...B, tool_name: 'Read', tool_use_id: 'b1' }),
    hook('qa-s1', 'alpha', 'PreToolUse', {
      ...B,
      tool_name: 'Grep',
      tool_use_id: 'b2',
      tool_input: { pattern: 'x', path: '/src' }
    }),
    hook('qa-s1', 'alpha', 'PostToolUseFailure', { ...B, tool_name: 'Grep', tool_use_id: 'b2' }),
    // B tries to end A's call id (collision) — not A's call.
    hook('qa-s1', 'alpha', 'PostToolUse', { ...B, tool_name: 'Bash', tool_use_id: 'a1' }),
    hook('qa-s1', 'alpha', 'PreToolUse', {
      tool_name: 'Read',
      tool_use_id: 'm2',
      tool_input: { file_path: '/m.ts' }
    }),
    hook('qa-s1', 'alpha', 'PostToolUse', { tool_name: 'Read', tool_use_id: 'm2' }),
    hook('qa-s1', 'alpha', 'SubagentStop', B),
    hook('qa-s2', 'beta', 'UserPromptSubmit'),
    hook('qa-s2', 'beta', 'Stop'),
    hook('qa-s3', 'gamma', 'SessionEnd', { reason: 'exit' })
  ]
  for (const payload of noise) expect(await socketPost(sock, token, payload)).toBe(202)
  await expect(s3).toHaveCount(0)
  await expect(s2.locator('.session-status')).toHaveText('idle')
  await expect(agentRow(s1, 'code-reviewer').locator('.agent-activity')).toHaveText('done')
  await expect(s1.locator('.session-status')).toHaveText('waiting approval')
  await expect(s1).toHaveClass(/\bsession-approval\b/)
  await expect(s1.locator('.agent-blocked')).toHaveCount(1)
  await expect(agentRow(s1, 'Explore')).toHaveClass(/\bagent-blocked\b/)

  // A's own call ends (approved) → cleared within 1 s.
  await step(
    hook('qa-s1', 'alpha', 'PostToolUse', { ...A, tool_name: 'Bash', tool_use_id: 'a1' }),
    async (t) => {
      await expect(s1.locator('.session-status')).toHaveText('working', { timeout: t })
      await expect(s1).not.toHaveClass(/\bsession-approval\b/)
      await expect(panel.locator('.agent-blocked')).toHaveCount(0)
    }
  )

  // Fallback path (no agent_id): every open call is scoped; main's Task spawner is excluded.
  await step(
    hook('qa-s1', 'alpha', 'PreToolUse', {
      ...A,
      tool_name: 'Edit',
      tool_use_id: 'a2',
      tool_input: { file_path: '/x/e.ts' }
    }),
    async (t) => {
      await expect(agentRow(s1, 'Explore').locator('.agent-activity')).toHaveText('Edit · e.ts', {
        timeout: t
      })
    }
  )
  await step(
    hook('qa-s1', 'alpha', 'Notification', { notification_type: 'permission_prompt' }),
    async (t) => {
      await expect(s1.locator('.session-status')).toHaveText('waiting approval', { timeout: t })
      await expect(s1.locator('.agent-blocked')).toHaveCount(1)
      await expect(agentRow(s1, 'Explore')).toHaveClass(/\bagent-blocked\b/)
      await expect(s1.locator('.agent-main')).not.toHaveClass(/\bagent-blocked\b/)
    }
  )
  // UserPromptSubmit clears it.
  await step(hook('qa-s1', 'alpha', 'UserPromptSubmit'), async (t) => {
    await expect(s1.locator('.session-status')).toHaveText('working', { timeout: t })
    await expect(panel.locator('.agent-blocked')).toHaveCount(0)
  })

  expect(Math.max(...timings)).toBeLessThan(1_000)
  console.log(
    `QA US-006 step latencies (ms, POST→asserted): max ${Math.max(...timings)}, n ${timings.length}`
  )
})

test('QA: orphaned approval (prompt from a finished subagent, removed by tick) stays on main until Stop', async () => {
  const { window, sock, token } = await start()
  const panel = window.getByRole('region', { name: 'Sessions' })
  const s = sessionRow(panel, 'qa-orph')
  const post = async (name: string, extra: Record<string, unknown> = {}): Promise<void> => {
    expect(await socketPost(sock, token, hook('qa-orph', 'orph', name, extra))).toBe(202)
  }
  const A = { agent_id: 'qa-A', agent_type: 'Explore' }
  await post('SubagentStart', A)
  await post('SubagentStop', A)
  await post('Notification', { ...A, notification_type: 'permission_prompt' })
  await expect(s.locator('.session-status')).toHaveText('waiting approval')
  await expect(s.locator('.agent-blocked .agent-type')).toHaveText('Explore')
  // US-007 M3: while the named agent exists it carries the plain badge.
  await expect(s.locator('.agent-blocked .agent-badge')).toHaveText('needs approval')
  await expect(s.locator('.agent-badge-orphaned')).toHaveCount(0)
  // Done grace 5 s + tick ≤ 1 s: A is removed; the wait stays, shown on main.
  await expect(s.locator('.agent')).toHaveCount(1, { timeout: 8_000 })
  await expect(s.locator('.session-status')).toHaveText('waiting approval')
  await expect(s.locator('.agent-main')).toHaveClass(/\bagent-blocked\b/)
  const orphaned = await window.evaluate(async () => {
    const api = (globalThis as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    return (await api.getState()).sessions['qa-orph']?.approval
  })
  expect(orphaned).toEqual({ agentIds: ['main'], tools: [], orphaned: true })
  // US-007 M3: main is labelled as carrying an orphaned wait, not as the blocked agent.
  await expect(s.locator('.agent-main .agent-badge')).toHaveText('approval pending (agent gone)')
  await expect(s.locator('.agent-main .agent-badge')).toHaveClass(/\bagent-badge-orphaned\b/)
  // Main's tool events and another subagent's events do not end it.
  await post('PreToolUse', {
    tool_name: 'Read',
    tool_use_id: 'm1',
    tool_input: { file_path: '/a.ts' }
  })
  await post('PostToolUse', { tool_name: 'Read', tool_use_id: 'm1' })
  await post('SubagentStart', { agent_id: 'qa-C', agent_type: 'Plan' })
  await post('SubagentStop', { agent_id: 'qa-C' })
  await expect(s.locator('.agent')).toHaveCount(2)
  await expect(s.locator('.session-status')).toHaveText('waiting approval')
  await expect(s.locator('.agent-main')).toHaveClass(/\bagent-blocked\b/)
  await post('Stop')
  await expect(s.locator('.session-status')).toHaveText('idle')
  await expect(panel.locator('.agent-blocked')).toHaveCount(0)
  await expect(panel.locator('.agent-badge')).toHaveCount(0)
})

test('QA: 500-event burst over the socket — pixel:state ≤ 10/s, final state arrives, getState == last push @perf', async () => {
  const { window, sock, token } = await start()
  await launched!.app.evaluate(({ BrowserWindow }) => {
    const g = globalThis as unknown as { __qaPushes: { at: number; json: string }[] }
    g.__qaPushes = []
    for (const win of BrowserWindow.getAllWindows()) {
      const contents = win.webContents
      const original = contents.send.bind(contents)
      contents.send = (channel: string, ...args: unknown[]) => {
        if (channel === 'pixel:state')
          g.__qaPushes.push({ at: performance.now(), json: JSON.stringify(args[0]) })
        original(channel, ...args)
      }
    }
  })

  const N = 500
  const payloads: Record<string, unknown>[] = []
  for (let i = 0; i < N - 1; i++) {
    // Pre/Post pairs per session (sent concurrently within a wave, so their order may vary).
    const k = Math.floor(i / 2) % 5
    payloads.push(
      hook(`burst-${k}`, `proj-${k}`, i % 2 === 0 ? 'PreToolUse' : 'PostToolUse', {
        tool_name: 'Read',
        tool_use_id: `t${i - (i % 2)}`,
        tool_input: { file_path: `/tmp/f${i}.ts` }
      })
    )
  }
  // The very last event changes something visible.
  payloads.push(
    hook('burst-final', 'final-proj', 'PreToolUse', {
      tool_name: 'Bash',
      tool_use_id: 'z',
      tool_input: { command: 'echo last' }
    })
  )

  const t0 = Date.now()
  // ~1 s: 10 waves of 50 concurrent posts, 100 ms apart; the final event last.
  for (let w = 0; w < 10; w++) {
    const wave = payloads.slice(w * 50, w === 9 ? N - 1 : (w + 1) * 50)
    const codes = await Promise.all(wave.map((p) => socketPost(sock, token, p)))
    expect(codes.every((c) => c === 202)).toBe(true)
    const wait = t0 + (w + 1) * 100 - Date.now()
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))
  }
  expect(await socketPost(sock, token, payloads[N - 1]!)).toBe(202)
  const sentIn = Date.now() - t0

  const panel = window.getByRole('region', { name: 'Sessions' })
  const final = sessionRow(panel, 'burst-final')
  await expect(final.locator('.agent-main .agent-activity')).toHaveText(/^Bash · echo/, {
    timeout: 1_000
  })
  await expect(panel.locator('.session')).toHaveCount(6)
  // Let any trailing push land.
  await window.waitForTimeout(400)

  const pushes = await launched!.app.evaluate(
    () => (globalThis as unknown as { __qaPushes: { at: number; json: string }[] }).__qaPushes
  )
  let minGap = Infinity
  for (let i = 1; i < pushes.length; i++)
    minGap = Math.min(minGap, pushes[i]!.at - pushes[i - 1]!.at)
  // Max pushes in any 1 s window [t, t + 1000).
  let maxPerSecond = 0
  for (let i = 0; i < pushes.length; i++) {
    let j = i
    while (j < pushes.length && pushes[j]!.at - pushes[i]!.at < 1_000) j++
    maxPerSecond = Math.max(maxPerSecond, j - i)
  }
  console.log(
    `QA US-006 burst: ${N} events sent in ${sentIn} ms; ${pushes.length} pushes; min gap ${minGap.toFixed(1)} ms; max per 1 s window ${maxPerSecond}`
  )
  expect(sentIn).toBeLessThan(2_500)
  expect(maxPerSecond).toBeLessThanOrEqual(10)
  expect(minGap).toBeGreaterThanOrEqual(95)

  const last = JSON.parse(pushes.at(-1)!.json) as OfficeState
  expect(last.sessions['burst-final']?.agents['main']?.activities?.[0]?.tool).toBe('Bash')
  const fromPage = await window.evaluate(async () =>
    JSON.stringify(
      await (globalThis as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice.getState()
    )
  )
  expect(JSON.parse(fromPage)).toEqual(last)
  // Every session of the burst is in the final push; the final event is the newest.
  expect(Object.keys(last.sessions).sort()).toEqual([
    'burst-0',
    'burst-1',
    'burst-2',
    'burst-3',
    'burst-4',
    'burst-final'
  ])
  expect(last.updatedAt).toBe(last.sessions['burst-final']!.lastEventAt)
})

test('QA: prototype-like ids and hostile strings render as text; snapshots stay plain', async () => {
  const { window, sock, token } = await start()
  const xss = '<img src=x onerror="window.__qaXss=1">'
  const posts: Record<string, unknown>[] = [
    hook('__proto__', 'proto-proj', 'SubagentStart', {
      agent_id: 'constructor',
      agent_type: 'toString'
    }),
    hook('constructor', `<script>window.__qaXss=2</script>`, 'PreToolUse', {
      tool_name: '<b>Bash</b>',
      tool_use_id: '__proto__',
      tool_input: { command: `echo ${xss}` }
    }),
    hook('hasOwnProperty', 'h', 'SubagentStart', { agent_id: '__proto__', agent_type: xss }),
    hook('hasOwnProperty', 'h', 'PreToolUse', {
      agent_id: '__proto__',
      tool_name: 'Read',
      tool_use_id: 'r',
      tool_input: { file_path: `/tmp/${xss}` }
    }),
    hook('hasOwnProperty', 'h', 'Notification', {
      agent_id: '__proto__',
      notification_type: 'permission_prompt'
    })
  ]
  for (const p of posts) expect(await socketPost(sock, token, p)).toBe(202)
  const panel = window.getByRole('region', { name: 'Sessions' })
  await expect(panel.locator('.session')).toHaveCount(3)
  await expect(sessionRow(panel, '__proto__').locator('.agent-sub .agent-type')).toHaveText(
    'toString'
  )
  await expect(
    sessionRow(panel, 'hasOwnProperty').locator('.agent-blocked .agent-type')
  ).toHaveText(xss)
  await expect(sessionRow(panel, 'hasOwnProperty').locator('.session-status')).toHaveText(
    'waiting approval'
  )
  const result = await window.evaluate(async () => {
    const api = (globalThis as unknown as { pixelOffice: PixelOfficeApi }).pixelOffice
    const state = await api.getState()
    const plain = (value: unknown): boolean =>
      value === null ||
      typeof value !== 'object' ||
      ((Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype) &&
        Object.keys(value).every((key) => plain((value as Record<string, unknown>)[key])))
    return {
      plain: plain(state),
      ids: Object.keys(state.sessions).sort(),
      protoAgents: Object.keys(state.sessions['__proto__']!.agents).sort(),
      hopAgents: Object.keys(state.sessions['hasOwnProperty']!.agents).sort(),
      objectProtoClean:
        Object.keys(Object.prototype).length === 0 &&
        ({} as Record<string, unknown>)['agents'] === undefined,
      elements: document.querySelectorAll(
        '.sessions-panel script, .sessions-panel img, .sessions-panel b'
      ).length,
      ran: (window as unknown as Record<string, unknown>)['__qaXss'] !== undefined,
      text: document.querySelector('.sessions-panel')!.textContent
    }
  })
  expect(result.plain).toBe(true)
  expect(result.ids).toEqual(['__proto__', 'constructor', 'hasOwnProperty'])
  expect(result.protoAgents).toEqual(['constructor', 'main'])
  expect(result.hopAgents).toEqual(['__proto__', 'main'])
  expect(result.objectProtoClean).toBe(true)
  expect(result.elements).toBe(0)
  expect(result.ran).toBe(false)
  expect(result.text).toContain('<b>Bash</b>')
})

test('QA: pixel:state is never sent to an untrusted window', async () => {
  const { window, sock, token } = await start()
  const before = await launched!.app.evaluate(async ({ BrowserWindow }) => {
    const g = globalThis as unknown as { __qaUntrusted: string[]; __qaWin: unknown }
    g.__qaUntrusted = []
    const win = new BrowserWindow({ show: false })
    g.__qaWin = win
    await win.loadURL('data:text/html,<p>untrusted</p>')
    const original = win.webContents.send.bind(win.webContents)
    win.webContents.send = (channel: string, ...args: unknown[]) => {
      g.__qaUntrusted.push(channel)
      original(channel, ...args)
    }
    return BrowserWindow.getAllWindows().length
  })
  expect(before).toBe(2)
  for (const name of ['UserPromptSubmit', 'Stop']) {
    expect(await socketPost(sock, token, hook('qa-u', 'u', name))).toBe(202)
  }
  await expect(
    sessionRow(window.getByRole('region', { name: 'Sessions' }), 'qa-u').locator('.session-status')
  ).toHaveText('idle')
  await window.waitForTimeout(300)
  const sent = await launched!.app.evaluate(() => {
    const g = globalThis as unknown as { __qaUntrusted: string[]; __qaWin: { destroy: () => void } }
    g.__qaWin.destroy()
    return g.__qaUntrusted
  })
  expect(sent).not.toContain('pixel:state')
  expect(sent).not.toContain('pixel:event')
})

test('QA: many sessions — panel capped at 40% of the window, scrolls, debug log still usable', async () => {
  const { window, sock, token } = await start()
  // 70 sessions (cap 64), some with subagents.
  const payloads: Record<string, unknown>[] = []
  for (let i = 0; i < 70; i++) {
    payloads.push(hook(`many-${String(i).padStart(2, '0')}`, `project-${i}`, 'UserPromptSubmit'))
    if (i % 10 === 0)
      payloads.push(
        hook(`many-${String(i).padStart(2, '0')}`, `project-${i}`, 'SubagentStart', {
          agent_id: `sa-${i}`,
          agent_type: 'Explore'
        })
      )
  }
  for (let i = 0; i < payloads.length; i += 20) {
    const codes = await Promise.all(
      payloads.slice(i, i + 20).map((p) => socketPost(sock, token, p))
    )
    expect(codes.every((c) => c === 202)).toBe(true)
  }
  const panel = window.getByRole('region', { name: 'Sessions' })
  await expect(panel.locator('.session')).toHaveCount(64)
  const box = await window.evaluate(() => {
    const el = document.querySelector('.sessions-panel') as HTMLElement
    const log = document.querySelector('.debug-log') as HTMLElement
    return {
      panelH: el.getBoundingClientRect().height,
      winH: globalThis.innerHeight,
      scrollable: el.scrollHeight > el.clientHeight,
      logTop: log.getBoundingClientRect().top,
      logH: log.getBoundingClientRect().height
    }
  })
  console.log(
    `QA US-006 many sessions: panel ${box.panelH}px of ${box.winH}px; log top ${box.logTop}, height ${box.logH}`
  )
  expect(box.panelH).toBeLessThanOrEqual(box.winH * 0.4 + 1)
  expect(box.scrollable).toBe(true)
  expect(box.logTop).toBeLessThan(box.winH)
  await expect(window.getByRole('button', { name: 'Hide' })).toBeVisible()
  // Scrolling reaches the last session.
  const lastRow = panel.locator('.session').last()
  await lastRow.scrollIntoViewIfNeeded()
  await expect(lastRow).toBeInViewport()
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await window.screenshot({
    path: join(EVIDENCE_DIR, '2026-12-04-event-ingest-US-006-many-sessions.png')
  })
})

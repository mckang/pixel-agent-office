// office-renderer US-002: sessions and subagents as seated characters. Real hook events are
// injected over the Unix socket (curl, like the hooks) and TCP into the built app (isolated
// userData); the office's scene summary and canvas pixels are checked.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { PALETTES } from '../src/renderer/engine/palette'
import type { SceneSummary } from '../src/renderer/engine/scene'
import {
  curlSocketPost,
  launchApp,
  listeningStatus,
  postEvent,
  projectRoot,
  readToken,
  socketPathOf,
  waitSettled,
  type LaunchedApp,
  NO_BREAKS
} from './helpers'

const EVIDENCE_DIR = join(projectRoot, '.10x', 'evidence', 'office-renderer')

let launched: LaunchedApp | undefined
let token = ''

test.afterEach(async () => {
  await launched?.dispose()
  launched = undefined
})

async function start(): Promise<Page> {
  // Idle characters stay seated (no US-003 breaks): this spec asserts seats and stillness.
  launched = await launchApp({ prefs: NO_BREAKS })
  const window = await launched.app.firstWindow()
  await expect(window.getByRole('status')).toHaveText(
    listeningStatus(launched.port, socketPathOf(launched.userDataDir))
  )
  token = readToken(launched.userDataDir)
  await expect(canvas(window)).toHaveAttribute('data-loop', 'idle')
  return window
}

const canvas = (window: Page): Locator => window.getByTestId('office-canvas')

interface SessionSpec {
  id: string
  project: string
  subagents: number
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

function event(
  name: string,
  spec: { id: string; project: string },
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    hook_event_name: name,
    session_id: spec.id,
    cwd: `/Users/dev/work/${spec.project}`,
    ...extra
  }
}

async function startSession(spec: SessionSpec): Promise<void> {
  await send(event('SessionStart', spec))
  for (let i = 1; i <= spec.subagents; i++) {
    await send(
      event('SubagentStart', spec, { agent_id: `${spec.id}-agent-${i}`, agent_type: 'helper' })
    )
  }
}

function scene(window: Page): Promise<SceneSummary> {
  return window.evaluate(() => {
    const el = document.querySelector('[data-testid="office-canvas"]') as HTMLCanvasElement & {
      pixelOfficeScene: SceneSummary
    }
    return el.pixelOfficeScene
  })
}

/** Offset of a shirt pixel inside a character frame, relative to the character's tile. */
const SHIRT_PIXEL: Record<string, [number, number]> = {
  sitDown: [5, 10],
  sitUp: [4, 1],
  standDown: [5, 6]
}

/** World-canvas colour (#rrggbb) of each character's shirt pixel. */
function shirtColours(window: Page, summary: SceneSummary): Promise<string[]> {
  return window.evaluate(
    ({ summary, offsets }) => {
      const world = document.querySelector<HTMLCanvasElement>('[data-testid="office-canvas"]')!
      const ctx = world.getContext('2d')!
      const s = Number(world.dataset['scale'])
      return summary.characters.map((c) => {
        const [ox, oy] = offsets[c.pose]
        const p = ctx.getImageData((c.x + ox) * s, (c.y + oy) * s, 1, 1).data
        return `#${[p[0], p[1], p[2]].map((v) => v.toString(16).padStart(2, '0')).join('')}`
      })
    },
    { summary, offsets: SHIRT_PIXEL }
  )
}

/** Alpha of the overlay canvas at the centre of each label. */
function labelAlphas(window: Page, summary: SceneSummary): Promise<number[]> {
  return window.evaluate((labels) => {
    const overlay = document.querySelector<HTMLCanvasElement>('[data-testid="office-overlay"]')!
    const ctx = overlay.getContext('2d')!
    return labels.map((l) => ctx.getImageData(l.x + 2, l.y + Math.floor(l.h / 2), 1, 1).data[3])
  }, summary.labels)
}

const SESSIONS: SessionSpec[] = [
  { id: 'sess-alpha', project: 'pixel-office', subagents: 2 },
  { id: 'sess-bravo', project: '픽셀-한글-프로젝트', subagents: 1 },
  {
    id: 'sess-charlie',
    project: 'a-really-long-project-name-that-cannot-fit-on-a-nameplate',
    subagents: 5
  },
  { id: 'sess-delta', project: 'api', subagents: 0 },
  { id: 'sess-echo', project: 'web‮-app​', subagents: 3 },
  { id: 'sess-foxtrot', project: 'docs', subagents: 1 }
]

test('AC1/AC2/AC3/AC5: each session sits at its own cluster with its subagents, nameplate and palette @perf', async () => {
  const window = await start()
  for (const spec of SESSIONS) await startSession(spec)
  const sent = Date.now()
  const expected = SESSIONS.reduce((n, s) => n + 1 + s.subagents, 0)
  // AC1: drawn within 1 s of the last event (the snapshot push is ≤ 100 ms behind).
  await expect(canvas(window)).toHaveAttribute('data-characters', String(expected), {
    timeout: 1_000
  })
  expect(Date.now() - sent).toBeLessThan(1_500)
  await expect(canvas(window)).toHaveAttribute('data-overflow', '0')

  // Let the frame with the newest snapshot be drawn.
  await expect.poll(async () => (await scene(window)).labels.length).toBe(SESSIONS.length)
  // US-004: newcomers walk in from the door; check the seats once everyone has arrived.
  await waitSettled(window)
  const summary = await scene(window)

  // One cluster per session; main agent in seat 0; subagents in seats 1-3, then overflow.
  const clusters = new Map<string, number>()
  for (const spec of SESSIONS) {
    const mine = summary.characters.filter((c) => c.sessionId === spec.id)
    expect(mine).toHaveLength(1 + spec.subagents)
    const cluster = mine[0].cluster
    expect(mine.every((c) => c.cluster === cluster)).toBe(true)
    clusters.set(spec.id, cluster)
    expect(mine.find((c) => c.agentId === 'main')?.seat).toBe('seat:0')
    const seats = mine.filter((c) => c.agentId !== 'main').map((c) => c.seat)
    expect(seats.sort()).toEqual(
      ['seat:1', 'seat:2', 'seat:3', 'overflow:0', 'overflow:1'].slice(0, spec.subagents).sort()
    )
    // AC3: one palette per session.
    expect(new Set(mine.map((c) => c.palette)).size).toBe(1)
  }
  expect(new Set(clusters.values()).size).toBe(SESSIONS.length)
  // AC3: concurrent sessions are distinct.
  const palettes = SESSIONS.map(
    (spec) => summary.characters.find((c) => c.sessionId === spec.id)!.palette
  )
  expect(new Set(palettes).size).toBe(SESSIONS.length)
  // No two characters on the same spot.
  expect(new Set(summary.characters.map((c) => `${c.x},${c.y}`)).size).toBe(expected)

  // AC5: the characters are really drawn, each in its session's shirt colour.
  const shirts = await shirtColours(window, summary)
  summary.characters.forEach((c, i) => expect(shirts[i]).toBe(PALETTES[c.palette].shirt))

  // AC1: nameplates show the project (sanitized, truncated) above each cluster.
  const byId = new Map(summary.labels.map((l) => [l.sessionId, l]))
  expect(byId.get('sess-alpha')?.text).toBe('pixel-office')
  expect(byId.get('sess-bravo')?.text).toBe('픽셀-한글-프로젝트')
  expect(byId.get('sess-echo')?.text).toBe('web-app')
  const long = byId.get('sess-charlie')!.text
  expect(long.endsWith('…')).toBe(true)
  expect(long.length).toBeLessThan(SESSIONS[2].project.length)
  expect(SESSIONS[2].project.startsWith(long.slice(0, -1))).toBe(true)
  for (const label of summary.labels) expect(label.kind).toBe('nameplate')
  // Drawn on the overlay canvas (no DOM text for them).
  for (const alpha of await labelAlphas(window, summary)) expect(alpha).toBeGreaterThan(0)
  // (glanceability US-005: the off-canvas character list's accessible names are the only DOM
  // text in the office.)
  expect(
    await window.getByTestId('office-view').evaluate((el) => {
      const list = el.querySelector('ul.office-characters')
      return (el.textContent ?? '').replace(list?.textContent ?? '', '')
    })
  ).toBe('')
  // Labels don't overlap each other.
  for (const a of summary.labels) {
    for (const b of summary.labels) {
      if (a === b) continue
      expect(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h).toBe(false)
    }
  }

  // AC3: same colours after more snapshots.
  await send(event('PreToolUse', SESSIONS[0], { tool_name: 'Read', tool_use_id: 't1' }))
  await window.waitForTimeout(300)
  const later = await scene(window)
  for (const c of later.characters) {
    expect(c.palette).toBe(summary.characters.find((d) => d.key === c.key)!.palette)
  }

  mkdirSync(EVIDENCE_DIR, { recursive: true })
  await window.screenshot({ path: join(EVIDENCE_DIR, 'US-002-characters.png') })
})

test('AC4: a subagent or session that leaves is removed and its seat freed; nobody else moves', async () => {
  const window = await start()
  const specs = SESSIONS.slice(0, 3)
  for (const spec of specs) await startSession(spec)
  await expect(canvas(window)).toHaveAttribute('data-characters', String(3 + 2 + 6))
  await waitSettled(window)
  const before = await scene(window)
  const position = (s: SceneSummary): Map<string, string> =>
    new Map(s.characters.map((c) => [c.key, `${c.cluster}/${c.seat}/${c.x},${c.y}/${c.palette}`]))
  const was = position(before)

  // A subagent finishes: removed after the store's grace period, then walks out (US-004).
  await send(event('SubagentStop', specs[0], { agent_id: 'sess-alpha-agent-1' }))
  await expect(canvas(window)).toHaveAttribute('data-characters', String(10), { timeout: 20_000 })
  // A whole session ends (its characters walk out of the door).
  await send(event('SessionEnd', specs[1]))
  await expect(canvas(window)).toHaveAttribute('data-characters', String(8), { timeout: 20_000 })
  await expect.poll(async () => (await scene(window)).labels.length).toBe(2)
  const after = await scene(window)
  expect(after.characters.some((c) => c.key === 'sess-alpha/sess-alpha-agent-1')).toBe(false)
  expect(after.characters.some((c) => c.sessionId === 'sess-bravo')).toBe(false)
  for (const [key, value] of position(after)) expect(value).toBe(was.get(key))

  // The freed seat and cluster are reused by newcomers; still nobody else moves.
  const bravoCluster = before.characters.find((c) => c.sessionId === 'sess-bravo')!.cluster
  await send(
    event('SubagentStart', specs[0], { agent_id: 'sess-alpha-agent-9', agent_type: 'helper' })
  )
  await startSession({ id: 'sess-golf', project: 'golf', subagents: 0 })
  await expect(canvas(window)).toHaveAttribute('data-characters', String(10))
  const reused = await scene(window)
  expect(reused.characters.find((c) => c.agentId === 'sess-alpha-agent-9')?.seat).toBe('seat:1')
  expect(reused.characters.find((c) => c.sessionId === 'sess-golf')?.cluster).toBe(bravoCluster)
  for (const [key, value] of position(after)) expect(position(reused).get(key)).toBe(value)
})

test('AC2: more than 8 sessions — 8 seated, the rest shown as "+N" near the door', async () => {
  const window = await start()
  const many = Array.from({ length: 10 }, (_, i) => ({
    id: `many-${String(i).padStart(2, '0')}`,
    project: `project-${i}`,
    subagents: i === 0 ? 6 : 0
  }))
  for (const spec of many) await startSession(spec)
  await expect(canvas(window)).toHaveAttribute('data-overflow', '2')
  await expect(canvas(window)).toHaveAttribute('data-characters', String(8 + 6))
  await expect.poll(async () => (await scene(window)).labels.length).toBe(9)
  await waitSettled(window)
  const summary = await scene(window)
  const more = summary.labels.find((l) => l.kind === 'overflow')!
  expect(more.text).toBe('+2')
  // Near the door (bottom-left of the world).
  const view = summary.view!
  const origin = { x: view.left * view.dpr, y: view.top * view.dpr }
  expect(more.x - origin.x).toBeLessThan(120 * view.scale)
  expect(more.y - origin.y).toBeGreaterThan(240 * view.scale)
  for (const alpha of await labelAlphas(window, summary)) expect(alpha).toBeGreaterThan(0)
  expect(new Set(summary.characters.map((c) => c.cluster)).size).toBe(8)
  // Overflow subagents (beyond 3) stand at distinct spots.
  expect(new Set(summary.characters.map((c) => `${c.x},${c.y}`)).size).toBe(14)

  // A seated session ends: once its character has walked out (US-004), the longest-waiting one
  // takes its cluster and +N shrinks.
  const freed = summary.characters.find((c) => c.sessionId === 'many-03')!.cluster
  await send(event('SessionEnd', many[3]))
  await expect(canvas(window)).toHaveAttribute('data-overflow', '1', { timeout: 20_000 })
  await expect
    .poll(async () => (await scene(window)).characters.find((c) => c.sessionId === 'many-08'))
    .toMatchObject({ cluster: freed, seat: 'seat:0' })
  await expect
    .poll(async () => (await scene(window)).labels.find((l) => l.kind === 'overflow')?.text)
    .toBe('+1')
  await expect(window.getByRole('status')).toBeVisible()
})

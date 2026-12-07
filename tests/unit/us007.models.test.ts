// event-ingest US-007: view models for the sessions order/header (QA M1), the orphaned approval
// label (QA M3), the token notice (AC1) and the ingest counters line (AC2); the hooks service
// deciding the token notice at startup and keeping its dismissal (QA-US007-F1/F2).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHooksService, type HooksService } from '../../src/main/hooks/service'
import { initialState, reduce, tick } from '../../src/main/state/reducer'
import { toSnapshot } from '../../src/main/state/snapshot'
import { tokenNotice } from '../../src/renderer/ui/hooksModel'
import { rejectedText, transportStatsText } from '../../src/renderer/ui/ingestStatsModel'
import {
  APPROVAL_BADGE,
  ORPHANED_APPROVAL_BADGE,
  sessionCounts,
  sessionRows
} from '../../src/renderer/ui/sessionsModel'
import type { HooksStatus, IngestEvent, OfficeState, ServerStatus } from '../../src/shared/types'

const T0 = 1_764_806_400_000

function ev(
  kind: IngestEvent['kind'],
  sessionId: string,
  extra: Partial<IngestEvent> = {}
): IngestEvent {
  return { kind, name: kind, sessionId, project: sessionId, receivedAt: T0, ...extra }
}

function run(steps: Array<[number, IngestEvent]>): OfficeState {
  let state = initialState()
  for (const [at, event] of steps) state = reduce(state, event, T0 + at)
  return state
}

describe('Sessions order and header counts (QA M1)', () => {
  // glanceability US-006 AC1: approval waits are now oldest wait first (shared sessionOrder).
  it('approval first (oldest wait first), then input, then the rest — most recent first', () => {
    const state = run([
      [1, ev('Notification', 'approval-old', { notificationType: 'permission_prompt' })],
      [2, ev('Notification', 'input-old', { notificationType: 'idle_prompt' })],
      [3, ev('UserPromptSubmit', 'working-old')],
      [4, ev('Notification', 'approval-new', { notificationType: 'permission_prompt' })],
      [5, ev('Notification', 'input-new', { notificationType: 'idle_prompt' })],
      [6, ev('Stop', 'idle-newest')],
      [7, ev('UserPromptSubmit', 'working-newest')]
    ])
    const rows = sessionRows(toSnapshot(state), T0 + 10)
    expect(rows.map((row) => row.key)).toEqual([
      'approval-old',
      'approval-new',
      'input-new',
      'input-old',
      'working-newest',
      'idle-newest',
      'working-old'
    ])
    expect(sessionCounts(rows)).toBe('7 · 2 need approval · 2 waiting input')
  })

  it('stale approval waits still sort first', () => {
    let state = run([
      [0, ev('Notification', 'old-wait', { notificationType: 'permission_prompt' })],
      [1, ev('UserPromptSubmit', 'busy')]
    ])
    state = tick(state, T0 + 31 * 60_000)
    state = reduce(state, ev('UserPromptSubmit', 'busy'), T0 + 31 * 60_000)
    const rows = sessionRows(toSnapshot(state), T0 + 31 * 60_000)
    expect(rows.map((row) => [row.key, row.stale])).toEqual([
      ['old-wait', true],
      ['busy', false]
    ])
  })

  it('counts: singular/plural, omitted parts, empty', () => {
    const rows = (statuses: string[]): Parameters<typeof sessionCounts>[0] =>
      statuses.map((status, i) => ({
        key: String(i),
        project: 'p',
        status: status as 'working',
        statusLabel: status,
        stale: false,
        lastEvent: '0s ago',
        agents: []
      }))
    expect(sessionCounts(rows([]))).toBe('0')
    expect(sessionCounts(rows(['working', 'idle']))).toBe('2')
    expect(sessionCounts(rows(['approval', 'working', 'idle', 'stale', 'working']))).toBe(
      '5 · 1 needs approval'
    )
    expect(sessionCounts(rows(['input']))).toBe('1 · 1 waiting input')
  })
})

describe('Orphaned approval label (QA M3)', () => {
  it('a scoped wait says "needs approval"; once orphaned, main says "approval pending (agent gone)"', () => {
    let state = run([
      [0, ev('SubagentStart', 's', { agentId: 'A', agentType: 'Explore' })],
      [1, ev('SubagentStop', 's', { agentId: 'A' })],
      [2, ev('Notification', 's', { agentId: 'A', notificationType: 'permission_prompt' })]
    ])
    let agents = sessionRows(toSnapshot(state), T0)[0].agents
    expect(agents.find((a) => a.key === 'A')).toMatchObject({
      blocked: true,
      badge: APPROVAL_BADGE
    })
    expect(agents.find((a) => a.key === 'main')).toMatchObject({ blocked: false })
    expect(agents.find((a) => a.key === 'main')?.badge).toBeUndefined()

    // Done grace period over: A is removed by the tick; the wait stays on main, orphaned.
    state = tick(state, T0 + 60_000)
    expect(state.sessions['s']?.approval?.orphaned).toBe(true)
    agents = sessionRows(toSnapshot(state), T0 + 60_000)[0].agents
    expect(agents).toHaveLength(1)
    expect(agents[0]).toMatchObject({
      key: 'main',
      blocked: true,
      badge: ORPHANED_APPROVAL_BADGE
    })
    expect(sessionRows(toSnapshot(state), T0 + 60_000)[0].statusLabel).toBe('waiting approval')
  })

  it('the no-agent fallback on main keeps the plain label (not orphaned)', () => {
    const state = run([[0, ev('Notification', 's', { notificationType: 'permission_prompt' })]])
    const main = sessionRows(toSnapshot(state), T0)[0].agents[0]
    expect(main).toMatchObject({ key: 'main', blocked: true, badge: APPROVAL_BADGE })
  })
})

describe('Token notice (AC1)', () => {
  const base: HooksStatus = { state: 'installed-current', settingsPath: '/s.json' }

  it('shown only when this launch regenerated the token and hooks are installed', () => {
    expect(tokenNotice(undefined)).toBeUndefined()
    expect(tokenNotice(base)).toBeUndefined()
    expect(tokenNotice({ ...base, state: 'not-installed', tokenRegenerated: 'missing' })).toBe(
      undefined
    )
    expect(tokenNotice({ ...base, state: 'error', tokenRegenerated: 'malformed' })).toBeUndefined()
    for (const state of ['installed-current', 'installed-outdated'] as const) {
      expect(tokenNotice({ ...base, state, tokenRegenerated: 'malformed' })).toMatch(
        /new auth token .*malformed.*keep working.*401/
      )
    }
  })

  it('names each reason and is informational (hooks keep working)', () => {
    expect(tokenNotice({ ...base, tokenRegenerated: 'missing' })).toContain(
      'the token file was missing'
    )
    expect(tokenNotice({ ...base, tokenRegenerated: 'not-regular' })).toContain(
      'not a regular file'
    )
    expect(tokenNotice({ ...base, tokenRegenerated: 'malformed' })).toContain(
      'Installed hooks read the token file on every run, so they keep working.'
    )
  })
})

describe('Ingest counters line (AC2)', () => {
  it('rejected codes ascending, "none" when empty', () => {
    expect(rejectedText({})).toBe('none')
    expect(rejectedText({ '413': 1, '401': 2 })).toBe('401×2, 413×1')
    expect(rejectedText({ '401': 0 })).toBe('none')
  })

  it('per transport: accepted, rejected, last event age or never', () => {
    expect(
      transportStatsText(
        'socket',
        { accepted: 12, rejected: { '401': 2 }, lastEventAt: T0 },
        T0 + 3_000
      )
    ).toBe('socket: 12 accepted · rejected 401×2 · last 3s ago')
    expect(transportStatsText('tcp', { accepted: 0, rejected: {}, lastEventAt: 0 }, T0)).toBe(
      'tcp: 0 accepted · rejected none · last never'
    )
  })
})

describe('Hooks service: token notice decided at startup (AC1, QA-US007-F1/F2)', () => {
  const server: ServerStatus = {
    state: 'listening',
    tcp: { state: 'listening', host: '127.0.0.1', port: 1 },
    socket: { state: 'listening', path: '/x.sock' }
  }
  let dir: string
  const make = (): HooksService =>
    createHooksService({
      settingsPath: join(dir, 'settings.json'),
      tokenPath: '/data/token',
      getServerStatus: async () => server
    })
  async function install(hooks: HooksService): Promise<void> {
    const plan = await hooks.plan('install')
    if (!plan.ok) throw new Error(plan.error)
    expect((await hooks.apply(plan.plan.id)).ok).toBe(true)
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pixel-office-us007-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('no regeneration → no reason in status', async () => {
    const hooks = make()
    await install(hooks)
    expect(await hooks.status()).not.toHaveProperty('tokenRegenerated')
  })

  it('hooks installed at startup → the reason is reported until dismissed', async () => {
    await install(make())
    const hooks = make() // next launch
    hooks.noteTokenRegenerated('malformed')
    expect(await hooks.status()).toMatchObject({
      state: 'installed-current',
      tokenRegenerated: 'malformed'
    })
    const dismissed = await hooks.dismissTokenNotice()
    expect(dismissed).toMatchObject({ state: 'installed-current' })
    expect(dismissed).not.toHaveProperty('tokenRegenerated')
    // Kept in main: a reloaded page asking again still gets no notice (F2).
    expect(await hooks.status()).not.toHaveProperty('tokenRegenerated')
  })

  it('outdated hooks at startup count as installed', async () => {
    await install(
      createHooksService({
        settingsPath: join(dir, 'settings.json'),
        tokenPath: '/data/token',
        getServerStatus: async () => ({ ...server, socket: { state: 'listening', path: '/old' } })
      })
    )
    const hooks = make()
    hooks.noteTokenRegenerated('not-regular')
    expect(await hooks.status()).toMatchObject({
      state: 'installed-outdated',
      tokenRegenerated: 'not-regular'
    })
  })

  it('first launch (no hooks) → Install in the same launch shows no notice (F1)', async () => {
    const hooks = make()
    hooks.noteTokenRegenerated('missing')
    expect(await hooks.status()).not.toHaveProperty('tokenRegenerated')
    await install(hooks)
    expect(await hooks.status()).toMatchObject({ state: 'installed-current' })
    expect(await hooks.status()).not.toHaveProperty('tokenRegenerated')
  })

  it('unreadable settings at startup → no notice', async () => {
    writeFileSync(join(dir, 'settings.json'), '{ not json')
    const hooks = make()
    hooks.noteTokenRegenerated('malformed')
    expect(await hooks.status()).not.toHaveProperty('tokenRegenerated')
  })

  it('dismissTokenNotice takes no arguments (untrusted IPC)', async () => {
    const hooks = make()
    await expect(hooks.dismissTokenNotice('x')).rejects.toThrow('unexpected arguments')
    await expect(hooks.dismissTokenNotice(undefined)).rejects.toThrow('unexpected arguments')
  })
})

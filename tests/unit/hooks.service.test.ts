// event-ingest US-004: plan/apply protocol behind the pixel:hooks-* IPC (F-EI-1 gating, plan ids).
import * as fs from 'node:fs'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildHookCommand } from '../../src/main/hooks/command'
import { SETTINGS_CHANGED_MESSAGE } from '../../src/main/hooks/installer'
import {
  createHooksService,
  PLAN_EXPIRED_MESSAGE,
  PLAN_TTL_MS,
  SOCKET_NOT_LISTENING_REASON,
  type HooksService,
  type HooksServiceOptions
} from '../../src/main/hooks/service'
import type { HooksPlan, ServerStatus } from '../../src/shared/types'

const SOCKET = '/data/pixel.sock'
const TCP = { state: 'listening', host: '127.0.0.1', port: 47821 } as const
const LISTENING: ServerStatus = {
  state: 'listening',
  tcp: TCP,
  socket: { state: 'listening', path: SOCKET }
}
const SOCKET_DOWN: ServerStatus = {
  state: 'error',
  tcp: TCP,
  socket: { state: 'error', code: 'SOCKET_IN_USE', path: SOCKET, message: 'in use' }
}

describe('hooks service', () => {
  let dir: string
  let settingsPath: string
  let server: ServerStatus
  let clock: number

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pixel-office-hooks-service-'))
    settingsPath = join(dir, 'settings.json')
    server = LISTENING
    clock = 1_000_000
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const service = (extra: Partial<HooksServiceOptions> = {}): HooksService =>
    createHooksService({
      settingsPath,
      tokenPath: '/data/token',
      getServerStatus: async () => server,
      now: () => clock,
      ...extra
    })

  async function planId(hooks: HooksService, action: 'install' | 'uninstall'): Promise<HooksPlan> {
    const result = await hooks.plan(action)
    if (!result.ok) throw new Error(result.error)
    return result.plan
  }

  it('status: not installed → current after confirm; the plan shows the command', async () => {
    const hooks = service()
    expect(await hooks.status()).toEqual({ state: 'not-installed', settingsPath })
    const plan = await planId(hooks, 'install')
    expect(plan.command).toBe(buildHookCommand({ tokenPath: '/data/token', socketPath: SOCKET }))
    expect(plan.settingsPath).toBe(settingsPath)
    expect(plan.changes).toHaveLength(10)
    const result = await hooks.apply(plan.id)
    expect(result).toMatchObject({
      ok: true,
      changed: true,
      status: { state: 'installed-current' }
    })
  })

  it('a plan id is single use', async () => {
    const hooks = service()
    const plan = await planId(hooks, 'install')
    await hooks.apply(plan.id)
    expect(await hooks.apply(plan.id)).toMatchObject({ ok: false, error: PLAN_EXPIRED_MESSAGE })
  })

  it('a plan older than the TTL is refused and writes nothing', async () => {
    const hooks = service()
    const plan = await planId(hooks, 'install')
    clock += PLAN_TTL_MS + 1
    expect(await hooks.apply(plan.id)).toMatchObject({ ok: false, error: PLAN_EXPIRED_MESSAGE })
    expect(readdirSync(dir)).toEqual([])
  })

  it('an unknown well-formed id is refused', async () => {
    const hooks = service()
    const result = await hooks.apply('00000000-0000-4000-8000-000000000000')
    expect(result).toMatchObject({ ok: false, error: PLAN_EXPIRED_MESSAGE })
  })

  it.each([undefined, null, 'INSTALL', 'remove', 1, { action: 'install' }, ['install']])(
    'plan rejects action %j',
    async (action) => {
      await expect(service().plan(action)).rejects.toThrow('invalid hooks action')
    }
  )

  it.each([undefined, 42, 'x', '../settings', `${'0'.repeat(36)}`, { id: 'x' }])(
    'apply rejects plan id %j',
    async (id) => {
      await expect(service().apply(id)).rejects.toThrow('invalid plan id')
    }
  )

  it('F-EI-1: install is blocked while the socket is not listening; uninstall still works', async () => {
    const hooks = service()
    const installPlan = await planId(hooks, 'install')
    await hooks.apply(installPlan.id)
    server = SOCKET_DOWN
    expect(await hooks.status()).toMatchObject({
      state: 'installed-current',
      installBlocked: SOCKET_NOT_LISTENING_REASON
    })
    expect(await hooks.plan('install')).toEqual({ ok: false, error: SOCKET_NOT_LISTENING_REASON })
    const uninstall = await planId(hooks, 'uninstall')
    expect(await hooks.apply(uninstall.id)).toMatchObject({ ok: true, changed: true })
  })

  it('F-EI-1: socket going down between preview and confirm → refused, nothing written', async () => {
    const hooks = service()
    const plan = await planId(hooks, 'install')
    server = SOCKET_DOWN
    expect(await hooks.apply(plan.id)).toMatchObject({
      ok: false,
      error: SOCKET_NOT_LISTENING_REASON
    })
    expect(readdirSync(dir)).toEqual([])
  })

  it('a server without a socket blocks install', async () => {
    server = { state: 'listening', tcp: TCP }
    expect(await service().plan('install')).toEqual({
      ok: false,
      error: SOCKET_NOT_LISTENING_REASON
    })
  })

  it('installDisabledReason blocks install even when listening', async () => {
    const hooks = service({ installDisabledReason: 'dev build' })
    expect((await hooks.status()).installBlocked).toBe('dev build')
    expect(await hooks.plan('install')).toEqual({ ok: false, error: 'dev build' })
  })

  it('an external edit after the preview → "settings changed, try again"', async () => {
    const hooks = service()
    const plan = await planId(hooks, 'install')
    writeFileSync(settingsPath, '{"model":"x"}\n')
    expect(await hooks.apply(plan.id)).toMatchObject({ ok: false, error: SETTINGS_CHANGED_MESSAGE })
    expect(readFileSync(settingsPath, 'utf8')).toBe('{"model":"x"}\n')
  })

  it('invalid settings → status error; plan refused with the message', async () => {
    writeFileSync(settingsPath, '{ nope')
    const hooks = service()
    expect(await hooks.status()).toMatchObject({ state: 'error' })
    const result = await hooks.plan('install')
    expect(result.ok).toBe(false)
  })

  it('logs paths and outcomes only, never the command or file content', async () => {
    const lines: unknown[] = []
    const sink = (...args: unknown[]): number => lines.push(args)
    const logger = { debug: sink, info: sink, warn: sink, error: sink }
    writeFileSync(settingsPath, '{"env":{"SECRET":"Hunter2!"}}\n')
    const hooks = service({ logger })
    await hooks.apply((await planId(hooks, 'install')).id)
    const text = JSON.stringify(lines)
    expect(text).toContain('hooks change applied')
    expect(text).not.toContain('Hunter2')
    expect(text).not.toContain('curl')
  })

  it('a failed backup prune is logged with its errno only; the change still applies', async () => {
    const lines: unknown[] = []
    const sink = (...args: unknown[]): number => lines.push(args)
    const logger = { debug: sink, info: sink, warn: sink, error: sink }
    writeFileSync(settingsPath, '{"env":{"SECRET":"Hunter2!"}}\n')
    const failing = {
      ...fs,
      unlinkSync: () => {
        throw Object.assign(new Error('Hunter2! /some/path'), { code: 'EPERM' })
      }
    }
    const hooks = service({ logger, fs: failing })
    const result = await hooks.apply((await planId(hooks, 'install')).id)
    expect(result).toMatchObject({
      ok: true,
      changed: true,
      status: { state: 'installed-current' }
    })
    const text = JSON.stringify(lines)
    expect(text).not.toContain('old settings backups not pruned')
    // Four more changing applies: the fifth backup triggers a prune, which fails.
    for (let i = 0; i < 3; i++) {
      const action = (await hooks.status()).state === 'installed-current' ? 'uninstall' : 'install'
      clock += 1
      await hooks.apply((await planId(hooks, action)).id)
    }
    const after = JSON.stringify(lines)
    expect(after).toContain('old settings backups not pruned')
    expect(after).toContain('EPERM')
    expect(after).not.toContain('Hunter2')
  })
})

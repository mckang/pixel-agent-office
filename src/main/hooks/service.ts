// Hooks status/plan/apply for the IPC layer (event-ingest US-004). Electron-free: ipc.ts wires
// it to `pixel:hooks-*` after checking the sender.
//
// - Apply needs a plan id from a preview made in the last PLAN_TTL_MS, used once, so the
//   renderer cannot write without having shown the preview (design: "Installer plan/apply").
//   The plan carries the file hash it was made from: an edit in between → "settings changed".
// - Install is allowed only while the Unix socket listens (security F-EI-1 / EI-US001-L2), and
//   not at all when `installDisabledReason` is set (unpackaged builds without an override).
import { randomUUID } from 'node:crypto'
import type {
  HooksAction,
  HooksApplyResult,
  HooksPlanResult,
  HooksStatus,
  ServerStatus,
  TokenRegenReason
} from '../../shared/types'
import type { Logger } from '../logger'
import {
  applyHooksChange,
  planHooksChange,
  readHooksStatus,
  type Env,
  type InstallerFs
} from './installer'

export const PLAN_TTL_MS = 60_000
/** Previews kept at once; older ones expire early. */
const MAX_PLANS = 8
const PLAN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export const SOCKET_NOT_LISTENING_REASON =
  'The event socket is not listening, so hooks could not deliver events (see the status line). Install is disabled until it listens.'
export const PLAN_EXPIRED_MESSAGE = 'This preview has expired; open it again.'

export interface HooksServiceOptions {
  settingsPath: string
  /** `<userData>/token`, read by the hook at run time. */
  tokenPath: string
  getServerStatus: () => Promise<ServerStatus>
  /** When set, install is never offered (e.g. a development build writing the real settings). */
  installDisabledReason?: string
  now?: () => number
  fs?: InstallerFs
  env?: Env
  logger?: Logger
}

export interface HooksService {
  status(): Promise<HooksStatus>
  /** `action` is untrusted (from IPC): anything but 'install' / 'uninstall' throws. */
  plan(action: unknown): Promise<HooksPlanResult>
  /** `planId` is untrusted (from IPC): anything but a UUID string throws. */
  apply(planId: unknown): Promise<HooksApplyResult>
  /**
   * Main calls this once at startup when it wrote a new auth token (US-007 AC1). The notice is
   * armed only if our hooks are in the settings at that moment, so a first launch (token
   * "missing") followed by Install in the same launch shows no notice (QA-US007-F1).
   */
  noteTokenRegenerated(reason: TokenRegenReason): void
  /**
   * Hides the token notice for the rest of this launch, also across a page reload
   * (QA-US007-F2). Takes no arguments (untrusted IPC: any argument throws).
   */
  dismissTokenNotice(...args: unknown[]): Promise<HooksStatus>
}

interface StoredPlan {
  action: HooksAction
  baseHash: string
  socketPath: string
  createdAt: number
}

export function createHooksService(options: HooksServiceOptions): HooksService {
  const now = options.now ?? Date.now
  const plans = new Map<string, StoredPlan>()
  /** Reason for the token notice; set at startup only while hooks were installed. */
  let tokenNotice: TokenRegenReason | undefined

  /** The socket the hooks would use, and why install is blocked (if it is). */
  async function endpoint(): Promise<{ socketPath: string; blocked?: string }> {
    const server = await options.getServerStatus()
    const socketPath = server.socket?.path ?? ''
    if (options.installDisabledReason) {
      return { socketPath, blocked: options.installDisabledReason }
    }
    if (server.socket?.state !== 'listening') {
      return { socketPath, blocked: SOCKET_NOT_LISTENING_REASON }
    }
    return { socketPath }
  }

  function installerOptions(socketPath: string): Parameters<typeof readHooksStatus>[0] {
    return {
      settingsPath: options.settingsPath,
      hook: { tokenPath: options.tokenPath, socketPath },
      fs: options.fs,
      env: options.env
    }
  }

  async function status(): Promise<HooksStatus> {
    const { socketPath, blocked } = await endpoint()
    const result = readHooksStatus(installerOptions(socketPath))
    const base = {
      settingsPath: options.settingsPath,
      installBlocked: blocked,
      ...(tokenNotice ? { tokenRegenerated: tokenNotice } : {})
    }
    if (!result.ok) return { ...base, state: 'error', message: result.message }
    return { ...base, state: result.state }
  }

  function prune(): void {
    for (const [id, plan] of plans) {
      if (now() - plan.createdAt > PLAN_TTL_MS) plans.delete(id)
    }
    while (plans.size > MAX_PLANS) plans.delete(plans.keys().next().value!)
  }

  async function plan(action: unknown): Promise<HooksPlanResult> {
    if (action !== 'install' && action !== 'uninstall') throw new Error('invalid hooks action')
    const { socketPath, blocked } = await endpoint()
    if (action === 'install' && blocked) return { ok: false, error: blocked }
    const result = planHooksChange(installerOptions(socketPath), action)
    if (!result.ok) return { ok: false, error: result.message }
    const id = randomUUID()
    plans.set(id, { action, baseHash: result.baseHash, socketPath, createdAt: now() })
    prune()
    return {
      ok: true,
      plan: {
        id,
        action,
        settingsPath: options.settingsPath,
        changes: result.changes,
        command: result.command,
        noop: result.noop
      }
    }
  }

  async function apply(planId: unknown): Promise<HooksApplyResult> {
    if (typeof planId !== 'string' || !PLAN_ID.test(planId)) throw new Error('invalid plan id')
    prune()
    const stored = plans.get(planId)
    plans.delete(planId)
    if (!stored) return { ok: false, error: PLAN_EXPIRED_MESSAGE, status: await status() }
    const { socketPath, blocked } = await endpoint()
    if (stored.action === 'install' && blocked) {
      return { ok: false, error: blocked, status: await status() }
    }
    if (socketPath !== stored.socketPath) {
      return { ok: false, error: PLAN_EXPIRED_MESSAGE, status: await status() }
    }
    const result = applyHooksChange(installerOptions(socketPath), stored.action, stored.baseHash)
    if (!result.ok) {
      options.logger?.warn('hooks change not applied', {
        action: stored.action,
        path: options.settingsPath,
        code: result.code
      })
      return { ok: false, error: result.message, status: await status() }
    }
    options.logger?.info('hooks change applied', {
      action: stored.action,
      path: options.settingsPath,
      changed: result.changed,
      backup: result.backupPath
    })
    if (result.pruneError) {
      options.logger?.warn('old settings backups not pruned', { code: result.pruneError })
    }
    return {
      ok: true,
      changed: result.changed,
      backupPath: result.backupPath,
      status: await status()
    }
  }

  function noteTokenRegenerated(reason: TokenRegenReason): void {
    // Installed vs not is all that matters here, so the socket path is irrelevant (a different
    // path only turns "current" into "outdated").
    try {
      const result = readHooksStatus(installerOptions(''))
      if (result.ok && result.state !== 'not-installed') tokenNotice = reason
    } catch (error) {
      options.logger?.warn('hooks state not read for the token notice', {
        message: error instanceof Error ? error.message : String(error)
      })
    }
  }

  async function dismissTokenNotice(...args: unknown[]): Promise<HooksStatus> {
    if (args.length > 0) throw new Error('unexpected arguments')
    tokenNotice = undefined
    return status()
  }

  return { status, plan, apply, noteTokenRegenerated, dismissTokenNotice }
}

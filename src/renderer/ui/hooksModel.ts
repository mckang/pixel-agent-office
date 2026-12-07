// Pure text for the Hooks panel (kept apart from React so it can be unit-tested).
import {
  HOOKS_BACKUPS_KEPT,
  type HooksAction,
  type HooksPlan,
  type HooksPlanChange,
  type HooksStatus,
  type TokenRegenReason
} from '../../shared/types'

export function describeHooksState(status: HooksStatus | undefined): string {
  if (!status) return 'checking…'
  switch (status.state) {
    case 'not-installed':
      return 'Not installed'
    case 'installed-current':
      return 'Installed (current)'
    case 'installed-outdated':
      return 'Installed (outdated)'
    case 'error':
      return `Error: ${status.message ?? 'settings unreadable'}`
  }
}

export function actionLabel(action: HooksAction): string {
  return action === 'install' ? 'Install hooks' : 'Uninstall hooks'
}

const CHANGE_LABEL: Record<HooksPlanChange['change'], string> = {
  add: 'add',
  replace: 'replace',
  remove: 'remove'
}

export function describeChange(change: HooksPlanChange): string {
  return `${CHANGE_LABEL[change.change]} ${change.event}`
}

/** Headline of the preview dialog. */
export function planSummary(plan: HooksPlan): string {
  if (plan.noop) {
    return plan.action === 'install'
      ? 'The hooks are already installed and current; nothing will change.'
      : 'No Pixel Office hooks found; nothing will change.'
  }
  const verb = plan.action === 'install' ? 'add an async command hook to' : 'remove the hook from'
  return `This will ${verb} ${plan.changes.length} event(s) in ${plan.settingsPath} (a backup is written first). Your other settings and hooks are kept.`
}

/** Can the button for `action` be pressed with this status? */
export function canRequest(status: HooksStatus | undefined, action: HooksAction): boolean {
  if (!status || status.state === 'error') return false
  if (action === 'install') return !status.installBlocked
  return status.state !== 'not-installed'
}

/** Result line after a confirmed change that wrote the file (backup path and where they are kept). */
export function appliedMessage(action: HooksAction, backupPath: string | undefined): string {
  const done = action === 'install' ? 'Hooks installed.' : 'Hooks uninstalled.'
  if (!backupPath) return `${done} Backup: none (new file)`
  const slash = backupPath.lastIndexOf('/')
  const dir = slash > 0 ? backupPath.slice(0, slash) : '/'
  return `${done} Backup: ${backupPath} (the newest ${HOOKS_BACKUPS_KEPT} backups are kept in ${dir})`
}

const TOKEN_REASON: Record<TokenRegenReason, string> = {
  missing: 'the token file was missing',
  malformed: 'the token file was malformed',
  'not-regular': 'the token path was not a regular file'
}

/**
 * One-time notice after this launch wrote a new auth token while hooks are installed (US-007
 * AC1, SRE G4). Informational: the hook command reads the token file on every run, so installed
 * hooks keep working; only clients holding the old value (manual curl, scripts) get 401.
 */
export function tokenNotice(status: HooksStatus | undefined): string | undefined {
  if (!status?.tokenRegenerated) return undefined
  if (status.state !== 'installed-current' && status.state !== 'installed-outdated')
    return undefined
  const reason = TOKEN_REASON[status.tokenRegenerated] ?? 'the token was unusable'
  return `A new auth token was written at startup (${reason}). Installed hooks read the token file on every run, so they keep working. Scripts or curl commands that hold the old token now get 401.`
}

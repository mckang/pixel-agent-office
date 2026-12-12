// QA tenx-board US-001: registry + wiring + service on the real filesystem.
// - A session's hook `cwd` follows the agent's `cd` (Claude Code keeps the shell cwd between Bash
//   calls). QA F1 → ADR-009: the project is the nearest ancestor with `.10x`, so a session in
//   `<project>/src` keeps the project's row (same key); leaving the project removes the row.
// - A new session in an already-known cwd without `.10x` adds no check (AC5); `.10x` created
//   later is picked up on the next show (documented design, ADR-008 / SDE assumption).
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createSessionCwdRegistry } from '../../src/main/tenx/registry'
import { createTenxBoardService, defaultTenxFs, type TenxFs } from '../../src/main/tenx/service'
import { wireTenxRegistry } from '../../src/main/tenx/wiring'
import type { IngestEvent, OfficeState } from '../../src/shared/types'

const STATE = JSON.stringify({ active_epic: 'tenx-board', phase: '4', active_story: 'US-001' })

const event = (sessionId: string, kind = 'PreToolUse'): IngestEvent =>
  ({ kind, sessionId }) as unknown as IngestEvent

let root = ''
let project = ''

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'tenx-qa-unit-')))
  project = join(root, 'proj')
  mkdirSync(join(project, '.10x'), { recursive: true })
  mkdirSync(join(project, 'src'), { recursive: true })
  writeFileSync(join(project, '.10x', 'state.json'), STATE)
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function setup(): {
  noteCwd: (event: IngestEvent, cwd: string) => void
  storeChanged: (sessions: string[]) => void
  service: ReturnType<typeof createTenxBoardService>
  stats: string[]
} {
  const registry = createSessionCwdRegistry()
  const stats: string[] = []
  const fs: TenxFs = {
    // The real walk-up, with stats counted per directory looked at (AC5 bound).
    findRoot: (cwd) => {
      stats.push(cwd)
      return defaultTenxFs.findRoot(cwd)
    },
    statTenx: (cwd) => {
      stats.push(cwd)
      return defaultTenxFs.statTenx(cwd)
    },
    readState: defaultTenxFs.readState
  }
  const service = createTenxBoardService({ projects: () => registry.projects(), fs })
  let listener: ((state: Pick<OfficeState, 'sessions'>) => void) | undefined
  const noteCwd = wireTenxRegistry({
    registry,
    service,
    subscribe: (l) => {
      listener = l
    }
  })
  const storeChanged = (sessions: string[]): void =>
    listener?.({
      sessions: Object.fromEntries(sessions.map((s) => [s, {}])) as OfficeState['sessions']
    })
  return { noteCwd, storeChanged, service, stats }
}

const settle = async (service: ReturnType<typeof createTenxBoardService>): Promise<void> => {
  await service.refreshNow()
  await service.refreshNow()
}

describe('QA tenx-board US-001 registry/service on real files', () => {
  it('keeps the project row when the session cds into a subdirectory of its 10x project', async () => {
    const { noteCwd, storeChanged, service } = setup()
    service.setVisible(true)
    noteCwd(event('s1', 'SessionStart'), project)
    storeChanged(['s1'])
    await settle(service)
    expect(service.board()?.projects.map((p) => p.project)).toEqual(['proj'])
    // The agent ran `cd src`: the next hook reports `<project>/src`.
    noteCwd(event('s1'), join(project, 'src'))
    storeChanged(['s1'])
    await settle(service)
    expect(service.board()?.projects.map((p) => p.project)).toEqual(['proj'])
    service.stop()
  })

  it('the row stays (same key) in a subdirectory, leaves with the project and returns as new', async () => {
    const outside = join(root, 'outside')
    mkdirSync(outside)
    const { noteCwd, storeChanged, service } = setup()
    service.setVisible(true)
    noteCwd(event('s1', 'SessionStart'), join(project, 'src'))
    storeChanged(['s1'])
    await settle(service)
    const key = service.board()?.projects[0]?.key
    expect(service.board()?.projects.map((p) => `${p.project} ${p.status}`)).toEqual(['proj ok'])
    noteCwd(event('s1'), project)
    await settle(service)
    expect(service.board()?.projects[0]?.key).toBe(key)
    // Out of the project (no `.10x` above `outside` within the walk): the row goes.
    noteCwd(event('s1'), outside)
    await settle(service)
    expect(service.board()).toBeUndefined()
    noteCwd(event('s1'), join(project, 'src'))
    await settle(service)
    expect(service.board()?.projects.map((p) => p.status)).toEqual(['ok'])
    expect(service.board()?.projects[0]?.key).not.toBe(key)
    service.stop()
  })

  it('AC5: more sessions in a cwd without .10x add no check; .10x created later shows on the next show', async () => {
    const plain = join(root, 'plain')
    mkdirSync(plain)
    const { noteCwd, storeChanged, service, stats } = setup()
    service.setVisible(true)
    noteCwd(event('p1', 'SessionStart'), plain)
    storeChanged(['p1'])
    await settle(service)
    noteCwd(event('p2', 'SessionStart'), plain)
    storeChanged(['p1', 'p2'])
    await settle(service)
    expect(stats.filter((c) => c === plain)).toHaveLength(1)
    expect(service.board()).toBeUndefined()

    mkdirSync(join(plain, '.10x'))
    writeFileSync(join(plain, '.10x', 'state.json'), STATE)
    await settle(service)
    expect(service.board()).toBeUndefined()
    service.setVisible(false)
    service.setVisible(true)
    await settle(service)
    expect(service.board()?.projects.map((p) => `${p.project} ${p.phaseLabel}`)).toEqual([
      'plain P4 build'
    ])
    service.stop()
  })

  it('AC4: a SessionEnd (ignored by onCwd) followed by the store drop removes the row, no re-add', async () => {
    const { noteCwd, storeChanged, service } = setup()
    service.setVisible(true)
    noteCwd(event('s1', 'SessionStart'), project)
    storeChanged(['s1'])
    await settle(service)
    noteCwd(event('s1', 'SessionEnd'), project)
    storeChanged([])
    await settle(service)
    expect(service.board()).toBeUndefined()
    service.stop()
  })
})

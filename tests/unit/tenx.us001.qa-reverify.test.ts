// QA tenx-board US-001 re-verification (fix round 1, ADR-009 + security L2), on the real fs:
// - the new failure kinds `tenx-foreign` and `tenx-changed` log one line per kind and recover
//   (the logged set is cleared, so a later episode logs again);
// - a session moving between an outer 10x project and a nested one switches rows;
// - the inner project's `.10x` removed while visible: row omitted, outer found on the next show;
// - `$HOME` compared case-insensitively on darwin (never a root, never walked above).
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Logger } from '../../src/main/logger'
import { readBoundedFileAsync, readTenxState, statTenx } from '../../src/main/tenx/read'
import { createSessionCwdRegistry } from '../../src/main/tenx/registry'
import { findProjectRoot } from '../../src/main/tenx/root'
import { createTenxBoardService, type TenxFs } from '../../src/main/tenx/service'
import { wireTenxRegistry } from '../../src/main/tenx/wiring'
import type { IngestEvent } from '../../src/shared/types'

const STATE = (story = 'US-001'): string =>
  JSON.stringify({ active_epic: 'tenx-board', phase: '4', active_story: story })

let base = ''
/** Injected fake home: the real one is never walked. */
let home = ''

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'tenx-qa-reverify-')))
  home = join(base, 'home')
  mkdirSync(home)
})

afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

const project = (...parts: string[]): string => {
  const dir = join(home, ...parts)
  mkdirSync(join(dir, '.10x'), { recursive: true })
  writeFileSync(join(dir, '.10x', 'state.json'), STATE())
  return dir
}

function fakeLogger(): Logger & { warns: () => string[] } {
  const lines: string[] = []
  const log =
    (level: string) =>
    (message: string): void => {
      lines.push(`${level} ${message}`)
    }
  return {
    warns: () => lines.filter((l) => l.startsWith('warn')),
    debug: log('debug'),
    info: log('info'),
    warn: log('warn'),
    error: log('error')
  }
}

const rows = (service: ReturnType<typeof createTenxBoardService>): string[] =>
  service.board()?.projects.map((p) => `${p.project} ${p.status} ${p.story}`) ?? []

describe('QA re-verify: new failure kinds log once per kind and recover', () => {
  it('tenx-foreign: one line over many polls, recovers, logs again on a new episode', async () => {
    const root = project('alpha')
    const me = process.getuid!()
    let uid = me + 1 // pretend `.10x` became foreign after the root was resolved
    const fs: TenxFs = {
      findRoot: (cwd) => findProjectRoot(cwd, { home }),
      statTenx: (r) => statTenx(r, uid),
      readState: (r) => readTenxState(r, { uid })
    }
    const logger = fakeLogger()
    const service = createTenxBoardService({
      projects: () => [{ cwd: join(root, 'src'), firstSeen: 1, sessionIds: ['s'] }],
      logger,
      fs,
      pollMs: 600_000
    })
    service.setVisible(true)
    for (let i = 0; i < 4; i++) await service.refreshNow()
    expect(rows(service)).toEqual(['alpha unknown —'])
    expect(logger.warns()).toEqual(['warn tenx board tenx-foreign for project alpha'])

    uid = me
    await service.refreshNow()
    expect(rows(service)).toEqual(['alpha ok US-001'])

    uid = me + 1
    await service.refreshNow()
    await service.refreshNow()
    expect(logger.warns()).toEqual([
      'warn tenx board tenx-foreign for project alpha',
      'warn tenx board tenx-foreign for project alpha'
    ])
    service.stop()
  })

  it('tenx-changed: `.10x` swapped during every read → one line, recovers, logs again later', async () => {
    const root = project('beta')
    const tenx = join(root, '.10x')
    let swap = true
    let n = 0
    // Swap `.10x` for a fresh directory (new inode, same content) while state.json is read.
    const swappingRead: typeof readBoundedFileAsync = async (path, opts) => {
      const result = await readBoundedFileAsync(path, opts)
      if (swap) {
        const aside = join(root, `.old-${n++}`)
        renameSync(tenx, aside)
        mkdirSync(tenx)
        writeFileSync(join(tenx, 'state.json'), STATE('US-002'))
      }
      return result
    }
    const fs: TenxFs = {
      findRoot: (cwd) => findProjectRoot(cwd, { home }),
      statTenx: (r) => statTenx(r),
      readState: (r) => readTenxState(r, { read: swappingRead })
    }
    const logger = fakeLogger()
    const service = createTenxBoardService({
      projects: () => [{ cwd: root, firstSeen: 1, sessionIds: ['s'] }],
      logger,
      fs,
      pollMs: 600_000
    })
    service.setVisible(true)
    for (let i = 0; i < 4; i++) await service.refreshNow()
    expect(rows(service)).toEqual(['beta unknown —'])
    expect(logger.warns()).toEqual(['warn tenx board tenx-changed for project beta'])

    swap = false
    await service.refreshNow()
    expect(rows(service)).toEqual(['beta ok US-002'])

    swap = true
    writeFileSync(join(tenx, 'state.json'), STATE('US-003')) // new signature → re-read
    await service.refreshNow()
    expect(logger.warns()).toHaveLength(2)
    expect(logger.warns().every((l) => !l.includes(base))).toBe(true)
    service.stop()
  })
})

describe('QA re-verify: nested projects through registry + wiring', () => {
  function wired(): {
    note: (session: string, cwd: string) => void
    service: ReturnType<typeof createTenxBoardService>
  } {
    const registry = createSessionCwdRegistry()
    const service = createTenxBoardService({
      projects: () => registry.projects(),
      fs: {
        findRoot: (cwd) => findProjectRoot(cwd, { home }),
        statTenx: (r) => statTenx(r),
        readState: (r) => readTenxState(r)
      },
      pollMs: 600_000
    })
    const onCwd = wireTenxRegistry({
      registry,
      service,
      subscribe: () => undefined
    })
    const note = (session: string, cwd: string): void =>
      onCwd({ kind: 'PreToolUse', sessionId: session } as unknown as IngestEvent, cwd)
    return { note, service }
  }

  it('a session cd-ing from the outer project into a nested one switches rows', async () => {
    const outer = project('outer')
    const inner = project('outer', 'packages', 'inner')
    writeFileSync(join(inner, '.10x', 'state.json'), STATE('US-009'))
    mkdirSync(join(inner, 'src'), { recursive: true })
    const { note, service } = wired()
    service.setVisible(true)
    note('s1', join(outer, 'docs'))
    await service.refreshNow()
    await service.refreshNow()
    expect(rows(service)).toEqual(['outer ok US-001'])
    const outerKey = service.board()!.projects[0]!.key

    note('s1', join(inner, 'src'))
    await service.refreshNow()
    await service.refreshNow()
    expect(rows(service)).toEqual(['inner ok US-009'])

    note('s1', outer)
    await service.refreshNow()
    await service.refreshNow()
    expect(rows(service)).toEqual(['outer ok US-001'])
    // The outer project left and came back: a new key (ADR-008 rule, unchanged by ADR-009).
    expect(service.board()!.projects[0]!.key).not.toBe(outerKey)
    service.stop()
  })

  it('inner `.10x` removed while visible: row omitted; the outer project is found on the next show', async () => {
    const outer = project('outer')
    const inner = project('outer', 'inner')
    const { note, service } = wired()
    service.setVisible(true)
    note('s1', join(inner))
    await service.refreshNow()
    await service.refreshNow()
    expect(rows(service)).toEqual(['inner ok US-001'])

    rmSync(join(inner, '.10x'), { recursive: true })
    await service.refreshNow()
    expect(rows(service)).toEqual([]) // cached root, no re-walk on ticks (ADR-009 decision 3)

    service.setVisible(false)
    service.setVisible(true)
    await service.refreshNow()
    await service.refreshNow()
    expect(rows(service)).toEqual(['outer ok US-001'])
    expect(outer).toBe(join(home, 'outer'))
    service.stop()
  })
})

describe('QA re-verify: $HOME bound', () => {
  it.runIf(process.platform === 'darwin')(
    'darwin: a differently-cased $HOME still stops the walk and is never a root',
    async () => {
      const seen: string[] = []
      const lstat = async (
        path: string
      ): Promise<Pick<Stats, 'isDirectory' | 'isSymbolicLink' | 'uid'>> => {
        seen.push(path)
        if (path.toLowerCase() === '/users/someone/.10x' || path === '/Users/.10x') {
          return { isDirectory: () => true, isSymbolicLink: () => false, uid: process.getuid!() }
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      }
      expect(
        await findProjectRoot('/users/SOMEONE/work/x', { home: '/Users/someone', lstat })
      ).toBeUndefined()
      expect(seen).toEqual(['/users/SOMEONE/work/x/.10x', '/users/SOMEONE/work/.10x'])
    }
  )
})

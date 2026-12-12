// QA tenx-board integration: carry-overs checked at unit level.
// - US-003 QA F1(b): a board check already in flight when the last window hides used to finish its
//   stat → read (runOnce looked at `visible` once, at its start). That is how main could log
//   `invalid-json` while hidden under load. Fixed in the integration fix pass (US-004 T2): the
//   service checks visibility again before every lstat / read, so no read starts after hide.
// - Security TX-EPIC-L1: main used to publish every live 10x project. Fixed in the same pass: at
//   most TENX_PROJECTS_MAX (16) projects are published, the rest as a `more` count; the board
//   still rides on every state snapshot, now bounded.
import { describe, expect, it } from 'vitest'
import { createPushGate, type PushTarget } from '../../src/main/pushGate'
import { toSnapshot } from '../../src/main/state/snapshot'
import type { TenxFileStat, TenxRead, TenxStat } from '../../src/main/tenx/read'
import type { ProjectRef } from '../../src/main/tenx/registry'
import { createTenxBoardService, TENX_PROJECTS_MAX, type TenxFs } from '../../src/main/tenx/service'
import type { OfficeState } from '../../src/shared/types'

const VALID = JSON.stringify({
  active_epic: 'tenx-board',
  phase: '4',
  active_story: 'US-001',
  paused: null
})

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

const noTimers = { setTimeout: () => 1, clearTimeout: () => undefined }

const fileStat = (mtimeMs: number, size: number): TenxStat => ({
  kind: 'dir',
  state: { kind: 'file', signature: { mtimeMs, size, ino: 1 } }
})

describe('US-003 QA F1(b): in-flight check when the window hides', () => {
  function setup(): {
    fs: TenxFs
    reads: string[]
    gate: Deferred<TenxStat> | undefined
    blockNextStat: () => Deferred<TenxStat>
    text: { value: string; mtime: number }
  } {
    const reads: string[] = []
    const text = { value: VALID, mtime: 1 }
    const holder: { gate?: Deferred<TenxStat> } = {}
    const fs: TenxFs = {
      findRoot: async (cwd) => cwd,
      statTenx: async () => {
        const gate = holder.gate
        if (gate) {
          holder.gate = undefined
          return gate.promise
        }
        return fileStat(text.mtime, text.value.length)
      },
      readState: async (root): Promise<TenxRead> => {
        reads.push(root)
        return { kind: 'text', text: text.value }
      }
    }
    return {
      fs,
      reads,
      get gate() {
        return holder.gate
      },
      blockNextStat: () => (holder.gate = deferred<TenxStat>()),
      text
    }
  }

  const projects = (): ProjectRef[] => [{ cwd: '/w/alpha', firstSeen: 1, sessionIds: ['s'] }]

  it('no read happens after the window hid (design: "nothing touches the disk while hidden")', async () => {
    const files = setup()
    const service = createTenxBoardService({ projects, fs: files.fs, timers: noTimers })
    service.setVisible(true)
    await flush()
    expect(files.reads).toHaveLength(1)
    // Next check: its stat is slow (load). The window hides while it is pending, then the file is
    // broken and the stat returns the new signature (the syscall ran after the write).
    const slow = files.blockNextStat()
    const run = service.refreshNow()
    await flush()
    service.setVisible(false)
    files.text.value = '{ "phase": '
    files.text.mtime = 2
    slow.resolve(fileStat(2, files.text.value.length))
    await run
    expect(files.reads).toHaveLength(1)
  })

  it('a check in flight at hide reads nothing more, keeps the last model, and the gate pushes nothing', async () => {
    const files = setup()
    const service = createTenxBoardService({ projects, fs: files.fs, timers: noTimers })
    const sent: unknown[] = []
    const gate = createPushGate<OfficeState, unknown>({
      bufferSize: 10,
      snapshot: () => ({}) as OfficeState,
      onVisibleChange: (v) => service.setVisible(v)
    })
    const target: PushTarget<OfficeState, unknown> = {
      trusted: () => true,
      sendState: (s) => sent.push(s),
      sendEvent: () => undefined
    }
    const handle = gate.add(target, true)
    service.onChange(() => gate.state(() => ({}) as OfficeState))
    service.setVisible(true)
    await flush()
    const slow = files.blockNextStat()
    const run = service.refreshNow()
    await flush()
    handle.setVisible(false)
    sent.length = 0
    files.text.value = '{ "phase": '
    files.text.mtime = 2
    slow.resolve(fileStat(2, files.text.value.length))
    await run
    // No tail read (fix for F1): the model keeps the last read…
    expect(files.reads).toHaveLength(1)
    expect(service.board()?.projects[0]?.status).toBe('ok')
    // …and nothing reached the hidden window (AC3: no push while hidden).
    expect(sent).toEqual([])
    // Further refreshes while hidden do not read.
    await service.refreshNow()
    await service.refreshNow()
    expect(files.reads).toHaveLength(1)
  })
})

describe('Security TX-EPIC-L1: board size in main', () => {
  it('publishes at most 16 projects (first-seen) plus a count of the rest; the bounded board rides on every snapshot', async () => {
    const N = 64
    const row = (i: number): string =>
      `| US-${String(i).padStart(3, '0')} | ${'T'.repeat(80)} | Must | S | ${'s'.repeat(24)} |`
    const status = [
      '## Story Board — tenx-board',
      '| Story | Title | Priority | Size | Status |',
      '|---|---|---|---|---|',
      ...Array.from({ length: 40 }, (_, i) => row(i + 1)),
      ''
    ].join('\n')
    const statusStat: TenxFileStat = {
      kind: 'file',
      signature: { mtimeMs: 1, size: status.length, ino: 2 }
    }
    const refs: ProjectRef[] = Array.from({ length: N }, (_, i) => ({
      cwd: `/w/project-${'x'.repeat(40)}-${i}`,
      firstSeen: i,
      sessionIds: [`s${i}`]
    }))
    const fs: TenxFs = {
      findRoot: async (cwd) => cwd,
      statTenx: async () => fileStat(1, VALID.length),
      readState: async () => ({ kind: 'text', text: VALID }),
      statStatus: async () => statusStat,
      readStatus: async () => ({ kind: 'text', text: status })
    }
    const service = createTenxBoardService({ projects: () => refs, fs, timers: noTimers })
    service.setVisible(true)
    await flush()
    await service.refreshNow()
    const board = service.board()!
    expect(TENX_PROJECTS_MAX).toBe(16)
    expect(board.projects).toHaveLength(TENX_PROJECTS_MAX)
    expect(board.projects.map((p) => p.key)).toEqual(
      Array.from({ length: TENX_PROJECTS_MAX }, (_, i) => `p${i + 1}`)
    )
    expect(board.more).toBe(N - TENX_PROJECTS_MAX)
    const bytes = JSON.stringify(board).length
    // Recorded for the report (uncapped it was ~370 KiB at 64 projects).
    console.log(
      `TX-EPIC-L1: ${N} projects × 40 stories → board JSON ${Math.round(bytes / 1024)} KiB`
    )
    expect(bytes).toBeLessThan(100 * 1024)
    const snap = toSnapshot(
      { sessions: {}, updatedAt: 0 } as unknown as OfficeState,
      () => false,
      board
    )
    expect(snap.tenx?.projects).toHaveLength(TENX_PROJECTS_MAX)
    expect(snap.tenx?.more).toBe(N - TENX_PROJECTS_MAX)
  })
})

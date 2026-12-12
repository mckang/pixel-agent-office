// tenx-board US-003 T1: the `status.md` story board — parseStoryBoard (spec §2), the bounded
// no-follow status.md read, and the service's story rows / change detection / failure kinds.
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '../../src/main/logger'
import { toSnapshot } from '../../src/main/state/snapshot'
import { parseStoryBoard, STORY_ROWS_MAX, TENX_LIMITS } from '../../src/main/tenx/parse'
import {
  readBoundedFileAsync,
  readTenxStatus,
  STATUS_MAX_BYTES,
  statTenxStatus,
  type TenxFileStat,
  type TenxRead
} from '../../src/main/tenx/read'
import type { ProjectRef } from '../../src/main/tenx/registry'
import {
  createTenxBoardService,
  defaultTenxFs,
  TENX_POLL_MS,
  type TenxFs
} from '../../src/main/tenx/service'
import type { TenxBoard, TenxProject } from '../../src/shared/types'

const fixture = (name: string): string =>
  readFileSync(join(import.meta.dirname, '../fixtures/tenx', name), 'utf8')

const table = (heading: string, rows: string[]): string =>
  [heading, '| Story | Title | Status |', '|---|---|---|', ...rows].join('\n')

describe('parseStoryBoard', () => {
  it("reads this repo's style: the active epic's board, extra columns located by header", () => {
    expect(parseStoryBoard(fixture('status-repo-style.md.txt'), 'tenx-board')).toEqual([
      { id: 'US-001', title: "Whiteboard shows a 10x project's phase", status: 'done' },
      { id: 'US-002', title: 'Several projects on the board', status: 'done' },
      { id: 'US-003', title: 'Board detail with the story board', status: 'in-progress' },
      { id: 'US-004', title: '10x role badges on subagents', status: 'todo' }
    ])
  })

  it('picks the board named after the active epic, also with a suffix like "(Done)"', () => {
    const md = fixture('status-repo-style.md.txt')
    expect(parseStoryBoard(md, 'office-life')?.map((r) => r.title)).toEqual([
      'Ambient tick + partial redraws (CPU budget)',
      'Lounge corner'
    ])
    // Extra trailing cells beyond the header are ignored.
    expect(parseStoryBoard(md, 'glanceability')).toEqual([
      { id: 'US-001', title: 'Approval cue', status: 'done' },
      { id: 'US-005', title: 'Detail panel', status: 'done' }
    ])
  })

  it('falls back to the first Story Board heading when no board names the epic', () => {
    const md = fixture('status-repo-style.md.txt')
    expect(parseStoryBoard(md, 'maintenance')?.[0]?.title).toBe(
      "Whiteboard shows a 10x project's phase"
    )
    expect(parseStoryBoard(md, '—')).toHaveLength(4)
    // A prefix of an epic name is not that epic.
    expect(parseStoryBoard(md, 'office')).toHaveLength(4)
  })

  it('tolerates drift: hyphen, case, prose before the table, other column order, aligned separator', () => {
    expect(parseStoryBoard(fixture('status-drift.md.txt'), 'maintenance')).toEqual([
      { id: 'M-001', title: 'Fix the clock', status: 'open' },
      { id: 'M-002', title: 'Bump deps', status: 'done' }
    ])
  })

  it('matches an em dash, an en dash and a hyphen', () => {
    for (const dash of ['—', '–', '-']) {
      const md = [
        table(`## Story Board ${dash} other`, ['| X-1 | other | todo |']),
        '',
        table(`## Story Board ${dash} mine`, ['| M-1 | mine | done |'])
      ].join('\n')
      expect(parseStoryBoard(md, 'mine')).toEqual([{ id: 'M-1', title: 'mine', status: 'done' }])
    }
  })

  it('handles CRLF line endings', () => {
    expect(parseStoryBoard(fixture('status-crlf.md.txt'), 'tenx-board')).toEqual([
      { id: 'US-001', title: 'Windows line endings', status: 'done' },
      { id: 'US-002', title: 'Second row', status: 'todo' }
    ])
  })

  it('is undefined without a recognisable board (no heading, no table, wrong header)', () => {
    expect(parseStoryBoard(fixture('status-no-table.md.txt'), 'tenx-board')).toBeUndefined()
    expect(parseStoryBoard('', 'tenx-board')).toBeUndefined()
    expect(parseStoryBoard('# Status\n\nnothing here\n', 'tenx-board')).toBeUndefined()
    expect(parseStoryBoard('## Story Board — x\n', 'x')).toBeUndefined()
    expect(
      parseStoryBoard(
        '## Story Board — x\n| Story | Name | State |\n|---|---|---|\n| a | b | c |',
        'x'
      )
    ).toBeUndefined()
    // Level-3 heading or a different title are not story boards.
    expect(parseStoryBoard(table('### Story Board — x', ['| a | b | c |']), 'x')).toBeUndefined()
    expect(parseStoryBoard(table('## Story Boards — x', ['| a | b | c |']), 'x')).toBeUndefined()
  })

  it('a header-only table is an empty board; rows without an id are skipped', () => {
    expect(parseStoryBoard(table('## Story Board — x', []), 'x')).toEqual([])
    expect(parseStoryBoard(table('## Story Board — x', ['|  | no id | todo |']), 'x')).toEqual([])
  })

  it('short rows give empty cells', () => {
    expect(parseStoryBoard(table('## Story Board — x', ['| A-1 |']), 'x')).toEqual([
      { id: 'A-1', title: '', status: '' }
    ])
  })

  it('stops at the first non-table line and keeps at most 40 rows', () => {
    const rows = Array.from({ length: 6000 }, (_, i) => `| US-${i} | Story ${i} | todo |`)
    const big = parseStoryBoard(table('## Story Board — x', rows), 'x')!
    expect(STORY_ROWS_MAX).toBe(40)
    expect(big).toHaveLength(40)
    expect(big.at(-1)!.id).toBe('US-39')
    const stopped = parseStoryBoard(
      table('## Story Board — x', ['| A-1 | a | todo |', '', '| A-2 | b | todo |']),
      'x'
    )
    expect(stopped?.map((r) => r.id)).toEqual(['A-1'])
  })

  it('sanitises and caps every cell: markup stays text, controls/bidi removed, escaped pipes kept', () => {
    const rows = parseStoryBoard(fixture('status-injection.md.txt'), 'tenx-board')!
    expect(rows).toHaveLength(6)
    expect(rows[0]).toEqual({
      id: 'US-001',
      title: '<img src=x onerror=alert(1)><script>alert(2)</script>'.slice(0, TENX_LIMITS.title),
      status: 'done'
    })
    expect(rows[1]).toEqual({ id: 'US-002', title: 'Pipe | inside | title', status: 'in|progress' })
    expect(rows[2]).toEqual({
      id: 'US-003',
      title: 'right-to-left override and zerowidth',
      status: 'todo'
    })
    expect(rows[3]!.title).toHaveLength(TENX_LIMITS.title)
    expect(rows[3]!.status).toHaveLength(TENX_LIMITS.status)
    expect(rows[4]!.id).toHaveLength(TENX_LIMITS.storyId)
    expect(rows[5]).toEqual({ id: 'US-006', title: 'bell[31m red nul sep', status: 'todo' })
    for (const row of rows) {
      for (const text of [row.id, row.title, row.status]) {
        // eslint-disable-next-line no-control-regex
        expect(text).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u200b\u2028\u202e]/)
      }
    }
  })

  it('never throws on hostile input', () => {
    const inputs = [
      '|'.repeat(100_000),
      '## Story Board — x\n' + '|'.repeat(100_000),
      '## Story Board — x\n| Story | Title | Status |\n' + '\\'.repeat(50_000) + '|',
      '## Story Board —\n| Story | Title | Status |\n| a | b | c |',
      '\u0000\u202e## Story Board — x'
    ]
    for (const md of inputs) expect(() => parseStoryBoard(md, 'x')).not.toThrow()
  })

  // TX-US003-M1: heading detection must stay linear (no regex backtracking on hostile lines).
  describe('linear time on hostile lines (TX-US003-M1)', () => {
    const LINE = 256 * 1024
    const fill = (head: string, ch: string, tail: string): string =>
      head + ch.repeat(LINE - head.length - tail.length) + tail
    const hostile: Array<[string, string]> = [
      ['dash + spaces + U+2028', fill('## story board -', ' ', '\u2028x')],
      ['dash + tabs + U+2029', fill('## Story Board —', '\t', '\u2029x')],
      ['spaces before the dash + U+2028', fill('## story board', ' ', '-\u2028x')],
      ['spaces after ## + U+2028', fill('##', ' ', 'story board - \u2028x')],
      ['many dashes + U+2028', fill('## story board ', '-', '\u2028x')],
      ['valid heading padded to 256 KiB', fill('## Story Board — x ', 'y', '')],
      [
        'separator-looking cell',
        fill('## Story Board — x\n| Story | Title | Status |\n|', '-', 'x|')
      ]
    ]
    it.each(hostile)('%s parses in < 100 ms', (_name, line) => {
      const md = `${line}\n| Story | Title | Status |\n| US-001 | t | s |`
      const start = performance.now()
      parseStoryBoard(md, 'x')
      expect(performance.now() - start).toBeLessThan(100)
    })

    it('many hostile heading lines in one 256 KiB file parse in < 100 ms', () => {
      const one = '## story board -' + ' '.repeat(480) + '\u2028x\n'
      const md = one.repeat(Math.floor(LINE / one.length))
      const start = performance.now()
      expect(parseStoryBoard(md, 'x')).toBeUndefined()
      expect(performance.now() - start).toBeLessThan(100)
    })

    it('a heading line longer than 512 chars is not a heading', () => {
      const long = '## Story Board — x ' + 'y'.repeat(600)
      expect(parseStoryBoard(table(long, ['| US-001 | t | s |']), 'x')).toBeUndefined()
    })

    it('accepts exactly the headings the old regex accepted (same name capture)', () => {
      const OLD = /^##[ \t]+story board(?:[ \t]*[—–-][ \t]*(.*))?$/i
      const headings = [
        '## Story Board — tenx-board',
        '## Story Board — tenx-board (Done)',
        '## story board – tenx-board',
        '## STORY BOARD - tenx-board',
        '##\tStory Board\t-\ttenx-board',
        '## Story Board—tenx-board',
        '## Story Board',
        '  ## Story Board  ',
        '## Story Board —',
        '## Story Board — ',
        '## Story Board -- tenx-board',
        '## Story Boards',
        '## Story Board: tenx-board',
        '## Story Board tenx-board',
        '##Story Board — tenx-board',
        '### Story Board — tenx-board',
        '# Story Board — tenx-board',
        '## Story Board — a\u2028b',
        '## Story Board — tenx-board\u2029',
        '## Story Board\u2028— x',
        '\u2028## Story Board — tenx-board'
      ]
      for (const heading of headings) {
        const old = OLD.exec(heading.trim())
        const md = table(heading, ['| US-001 | t | s |'])
        const expected = old ? [{ id: 'US-001', title: 't', status: 's' }] : undefined
        expect(parseStoryBoard(md, 'other'), heading).toEqual(expected)
        if (old && old[1] !== undefined) {
          // The name capture decides the epic match: compare via a decoy board first.
          const epic = old[1].trim().split(/[\s(]/, 1)[0]!
          if (epic === '') continue
          const two = table('## Story Board — decoy', ['| D-1 | d | d |']) + '\n\n' + md
          expect(parseStoryBoard(two, epic)?.[0]?.id, heading).toBe('US-001')
        }
      }
    })
  })
})

// --- bounded read -------------------------------------------------------------------------------

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempProject(): string {
  const root = mkdtempSync(join(tmpdir(), 'pixel-tenx-status-'))
  dirs.push(root)
  mkdirSync(join(root, '.10x'))
  return root
}

describe('readTenxStatus / statTenxStatus', () => {
  it('reads status.md and gives an lstat signature', async () => {
    const root = tempProject()
    writeFileSync(join(root, '.10x', 'status.md'), '# Status\n')
    expect(await readTenxStatus(root)).toEqual({ kind: 'text', text: '# Status\n' })
    const stat = await statTenxStatus(root)
    expect(stat.kind).toBe('file')
  })

  it('refusal matrix: missing, symlink, not regular, hard link, oversized', async () => {
    const root = tempProject()
    const file = join(root, '.10x', 'status.md')
    expect(await readTenxStatus(root)).toEqual({ kind: 'missing' })
    expect(await statTenxStatus(root)).toEqual({ kind: 'missing' })

    writeFileSync(join(root, 'elsewhere.md'), 'secret')
    symlinkSync(join(root, 'elsewhere.md'), file)
    expect(await readTenxStatus(root)).toEqual({ kind: 'refused', reason: 'symlink' })
    expect(await statTenxStatus(root)).toEqual({ kind: 'symlink' })
    rmSync(file)

    mkdirSync(file)
    expect(await readTenxStatus(root)).toMatchObject({ kind: 'refused', reason: 'not-regular' })
    expect(await statTenxStatus(root)).toEqual({ kind: 'not-regular' })
    rmSync(file, { recursive: true })

    writeFileSync(join(root, 'other.md'), 'x')
    linkSync(join(root, 'other.md'), file)
    expect(await readTenxStatus(root)).toEqual({ kind: 'refused', reason: 'hardlink' })
    rmSync(file)

    expect(STATUS_MAX_BYTES).toBe(256 * 1024)
    writeFileSync(file, 'x'.repeat(STATUS_MAX_BYTES))
    expect((await readTenxStatus(root)).kind).toBe('text')
    writeFileSync(file, 'x'.repeat(STATUS_MAX_BYTES + 1))
    expect(await readTenxStatus(root)).toMatchObject({ kind: 'refused', reason: 'too-large' })
  })

  it('drops the text when .10x was swapped during the read (dev/ino re-check)', async () => {
    const root = tempProject()
    writeFileSync(join(root, '.10x', 'status.md'), 'a')
    mkdirSync(join(root, 'other'))
    const swapping: typeof readBoundedFileAsync = async (file, options) => {
      const result = await readBoundedFileAsync(file, options)
      renameSync(join(root, '.10x'), join(root, 'old'))
      renameSync(join(root, 'other'), join(root, '.10x'))
      return result
    }
    expect(await readTenxStatus(root, { read: swapping })).toEqual({ kind: 'changed' })
  })

  it('refuses a .10x owned by another uid without reading', async () => {
    const root = tempProject()
    writeFileSync(join(root, '.10x', 'status.md'), 'a')
    const read = vi.fn(readBoundedFileAsync)
    const other = (process.getuid?.() ?? 0) + 1
    expect(await readTenxStatus(root, { uid: other, read })).toEqual({ kind: 'changed' })
    expect(read).not.toHaveBeenCalled()
  })
})

// --- service ------------------------------------------------------------------------------------

const ROOT = '/Users/secret-user/work/alpha'
const STATE = (epic = 'tenx-board', story: string | null = 'US-002'): string =>
  JSON.stringify({ active_epic: epic, phase: '4', active_story: story, paused: null })
const BOARD = table('## Story Board — tenx-board', [
  '| US-001 | First | done |',
  '| US-002 | Second | in-progress |'
])

interface FakeStatus {
  stat: TenxFileStat['kind']
  mtimeMs: number
  text: string
  read?: TenxRead
}

function fakeService(): {
  service: ReturnType<typeof createTenxBoardService>
  logger: Logger & { lines: string[] }
  statusStats: string[]
  statusReads: string[]
  setState: (text: string) => void
  setStatus: (next: Partial<FakeStatus>) => void
  writeStatus: (text: string) => void
  changes: ReturnType<typeof vi.fn>
} {
  let stateText = STATE()
  let stateMtime = 1
  let status: FakeStatus = { stat: 'file', mtimeMs: 1, text: BOARD }
  const statusStats: string[] = []
  const statusReads: string[] = []
  const lines: string[] = []
  const log =
    (level: string) =>
    (message: string): void => {
      lines.push(`${level} ${message}`)
    }
  const logger = {
    lines,
    debug: log('debug'),
    info: log('info'),
    warn: log('warn'),
    error: log('error')
  }
  const fs: TenxFs = {
    findRoot: async () => ROOT,
    statTenx: async () => ({
      kind: 'dir',
      state: { kind: 'file', signature: { mtimeMs: stateMtime, size: stateText.length, ino: 1 } }
    }),
    readState: async () => ({ kind: 'text', text: stateText }),
    statStatus: async (root) => {
      statusStats.push(root)
      if (status.stat === 'file') {
        return {
          kind: 'file',
          signature: { mtimeMs: status.mtimeMs, size: status.text.length, ino: 2 }
        }
      }
      return status.stat === 'error' ? { kind: 'error', code: 'EIO' } : { kind: status.stat }
    },
    readStatus: async (root) => {
      statusReads.push(root)
      return status.read ?? { kind: 'text', text: status.text }
    }
  }
  const projects = (): ProjectRef[] => [{ cwd: ROOT, firstSeen: 1, sessionIds: ['s1'] }]
  const service = createTenxBoardService({ projects, logger, fs })
  const changes = vi.fn()
  service.onChange(changes)
  return {
    service,
    logger,
    statusStats,
    statusReads,
    changes,
    setState: (text) => {
      stateText = text
      stateMtime++
    },
    setStatus: (next) => {
      status = { ...status, ...next }
    },
    writeStatus: (text) => {
      status = { ...status, text, mtimeMs: status.mtimeMs + 1, read: undefined }
    }
  }
}

const project = (service: { board: () => TenxBoard | undefined }): TenxProject =>
  service.board()!.projects[0]!

const warns = (logger: { lines: string[] }): string[] =>
  logger.lines.filter((line) => line.startsWith('warn'))

describe('TenxBoardService story board', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('carries the story rows and the active story from state.json', async () => {
    const { service } = fakeService()
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(project(service)).toMatchObject({
      status: 'ok',
      story: 'US-002',
      activeStory: 'US-002',
      stories: [
        { id: 'US-001', title: 'First', status: 'done' },
        { id: 'US-002', title: 'Second', status: 'in-progress' }
      ]
    })
  })

  it('no active story → no activeStory', async () => {
    const { service, setState } = fakeService()
    setState(STATE('tenx-board', null))
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(project(service).story).toBe('—')
    expect('activeStory' in project(service)).toBe(false)
  })

  it('never touches status.md while hidden', async () => {
    const { service, statusStats, statusReads } = fakeService()
    await service.refreshNow()
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 5)
    expect(statusStats).toEqual([])
    expect(statusReads).toEqual([])
  })

  it('a status.md change alone updates the board within 3 s; unchanged → no re-read', async () => {
    const { service, statusStats, statusReads, writeStatus, changes } = fakeService()
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(statusReads).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 2)
    expect(statusStats).toHaveLength(3)
    expect(statusReads).toHaveLength(1)
    const before = changes.mock.calls.length
    const published = service.board()
    writeStatus(table('## Story Board — tenx-board', ['| US-001 | First | done |']))
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    expect(statusReads).toHaveLength(2)
    expect(project(service).stories).toEqual([{ id: 'US-001', title: 'First', status: 'done' }])
    expect(changes.mock.calls.length).toBe(before + 1)
    // The previously published board was not mutated in place.
    expect(published!.projects[0]!.stories).toHaveLength(2)
  })

  it('a change of the active epic re-reads status.md and picks that epic’s board', async () => {
    const { service, statusReads, writeStatus, setState } = fakeService()
    writeStatus(
      [BOARD, '', table('## Story Board — other (Done)', ['| O-1 | Other story | done |'])].join(
        '\n'
      )
    )
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(project(service).stories).toHaveLength(2)
    setState(STATE('other', 'O-1'))
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    expect(statusReads).toHaveLength(2)
    expect(project(service)).toMatchObject({
      epic: 'other',
      activeStory: 'O-1',
      stories: [{ id: 'O-1', title: 'Other story', status: 'done' }]
    })
  })

  it('missing or board-less status.md → stories undefined, row ok, nothing logged', async () => {
    const { service, logger, setStatus, writeStatus } = fakeService()
    setStatus({ stat: 'missing' })
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(project(service).status).toBe('ok')
    expect('stories' in project(service)).toBe(false)
    setStatus({ stat: 'file' })
    writeStatus('# Status\n\nno board\n')
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    expect(project(service).status).toBe('ok')
    expect(project(service).stories).toBeUndefined()
    expect(warns(logger)).toEqual([])
    // Recovers on change.
    writeStatus(BOARD)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    expect(project(service).stories).toHaveLength(2)
  })

  it('refusals: stories undefined, row ok, one status-* line per kind, recovery resets', async () => {
    const { service, logger, setStatus, writeStatus, statusReads } = fakeService()
    setStatus({ read: { kind: 'refused', reason: 'too-large', bytes: 300_000 } })
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(project(service).status).toBe('ok')
    expect(project(service).stories).toBeUndefined()
    expect(warns(logger)).toEqual(['warn tenx board status-too-large for project alpha'])
    // A refused file waits for a signature change.
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 3)
    expect(statusReads).toHaveLength(1)
    expect(warns(logger)).toHaveLength(1)

    setStatus({ stat: 'symlink' })
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 2)
    setStatus({ stat: 'not-regular' })
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    setStatus({ stat: 'file', mtimeMs: 50, read: { kind: 'changed' } })
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 2)
    setStatus({ read: { kind: 'refused', reason: 'hardlink' } })
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    setStatus({ read: { kind: 'refused', reason: 'foreign' } })
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    expect(warns(logger)).toEqual([
      'warn tenx board status-too-large for project alpha',
      'warn tenx board status-symlink for project alpha',
      'warn tenx board status-not-regular for project alpha',
      'warn tenx board status-changed for project alpha',
      'warn tenx board status-hardlink for project alpha'
    ])
    expect(project(service).status).toBe('ok')
    expect(project(service).stories).toBeUndefined()

    writeStatus(BOARD)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    expect(project(service).stories).toHaveLength(2)
    setStatus({ mtimeMs: 99, read: { kind: 'refused', reason: 'too-large' } })
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    expect(warns(logger)).toHaveLength(6)
  })

  it('transient open errors are retried every tick, logged once', async () => {
    const { service, logger, setStatus, statusReads } = fakeService()
    setStatus({ read: { kind: 'refused', reason: 'open-error', code: 'EACCES' } })
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS * 2)
    expect(statusReads).toHaveLength(3)
    expect(warns(logger)).toEqual(['warn tenx board status-open-error for project alpha'])
  })

  it('a state.json failure makes the row unknown without stories; recovery brings them back', async () => {
    const { service, setState } = fakeService()
    service.setVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    setState('{')
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    expect(project(service).status).toBe('unknown')
    expect('stories' in project(service)).toBe(false)
    setState(STATE())
    await vi.advanceTimersByTimeAsync(TENX_POLL_MS)
    expect(project(service).stories).toHaveLength(2)
  })

  it('worst-case snapshot stays small: 4 projects × 40 rows of capped strings', async () => {
    const long = (n: number): string => 'W'.repeat(n + 20)
    const rows = Array.from(
      { length: 60 },
      (_, i) =>
        `| ${i}${long(TENX_LIMITS.storyId)} | ${long(TENX_LIMITS.title)} | ${long(TENX_LIMITS.status)} |`
    )
    const stories = parseStoryBoard(table('## Story Board — x', rows), 'x')!
    expect(stories).toHaveLength(40)
    const board: TenxBoard = {
      projects: Array.from({ length: 4 }, (_, i) => ({
        key: `p${i}`,
        project: 'P'.repeat(TENX_LIMITS.project),
        status: 'ok' as const,
        epic: 'E'.repeat(TENX_LIMITS.epic),
        phase: 'integration',
        phaseLabel: 'integ',
        story: 'S'.repeat(TENX_LIMITS.storyId),
        paused: { epic: 'E'.repeat(TENX_LIMITS.epic), phaseLabel: 'P4 build', story: 'S' },
        stories,
        activeStory: 'S'.repeat(TENX_LIMITS.storyId)
      }))
    }
    const json = JSON.stringify(toSnapshot({ sessions: {}, updatedAt: 1 }, () => false, board).tenx)
    // ≈ 6.4 KiB per project; ADR-008 estimated ~10 KiB, the true worst case is ~25 KiB.
    expect(json.length).toBeLessThanOrEqual(28 * 1024)
  })
})

describe('TenxBoardService story board on the real filesystem', () => {
  it('reads a real project, refuses an oversized status.md, recovers on change, never leaks the path', async () => {
    const root = tempProject()
    writeFileSync(join(root, '.10x', 'state.json'), STATE())
    writeFileSync(join(root, '.10x', 'status.md'), fixture('status-repo-style.md.txt'))
    const lines: string[] = []
    const logger = {
      debug: () => {},
      info: () => {},
      error: () => {},
      warn: (message: string) => {
        lines.push(message)
      }
    }
    const fs: TenxFs = { ...defaultTenxFs, findRoot: async () => root }
    const service = createTenxBoardService({
      projects: () => [{ cwd: root, firstSeen: 1, sessionIds: ['s'] }],
      logger,
      fs
    })
    service.setVisible(true)
    await service.refreshNow()
    expect(project(service).stories?.map((r) => r.status)).toEqual([
      'done',
      'done',
      'in-progress',
      'todo'
    ])
    expect(project(service).activeStory).toBe('US-002')

    writeFileSync(join(root, '.10x', 'status.md'), 'x'.repeat(STATUS_MAX_BYTES + 10))
    await service.refreshNow()
    expect(project(service).status).toBe('ok')
    expect(project(service).stories).toBeUndefined()
    expect(lines).toEqual([expect.stringMatching(/^tenx board status-too-large for project /)])

    writeFileSync(join(root, '.10x', 'status.md'), fixture('status-crlf.md.txt'))
    await service.refreshNow()
    expect(project(service).stories).toHaveLength(2)
    const json = JSON.stringify(service.board())
    expect(json).not.toContain(root)
    expect(json).not.toContain('/')
    service.stop()
  })
})

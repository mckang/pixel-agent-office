// Recorder on the real ingest path: hostile events never reach the store (replay US-001 AC2,
// AC6) and the 202 never waits on the disk (AC3, SLO-4).
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EventBus } from '../../src/main/eventBus'
import { silentLogger } from '../../src/main/logger'
import { createRecorder, type Recorder, type RecordingIo } from '../../src/main/replay/writer'
import { createEventServer, type EventServer } from '../../src/main/server'

const TOKEN = 'b2'.repeat(32)

let base: string
let dir: string
const servers: EventServer[] = []
const recorders: Recorder[] = []

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'pixel-replay-ingest-'))
  dir = join(base, 'recordings')
})

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop()))
  await Promise.all(recorders.splice(0).map((recorder) => recorder.stop()))
  rmSync(base, { recursive: true, force: true })
})

function post(port: number, body: unknown): Promise<{ status: number; ms: number }> {
  const data = JSON.stringify(body)
  const started = performance.now()
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/events',
        agent: false,
        headers: {
          Host: `127.0.0.1:${port}`,
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(data)),
          'X-Pixel-Office-Token': TOKEN
        }
      },
      (res) => {
        res.resume()
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, ms: performance.now() - started })
        )
      }
    )
    req.on('error', reject)
    req.end(data)
  })
}

async function start(io?: RecordingIo): Promise<{ port: number; recorder: Recorder }> {
  const bus = new EventBus()
  const recorder = createRecorder({ dir, logger: silentLogger, ...(io && { io }) })
  recorders.push(recorder)
  bus.on('event', (event) => recorder.record(event))
  const server = createEventServer({
    port: 0,
    token: TOKEN,
    version: '0.0.0',
    onEvent: (event) => bus.emit('event', event)
  })
  servers.push(server)
  const status = await server.start()
  if (status.tcp.state !== 'listening') throw new Error('server did not start')
  return { port: status.tcp.port, recorder }
}

const SECRETS = [
  'rm -rf',
  'npm',
  'TOPSECRETPROMPT',
  'victim',
  '/Users',
  '/etc',
  'shadow',
  'sk-ant-api03',
  'ghp_',
  'hunter2',
  'transcript',
  'id_rsa',
  'Claude needs',
  'RUN-TASK-TEXT',
  'APPROVAL-PREVIEW',
  'RUN-RESULT',
  'secret',
  'target',
  'example.com',
  '‮',
  '⁦',
  '​'
]

describe('hostile events (AC2, AC6)', () => {
  it('writes none of the commands, paths, prompts, tool inputs or bidi text it was sent', async () => {
    const { port, recorder } = await start()
    const hostile: Array<Record<string, unknown>> = [
      {
        hook_event_name: 'SessionStart',
        session_id: 'sess-1',
        cwd: '/Users/victim/private/proj‮exe',
        transcript_path: '/Users/victim/.claude/transcript.jsonl',
        source: 'startup'
      },
      {
        hook_event_name: 'UserPromptSubmit',
        session_id: 'sess-1',
        cwd: '/Users/victim/private/proj',
        prompt: 'TOPSECRETPROMPT RUN-TASK-TEXT password=hunter2'
      },
      {
        hook_event_name: 'PreToolUse',
        session_id: 'sess-1',
        cwd: '/Users/victim/private/proj',
        tool_name: 'Bash',
        tool_use_id: 'toolu_1',
        tool_input: { command: 'rm -rf /Users/victim && npm publish --otp sk-ant-api03-xyz' }
      },
      {
        hook_event_name: 'PostToolUse',
        session_id: 'sess-1',
        tool_name: 'Read',
        tool_use_id: 'toolu_2',
        tool_input: { file_path: '/etc/shadow' },
        tool_response: { content: 'ghp_abcdef id_rsa RUN-RESULT' }
      },
      {
        hook_event_name: 'PreToolUse',
        session_id: 'sess-1',
        tool_name: 'WebFetch',
        tool_input: { url: 'https://example.com/secret?token=hunter2' }
      },
      {
        hook_event_name: 'Notification',
        session_id: 'sess-1',
        notification_type: 'permission_prompt',
        message: 'Claude needs your permission to use Bash APPROVAL-PREVIEW'
      },
      {
        hook_event_name: 'PreToolUse',
        session_id: '/Users/victim/secret-session',
        tool_name: 'Edit',
        tool_input: { file_path: '/Users/victim/secret.env' }
      },
      {
        hook_event_name: 'PreToolUse',
        session_id: 'sess-2',
        agent_id: 'agent⁦x',
        agent_type: 'rm -rf /',
        tool_name: '/bin/sh​',
        permission_mode: 'bypass /etc',
        tool_input: { command: 'cat /etc/shadow' }
      },
      { hook_event_name: 'Stop', session_id: 'sess-1', last_assistant_message: 'secret answer' }
    ]
    for (const body of hostile) expect((await post(port, body)).status).toBe(202)
    await recorder.stop()
    const names = readdirSync(dir)
    expect(names).toHaveLength(1)
    const text = readFileSync(join(dir, names[0]!), 'utf8')
    for (const secret of SECRETS) expect(text, secret).not.toContain(secret)
    const records = text
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    // The hostile session id is dropped; every other accepted event is recorded.
    expect(records).toHaveLength(hostile.length - 1)
    for (const record of records) {
      for (const key of Object.keys(record)) {
        expect(['t', 'k', 's', 'p', 'a', 'at', 'tool', 'u', 'n', 'pm']).toContain(key)
      }
    }
    expect(records[0]).toMatchObject({ k: 'SessionStart', s: 'sess-1', p: 'projexe' })
    expect(records[2]).toMatchObject({ k: 'PreToolUse', tool: 'Bash', u: 'toolu_1', p: 'proj' })
    expect(records[5]).toMatchObject({ k: 'Notification', n: 'permission_prompt' })
    expect(records[6]).toEqual({
      t: expect.any(Number),
      k: 'PreToolUse',
      s: 'sess-2',
      p: '',
      a: 'agentx'
    })
  })
})

describe('SLO-4: the 202 never waits on the disk (AC3)', () => {
  const event = (i: number): Record<string, unknown> => ({
    hook_event_name: 'PreToolUse',
    session_id: `s-${i % 4}`,
    cwd: '/w/proj',
    tool_name: 'Read',
    tool_use_id: `toolu_${i}`
  })

  async function latencies(port: number, n: number): Promise<number[]> {
    const out: number[] = []
    for (let i = 0; i < n; i++) {
      const reply = await post(port, event(i))
      expect(reply.status).toBe(202)
      out.push(reply.ms)
    }
    return out.sort((a, b) => a - b)
  }

  const p95 = (sorted: number[]): number => sorted[Math.floor(sorted.length * 0.95)]!

  it('keeps /events p95 when the disk hangs forever or every write fails', async () => {
    const baseline = await start()
    await latencies(baseline.port, 20) // warm-up
    const normal = p95(await latencies(baseline.port, 200))

    let opened = 0
    const hung = await start({
      ensureDir: async () => {},
      openDay: () => {
        opened++
        return new Promise(() => {})
      }
    })
    await latencies(hung.port, 20)
    // > 128 records: the batch flush fires and parks on the hung disk while posts continue.
    const blocked = p95(await latencies(hung.port, 400))
    expect(opened).toBe(1)
    expect(hung.recorder.writer.enabled).toBe(true)
    expect(hung.recorder.writer.queued).toBeGreaterThan(0)

    const failing = await start({
      ensureDir: async () => {
        throw Object.assign(new Error('EIO'), { code: 'EIO' })
      },
      openDay: () => new Promise(() => {})
    })
    const failed = p95(await latencies(failing.port, 200))
    expect(failing.recorder.writer.enabled).toBe(false)

    // Same budget as the existing ingest timing gates: within a few ms of the baseline.
    expect(blocked).toBeLessThan(Math.max(normal * 3, normal + 10))
    expect(failed).toBeLessThan(Math.max(normal * 3, normal + 10))
  })
})

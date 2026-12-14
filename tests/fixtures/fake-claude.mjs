#!/usr/bin/env node
// Fake `claude` CLI for unit and E2E tests (command-center, design §7): never calls a model.
// `--version` prints FAKE_CLAUDE_VERSION (default "2.1.339 (Claude Code)"). Otherwise it reads
// the prompt (the argument after `--`, else the last positional) and plays a stream-json
// scenario chosen by FAKE_CLAUDE_SCENARIO:
//   success (default)  init, assistant text, result (FAKE_CLAUDE_RESULT), exit 0
//   stream             a realistic stream-json run (INT-4, real-CLI M3): hook system messages,
//                      init, assistant text + tool_use, user tool_result, assistant text,
//                      result (FAKE_CLAUDE_RESULT), exit 0; nothing over-long or invalid
//   fail               init, error result (is_error, no `result` text), exit 1
//   no-init            result only, exit 0
//   noisy              non-JSON lines, an over-long line, a partial line split across writes,
//                      then init + result, exit 0
//   crash              no output, exit FAKE_CLAUDE_EXIT_CODE (default 2)
//   hang               init, then waits (until signalled)
//   hang-child         like hang, plus a `sleep` child in the same process group
//   ignore-term        like hang, but ignores SIGTERM (only SIGKILL ends it)
//   child-ignore-term  like hang (the CLI exits on SIGTERM), plus a TERM-proof node child in the
//                      same process group (QA re-verify F1: only the group SIGKILL ends it)
//   bg-ignore-term     a TERM-proof node child left in the group (stdio detached), then init +
//                      result, exit 0 (QA re-verify F1: a finished run's background job)
//   child-holds-pipes  like child-ignore-term, but the TERM-proof child inherits stdout/stderr
//                      (QA US-004: the leader exits, a descendant keeps the pipes open)
//                      These children exit by themselves after 60 s as a safety net.
//   permission         init, then runs the PermissionRequest command hook from the `--settings`
//                      JSON (US-003) with `/bin/sh -c`, a fixture payload on stdin, the run's env;
//                      FAKE_CLAUDE_PERMISSION_COUNT (default 1) hooks at once; records each
//                      hook's stdout decision ({behavior, message?} or null for no output) as
//                      `decisions`, then a result "allowed" / "denied: <message>" per request
//                      (joined by "; "), exit 0. FAKE_CLAUDE_PERMISSION_TOOL (default Bash) and
//                      FAKE_CLAUDE_PERMISSION_INPUT (JSON, default {"command":"ls -la"}) shape the
//                      payload; FAKE_CLAUDE_PERMISSION_PAYLOAD (JSON) replaces it entirely.
//                      Like the real CLI 2.1.339 (INT-3, real-CLI M2) the payload has no
//                      `tool_use_id` (but a `prompt_id`); FAKE_CLAUDE_PERMISSION_TOOL_USE_ID
//                      =per-request adds `toolu_fake_<n>` per request, =same one shared id.
//                      FAKE_CLAUDE_PERMISSION_GATE_DIR=<dir> (INT-1, sec CC-US003-L4): before
//                      asking, waits for `<dir>/<runId>.ask` (ask as above) or
//                      `<dir>/<runId>.churn`: first FAKE_CLAUDE_CHURN_CYCLES (default 8) requests
//                      that are each dropped after FAKE_CLAUDE_CHURN_MS (default 300 ms) by
//                      killing the hook's process group (the app cancels them, the card goes
//                      away), 150 ms apart, then asks as above. Dropped requests are not recorded.
// FAKE_CLAUDE_SESSION_ID sets the session id (`per-run`: derived from the pid);
// FAKE_CLAUDE_DELAY_MS spaces the messages.
// FAKE_CLAUDE_RECORD=<file> writes {argv, cwd, runId, prompt, pid, childPid?} there as JSON;
// FAKE_CLAUDE_RECORD_DIR=<dir> writes the same to <dir>/<pid>.json (one file per run).
// FAKE_CLAUDE_HOLD_FILE=<file>: success / fail wait after init until that file exists (E2E posts
// the run's hook events meanwhile, then creates it to let the run finish).
// Plain JS (run directly by node): there are no return types to declare.
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { spawn } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
const env = process.env

if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write(`${env.FAKE_CLAUDE_VERSION ?? '2.1.339 (Claude Code)'}\n`)
  process.exit(0)
}

const dashDash = args.indexOf('--')
const prompt = dashDash >= 0 ? args[dashDash + 1] : args.at(-1)
const scenario = env.FAKE_CLAUDE_SCENARIO ?? 'success'
// QA US-003: FAKE_CLAUDE_SESSION_ID=per-run gives each run its own session id (from its pid), so
// two runs started from one app get two characters.
const sessionId =
  env.FAKE_CLAUDE_SESSION_ID === 'per-run'
    ? `cccccccc-2222-4333-8444-${String(process.pid).padStart(12, '0')}`
    : (env.FAKE_CLAUDE_SESSION_ID ?? '11111111-2222-4333-8444-555555555555')
const delay = Number(env.FAKE_CLAUDE_DELAY_MS ?? 0) || 0
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const record = (extra = {}) => {
  const files = [
    env.FAKE_CLAUDE_RECORD,
    env.FAKE_CLAUDE_RECORD_DIR && join(env.FAKE_CLAUDE_RECORD_DIR, `${process.pid}.json`)
  ].filter(Boolean)
  const body = JSON.stringify({
    argv: args,
    cwd: process.cwd(),
    runId: env.PIXEL_OFFICE_RUN_ID ?? null,
    runSecretLength: env.PIXEL_OFFICE_RUN_SECRET?.length ?? 0,
    prompt,
    pid: process.pid,
    ...extra
  })
  for (const file of files) writeFileSync(file, body)
}

const send = async (message) => {
  process.stdout.write(`${JSON.stringify(message)}\n`)
  if (delay) await sleep(delay)
}

const init = () =>
  send({
    type: 'system',
    subtype: 'init',
    session_id: sessionId,
    cwd: process.cwd(),
    tools: ['Bash', 'Read', 'Edit'],
    model: 'fake',
    permissionMode: 'default'
  })

const assistant = (text) =>
  send({
    type: 'assistant',
    session_id: sessionId,
    message: { role: 'assistant', content: [{ type: 'text', text }] }
  })

const result = (fields) =>
  send({
    type: 'result',
    session_id: sessionId,
    duration_ms: 10,
    num_turns: 1,
    ...fields
  })

const holdUntilReleased = async () => {
  const file = env.FAKE_CLAUDE_HOLD_FILE
  if (!file) return
  while (!existsSync(file)) await sleep(50)
}

// Exit codes are set, not forced: stdout to a pipe is async on macOS and must drain first.
const waitForever = () => setInterval(() => {}, 60_000)

const settingsHook = () => {
  const at = args.indexOf('--settings')
  if (at < 0) return undefined
  try {
    return JSON.parse(args[at + 1]).hooks.PermissionRequest[0].hooks[0]
  } catch {
    return undefined
  }
}

/** `tool_use_id` only when asked for: the real CLI's PermissionRequest has none (M2). */
const toolUseIdField = (index) => {
  const mode = env.FAKE_CLAUDE_PERMISSION_TOOL_USE_ID
  if (mode === 'per-request') return { tool_use_id: `toolu_fake_${index}` }
  if (mode === 'same') return { tool_use_id: 'toolu_fake_same' }
  return {}
}

const permissionPayload = (index) => {
  if (env.FAKE_CLAUDE_PERMISSION_PAYLOAD) return env.FAKE_CLAUDE_PERMISSION_PAYLOAD
  return JSON.stringify({
    session_id: sessionId,
    transcript_path: '/tmp/fake-transcript.jsonl',
    cwd: process.cwd(),
    permission_mode: 'default',
    hook_event_name: 'PermissionRequest',
    tool_name: env.FAKE_CLAUDE_PERMISSION_TOOL ?? 'Bash',
    tool_input: JSON.parse(env.FAKE_CLAUDE_PERMISSION_INPUT ?? '{"command":"ls -la"}'),
    ...toolUseIdField(index),
    prompt_id: `prompt_fake_${process.pid}`,
    effort: 'medium',
    permission_suggestions: [{ type: 'addRules', behavior: 'allow', destination: 'session' }]
  })
}

/** Runs the hook like Claude Code: `sh -c`, payload on stdin, its stdout parsed as a decision. */
const runPermissionHook = (hook, index) =>
  new Promise((resolve) => {
    if (!hook || typeof hook.command !== 'string') return resolve(null)
    const child = spawn('/bin/sh', ['-c', hook.command], { stdio: ['pipe', 'pipe', 'ignore'] })
    let out = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => (out += chunk))
    child.stdin.on('error', () => undefined)
    child.on('error', () => resolve(null))
    child.on('close', () => {
      try {
        const decision = JSON.parse(out).hookSpecificOutput.decision
        resolve(decision ?? null)
      } catch {
        resolve(null)
      }
    })
    child.stdin.end(permissionPayload(index))
  })

/** The hook's process group, while a churned request is held (killed on exit too). */
let churning
process.on('exit', () => {
  if (churning) {
    try {
      process.kill(-churning, 'SIGKILL')
    } catch {
      // already gone
    }
  }
})

/** One request dropped mid-wait: the hook (and its curl) is killed after `holdMs`. */
const churnOnce = async (hook, index, holdMs) => {
  if (!hook || typeof hook.command !== 'string') return
  const child = spawn('/bin/sh', ['-c', hook.command], {
    stdio: ['pipe', 'ignore', 'ignore'],
    detached: true
  })
  churning = child.pid
  child.stdin.on('error', () => undefined)
  child.stdin.end(permissionPayload(index))
  const closed = new Promise((resolve) => child.on('close', resolve))
  await sleep(holdMs)
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    // already gone
  }
  await closed
  churning = undefined
}

/** FAKE_CLAUDE_PERMISSION_GATE_DIR: waits for this run's `.ask` / `.churn` file, churns if asked. */
const permissionGate = async (hook) => {
  const dir = env.FAKE_CLAUDE_PERMISSION_GATE_DIR
  const runId = env.PIXEL_OFFICE_RUN_ID
  if (!dir || !runId) return
  const ask = join(dir, `${runId}.ask`)
  const churn = join(dir, `${runId}.churn`)
  while (!existsSync(ask) && !existsSync(churn)) await sleep(50)
  if (!existsSync(churn)) return
  const cycles = Math.max(1, Number(env.FAKE_CLAUDE_CHURN_CYCLES ?? 8) || 8)
  const holdMs = Math.max(50, Number(env.FAKE_CLAUDE_CHURN_MS ?? 300) || 300)
  for (let i = 0; i < cycles; i++) {
    await churnOnce(hook, 100 + i, holdMs)
    await sleep(150)
  }
}

async function main() {
  switch (scenario) {
    case 'permission': {
      record()
      await init()
      const hook = settingsHook()
      await permissionGate(hook)
      const count = Math.max(1, Number(env.FAKE_CLAUDE_PERMISSION_COUNT ?? 1) || 1)
      const decisions = await Promise.all(
        Array.from({ length: count }, (_, i) => runPermissionHook(hook, i))
      )
      record({ decisions, hookTimeout: hook?.timeout ?? null })
      const text = decisions
        .map((d) => (d?.behavior === 'allow' ? 'allowed' : `denied: ${d?.message ?? 'no answer'}`))
        .join('; ')
      await result({ subtype: 'success', is_error: false, result: text })
      process.exitCode = 0
      break
    }
    case 'crash':
      record()
      process.exit(Number(env.FAKE_CLAUDE_EXIT_CODE ?? 2))
      break
    case 'fail':
      record()
      await init()
      await holdUntilReleased()
      await result({ subtype: 'error_during_execution', is_error: true })
      process.exitCode = 1
      break
    case 'stream': {
      // Shapes as `claude -p --output-format stream-json --verbose` prints them (trimmed).
      record()
      await send({
        type: 'system',
        subtype: 'hook_started',
        hook_name: 'SessionStart:startup',
        session_id: sessionId
      })
      await send({
        type: 'system',
        subtype: 'hook_response',
        hook_name: 'SessionStart:startup',
        exit_code: 0,
        session_id: sessionId
      })
      await init()
      await assistant('Let me check the folder.')
      await send({
        type: 'assistant',
        session_id: sessionId,
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_s1', name: 'Bash', input: { command: 'ls' } }]
        }
      })
      await send({
        type: 'user',
        session_id: sessionId,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_s1', content: 'README.md' }]
        }
      })
      await assistant('The folder has a README.')
      await result({ subtype: 'success', is_error: false, result: env.FAKE_CLAUDE_RESULT ?? 'ok' })
      process.exitCode = 0
      break
    }
    case 'no-init':
      record()
      await result({ subtype: 'success', is_error: false, result: 'done without init' })
      process.exitCode = 0
      break
    case 'noisy': {
      record()
      process.stdout.write('not json at all\n')
      process.stdout.write(`${'x'.repeat(Number(env.FAKE_CLAUDE_LONG_LINE ?? 1024))}\n`)
      const line = JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId })
      process.stdout.write(line.slice(0, 10))
      await sleep(20)
      process.stdout.write(`${line.slice(10)}\n`)
      await result({ subtype: 'success', is_error: false, result: env.FAKE_CLAUDE_RESULT ?? 'ok' })
      process.exitCode = 0
      break
    }
    case 'child-ignore-term':
    case 'child-holds-pipes':
    case 'bg-ignore-term': {
      const child = spawn(
        process.execPath,
        ['-e', "process.on('SIGTERM',()=>{});setTimeout(()=>process.exit(0),60000)"],
        // child-holds-pipes (QA US-004): the child inherits stdout/stderr, so the pipes stay
        // open after the leader exits on TERM, until the group SIGKILL.
        { stdio: scenario === 'child-holds-pipes' ? ['ignore', 'inherit', 'inherit'] : 'ignore' }
      )
      record({ childPid: child.pid })
      if (scenario === 'bg-ignore-term') {
        child.unref()
        await init()
        await result({ subtype: 'success', is_error: false, result: 'left a job behind' })
        process.exitCode = 0
      } else {
        await init()
        waitForever()
      }
      break
    }
    case 'hang':
    case 'hang-child':
    case 'ignore-term': {
      if (scenario === 'ignore-term') process.on('SIGTERM', () => {})
      let childPid
      if (scenario === 'hang-child') {
        const child = spawn('sleep', ['30'], { stdio: 'ignore' })
        childPid = child.pid
      }
      record(childPid ? { childPid } : {})
      await init()
      waitForever()
      break
    }
    default:
      record()
      await init()
      await holdUntilReleased()
      await assistant('Working on it.')
      await result({
        subtype: 'success',
        is_error: false,
        result: env.FAKE_CLAUDE_RESULT ?? 'All done.'
      })
      process.exitCode = 0
  }
}

void main()

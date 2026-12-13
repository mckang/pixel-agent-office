#!/usr/bin/env node
// Fake `claude` CLI for unit and E2E tests (command-center, design §7): never calls a model.
// `--version` prints FAKE_CLAUDE_VERSION (default "2.1.339 (Claude Code)"). Otherwise it reads
// the prompt (the argument after `--`, else the last positional) and plays a stream-json
// scenario chosen by FAKE_CLAUDE_SCENARIO:
//   success (default)  init, assistant text, result (FAKE_CLAUDE_RESULT), exit 0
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
// FAKE_CLAUDE_SESSION_ID sets the session id; FAKE_CLAUDE_DELAY_MS spaces the messages.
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
const sessionId = env.FAKE_CLAUDE_SESSION_ID ?? '11111111-2222-4333-8444-555555555555'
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

async function main() {
  switch (scenario) {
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

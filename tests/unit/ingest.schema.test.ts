// event-ingest US-002 AC2–AC7: allowlist schema, sanitizing, targets, hostile input.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseEventBody } from '../../src/main/ingest/parse'
import { LIMITS, sanitizeDisplay, targetOf, toIngestEvent } from '../../src/main/ingest/schema'
import { KNOWN_HOOK_EVENTS, type IngestEvent } from '../../src/shared/types'

const FIXTURES = join(import.meta.dirname, '..', 'fixtures', 'hooks')
const T = 1_764_806_400_000

/** Reads a fixture through the real parser, so `__proto__` keys stay own data properties. */
function raw(name: string): Record<string, unknown> {
  const parsed = parseEventBody(readFileSync(join(FIXTURES, `${name}.json`), 'utf8'))
  if (!parsed.ok) throw new Error(`fixture ${name}: ${parsed.error}`)
  return parsed.value
}

function accept(input: unknown): IngestEvent {
  const result = toIngestEvent(input, T)
  if (!result.ok) throw new Error(`rejected: ${result.error}`)
  return result.event
}

const SESSION = '8f2c1a7e-3b4d-4e5f-9a6b-1c2d3e4f5a6b'
const base = { sessionId: SESSION, project: 'acme-api', permissionMode: 'default', receivedAt: T }
const realistic = readdirSync(FIXTURES)
  .filter((file) => !file.startsWith('hostile-'))
  .map((file) => file.replace(/\.json$/, ''))

/** Approximate heap cost: 2 bytes per UTF-16 unit of every string, 8 per number. */
function approxBytes(event: IngestEvent): number {
  return Object.entries(event).reduce(
    (sum, [key, value]) =>
      sum + key.length * 2 + (typeof value === 'string' ? value.length * 2 : 8),
    0
  )
}

describe('toIngestEvent: realistic payloads (AC2, AC7)', () => {
  it.each<[string, IngestEvent]>([
    ['session-start', { kind: 'SessionStart', name: 'SessionStart', ...base }],
    ['session-end', { kind: 'SessionEnd', name: 'SessionEnd', ...base }],
    ['user-prompt-submit', { kind: 'UserPromptSubmit', name: 'UserPromptSubmit', ...base }],
    [
      'pre-tool-use-bash',
      {
        kind: 'PreToolUse',
        name: 'PreToolUse',
        ...base,
        tool: 'Bash',
        toolUseId: 'toolu_01BashAAAA',
        target: 'npm test'
      }
    ],
    [
      'post-tool-use-bash',
      {
        kind: 'PostToolUse',
        name: 'PostToolUse',
        ...base,
        tool: 'Bash',
        toolUseId: 'toolu_01BashAAAA',
        target: 'npm test'
      }
    ],
    [
      'pre-tool-use-edit',
      {
        kind: 'PreToolUse',
        name: 'PreToolUse',
        ...base,
        tool: 'Edit',
        toolUseId: 'toolu_01EditBBBB',
        target: 'invoice.ts'
      }
    ],
    [
      'post-tool-use-failure-read',
      {
        kind: 'PostToolUseFailure',
        name: 'PostToolUseFailure',
        ...base,
        tool: 'Read',
        toolUseId: 'toolu_01ReadCCCC',
        target: '.env'
      }
    ],
    [
      'pre-tool-use-webfetch',
      {
        kind: 'PreToolUse',
        name: 'PreToolUse',
        ...base,
        tool: 'WebFetch',
        toolUseId: 'toolu_01WebFDDDD',
        target: 'docs.example.com:8443'
      }
    ],
    [
      'pre-tool-use-websearch',
      {
        kind: 'PreToolUse',
        name: 'PreToolUse',
        ...base,
        tool: 'WebSearch',
        toolUseId: 'toolu_01WebSEEEE',
        target: '(search)'
      }
    ],
    [
      'pre-tool-use-grep',
      {
        kind: 'PreToolUse',
        name: 'PreToolUse',
        ...base,
        tool: 'Grep',
        toolUseId: 'toolu_01GrepFFFF',
        target: 'src'
      }
    ],
    [
      'pre-tool-use-task',
      {
        kind: 'PreToolUse',
        name: 'PreToolUse',
        ...base,
        tool: 'Task',
        toolUseId: 'toolu_01TaskGGGG',
        target: 'code-reviewer'
      }
    ],
    [
      'subagent-start',
      {
        kind: 'SubagentStart',
        name: 'SubagentStart',
        ...base,
        agentId: 'agent-7f3e9c',
        agentType: 'code-reviewer'
      }
    ],
    [
      'subagent-pre-tool-use-read',
      {
        kind: 'PreToolUse',
        name: 'PreToolUse',
        ...base,
        agentId: 'agent-7f3e9c',
        agentType: 'code-reviewer',
        tool: 'Read',
        toolUseId: 'toolu_01ReadHHHH',
        target: 'invoice.ts'
      }
    ],
    [
      'subagent-post-tool-use-read',
      {
        kind: 'PostToolUse',
        name: 'PostToolUse',
        ...base,
        agentId: 'agent-7f3e9c',
        agentType: 'code-reviewer',
        tool: 'Read',
        toolUseId: 'toolu_01ReadHHHH',
        target: 'invoice.ts'
      }
    ],
    [
      'subagent-stop',
      {
        kind: 'SubagentStop',
        name: 'SubagentStop',
        ...base,
        agentId: 'agent-7f3e9c',
        agentType: 'code-reviewer'
      }
    ],
    [
      'notification-permission',
      {
        kind: 'Notification',
        name: 'Notification',
        ...base,
        notificationType: 'permission_prompt'
      }
    ],
    [
      'notification-idle',
      { kind: 'Notification', name: 'Notification', ...base, notificationType: 'idle_prompt' }
    ],
    ['stop', { kind: 'Stop', name: 'Stop', ...base }]
  ])('%s', (name, expected) => {
    // toStrictEqual: no extra keys, no undefined-valued keys.
    expect(accept(raw(name))).toStrictEqual(expected)
  })

  it('has a realistic fixture for every known event', () => {
    const kinds = new Set(realistic.map((name) => raw(name)['hook_event_name']))
    for (const known of KNOWN_HOOK_EVENTS) expect(kinds, known).toContain(known)
  })

  it.each(realistic)('%s: dropped fields never appear in the result', (name) => {
    const text = JSON.stringify(accept(raw(name)))
    // Every fixture marks prompts, messages, tool inputs/responses and errors with SECRET-.
    expect(text).not.toMatch(/SECRET|transcript|\.jsonl|\/Users\//)
    for (const key of ['prompt', 'message', 'tool_input', 'tool_response', 'transcript_path']) {
      expect(text).not.toContain(`"${key}"`)
    }
  })

  it('builds a fresh object (no input object is reused)', () => {
    const input = raw('subagent-pre-tool-use-read')
    const event = accept(input)
    expect(Object.getPrototypeOf(event)).toBe(Object.prototype)
    expect(Object.values(event)).not.toContain(input['tool_input'])
  })
})

describe('toIngestEvent: unknown and invalid events (AC3)', () => {
  it('keeps an unknown event by name only', () => {
    expect(accept(raw('hostile-unknown-event'))).toStrictEqual({
      kind: 'unknown',
      name: 'PermissionRequest',
      sessionId: 'u-1',
      project: 'proj',
      receivedAt: T
    })
  })

  it('treats a case-variant of a known name as unknown', () => {
    expect(accept({ hook_event_name: 'stop', session_id: 's' }).kind).toBe('unknown')
  })

  it('rejects a missing session_id', () => {
    expect(toIngestEvent(raw('hostile-missing-session'), T)).toEqual({
      ok: false,
      error: 'missing session_id'
    })
  })

  it.each([
    ['a number', 42],
    ['null', null],
    ['an object', { id: 's' }],
    ['an array', ['s']],
    ['an empty string', ''],
    ['only control/format chars', '\u202e\u200b\u0000 \n']
  ])('rejects a session_id that is %s', (_label, sessionId) => {
    expect(toIngestEvent({ hook_event_name: 'Stop', session_id: sessionId }, T)).toEqual({
      ok: false,
      error: 'missing session_id'
    })
  })

  it.each([
    ['missing', {}],
    ['a number', { hook_event_name: 3 }],
    ['an array', { hook_event_name: ['Stop'] }],
    ['empty', { hook_event_name: '' }],
    ['invisible only', { hook_event_name: '\u200d\u2066' }]
  ])('rejects a hook_event_name that is %s', (_label, fields) => {
    expect(toIngestEvent({ session_id: 's', ...fields }, T)).toEqual({
      ok: false,
      error: 'missing hook_event_name'
    })
  })

  it.each([null, [], 'x', 1])('rejects a non-object body %j', (value) => {
    expect(toIngestEvent(value, T).ok).toBe(false)
  })

  it('uses an empty project when cwd is missing', () => {
    expect(accept({ hook_event_name: 'Stop', session_id: 's' }).project).toBe('')
  })

  it('keeps tool fields off non-tool events and notification_type off non-notifications', () => {
    const event = accept({
      hook_event_name: 'Stop',
      session_id: 's',
      tool_name: 'Bash',
      tool_use_id: 't',
      notification_type: 'idle_prompt'
    })
    expect(event).toStrictEqual({
      kind: 'Stop',
      name: 'Stop',
      sessionId: 's',
      project: '',
      receivedAt: T
    })
  })
})

describe('toIngestEvent: hostile input (AC4–AC6)', () => {
  it('strips bidi, zero-width, BOM and control characters from every field', () => {
    expect(accept(raw('hostile-bidi-controls'))).toStrictEqual({
      kind: 'PreToolUse',
      name: 'PreToolUse',
      sessionId: 's-bidi[31m',
      project: 'acme-api',
      agentId: 'agent1',
      agentType: 'reviewer',
      tool: 'Edit',
      toolUseId: 'toolu_ x',
      target: 'invoice.ts evil',
      permissionMode: 'default',
      receivedAt: T
    })
  })

  it('ignores own __proto__ / constructor keys and pollutes nothing (AC6)', () => {
    const input = raw('hostile-proto')
    expect(Object.hasOwn(input, '__proto__')).toBe(true)
    const event = accept(input)
    expect(event).toStrictEqual({
      kind: 'Stop',
      name: 'Stop',
      sessionId: 'proto-s',
      project: 'p',
      receivedAt: T
    })
    expect(Object.getPrototypeOf(event)).toBe(Object.prototype)
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
  })

  it('does not read inherited properties as input', () => {
    const proto = { session_id: 'inherited', hook_event_name: 'Stop' }
    const input = Object.create(proto) as Record<string, unknown>
    expect(toIngestEvent(input, T).ok).toBe(false)
  })

  it('ignores non-string optional fields', () => {
    expect(accept(raw('hostile-non-string-fields'))).toStrictEqual({
      kind: 'PreToolUse',
      name: 'PreToolUse',
      sessionId: 'ns-1',
      project: '',
      receivedAt: T
    })
  })

  it('caps every field and keeps memory per event ≤ 2 KB (AC5)', () => {
    const huge = '😀'.repeat(50_000)
    const unknown = accept({ hook_event_name: huge, session_id: 's' })
    expect(unknown.kind).toBe('unknown')
    expect(unknown.name).toBe('😀'.repeat(LIMITS.name / 2))
    const event = accept({
      hook_event_name: 'PreToolUse',
      session_id: huge,
      cwd: `/x/${huge}`,
      agent_id: huge,
      agent_type: huge,
      tool_name: 'Read',
      tool_use_id: huge,
      permission_mode: huge,
      tool_input: { file_path: `/x/${huge}`, padding: 'p'.repeat(200_000) }
    })
    expect(event.sessionId.length).toBeLessThanOrEqual(LIMITS.id)
    expect(event.project.length).toBeLessThanOrEqual(LIMITS.project)
    expect(event.agentId!.length).toBeLessThanOrEqual(LIMITS.id)
    expect(event.agentType!.length).toBeLessThanOrEqual(LIMITS.label)
    expect(event.toolUseId!.length).toBeLessThanOrEqual(LIMITS.id)
    expect(event.target!.length).toBeLessThanOrEqual(LIMITS.target)
    expect(JSON.stringify(event)).not.toContain('ppp')
    expect(approxBytes(event)).toBeLessThanOrEqual(2048)
  })

  it('stays ≤ 2 KB in the worst case: every field at its cap', () => {
    const long = 'w'.repeat(1000)
    const worst: IngestEvent = accept({
      hook_event_name: 'PostToolUseFailure',
      session_id: long,
      cwd: long,
      agent_id: long,
      agent_type: long,
      tool_name: 'X'.repeat(1000),
      tool_use_id: long,
      permission_mode: long
    })
    // The longest possible name / target / notificationType too.
    const full: IngestEvent = {
      ...worst,
      name: 'n'.repeat(LIMITS.name),
      target: 't'.repeat(LIMITS.target),
      notificationType: 'y'.repeat(LIMITS.label)
    }
    expect(approxBytes(full)).toBeLessThanOrEqual(2048)
  })
})

describe('sanitizeDisplay (AC4)', () => {
  it.each([
    [
      'bidi overrides and isolates',
      'a\u202ab\u202bc\u202cd\u202de\u202ef\u2066g\u2067h\u2068i\u2069',
      'abcdefghi'
    ],
    ['LRM/RLM/ALM marks', 'x\u200ey\u200fz\u061c', 'xyz'],
    ['zero-width chars and BOM', 'a\u200bb\u200cc\u200dd\u2060e\ufeff', 'abcde'],
    ['C0 controls and DEL', 'a\u0000b\u0007c\u001bd\u007fe', 'abcde'],
    ['C1 controls', 'a\u0080b\u009bc\u009fd', 'abcd'],
    ['lone surrogates', 'a\ud800b\udc00c', 'abc'],
    [
      'whitespace runs incl. tabs, newlines, NEL, LS/PS',
      '  a \t\n b\u0085c\u2028d\u2029 ',
      'a b c d'
    ],
    ['markup (kept as text)', '<img src=x onerror=1>', '<img src=x onerror=1>']
  ])('removes %s', (_label, input, expected) => {
    expect(sanitizeDisplay(input, 100)).toBe(expected)
  })

  it('caps at max UTF-16 units without splitting a surrogate pair', () => {
    expect(sanitizeDisplay('a'.repeat(100), 64)).toHaveLength(64)
    expect(sanitizeDisplay('a😀😀', 4)).toBe('a😀')
    expect(sanitizeDisplay('ab😀', 3)).toBe('ab')
  })

  it('keeps ordinary unicode (Korean, accents, emoji without joiners)', () => {
    expect(sanitizeDisplay('세션 시작 🚀 ünïcødé', 64)).toBe('세션 시작 🚀 ünïcødé')
  })

  it('splits ZWJ emoji sequences into their parts (ZWJ is \\p{Cf})', () => {
    expect(sanitizeDisplay('👩\u200d💻', 10)).toBe('👩💻')
  })
})

describe('targetOf', () => {
  it.each([
    ['Read', { file_path: '/a/b/c.ts' }, 'c.ts'],
    ['Write', { file_path: 'rel/x.md' }, 'x.md'],
    ['Edit', { file_path: '/a/dir/' }, 'dir'],
    ['NotebookEdit', { notebook_path: '/n/book.ipynb' }, 'book.ipynb'],
    ['Glob', { pattern: '**/*.ts' }, '(pattern)'],
    ['Glob', { pattern: '*.md', path: '/repo/docs' }, 'docs'],
    ['Grep', { pattern: 'foo.*bar' }, '(pattern)'],
    ['Grep', { pattern: 'foo', path: '/repo/src/' }, 'src'],
    ['Grep', { pattern: 'foo', path: '\u200b' }, '(pattern)'],
    ['Bash', { command: 'git commit -m "secret message"' }, 'git commit'],
    ['Bash', { command: 'ls -la /private' }, 'ls'],
    ['Bash', { command: 'mysql -psecret db' }, 'mysql'],
    ['Bash', { command: 'API_KEY=sk-secret TOKEN=x npm run build' }, 'npm run'],
    ['Bash', { command: 'cat "/etc/passwd"' }, 'cat'],
    ['Bash', { command: 'A=1' }, undefined],
    ['Bash', { command: '   ' }, undefined],
    ['Bash', { command: 'x'.repeat(100) }, '(command)'],
    ['WebFetch', { url: 'https://u:p@example.com/path?q=secret' }, 'example.com'],
    ['WebFetch', { url: 'not a url' }, undefined],
    ['WebSearch', { query: 'secret query' }, '(search)'],
    ['Task', { subagent_type: 'Explore', prompt: 'secret' }, 'Explore'],
    ['Agent', { subagent_type: 'general-purpose' }, 'general-purpose'],
    ['mcp__github__create_issue', { title: 'secret' }, undefined],
    ['Read', { file_path: 42 }, undefined],
    ['Read', 'not-an-object', undefined],
    ['Read', ['x'], undefined]
  ])('%s %j → %j', (tool, input, expected) => {
    expect(targetOf(tool, input)).toBe(expected)
  })

  it('caps the target at 120 units', () => {
    const event = accept({
      hook_event_name: 'PreToolUse',
      session_id: 's',
      tool_name: 'Grep',
      tool_input: { pattern: 'x', path: `/r/${'p'.repeat(500)}` }
    })
    expect(event.target).toHaveLength(LIMITS.target)
  })
})

describe('targetOf: no literal secret survives (EI-US002-L1)', () => {
  const ANTHROPIC = 'sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'
  const AWS = 'AKIAIOSFODNN7EXAMPLE'
  it.each<[string, string, string, string | undefined]>([
    ['echo of an API key', `echo ${ANTHROPIC}`, ANTHROPIC, 'echo'],
    ['echo of an AWS key', `echo ${AWS}`, AWS, 'echo'],
    ['printf of a short lowercase secret', 'printf hunter', 'hunter', 'printf'],
    ['export of a token', 'export TOKEN=abc', 'abc', 'export'],
    ['env with a value', 'env secretword cmd', 'secretword', 'env'],
    ['env by path', '/usr/bin/env secretword', 'secretword', '/usr/bin/env'],
    ['eval of a word', 'eval pwned', 'pwned', 'eval'],
    ['set of a word', 'set hunter', 'hunter', 'set'],
    ['password as second word', 'login hunter2', 'hunter2', 'login'],
    ['key piped to the clipboard', `${ANTHROPIC} | pbcopy`, 'sk-ant', '(command)'],
    ['AWS key as first word', `${AWS} | pbcopy`, 'AKIA', '(command)'],
    ['GitHub token as first word', 'ghp_abc | pbcopy', 'ghp_', '(command)'],
    ['Slack token as first word', 'xoxb-1 | pbcopy', 'xoxb', '(command)'],
    ['token-like run, no prefix', 'Zq9Xw2Lm8Np4Rt6Vy1Bc && x', 'Zq9Xw2', '(command)'],
    [
      'quoted multi-word assignment',
      "PGPASSWORD='correct horse battery' psql",
      'horse',
      '(command)'
    ],
    ['double-quoted assignment', 'FOO="a b" cmd', 'b"', '(command)'],
    ['substituted assignment', 'FOO=$(cat key) cmd', 'key', '(command)'],
    ['backtick assignment', 'FOO=`cat key` cmd', 'key', '(command)'],
    ['very long first word', `${'a'.repeat(25)} run`, 'aaaaa', '(command)'],
    ['token-like second word', 'curl sk-live', 'sk-live', 'curl'],
    ['second word with digits', 'unlock s3cret', 's3cret', 'unlock'],
    // EI-US002-L3
    ['escaped space in an assignment', 'PGPASSWORD=a\\ hunter psql', 'hunter', '(command)'],
    ['expansion default in an assignment', 'FOO=${X:-a b} cmd', 'b}', '(command)'],
    ['data command after a glued &&', 'x&&echo hunter', 'hunter', 'x'],
    ['data command after a glued ;', 'true;echo hunter', 'hunter', 'true'],
    ['quoted command name', '"echo" hunter', 'hunter', '(command)'],
    ['glued pipe keeps no second word', 'cat|tee hunter', 'hunter', 'cat'],
    ['subshell first word', '(echo hunter)', 'hunter', '(command)'],
    ['brace group first word', '{echo,hunter}', 'hunter', '(command)'],
    // EI-US003-L2 / QA-US003-L3
    ['assignment glued to ;', 'A=1;echo Hunter2!', 'Hunter2!', '(command)'],
    ['assignment glued to &&', 'A=1&&echo hunter2', 'hunter2', '(command)'],
    ['assignment glued to |', 'A=1|tee pw-Secret9', 'pw-Secret9', '(command)'],
    ['expansion as the first word', '${HOME}/bin/tool x', '$', '(command)'],
    ['variable as the first word', '$EDITOR hunter', 'hunter', '(command)'],
    // EI-US003-L3
    ['append assignment', 'PGPASSWORD+=Hunter2! psql', 'Hunter2!', 'psql'],
    [
      'append assignment before a path',
      'TOKEN+=s3cretPass ./deploy.sh',
      's3cretPass',
      './deploy.sh'
    ],
    ['array element assignment', 'a[0]=Hunter2! cmd', 'Hunter2!', 'cmd'],
    ['unrecognised assignment shape', 'Hunter2!=1 cmd', 'Hunter2!', '(command)'],
    ['digit-led assignment-like word', '1PW=Hunter2 cmd', 'Hunter2', '(command)']
  ])('%s', (_label, command, secret, expected) => {
    const target = targetOf('Bash', { command })
    expect(target).toBe(expected)
    expect(target ?? '').not.toContain(secret)
  })

  it('Grep/Glob never keep the pattern, even with a path', () => {
    const grep = targetOf('Grep', { pattern: `${AWS}|${ANTHROPIC}`, path: '/repo' })
    expect(grep).toBe('repo')
    expect(targetOf('Grep', { pattern: AWS })).toBe('(pattern)')
    expect(targetOf('Glob', { pattern: `**/${AWS}*` })).toBe('(pattern)')
  })

  it.each([
    ['npm run build', 'npm run'],
    ['git status --short', 'git status'],
    ['ls -la', 'ls'],
    ['pnpm test', 'pnpm test'],
    ['docker compose up', 'docker compose'],
    ['NODE_ENV=test npm install', 'npm install'],
    ['/usr/bin/env node', '/usr/bin/env'],
    ['./node_modules/.bin/vitest run', '(command)']
  ])('benign %s stays readable → %s', (command, expected) => {
    expect(targetOf('Bash', { command })).toBe(expected)
  })

  it.each(['hostile-secret-bash', 'hostile-secret-grep'])(
    '%s fixture: the secret never reaches the event',
    (name) => {
      const event = accept(raw(name))
      expect(JSON.stringify(event)).not.toMatch(/SECRET|horse|AKIA/)
      expect(event.target).toBe(name.endsWith('bash') ? '(command)' : '(pattern)')
    }
  )
})

describe('sanitizeDisplay: marks and blank letters (EI-US002-L2)', () => {
  it('keeps at most two combining marks per base character', () => {
    expect(sanitizeDisplay(`a${'́'.repeat(119)}b`, 120)).toBe('á́b')
    expect(sanitizeDisplay('é̂̃x̄', 64)).toBe('é̂x̄')
  })

  it('a space starts a new mark run; stripped chars do not', () => {
    expect(sanitizeDisplay('á́ ́́́', 64)).toBe('á́ ́́')
    expect(sanitizeDisplay('á​́​́', 64)).toBe('á́')
  })

  it('keeps ordinary accents, Korean and emoji with a variation selector', () => {
    expect(sanitizeDisplay('Tiếng 한글 ❤️', 64)).toBe('Tiếng 한글 ❤️')
  })

  it.each([
    ['U+115F', 'ᅟ'],
    ['U+1160', 'ᅠ'],
    ['U+3164', 'ㅤ'],
    ['U+FFA0', 'ﾠ'],
    ['U+2800', '⠀']
  ])('removes the blank letter %s', (_label, ch) => {
    expect(sanitizeDisplay(`a${ch}b`, 64)).toBe('ab')
    expect(sanitizeDisplay(ch.repeat(30), 64)).toBe('')
  })

  it('combining marks alone are empty (treated as missing)', () => {
    expect(sanitizeDisplay('́͏', 64)).toBe('')
    expect(toIngestEvent({ hook_event_name: 'ㅤㅤ', session_id: 's' }, T)).toEqual({
      ok: false,
      error: 'missing hook_event_name'
    })
    expect(toIngestEvent({ hook_event_name: 'Stop', session_id: '⠀' }, T)).toEqual({
      ok: false,
      error: 'missing session_id'
    })
    const event = accept({ hook_event_name: 'Stop', session_id: 's', cwd: '/w/ㅤ́' })
    expect(event.project).toBe('')
  })
})

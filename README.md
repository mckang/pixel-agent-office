# Pixel Agent Office

**A pixel-art office for your Claude Code sessions.**

[![Buy Me a Coffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-support-FFDD00?logo=buymeacoffee&logoColor=black)](https://buymeacoffee.com/thomas.kang)

[한국어](README.ko.md)

The repository is "Pixel Agent Office"; the app itself is called **Pixel Office** (its window,
menus, bundle and data folders use that name).

Pixel Office is a small macOS desktop app (Electron) that shows every Claude Code session running
on your Mac as characters in a code-drawn pixel-art office. Each session gets a desk cluster, each
subagent a character; they type, read, walk to the server rack and raise a hand when a tool call
waits for your approval. A menu bar icon and optional notifications tell you when something is
waiting, so you can glance instead of switching between terminals.

![Pixel Office in demo mode: six project desks in evening light, characters with tool bubbles, one approval waiting](docs/screenshot.png)

_Demo mode with made-up projects, in evening light. The orange `? approve Bash` bubble, the
tinted `ml-pipeline` desk and the `1 waiting` chip mark a session that waits for a tool approval._

Events come from Claude Code [hooks](https://code.claude.com/docs/en/hooks) that you install from
inside the app. Everything stays on your machine.

## Status and requirements

- Version 0.8.x, a personal project shared as-is. There are no prebuilt or signed downloads; you
  build it from source.
- macOS. Tested on Apple Silicon (arm64); Intel is untested.
- Node.js ≥ 22.12 and npm.
- Claude Code with hook support.
- Optional, for the Command Center only: the `claude` CLI 2.1.302 or newer, found on your login
  shell's `PATH` or in `~/.local/bin`, `/opt/homebrew/bin` or `/usr/local/bin`.

## Build and run from source

```sh
git clone https://github.com/mckang/pixel-agent-office.git
cd pixel-agent-office
npm install        # also downloads the Electron binary (postinstall)
npm run dev        # development build with hot reload
```

`npm run dev` uses its own data folder (`Pixel Office (dev)`) and does not install hooks into your
real Claude Code settings (see below). To use Pixel Office day to day, package it:

```sh
npm run package    # unsigned Pixel Office.app and .dmg in dist/
```

The output is `dist/mac-arm64/Pixel Office.app` and `dist/Pixel Office-<version>-arm64.dmg`. Copy
the app to `/Applications` (or run it from `dist/`).

**Unsigned app.** The build has no Developer ID signature and is not notarized (it only carries the
ad-hoc signature needed to launch on Apple Silicon). An app you build yourself normally opens
without a prompt. If you copy it to another Mac and Gatekeeper blocks it, right-click the app →
Open, or allow it in System Settings → Privacy & Security. Only do that for a build you made
yourself.

## What it changes on your machine

| What | Where | Notes |
| --- | --- | --- |
| Claude Code hooks (only when you confirm) | `~/.claude/settings.json` | See below |
| Backups of that file | `~/.claude/settings.json.pixel-office-backup-<time>` | Owner-only (0600), newest 3 kept |
| Data folder (userData) | `~/Library/Application Support/Pixel Office/` | `token`, `pixel.sock`, `preferences.json`, Electron's own cache files |
| Session recordings | `<userData>/recordings/` | One file per day (0600, folder 0700), kept 7 days, 64 MB total; switch off with Record Sessions |
| Log | `~/Library/Logs/Pixel Office/main.log` | Rotated at 1 MB, 2 files kept, 0600 |
| Local event server | `127.0.0.1:47821` (TCP) and `<userData>/pixel.sock` | Only while the app runs |
| macOS notifications | System Settings → Notifications | macOS asks for permission on first use |
| 10x project files | `<project>/.10x/state.json`, `status.md` | Read only, never written; only for projects with a live session |
| `claude -p` processes | the project folder you pick | Only when you press Run in the Command Center; stopped on Stop and on quit |

Development runs (`npm run dev`) use `~/Library/Application Support/Pixel Office (dev)/` and write
their log to `<userData>/logs/main.log`.

### Claude Code hooks

Nothing is installed automatically. Open the panel (the `≡` button, top right) → **Claude Code
hooks** → **Install**. The app shows a preview of every change and writes only after you press
**Confirm**. It then:

- backs up `~/.claude/settings.json` next to itself (owner-only, the newest 3 backups are kept);
- adds one `async` command hook for each of `SessionStart`, `SessionEnd`, `UserPromptSubmit`,
  `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `SubagentStart`, `SubagentStop`,
  `Notification` and `Stop`. Each command ends with the marker `# pixel-office-hook v1`;
- leaves your other keys and hooks as they are (JSON-wise; CRLF line endings become LF). A file
  that starts with a BOM, is read-only, or is not valid JSON is not touched.

The hook only forwards the event to the app over the Unix socket with `/usr/bin/curl`. It is
`async`, gives up after 1 second, discards all output and always exits 0, so it never blocks or
changes what Claude Code does. When Pixel Office is not running, the hook exits immediately.

**To remove the hooks:** panel → Claude Code hooks → **Uninstall** → Confirm. This removes only the
entries that carry the marker. If the app is already gone, delete by hand the hook entries whose
`command` ends with `# pixel-office-hook v1` (or restore a backup).

**To remove everything:** uninstall the hooks, quit the app, then delete `Pixel Office.app`,
`~/Library/Application Support/Pixel Office/`, `~/Library/Logs/Pixel Office/` and, if you like,
the `settings.json.pixel-office-backup-*` files.

### Environment variables

| Variable | Meaning | Default |
| --- | --- | --- |
| `PIXEL_OFFICE_PORT` | TCP port of the event server (integer 1024–65535; an invalid value logs a warning and uses the default) | `47821` |
| `PIXEL_OFFICE_USER_DATA` | Data folder (token, socket, preferences, single-instance lock) | see the table above |
| `PIXEL_OFFICE_CLAUDE_SETTINGS` | Claude Code settings file the hooks panel edits (also enables the panel in dev builds) | `~/.claude/settings.json` |

## Privacy

- **Local only.** The server listens on `127.0.0.1` and on a Unix socket inside the data folder
  (folder 0700, socket 0600). Nothing is sent off the machine; there is no telemetry and no update
  check.
- **Token.** Every `POST /events` needs the `X-Pixel-Office-Token` header. The token is random per
  install, stored in `<userData>/token` (0600), read by the hook at run time (never written into
  `settings.json` and never on a command line) and never logged. Requests with an `Origin` or
  `Sec-Fetch-*` header (browser pages) are refused.
- **What is kept.** Only an allowlist of fields, in memory: session id, project name (the last
  folder of the working directory), event kind, agent type, tool name and a short display target:
  a file's base name, a command's first word (or `(command)` when it could hold a secret), a URL's
  host. Prompts, tool inputs and outputs, transcript paths and search queries are dropped on
  arrival. The operational log does not contain event contents.
- **What is recorded.** With Record Sessions on (the default), each accepted event is also written
  to the recordings folder for replay, with an even smaller allowlist: time, event kind, session
  and agent ids, agent type, project name, tool name and notification type. Targets, commands,
  prompts, paths and Command Center task text are never recorded. Turn recording off or delete
  every recording from the View menu or the menu bar.
- **10x board.** The app keeps each session's working directory in the main process only, to read
  that project's `.10x/` files. The window sees only the project name.
- **Command Center.** A task runs as your own `claude -p` in the folder you choose, with your
  Claude Code settings. The app never passes a skip-permissions or allow-all flag. A tool call
  that needs approval waits for Allow or Deny in the app and is denied after 5 minutes, when you
  stop the run, or when the app quits. The first run in a folder asks you to trust it, and only
  folders you own can be used. Task text, tool inputs and results are not logged.
- **Hide targets.** Turn on _Hide targets_ (panel → Settings, or the menu bar) before sharing your
  screen: bubbles show only the tool name and every target reads `hidden`.

## Features

- **Office view.** One desk cluster per session (up to 8 visible, then `+N`), one character per
  agent. Characters act out what the tool does (typing, reading, walking to the rack or the
  shelf) and show a speech bubble such as `Edit App.tsx`.
- **Approval cue.** A session that waits for a tool approval gets a pulsing `!`, a tinted floor,
  a `? approve <tool>` bubble, the wait time on its name plate and an `N waiting` chip in the
  status bar.
- **Menu bar.** The icon changes and shows the count while sessions wait. The menu lists waiting
  sessions first (project and wait time); clicking one brings the window forward and selects that
  session (it never approves anything). It also has Notifications, Always on top, Compact window,
  Hide targets, Mute notifications and Quit.
- **Notifications.** When the window is not focused and a session starts waiting, macOS shows
  `Approval needed` with the project and tool (never the target). At most one per session per
  60 seconds; mute a session from its detail panel or the menu bar, or turn notifications off.
- **Detail panel.** Click a character (or Tab / Shift+Tab, then Enter) to see the project, agent
  type, current tool and target, recent tools, run time and wait/quiet state. Escape or a click on
  the floor clears the selection.
- **Sessions list.** In the panel, sessions are ordered waiting (longest first) → active → quiet;
  a row selects that session's lead character. Sessions with no events for 15 minutes count as
  quiet and their characters are drawn faded.
- **Settings.** The View menu and the menu bar also hold Ambient life, Day/night, Record Sessions
  and Delete All Recordings….
- **Always on top / Compact window.** From the View menu or the menu bar. Compact window
  (`Cmd+Shift+C`) shrinks the window to just the office and restores it on the second press.
  Position, size and both options survive a restart.
- **Hook silence marker.** If installed hooks have sent nothing for 10 minutes while sessions are
  open, the status bar shows `no hook events for 12m`.
- **Office life.** Agents that have finished their turn take a break after a short while: coffee
  in the lounge corner, a walk, a chat with another resting agent. Any new event sends them back
  to their desk. Light follows your local time of day (dawn, day, dusk, night), with typing
  particles and monitor glow at busy desks. Ambient life pauses while macOS _Reduce motion_ is on;
  both it and Day/night can be switched off.
- **10x whiteboard.** For projects that use the [10x-Team](#how-it-was-built) workflow, a
  whiteboard on the wall shows one row per project with a live session: epic, phase and story.
  Click it for the project's story board. Subagents whose type is a 10x role (sde, dba,
  qa-engineer, e2e-tester, security-engineer, sre) wear a coloured badge (SDE, DBA, QA, E2E, SEC,
  SRE).
- **Command Center.** In the panel, _Run a task_: pick a recent project (or choose a folder), type
  a task and press Run (`Cmd+Enter`). The run's agents appear in the office with a `▶` cue. When
  it needs approval, an Allow / Deny card shows the tool and a short preview of its input. Stop
  ends the run and its child processes. At most 2 runs at a time; a run quiet for 30 minutes is
  flagged, never killed.
- **History and replay.** _History_ in the panel lists sessions from the last 7 days with project,
  start time, duration, agents and approval waits. Pick one to replay it in the office: a
  `REPLAY` bar with play/pause, 1× / 4× / 16× and a timeline you can drag. Live events keep being
  recorded meanwhile; if a live session starts waiting for approval, the bar says
  `Live: approval waiting` and one click takes you back to live.
- **Closing the window** keeps the app in the menu bar, still receiving events. Quit with `Cmd+Q`
  or the menu bar's Quit Pixel Office.

Preferences live in `<userData>/preferences.json` (0600). A damaged file falls back to defaults
(with Hide targets on when that value is unreadable).

### Sending a test event

```sh
curl -s -X POST http://127.0.0.1:47821/events \
  -H "X-Pixel-Office-Token: $(cat "$HOME/Library/Application Support/Pixel Office/token")" \
  -H 'Content-Type: application/json' \
  -d '{"hook_event_name":"SessionStart","session_id":"demo","cwd":"/tmp/demo"}'
# → {"accepted":true}  (HTTP 202)
```

`GET /health` answers without a token. Use curl or `node:http`: Node's built-in `fetch()` sends
`Sec-Fetch-Mode` and is refused with 403 by design.

## Development

```sh
npm run dev            # electron-vite dev server with HMR
npm test               # unit tests (Vitest)
npm run lint           # ESLint
npm run typecheck      # TypeScript (main, renderer, tests)
npm run format:check   # Prettier
npm run test:e2e       # build, then all E2E tests (parallel → @serial → @perf)
npm run test:e2e:fast  # build, then the parallel and @serial phases (no @perf)
npm run package        # unsigned .app / .dmg in dist/
npm run test:package   # package, then test the packaged app
```

Layout: `src/main/` (Electron main: event server, hooks installer, state store; `tenx/` 10x
reader, `runs/` Command Center, `replay/` recorder and player), `src/preload/`,
`src/renderer/` (`engine/` Canvas 2D office, `ui/` React panels), `src/shared/`, `tests/unit/`
and `tests/fixtures/` (recorded hook events), `e2e/` (Playwright + Electron).

**E2E tests** launch the built app. Each launch gets its own temporary data folder (so its own
token, socket, logs and Claude settings file) and a free port; tests never touch your real
`~/.claude/settings.json`. They run in three Playwright projects:

| Phase | Tests | Workers |
| --- | --- | --- |
| `parallel` | everything not tagged `@perf`, split by spec file | `PW_WORKERS` (default 4) |
| `serial` | tests tagged `@serial` (long pointer drags) after `parallel` | 1 |
| `perf` | tests tagged `@perf` (CPU, fps, frame time, latency, real focus/hide) after `parallel` | 1 |

- Run only the perf phase after a build: `npx playwright test --project=perf --no-deps`.
- Tag new timing-sensitive tests with `@perf` at the end of the title.
- `npm run test:package` runs `e2e/packaged/` against `dist/` on one worker.
- `PIXEL_OFFICE_DEMO=1 npm run dev` feeds a scripted demo (6 sessions, 20 agents, one approval);
  the screenshot above comes from it. Demo and test switches are ignored by a packaged app unless
  `PIXEL_OFFICE_USER_DATA` isolates the run.

CI (`.github/workflows/ci.yml`) runs lint, typecheck, format check and unit tests on macOS. E2E
tests need a logged-in GUI session (real windows, focus and notifications), so they run locally.

## How it was built

Pixel Office was built with [Claude Code](https://claude.com/claude-code), using a role-based
workflow adapted from [10x-Team](https://github.com/Jaan-Mustafa/10x-Team): a roadmap split into
epics and user stories, architecture decisions recorded as ADRs, and separate agents for
implementation, QA, end-to-end checks and security review. That harness is published with the
code:

- `CLAUDE.md` — the project rules Claude Code reads each session;
- `.claude/skills/`, `.claude/agents/`, `.claude/commands/` — the roles and commands;
- `.claude/hooks/` — Python hooks that enforce the workflow;
- `.claude/tools/` — browser-driver helpers adapted from [gstack](https://github.com/garrytan/gstack).

The workflow's own working state (`.10x/`: roadmap, stories, ADRs, reviews) is kept local and is
not part of this repository, so commands such as `/10x-team` start from a fresh state here.

## Support

If Pixel Office is useful to you, you can [buy me a coffee](https://buymeacoffee.com/thomas.kang) ☕

## License

[MIT](LICENSE). Parts of `.claude/` are derived from 10x-Team and gstack (both MIT); see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Security reports: [SECURITY.md](SECURITY.md).

Not affiliated with or endorsed by Anthropic. Claude and Claude Code are trademarks of Anthropic.

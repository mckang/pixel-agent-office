# Security policy

## Supported versions

Only the latest release line gets fixes.

| Version | Supported |
| ------- | --------- |
| 0.4.x   | Yes       |
| < 0.4   | No        |

## Reporting a vulnerability

Please report privately through GitHub: open the repository's **Security** tab → **Report a
vulnerability** (GitHub private vulnerability reporting). Do not open a public issue for a
security problem. Include the version, macOS version, steps to reproduce and the impact you
expect. This is a personal project, so replies are best effort.

## Threat model (summary)

Pixel Office is a local, single-user macOS app. It assumes the logged-in user and their Claude
Code are trusted, and defends against other local processes, other users on the same Mac and web
pages open in a browser.

- **Local-only server.** The event server binds to `127.0.0.1` only, plus a Unix socket in the
  data folder (folder 0700, socket 0600; the `$TMPDIR` fallback for long paths must be private
  to the user). Nothing listens on other interfaces and nothing is sent off the machine.
- **Per-install token.** `POST /events` requires a random token kept in `<userData>/token`
  (0600). The hook reads it at run time; it is never stored in `~/.claude/settings.json`, never
  passed on a command line and never logged. Requests that carry `Origin` or `Sec-Fetch-*`
  headers (browser pages) are refused, and no CORS headers are sent.
- **Untrusted input.** Hook payloads are parsed with a depth limit and mapped through an
  allowlist; prompts, tool inputs/outputs and transcript paths are dropped. Display text is
  sanitized (controls, bidi and zero-width characters removed, lengths capped) and rendered as
  text, never HTML. Command targets that may hold a secret are shown as `(command)`.
- **Hooks never block Claude Code.** Installed hooks are `async` command hooks that exit 0 within
  about a second whatever happens, discard all output and use `/usr/bin/curl -q` (no `.curlrc`).
  Installing or removing them needs explicit confirmation, backs up `settings.json` (owner-only)
  and touches only entries carrying the `# pixel-office-hook v1` marker.
- **Electron hardening.** `contextIsolation`, `sandbox` and no `nodeIntegration` for the
  renderer; a narrow typed preload API with sender checks; a strict Content-Security-Policy;
  the renderer is served from a custom `app://` protocol instead of `file://`; navigation, new
  windows and permission requests are denied. Packaged builds flip Electron fuses: no
  `RunAsNode`, no `NODE_OPTIONS`, no inspector arguments, app loaded only from an
  integrity-checked asar, cookie encryption on, no extra `file://` privileges.
- **Dev/test switches** (demo scenario, perf and scene probes) are ignored by a packaged app
  unless its data folder is explicitly isolated.

Known limits: the app is not code-signed or notarized; builds are made from source by the user.
The hooks in `.claude/hooks/` (development harness) are workflow guardrails, not a security
boundary.

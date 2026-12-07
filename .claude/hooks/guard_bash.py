#!/usr/bin/env python3
"""PreToolUse (Bash): keep 10x agents inside their lane.

- No 10x agent may change git history / branches / working-tree state via git.
- Read-only agents (security-engineer, dba, sre) may not mutate files, install
  packages, or run migrations through the shell.
The main thread is not restricted here. Guardrail, not a sandbox."""
import os
import re

from tenx_common import AGENT_ROLES, READ_ONLY_AGENTS, agent_type, deny, read_input, tenx_dir

data = read_input()
who = agent_type(data)
cmd = ((data.get("tool_input") or {}).get("command") or "")

if who not in AGENT_ROLES or not os.path.isdir(tenx_dir(data)):
    raise SystemExit(0)

GIT_MUTATE = re.compile(
    r"\bgit\s+(?:-C\s+\S+\s+)?(commit|push|pull|checkout|switch|reset|rebase|merge|cherry-pick|revert|tag|"
    r"stash|clean|restore|am|apply|branch\s+-[dDmMf]|worktree|init)\b")
if GIT_MUTATE.search(cmd):
    deny("[10x harness] 10x agents do not run git commands that change history, branches, or the working tree. "
         "The orchestrator owns commits. Read-only git (status, diff, log, show, blame) is fine.")

if who in READ_ONLY_AGENTS:
    checks = [
        (r"(^|[;&|]\s*|\s)(rm|mv|cp|rmdir|truncate|chmod|chown|ln)\s", "file-mutating command"),
        (r"\bsed\s+(-[a-zA-Z]*i|--in-place)", "in-place edit"),
        (r"(?<![0-9&>])>{1,2}\s*(?!/dev/null|&)[^\s]", "output redirection to a file"),
        (r"\btee\b", "tee to a file"),
        (r"\b(npm|pnpm|yarn|bun)\s+(i|install|add|ci|remove|uninstall)\b", "package install"),
        (r"\b(pip3?|uv\s+pip|poetry|pipenv)\s+(install|add|uninstall|remove)\b", "package install"),
        (r"\b(cargo|go)\s+(add|install|get)\b|\bbrew\s+install\b", "package install"),
        (r"\b(migrate|db:migrate|alembic\s+upgrade|prisma\s+(migrate|db\s+push)|knex\s+migrate|flyway|liquibase)\b",
         "database migration"),
        (r"\b(psql|mysql|mongosh?|redis-cli|sqlite3)\b.*\b(insert|update|delete|drop|alter|create|truncate)\b",
         "database write"),
    ]
    for pattern, what in checks:
        if re.search(pattern, cmd, re.I):
            deny("[10x harness] `%s` is read-only: blocked %s. Inspect only; write your recommendation in your "
                 "report and `.10x/` files (use the Write tool for those)." % (who, what))

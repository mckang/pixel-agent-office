#!/usr/bin/env python3
"""Stop (main thread): if an agent wrote a decision file or report after the last
status.md update, ask the orchestrator to update status.md / handoff.md first.
Blocks at most once per stop cycle (respects stop_hook_active)."""
import os

from tenx_common import AGENT_ROLES, block, read_input, tenx_dir

data = read_input()
if data.get("stop_hook_active"):
    raise SystemExit(0)

tenx = tenx_dir(data)
status = os.path.join(tenx, "status.md")
if not os.path.isfile(status):
    raise SystemExit(0)
status_mtime = os.path.getmtime(status)

newer = []
dirs = [os.path.join(tenx, "decisions", d) for d in AGENT_ROLES.values()]
dirs += [os.path.join(tenx, "reviews"), os.path.join(tenx, "runbooks")]
for d in dirs:
    try:
        names = os.listdir(d)
    except OSError:
        continue
    for n in names:
        p = os.path.join(d, n)
        if n.endswith(".md") and os.path.getmtime(p) > status_mtime + 1:
            newer.append(os.path.relpath(p, os.path.dirname(tenx)))

if newer:
    shown = ", ".join(sorted(newer)[:8]) + (" …" if len(newer) > 8 else "")
    block(
        "[10x harness] Agent output is newer than .10x/status.md: " + shown + ". "
        "Update .10x/status.md (tasks, verdicts, blockers) and .10x/handoff.md to reflect these results "
        "before finishing. If you are mid-phase and intentionally deferring, add a one-line note to status.md saying so."
    )

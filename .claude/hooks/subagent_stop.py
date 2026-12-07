#!/usr/bin/env python3
"""SubagentStop (10x agents): don't let an agent finish without
  1. its structured report header (STATUS:/VERDICT:/MODE:), and
  2. a decision file under .10x/decisions/<role>/ written during this run
     (skipped when the agent reports BLOCKED).
Sends the agent back once with the reason; never loops (respects stop_hook_active)."""
import os
import re

from tenx_common import AGENT_ROLES, agent_type, block, read_input, tenx_dir

HEADERS = {
    "sde": r"STATUS:\s*(DONE_WITH_CONCERNS|DONE|BLOCKED)",
    "qa-engineer": r"VERDICT:\s*(PASS_WITH_ISSUES|PASS|BLOCK)",
    "security-engineer": r"VERDICT:\s*(PASS_WITH_ISSUES|PASS|BLOCK)",
    "dba": r"MODE:\s*(DESIGN|REVIEW)",
    "sre": r"(VERDICT:\s*(GO_WITH_ISSUES|NO_GO|GO)|MODE:\s*INCIDENT)",
    "e2e-tester": r"VERDICT:\s*(PASS_WITH_ISSUES|PASS|BLOCK)",
}
FORMAT_HINT = {
    "sde": "STATUS: DONE | DONE_WITH_CONCERNS | BLOCKED",
    "qa-engineer": "VERDICT: PASS | PASS_WITH_ISSUES | BLOCK",
    "security-engineer": "VERDICT: PASS | PASS_WITH_ISSUES | BLOCK",
    "dba": "MODE: DESIGN | REVIEW",
    "sre": "VERDICT: GO | GO_WITH_ISSUES | NO_GO",
    "e2e-tester": "VERDICT: PASS | PASS_WITH_ISSUES | BLOCK",
}

data = read_input()
who = agent_type(data)
tenx = tenx_dir(data)
if who not in AGENT_ROLES or not os.path.isdir(tenx):
    raise SystemExit(0)

agent_id = os.path.basename(data.get("agent_id") or "")
start_file = os.path.join(tenx, ".runtime", "%s.start" % agent_id) if agent_id else ""


def cleanup():
    if start_file and os.path.exists(start_file):
        os.remove(start_file)


if data.get("stop_hook_active"):
    cleanup()
    raise SystemExit(0)

msg = data.get("last_assistant_message") or ""
line_start = r"(?m)^[\s`>*#-]*"
reported_blocked = re.search(line_start + r"(STATUS:\s*)?BLOCKED\b", msg) is not None

if not reported_blocked and not re.search(line_start + HEADERS[who], msg):
    block("[10x harness] Your final message must be the structured report from your agent definition, starting with `%s` "
          "(see 'Report Format'). Re-send your final report in that format." % FORMAT_HINT[who])

if not reported_blocked:
    started = None
    try:
        with open(start_file) as f:
            started = float(f.read().strip())
    except (OSError, ValueError):
        pass
    if started is not None:
        folder = os.path.join(tenx, "decisions", AGENT_ROLES[who])
        try:
            fresh = any(n.endswith(".md") and os.path.getmtime(os.path.join(folder, n)) >= started - 1
                        for n in os.listdir(folder))
        except OSError:
            fresh = False
        if not fresh:
            block("[10x harness] You haven't written your decision file this run. Write "
                  "`.10x/decisions/%s/<feature-slug>.md` per your 'Before You Finish' protocol, then re-send your report."
                  % AGENT_ROLES[who])

cleanup()

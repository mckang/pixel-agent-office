#!/usr/bin/env python3
"""PreToolUse (Edit|Write|NotebookEdit): enforce 10x-Team write ownership.

Fail-closed by design: product code is writable only by the `sde` agent (after an ADR
exists) and, for test files only, by `qa-engineer`. Everyone else — the main thread and
any other subagent — is denied, unless the user created `.10x/.override`.
Inactive until `.10x/` exists (i.e. until /init-project has run)."""
import os

from tenx_common import (AGENT_ROLES, CODE_PHASES, READ_ONLY_AGENTS, VERIFIER_AGENTS, agent_type, deny, has_adr,
                         is_test_path, load_state, read_input, rel_to_project, tenx_dir)
from tenx_epics import MAINTENANCE, load_epics

data = read_input()
tool_input = data.get("tool_input") or {}
path = tool_input.get("file_path") or tool_input.get("notebook_path")
rel = rel_to_project(data, path)
tenx = tenx_dir(data)

if rel is None or not os.path.isdir(tenx):
    raise SystemExit(0)  # outside the project, or harness not initialised yet

rel = rel.replace(os.sep, "/")
who = agent_type(data)
override = os.path.exists(os.path.join(tenx, ".override"))

# ---- .10x/ state files -------------------------------------------------------
if rel == ".10x" or rel.startswith(".10x/"):
    sub = rel[len(".10x/"):]
    if who is None:
        if sub == ".override" or sub.startswith(".runtime/"):
            deny("[10x harness] `.10x/.override` and `.10x/.runtime/` are controlled by the user and the hooks, "
                 "not by Claude. Ask the user to run `! touch .10x/.override` if they want to lift the code-edit gate.")
        if sub == "roadmap-changelog.md":
            deny("[10x harness] `.10x/roadmap-changelog.md` is written automatically from `.10x/epics.json` changes. "
                 "Change the epic in epics.json with a history entry (field, from, to, reason) instead.")
        raise SystemExit(0)
    if who in AGENT_ROLES:
        own = "decisions/%s/" % AGENT_ROLES[who]
        allowed = (sub.startswith(own) or sub.startswith("reviews/") or (who == "sre" and sub.startswith("runbooks/"))
                   or (who in VERIFIER_AGENTS and sub.startswith("evidence/")))
        if allowed:
            raise SystemExit(0)
        deny("[10x harness] `%s` agent may only write `.10x/%s`, `.10x/reviews/`%s. "
             "`status.md`, `handoff.md`, `adrs/`, `specs/` and other roles' folders belong to the orchestrator — "
             "put what you need to say in your final report instead."
             % (who, own, " and `.10x/runbooks/`" if who == "sre" else ""))
    deny("[10x harness] Only the orchestrator and the 10x agents write `.10x/`. Return your findings in your report.")

# ---- harness / docs files -----------------------------------------------------
if rel.startswith(".claude/") or rel in ("CLAUDE.md", "CLAUDE.local.md", ".gitignore"):
    if who is None:
        raise SystemExit(0)
    deny("[10x harness] Subagents must not modify the harness (`.claude/`, CLAUDE.md, .gitignore).")

if (rel.startswith("docs/") or rel == "README.md") and (who is None or who == "sde"):
    raise SystemExit(0)

# ---- product code -------------------------------------------------------------
if override:
    raise SystemExit(0)

if who == "sde":
    state, err = load_state(data)
    if err:
        deny("[10x harness] %s — cannot confirm the workflow position. Stop and report `STATUS: BLOCKED` "
             "(state.json missing/invalid) to the orchestrator." % err)
    if not state.get("roadmap_approved"):
        deny("[10x harness] The roadmap is not approved yet (`state.json.roadmap_approved` is false). "
             "Stop and report `STATUS: BLOCKED` (roadmap not approved).")
    if not state.get("active_epic"):
        deny("[10x harness] No active epic in `state.json`. Stop and report `STATUS: BLOCKED` (no active epic).")
    if str(state.get("phase")) not in CODE_PHASES:
        deny("[10x harness] Active epic `%s` is in phase %r — product code is written only in phases 4/5/integration/6 "
             "(after the story plan). Stop and report `STATUS: BLOCKED` (epic not in implementation)."
             % (state.get("active_epic"), state.get("phase")))
    if not has_adr(data):
        deny("[10x harness] No ADR in `.10x/adrs/` — NO ADR = NO IMPLEMENTATION. "
             "Stop and report `STATUS: BLOCKED` (no ADR) to the orchestrator.")
    epics, eerr = load_epics(tenx)
    active = state.get("active_epic")
    if eerr:
        deny("[10x harness] %s — cannot confirm the epic's status. Stop and report `STATUS: BLOCKED`." % eerr)
    expected = "Ongoing" if active == MAINTENANCE else "In Progress"
    actual = (epics.get(active) or {}).get("status")
    if actual != expected:
        deny("[10x harness] Active epic `%s` has status %r in `.10x/epics.json` (expected %r). "
             "Stop and report `STATUS: BLOCKED` (epic registry out of sync)." % (active, actual, expected))
    raise SystemExit(0)

if who in VERIFIER_AGENTS:
    if is_test_path(rel):
        raise SystemExit(0)
    deny("[10x harness] %s may only write test files" % who + " (tests/, __tests__/, *_test.*, *.test.*, *.spec.*, "
         "test_*.py, conftest.py, fixtures). `%s` is production code — report the bug as a finding instead." % rel)

if who in READ_ONLY_AGENTS:
    deny("[10x harness] `%s` is read-only outside `.10x/`. Put the required change under FOR SDE / FIX in your report." % who)

if who is None:
    deny("[10x harness] The main thread does not edit product code (`%s`). Dispatch the `sde` agent with a task brief "
         "(see /10x-team → Execution Model). If the user wants to bypass the workflow for this change, they can run "
         "`! touch .10x/.override` and `! rm .10x/.override` afterwards." % rel)

deny("[10x harness] Only the `sde` agent writes product code; `%s` may not edit `%s`." % (who, rel))

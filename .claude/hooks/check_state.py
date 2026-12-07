#!/usr/bin/env python3
"""PostToolUse (Edit|Write) on the 10x state files.

- `.10x/state.json`  → valid JSON + coherent position; cross-check with epics.json (warning).
- `.10x/epics.json`  → lifecycle rules + history required for every tracked change (block on
                        violation). On success: append `.10x/roadmap-changelog.md`, refresh the
                        snapshot, and regenerate the epic table in `.10x/roadmap.md`.
- `.10x/roadmap.md`  → re-render the generated epic table if it was edited by hand.
"""
import json

from tenx_common import block, load_state, read_input, rel_to_project, tenx_dir, validate_state
from tenx_epics import (append_changelog, consistency_warnings, load_epics, load_snapshot,
                        save_snapshot, update_roadmap, validate)

data = read_input()
tool_input = data.get("tool_input") or {}
rel = rel_to_project(data, tool_input.get("file_path"))
rel = rel.replace("\\", "/") if rel else None
if rel not in (".10x/state.json", ".10x/epics.json", ".10x/roadmap.md"):
    raise SystemExit(0)

tenx = tenx_dir(data)


def note(text):
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": text}}))
    raise SystemExit(0)


STATE_SHAPE = ('{"roadmap_approved": bool, "active_epic": str|null, "phase": "roadmap"|"0".."6"|"integration"|"closing", '
               '"active_story": str|null, "paused": null|{"epic","phase","story"}}')

if rel == ".10x/state.json":
    state, err = load_state(data)
    problems = [err] if err else validate_state(state)
    if problems:
        block("[10x harness] `.10x/state.json` is now invalid: " + "; ".join(problems) +
              ". Fix it right away — the hooks gate code edits on this file. Expected shape: " + STATE_SHAPE)
    epics, _ = load_epics(tenx)
    warns = consistency_warnings(epics, state)
    if warns:
        note("[10x harness] state.json and epics.json disagree: " + "; ".join(warns) + ". Update the other file to match.")
    raise SystemExit(0)

if rel == ".10x/epics.json":
    epics, err = load_epics(tenx)
    if err:
        block("[10x harness] " + err + ". Fix it right away.")
    state, _ = load_state(data)
    errors, changes = validate(epics, load_snapshot(tenx), tenx, bool((state or {}).get("roadmap_approved")))
    if errors:
        block("[10x harness] epics.json change rejected — fix and write it again:\n- " + "\n- ".join(errors) +
              "\nEvery change to status/priority/milestone/size/depends_on/title needs a new history entry "
              '{"date": "YYYY-MM-DD", "field": "<field>", "from": <old>, "to": <new>, "reason": "<why>"}.')
    save_snapshot(tenx, epics)
    logged = append_changelog(tenx, changes)
    table = update_roadmap(tenx, epics)
    msgs = []
    if logged:
        msgs.append("%d change(s) appended to `.10x/roadmap-changelog.md`" % logged)
    if table == "changed":
        msgs.append("epic table in `.10x/roadmap.md` regenerated")
    elif table == "no-markers":
        msgs.append("`.10x/roadmap.md` has no generated-table markers — add the `<!-- epics:begin ... -->` / "
                    "`<!-- epics:end -->` block under `## Epics` (see /10x-team template)")
    msgs += consistency_warnings(epics, state)
    if msgs:
        note("[10x harness] " + "; ".join(msgs) + ".")
    raise SystemExit(0)

# roadmap.md: keep the generated table authoritative
epics, err = load_epics(tenx)
if not err and update_roadmap(tenx, epics) == "changed":
    note("[10x harness] The epic table in `.10x/roadmap.md` is generated from `.10x/epics.json`; your manual edits to it "
         "were replaced. Change epics through epics.json (with a history entry) instead.")

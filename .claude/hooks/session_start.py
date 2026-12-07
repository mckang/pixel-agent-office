#!/usr/bin/env python3
"""SessionStart (startup/resume/clear/compact): re-inject where the project stands —
roadmap position, active epic and story, status, and the current handoff — so the
orchestrator resumes correctly, even right after context compaction."""
import glob
import json
import os
import re

from tenx_common import add_context, load_state, read_input, read_text, tenx_dir, validate_state
from tenx_epics import consistency_warnings, load_epics

data = read_input()
tenx = tenx_dir(data)

if not os.path.isdir(tenx):
    add_context("SessionStart", (
        "[10x harness] This project uses the 10x-Team workflow (see CLAUDE.md) but `.10x/` does not exist yet. "
        "Before any product work, run /init-project, then /10x-team (Roadmap Stage first)."
    ))


def section(md, heading):
    """Return the body of a '## heading' section from markdown."""
    m = re.search(r"^## %s\s*\n(.*?)(?=^## |\Z)" % re.escape(heading), md, re.S | re.M)
    return m.group(1).strip() if m else ""


parts = ["[10x harness] Current project state from `.10x/`. Resume the /10x-team workflow from here; "
         "read the referenced files before acting."]

state, err = load_state(data)
state = state if not err else None
if err:
    parts.append("WARNING: " + err + ". Recreate it before continuing (see /10x-team → Project State).")
else:
    problems = validate_state(state)
    parts.append("### state.json\n```json\n" + json.dumps(state, ensure_ascii=False, indent=2) + "\n```")
    if problems:
        parts.append("WARNING: state.json problems: " + "; ".join(problems))
    if not state.get("roadmap_approved"):
        parts.append("Initial roadmap not approved yet → continue the Roadmap Stage (R1–R6).")

registry, rerr = load_epics(tenx)
if rerr:
    parts.append("WARNING: " + rerr + ".")
else:
    lines = []
    for status in ("In Progress", "On Hold", "Ready", "Proposed"):
        items = sorted(((e.get("priority") or 999, s, e) for s, e in registry.items() if e.get("status") == status))
        if items:
            lines.append("- **%s** (%d): %s" % (status, len(items), ", ".join(
                "`%s`%s" % (s, " P%s" % e["priority"] if e.get("priority") else "") for _, s, e in items[:12])))
    done = sum(1 for e in registry.values() if e.get("status") == "Done")
    dropped = sum(1 for e in registry.values() if e.get("status") == "Dropped")
    lines.append("- Done: %d · Dropped: %d" % (done, dropped))
    proposed = [s for s, e in registry.items() if e.get("status") == "Proposed"]
    if proposed:
        lines.append("- %d epic(s) await triage (Proposed → Ready) — offer `/roadmap triage` when it fits." % len(proposed))
    parts.append("### Epic registry (.10x/epics.json)\n" + "\n".join(lines))
    warns = consistency_warnings(registry, state)
    if warns:
        parts.append("WARNING: " + "; ".join(warns))

roadmap = read_text(os.path.join(tenx, "roadmap.md"))
milestones = section(roadmap, "Milestones") if roadmap else ""
if milestones:
    parts.append("### roadmap.md — milestones\n" + milestones[:800])

changelog = read_text(os.path.join(tenx, "roadmap-changelog.md"))
rows = [l for l in changelog.splitlines() if l.startswith("| 2")]
if rows:
    parts.append("### Recent roadmap changes\n" + "\n".join(rows[-6:]))

if state and state.get("active_epic"):
    epic = state["active_epic"]
    epic_md = read_text(os.path.join(tenx, "epics", epic, "epic.md"), limit=2500)
    parts.append("### Active epic: %s\n%s" % (epic, epic_md or "(epic.md missing!)"))
    story = state.get("active_story")
    if story:
        matches = sorted(glob.glob(os.path.join(tenx, "epics", epic, "stories", "%s*.md" % story)))
        if matches:
            parts.append("### Active story: %s\n%s" % (
                os.path.relpath(matches[0], os.path.dirname(tenx)), read_text(matches[0], limit=2500)))
        else:
            parts.append("WARNING: active story %s has no file under epics/%s/stories/." % (story, epic))
    if state.get("paused"):
        parts.append("NOTE: maintenance track is interrupting paused epic: %s" % json.dumps(state["paused"]))

status = read_text(os.path.join(tenx, "status.md"), limit=3000)
handoff = read_text(os.path.join(tenx, "handoff.md"))
current = handoff.split("## Handoff History")[0].strip()[:2500]
parts.append("### status.md\n" + (status or "(empty)"))
parts.append("### handoff.md — current handoff\n" + (current or "(empty)"))

if os.path.exists(os.path.join(tenx, ".override")):
    parts.append("NOTE: `.10x/.override` is present — main-thread code edits are currently allowed by the user.")

add_context("SessionStart", "\n\n".join(parts))

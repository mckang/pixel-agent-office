---
description: Initialize .10x/ project state (roadmap, epics, roles) for the 10x-Team workflow
---

# /init-project — Initialize Project State for 10x-Team

Set up the shared state that the 10x-Team skills (main thread), agents (`sde`, `dba`, `qa-engineer`, `security-engineer`, `sre`), and hooks use. Work is organized as **Roadmap → Epic → User Story**.

## Steps

1. **Check if state already exists.** If `.10x/` exists, tell the user and ask whether to keep it or reset it. Never delete it without explicit confirmation.

2. **Ask for the project name** (one question).

3. **Create the structure:**

```
.10x/
├── state.json
├── epics.json
├── roadmap.md               # roadmap-changelog.md is created by the hooks
├── status.md
├── handoff.md
├── epics/
│   └── maintenance/
│       ├── epic.md
│       └── stories/.gitkeep
├── decisions/
│   ├── cto/_index.md
│   ├── product-manager/_index.md
│   ├── architect/_index.md
│   ├── staff-engineer/_index.md
│   ├── engineering-manager/_index.md
│   ├── senior-engineer/_index.md
│   ├── devops/_index.md
│   ├── sde/_index.md          # agent-owned
│   ├── dba/_index.md          # agent-owned
│   ├── qa/_index.md           # agent-owned
│   ├── security/_index.md     # agent-owned
│   ├── sre/_index.md          # agent-owned
│   └── e2e/_index.md          # agent-owned (e2e-tester)
├── adrs/.gitkeep
├── specs/.gitkeep
├── reviews/.gitkeep
├── evidence/.gitkeep        # browser evidence (git-ignored except .gitkeep)
└── runbooks/.gitkeep
```

### `.10x/state.json` (exactly this; the hooks read it)
```json
{
  "roadmap_approved": false,
  "active_epic": null,
  "phase": "roadmap",
  "active_story": null,
  "paused": null
}
```

### `.10x/epics.json` (write it with the Write tool; the hook validates it and starts the changelog)
```json
{
  "epics": {
    "maintenance": {
      "title": "Maintenance", "status": "Ongoing", "priority": null, "milestone": null, "size": null,
      "depends_on": [], "created": "<today>",
      "history": [{"date": "<today>", "field": "status", "from": null, "to": "Ongoing", "reason": "created by /init-project"}]
    }
  }
}
```

### `.10x/roadmap.md`
Use the `roadmap.md` template from the /10x-team skill, with **Status: Draft**, the project name filled in, every other section empty (`(to be defined in R1–R5)`), and the generated-table markers under `## Epics` kept exactly as in the template:
```
<!-- epics:begin (generated from .10x/epics.json — do not edit by hand) -->
<!-- epics:end -->
```
Write `roadmap.md` **before** `epics.json`, so the hook can fill the table.

### `.10x/epics/maintenance/epic.md`
```markdown
# Epic: Maintenance  (`maintenance`)
Status lives in `.10x/epics.json` (always `Ongoing`).

## Goal
Bugs, small improvements, and chores that don't belong to a roadmap epic.

## Rules
- One story per bug/chore in `stories/`; bugs include repro steps and an AC requiring a regression test.
- Skips epic Phases 0–3; runs the story loop directly (sde → qa-engineer).
- Anything needing design work becomes a story in an epic or a new epic via /roadmap.

## Stories
| ID | Title | Priority | Size | Status |
|---|---|---|---|---|
```

### Role `_index.md` (each)
```markdown
# <Role> — Index

## Epics
| Epic | Description | Status |
|------|-------------|--------|

## Cross-cutting Notes
(none yet)
```

### `.10x/status.md`
```markdown
# Project Status

## Project: <name>
**Roadmap:** Draft (epic registry: `.10x/epics.json`) · **Active epic:** — · **Phase:** roadmap · **Last updated:** <today> by init-project

## Story Board — <active epic>
| Story | Title | Priority | Status | QA | E2E | Security |
|-------|-------|----------|--------|----|-----|----------|

## Current Story Tasks
| ID | Task | Owner | Status |
|----|------|-------|--------|

## Verdicts
| Date | Agent | Scope | Verdict | Report |
|------|-------|-------|---------|--------|

## Blocked
(none)

## Tech Debt (accepted issues)
(none)

## Risks
(none identified yet)
```

### `.10x/handoff.md`
```markdown
# Current Handoff

> Owned by the /10x-team orchestrator (main thread). Agents read this but never write it.

## From: init-project → To: Roadmap Stage (R1 Product Discovery)
**Date:** <today>

### Context
Project state initialized. No roadmap yet.

### Open Questions
- What is the product vision?
- Who are the target users and what problems do they have?
- What constraints apply (deadline, budget, team, platforms)?

---

## Handoff History
(none yet)
```

4. **Git:** if the project is a git repository, ask: "Track `.10x/` in git (shared with the team, default) or add it to `.gitignore` (private)?" Then commit with `chore(10x): initialize project state`. If it is not a git repository, skip this step and mention it — do not run `git init` unless the user asks.

5. **Confirm:** "Project state initialized. Run `/10x-team` to start the Roadmap Stage (product discovery → epics → priorities → baseline architecture)."

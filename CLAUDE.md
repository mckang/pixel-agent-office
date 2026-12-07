# pixel — Development Harness

This project is developed with the **10x-Team** workflow, organized as **Roadmap → Epic → User Story**:

```
Roadmap        living: initial R1–R6, then register / triage / reprioritize epics any time (/roadmap)
 └─ Epic       a large feature — designed once (Phases 0–3), delivered once (Phase 6)
     └─ Story  ≤ 1–2 days — implemented & verified in a loop (Phases 4–5)
         └─ Task  ≤ half a day — one `sde` dispatch
```

Conversational roles run as skills in the main thread; execution/review roles run as subagents; all cross-role context lives in `.10x/`. Hooks in `.claude/settings.json` enforce the rules below — if a hook blocks you, follow its reason; don't try to route around it.

## How work starts
- No `.10x/` yet → `/init-project`, then `/10x-team` (starts with the Roadmap Stage).
- Building the product → `/10x-team` resumes from `.10x/state.json` (roadmap, active epic, phase, active story).
- New big idea → `/roadmap add` (registered as `Proposed`); triage, reprioritize, hold, drop, split, history, pivot → `/roadmap`.
- Bug or small chore → the **maintenance** epic track in `/10x-team` (pauses and resumes the active epic).
- Questions that don't change the product (explain, explore, estimate) don't need the workflow.

## Roles
| Main thread (skills — talk with the user) | Subagents (dispatch with the Agent tool) |
|---|---|
| `/cto`, `/product-manager`, `/principal-architect`, `/staff-engineer`, `/engineering-manager`, `/senior-engineer`, `/devops-engineer` | `sde`, `dba`, `qa-engineer` (STORY/EPIC), `e2e-tester` (STORY/EPIC), `security-engineer` (STORY/EPIC), `sre` |

## Hard rules (hook-enforced)
1. **The main thread does not edit product code.** Writes outside `.10x/`, `.claude/`, `CLAUDE.md`, `README.md`, and `docs/` are blocked in the main thread once `.10x/` exists. Dispatch `sde`. The user can lift this temporarily with `! touch .10x/.override` (and `! rm .10x/.override` to restore) — never create that file yourself.
2. **Code only in the right place in the workflow.** `sde` may write product code only when `state.json` says: roadmap approved, an active epic (`In Progress` in `epics.json`), phase `4`/`5`/`integration`/`6`, and an ADR exists (ADR-000 baseline counts).
3. **`state.json` stays valid.** Every write to it is checked; an invalid or incoherent state is sent back for fixing immediately.
4. **Epics live in `.10x/epics.json`.** Status follows the lifecycle `Proposed → Ready → In Progress → Done` (+ `On Hold`, `Dropped`; `maintenance` is `Ongoing`); illegal transitions, a second `In Progress`, deletions, or any change to status/priority/milestone/size/depends_on/title without a history entry (date, field, from, to, reason) are rejected. Valid changes are appended to `.10x/roadmap-changelog.md` and the epic table in `roadmap.md` is regenerated — both are hook-owned, never edit them.
5. **State ownership.** Only the main thread writes `state.json`, `epics.json`, `roadmap.md`, `status.md`, `handoff.md`, `epics/**`, `adrs/`, `specs/`. Each agent writes only its own `.10x/decisions/<role>/` folder plus its reports. `qa-engineer` and `e2e-tester` may additionally write test files (and `.10x/evidence/`); `security-engineer`, `dba`, `sre` write nothing outside `.10x/`.
6. **Agents never touch git history** — no commit/push/checkout/reset/rebase/merge from a subagent. The main thread commits.
7. **Agents must return their structured report** (`STATUS:` / `VERDICT:` / `MODE:` header) and write their decision file; a SubagentStop hook sends them back if they don't.
8. **Status follows reports.** If an agent wrote a report or decision newer than `.10x/status.md`, the main thread is asked to update `status.md`/`handoff.md` before ending its turn.

## Conventions
- One active epic at a time; the `maintenance` epic may interrupt it (`state.json.paused`).
- Epic slugs: kebab-case, fixed at roadmap time, reused by every role (`decisions/<role>/<epic-slug>.md`).
- Stories: `.10x/epics/<epic-slug>/stories/US-NNN-<slug>.md`, numbering per epic, Given/When/Then acceptance criteria, vertical slices.
- ADRs: `000-baseline-architecture.md` from the roadmap stage; then `NNN-<title>.md` per epic decision. Immutable once accepted — supersede, don't edit.
- Reports: `.10x/reviews/YYYY-MM-DD-<epic-slug>[-US-NNN|-integration]-<role>-<kind>.md`.
- Talk to the user in Korean; write `.10x/` documents and code comments in English unless the user asks otherwise.
- Git repository. The main thread commits at workflow checkpoints; subagents never touch git history. `.10x/` (workflow state, reviews, evidence) is git-ignored and not published — a fresh clone has no `.10x/`, so run `/init-project` to start your own.

## Git workflow (branch → PR → merge)
- `main` is protected on GitHub: no direct pushes (admins included), changes land only through a pull request with the `check` CI job green, squash merge, linear history. Never push to `main` or force-push.
- **Epics:** at Phase 0 the main thread creates `epic/<epic-slug>` from an up-to-date `main`; all of the epic's story and fix commits go there and are pushed regularly. Open a **draft PR** early (title `Epic: <title>`), mark it ready after integration QA/Security/E2E pass, and merge at Phase 6 before packaging/installing from `main`. Tag the release on the merge commit.
- **Maintenance stories / chores / docs:** one short branch each — `fix/<slug>`, `chore/<slug>` or `docs/<slug>` — and one PR.
- PR body: epic/story summary, AC checklist, verification verdicts (QA/Security/E2E/SRE), test commands run, known caveats; ends with the attribution line. No `.10x/` paths or private data in PRs.
- Merging needs the user's OK (they merge, or tell the main thread to `gh pr merge --squash --delete-branch`). After merge: `git switch main && git pull --ff-only`, delete the local branch.
- Commit identity is the GitHub noreply address (repo-local git config). The pre-publication history is kept locally on `archive/pre-public-history` and is never pushed.

## Browser / E2E
- `e2e-tester` and the `e2e-browser` skill drive a real browser: **Aside** when the `aside` CLI is ready (the user's real browser and sessions), otherwise **Playwright** (MCP tools, else the project's library). `bash .claude/tools/browser-detect.sh` shows which.
- Pixel Office is an Electron app, so its E2E tests drive the built app with Playwright's `_electron` (project library) — see `e2e/helpers.ts`.
- Mutating actions only on LOCAL targets (localhost, *.test) unless the user approved them; never type real credentials.

## Harness files
- `.claude/skills/`, `.claude/agents/`, `.claude/commands/` — the 10x-Team roles and commands (`/init-project`, `/roadmap`), derived from github.com/Jaan-Mustafa/10x-Team (MIT)
- `.claude/hooks/` — enforcement scripts (Python 3.9, stdlib only)
- `.claude/tools/` — `browser-detect.sh` (Aside/Playwright choice), `aside_repl.py` (saves Aside screenshots via stdout); adapted from gstack (github.com/garrytan/gstack, MIT)
- `.claude/settings.json` — hook wiring + permissions

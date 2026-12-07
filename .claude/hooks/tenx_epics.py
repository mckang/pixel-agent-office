"""Epic registry (.10x/epics.json): lifecycle rules, change history, and the rendered
roadmap table. Python 3.9, stdlib only.

epics.json
{
  "epics": {
    "<slug>": {
      "title": str, "status": str, "priority": int|null, "milestone": str|null,
      "size": "S"|"M"|"L"|"XL"|null, "depends_on": [slug], "created": "YYYY-MM-DD",
      "history": [{"date": str, "field": str, "from": any, "to": any, "reason": str}]
    }
  }
}
"""
import datetime
import json
import os

STATUSES = ("Proposed", "Ready", "In Progress", "On Hold", "Done", "Dropped", "Ongoing")

# allowed status transitions; None = newly registered
TRANSITIONS = {
    None: ("Proposed", "Ready", "Ongoing"),
    "Proposed": ("Ready", "Dropped"),
    "Ready": ("In Progress", "On Hold", "Proposed", "Dropped"),
    "In Progress": ("Done", "On Hold", "Dropped"),
    "On Hold": ("Ready", "In Progress", "Dropped"),
    "Dropped": ("Proposed",),
    "Done": (),
    "Ongoing": (),
}

# fields whose every change needs a history entry with a reason
TRACKED = ("title", "status", "priority", "milestone", "size", "depends_on")

SIZES = ("S", "M", "L", "XL")
MAINTENANCE = "maintenance"

SORT_ORDER = {"In Progress": 0, "Ready": 1, "On Hold": 2, "Proposed": 3, "Done": 4, "Dropped": 5, "Ongoing": 6}

BEGIN = "<!-- epics:begin (generated from .10x/epics.json — do not edit by hand) -->"
END = "<!-- epics:end -->"


def epics_path(tenx):
    return os.path.join(tenx, "epics.json")


def snapshot_path(tenx):
    return os.path.join(tenx, ".runtime", "epics.snapshot.json")


def _load(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def load_epics(tenx):
    """Return (epics_dict, error)."""
    path = epics_path(tenx)
    if not os.path.isfile(path):
        return None, "`.10x/epics.json` does not exist"
    try:
        doc = _load(path)
    except (OSError, ValueError) as e:
        return None, "`.10x/epics.json` is not valid JSON (%s)" % e
    if not isinstance(doc, dict) or not isinstance(doc.get("epics"), dict):
        return None, '`.10x/epics.json` must be {"epics": {<slug>: {...}}}'
    return doc["epics"], None


def load_snapshot(tenx):
    try:
        return _load(snapshot_path(tenx)).get("epics", {})
    except (OSError, ValueError, AttributeError):
        return {}


def save_snapshot(tenx, epics):
    os.makedirs(os.path.dirname(snapshot_path(tenx)), exist_ok=True)
    with open(snapshot_path(tenx), "w", encoding="utf-8") as f:
        json.dump({"epics": epics}, f, ensure_ascii=False, indent=2)


def in_progress(epics):
    return [s for s, e in epics.items() if isinstance(e, dict) and e.get("status") == "In Progress"]


def _has_cycle(epics):
    state = {}

    def visit(s):
        if state.get(s) == 1:
            return True
        if state.get(s) == 2:
            return False
        state[s] = 1
        for d in (epics.get(s) or {}).get("depends_on") or []:
            if d in epics and visit(d):
                return True
        state[s] = 2
        return False

    return any(visit(s) for s in epics)


def validate(new, old, tenx, roadmap_approved):
    """Validate the registry against its previous snapshot.
    Returns (errors, changes) where changes = [(slug, field, from, to, reason)]."""
    errors, changes = [], []

    for slug in old:
        if slug not in new:
            errors.append("epic `%s` was removed — epics are never deleted; set status `Dropped` with a reason" % slug)

    for slug, e in new.items():
        where = "epic `%s`" % slug
        if not isinstance(e, dict):
            errors.append(where + " must be an object")
            continue
        for key in ("title", "status", "history"):
            if key not in e:
                errors.append("%s: missing `%s`" % (where, key))
        status = e.get("status")
        if status not in STATUSES:
            errors.append("%s: status %r not one of %s" % (where, status, ", ".join(STATUSES)))
            continue
        if (status == "Ongoing") != (slug == MAINTENANCE):
            errors.append("%s: only `maintenance` uses status `Ongoing` (and it always does)" % where)
        history = e.get("history")
        if not isinstance(history, list):
            errors.append(where + ": `history` must be a list")
            continue
        deps = e.get("depends_on") or []
        if not isinstance(deps, list):
            errors.append(where + ": `depends_on` must be a list of slugs")
            deps = []
        for d in deps:
            if d == slug:
                errors.append(where + ": cannot depend on itself")
            elif d not in new:
                errors.append("%s: depends on unknown epic `%s`" % (where, d))
        if e.get("size") not in (None,) + SIZES:
            errors.append("%s: size must be one of %s or null" % (where, "/".join(SIZES)))
        if e.get("priority") is not None and not (isinstance(e["priority"], int) and e["priority"] >= 1):
            errors.append(where + ": priority must be a positive integer (1 = highest) or null")

        # --- history: append-only, and every tracked change explained
        prev = old.get(slug)
        prev_hist = (prev or {}).get("history") or []
        if history[:len(prev_hist)] != prev_hist:
            errors.append(where + ": history is append-only — earlier entries were changed or removed")
            continue
        added = history[len(prev_hist):]
        for h in added:
            if not isinstance(h, dict) or not str(h.get("reason") or "").strip() or not h.get("field") or not h.get("date"):
                errors.append(where + ": each new history entry needs `date`, `field`, `from`, `to` and a non-empty `reason`")
                break
        fields_logged = {h.get("field") for h in added if isinstance(h, dict)}

        for field in TRACKED:
            before = (prev or {}).get(field) if prev else None
            after = e.get(field)
            if prev is not None and before == after:
                continue
            if prev is None and field != "status":
                continue  # a new epic only needs its creation (status) entry
            if field not in fields_logged:
                errors.append("%s: `%s` changed (%r → %r) without a history entry explaining why" % (where, field, before, after))
                continue
            reason = next((h.get("reason") for h in reversed(added) if isinstance(h, dict) and h.get("field") == field), "")
            changes.append((slug, field, before, after, reason))

        # --- status transition rules
        before_status = prev.get("status") if prev else None
        if status != before_status:
            if status not in TRANSITIONS.get(before_status, ()):
                errors.append("%s: status `%s` → `%s` is not an allowed transition (allowed: %s)" % (
                    where, before_status or "new", status, ", ".join(TRANSITIONS.get(before_status, ())) or "none — terminal"))
            if status == "Ready":
                missing = [k for k in ("priority", "milestone", "size") if e.get(k) in (None, "")]
                if missing:
                    errors.append("%s: `Ready` requires %s (triage first)" % (where, ", ".join(missing)))
                if not os.path.isfile(os.path.join(tenx, "epics", slug, "epic.md")):
                    errors.append("%s: `Ready` requires `.10x/epics/%s/epic.md`" % (where, slug))
            if status == "In Progress":
                if not roadmap_approved:
                    errors.append(where + ": no epic can start before the initial roadmap is approved")
                undone = [d for d in deps if (new.get(d) or {}).get("status") != "Done"]
                if undone:
                    errors.append("%s: cannot start — dependencies not Done: %s" % (where, ", ".join(undone)))
            if status == "Done" and not os.path.isfile(os.path.join(tenx, "epics", slug, "retro.md")):
                errors.append("%s: `Done` requires `.10x/epics/%s/retro.md` (epic closing retro)" % (where, slug))

    if len(in_progress(new)) > 1:
        errors.append("more than one epic is `In Progress` (%s) — only one active epic at a time" % ", ".join(in_progress(new)))
    if MAINTENANCE not in new:
        errors.append("the `maintenance` epic (status `Ongoing`) must exist")
    if not errors and _has_cycle(new):
        errors.append("`depends_on` contains a cycle")
    return errors, changes


def consistency_warnings(epics, state):
    """Cross-file checks between epics.json and state.json (warnings, not hard errors:
    the two files are written one after the other)."""
    if not epics or not state:
        return []
    warns = []
    active = state.get("active_epic")
    paused = (state.get("paused") or {}).get("epic") if isinstance(state.get("paused"), dict) else None
    running = in_progress(epics)
    if active and active != MAINTENANCE:
        if active not in epics:
            warns.append("state.active_epic `%s` is not in epics.json" % active)
        elif epics[active].get("status") != "In Progress":
            warns.append("state.active_epic `%s` has status `%s` in epics.json (expected `In Progress`)" % (active, epics[active].get("status")))
    for s in running:
        if s not in (active, paused):
            warns.append("epic `%s` is `In Progress` in epics.json but is neither state.active_epic nor state.paused.epic" % s)
    return warns


def _fmt(v):
    if isinstance(v, list):
        return ", ".join(v) or "—"
    return "—" if v in (None, "") else str(v)


def render_table(epics):
    rows = sorted(epics.items(), key=lambda kv: (SORT_ORDER.get(kv[1].get("status"), 9), kv[1].get("priority") or 999, kv[0]))
    out = [BEGIN, "| Epic | Status | Priority | Size | Milestone | Depends on |", "|---|---|---|---|---|---|"]
    for slug, e in rows:
        out.append("| [%s](epics/%s/epic.md) `%s` | %s | %s | %s | %s | %s |" % (
            e.get("title", slug), slug, slug, e.get("status"), _fmt(e.get("priority")), _fmt(e.get("size")),
            _fmt(e.get("milestone")), _fmt(e.get("depends_on"))))
    out.append(END)
    return "\n".join(out)


def update_roadmap(tenx, epics):
    """Rewrite the generated epic table in roadmap.md. Returns 'changed', 'same' or 'no-markers'."""
    path = os.path.join(tenx, "roadmap.md")
    try:
        with open(path, encoding="utf-8") as f:
            text = f.read()
    except OSError:
        return "no-markers"
    b, e = text.find(BEGIN), text.find(END)
    if b < 0 or e < b:
        return "no-markers"
    new_text = text[:b] + render_table(epics) + text[e + len(END):]
    if new_text == text:
        return "same"
    with open(path, "w", encoding="utf-8") as f:
        f.write(new_text)
    return "changed"


CHANGELOG_HEAD = ("# Roadmap Changelog\n\n"
                  "> Written automatically by the 10x harness from changes to `.10x/epics.json`. Do not edit by hand.\n\n"
                  "| When | Epic | Field | Change | Reason |\n|---|---|---|---|---|\n")


def append_changelog(tenx, changes):
    if not changes:
        return 0
    path = os.path.join(tenx, "roadmap-changelog.md")
    now = datetime.datetime.now().strftime("%Y-%m-%d %H:%M")
    new_file = not os.path.isfile(path)
    with open(path, "a", encoding="utf-8") as f:
        if new_file:
            f.write(CHANGELOG_HEAD)
        for slug, field, before, after, reason in changes:
            change = ("registered as %s" % after) if (field == "status" and before is None) else "%s → %s" % (_fmt(before), _fmt(after))
            f.write("| %s | `%s` | %s | %s | %s |\n" % (now, slug, field, change, str(reason).replace("|", "/").replace("\n", " ")))
    return len(changes)

"""Shared helpers for the 10x-Team harness hooks. Python 3.9, stdlib only."""
import json
import os
import sys

AGENT_ROLES = {
    # agent name -> its folder under .10x/decisions/
    "sde": "sde",
    "dba": "dba",
    "qa-engineer": "qa",
    "security-engineer": "security",
    "sre": "sre",
    "e2e-tester": "e2e",
}

# Agents that may also write test files and browser evidence (.10x/evidence/)
VERIFIER_AGENTS = {"qa-engineer", "e2e-tester"}

# Agents that must not write anything outside .10x/
READ_ONLY_AGENTS = {"security-engineer", "dba", "sre"}

# Valid values of state.json "phase"
PHASES = ("roadmap", "0", "1", "2", "3", "4", "5", "integration", "6", "closing")

# Phases in which the sde agent may write product code
CODE_PHASES = ("4", "5", "integration", "6")


def read_input():
    try:
        return json.load(sys.stdin)
    except Exception:
        return {}


def project_dir(data):
    return os.path.realpath(os.environ.get("CLAUDE_PROJECT_DIR") or data.get("cwd") or os.getcwd())


def tenx_dir(data):
    return os.path.join(project_dir(data), ".10x")


def rel_to_project(data, path):
    """Return the path relative to the project root, or None if it lies outside."""
    if not path:
        return None
    root = project_dir(data)
    if not os.path.isabs(path):
        path = os.path.join(data.get("cwd") or root, path)
    full = os.path.realpath(path)
    if full != root and not full.startswith(root + os.sep):
        return None
    return os.path.relpath(full, root)


def agent_type(data):
    """Name of the subagent making this call, or None for the main thread."""
    return data.get("agent_type") or None


def deny(reason):
    print(json.dumps({
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": reason,
        }
    }))
    sys.exit(0)


def add_context(event, text):
    print(json.dumps({"hookSpecificOutput": {"hookEventName": event, "additionalContext": text}}))
    sys.exit(0)


def block(reason):
    print(json.dumps({"decision": "block", "reason": reason}))
    sys.exit(0)


def read_text(path, limit=None):
    try:
        with open(path, encoding="utf-8") as f:
            text = f.read()
    except OSError:
        return ""
    if limit and len(text) > limit:
        text = text[:limit] + "\n…(truncated)"
    return text


def has_adr(data):
    adrs = os.path.join(tenx_dir(data), "adrs")
    try:
        return any(n.endswith(".md") for n in os.listdir(adrs))
    except OSError:
        return False


def is_test_path(rel):
    p = rel.replace(os.sep, "/").lower()
    name = p.rsplit("/", 1)[-1]
    parts = p.split("/")[:-1]
    if any(d in ("test", "tests", "__tests__", "spec", "specs", "e2e", "fixtures", "__fixtures__", "testdata") for d in parts):
        return True
    return (
        name.startswith("test_")
        or name == "conftest.py"
        or any(tag in name for tag in ("_test.", ".test.", ".spec.", "_spec."))
    )


def load_state(data):
    """Parse .10x/state.json. Returns (state_dict, error_message)."""
    path = os.path.join(tenx_dir(data), "state.json")
    if not os.path.isfile(path):
        return None, "`.10x/state.json` does not exist"
    try:
        with open(path, encoding="utf-8") as f:
            state = json.load(f)
    except (OSError, ValueError) as e:
        return None, "`.10x/state.json` is not valid JSON (%s)" % e
    if not isinstance(state, dict):
        return None, "`.10x/state.json` must be a JSON object"
    return state, None


def validate_state(state):
    """Return a list of problems with a parsed state.json (empty if fine)."""
    problems = []
    for key in ("roadmap_approved", "active_epic", "phase", "active_story", "paused"):
        if key not in state:
            problems.append("missing key `%s`" % key)
    phase = str(state.get("phase"))
    if phase not in PHASES:
        problems.append("`phase` is %r; must be one of %s" % (state.get("phase"), ", ".join(PHASES)))
    if not isinstance(state.get("roadmap_approved"), bool):
        problems.append("`roadmap_approved` must be true/false")
    if phase not in ("roadmap",) and not state.get("active_epic"):
        problems.append("`active_epic` must be set when phase is %r" % phase)
    if phase in ("4", "5") and not state.get("active_story"):
        problems.append("`active_story` must be set during the story loop (phase 4/5)")
    if state.get("active_epic") and not state.get("roadmap_approved"):
        problems.append("an epic cannot be active before `roadmap_approved` is true")
    paused = state.get("paused")
    if paused is not None and not (isinstance(paused, dict) and paused.get("epic")):
        problems.append("`paused` must be null or {epic, phase, story}")
    return problems

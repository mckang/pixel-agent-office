#!/usr/bin/env bash
# browser-detect.sh — pick the E2E browser driver: Aside first, Playwright otherwise.
#
# Prints labelled lines; the LAST line is the decision:
#   ASIDE_STATUS=<READY|NEEDS_ASIDE|ASIDE_CLI_MISSING|ASIDE_NOT_RUNNING|ASIDE_TIMEOUT|ASIDE_CLI_ERROR|ASIDE_SKIPPED>
#   ASIDE_BIN=<path>                      (only when READY)
#   PLAYWRIGHT_LIB=<project|none>         (playwright / @playwright/test resolvable from the project)
#   PLAYWRIGHT_TEST=<yes|no>              (a playwright.config.* exists → regression specs can live in the repo)
#   DRIVER=aside | DRIVER=playwright
#
# DRIVER=playwright means: use the Playwright MCP tools (mcp__playwright__*) when they are
# available to you, otherwise the project's Playwright library. If neither works, the caller
# must report BLOCKED — never substitute curl or unit tests for the browser step.
#
# Probe logic adapted from gstack's browse skill (github.com/garrytan/gstack, MIT).
# Env: TENX_SKIP_ASIDE=1 forces Playwright. Bash 3.2 + POSIX tools.
set -u

bounded() {  # run with a 30s deadline; 125 = no deadline mechanism available
  if command -v gtimeout >/dev/null 2>&1; then gtimeout 30 "$@"
  elif command -v timeout >/dev/null 2>&1; then timeout 30 "$@"
  elif command -v perl >/dev/null 2>&1; then perl -e 'alarm(shift);exec(@ARGV)' 30 "$@"
  else return 125; fi
}

ROOT="${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"

# ---- Aside -------------------------------------------------------------------
ASIDE=""
if command -v aside >/dev/null 2>&1; then ASIDE=$(command -v aside)
elif [ -x "$HOME/.local/bin/aside" ]; then ASIDE="$HOME/.local/bin/aside"; fi

if [ "${TENX_SKIP_ASIDE:-}" = "1" ]; then
  STATUS=ASIDE_SKIPPED
elif [ -z "$ASIDE" ]; then
  if [ -d /Applications/Aside.app ] || [ -d "$HOME/Applications/Aside.app" ]; then STATUS=ASIDE_CLI_MISSING
  else STATUS=NEEDS_ASIDE; fi
else
  rc=0; out=$(bounded "$ASIDE" repl 'console.log("ASIDE_READY " + pwd)' 2>&1) || rc=$?
  case "$rc" in
    124|142) STATUS=ASIDE_TIMEOUT ;;
    125) STATUS=ASIDE_CLI_ERROR ;;
    0) if printf '%s\n' "$out" | grep -q '^ASIDE_READY '; then STATUS=READY; else STATUS=ASIDE_NOT_RUNNING; fi ;;
    *) case "$out" in *"isn't running"*|*"not running"*) STATUS=ASIDE_NOT_RUNNING ;; *) STATUS=ASIDE_CLI_ERROR ;; esac ;;
  esac
  unset out
fi
echo "ASIDE_STATUS=$STATUS"
[ "$STATUS" = READY ] && echo "ASIDE_BIN=$ASIDE"

# ---- Playwright (fallback) ----------------------------------------------------
LIB=none
if command -v node >/dev/null 2>&1; then
  if (cd "$ROOT" && node -e 'try{require.resolve("playwright")}catch(e){require.resolve("@playwright/test")}' >/dev/null 2>&1); then LIB=project; fi
fi
echo "PLAYWRIGHT_LIB=$LIB"
if ls "$ROOT"/playwright.config.* >/dev/null 2>&1; then echo "PLAYWRIGHT_TEST=yes"; else echo "PLAYWRIGHT_TEST=no"; fi

if [ "$STATUS" = READY ]; then echo "DRIVER=aside"; else echo "DRIVER=playwright"; fi

#!/usr/bin/env bash
# Stripped Pi lab: no built-in tools, skills, prompt templates, context files, discovered extensions or MCP.
# Only the ValiseMemo extension is loaded. Project-local .pi/ files are ignored (--no-approve); the system
# prompt is passed explicitly instead.
#
# Env:
#   VALISE_DB            memory database (default: ~/.valisememo/pi-lab.db, outside the repo)
#   VALISE_RECORD_DIR and VALISE_RECORD_SYNTHETIC=1: opt in only for the synthetic protocol in eval/smoke/run.md
#   VALISE_PI_SESSIONS   Pi session files (default: ~/.valisememo/pi-sessions)
#   VALISE_TZ            IANA zone for <memory now="…"> (default: system zone)
#   VALISE_CHEAP_MODEL, VALISE_COMPILE_TIMEOUT_MS (180000), VALISE_SHUTDOWN_COMPILE_MS (240000): see adapters/pi
#   VALISE_CONFIG        settings file (default ~/.valisememo/config.json): privacy_mode, model_location, privacy
#   VALISE_PRIVACY_MODE  local | balanced | strict (default balanced; docs/06 §6.2); env beats the file
#   VALISE_MODEL_LOCATION local | cloud (default cloud; set it yourself, it is never inferred)
#   VALISE_PRIVACY       per-category overrides, e.g. "health=open,money=private" (open|private|sealed|ask)
#   VALISE_PI_STDIN=1    pass a non-TTY stdin through to Pi (piped input). By default a non-TTY stdin is
#                        replaced by /dev/null: Pi in print mode reads it to EOF, so an inherited stdin that
#                        never closes (a tool shell, a CI step) hangs the run (M-fix-11).
# Extra arguments are passed to pi (for example --model, or --print "…").
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
PI="$HERE/node_modules/.bin/pi"
if [ ! -x "$PI" ]; then
  echo "Pi is not installed for the evaluation harness. Run: (cd \"$HERE\" && npm ci)" >&2
  exit 1
fi
SESSIONS="${VALISE_PI_SESSIONS:-$HOME/.valisememo/pi-sessions}"
# Recording must supply its DB explicitly and validate its parent as-is in the extension.
if [ -z "${VALISE_RECORD_DIR:-}" ]; then
  export VALISE_DB="${VALISE_DB:-$HOME/.valisememo/pi-lab.db}"
  mkdir -p "$(dirname "$VALISE_DB")" "$SESSIONS"
  chmod 700 "$(dirname "$VALISE_DB")" "$SESSIONS" 2>/dev/null || true
else
  umask 077
fi

if [ ! -t 0 ] && [ "${VALISE_PI_STDIN:-}" != "1" ]; then
  exec </dev/null
fi

exec "$PI" \
  --no-tools --no-skills --no-prompt-templates --no-context-files --no-extensions --no-mcp --no-approve \
  --system-prompt "$HERE/.pi/SYSTEM.md" \
  --session-dir "$SESSIONS" \
  -e "$ROOT/adapters/pi/index.ts" \
  "$@"

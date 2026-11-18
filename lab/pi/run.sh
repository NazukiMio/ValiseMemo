#!/usr/bin/env bash
# Stripped Pi lab: no built-in tools, skills, prompt templates, context files, discovered extensions or MCP.
# Only the ValiseMemo extension is loaded. Project-local .pi/ files are ignored (--no-approve); the system
# prompt is passed explicitly instead.
#
# Env:
#   VALISE_DB            memory database (default: ~/.valisememo/pi-lab.db, outside the repo)
#   VALISE_PI_SESSIONS   Pi session files (default: ~/.valisememo/pi-sessions)
#   VALISE_TZ            IANA zone for <memory now="…"> (default: system zone)
# Extra arguments are passed to pi (for example --model, or --print "…").
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
PI="$HERE/node_modules/.bin/pi"
if [ ! -x "$PI" ]; then
  echo "Pi is not installed for the lab. Run: (cd \"$HERE\" && npm ci)" >&2
  exit 1
fi
export VALISE_DB="${VALISE_DB:-$HOME/.valisememo/pi-lab.db}"
SESSIONS="${VALISE_PI_SESSIONS:-$HOME/.valisememo/pi-sessions}"
mkdir -p "$(dirname "$VALISE_DB")" "$SESSIONS"
chmod 700 "$(dirname "$VALISE_DB")" "$SESSIONS" 2>/dev/null || true

exec "$PI" \
  --no-tools --no-skills --no-prompt-templates --no-context-files --no-extensions --no-mcp --no-approve \
  --system-prompt "$HERE/.pi/SYSTEM.md" \
  --session-dir "$SESSIONS" \
  -e "$ROOT/adapters/pi/index.ts" \
  "$@"

#!/usr/bin/env bash
# Compatibility entry point for the Pi evaluation harness.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
exec "$ROOT/eval/harnesses/pi/run.sh" "$@"

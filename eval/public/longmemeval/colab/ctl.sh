#!/usr/bin/env bash
# Start / inspect / stop the Colab G4 Inkling endpoint with the local `colab` CLI (google-colab-cli).
# Usage: ctl.sh up|status|down|usage        Env: TUNNEL=cloudflared (default) | tailscale (then TS_AUTHKEY must be set)
# `up` spends compute units: it creates a G4 session, runs serve_inkling.py in the background, waits for the endpoint,
# and writes ~/.config/valisememo/colab.env (mode 600) without printing the key. `down` stops the session (stops the burn).
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
S="${COLAB_SESSION:-lme}"
dir="$HOME/.config/valisememo"; env_file="$dir/colab.env"; raw="$dir/colab-up.raw"; pidf="$dir/colab-up.pid"
umask 077; mkdir -p "$dir"

case "${1:-}" in
  up)
    if colab sessions 2>&1 | grep -q "$S"; then echo "session '$S' already exists; run '$0 down' first or use status" >&2; exit 1; fi
    colab usage
    colab new -s "$S" --gpu G4
    args=(--env "LME_TUNNEL=${TUNNEL:-cloudflared}")
    [ "${TUNNEL:-cloudflared}" = tailscale ] && args+=(--env "TS_AUTHKEY=${TS_AUTHKEY:?set TS_AUTHKEY for tailscale}")
    : > "$raw"
    nohup colab exec -s "$S" --timeout 0 "${args[@]}" -f "$here/serve_inkling.py" > "$raw" 2>&1 < /dev/null &
    echo $! > "$pidf"
    echo "serving in the background (pid $(cat "$pidf")); waiting for the endpoint, up to 60 min ..."
    for _ in $(seq 1 720); do
      if grep -q '^LME_QWEN_API_KEY=' "$raw" 2>/dev/null && grep -q '^LME_QWEN_MODEL_MAIN=' "$raw"; then
        grep -E '^LME_QWEN_(BASE_URL|API_KEY|MODEL|MODEL_MAIN)=' "$raw" | tail -4 > "$env_file"; chmod 600 "$env_file"
        sed -E 's/^(LME_QWEN_API_KEY=).*/\1<hidden>/' "$raw" | tail -12
        echo "wrote $env_file (mode 600). Next: node eval/public/longmemeval/colab/check.mjs"; exit 0
      fi
      kill -0 "$(cat "$pidf")" 2>/dev/null || { echo "colab exec ended early; last lines:" >&2; sed -E 's/^(LME_QWEN_API_KEY=).*/\1<hidden>/' "$raw" | tail -20 >&2; exit 1; }
      sleep 5
    done
    echo "timed out waiting; run '$0 status' and '$0 down'" >&2; exit 1 ;;
  status)
    colab status -s "$S" || true; colab usage
    if [ -f "$pidf" ] && kill -0 "$(cat "$pidf")" 2>/dev/null; then echo "local exec: running (pid $(cat "$pidf"))"; else echo "local exec: not running"; fi
    [ -f "$raw" ] && sed -E 's/^(LME_QWEN_API_KEY=).*/\1<hidden>/' "$raw" | grep -E 'status:|ENGINE|test call' | tail -3 || true ;;
  down)
    [ -f "$pidf" ] && kill "$(cat "$pidf")" 2>/dev/null || true
    colab stop -s "$S" || true
    rm -f "$raw" "$pidf"; colab usage ;;
  usage) colab usage ;;
  *) echo "usage: $0 up|status|down|usage" >&2; exit 2 ;;
esac

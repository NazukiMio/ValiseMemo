#!/usr/bin/env bash
set -euo pipefail
umask 077
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE/../../.."
ROOT="$(mktemp -d /tmp/pi-oss-qualification.XXXXXXXX)"

python3 -B "$HERE/model-stub.py" > "$ROOT/mem0-model.url" &
MEM0_MODEL_PID=$!
trap 'kill "$MEM0_MODEL_PID" 2>/dev/null || true' EXIT

for attempt in {1..50}; do
  if [[ -s "$ROOT/mem0-model.url" ]]; then break; fi
  sleep 0.1
done
MEM0_STUB_URL="$(cat "$ROOT/mem0-model.url")"
[[ -n "$MEM0_STUB_URL" ]]
MEM0_BENCHMARK_MODEL_URL="$MEM0_STUB_URL/v1" \
  MEM0_CHAT_MODEL="benchmark-memory" \
  MEM0_EMBEDDING_URL="$MEM0_STUB_URL/v1" \
  MEM0_EMBEDDING_DIMENSIONS=8 \
  MEM0_METRICS_URL="$MEM0_STUB_URL/metrics" \
  node eval/benchmark/run.mjs --stub --lane eval/benchmark/valisememo.json --lane "$HERE/mem0.json" --output "$ROOT/run"

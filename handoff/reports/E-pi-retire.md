# Retire the Hindsight benchmark lane

The active Pi comparison is ValiseMemo and Mem0 OSS. Graphify remains a separate archive benchmark. The previous benchmark branch and its reports and synthetic artifacts remain available for review.

The active benchmark now omits the retired lane manifest, launcher, API control and service helpers, and its dedicated stub schema and reranker protocols. The embedding meter retains the Mem0 route and counters. The isolated checkout's dedicated Python environment, npm installation and bundled extension copy were removed. Shared caches, Mem0, the local embedder and qualification artifacts were retained.

`bash eval/benchmark/backends/qualify.sh` exited zero with ValiseMemo and Mem0 both complete. Each ran the original frozen 17 user turns in 12 Pi sessions and returned a successful native forget receipt. ValiseMemo logged 14 compile attempts and Mem0 logged 40 local stub embedding requests. All inference was local and synthetic. The run summary is under `/private/tmp/pi-oss-qualification.Dgrb2MIf/run`.

`rg -i hindsight eval/benchmark` returned no matches. `git diff --check` passed. Both earlier Hindsight raw artifact directories remained present. No historical report or product path changed.

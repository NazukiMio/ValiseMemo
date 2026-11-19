# E-pi-2 — Qualify Hindsight and Mem0 OSS Pi lanes

Role: Dev (evaluation only). Suggested model: GPT-6.2 Sol / high. Use the codex/pi-memory-benchmark isolated worktree and read GPT.md. Send a concrete plan and wait for approval before edits or dependency installation.

## Finish line

Prove (or produce exact terminal evidence blocking) the approved Hindsight official Pi and Mem0 OSS self-hosted comparison lanes. Use public open-source versions and pin identities. Hindsight is first. Mem0 OSS must use only a thin Pi lifecycle/boundary bridge, with native Mem0 storage, retrieval/deletion and no custom memory heuristics. Agentmemory is the Hindsight fallback when the exact blocker warrants it. Keep samfoy/pi-memory a candidate, no third test unless scoped.

- Preflight current macOS environment: Docker not on PATH, uv is installed, current stock Python is 3.15, no direct API-key envs were present, Pi xAI login was previously ready. Explore official isolated alternatives (supported Python, uv, embedded/local service, documented xAI flow), public npm/PyPI source and exact runtime deps. No access to credential files beyond invocation of credential-owning officially supported commands and no global settings/install/daemon changes. Model/account setup that genuinely needs the user must be reported with exact requirement. No paid providers in qualification; stub or documented local backend only.
- Budget observability matters: capture whether model calls/embedding/rerank/usage/deletion state are observable and sandbox model endpoint or collect typed counters. Confirm same isolated data/model configuration is feasible, disallow Git/other corpus auto-seeding and unintended process config reads.
- Implement benchmark-only lane launch code and Mem0 OSS bridge as feasible under eval/benchmark/backends, and prove it with minimal synthetic in-memory or loopback stubs. Coordinate common runner I/O with Orchestrator and E-pi-1. Record pinned versions, actual commands, outputs, real vs stub, default/forced modes, limitations in handoff/reports/E-pi-2.md. For blockers, leave setup instructions and runnable unaffected parts.

No product edits, staging, paid provider calls, user/global config edits, original checkout, eval/datasets or future.

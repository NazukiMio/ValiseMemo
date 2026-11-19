# E-pi-1 — Reusable Pi memory benchmark runner

Role: Dev (evaluation only). Suggested model: GPT-6.2 Sol / high. Use the isolated codex/pi-memory-benchmark worktree based on 83d7776. Send a concrete plan, then wait for approval before editing. Read GPT.md, docs/07_evaluation.md, eval/smoke/{script,expected,run}.md and inspect the Pi lab.

## Finish line

Produce a reproducible paired Pi benchmark in eval/benchmark with a frozen bilingual-capable but primarily invented-Chinese dialogue and rubric, a shared RPC driver usable by any lane, and auditable metrics and artifacts. Reuse the existing smoke sequence where suitable and add held-out update/recall/abstention probes. Separate planting from probes. Include the confidential positive/negative pair and a genuine native forget operation followed by a fresh-session probe. Keep user sequence, prompt, model, Pi version and session boundaries aligned. No private project data or raw model outputs in tracked files.

- Publish the shared fixture/rubric early, before any paid run, and give the Orchestrator its paths and format. Include earlier/new fact, ordinary recall, private unrelated and relevant probes, forget and clean surviving control, plus blinded comparison of answers.
- Runner launch should accept an explicit Pi lane config or executable plus arguments, use a separate agent directory, working directory, transcript/store scope and environment allowlist for each lane. Read only synthetic RPC events and isolated transcripts. Do not use mutating global RPC settings or change user settings. Extension tools can differ by lane; keep unrelated tools disabled. Actual answers can vary across lanes.
- Capture raw local artifacts and produce a compact structured summary with per-probe pass counts and manual blind-review payloads, first model text latency, total visible turn time, post-turn/close flush timing, and usage from available events. An unavailable count must remain unknown, never zero. Attribute backend capture, embeddings, reranking, and any polling separately; support import of auxiliary usage. Implement a budget gate for paid runs by requiring auditable pricing/reservation or a hard controlled gateway; never claim an unknown backend charge was within five dollars.
- Exercise the real Pi path with the existing loopback stub plus focused runner checks; provide a usable command and English report. The external backend task is separate and coordinates with your lane interface. Do not spend provider credits yourself. Use only isolated temp or the evaluation folder, no staging.

No product edits, no original checkout, and never access eval/datasets or future.

# T-lme-1 — First scored LongMemEval run

Entry: accepted E-lme-1. Suggested tier: Sonnet / low for the runs, Sonnet / medium for the report (see `CLAUDE-ROUTING.md`). Edits only `eval/results/longmemeval-*`, `eval/public/longmemeval/ledger.json` (through the runner) and `handoff/reports/T-lme-1.md`.

**Part 0 — pilot (user-approved 2026-11-21).** Before the scored run, a 5-question pilot: `run.mjs --seed <fresh> --per-group 1 --oracle-pass` (one question per group). Goal is plumbing and cost, not a score: each provider in the chain answers at least one call (or is reported missing), real calls / wall time / cost per question, compile calls per session vs the stub factor 2.3, cache hits, whether a 429 triggers a recorded switch. After the pilot, promote its ids to `dev` (they never count). Report Part 0 in `handoff/reports/T-lme-1.md` and stop; the orchestrator reports to the user and sets the plan for Part 1.

**Part 1 — scored run (after the user's word).** Run the S variant on one fresh seed (60 questions, stratified), then the oracle variant on the same ids. Use the model chain as configured; if the free route is too slow (the orchestrator sets the limit in the dispatch message) switch and record it. Stop on auth errors or the Grok cost cap.

Report (English, numbers first): per-type and total score for S and oracle; attribution counts (a–d); the low-scoring type list; calls, wall time and cost per task kind; which models were used and any switch; judge spot-check of 10 questions (agree/disagree, by hand). Separate observed results, inferences and unavailable evidence. Do not diagnose by reading failed questions beyond what the attribution gives until the orchestrator has reported the run to the user. Do not edit product code or docs.

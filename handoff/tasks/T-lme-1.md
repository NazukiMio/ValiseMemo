# T-lme-1 — First scored LongMemEval run

Entry: accepted E-lme-1. Suggested tier: Sonnet / low for the runs, Sonnet / medium for the report (see `CLAUDE-ROUTING.md`). Edits only `eval/results/longmemeval-*`, `eval/public/longmemeval/ledger.json` (through the runner) and `handoff/reports/T-lme-1.md`.

Run the S variant on one fresh seed (60 questions, stratified), then the oracle variant on the same ids. Use the model chain as configured; if the free route is too slow (the orchestrator sets the limit in the dispatch message) switch and record it. Stop on auth errors or the Grok cost cap.

Report (English, numbers first): per-type and total score for S and oracle; attribution counts (a–d); the low-scoring type list; calls, wall time and cost per task kind; which models were used and any switch; judge spot-check of 10 questions (agree/disagree, by hand). Separate observed results, inferences and unavailable evidence. Do not diagnose by reading failed questions beyond what the attribution gives until the orchestrator has reported the run to the user. Do not edit product code or docs.

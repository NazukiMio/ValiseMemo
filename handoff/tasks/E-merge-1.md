# E-merge-1 — Why compile makes so many merge calls

Entry: `codex/public-benchmark` at the commit that adds this sheet. Suggested tier: Sonnet / high. This is an investigation: read code, count, explain. Own `handoff/reports/E-merge-1.md` and scratch scripts outside the repo (or under `eval/public/longmemeval/analysis/` if one is worth keeping). Do not change `packages/core/` behavior or prompts.

## Why

The LongMemEval pilots compile far more merge calls than expected (`docs/testing/longmemeval.md` §4, `handoff/reports/T-lme-1.md` Parts 0b and 0d):
- pilot4: Inkling-2-Mini, 237 sessions, 605 merge requests, which is 2.43 per session.
- pilot2: Alibaba `qwen4-max`, about 1.6 per session.
- stub estimate: 0.27 per session.

Merge is about 63% of compile calls, and compile is about 98% of the cost of a 30-question run. Before Part 1 we need to know whether this is expected behavior, a stub that estimates too low, or waste.

## Finish line

1. **Mechanism.** Name the code path that issues a merge call, with `file:line`. State its trigger (per extracted item? per candidate match? per session?) and its fan-out. Explain why the stub gives 0.27.
2. **Measured distribution on real data.** Use the public-data compile cache from pilot4 (and pilot2 if present), under `<cache>/longmemeval-compile/`, offline, with no model calls. Report:
   - merge calls per session, as a distribution;
   - merges per extracted item;
   - how many merge calls end in a no-op (no change to the store) versus a real update;
   - whether some sessions or item kinds dominate.

   Say which numbers come from the cache and which from the code.
3. **Verdict and options.** Classify the cause:
   - (a) the design intends it,
   - (b) the stub is unrealistic,
   - (c) avoidable calls, for example no-op merges or merges that a cheap deterministic check could skip.

   For each option to cut calls, estimate the saving on pilot4 and say what memory behavior could change. Mark each estimate as inferred. Do not implement; if a change is worth making, it becomes a new task after the user decides.
4. **Design conflicts.** If `docs/` (lifecycle/compile in `docs/05_lifecycle.md`, parameters) says something different from the code, flag it.

Rules: LongMemEval is public data; the cache may be read. Never read `eval/datasets/` or `future/`. Do not send anything to a model. Do not commit. Send a short plan first and wait for approval. In the report, mark each key claim as measured, inferred or guessed.

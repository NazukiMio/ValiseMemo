# M-fix-19 — Preserve a supplement that shares evidence

Role: Dev. Suggested model: GPT-6.2 Sol / medium. Stage-2 checkout codex/pi-mvp-audit, product base 369db65. Read GPT.md and propose a concrete plan before editing; wait for Orchestrator approval.

## Finish line

A single user turn can support both a preference and a separate boundary. If extraction produces both candidates and merge chooses to supplement the first item with the second, compilation preserves the boundary. An aborted and retried compile stays idempotent when the supplement is already persisted.

Audit reproduced the T-smoke-2 coffee omission offline. The two recorded candidates both cite r1. The merge reply adds “不要推荐其他咖啡”, yet compile reports alreadyApplied=1 with supplemented=0. With the same boundary supported by a distinct user record, the supplement applies. The supplement guard in applyDecision treats all evidence already being linked as proof its payload was applied.

- Fix the supplement retry check using the actual persisted effect of the proposed update as well as evidence. Preserve existing item identity, idempotent evidence linkage, locked-target handling and other merge decisions.
- Add a focused invented-Chinese compile regression for distinct candidates from the same origin, and verify a retry of an applied supplement stays idempotent, including store-normalized fields as pertinent. Retain the aborted-run and distinct-same-kind regressions. Do not change prompts, schema, status policy or retrieval.
- Verify with the focused test and npm test / npm run typecheck. If useful, confirm against the two exact synthetic candidates and merge output in T-smoke-2 via temporary reproduction, without committing the recorded replies.

Write handoff/reports/M-fix-19.md with changed files, commands, measured results and limitations. Do not touch unrelated Audit work, docs/, original worktree, eval/datasets or future. No paid calls or staging.

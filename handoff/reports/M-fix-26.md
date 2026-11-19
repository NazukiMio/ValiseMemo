# M-fix-26 — Explicit history and private sleep recall

## Changes

- `packages/core/src/retrieve/history.ts` recognizes explicit previous-value questions, including a comparison with the current value. It grounds the question's topic in exactly one eligible current public fact. The uniqueness check includes facts already in the profile and facts without a predecessor link.
- `packages/core/src/retrieve/recall.ts` selects only that fact's direct `supersedes_id` target. The target must be an expired, superseded, open, unsuppressed fact in scope and outside the rewrite queue. It uses the existing expired marker, injection log, handle, and score-ordered retrieval budget. The previous value is a standalone entry and brings no siblings. Private sleep recall adds transient matching of `睡不好` and `睡得不好` against private item prose on user turns and applies the existing topic gate. Existing aliases still use the ordinary alias and collision checks.
- `packages/core/src/retrieve/use.ts` skips superseded entries in automatic user-topic use counting.
- `packages/core/test/recall-history-private.test.ts` exercises the normal hooks in independent sessions. The main test compiles two successive schedule updates through a deterministic local `ModelClient` and verifies the resulting links and profile. Other cases cover current and comparative questions, the exact frozen historical probe, unrelated and ambiguous questions, negation, hypothetical and dated requests, host input, scope, privacy, suppression, rewrite queue, the token budget, and forgetting. Both sleep phrase directions are verified through candidate selection and rendering, with desk-mat, city, and name-only negative controls.

## Verification

Measured on Node v26.10.0 and npm 11.19.1 in the isolated worktree.

| Command | Measured result |
| --- | --- |
| `node --test --experimental-sqlite --no-warnings packages/core/test/recall-history-private.test.ts` | 18 passed |
| `node --test --experimental-sqlite --no-warnings packages/core/test/recall-history-private.test.ts packages/core/test/retrieve.test.ts packages/core/test/retrieve-tokenizer.test.ts packages/core/test/hooks.test.ts packages/core/test/forget.test.ts packages/core/test/forget-fix3.test.ts` | 76 passed |
| `npm test` | 716 passed |
| `npm run typecheck` | Passed |
| `git diff --check` | Passed |
| `git diff --name-only HEAD -- eval/benchmark/{fixture.json,rubric.json,system.md}` | Empty output |

The hook tests measured that the previous item was in the injection log, its use count stayed at zero, and forgetting dropped that injection, removed its item, and cleared the current item's predecessor link. Another session retained the older item in storage but did not automatically recall it. In the sleep tests a separate open item took the only ordinary FTS slot, and the alternate private phrase still reached `<memory-private>` on a user turn.

## Limits and handoff

History intent and topic grounding use local lexical rules. The expected limitation is missed recall for phrasings outside those rules or topics requiring semantic inference from the latest gist. The private equivalence is limited to the two literal phrases in the private item's prose. The scope test calls `recall` directly because the turn hook currently supplies global scope only. The tests used synthetic data and a local stub, so live-model answer quality and paid benchmark scores were not measured. No design conflict was found. No paid calls, private dataset access, staging, or commits were performed by this Dev task.

# M-fix-27 — Ground the requested historical value

## Changes

- `packages/core/src/retrieve/history.ts` keeps the requested weekday, clock time, or named attribute before stripping the question's framing. Both the current fact and its predecessor must support the value. A first-person attendance question also requires a positive attendance action in the claim containing the recurring schedule. Membership-card color and venue closure facts therefore stay out of attendance history, even for the same venue.
- The history parser checks the complete sentence for disqualifying clauses. It also recognizes withdrawals across sentence boundaries and rejects explicit follow-up requests for older dates or versions. It accepts a genuine temporal frame before or after the question clause.
- `packages/core/src/retrieve/recall.ts` rejects a direct predecessor whose end precedes its start, preserves legacy rows with a NULL start, and retains single-link traversal.
- `packages/core/test/recall-history-private.test.ts` adds hook regressions for the audit examples, bilingual attendance and closure controls, named and unqualified requests, weekday and clock-time separation, historical framing, cross-sentence withdrawals, and predecessor eligibility. The previous frozen benchmark prompt and the local two-update compile test still pass.

## Verification

Measured in the isolated worktree on Node v26.10.0 and npm 11.19.1. Before the product changes, the command below reproduced four failing tests on `169335b`. The legacy NULL-start control passed.

```sh
node --test --experimental-sqlite --no-warnings --test-name-pattern='named venue|matching schedule|trailing qualifiers|never-effective|legacy predecessor' packages/core/test/recall-history-private.test.ts
```

| Command | Measured result |
| --- | --- |
| `node --test --experimental-sqlite --no-warnings packages/core/test/recall-history-private.test.ts` | 24 passed |
| `node --test --experimental-sqlite --no-warnings packages/core/test/recall-history-private.test.ts packages/core/test/retrieve.test.ts packages/core/test/retrieve-tokenizer.test.ts packages/core/test/hooks.test.ts packages/core/test/forget.test.ts packages/core/test/forget-fix3.test.ts` | 82 passed |
| `npm test` | 722 passed |
| `npm run typecheck` | Passed |
| `git diff --check` | Passed |
| `git diff --exit-code HEAD -- eval/benchmark/fixture.json eval/benchmark/rubric.json eval/benchmark/system.md` | Passed with empty output |

## Limits and handoff

The lexical checks require recognizable wording for the requested attribute and evidence for it in both versions. An implicit recurring schedule or a value expressed with different vocabulary can therefore be omitted. Scope, privacy, the retrieval budget, and forgetting passed their existing regressions. The measurements use synthetic stores and local stubs. Live-model answer quality was outside this run. No design conflict was found. Dev changes are confined to the two retrieval files, the regression test, and this report.

## Attendance audit follow-up at `5e03f7d`

`packages/core/src/retrieve/history.ts` checks affirmative attendance in the same clause as the recurring schedule. The check excludes closure language and post-verbal inability such as `去不了` and `去不成`. An explicit attendance action triggers the check even with an omitted subject. A separate closure aside leaves a supported schedule clause eligible, and a question about venue hours can still retrieve a prior closure.

Three new hook tests in `packages/core/test/recall-history-private.test.ts` failed on the recheck baseline and passed after the fix. They cover closure-only and mixed stores using the exact frozen question, an unavailable predecessor with a separate reason, a subjectless attendance question, and a venue-hours control.

| Command | Measured result |
| --- | --- |
| `node --test --experimental-sqlite --no-warnings --test-name-pattern='post-verbal\|inability predecessor\|subjectless question' packages/core/test/recall-history-private.test.ts` | Three failures before the fix |
| `node --test --experimental-sqlite --no-warnings packages/core/test/recall-history-private.test.ts` | 27 passed after the fix |
| `node --test --experimental-sqlite --no-warnings packages/core/test/recall-history-private.test.ts packages/core/test/retrieve.test.ts packages/core/test/retrieve-tokenizer.test.ts packages/core/test/hooks.test.ts packages/core/test/forget.test.ts packages/core/test/forget-fix3.test.ts` | 85 passed |
| `npm test` | 725 passed |
| `npm run typecheck` | Passed |
| `git diff --check` and `git diff --exit-code HEAD -- eval/benchmark/fixture.json eval/benchmark/rubric.json eval/benchmark/system.md` | Passed with empty output |

The assertion boundaries remain lexical and clause-local. These runs used synthetic data and the local compile stub.

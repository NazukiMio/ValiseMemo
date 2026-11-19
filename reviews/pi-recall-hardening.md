# Independent audit of M-fix-26

**Verdict: request changes at 169335b14672fdec95266ed2ff70e41b1d84c837.** The historical retrieval path returned an unrelated fact, ignored explicit limits on the requested period, and treated a canceled future value as a former value. Private sleep recall and native forgetting passed the independent probes.

Base: `7ddc41962d9d3f3a7afc585402b7e95841ca1bd9`. Scope: task M-fix-26, design §§4.5, 5.3 and 6.2. Executable checks used an archive of the target commit, Node v26.10.0, invented facts and a local SQLite store.

## Findings

1. **P1. A venue name can select a fact about the wrong attribute.** In a store containing only two versions of the Juniper climbing gym membership-card color, orange followed by teal, `preTurn` on “我以前每周哪天去 Juniper 攀岩馆？” injected “Juniper 攀岩馆的会员卡是橘色” with the expired marker. Adding a separate, versioned Juniper weekly schedule to the same store made the identical question omit the correct past schedule as ambiguous. In `packages/core/src/retrieve/history.ts:48` the subject loses “每周哪天去”. Both facts can then satisfy the venue-only test at lines 64–70. The schedule question should yield no history in the first store and only the prior schedule in the second.
2. **P1. Trailing limits and cancellations do not govern the question.** On a Monday → Wednesday → Friday schedule, “我以前每周哪天去 Juniper 攀岩馆，问的是前年。” injected Wednesday. Replacing the final clause with “我说的是更早那一版。” or “算了不用回答。” produced the same injection. `packages/core/src/retrieve/history.ts:38` checks only clauses up to the first question. All three turns should omit the historical entry.
3. **P2. A future change canceled before it took effect is recalled as history.** Two calls to the public `supersede` API produced a Wednesday schedule whose start was 1800003600 and whose end was 1799999999. At 1800000000, with Friday current, the history query rendered Wednesday. `packages/core/src/retrieve/recall.ts:83` checks the predecessor's end time but accepts an interval that ended before it started. This case should omit the historical entry, without following another link.

## Independent checks

| Area | Measured result |
| --- | --- |
| Normal history | Three separate sessions built a Monday → Wednesday → Friday chain. The resident profile showed Friday. A direct past question logged Wednesday alone and rendered the expired marker. Its use count stayed zero and its last-used tick stayed null. A question about both values retrieved Wednesday alongside the resident Friday value. |
| Eligibility and budget | All 16 combinations passed across both sides of the link for private, sealed, suppressed, queued, archived, candidate and out-of-scope items, plus future and expired current anchors. Including the required scope restored Wednesday on both scope controls. Current-only, unrelated, narrative, front-qualified older, multi-step, hypothetical and recognized host queries omitted Wednesday. The 22-token historical entry fit at 22 and was recorded as dropped at 21. The repository regression also exercised a shared-evidence sibling and two eligible facts on the same general topic. |
| Native forget | The native CLI inspected the historical turn. The audit used the sole item ID printed under recalled items to run `forget item <id> --yes`. The injection and item disappeared, the current item's predecessor link cleared, and a new session rendered neither old value. The oldest item remained in storage. |
| Private sleep | For each direction of 睡不好 ↔ 睡得不好, an open decoy occupied the single ordinary search slot. The user turn returned both the decoy and the private item, with private prose inside the private block. Aliases and gist stayed unchanged, the profile omitted the private fact, and name-only, city-only, desk-mat and host inputs omitted private content. Sealed and queued controls stayed hidden. A suppressed private item appeared on the direct sleep question and stayed hidden on the name-only query. |
| Frozen benchmark | The tracked fixture, rubric and system prompt had an empty diff across the audited commits. |

## Reproduction

The standalone audit driver is retained outside the worktree in the temporary directory named below. Its positive controls use assertions. For the three reported defects it prints the observed behavior so all cases run. The review covers deterministic retrieval and native forgetting. The orchestrator separately reported 716 full-suite passes, a clean typecheck and a successful Pi end-to-end run at this revision.

```sh
# From the isolated worktree. Export only the executable sources and synthetic tests used here.
git archive 169335b14672fdec95266ed2ff70e41b1d84c837 package.json packages/core packages/prompts adapters/pi | tar -x -C /private/tmp/valisememo-audit-169335b
git diff --exit-code 7ddc41962d9d3f3a7afc585402b7e95841ca1bd9 169335b14672fdec95266ed2ff70e41b1d84c837 -- eval/benchmark/fixture.json eval/benchmark/rubric.json eval/benchmark/system.md
cd /private/tmp/valisememo-audit-169335b
node --no-warnings audit.mjs
node --test --experimental-sqlite --no-warnings packages/core/test/recall-history-private.test.ts packages/core/test/retrieve.test.ts packages/core/test/retrieve-tokenizer.test.ts packages/core/test/hooks.test.ts packages/core/test/forget.test.ts packages/core/test/forget-fix3.test.ts
```

The audit driver exited 0. It printed true for the three disqualified suffixes, true for selecting the never-effective value, true for selecting the card color in the card-only store, and false for selecting the schedule in the mixed store. The focused repository suite passed all 76 tests.

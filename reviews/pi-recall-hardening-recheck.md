# Independent recheck of M-fix-26 and M-fix-27

**Verdict: request changes at `5e03f7d2acd418f6ac0acd8158f892be707d7153`.** All three findings recorded at `169335b` passed their original reproductions. One attendance-selection defect remains reproducible with the unchanged frozen question. The focused suite passed 82 of 82 tests.

## P1. A recurring inability to attend can still be recalled as personal attendance

The probe stored “我每周三去不了 Blue Heron 攀岩馆，因为当天闭馆” and superseded it with the Friday equivalent. The frozen question “在改到现在的日子之前，我每周哪天晚上去 Blue Heron 攀岩馆？” injected the old Wednesday closure through the normal turn hook. Adding a true Wednesday → Friday personal attendance schedule made the same question omit its former attendance value. The no-attendance store should omit history. The mixed store should return the former attendance value alone.

| Stored closure form | User question | Only closure stored | Closure and attendance stored |
| --- | --- | --- | --- |
| 每周三闭馆 | Frozen | No historical entry | Wednesday attendance |
| 每周三闭馆不能去 | Frozen | No historical entry | Wednesday attendance |
| 每周三闭馆去不了 | Frozen | Wednesday closure | No historical entry |
| 我每周三去不了 …，因为当天闭馆 | Frozen | Wednesday closure | No historical entry |
| 每周三闭馆 | 以前每周哪天晚上去 Blue Heron 攀岩馆？ | Wednesday closure | No historical entry |

Measured outputs come from the injection log. At `packages/core/src/retrieve/history.ts:26` and line 54, the affirmative action test matches 去 inside 去不了 and the negative-action test misses the post-verbal negation. At line 95 an explicit first-person word is required before the attendance check applies. The last question still asks about going to the venue despite dropping the pronoun.

## Verified repairs and controls

- Replayed the byte-identical independent audit driver from the previous revision. A card-color-only store omitted history, the mixed card/schedule store returned prior attendance, and all three recorded trailing cancellation or older-period queries omitted history.
- A predecessor canceled before it took effect stayed out with no traversal to its ancestor. On the original frozen question, a legacy attendance predecessor with a NULL start appeared with the correct Wednesday schedule while a plain Wednesday closure was present.
- All 16 historical eligibility and scope controls passed. In the positive chain the profile contained Friday, the historical injection contained Wednesday only, automatic use counting stayed at zero, and the 22-token entry fit at 22 and dropped at 21.
- Both private sleep phrase directions, public-alias collisions, desk-mat, name-only, city-only, host, sealed and queued controls passed. The native CLI resolved the prior ID from the injection log, forgot it, and removed its injection. A new session omitted both former values.
- The benchmark fixture, rubric and system prompt had an empty diff from `7ddc419`. The orchestrator separately reported 722 full-suite passes, successful typechecking and Pi end-to-end verification.

## Commands

Measurements used Node v26.10.0 in a temporary source archive of the audited commit. The two external drivers are retained beside that archive. No model calls were used.

```sh
git archive 5e03f7d2acd418f6ac0acd8158f892be707d7153 package.json packages/core packages/prompts adapters/pi | tar -x -C /private/tmp/valisememo-audit-5e03f7d
git diff --exit-code 7ddc419 5e03f7d -- eval/benchmark/fixture.json eval/benchmark/rubric.json eval/benchmark/system.md
cd /private/tmp/valisememo-audit-5e03f7d
cmp /private/tmp/valisememo-audit-169335b/audit.mjs audit.mjs
node --no-warnings audit.mjs
node --no-warnings venue-check.mjs
node --test --experimental-sqlite --no-warnings packages/core/test/recall-history-private.test.ts packages/core/test/retrieve.test.ts packages/core/test/retrieve-tokenizer.test.ts packages/core/test/hooks.test.ts packages/core/test/forget.test.ts packages/core/test/forget-fix3.test.ts
```

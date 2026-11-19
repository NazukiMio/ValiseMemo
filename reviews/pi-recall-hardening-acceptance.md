# Independent acceptance of M-fix-26 and M-fix-27

**Accepted at `8fa7dc002d0b10f19ede7ae8cbc4546bbd5b9f21`.** The original audit drivers from `169335b` and `5e03f7d` both passed their acceptance expectations on the immutable commit. The focused repository suite passed 85 of 85 tests.

## Measured results

- **Attendance and closure.** In all five cases from the prior venue probe, a closure-only store yielded no historical injection. Adding affirmative Wednesday attendance made each question return only the expired Wednesday attendance entry. These cases covered the frozen question, a subjectless attendance question, a plain closure, “不能去”, “闭馆去不了”, and “我每周三去不了 …，因为当天闭馆”. The Wednesday attendance predecessor had a NULL start time.
- **Business hours.** An additional synthetic store held two concurrent version chains at Cedar Bay climbing gym. The closing time had changed from 8 p.m. to 9 p.m. and the personal visit from 6 p.m. to 7 p.m. “Cedar Bay 攀岩馆以前每天几点闭馆？” logged only the old 8 p.m. closing time. “以前每天几点去 Cedar Bay 攀岩馆？” logged only the old 6 p.m. visit. Each rendered with the expired marker.
- **Original blockers.** A card-color-only store omitted history for the schedule question. The mixed color/schedule store returned the prior schedule. All three original trailing older-period or cancellation probes omitted history. A canceled future value with an empty validity interval also stayed out.
- **Retrieval and privacy controls.** All 16 historical eligibility and scope cases passed. The profile retained Friday while Wednesday alone entered the historical turn. The 22-token entry fit at 22 and dropped at 21, with no automatic use increment. Both private sleep phrase directions and the original private, sealed, suppressed, rewrite-queue, alias-collision, host, desk-mat, name and city controls passed.
- **Forgetting.** The native CLI inspected the historical injection, forgot its item by the logged ID and removed the injection. The current link cleared and neither earlier value appeared in the new session.
- **Frozen inputs.** The fixture, rubric and system prompt had no tracked changes across `7ddc419..8fa7dc0`.

## Reproduction

The drivers ran on Node v26.10.0 against a temporary archive of the target commit. The acceptance decision covers deterministic recall behavior. Dev separately reported 725 full-suite passes. No model was called during this audit.

```sh
git archive 8fa7dc002d0b10f19ede7ae8cbc4546bbd5b9f21 package.json packages/core packages/prompts adapters/pi | tar -x -C /private/tmp/valisememo-audit-8fa7dc0
git diff --exit-code 7ddc419 8fa7dc0 -- eval/benchmark/fixture.json eval/benchmark/rubric.json eval/benchmark/system.md
cd /private/tmp/valisememo-audit-8fa7dc0
cp /private/tmp/valisememo-audit-169335b/audit.mjs /private/tmp/valisememo-audit-5e03f7d/venue-check.mjs .
node --no-warnings audit.mjs
node --no-warnings venue-check.mjs
node --test --experimental-sqlite --no-warnings packages/core/test/recall-history-private.test.ts packages/core/test/retrieve.test.ts packages/core/test/retrieve-tokenizer.test.ts packages/core/test/hooks.test.ts packages/core/test/forget.test.ts packages/core/test/forget-fix3.test.ts
```

The separate business-hours check used `createItem` and `supersede` on an in-memory store, then `sessionStart`, `preTurn` and `getInjection` for each question. It asserted that each log contained exactly the expected predecessor ID.

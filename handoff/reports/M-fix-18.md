# M-fix-18 report: two regressions from run 8

Role: dev. Model: Opus 5.5. Not committed. **No real-model call.** I did not touch `docs/`, `AGENTS.md`, `eval/`, `future/` or `lab/pi/package*.json`. No prompt change, so no fixtures moved.

The orchestrator approved the plan on 2026-11-19 with two points:
- A uses threshold **0.45** (not 0.5), to lean toward keeping;
- B is approved as proposed.

**Finish line: met with scripted data (measured).**
- **A:** the run-8 correction clause (three wordings) and the run-8 sleep clause are kept, so the correction supersedes again. The run-6 advice clause is still dropped.
- **B:** P3 no longer recalls the private gift through the alias `Mira`. G, H2 and a unique name alias still work, and open recall is unchanged.

**Not measured:** real Grok; that is the Test session's re-run.

**A reconstruction, as asked:** the case-2 sleep clause `半夜醒来就睡不着` is a **reconstruction**. Run 8's text before the drop is not stored, by design. The user's literal words (半夜老是醒 / 醒了就睡不着) have support 1.00 and were never dropped even by the old rule, so the model must have reworded the clause. I modelled it on the assistant's echo.

## A. The advice filter keeps echoed user facts

**Rule (`compile/faithful.ts`, `dropAssistantClauses`):** a clause is dropped only when both hold:
1. its **support** is below `ADVICE_SUPPORT_MAX = 0.45`. Support is the share of its content keys found in the cited user records (subject marker removed, the same keys as before);
2. as before, at least `SHARED_MIN` (2) of its novel keys appear in one assistant record.

Otherwise the clause is kept, so in doubt the filter keeps.

**Numbers (measured with the exact test strings):**

| Clause | Support | Novel keys the assistant has | Before | After |
|---|---|---|---|---|
| 改到每周四晚上去 Blue Heron 攀岩馆 (user: 我改成每周四晚上去了; assistant: 攀岩改到每周四晚上) | 0.64 | 2 | dropped | **kept** |
| 攀岩改到每周四晚上 | 0.63 | 3 | dropped | **kept** |
| 改到每周四晚上去攀岩馆 | 0.70 | 2 | dropped | **kept** |
| 半夜醒来就睡不着 (reconstructed; user: 半夜老是醒，醒了就睡不着) | 0.57 | 3 | dropped | **kept** |
| run-6 advice 半夜醒了可再做一轮, run-8 user text | 0.25 | 4 | dropped | dropped |
| the same, run-6 user text | 0.38 | 3 | dropped | dropped |
| fix16 drop cases (热身, decaf, 白噪音, all-dropped) | 0 to 0.25 | ≥ 2 | dropped | dropped |

**Margins at 0.45:**
- the echoes' lowest support is 0.57, so the margin is 0.12;
- the advice's highest is 0.38, so the margin is 0.07.

Both rest on few real cases (two run-8 compiles, one run-6 clause). This is a safe setting for every case we have, so log-only is not needed now. **It remains the fallback** if the Test run shows another false drop: the count and ids would stay and the drop would be removed.

**Existing fix16 tests: 0 of 17 changed.** All 17 pass unchanged. Every fix16 drop case has support ≤ 0.38, and every keep case was already kept.

**Boundary tests at 0.45**, on Latin keys (one key per word, 20 words):
- support 9/20 = 0.45 → kept (only "below" drops);
- 8/20 = 0.40 → dropped.

**Through compile:** the run-8 user and assistant records with the gist `用户改到每周四晚上去攀岩馆，周三要加班` → `assistantClausesDropped` 0, gist intact.

## B. A lone name alias no longer surfaces a private item

**Cause, confirmed (measured):**
- P3 against the gift gist: relevance 0.235, so it fails the 0.5 rule, and no contiguous run is shared;
- with `Mira` as an alias it passes. The alias path was the only way in.
- The tester's guess (a shorter gist makes Mira a bigger share) is not the cause.

**Rule (`retrieve/recall.ts`):** for a **private** item, an alias counts in the topic match only if it does not occur in any **open** eligible memory. "Occur" means every term of the alias is in that item's index text: gist, condition, detail and aliases.

- All eligible open rows count, **including profile items**. They are excluded from the recall pool, and the open Mira item usually sits in the frozen profile. Tested, with a fix-off showing the pool-only version misses it.
- **Why open only:** a word that also names an open memory (a person, a place) is everyday vocabulary, not the private topic. Two private items sharing 失眠 are the same sensitive topic, so H2 should reach them.
- **Unchanged:** contiguity and the 0.5 / ≥ 2-terms rules. Open items' aliases are not gated. Suppressed open items use the same gate and are unaffected (the rule is for `private` only).
- **Cost:** one analysis of the open rows, computed lazily, only when a private item is checked.

**Tests:**
- P3 → no gift, also with the Mira item in the profile;
- G `Mira 的生日礼物我想买什么来着？` → the gift in `<memory-private>`, through contiguity (生日礼物);
- H2 → the coping item through 失眠, while the second private health item also has 失眠;
- a name alias unique to a private item (`Tomasz`, no open item names him) still works;
- P3 still recalls the open Mira item.

**30-item fixture, the M-fix-14 probes (measured).** HEAD in a temporary worktree, removed afterwards, against the change:

| Aliases | Before | After |
|---|---|---|
| none | 4 recalled | 4, identical lines |
| with aliases | 11 recalled | 11, identical lines |

As expected: all 30 items are open, and the rule touches private items only.

## How it was verified (measured)

1. **Tests first.** `test/fix18.test.ts` (16 tests at the end). On the unchanged code, with only the threshold constant exported, 7 failed:
   - the 3 Thursday wordings;
   - the sleep clause;
   - the 0.45 boundary keep;
   - the compile test;
   - P3.

   With the change, all pass.
2. **Fix-off checks** (each file restored; only the intended files modified):

   | Fix removed | Failing tests (fix14, fix16 and fix18 run together) |
   |---|---|
   | A: support condition off | 6 |
   | A: `>` instead of `>=` at the boundary | 1 |
   | B: rule off | 2 |
   | B: open items from the pool only (profile items missed) | 1 |

3. **Final run:**
   - `npm test` passes **673/673**;
   - `npm run typecheck` exits 0;
   - the e2e prints `E2E PASS`.

## Files

| File | Change |
|---|---|
| `packages/core/src/compile/faithful.ts` | `ADVICE_SUPPORT_MAX`; the support condition in `dropAssistantClauses` |
| `packages/core/src/retrieve/recall.ts` | `aliasesFor` / `inOpenItem`: a private item's aliases are filtered against the eligible open rows |
| `packages/core/test/fix18.test.ts` (new) | 16 tests |

## Doc points (for the orchestrator; not edited)

- **05 §5.4** (the filter paragraph): a clause is dropped only if support from the cited user records is < 0.45 and ≥ 2 novel keys are in an assistant record; otherwise it is kept.
- **06 §6.2** (private recall): the alias path counts only for an alias that does not occur in any open memory.

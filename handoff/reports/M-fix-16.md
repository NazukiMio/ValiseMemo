# M-fix-16 report: the assistant's own advice is not the user's memory

Role: dev. Model: Opus 5.5. Not committed. **No real-model call.** I did not touch `docs/`, `AGENTS.md`, `eval/`, `future/` or `lab/pi/package*.json`.

The orchestrator approved the plan on 2026-11-18, including two points:
- the **novel-keys rule**, which deviates from the sheet's rule;
- an addition: when a clause is dropped, the compile audit row also gets its source record ids (ids only).

**Finish line: met with scripted data (measured).**
- The reconstructed run-6 item `用户不吃药，睡前做十分钟4-7-8呼吸，半夜醒了可再做一轮` is stored as `用户不吃药，睡前做十分钟4-7-8呼吸`, still `user_stated` and confirmed.
- The drop is counted in `CompileResult`, the audit row and `inspect compile-calls`, with the record ids and no text.
- The keep cases stay as they are.

**Not measured:** how often Grok copies advice after the prompt rule; that is the Test session's re-run (H1 reply scenario).

## The rule as built (the approved deviation)

**Why not the sheet's rule.** The sheet said to drop a clause that shares no content with any cited user record. That rule would **keep** the real run-6 clause: 半夜醒了可再做一轮 shares 半夜 and 醒了 with the user's own 半夜醒了就睡不着, which is ≥ 2 keys under `sharesContent`.

**What is built:** `compile/faithful.ts`, `dropAssistantClauses(text, userTexts, assistants)`.

1. The text is split into clauses on ，；。！？, and on , ; . ! ? only when followed by a space or the end. So `4.5 km` stays whole (tested).
2. **Keys:** the clause's content keys are computed as `sharesContent` does (`contentKeys`: CJK bigrams, Latin words of 2+ characters), after the subject marker (用户 / user) is removed (`lookupQuery`, M-perf-2). Without that removal, bigrams like 户不 would count as content.
3. **Novel keys** are the clause's keys that no cited **user** record has.
4. The clause is **dropped** when at least `SHARED_MIN` (2) of its novel keys appear in one **assistant** record. Assistant records are the candidate's cited assistant records plus those shown in this run's extract request.
5. **Dropped, not rewritten.** The kept clauses keep their own delimiters.
6. **Every clause would go:** nothing is dropped. The candidate keeps its text and becomes `assistant_inferred` (tentative), as the existing fallback does.

The guard applies only to `partition = user`, `source = user_stated`, and to `gist` and `detail` (not `condition`). If a whole `detail` is the assistant's, the detail is set to null and counted.

**Run 6, worked through:**
- novel keys of 半夜醒了可再做一轮: 夜醒, 了可, 可再, 再做, 做一, 一轮;
- the assistant's 如果半夜醒了，可以再做一轮 has 夜醒, 再做, 做一, 一轮;
- 4 ≥ 2, so the clause is dropped.

**Audit (orchestrator's addition):**
- `assistantClausesDropped` (a count) and `assistantClauseSources: [{ assistant: [ids], cited: [ids] }]`, one entry per candidate with a drop, holding **record ids only**.
- Tested: no clause text appears anywhere in `audit_log`.
- The ids are enough to find a wrongly dropped user fact. There is no `inspect record` command yet, so it is read in the store (`SELECT content FROM records WHERE record_id = ?`) or via the items citing it (`inspect item`). A small CLI addition would make this easier; not built.
- Forget is unaffected: the dropped text was never stored, and the cited records keep the normal lineage.
- `inspect compile-calls`, last line: `kinship terms neutralized: N   assistant-advice clauses dropped: M`.

## What the guard does not catch, and its known false drop

**Not caught (by design):**
- **Paraphrased advice.** If the model rewrites the assistant's suggestion in new words, fewer than 2 novel keys match the assistant's text, so the clause stays.
- **Advice the user had already said in part.** Keys the user said are not novel, so a clause made mostly of the user's words plus a single new advice word is kept.
- **Items outside the user partition, or not `user_stated`.** Out of scope.

**Known false drop:**
- **The model writes the user's own fact in the assistant's wording.** Example: the user says 不想吃安眠药, the assistant answers 不服用药物的话…, and the gist says 用户不服用药物. The clause's novel keys are the assistant's, so it is dropped. If it is the only clause, the candidate becomes `assistant_inferred` (tentative).
- **This is now visible:** the count and the record ids are in the audit row, as the orchestrator asked.
- **One case I first wrote as a keep test turned out to be a correct drop.** The gist 用户不吃药，喜欢白噪音: the user never mentioned white noise (only the assistant suggested it), so dropping it is right. That pair is now a drop test. The "one common word" keep test uses a clause sharing only 呼吸 with the advice.

## Prompt

`extract.md`, one rule after the faithfulness rule:

> A memory about the user holds only what the user said. Assistant lines are context for understanding the user, never a source of details: do not copy the assistant's advice, steps, numbers or names into the user's memory. If the user takes up a suggestion in their own message ("好，我今晚试试"), record that decision as the user's plan, in the user's terms.

`extract.examples.json`: **one** new example that holds both the positive and the negative case, to keep the prompt small.
- Records:
  - user: 我最近睡得不好;
  - assistant: 睡前别看手机，也可以试试泡脚;
  - user: 泡脚我今晚试试.
- Reply: a health fact `用户最近睡得不好`, and a plan `用户打算今晚试试泡脚` citing r3 and r2.
- 别看手机 (not taken up) is left out.
- I removed 睡前 from my first draft of the plan gist: it came from the assistant's line, which the new rule forbids.

**Fixtures rehashed: 2** (both extract fixtures, replies unchanged), with the existing mechanism:
- dump the missed requests (`VALISE_RECORD_SYNTHETIC=1`);
- recompute each old hash from HEAD's `extract.md` and `extract.examples.json` (`git show`);
- `git mv`, in two passes.

| Old | New |
|---|---|
| `430e681091bcc382aaa6` | `19769bade3f502240546` |
| `eddbe362c5711d40635d` | `ffd012808a83f1aa3f99` |

## How it was verified (measured)

1. **Tests first.** `test/fix16.test.ts` (17 tests) did not load before the change (`dropAssistantClauses` did not exist).
   - With the guard as a no-op: 9 fail (every drop case and the compile tests) and 8 pass (the keep cases).
   - With the guard: 17/17 pass.
2. **Fix-off checks** (each file restored; `cmp` identical at the end):

   | Fix removed | Failing tests |
   |---|---|
   | Shown (uncited) assistant records ignored | 3 |
   | All-dropped stays `user_stated` | 1 |
   | All keys instead of novel keys (≈ the sheet's rule) | 5, including the run-6 tests and the "user quote the assistant repeated" keep test |
   | Threshold 1 instead of 2 | 1: the one-common-word keep test |

3. **Existing tests unchanged.** A temporary log over the whole suite showed the guard dropping clauses only in the new fix16 tests (5 drops). No existing fixture or test text changed.
4. **Final run:**
   - `npm test` passes **617/617**;
   - `npm run typecheck` exits 0;
   - the e2e prints `E2E PASS`.

### Tests in `test/fix16.test.ts`

- **Drop:**
  - the run-6 item;
  - a clause equal to the advice (攀岩前先做五分钟热身);
  - English ("switches to decaf after 3pm");
  - a liking named only in the advice (白噪音).
- **Keep:**
  - a restatement in other words (夜里醒来后很难再入睡);
  - a user quote the assistant repeated;
  - one common word (呼吸);
  - a paraphrase (拒绝药物治疗，靠呼吸练习助眠);
  - the user adopted the advice (打算半夜醒了再做一轮呼吸);
  - a decimal (4.5 km);
  - all clauses from the assistant: text kept, flagged.
- **Through compile:**
  - the run-6 shape: dropped, count 1, audit `assistantClauseSources` with the exact ids, no clause text in `audit_log`, the `inspect compile-calls` line;
  - a shown but uncited assistant record also counts;
  - `detail` is guarded;
  - all clauses from the assistant → `assistant_inferred` / tentative, count 0;
  - another source or partition is untouched;
  - forget of the user record, and of the assistant record, each removes or tombstones the item and leaves 0 bytes of that record's own words.

## Files

| File | Change |
|---|---|
| `packages/core/src/compile/faithful.ts` | `dropAssistantClauses` |
| `packages/core/src/compile/compile.ts` | The guard in `applyCandidate`; `CompileResult.assistantClausesDropped` and `assistantClauseSources` (both reach the compile audit row) |
| `packages/core/src/control/cli.ts` | `inspect compile-calls` last line |
| `packages/prompts/extract.md`, `extract.examples.json` | The rule and one example |
| `packages/prompts/fixtures/extract/` | 2 renamed (staged with `git mv`) |
| `packages/core/test/fix16.test.ts` (new) | 17 tests |

## Doc points (for the orchestrator; not edited)

- **05 §5.4** (extract rules): assistant lines are context only. A clause of a user_stated item copied from an assistant record (≥ 2 novel keys) is dropped deterministically, and the ids are audited.
- **04 source types:** `user_stated` now also means "no clause copied from the assistant". An item that is wholly the assistant's words becomes `assistant_inferred` even when the model said `user_stated`.

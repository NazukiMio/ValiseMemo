# M-perf-2 report: the subject marker no longer triggers merge calls

Role: dev. Model: Opus 5.5. Not committed. **No real-model call.** I did not touch `docs/`, `AGENTS.md`, `eval/`, `future/` or `lab/pi/package*.json`. The orchestrator approved the plan on 2026-11-18, adding: report the merge-call count for a variant where the same fact is stated in two sessions.

**Finish line: met with scripted data (measured).**
- Unrelated candidates that share only 用户 / "the user" with an item no longer get a merge call.
- Duplicates, supplements, time updates, corrections and exceptions still do, including a duplicate across sessions.

**Not measured:** the effect on real Grok runs; that is for the Test session.

## Change

`compile/compile.ts`:
- New exported function `lookupQuery(gist)`.
- The merge lookup calls `recall` with `lookupQuery(c.gist)` instead of `c.gist`.

Nothing else changed:
- recall for injection;
- the items' index text;
- the tokenizer and its stop lists;
- the merge prompt.

**Stop terms, and why:**

| Term | How it is matched | Why |
|---|---|---|
| `用户` | any substring | The subject marker of every Chinese gist in the extract prompt and its examples (用户对猫毛过敏, 不要给用户推荐…, 用户的姐妹 Mira…) |
| `user`, `users`, `user's` / `user’s` | whole words, any case | English gists ("The user drinks …"); `the` is already a stop word |

- **The marker is removed from the text, not stop-listed.** Removing it also removes the bigrams across its edges (户每 in 用户每周…, 户的 in 用户的…). Those would otherwise still match every 用户每… / 用户的… item. Neither 用 nor 户 is a stop character on its own (用药, 费用).
- **用户 as a substring** also hits words like 用户名. A gist with that word is unlikely, and stripping it only narrows a lookup.
- **English matches whole words only**, so `username` stays.
- **Not stripped:** `assistant` ("The assistant says …" items are rare, and the sheet did not ask for it). It is left as an option.
- **An empty lookup:** if nothing is left after stripping, the lookup finds nothing and the candidate is created, as when the store is empty.

## Numbers (measured)

**The scripted run-5-shaped sequence.** An invented script of 3 sessions with 4 + 4 + 5 user turns, one candidate per turn. It includes one real time update (攀岩 周三 → 周四) and one real correction (Mira 墨尔本 → Hobart). The scripted merge always answers `unrelated`, so every candidate becomes an item and the store grows as fast as it can. "Before" is HEAD in a temporary worktree, removed afterwards.

| Sequence | Before: merge calls per session | After |
|---|---|---|
| As above | 3 + 4 + 5 = **12** | 0 + 2 + 0 = **2** (the time update and the correction) |
| Variant: session 3 says the oat-latte fact again (a true duplicate of a session-1 item) | 3 + 4 + 5 = **12** | 0 + 2 + 1 = **3** (the duplicate across sessions reaches merge) |

Extract (3) and profile (3) calls are unchanged.

**The pairs in `test/perf2.test.ts`** (one item, one candidate, merge calls counted):

| Pair | Before | After |
|---|---|---|
| 用户喝燕麦拿铁 vs 用户每周六去攀岩 | 1 | **0** |
| 用户养了一只猫 vs 用户喝燕麦拿铁 | 1 | **0** |
| 用户在马德里上班 vs 用户每周六去攀岩 | 1 | **0** |
| The user owns a cat named Mochi vs The user climbs on Saturdays | 1 | **0** |
| duplicate: 用户只喝燕麦拿铁，不加糖 vs 用户喝咖啡只喝燕麦拿铁 | 1 | 1 |
| supplement: 用户的攀岩教练叫老周 vs 用户每周三去攀岩 | 1 | 1 |
| time update: 用户每周四去攀岩 vs 用户每周三去攀岩 | 1 | 1 |
| correction: 用户的姐妹 Mira 搬到了 Hobart vs …住在墨尔本 | 1 | 1 |
| exception: 用户吃火锅时可以吃辣 vs 用户不吃辣 | 1 | 1 |
| English duplicate: The user only drinks oat lattes vs The user drinks oat lattes | 1 | 1 |

**The recorded fixture conversation (compile-m2):**
- Merge calls went from 8 to 3.
- The 3 left are the duplicate, the time update and the exception.
- The 5 removed were all recorded as `unrelated`.

## How it was verified (measured)

1. **Tests first.** `test/perf2.test.ts` has 11 tests. With `lookupQuery` returning the gist unchanged (today's behaviour), 5 failed:
   - the 4 unrelated pairs;
   - the `lookupQuery` unit test.

   The 6 related pairs passed. With the change, all 11 pass. This also serves as the fix-off check.
2. **Existing tests: 4 changed, all for the same reason (stated).** Each needed a merge call to happen, to pause in or to inject a forget or abort during, and got one only because its unrelated candidates shared 用户. Without the change these tests waited forever or asserted the wrong counts. Each now gets a real shared word; the assertions are the same:

   | Test | Edit |
   |---|---|
   | `fix6` F10 "abort after the first candidate" | The second gist is `用户在里斯本做插画` (was `用户在做插画`). It hung without a timeout, which is why the first `npm test` run never finished. |
   | `fix7` N3 "five unrelated forgets during one run" | The six lines all mention 咖啡 (were six unrelated lines). A first try with 周末 in every line failed: the gists became so alike that the existing retry guard (`alreadyApplied` / `sameGist`) treated two of them as the same, which is unrelated to this change. |
   | `fix7` N10 "the audit's case" | Second line `我喜欢养狗` (was `我养了一只狗`). |
   | `fix7` N10 "one line, two facts" | First gist `用户叫阿澄，住在马德里` (was `用户叫阿澄`). |

3. **Fixtures (the existing rename mechanism, replies unchanged).** I dumped every merge request from HEAD and from the new code; HEAD was run in a temporary worktree with a temporary dump patch, and `model.ts` was restored with `cmp` identical. Three requests changed only by a shorter existing-item list. In each, the recorded reply's target `m1` names the **same item** before and after, so the reply transfers unchanged:

   | Old hash | New hash | Relation | m1 before = after |
   |---|---|---|---|
   | `b4b54804d99e16edba29` | `e438705199311efb751d` | duplicate | 用户周六一般去攀岩 |
   | `6632b34ad9fca24209a8` | `e7189a3b6d0855c560e2` | time_update | 用户在马德里做UI设计 |
   | `65bd1a139f75c07b525f` | `c9b95dad6e4810c88c95` | exception | 用户周六一般去攀岩 |

   - **Five fixtures are no longer requested by any test:** `5c57e1c1…`, `61a30af7…`, `a009a91c…`, `b55fefe4…`, `c2fea29f…`. Measured with a hit log over the whole suite. All five were `unrelated` replies, so I removed them with `git rm`.
   - **What is staged:** the 3 `git mv` renames and the 5 `git rm` deletions, as in earlier rehashes. Nothing is committed.
4. **Final run.**
   - `npm test` passes **600/600**;
   - `npm run typecheck` exits 0;
   - the e2e prints `E2E PASS`. Its run-3 compile went from `extract+merge+profile+extract` to `extract+profile+extract`, since that merge was between unrelated items.

## Files

| File | Change |
|---|---|
| `packages/core/src/compile/compile.ts` | `lookupQuery`; the merge lookup uses it |
| `packages/core/test/perf2.test.ts` (new) | 11 tests |
| `packages/core/test/fix6.test.ts`, `test/fix7.test.ts` | 4 fixtures given a real shared word (see above) |
| `packages/prompts/fixtures/merge/` | 3 renamed, 5 removed |

## Options not done (as the sheet says)

- (i) a relevance floor;
- (iii) skipping the merge on a kind mismatch;
- (iv) batching;
- also stripping `assistant`.

Real runs will show whether more noise remains. The `compile` audit counts (`created` against merge calls) are the measure.

## Docs

No conflict found. 05 §5.4 (merge) may want one sentence: "the similar-item lookup ignores the subject marker (用户 / user)". Not edited.

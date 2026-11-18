# M-fix-10 report: forget-time sweep for short verbatim copies

Role: dev. Model: Opus 5.5, medium. Not committed. I did not touch `adapters/`, `docs/`, `eval/datasets/`, `future/` or `AGENTS.md`. The orchestrator approved the plan on 2026-11-18.

**Finish line: met for verbatim copies (measured).**
- All 23 copies in the audit battery are caught.
- The audit's end-to-end case leaves 0 bytes of `小雨` before any compile.
- Paraphrase without a shared unit is still a pinned, documented miss.

**Cost: the sweep is loose (measured).** On a 30-item fixture, a generic forget tombstones 3 items. Checked pair by pair with no frequency filter, 17 of 19 unrelated pairs would match. See "Measurements" and the design note.

## Summary

| Item | State | How I know |
|---|---|---|
| 1 Units from forgotten records, function-only and DF filtering | done | measured |
| 2 Search remaining items, queue + tombstone (`forget` / `forget_locked`) | done | measured: 31 tests fail with the sweep turned off |
| 3 `ForgetResult` + CLI: count, id, unit length and kind, reminder | done | measured |
| 4 Tests: 23 copies, end-to-end, full-width / space-split, generic forget, pinned miss, locked | done | measured |
| 5 Numbers | escapes **0/23**; generic forget **3/30** tombstoned | measured |

## What changed

| File | Change |
|---|---|
| `src/store/sweep.ts` (new) | `sweepUnits`, `sweepItems`, `SweepHit`, `DEFAULT_SWEEP_DF_MAX` |
| `src/store/forget.ts` | `purge` runs the sweep after lineage classification and before anything is deleted |
| `src/retrieve/config.ts` | New key `forget_sweep_df_max` (default 0.3). `resolveConfig` rejects values outside (0, 1] |
| `src/control/cli.ts` | `printSweep` in the preview and in the result |
| `src/index.ts` | Exports `sweep.ts` |
| `test/fix10.test.ts` (new) | 35 tests |
| `test/fix8.test.ts` | One gist word changed; see "Verification", step 3 |

### `sweep.ts` in detail

- **Normalisation:** NFKC, then lower case.
- **CJK units:**
  - overlapping 2-grams over runs of Han, kana and Hangul;
  - whitespace, punctuation and symbols inside a run are skipped, so `密室、钟楼` gives `钟楼`;
  - Latin letters and digits break a run;
  - a 2-gram is dropped if both characters are in the function set (the same set as `copiedFrom`).
- **Latin units:**
  - word tokens of ≥ 2 letters that are not function words (the compile list plus common 2-letter and 3-letter words such as `my`, `in`, `of`, `ok`, `she`);
  - tokens containing a digit, of ≥ 2 characters.
- **Matching against an item** (gist + detail + condition, normalised the same way):
  - a CJK unit is a substring match on the text with whitespace, punctuation and symbols removed (`钟 楼` matches `钟楼`);
  - a Latin unit is a whole-token match (`purple-otter` matches `purple otter`, and `TOMASZ` matches `Tomasz`).
- **DF filter:** a unit is ignored only if it appears in at least 5 other documents (remaining records + items) **and** in more than `forget_sweep_df_max` of them. The minimum of 5 keeps a small store from filtering a real name.
- **Skipped items:** items already deleted or queued by lineage, and existing tombstones.
- **Report:** each hit lists the item id plus the length and kind of the longest matching unit. The unit's text is never reported.

### `forget.ts` in detail

- **Who sweeps:** `forgetRecords`, `forgetItem` (the records it deletes) and `forgetRange` all go through `purge`, so all three sweep.
- **Where:** after lineage classification and before `tainted` is built. Swept items therefore also take down snapshots and injection logs that used them.
- **Queueing:** swept items enter the existing queue + tombstone loop: `forget`, or `forget_locked` for locked items.
- **Options:** the forget functions take an optional `{ sweepDfMax }`.
- **`ForgetResult`:**
  - `itemsQueuedBySweep` is a subset of `itemsQueuedForRewrite` + `itemsQueuedForUser`;
  - `sweepHits` is `[{ item_id, unit_len, unit_kind }]`.
- **Audit:** the row records the count, not the hit list.
- **`expireRecords`:** does not sweep. Retention is not forgetting.

### CLI output

The preview and the result both print three things:
- `of the queued items, found by the forget-time sweep (verbatim copies without lineage): N`;
- one line per hit, `<item_id>  matched a 2-char cjk unit`;
- the note: "Only verbatim copies are found. Paraphrased content is not tracked; check with `valise inspect items --text <words>`."

## How it was verified

1. **Tests first (measured).** On the unchanged code, all 35 tests in `fix10` failed:
   - the copy tests found no tombstone;
   - the CLI test found no sweep line;
   - the controls (pinned miss, function-only record, lineage items not double-counted) failed only because `itemsQueuedBySweep` did not exist yet.
2. **Test fixes made during the work (stated so Audit can judge them).**
   - **The range test:** my first version put both records on the same timestamp. `forgetRange` then also deleted the origin record, so lineage deleted the item. The test now uses timestamps 1000 and 5000.
   - **The function-only control:** my first version used `好的，我知道了`. That line is not function-only: `知道` is a content 2-gram, and it matched `用户知道了新的地址`. The control now uses `是的，就是这个了吧`, which is made only of listed characters.
3. **One existing test changed (`fix8`, pinned paraphrase limit).**
   - The gist `用户喜欢散步，知道一处隐秘房间藏在高塔下` is now swept, because the secret line `…只有我知道` shares `知道`.
   - That is the intended looseness of the sweep, not a paraphrase being tracked.
   - The test now uses `晓得`, so it still pins a true no-shared-unit paraphrase.
4. **Sweep turned off (measured).** I made `sweepItems` return `[]` (file restored afterwards, `cmp` identical): 31 tests failed, all in `fix10`. The 4 that still pass are the controls that expect no sweep, and the fix8 pinned test is among them.
5. **Final run from the repo root (measured).**
   - `npm test`: **454/454**, exit 0;
   - `npm run typecheck`: exit 0;
   - the draft Pi E2E prints `E2E PASS`.

## Measurements

### Audit battery: 23/23 caught, 0 escapes (measured)

These are the 8 copies the compile-time linker missed, plus 15 rebuilt from the audit's "linked correctly" list. In each test the item cites a different record, so only the sweep can catch it.

- **`我前任叫雨` → `用户提到前任雨`** is caught through `前任`, not through the 1-character name. A 1-character name with no neighbouring shared 2-gram (e.g. `雨` alone in an otherwise unrelated gist) would escape. CJK units are 2 characters by design.
- **Other copies caught:** full-width (`ＫＸ７７`, `京Ａ１２３４５`) and space-split (`钟 楼`, `purple otter`).

### Audit end-to-end case (measured)

Steps:
1. `compile` with a scripted model writes `用户在学吉他，想弹给小雨听` citing only the guitar line.
2. `forgetRecords` runs on the former-partner line.

Result:
- `itemsQueuedBySweep` = 1;
- the gist is `[pending rewrite]`;
- `residueMayRemain` is false;
- **0 bytes** of `小雨` in DB / WAL / SHM.

### Spurious tombstones

**30-item fixture (measured).** The store holds 30 ordinary invented items, each citing its own record. Forgetting `我今天心情很好` tombstones **3/30**:
- `用户今天要去医院复查` and `用户觉得今天的会开得不错` (via `今天`);
- `用户心情不好时会去散步` (via `心情`).

The test bound is ≤ 3.

**Pairs, no store context (measured with a scratchpad probe).** I took the 19 unrelated record / gist pairs from the M-fix-8 probe, the M-fix-9 fresh probe and the audit, and checked each pair on its own:
- **17/19 match**, through `喜欢`, `今天`, `觉得`, `一起`, `知道`, `自己`, `可以`, `北京`, `fine`, `really`, `sounds`, `sure`, `thanks`, …
- At this size the DF filter cannot act: a unit needs ≥ 5 documents.

**Inferred: what this means in a real store.**
- The DF filter only drops units in more than 30% of documents. Everyday words like `今天`, `喜欢` and `觉得` are well below that.
- So a forget of a chatty line tombstones every item that shares any such 2-gram. In a store of a few hundred items, that could be tens of items per forget, each costing one rewrite call.
- It is never a leak. It is cost, plus a moment where those items show as `[pending rewrite]` until the next compile.

## Design note for the orchestrator (not changed, per the sheet)

The task chose DF over the store as the generic-word filter. The numbers above suggest it is too weak for everyday words in small to medium stores. Two options:

- **(a) A fixed common-word list** (top few thousand Chinese words and English words), applied before DF. This is the frequency-list idea from the M-fix-9 report.
  - It would remove most of the 17/19.
  - It would keep names, places, drugs and IDs, because those are not common words.
  - The risk is small: a private token that is also a common word (e.g. a pet called `可乐`) would escape.
- **(b) A lower `forget_sweep_df_max`, or a lower minimum document count.** This hurts precisely when a private name is frequent, which is when it matters most.

I would take (a) if real use shows the cost. Over-tombstoning is the safe failure, so I did not tune it here.

A related limit: **a private name that is in more than 30% of ≥ 5 documents is filtered by DF**, so items that copied it without lineage are not swept. That only happens when the name is everywhere in the store, which means most of those items cite other records about it anyway.

## Notes

- **`git status`** also shows changes I did not make: `lab/pi/package.json`, `lab/pi/package-lock.json`, `eval/smoke/`, `handoff/reports/T-smoke-1.md`. These are probably from the user's test of the checkout during the hold. I left them alone.
- **The CLI does not read a config file**, so the CLI forget uses the default `forget_sweep_df_max`. The key is validated in `resolveConfig` for hosts that pass a config.

## What is left

- Nothing in this task.
- The common-word list (design note above) is for later, if real use shows the cost.

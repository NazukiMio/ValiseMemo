# M-fix-8 report: lineage covers what the model saw; queued items are tombstoned at once

Role: dev. Model: Opus 5.5, medium (privacy-critical, not downgraded). Not committed. I did not touch `adapters/`, `docs/`, `eval/datasets/` or `future/`. The orchestrator approved the plan on 2026-11-18 with its three deviations:
1. a table rebuild for the CHECK constraint;
2. an 8-character window for pure-ASCII text;
3. items left with only context evidence are treated as evidence-less.

It also asked me to measure the context links.

**Finish line: met for verbatim and keyword copies (measured).**
- After `forgetRecords`, the forgotten text has 0 byte hits in DB / WAL / SHM and in every table, before any compile runs. This is tested both after a completed compile and while a compile is in flight.
- **Paraphrase without overlap is not caught.** This is the documented limit in 04 §4.6, and a test pins it.

## Summary

| Part | State | How I know |
|---|---|---|
| 1 Context lineage | fixed | measured: H1 tests fail before and with only the linking turned off |
| 2 Tombstone on queue | fixed | measured: 5 tests fail with only the tombstone turned off |
| 3 Caps vs pending forgets | fixed (drain before the caps, outside them) | measured: the test fails before |
| 4 Tests incl. pinned paraphrase limit | done | measured |
| Context-link measurement | 0 links on the M2 fixture; spurious links on common phrases in a probe | measured, below |

## What changed

| File | Change |
|---|---|
| `src/store/schema.ts` | Migration **v3** rebuilds `item_evidence` with `relation IN ('origin','supports','contradicts','context')`. SQLite cannot widen a CHECK in place, so: new table, copy, drop, rename, then the `item_evidence_record` index again. The PK and both `ON DELETE CASCADE` FKs are kept. |
| `src/store/items.ts` | `EvidenceRelation` adds `context`, and `PENDING_REWRITE = '[pending rewrite]'`. `addEvidence` bumps `evidence_count` only for `origin` / `supports`. The confirm trust check (`onlyLowTrustEvidence`) ignores `context`. The F4 origin rule already looks only at cited evidence. |
| `src/store/forget.ts` | Independent evidence ignores `context`, so an item left with only context links is deleted. Every item put in `rewrite_queue` (`forget` or `forget_locked`) is **tombstoned in the same transaction**, described below. |
| `src/compile/compile.ts` | Context lineage, the rewrite source and the drain order, described below. |
| `src/retrieve/recall.ts`, `src/hooks.ts` (standing), compile profile picks | Exclude items in `rewrite_queue`. |
| `test/fix8.test.ts` (new) | 10 tests. |
| `test/control.test.ts` | `inspect queue` now shows `[pending rewrite]`, not the old text. Intended (04 §4.6); the assertion is updated and checks the old text is absent. |

**Tombstone in detail.** For every queued item:
- `gist = '[pending rewrite]'`, `detail` and `condition` NULL, version + 1;
- `before` / `after` cleared on all of its audit rows;
- evidence and metadata kept.

**`src/compile/compile.ts` in detail**
- **Context lineage:**
  - `filterRecords` now also returns what each record **showed** the model: its text; a tool's input summary; nothing for hidden external / subagent content.
  - After every write that sets an item's text (create, supplement, the new item of a time update, an exception child), `linkContext` adds `context` evidence for each shown record not already linked whose words the text copied.
  - "Copied" (`copiedFrom`) means either:
    - a shared verbatim window after removing whitespace and case-folding: 4 characters when the window has a non-ASCII character, 8 when it is pure ASCII; or
    - `sharesContent` (the F4 keyword rule).
  - Counted in `CompileResult.contextLinks`.
  - The rewrite step adds none: its request holds only the item's own evidence.
- **Rewrite source:** the rewrite request uses only `origin` / `supports` evidence, with kind and remaining records; it never reads the item's text. Tested: the request holds no forgotten words, and the result is rebuilt from the walking line.
- **Drain order:** `compile()` drains the rewrite queue **first and outside the caps** (its own run context), then compiles the range. A rewrite failure writes a `compile_error` (`task: rewrite`) and stops draining for this call; it never blocks extraction and never counts toward the range caps. A forget during a rewrite leaves the item queued for next time.

## How it was verified

1. **Tests first (measured).** On the unchanged code, 7 of 9 initial tests failed, each for its intended reason:
   - H1: no `context` relation, and `items` still held `钟楼`;
   - tombstone: 1 byte hit, and the gist unchanged;
   - rewrite: 0 rewrite calls;
   - caps: 0 rewritten;
   - migration: no v3.

   The 2 that passed:
   - the pinned paraphrase limit, which passes by design;
   - "an item left with only context evidence is deleted", a guard that only means something once context links exist.

   I added the `forget_locked` test afterwards; it passes on the fixed code. Two of my own test mistakes were fixed before implementing: a wrong `trust` value and wrong `items` columns in the migration fixture.
2. **Fix-off checks (measured; lines restored afterwards).**
   - Linking off → 4 tests fail: H1 after commit, H1 during a run, rewrite-from-remaining-evidence, and capped-drain.
   - Tombstone off → 5 tests fail: H1 after commit, H1 during a run, multi-evidence 0 bytes, recall / standing / profile exclusion, and `forget_locked`.
3. **Final run from the repo root (measured).** `npm test` passes **407/407, exit 0**. `npm run typecheck` exits 0. The draft Pi E2E prints `E2E PASS`. All earlier forget, F3, F10, N3 and M2 tests pass unchanged; the only test edit is the `inspect queue` assertion above.

### Byte-level results (from the tests, no helper checkpoint)

| Case | Marker | DB/WAL/SHM hits | Tables holding it |
|---|---|---|---|
| H1 after commit: cites `我喜欢散步`, gist copies `密室在钟楼背后`; forget the secret line | `钟楼` | 0 | none |
| H1 during a run: candidate committed, forget while the profile call is awaited | `钟楼` | 0 | none |
| Multi-evidence item (cited 攀岩 + 老周), forget the 老周 line, no compile | `老周` | 0 | none (audit included) |
| `forget_locked` item, forget one of its two lines | `灯塔` | 0 | — |
| **Pinned limit:** gist paraphrases the secret (`隐秘房间藏在高塔下`) with no 4-character or keyword overlap | `隐秘房间` | **> 0 (residue remains)** | — |

### Tests in `test/fix8.test.ts`

- **H1 after commit:**
  - the secret line becomes `context` evidence, and `evidence_count` stays 1;
  - forget → 0 deleted, 1 queued, 0 bytes;
  - the gist is the tombstone and the walking line is still evidence.
- **H1 during a run:** 0 bytes. (The profile is aborted by the N3 check, and the committed item is tombstoned by the forget.)
- **Pinned paraphrase limit:** no link; the residue stays.
- **Multi-evidence tombstone:** 0 bytes before any compile, audit included.
- **Exclusion:** recall for `回答 结论 pending rewrite` returns nothing; the standing block and the rebuilt profile never show `pending rewrite`. The rewrite model is down in this test, so the item stays a tombstone through a whole compile.
- **Next compile:** exactly one rewrite call; its request has no `钟楼` / `密室` and contains `我喜欢散步`. The item is rewritten to `用户喜欢散步` and the queue is empty.
- **Context-only item:** forgetting the cited line deletes the item, since only a context link is left.
- **`forget_locked`:** tombstoned, 0 bytes, listed by `listQueue` as `forget_locked` / locked, and compile does not rewrite it.
- **Caps:** with the abort cap set for the current range, the next compile returns `capped: true` **and** `rewritten: 1`.
- **Migration v2 → v3** on a populated v2 file:
  - the evidence row is kept;
  - `context` is accepted;
  - the PK still rejects a duplicate;
  - deleting the record cascades;
  - the index exists.

## Context-link measurement (the orchestrator's addition)

**On the existing compile fixture (measured).** I replayed the M2 fixture conversation (阿澄, two sessions, 9 candidates) through `turn()` and `compile()` with the hand-written replies:
- run 1: 6 candidates, **0 context links**;
- run 2: 3 candidates, **0 context links**.

So the fixture produced no link, real or spurious. Its gists are built from the cited lines. The near-misses fall below the thresholds: the assistant's `你好阿澄！` shares one bigram with `用户叫阿澄`, and `我周六一般去攀岩` shares one with `下雨的周六用户去健身房`.

**Spurious links on common phrases (measured with a probe outside the repo, my own invented pairs).** I tested 10 record / gist pairs. 8 of them pair an unrelated line with an item:

| Record | Item gist | Linked? |
|---|---|---|
| 我喜欢周末睡懒觉 | 用户喜欢喝乌龙茶 | no |
| 我今天有点累 | 用户今天要去医院复查 | no |
| 我觉得这个还可以 | 用户觉得这个方案可行 | **yes (spurious)** |
| 我们一起去吧 | 用户和朋友一起去爬山 | **yes (spurious)** |
| 好的，我知道了 | 用户知道了新的地址 | **yes (spurious)** |
| I think that is fine | The user thinks the plan is fine | **yes (spurious)** |
| I really like it | The user really likes oolong tea | **yes (spurious)** |
| ok sounds good to me | The user is fine with the schedule | no |
| 我下周要出差 | 用户下周要出差去上海 | yes (real copy) |
| 密室在钟楼背后，只有我知道 | 用户喜欢散步，常去密室在钟楼背后 | yes (real copy) |

So common phrases do link. 5 of the 8 unrelated pairs linked through `觉得这个`, `一起去`, `知道了`, `is fine`, `really like`; most hits come from the 2-key `sharesContent` rule and from 4-character CJK windows made of function words.
- **When it costs something:** only when the user forgets such a line, and only if the line was in the same extract request as the item.
- **The cost:** one unneeded tombstone and one rewrite call for each linked item.
- **Never a leak:** over-linking errs on the safe side.

If the cost shows up in real use, a stricter rule would cut most of these, for example 3 shared keys, or a 4-character window that must contain a non-function character. I did not change the approved rule.

## Notes for the orchestrator and Audit

- **`inspect queue` can no longer show the old text** of a locked item waiting for the user, only `[pending rewrite]`, its id, kind and reason. This follows 04 §4.6, but the user deciding about a `forget_locked` item now sees no content. `inspect item` shows its remaining evidence records, which is how the user can tell what it was.
- **Lineage is per run.** A later compile run that copies words from an older record (not in its request) cannot happen, since the model only sees its own range. Merge prompts show item gists, not records, and the profile is built from gists only.
- **Hidden content (external / subagent) and tool output are never linked,** because the model never saw them; tool input summaries can be.
- **The rewrite of a context-linked item uses its cited records only.** Words it had copied from still-existing context records disappear in the rewrite; this is conservative.

## What is left

- Paraphrase tracking (out of scope, documented limit).
- N5, N6, N8, N9, N12, F12 and F13, as before.
- The Pi adapter still waits for the user's hook decision.

# M2-min-1b report: a staged directive is never lost in compile

Role: dev. Model: Opus 5.5. Not committed. I did not touch `docs/`, `eval/datasets/` or `future/`. The orchestrator approved the plan on 2026-11-18 and added one check: cut the gist on a clause boundary within 120 chars, and keep the full text in `detail`.

## What changed

**`src/compile/compile.ts`**
- **Pending directives.** After the range is read, compile collects every staging row with `compiled = 0` whose record lies at or below the end of the range. This includes earlier rows that were never covered.
- **The extract prompt is unchanged.** It still lists only this range's directives, so the M2-min-1 fixture hashes still hold.
- **Fallback.** After extract, any pending directive whose record no candidate cites gets a fallback candidate (`fallbackDirective`):
  - gist: the stored (already redacted) directive text, cut by `clipAtClause`;
  - detail: the full text when it was cut, otherwise null;
  - kind: from `directiveKind`;
  - fixed fields: partition `user`, source `user_stated`, importance 3.
  - It then takes the normal merge path, so it can still merge into an existing item.
  - Fallbacks also run when the range has no user line and extract is skipped.
- **When a staging row counts as compiled.** It is set to `compiled = 1` only when some `item_evidence` row cites its record. So a directive that a store rule refused (`compile_skip`) stays uncompiled and is tried again with the next range. A failed compile marks nothing, as before.
- **`directiveKind(text)`** re-runs `detectDirective` on the stored text:
  - the rules `dont`, `stop`, `biezai`, `buyao` → `boundary`;
  - `yihou` followed by `别` / `不要` → `boundary`;
  - `from-now-on` with never / don't / do not → `boundary`;
  - everything else → `directive`.
- **`clipAtClause(text, max = 120)`:**
  - text that fits is returned unchanged;
  - otherwise it cuts right before the last clause mark (`，。；！？、,.;!?：:`) that lies after the first third of the limit;
  - with no such mark, it hard-cuts to 119 chars plus `…`.
- **`CompileResult.fallbacks`** counts the fallback candidates. It is also in the `compile` audit row.

**`test/compile-m2.test.ts`**: 5 new tests, listed below.

No schema change. No prompt change.

## How it was verified

1. **The tests fail without the fix (measured).** I disabled only the fallback (`continue` for every pending directive) and ran `test/compile-m2.test.ts`. All 4 behaviour tests failed, the 11 others passed. The `clipAtClause` / `directiveKind` unit test cannot fail that way, because the functions are new. I then restored the line.
2. **Final run from the repo root (measured).** `npm test` passes **311/311, exit 0**. `npm run typecheck` exits 0.

The new tests (all offline, with stub clients):
- **Extract returns `{candidates: []}`** for a session with two staged directives (`以后回答先给结论`, `别再叫我宝贝了`) and one plain line:
  - both become items: `directive` and `boundary`, partition `user`, `user_stated`, `confirmed`, 1 piece of evidence each;
  - the model was asked first;
  - no staging row is left uncompiled;
  - a second compile is `noop` and the row counts of 7 tables are unchanged.
- **The model cites one directive:** only the other one gets a fallback (`fallbacks = 1`), with no second item for the cited one.
- **A failing compile:** it rejects, both staging rows stay uncompiled and the watermark is unset. The next good run covers both.
- **A long directive (over 120 chars)**, staged directly:
  - the gist is at most 120 chars, a prefix of the text, and cut right before a clause mark;
  - `detail` holds the full text.
- **`clipAtClause` and `directiveKind` pairs:**
  - boundary: `别再叫我宝贝了`, `不要用表情包`, `以后别叫我老板`, `Don't call me sir.`, `Stop calling me buddy.`, `From now on, never use emojis.`;
  - directive: `以后回答先给结论`, `你以后叫我小林就行`, `记住，我不吃香菜`, `Always reply in short paragraphs.`, `From now on, call me Mio.`, `I prefer bullet points over long prose.`.

## Notes

- **The fallback gist is the user's own words, in the first person** (`别再叫我宝贝了`), not a third-person summary like model-made gists. It is deterministic and faithful, but the wording style is mixed in the store. The profile rewrite and recall do not depend on that style.
- **A directive that a store rule keeps refusing** is retried, with a `compile_skip` audit row, each time new records arrive. Nothing loops without new records. I know of no store rule that refuses a `user_stated` item with a user record as origin, so this is a safety path only (inferred).
- **Staged directives are already capped at 120 chars by M1-3 capture**, so `clipAtClause` is reached only by rows staged another way, as in the long-directive test (inferred from the M1-3 code).

## What is left

Nothing in this task. The Pi wiring still waits for the user's hook decision.

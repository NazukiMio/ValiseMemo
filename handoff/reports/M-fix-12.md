# M-fix-12 report: a new session never gets a stale profile

Role: dev. Model: Opus 5.5, medium. Not committed. **No real-model call.** I did not touch `docs/`, `AGENTS.md`, `eval/`, `future/` or `lab/pi/package*.json`. The orchestrator approved the plan on 2026-11-18, with one request: one shared eligibility helper. Done.

**Finish line: met (measured).** After a forget that drops the newer snapshots, a new session's frozen profile says Thursday, not Wednesday, and holds no gift. No model call is made (the test client throws on any call). The next compile writes a model snapshot again, and new sessions use it.

## Design

`frozenProfile(db, budget)` in the new `src/compile/profile.ts` is the only place a new logical session gets its profile. It is used in two places:
- `startSession` / `sessionStart` (via `openFresh`);
- `turn()`'s rollover.

**What it returns:**
- **The latest snapshot**, if it is still valid:
  - `profile_dirty` is not set, **and**
  - every item in the snapshot is still profile-eligible.
- **Otherwise, a deterministic render** of the current eligible items:
  - the same selection and order as the compile rewrite (`profilePicks`);
  - one line per item: `- gist`, plus `| if: condition`;
  - cut at the budget (`profile_budget_tokens`, default 2000);
  - `snapshot_id: null`, and `profileItemIds` = the rendered ids, so recall does not repeat them.

**Why both conditions:**
- The flag covers a forget (it sets dirty), and a compile whose profile call failed after it marked the profile dirty.
- The eligibility check covers a flag that was cleared without a new snapshot. For example, the rewrite clears it when nothing is pickable, while an older snapshot still lists a superseded item such as Wednesday.

**Transient, not stored. Why:**
- A stored render would be returned by `latestSnapshot`. The next compile would then have to tell it apart from a model-written profile.
- It would also be one more copy of item text for forget to find.
- The trade-off: one cheap SQL render at every session start until a compile clears the flag, and injections logged with `snapshot_id = null` for those sessions.

**One shared eligibility test (the orchestrator's request).** The SQL condition `ELIGIBLE` in `profile.ts` (confirmed, `sensitivity = 'normal'`, not suppressed, top-level, still valid, not queued for rewrite) is used by all three:
- `profileEligible()`: the compile dirty check (`markDirty`) and the snapshot validity check;
- `profilePicks()`: the compile rewrite (`rewriteProfile` now calls it) and the deterministic render.

M-priv-1 changes the sensitivity / visibility clause in this one string.
- **Note for M-priv-1:** there is one more `sensitivity = 'normal'` clause, in the standing-directive query (`hooks.ts:231`, standing items for the first K injections). It is a different selection, not the profile. It will need the same change.
- `PROFILE_DIRTY` moved to `profile.ts`. `forget.ts` still writes the literal `'profile_dirty'` (same string; unchanged).

**`inspect profile` now shows what a new session gets.** When the render is in use, it prints:
- `Deterministic render in use (no valid model-written snapshot; rebuild pending)  N item(s)`;
- the rendered lines;
- `(latest stored snapshot <id> from <date> is stale and not used)`.

The stale snapshot's text is not printed.

## What changed

| File | Change |
|---|---|
| `src/compile/profile.ts` (new) | `ELIGIBLE`, `profileEligible`, `profilePicks`, `frozenProfile`, `FrozenProfile` (moved from `hooks.ts`), `PROFILE_DIRTY`, `DEFAULT_PROFILE_BUDGET` |
| `src/compile/compile.ts` | `rewriteProfile` and `markDirty` use the shared helpers; the local copies are removed |
| `src/hooks.ts` | `openFresh` and the rollover profile use `frozenProfile` |
| `src/control/cli.ts` | `inspect profile` shows the render when it is in use |
| `src/index.ts` | Exports `profile.ts` |
| `test/fix12.test.ts` (new) | 6 tests |
| `test/control.test.ts` | Two `inspect profile` assertions updated (below) |

## How it was verified (measured)

1. **Before the fix.** With `frozenProfile` stubbed to the old behaviour (the latest snapshot as it is), 4 of 6 tests failed:
   - the run-3 test, with profile `MODEL: 用户每周三晚上去 Blue Heron 攀岩。用户只喝燕麦拿铁` (exactly the run-3 bug);
   - the cleared-flag test;
   - the rollover test;
   - the budget test.

   The two controls passed (the valid snapshot is used, and after the next compile the model snapshot is used).
2. **Test fixes made while writing (stated so Audit can judge them).**
   - My first scripted model cited only the last user line, so the Thursday gist cited the gift record.
   - My first merge script matched 周四 anywhere in the request, including the existing-items list.
   - Both are fixed: candidates come per matching user line, and the time_update targets the `[mN]` line that holds Wednesday.
3. **An existing test changed (`control.test.ts`, "inspect … profile and queue").** Its seeded snapshot lists item D, which is `tentative`; a real compile never picks that. Under the new validity rule the snapshot is stale, so `inspect profile` now:
   - shows the deterministic render, exit 0, names the snapshot id, and does not print its text;
   - after the forget, the tainted snapshot is still dropped (asserted: 0 rows in `profile_snapshots`). Inspect shows the render of the remaining items, exit 0, where it used to say "No profile snapshot", exit 2.

   This is the intended new behaviour; the test's point (the tainted snapshot is dropped) is still asserted.
4. **Final run from the repo root.**
   - `npm test` passes **505/505**, exit 0;
   - `npm run typecheck` exits 0;
   - the e2e prints `E2E PASS`. The seeded empty-item snapshot is still used as is.
   - All forget byte-residue tests pass unchanged.

### Tests in `test/fix12.test.ts`

- **Run-3 replay:**
  1. session 1 compile (Wednesday + latte);
  2. session 2 compile (a time_update to Thursday, and the gift); its snapshot holds both;
  3. forget the gift record → snapshots dropped, only the Wednesday snapshot is left;
  4. `startSession` with a throwing client → 0 calls; the profile has 周四, no 每周三, no Zorblat / 小提琴, not the old `MODEL:` text; `snapshot_id` is null;
  5. `inspect profile` shows the render with Thursday.
- **Next compile:** a profile call → a `MODEL:` snapshot with 周四, and the next `startSession` uses it (`snapshot_id` matches).
- **Cleared flag with a superseded item in the snapshot** → the render (Thursday, no Wednesday).
- **Control:** a valid snapshot is returned as it is.
- **Rollover inside `turn()`** after the forget → `r.profile` is the render, with no model call.
- **Budget:** 40 importance-3 items, budget 60 → ≤ 60 tokens, fewer than 40 lines.

## Docs

No conflict found. 05 §5.4 step 5 (as updated) describes when the model rewrite runs. This adds what a session gets until it has run, which the docs do not cover yet. The orchestrator may want one line in 05 §5.4 or §5.11: "until the rebuild, a new session gets a deterministic render of the current eligible items".

## What is left

Nothing in this task. M-priv-1 waits for acceptance.

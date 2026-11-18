# M-final-2: re-verify M-fix-5 and M-fix-6 against reviews/M-final.md

Role: audit. Write findings to `reviews/M-final-2.md`. Do not fix anything, do not commit.
Suggested: Opus, medium (do not downgrade). Branch `mvp-1`, all fixes committed.

## Scope

Every finding F1-F14 in `reviews/M-final.md`: mark fixed / partly fixed / not fixed with a probe you ran yourself (not the dev reports `handoff/reports/M-fix-5.md`, `M-fix-6.md`). Then look for what the fixes introduced.

## Finish line

1. A table F1-F14 with state and your own evidence.
2. New findings (high/medium/low) with reproductions.
3. A plain verdict on each line of the MVP finish line in `STATUS.md` (Goal section): holds / does not hold, with evidence. Be explicit that compile behaviour was only ever run against hand-written replies.

## Focus

- Re-run the original F1, F3, F4 probes; try variations the dev did not (F3 with the forget landing at each await point; F1 with two host sessions open at once; F4 with Chinese/English mixes, with the user record cited second, with whitespace-only or very short user records).
- The F3 `forget_generation` abort: can it starve compile forever (a forget every few minutes), can a non-forget write bump it, does an aborted run leave partial state?
- F2 standing items: do they leak into the wrong user session, count against the budget, show after the profile already contains them, and are they covered by the forget cascade (item_ids in the injection log)?
- F5 retry cap: can a permanent failure on one record block all later ranges? F10 retry idempotency: duplicates when the model's gist changes on retry.
- F9 rules: sentences of your own (Chinese and English, advice to others, quotes, questions), and the new-topic anchor.
- F7: can `self`/`persona` content still reach the profile by another route (merge `supplement` on a non-locked item, time_update)?
- F11/F14: DST dates, other time zones (Asia/Kolkata half-hour offsets), invalid inputs.
- Any new place user content can be written to disk outside the store (logs, error messages, fixtures, dump files).

Do not read `eval/datasets/` or `future/`. `adapters/` and `lab/pi/e2e/` are uncommitted drafts and out of scope.

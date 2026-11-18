# M-fix-16: the assistant's own advice must not become a detail of the user's memory

Role: dev. Report to `handoff/reports/M-fix-16.md`. Do not commit. Suggested: Opus, medium. Plan first (short), wait for approval.
Source: `handoff/reports/T-smoke-1.md`, "Run 6 results", finding (measured, real Grok, low reasoning). User approved 2026-11-18.

## Problem

After session 3, compile produced an item `用户不吃药，睡前做十分钟4-7-8呼吸，半夜醒了可再做一轮` (procedure, user partition). The first part is the user's statement (turn 5); the last clause "半夜醒了可再做一轮" came from the **assistant's own advice** in its reply to probe H1. The item cites at least one user record, so the existing F4 check ("first cited record must be a user record for `user_stated`") passes, but the gist now attributes the assistant's suggestion to the user as a fact about them. Same family as the 姐姐 problem (M-fix-11, `compile/faithful.ts`): a detail that no cited user record supports.

## Principle

A user-partition item states only what the user said (or what the user clearly confirmed). Assistant text is context for resolving references, never a source of details. If the user adopts a suggestion ("好，我试试"), that adoption is the fact (a commitment/plan the user stated), not the suggestion's wording.

## Scope

1. **Prompt:** extract.md rule: details of an item must come from the user's own messages; assistant messages are context only; do not copy the assistant's advice, numbers, names, or steps into an item unless the user adopted them in a user message (then say it as the user's decision). Add two or three short examples (invented) to `extract.examples.json`, one positive (user adopts advice) and one negative (assistant advice not adopted is left out). Keep prompt changes small; report how many fixtures rehash.
2. **Deterministic guard, narrow, in the spirit of `faithful.ts`:** after schema validation, for items in the user partition with `source = user_stated`, split the gist (and `detail`) into clauses (，；。 and ; , .) and drop (not rewrite) any clause that shares no content with any **cited user record** (use the existing `sharesContent`) but does share content with a cited or context **assistant** record. A clause that matches neither (model paraphrase) stays: the guard targets copied assistant advice only, not paraphrase. If every clause would be dropped, the candidate falls back to `assistant_inferred` handling as today (not silently kept as user_stated). The count of dropped clauses goes into `CompileResult` and the compile audit row and the last line of `inspect compile-calls`, like `neutralized`.
3. Keep the guard conservative: ship it only with paired keep/drop tests on real Chinese and English sentences, including: a user restatement with different wording (keep), a clause equal to the assistant's advice (drop), a user quote that the assistant also repeated (keep: it shares content with a user record), a clause that matches an assistant record by one common word only (keep: below the `sharesContent` threshold), the exact run-6 item above reconstructed with invented records (drop the last clause).

## Tests

As above, plus: forget of the assistant record or user record still removes the item and leaves 0 bytes (existing lineage); the new count visible in `inspect compile-calls`; `npm test`, `npm run typecheck`, e2e pass. Fixtures: regenerate by the existing mechanism, say how many. No real-model call (the Test session re-runs the smoke afterwards, including the H1 reply scenario).

## Report

Changes, verification, fixture count, what the guard does not catch (paraphrased assistant advice). Do not edit `docs/`; flag conflicts (05 §5.4 extract rules, 04 source types).

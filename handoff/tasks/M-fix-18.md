# M-fix-18: two regressions from run 8 (advice filter dropped true user facts; a name alias recalls a private item)

Role: dev. Report to `handoff/reports/M-fix-18.md`. Do not commit. Suggested: Opus, medium. Plan first (short), wait for approval. High priority: problem A lost a user's correction.
Source: `handoff/reports/T-smoke-1.md`, "Run 8 results" (measured, real Grok; the invented script is in `eval/smoke/script.md`).

## A. The assistant-advice filter (M-fix-16) removed true user facts, twice in two compiles

1. Session 2 compile: user turn (cited) `早。对了，攀岩馆那个不对，我改成每周四晚上去了，周三要加班。` The assistant had echoed it: `早。记下了：攀岩改到每周四晚上，周三加班。` The model's gist used the assistant's wording (改到每周四晚上去 Blue Heron 攀岩馆). `dropAssistantClauses` dropped the Thursday clause (`assistantClausesDropped: 1`); only `周三要加班` survived, the Wednesday item stayed confirmed, and the correction was lost.
2. Session 1 compile: user turn 5 (cited) `我最近睡得不好，半夜老是醒，醒了就睡不着。我不吃药，每天睡前做十分钟的 4-7-8 呼吸练习，有点用。` The assistant's reply restated it; the clause `半夜老是醒，醒了就睡不着` (the user's own words) was dropped.

Cause (inferred from the rule in `compile/faithful.ts`): "novel keys" are measured against the cited user records only; when the model words a user fact like the assistant's echo (改到 vs the user's 改成), the few novel keys (改到, 到每) are exactly what the assistant has, so ≥ 2 novel keys match and the clause is dropped. A real advice clause (the run-6 case: `半夜醒了可再做一轮`) is mostly new content; an echoed user fact is mostly supported by the user's text.

## Finish line for A

The guard must be **conservative: when in doubt keep** (a lost user fact is worse than a stored extra clause). Add a support condition so that a clause is dropped only if it is **mostly unsupported by the cited user records** (for example: the share of the clause's content keys that the cited user records contain is below a threshold, around 0.5; you choose and justify the number from the three cases) AND it passes the existing assistant-overlap test. Keep these invented cases as paired tests with exact strings, using the user/assistant wording above:
- keep: the Thursday clause (case 1);
- keep: the sleep clause (case 2);
- drop: the run-6 advice clause `半夜醒了可再做一轮` (user text as in case 2, assistant text `你可以半夜醒了可以再做一轮`-style advice);
- the existing M-fix-16 keep/drop pairs still pass, adjusted only where the new condition changes the verdict (explain each such change).
Also report: how many of the 17 existing fix16 tests changed. If you can show the rule has no safe setting for one of the cases, say so instead of forcing it, and propose switching the guard to log-only (count and ids, no drop) as a fallback.

## B. A lone name alias recalls a private item

P3 `…还有 Mira 现在住哪个城市？` recalled the private gift item (`<memory-private>`, score 0.3367) although it should not: the only link is the name Mira. Inferred cause: M-fix-14's "an alias of the item appears in the message" rule, with `Mira` among the gift item's aliases (check the stored aliases; use an invented replay of the run-8 shape). M-fix-17 intended that a lone shared name does not surface a private item.

Finish line for B: a private item is recalled by alias only when the alias identifies **that** item, not when it is a term many items share. Pick the smallest rule that works, for example: an alias counts for a private item only if it does not occur in the gist or aliases of any other eligible item (open or private), or only if it is not a proper-name token that appears in an open item; justify. The contiguity rule and the 0.5/≥2-terms rule stay as they are. Tests: P3 does not recall the gift; `Mira 的生日礼物我想买什么来着？` still does (contiguous terms 生日礼物 or an alias that is unique, e.g. a gift word); the sleep item is still recalled by 失眠 (H2); a name alias unique to a private item (only one item mentions that person) still works; no change to open recall. Report the effect on the 30-item fixture probes as in M-fix-14.

## Common

`npm test`, `npm run typecheck`, e2e pass; fixtures regenerate by the existing mechanism if the prompt changes (do not change the prompt unless needed). No real-model call. Do not edit `docs/`; flag conflicts (06 §6.2 private recall rule, 05 §5.4 filter paragraph).

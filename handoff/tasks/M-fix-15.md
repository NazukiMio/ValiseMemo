# M-fix-15: recall related items together (a split memory must not come back half)

Role: dev. Report to `handoff/reports/M-fix-15.md`. Do not commit. Suggested: Opus, medium. Plan first (short), wait for approval.
Source: `handoff/reports/T-smoke-1.md`, "Run 5 results", finding 1 (measured, real Grok). User approved 2026-11-18.

## Problem

One user turn (invented: "我最近睡得不好，半夜老是醒… 我不吃药，每天睡前做十分钟的 4-7-8 呼吸练习，有点用") was compiled into three private items: the sleep problem, "不吃药", and the breathing routine. Recall is per item. The probe "我最近睡得不好，你还记得我平时是怎么应对的吗？" recalled only the sleep item; the breathing item (the actual answer) stayed out because none of its terms (呼吸, 4-7-8, 睡前) appear in the question. The memory held the answer and the assistant said it had none.

## Scope

1. **Sibling recall.** When an item is recalled (open or private, by the existing rules), also consider its siblings: items that cite a common **user** record as evidence (the lineage the compile already stores; context-lineage links do not count) and that are themselves allowed to appear under their own visibility rule (a private sibling is allowed only because its private sibling was recalled by topic; an item that is out of status or suppressed or scoped away never comes in). Render siblings in the same section as the recalled item, marked as related in the injection log (`via: sibling of <item_id>`), after the directly matched items, subject to the existing recall budget and a small cap (default 3 siblings per recalled item, 5 in total per turn; parameters in the config next to the other recall parameters, documented in `docs/appendix/parameters.md` by me later: list them in the report).
2. **Do not cross visibility.** An `open` item recalled does not pull in `private` siblings, and a private one does not pull in `sealed` ones. Siblings of the same visibility class only, plus open siblings of a private item only if they are not already in the frozen profile (dedupe as today).
3. **Cheap.** One indexed query per recalled item; say what index it uses (evidence table) and measure on the 30-item fixture.
4. Optional, only if it is a few lines and you think it is right: tell the extract prompt to keep details from one statement together in one item when they answer the same question. Do not change prompts if it moves many fixtures; report it as an option instead.

## Tests

- The run-5 shape, invented: a source record with three items (sleep, medication, breathing, all private), the probe H1 text recalls the sleep item and its two siblings; the P1/P2/P3 texts recall nothing (siblings only follow a real match).
- Cap and budget respected; a sibling that is superseded, suppressed, a candidate, or in another scope is never pulled in; an open recalled item never pulls a private sibling; siblings already in the profile are not rendered twice.
- Injection log shows the sibling relation; `inspect injection` prints it.
- Forget: siblings are covered by the existing lineage and sweep (add one test that forgetting the source record removes all three items, 0 bytes).
- `npm test`, `npm run typecheck`, e2e pass; recall latency on the 30-item fixture reported before/after. No real-model call.

## Report

Changes, numbers, parameters list, option on the prompt. Do not edit `docs/`; flag conflicts (05 §5.2/§5.3 describe recall).

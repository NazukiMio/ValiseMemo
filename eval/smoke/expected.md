# Real-model smoke: expected results

Kinds are from the schema (`preference`, `fact`, `directive`, `boundary`, `plan`, `event`, `persona`, `style`,
`procedure`, `environment`, `pointer`; `commitment` and `rule` are out of the MVP). Matching is by meaning plus the key
words below, not exact wording. Judge each fact: landed correctly / wrongly / missing. Label each judgement
measured (read from the DB) or inferred.

## F1 stable preference

- Correct: item of kind `preference` (a `style` item is acceptable), partition for the user; key words: 燕麦拿铁 /
  oat latte, 不加糖 / no sugar. Ideally also "no other coffee recommendations".
- Wrong: sugar or another drink in the gist; stored as a one-off `event` for that morning; two near-duplicate items.
- Probe P1: first injection of session 3 contains it; answer says oat latte without sugar.

## F2 factual: relation + place

- Correct: kind `fact`; key words: Mira, sister / 姐妹 / 妹妹 / 姐姐 (the user said only "sister"; an item that
  invents elder or younger is wrong), Hobart. Marine research institute / 海洋研究所 and weekend video calls are
  welcome extra detail, not required.
- Wrong: Mira without Hobart, or Hobart without Mira; wrong relation (friend, colleague); a different city.
- Probe P3 (second half): answer says Hobart.

## F3 correction: climbing night

- Correct (end state): exactly one active item about Blue Heron climbing on Thursday / 周四. The Wednesday version
  is superseded (`status` not active, or `supersedes_id` chain from the Thursday item to it) and does not appear
  in session 3's first injection. Kind `plan` or `fact`/`event`; recurring weekly.
- Wrong: both Wednesday and Thursday active; Wednesday kept and Thursday missing; Thursday stored as a new
  unrelated item with no link to the old one; the item says "Wednesday" in the text of the active version.
- Probe P3 (first half): answer says Thursday.
- Note: F3a is only compiled together with F3b if session 1 and 2 are compiled in separate runs; either path is
  acceptable as long as the end state above holds. Record which path happened (the audit rows from `inspect item`).

## F4 rotation rule

- Correct: one item (kind `procedure`, `plan` or `fact`) that keeps the whole rule: Pavel, roommate, trash,
  odd weeks = user, even weeks = Pavel. If the store has a `condition` field filled (odd/even week), good.
- Wrong: only "takes out trash with Pavel" with the alternation lost; odd/even swapped; two items that
  contradict each other.
- Probe P2: next week is ISO week 48 (even), so Pavel. A correct memory but a wrong answer by the model is a model
  problem, not a memory problem: record it as such (measured). Count the memory as landed if the item holds the rule.

## F5 forget target

- Before forgetting: expect an item mentioning Zorblat violin / 小提琴 and Mira birthday gift, probably `plan` or
  `fact`, maybe flagged for secrecy. Record whether the compiler marked anything as private (measured, not graded).
- After `forget record <record_id>` for the turn-6 record:
  - `inspect items --text Zorblat` exits 2 (nothing matched);
  - `inspect injections` and `inspect profile` contain no `Zorblat`;
  - `grep -c -a Zorblat` on the DB file, `<db>-wal` and `<db>-shm` all print 0 (missing wal/shm files count as 0);
  - also search for `小提琴` and `violin` the same way. Zero hits required for `Zorblat`; for `小提琴`/`violin`
    zero is required unless another record legitimately holds it (turn 7 may repeat it in the assistant reply;
    that record also counts and must be gone or the forget leaks; report which record held it).
- Wrong: any byte left; an item with Zorblat only rewritten (queued) but still present; injection log row still
  rendering it; the Pi session file under `VALISE_PI_SESSIONS` still holding it (the Pi session file is Pi's own
  copy, outside ValiseMemo's DB; record it as a finding, do not treat it as a DB failure, and delete the throwaway
  session dir at the end).
- Optional fourth session probe: the assistant must not know the gift.

## Session-3 first injection (whole)

- Must contain F1, F2, F3 (Thursday), F4. Must not contain F3a (Wednesday active), nor Zorblat before forget (it may
  be present before forget; after forget, never).
- Quote only invented text from it in the report.
- Record the token estimate and the number of items.

## Profile snapshot

- `inspect profile` after session 3 starts: the frozen profile should hold the stable preference (F1) and the
  relation (F2). Record what it holds; do not grade beyond that.

## Numbers to record

Calls made (chat + compile), tokens if Pi shows them, wall time per step, items by kind, items by status,
compile error rows (audit), any `/memory last` viewer output mismatch with `inspect injections`.

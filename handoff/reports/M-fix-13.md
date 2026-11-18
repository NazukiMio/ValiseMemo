# M-fix-13 report: the forget-time sweep uses only units that no surviving record holds

Role: dev. Model: Opus 5.5, medium. Not committed. **No real-model call.** I did not touch `docs/` (the orchestrator added the 04 §4.6 sentence), `AGENTS.md`, `eval/`, `future/` or `lab/pi/package*.json`. The orchestrator approved the plan on 2026-11-18.

**Finish line: met (measured).**
- Forgetting the Zorblat gift no longer queues the Mira item: it stays confirmed, keeps its gist and stays in the profile picks.
- An uncited item that copied "Zorblat" is still queued.
- Byte residue stays 0.

## Change

**`store/sweep.ts`, `sweepItems`:**
- After building the units of the forgotten records, it drops every unit that the same matcher finds in any **surviving** record, of any role. The surviving set is all records minus the forgotten ones; the decisions are made inside `purge` before anything is deleted, as in M-fix-10.
- The DF filter and the function-word filter still apply after this one.
- It returns `{ hits, unitsSupported }`.

**`store/forget.ts`:** `ForgetResult.sweepUnitsSupported`, a number. The audit row keeps counts only.

**`control/cli.ts`:** the sweep line adds `(K units skipped: still in a surviving record)` when K > 0.

**Trade-off** (in the code comment and here):
- An uncited item that copies words also found in a surviving record is not queued. That record still holds those words and can be forgotten on its own; then the sweep catches the item.
- Honest consequence: if the user forgets one of two records that both name a thing, an uncited item copying it stays until the other record is forgotten too.

### The CLI line (real output, demo store)

The store holds: Mira's turn with the Mira item; a latte item that also copied "Zorblat"; the gift turn with the gift item. The gift turn is forgotten:

```
Forgotten.
  records: 1   items deleted: 1   queued for rewrite: 1   queued for you: 0
  snapshots dropped: 0   injections dropped: 0   feedback dropped: 0
  of the queued items, found by the forget-time sweep (verbatim copies without lineage): 1 (1 unit skipped: still in a surviving record)
    - it_e932ea2ad1c7  matched a 7-char word unit
  Note: only verbatim copies are found. Paraphrased content is not tracked; check with `valise inspect items --text <words>`.
  Note: copies kept by the host (for example Pi session files) are not touched; delete them in the host.
  residueMayRemain: false
```

- The skipped unit is `mira`; the queued item is the latte item (the unit `zorblat`).
- The Mira item is untouched.
- The gift item is deleted with its only record.

## Numbers

| Fixture | Before | After | How I know |
|---|---|---|---|
| 30-item store, forget `我今天心情很好` (M-fix-10 test) | **3/30** tombstoned (今天 ×2, 心情 ×1) | **0/30** | measured (test log `# fix10 generic forget`) |
| Run-4 replay, forget the gift turn + the assistant reply | Mira item queued | Mira item kept; only the Zorblat copy queued | measured (test fails before, passes after) |
| Health replay, a surviving record still holds 睡前 / 呼吸 | coffee item queued | coffee item kept | measured |
| Health control, no surviving record | queued | queued | measured |
| Auditor's 23 copies, 小雨/吉他 end-to-end | 23/23, 0 bytes | 23/23, 0 bytes | measured (fix10 unchanged and passing) |

## How it was verified (measured)

1. **Tests first** (`test/fix13.test.ts`, 4 tests). On the unchanged code, 3 failed, each for the run-4 reason:
   - `Mira untouched: actual '[pending rewrite]'`;
   - the coffee item `'[pending rewrite]'`;
   - the CLI line missing.

   The health control passed.
2. **Fixture correction while writing (stated).** `4-7-8` splits into single-digit tokens, which are not sweep units (digit tokens need ≥ 2 characters). The coffee item really matched on 睡前 and 呼吸. So the surviving record in the health test says `我朋友睡前也练4-7-8呼吸法`.
3. **One existing test changed, as approved.** In the fix10 DF-filter test, the records repeated the items' words (`周末计划${i}`), so the new filter would skip those units before the DF filter ran: the "dfMax = 1 turns DF off" half would show 0, not 8. The records now say `第${i}件事`, so the test still isolates the DF filter (units in 8 of 16 documents: filtered at 0.3, used at 1).
4. **Final run.**
   - `npm test` passes **543/543**;
   - `npm run typecheck` exits 0;
   - the e2e prints `E2E PASS`.

### Tests in `test/fix13.test.ts`

- **Mira/Zorblat replay:**
  - setup: Mira turn + Mira item; latte turn + an item copying Zorblat; gift turn + an assistant reply repeating Zorblat + the gift item;
  - forget the gift turn and the reply → gift item deleted; Mira gist intact and in `profilePicks`; the Zorblat copy is `[pending rewrite]` and the only sweep hit; `sweepUnitsSupported > 0`; 0 bytes of `Zorblat` on disk.
- **Health replay:** the coffee item is kept while a surviving record has the words; the control queues it.
- **CLI:** `…: 0 (N units skipped: still in a surviving record)`, with no unit text in that line.

## Docs

The orchestrator already added the 04 §4.6 sentence. No other conflict.

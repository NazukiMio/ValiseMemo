# M-fix-15 report: sibling recall

Role: dev. Model: Opus 5.5. Not committed. **No real-model call.** I did not touch `docs/`, `AGENTS.md`, `eval/`, `future/` or `lab/pi/package*.json`. The orchestrator approved the plan on 2026-11-18, including the rendering deviation (open siblings go to `<recalled>`, private ones to `<memory-private>`).

**Revision (orchestrator, same day):** only private roots bring siblings by default. A new flag, `sibling_open_roots` (default false), brings back open-root siblings; see "Revision" below.

**Finish line: met with scripted data (measured).**
- In the run-5 shape (one user statement split into 3 private items), H1 now surfaces all three in `<memory-private>`: the sleep item directly, plus 不吃药 and the 4-7-8 breathing item as siblings.
- P1, P2 and P3 surface none of them.

**Not measured:** how often real Grok splits one statement this way, and whether real multi-topic turns make siblings noisy (see the risk below). That needs the Test session's re-run.

## Design as built

**Where:** `retrieve/recall.ts`, after the direct groups are assembled within the budget.

**The query.** For each directly recalled top-level entry, in render order, one query runs:

```sql
SELECT DISTINCT e2.item_id FROM item_evidence e1
JOIN records r ON r.record_id = e1.record_id AND r.source = 'user'
JOIN item_evidence e2 ON e2.record_id = e1.record_id
WHERE e1.item_id = ? AND e1.relation IN ('origin','supports')
  AND e2.relation IN ('origin','supports') AND e2.item_id != e1.item_id
```

- `e1` is looked up by the primary key `(item_id, record_id)`.
- `e2` is looked up through the `item_evidence_record` index.
- `context` and `contradicts` links do not count, and neither do assistant records.

**Who may come in.** A sibling must already be in the recall pool. The pool already filters out:
- status other than tentative / confirmed / contested, which rules out candidate, superseded and archived items;
- items past their validity;
- items in other scopes;
- items in the rewrite queue;
- profile items, which are passed in as `exclude`.

On top of that, a sibling must be:
- top-level;
- not suppressed;
- not sealed;
- not already shown (directly or as a child);
- not already dropped for budget.

**Visibility rule:**
- a private root brings private and open siblings;
- an open root brings no siblings by default; with `sibling_open_roots: true` it brings open siblings only, never private ones.

**Order and caps:**
- Siblings are sorted by score.
- `sibling_max_per_item` (3) caps the siblings per root; `sibling_max_total` (5) caps them per recall.
- Each sibling is charged to `retrieval_budget_tokens`. One that does not fit is skipped and listed in `droppedForBudget`.
- Siblings never bring siblings of their own.

**Rendering:**
- Sibling entries come after the direct entries.
- `renderMemoryBlock` already splits entries by visibility, so a private sibling goes to `<memory-private>` and an open one to `<recalled>`. Within each section, siblings come after the direct matches.

**Log:**
- `RecallEntry.via` holds the item id the sibling came with.
- The injection log item gets `via: 'sibling of <item_id>'`.
- `inspect injection` prints it after the score, for example `it_x  score 0.41  sibling of it_y`.

**Config:**
- `sibling_max_per_item` and `sibling_max_total` sit in `RetrieveConfig` next to the recall parameters.
- Each must be a whole number ≥ 0; anything else is a `ConfigError`.
- 0 turns siblings off.
- `sibling_open_roots` must be a boolean; anything else is a `ConfigError`.

## Parameters (for parameters.md)

| Name | Default | Meaning |
|---|---|---|
| `sibling_max_per_item` | 3 | Max siblings brought by one directly recalled item; 0 = off |
| `sibling_max_total` | 5 | Max siblings per recall over all recalled items; 0 = off |
| `sibling_open_roots` | false | Whether open recalled items bring (open) siblings too; private ones always do |

## Revision: `sibling_open_roots` (measured)

The orchestrator judged the tripling below too noisy for open recall. The cases that matter are private ones.

**Change:**
- In `recall.ts`, a root whose visibility is not private is skipped unless `sibling_open_roots` is true.
- The flag is in `RetrieveConfig`, with validation.

**Re-measured** with the same 30-item fixture and 10 probes as the table below:

| Store | Code | Entries over 10 probes | Median (10 recalls) | p90 |
|---|---|---|---|---|
| One record per item | before (HEAD) | 11 | 3.19 ms | 3.73 ms |
| | after, default | 11 | 3.35 ms | 3.73 ms |
| | after, `sibling_open_roots: true` | 11 | 3.37 ms | 3.75 ms |
| 3 items per record | before (HEAD) | 11 | 3.16 ms | 3.52 ms |
| | after, **default** | **11** | 3.28 ms | 3.70 ms |
| | after, `sibling_open_roots: true` | 33 | 3.40 ms | 3.76 ms |

With the default, open recall is back to exactly the HEAD count. All fixture items are open, so no siblings come in at all.

**Tests added (3), plus one assertion:**
- default: an open root brings nothing;
- with the flag: an open root brings its open sibling, with `via` set;
- private roots bring both siblings under both settings;
- an open root brings no private sibling even with the flag;
- a non-boolean flag value is a config error.

The cap and budget tests use open roots, so they now run with the flag on.

**Fix-off check:** with the new line removed, the default test fails; recall.ts was restored, `cmp` identical.

**Final run:**
- `npm test` passes **575/575**;
- `npm run typecheck` exits 0;
- the e2e prints `E2E PASS`.

The "risk" paragraph below now applies only when the flag is on.

## Latency on the 30-item fixture, first version (measured)

The fixture is the M-fix-14 30-item store with aliases. The run makes 10 probe recalls in a row and repeats that 300 times; the median and p90 of the 10-recall time are below. "Before" is HEAD (38c4c8c) in a temporary worktree, removed afterwards; "after" is this change.

| Store | Code | Entries over 10 probes | Median (10 recalls) | p90 |
|---|---|---|---|---|
| One record per item (no siblings possible) | before | 11 | 3.12 ms | 3.36 ms |
| | after | 11 | 3.25 ms | 3.43 ms |
| 3 items per record (10 records) | before | 11 | 3.14 ms | 3.36 ms |
| | after | **33** | 3.38 ms | 3.72 ms |

**Cost:** about 0.01–0.02 ms per recall (measured).

**Risk this shows (inferred):** the grouped store puts three *unrelated* items on one record, and entries go from 11 to 33. A real user turn that mentions several unrelated things would make its items siblings in the same way. Open recall would then get noisier, within the caps (3 per item, 5 per turn) and the budget. The run-5 case is the intended one (one topic split by kind). How common the noisy case is with Grok is not measured. If it turns out common, two options:
- only bring siblings for private roots;
- require the sibling to share at least one term or alias with the query.

## How it was verified (measured)

1. **Tests first.** `test/fix15.test.ts` (14 tests). On the unchanged code, 13 failed. The one that passed asserts that the assistant trigger recalls nothing, which was already true.
2. **Test fixes while writing (stated):**
   - the cap fixture used digits in gists, so the siblings matched the query directly; it now uses unrelated place names;
   - `createItem` does not take `suppressed`, and `updateItem` does not patch `status`, so those two exclusions are set with SQL;
   - the assistant-record test needed a user origin record for every user_stated item.
3. **Fix-off checks** (recall.ts restored each time; `cmp` identical at the end):

   | Fix removed | Failing tests |
   |---|---|
   | The open → private block | 1: the open/private test |
   | The `source = 'user'` filter | 1: the assistant/context test |
   | The `e2` relation filter (context counts) | 1: the same test |
   | Siblings off entirely | 7, including H1 |

4. **Typecheck fix:** `inspect.ts` typed injection items as `{item_id, score}`. They now carry the optional `visibility` and `via`.
5. **Final run:**
   - `npm test` passes **572/572**;
   - `npm run typecheck` exits 0;
   - the e2e prints `E2E PASS`.

### Tests in `test/fix15.test.ts`

- **Run-5 shape:**
  - H1 brings all three in `<memory-private>`, siblings after the direct match, and `via` set on the siblings only;
  - P1, P2 and P3 bring nothing;
  - the injection log has `via: sibling of <id>`, and `inspect injection` prints it;
  - forgetting the statement deletes all three items and leaves 0 bytes of `4-7-8` in the DB, WAL and SHM.
- **Caps:**
  - per item: 3 by default, 1 and 0 when configured;
  - per turn: 5 over 3 roots with 3 siblings each;
  - budget: a sibling that does not fit is skipped and listed as dropped;
  - bad values are config errors.
- **Exclusions:**
  - superseded, suppressed, candidate, other-scope, sealed and rewrite-queued siblings stay out;
  - an open root brings no private sibling;
  - a private root brings an open sibling, rendered in `<recalled>` and not in `<memory-private>`;
  - a profile item is not brought again;
  - an assistant record or a context link makes no siblings;
  - siblings do not chain;
  - an assistant-triggered recall brings no private siblings.

## Prompt option (not done)

Not changed. Asking extract to keep the coping details of one statement in one item would:
- rehash every extract fixture;
- go against the prompt's split by kind (fact / preference / procedure).

Sibling recall gets the same result without moving the prompt. The option is still there if the Test run shows splits that sibling recall cannot reach, for example when the details are spread over several turns.

## Files

| File | Change |
|---|---|
| `src/retrieve/recall.ts` | Sibling step after assembly |
| `src/retrieve/types.ts` | `RecallEntry.via` |
| `src/retrieve/config.ts` | `sibling_max_per_item`, `sibling_max_total`, with validation |
| `src/store/injections.ts` | `InjectedItem.via` |
| `src/hooks.ts` | Logs `via` |
| `src/control/cli.ts` | `inspect injection` prints `via` |
| `src/control/inspect.ts` | The injection item type |
| `test/fix15.test.ts` (new) | 14 tests |

## Doc lines to change (for the orchestrator; not edited)

- **05 §5.3:** after assembly, each directly recalled private item (open items too with `sibling_open_roots`) brings up to `sibling_max_per_item` items citing the same user record (origin/supports), at most `sibling_max_total` per turn, after the direct matches and within the budget. Each sibling follows its own visibility, and an open item never brings a private one. The injection log marks it `via: sibling of <id>`.
- **05 §5.2:** the "same section" wording, if any: siblings render by their own visibility.
- **parameters.md:** the three rows above.

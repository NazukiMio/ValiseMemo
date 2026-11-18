# M-final-3: forget vs compile intersection (M-fix-7)

- Date: 2026-11-18, branch `mvp-1` at `a78111e`. Read-only. `npm test` 397/397, tsc exit 0 (measured).
- Probes: my scratchpad scripts with a scripted model whose replies I wrote. No real model was called.

**Verdict: hole.**
- The race guard itself holds: every forget that lands while compile awaits the model and touches what the run read aborts the run with nothing written.
- The hole is in lineage, not timing. When the model copies words from a record it does not cite, the forget cascade cannot find the item. This happens whether the forget comes during the run (after that candidate was already committed) or any time later.

## Per scope item

| # | Item | Result | Reproduction (measured) |
|---|---|---|---|
| 1 | Original F3 probes at each await point | **holds** | Extract, 1st merge, 2nd merge, profile: `ForgottenDuringCompile`, 0 byte hits, no table. The "rewrite" probe from M-final-2 now shows residue, but that comes from my fake model inventing the marker it never saw (the run had not read that record yet). The guard correctly let it through, so this is not a finding. No-op `expireRecords`, preview and prune no longer bump the generation (0 → 0). |
| 2 | Untracked intersections | **hole** | See H1. Every *read* is tracked: all rows past the watermark, pending staging records, recall's merge candidates, profile picks, rewrite targets and their records. Forgetting a record that is only in the extract prompt aborts the run before anything is written (forget at extract or merge: 0 hits). |
| 3 | Forget from another process; range; `expireRecords` | **holds** | Second connection `executeForget(records)` during extract → abort, 0 hits. Second connection `forget range` during merge → abort. `expireRecords` deleting rows the run read → abort, no new item. This is conservative: retention is not forgetting, but the run retries. |
| 4 | N7 skip path | **holds** | 3 refusals on one record → `compile_skip_records` with 1 record id; forgetting that record afterwards → 0 hits, no table; the audit row keeps only the (now dangling) id. Side note: a per-candidate merge reply that keeps failing makes the whole run fail and skips the *oldest* turn, not the failing one (measured: `我叫阿澄…` skipped while `我喜欢蓝色` was the failing candidate). Nothing was lost here because that turn's item was already committed, but a skip can drop a turn that was fine. Low. |
| 5 | Caps vs pending forget | **holds, with a delay** | Under a cap, compile returns `capped` before draining the rewrite queue. Measured: forgotten-record item stays `用户的狗叫旺财，三岁` (queued, not rewritten) until the user's next message lifts the cap. The forget cascade itself (deletes, snapshot drop, queueing) is not affected by the cap. Same class as the known "queued items keep text until rewritten". Low. |

## H1 (high): text copied from an uncited record survives forgetting

- **Where:** `src/compile/compile.ts` `applyCandidate` (evidence = only the records the model cites) and `src/store/forget.ts` `purge` (cascade follows `item_evidence` only).
- **Reproduction:** user records `密室在钟楼背后，只有我知道` (r1) and `我喜欢散步` (r2). The extract reply cites only `r2`, but its gist copies r1's words: `用户喜欢散步，常去密室在钟楼背后`.
  - **After commit:** `forgetRecords([r1])` → `records: 1, itemsDeleted: 0, queued: 0`. The item (evidence: r2 only) and the profile snapshot still contain `钟楼`, 2 byte hits on disk.
  - **During the run:** the same candidate commits during the run; a forget of r1 while the profile call is awaited aborts the profile, but the already-committed item keeps `钟楼` (2 hits). `forget range` covering only r1's timestamp: same result.
- **Why it matters:** this breaks "forget deletes completely" in the MVP finish line. A real cheap model summarising a multi-line slice will often pull context from neighbouring lines it does not list as evidence. The prompt asks for "origin first", not "every line you used".
- **Direction:** make lineage cover what the model saw.
  - (a) At write time, add every record in the extract request whose content keys overlap the gist/detail/condition (`sharesContent` already exists) as `supports` evidence. Then forget's cascade reaches the item and queues it for rewrite.
  - (b) Cheaper: record the extract request's full record-id set on each item created in that run (a run-lineage table). Forgetting any of them queues the item for rewrite. This over-queues but cannot miss.
  - Either way, add a test with a gist that copies an uncited line.

## Other notes (low)

- A profile reply that keeps failing (e.g. over budget) does not skip turns, which is correct: the range start moves each run. But the profile then never gets rebuilt while the error repeats, and the flag stays dirty. Measured: 4 runs, 4 `SchemaError`, all items created, no snapshot.

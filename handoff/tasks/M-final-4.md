# M-final-4: re-check of M-fix-8 and M-fix-9 (lineage, tombstones, link precision)

Role: audit. Write findings to `reviews/M-final-4.md` (short). Do not fix, do not commit. Opus, medium. Branch `mvp-1`, all fixes committed.

## Scope

1. Your H1 reproduction and its variants after M-fix-8/9: forget the uncited record after commit, forget during a run after the candidate committed, forget by range, from a second process. Required: 0 byte hits in DB/WAL/SHM and in every table **before any compile**.
2. Tombstones: queued items (forget and forget_locked) carry `[pending rewrite]` and nothing else of the old text, in the item row, FTS tables, snapshots, injections, audit rows (before/after), `inspect` output, export files. Are they excluded from recall, standing items, profile picks, handoff/directive rendering? Does the compile rewrite restore from remaining evidence only, and does a failed rewrite leave the tombstone safe?
3. Link precision vs misses: try copies your own way (names, numbers, short ASCII words, mixed Chinese/English, a quote inside a longer paraphrase, punctuation-split copies, full-width characters, case changes); report how many real copies escape and how many unrelated records get linked. A missed copy is the severe case.
4. Side effects: does `context` evidence leak into `evidence_count`, status rules, F4 checks, `inspect item` evidence listing, or the profile? Migration v3 on a populated store; does forgetting a record that is only context evidence delete or queue correctly (deleted if nothing real remains)?
5. The pinned limitation (paraphrase of an uncited record is not tracked): is the user-visible side honest, i.e. does `inspect` let a user find such text?

## Finish line

Per scope item: holds / hole with a reproduction. End with a plain verdict on the MVP line "forget this deletes completely", including the stated limitation.

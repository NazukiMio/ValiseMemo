# M-final-3: targeted re-check of M-fix-7 (forget vs compile intersection)

Role: audit. Write findings to `reviews/M-final-3.md` (short). Do not fix, do not commit. Opus, medium.

## Why

M-fix-7 changed the F3 protection from "any forget aborts a running compile" to "abort only if the deletion intersects what the run read" (DB-level checks) and bumps `forget_generation` only on real deletions. That is the privacy-critical piece of compile; a hole here means forgotten text lands in a new item or snapshot.

## Scope

1. Re-run your F3 probes (forget at each await point: rewrite, extract, each merge, profile) and confirm 0 byte hits in DB/WAL/SHM and no table, with the new logic.
2. Hunt for intersections the run reads but M-fix-7 does not track: items fetched by recall for merge, profile picks, rewrite targets, the evidence of an item a candidate merges into, records cited by a candidate, and **text of records that is only inside the extract prompt** (a forgotten record the run read but did not cite, whose words end up in a gist). The last one is the likely hole: a forgotten record that no candidate cites but whose content the model copied into another candidate's gist.
3. Forget by range and by item from another process (CLI) during a run; `expireRecords` deleting rows that the run read.
4. N7 skip path: does skipping a turn after 3 content errors ever drop data the user wanted kept, or keep a skipped record's text anywhere (audit rows hold ids only)? Does a skipped, later-forgotten record leave residue?
5. Abort cap (5 per `from`): after the cap, is a forgotten-then-recreated situation handled, and can a capped state hide a pending forget?

## Finish line

Per scope item: holds / hole with a reproduction you ran. Keep it short.

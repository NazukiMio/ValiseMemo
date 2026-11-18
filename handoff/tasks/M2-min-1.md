# M2-min-1: minimal compile (extract, merge, profile rewrite)

Role: dev. Report to `handoff/reports/M2-min-1.md`. Commit only as STATUS.md authorizes (branch commits).
Suggested: Opus, medium. Plan first; the orchestrator may approve the plan on the user's behalf if it meets the finish line below.
Depends on: M1-3 accepted. Code in `packages/core/src/compile/` and `packages/prompts/`.

## Goal

Turn raw records into items so a later session can recall them. This is the smallest slice of docs/05 §5.4 that makes the MVP remember; everything else in M2 stays out.

## Read first

`docs/05_lifecycle.md` §5.4 (steps 1–6), §5.5; `docs/04_data_model.md` §4.4–4.6; `docs/08_roadmap.md` §8.3 (schema-validated model output, recorded replies for tests, cheap model for extraction); `docs/appendix/parameters.md`.

## Scope (in)

1. Rule filter (§5.4 step 1): drop chitchat, repeats, tool noise; let directives, corrections and repeated patterns through. Rules, no model.
2. Extraction: model call that returns strict JSON validated by a schema (partition, kind, gist ≤ 120 chars, optional detail/condition, evidence record ids). Prompt lives in `packages/prompts/extract.*` in English, with a fixed example set next to it. User content can be Chinese or English; the prompt must say to keep gists in the user's language.
3. Merge: for each candidate, retrieve similar items (use M1-2's retrieval) and classify the relation with the model: duplicate / supplement / time update / exception / unsure / unrelated. Apply the §5.4 table with the store's functions (`createItem`, `supersede`, evidence updates). `unsure` → `contested`. Initial status per §5.4 step 4 including the negative-judgment two-evidence rule and "assistant claims about its own actions need tool evidence".
4. Profile rewrite (step 5): one model call that writes the `<memory-profile>` paragraphs within the budget from items with importance ≥ 3 plus a few others; store as a `profile_snapshots` row; `session_start` reads the newest snapshot. Locked `self` items go first.
5. Triggers: compile on logical-session end and every `compile_every_turns` user messages. Idempotent: a tick range is compiled once; re-running changes nothing. Write audit rows.
6. Model access behind one interface (`complete(prompt, schema) -> json`) with two implementations: a recorded-reply replayer for tests, and a real provider chosen by config. Recording mode saves replies keyed by a hash of the request. No API keys in the repo; read them from the environment.

6b. **Compile on rollover** (found in M1-3 planning): when a logical session is closed by `rollover`, compile it before the new session's first injection, so its uncompiled staging directives become items (handoff cards stay out of scope). Without this, a directive vanishes from `<directives>` after a rollover.
7. **Drain the rewrite queue** (audit N12): for each queued item (`forget`, not `forget_locked`), rewrite gist/detail without the forgotten content (model call, recorded for tests), then scrub that item's old `update` audit rows of the old text and remove it from the queue. `forget_locked` items stay queued for the user (control plane shows them).

## Out of scope

Handoff cards, commitments, periodic rules, persona layers, maintenance/archival, daily compile, pre_compact. Do not read `eval/datasets/` or `future/`.

## Finish line

- Synthetic multi-turn fixture (invented, Chinese + English): after compile, expected items exist with the right kind/status; a repeated statement merges (evidence +1); a changed fact supersedes the old one; a stated exception becomes a child; a negative judgment from one message stays tentative; an assistant claim without a tool record stays tentative.
- A new logical session's first injection contains the profile and recalled items from that fixture.
- After forgetting one record that backs a multi-evidence item, then compiling, a byte search of DB/WAL finds the forgotten text nowhere (including old audit rows).
- A directive given before a rollover appears as a recalled item (or in the profile) in the new session's first injection.
- Running compile twice on the same range creates no new rows.
- All model-dependent tests run from recorded replies, offline. `npm test` and `npm run typecheck` pass; paste real output.
- Report says which behaviors were measured against recorded replies only (not a real model).

# M-priv-1: privacy presets and visibility tiers (replaces the all-or-nothing `sensitive` flag)

Role: dev. Report to `handoff/reports/M-priv-1.md`. Do not commit. Suggested: Opus, medium. Plan first, wait for approval.
Depends on: M-fix-12 accepted. Design is settled and written in `docs/06_privacy_security.md` §6.2 ("隐私预设与可见层"), `docs/04_data_model.md` §4.4, `docs/05_lifecycle.md` §5.10 table, `docs/appendix/parameters.md` (privacy section), `docs/08_roadmap.md` §8.4 (2026-11-18 entry). Read them first. The user's requirement: privacy must never make the tool forget ordinary things; a user running fully offline with a local model must get an open, fully working tool.

## Why (measured)

Real Grok smoke, 3 runs: "my sister Mira lives in Hobart and works at a marine institute" was flagged `sensitive` ("other people's private matters"), became `candidate` (never recalled), and the question "where does Mira live" failed 3 of 3 times. The consent flow that should release such items does not exist.

## Scope

1. **Schema:** items get `visibility` (`open | private | sealed`) replacing the item-level `sensitivity` column. `records.sensitivity` stays as is unless you find it unused (then say so). Decide the migration quickly (there are no production DBs; a version bump and rebuild of throwaway DBs is acceptable, but tell me what happens to an existing file such as `~/.valisememo/pi-lab.db`). `sealed` exists in the type and the CHECK, but nothing is built for it: it is treated as "never injected, never in profile" and has no entry point yet.
2. **Config:** `privacy_mode` (`local | balanced | strict`, default `balanced`), `model_location` (`local | cloud`, default `cloud`, explicit, never inferred), per-category `privacy.<category>` (`open | private | sealed | ask`) for health, money, intimacy, trauma, others. Presets as in 06 §6.2: `local` all open; `balanced` health/money/intimacy/trauma private, others open; `strict` those categories `ask` (candidate until approved) and sensitive records compile only with a local model. Where config lives follows the existing config mechanism; say where.
3. **Compile:** the extract schema carries a category (or null) instead of a bare `sensitive` boolean (keep the change small; an optional `category` field plus the old boolean mapped for backward compatibility is fine if it simplifies fixtures). The compiler assigns visibility from category + mode; `ask` makes a `candidate`; nothing else becomes `candidate` because of sensitivity. The compiler can only raise visibility; lowering stays user-only (the N6 rule in `store/items.ts`, adapt it to the new column).
4. **Narrow the detector** in `packages/prompts/extract.md`: the category list as in 06 §6.2, with explicit NOT-sensitive examples (a person's city, job, kinship, a roommate's chore rota). Plus a small deterministic guard if you think one is warranted; if you add one, it ships with paired keep/flag tests on real Chinese and English sentences (like redaction). Do not add safeguards for weak models.
5. **Retrieval and rendering:** profile includes `open` items only (both the model rewrite filter and the deterministic filter in `hooks.ts`/`compile.ts`). `private` items are recalled only when the topic matches (use the existing relevance threshold; say how you decided "topic match") and render in a separate `<memory-private>` section of the per-turn block; they never enter the profile, and the capsule/standing-directive code paths exclude them. The static instructions (`STATIC_INSTRUCTIONS`) explain the section in one or two lines. The injection log records which private items were rendered.
6. **Forgetting:** every tier is covered by forget, the sweep and the byte check; add a test with a `private` item.

## Tests

Preset x category matrix (each cell: resulting visibility/status); Mira-type sentence stays `open` under all presets; a health-type invented sentence is `private` under `balanced`, `open` under `local`, `candidate` under `strict`; private item absent from the profile and from a non-matching turn, present on a matching turn in `<memory-private>`; lowering visibility by the compiler is rejected, by the user allowed; forget byte residue 0 for a private item; existing tests updated, not deleted. `npm test`, `npm run typecheck`, e2e pass. No real-model call (the Test session re-runs the smoke afterwards).

## Not in this task

CLI commands `tier`, `approve`, `privacy` (that is M-priv-2), `sealed` entry points, handoff cards. Do not edit `docs/`; flag conflicts in the report. Fixtures: regenerate the hand-written replies through the existing mechanism if the prompt/schema change moves hashes, and say how.

## Report

Changes (files), verification (commands and counts), the migration story, how "topic match" is decided, and the exact launch for the Test session including the new settings.

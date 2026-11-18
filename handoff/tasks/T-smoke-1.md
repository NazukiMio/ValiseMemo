# T-smoke-1: real-model smoke protocol and run

Role: test. Report to `handoff/reports/T-smoke-1.md`. Do not commit. Suggested: Sonnet, medium.
Plan first (a few lines) and wait for approval before running anything that calls a model.

## Who you are

You are the Test session. You run things and measure; you do not fix. You may create files only under `eval/smoke/` and `handoff/reports/`. You never edit `packages/`, `adapters/`, `docs/`, `lab/` code, or existing tests. If something is broken, record it in the report with the exact command and output; Dev will fix it.

## Part 1 (now, no model calls): write the protocol

Create `eval/smoke/`:
- `script.md`: an invented persona and about 8 user turns across 2 sessions, plus a third fresh session with 3 probe questions. The content must be invented (Chinese and English mixed, like a daily assistant chat). Include: one stable preference, one correction of an earlier statement, one factual item (a place, a person's relation), one rotation rule (like a shift that alternates by week), and one thing the user later asks to forget. Never use or paraphrase anything from `eval/datasets/`.
- `expected.md`: for each invented fact, what a correct memory looks like (kind, key words), what counts as wrong (for example a stale fact kept after the correction), and what must be absent after forgetting (a distinctive string to search for in the DB bytes).
- `run.md`: exact commands to run the script in the Pi lab with a throwaway DB (`VALISE_DB=/tmp/...` style path, outside `~/.valisememo/pi-lab.db`), how to start the second and third sessions, and how to read results with `node --experimental-sqlite --no-warnings packages/core/src/control/valise.ts --db <path> inspect injections|items|profile|queue`.

## Part 2 (after I say "go", needs M-pi-1 accepted): run it

Run the protocol once with the user's Grok login through Pi (`lab/pi/run.sh --model xai/grok-4.7`). Budget: stop after 15 model calls in total (chat turns plus compile calls) or at the first quota or auth error. Report measured numbers only:
- calls made; tokens if Pi shows them; wall time
- items created, by kind; for each invented fact: landed correctly / wrongly / missing
- whether the fresh session's first injection contained the right items (quote only invented text)
- after the forget step: bytes of the distinctive string left in the DB file and its `-wal`/`-shm` files
- every problem you hit, with command and output
Label each result measured / inferred / guessed.

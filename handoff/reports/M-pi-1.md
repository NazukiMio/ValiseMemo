# M-pi-1 report: Pi adapter wired end to end, compile through Pi's model

Role: dev. Model: Opus 5.5, medium. Not committed. I made **no real-model call** (per the updated sheet). I did not touch `docs/`, `AGENTS.md`, `eval/`, `future/` or `lab/pi/package*.json` (the user's `pi-free` edits). The orchestrator approved the plan on 2026-11-18.

**Finish line: met with the stub model in real Pi 1.5.2 (measured).**
- What the user says in one Pi session is compiled through `ctx.modelRegistry` into items.
- The next Pi session's frozen profile holds them.
- A rollover inside a Pi turn compiles the closed session, and the new profile reaches that same request.
- The real-model run is the Test session's (T-smoke-1); launch instructions are below.

## Summary

| Item | State | How I know |
|---|---|---|
| 1 Adapter keeps the hook layout | done | measured: e2e |
| 2 `startSession` / `turn()`, rollover inside a turn | done | measured: e2e + core tests |
| 3 Model bridge over `ctx.modelRegistry.complete` | done | measured: 8 fake-registry tests + e2e through Pi's real registry |
| 4 Compile at `session_shutdown` | done, **ctx is usable at shutdown** | measured: e2e (orchestrator request a) |
| 5 No recording or dumps | unchanged | `RecordingRefused` untouched; the bridge writes nothing |
| 6 `lab/pi/e2e/` | extended | measured |

## What changed

| File | Change |
|---|---|
| `adapters/pi/model.ts` (new) | `PiModelClient`, `HostModelError`, `parseJsonReply`; structural types only, no Pi import |
| `adapters/pi/index.ts` | Hooks rewired; header comment states the layout and env vars; the DRAFT note is removed |
| `packages/core/src/hooks.ts` | `TurnResult.profile`, profile handling on rollover, `startSession` catch-up, new `endSession()` |
| `packages/core/tsconfig.json` | `include` adds `../../adapters/pi/model.ts`, so the bridge is typechecked |
| `packages/core/test/pi-m1.test.ts` (new) | 12 tests |
| `lab/pi/e2e/e2e.mjs` | Draft, still untracked; extended (below) |

### The bridge (`adapters/pi/model.ts`)

- **Calls:** `ctx.modelRegistry.complete(model, { systemPrompt, messages: [user text] }, { signal })`.
  - The `main` tier uses `ctx.model`.
  - The `cheap` tier uses `VALISE_CHEAP_MODEL` (`provider/id` via `modelRegistry.find`), else `ctx.model`.
  - Pi resolves auth. Our code reads no key, token or auth file.
- **Errors:**
  - These raise `HostModelError`, a subclass of `ModelHttpError`, so compile treats them as transport errors (pause, never skip a turn): `stopReason` `error` / `aborted`, a thrown registry error, no ctx, no model, an unknown cheap model, a timeout, and `close()`.
  - The provider's `errorMessage` is **not** copied into the error, since it can quote the request. Only the stop reason is kept.
  - Text that is empty or not JSON raises `ModelReplyError` (a content error). A ```` ```json ```` fence is tolerated, and thinking parts are ignored.
- **ctx:** the client reads the latest ctx through a getter. The adapter updates it on every event, so a background compile never uses a ctx from an earlier event.
- **Timeouts:** each call has `AbortSignal.timeout(VALISE_COMPILE_TIMEOUT_MS)`, combined with a shutdown abort.

### The adapter (`adapters/pi/index.ts`)

| Hook | What it does |
|---|---|
| `session_start` | `startSession(db, {hostSessionId}, {compiler})`: closes and compiles the previous logical session, then freezes the profile |
| `before_agent_start` | `turn()`, then sets the `memory-guide` / `memory-profile` sections. On a rollover it takes the new `session_id`, handles and frozen profile (`r.profile`), and the profile section changes **on that same request**. A background compile promise is kept |
| `context` | Appends the per-turn block (unchanged) |
| `agent_end` | `postTurn` (unchanged) |
| `session_shutdown` | Waits for the background compile, then `endSession()`, bounded by `VALISE_SHUTDOWN_COMPILE_MS`. On timeout it aborts the model call and waits ≤ 2 s more for the compile to unwind (audited as a compile error). Then it closes the DB |

### Core (`packages/core/src/hooks.ts`)

- **`TurnResult.profile`:** after a rollover, `turn()` reads the latest snapshot (after its compile) and returns `{profile, snapshot_id, profileItemIds}`. The rollover turn's injection is logged against the new snapshot.
- **Recall on the rollover turn:** it excludes only items that are in **both** the old and the new profile. Whichever profile the host shows on that turn, no item goes missing. At worst an item appears in both the profile and the block for one turn.
  - My first version excluded the new profile's items. That broke 2 existing tests (M2 fixture, F2 standing directive): a host that shows the new profile only from the next turn would have lost the item for one turn. The intersection fixes that, and the tests pass unchanged.
- **`startSession`:** also compiles when a closed session still has uncompiled records. Without this, a failed shutdown compile left yesterday uncompiled until a `turn()` caught up, and the new session froze a stale profile. Found by my endSession test, which failed before this change.
- **`endSession(db, {now}, {compiler})`:** waits for an in-flight compile, closes the open logical sessions (`host_new`), and compiles. It never rejects.

## How it was verified

1. **Tests first (measured).**
   - Before the change, `pi-m1.test.ts` did not load (`endSession` was not exported).
   - After the first implementation, 1 test failed: "without a reachable model … the next startSession compiles". That showed the catch-up gap fixed above.
2. **Fix-off (measured; file restored, `cmp` identical).** Not passing the new snapshot into `preTurn` makes the rollover test fail (the injection is logged against the wrong snapshot).
3. **Final run from the repo root (measured).**
   - `npm test` passes **466/466**, exit 0;
   - `npm run typecheck` exits 0, now including `adapters/pi/model.ts`;
   - `node --no-warnings lab/pi/e2e/e2e.mjs` prints `E2E PASS` (run twice).

### Tests in `test/pi-m1.test.ts`

- **Bridge, with a fake registry:**
  - success, with the system and user text passed through;
  - fence and thinking parts tolerated;
  - cheap model from options, and an unknown cheap model as a transport error;
  - a quota error (`stopReason: 'error'`) is transport, and its message does not leak the provider's text;
  - a thrown registry error is transport;
  - malformed or empty text is a content error;
  - timeout, `close()` mid-call, calls after close, and no ctx;
  - through `compile`: 5 attempts against a quota error → a `compile_error` row, watermark still 0, no `compile_skip_records`, ≤ 3 model calls (the pause works).
- **Rollover inside `turn()`:** the new session id, `profile` set with the compiled item, the injection logged against the new snapshot, and the item still in the block (never missing).
- **`endSession`:**
  - it compiles, and the next `startSession` makes no model call and its profile holds the item;
  - with no reachable model it still closes the session, and the next `startSession` compiles;
  - with nothing open, it returns null.

### The e2e (real Pi 1.5.2, local stub provider, no network)

- **The stub** now also answers compile requests: it recognises the first line of each prompt and returns valid JSON. So compile runs through Pi's real `ctx.modelRegistry.complete`.
- **Four Pi processes:**
  1. `--print` with the password line + 爬山;
  2. `--continue` `周末推荐去哪`;
  3. `--continue` with **two prompts in one process**: `记住我养了一只猫叫年糕`, then `换个话题，周末去哪` (a rollover inside a turn);
  4. `--continue` `我的猫叫什么`.
- **Measured output:**
  - `compile calls per run: run1=extract+profile, run2=extract, run3=extract+merge+profile+extract, run4=extract`;
  - 2 items (`用户喜欢爬山`, `用户养了一只猫叫年糕`), 0 `compile_error` rows;
  - logical sessions `host_new, host_new, user_new, host_new, host_new`, all compiled;
  - run 2's system prompt holds the compiled profile (`用户喜欢爬山`);
  - run 3, turn 1 profile without 年糕 and turn 2 profile with it (`false,true`), and the rollover injection uses the new snapshot;
  - 1 `<memory now>` block per chat request, last message, 5/5; no tools; no coding framing;
  - the password is redacted in records, and is **in no compile request**. Pi itself sends the user's own message to the chat model; that is not ours to filter.

## Orchestrator request (a): is the ctx usable at `session_shutdown`?

**Yes in Pi 1.5.2, measured with the stub.**
- Run 1's `extract` and `profile` requests reach the stub during run 1, before run 2 starts. `--print` fires `session_shutdown` on exit, `ctx.model` and `ctx.modelRegistry.complete` still work there, and the process waits for our handler.
- Every run ends with its own shutdown compile (the `runN=` list above).
- Run 2's `session_start` makes **no** compile call, because nothing was left to compile.

**If it ever fails (no model, quota, timeout):**
- The session is still closed and the failure is audited.
- The next `startSession` compiles it (tested in core: "without a reachable model …").

**Not measured in real Pi:**
- the timeout path (a stub that hangs at shutdown); it is covered only by the bridge tests;
- interactive-mode quit (Ctrl+C / Ctrl+D). The docs say exit covers these, but I only drove `--print`.

## Launch (for the Test session, T-smoke-1)

Run from the repo root. Pi is already installed in `lab/pi`; if not, run `(cd lab/pi && npm ci)`. Use a throwaway DB, never `~/.valisememo/pi-lab.db`:

```bash
VALISE_DB=/tmp/valise-smoke/memory.db VALISE_PI_SESSIONS=/tmp/valise-smoke/sessions VALISE_TZ=Europe/Madrid lab/pi/run.sh --model xai/grok-4.7
```

- `run.sh` does not set `PI_CODING_AGENT_DIR`, so Pi uses the user's normal agent dir and Grok login. Our code reads no credentials.
- **First session:** the line above.
- **Second session in the same Pi conversation:** quit, then add `--continue`.
- **A new Pi conversation:** quit and run the line again without `--continue`.
- Each quit compiles (bounded). Each start compiles anything left over.
- **Inspect results:**

```bash
node --experimental-sqlite --no-warnings packages/core/src/control/valise.ts --db /tmp/valise-smoke/memory.db inspect items
```

  Also `inspect injections`, `inspect profile` and `inspect queue`. Inside Pi, use `/memory last` or `/memory turn <n>`.
- **Counting model calls for the 15-call budget:**
  - every chat turn is 1 call;
  - every compile is ≥ 2 calls: extract, plus one merge per candidate when similar items exist, plus a profile call when items changed;
  - compiles run at each quit, at each start with leftovers, at an in-turn rollover, and in the background once `compile_every_turns` (20) user turns are uncompiled.
  - Inferred: with 2–3 sessions of ~4 turns, expect roughly 4 + 3 calls per session.
  - To count exactly afterwards: `compile_error` rows in `inspect`. The audit has no call counter; Pi's own usage display shows chat turns only.

### Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `VALISE_DB` | `~/.valisememo/pi-lab.db` | Memory database (use a throwaway path for the smoke run) |
| `VALISE_PI_SESSIONS` | `~/.valisememo/pi-sessions` | Pi session files (run.sh) |
| `VALISE_TZ` | system zone | Time zone for `<memory now>` and compile |
| `VALISE_CHEAP_MODEL` | unset = Pi's active model | `provider/id` for extract / merge / rewrite; the profile always uses the active model |
| `VALISE_COMPILE_TIMEOUT_MS` | `60000` | Per compile model call |
| `VALISE_SHUTDOWN_COMPILE_MS` | `20000` | Total wait for the compile at quit (then abort, plus ≤ 2 s to unwind) |

## Docs: contradictions and gaps (docs not edited)

- **03 §3.5 says the frozen profile goes into the system prompt at `before_agent_start`.** It does, but after an in-turn rollover the `memory-profile` section changes mid Pi conversation, which breaks the prompt cache once at that point. That follows from the logical-session design; 05 §5.11 could say so.
- **03 §3.5 names `input` for host text and `session_before_compact` for compaction.** Neither is wired: host text is classified inside `turn()` (`classifyIncoming`), and compaction is Pi's default. Not in this sheet.
- **`/memory` shows the current logical session only.** After a rollover, earlier turns of the same Pi conversation are not listed (`inspect injections` has them all).
- No contradictions from a real model yet: that is the smoke run's job.

## Notes

- The **e2e stays in `lab/pi/e2e/` (untracked draft)**. It now needs about 1 s per Pi process on this machine.
- `lab/pi/package*.json` show the user's `pi-free` edits; untouched.

## What is left

- The real-model smoke (Test session).
- Then 05 / 03 wording, if the orchestrator agrees with the notes above.

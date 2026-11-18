# M-pi-2 report: real-model compile is diagnosable and patient

Role: dev. Model: Opus 5.5, medium. Not committed. **No real-model call.** I did not touch `docs/`, `AGENTS.md`, `eval/` or `lab/pi/package*.json`. The orchestrator approved the plan on 2026-11-18.

## Summary

| Item | State | How I know |
|---|---|---|
| 1 Reason codes, never provider text | done | measured: per-path tests, plus a byte check for an invented secret |
| 2 One `compile_call` row per model call, `inspect compile-calls` | done | measured: unit tests, and in real Pi the e2e rows = the requests the stub saw (8 = 8) |
| 3 Defaults 180 s per call, 240 s at shutdown | done | measured: test of the constants. The Grok latency itself is **not measured**; the call log will show it |
| 4 `RetryCapReached` | by design (a pause); the marker is now `compile_paused` | measured: the smoke sequence replayed in a test |

## What changed

| File | Change |
|---|---|
| `packages/core/src/compile/model.ts` | `HOST_ERROR_REASONS`, `knownReason()` (unknown → `other`), and `callUsage`, a per-request token side channel (numbers only) |
| `packages/core/src/compile/compile.ts` | `ask()` around all 4 model call sites; `recordCompileError` stores `reason`; both cap markers moved to `compile_paused` |
| `packages/core/src/control/cli.ts` | `inspect compile-calls [--limit N]` and its usage line |
| `adapters/pi/model.ts` | `HostModelError(reason)`, reason codes, token usage, `DEFAULT_COMPILE_TIMEOUT_MS = 180000`, `DEFAULT_SHUTDOWN_COMPILE_MS = 240000`, a `timeoutMs` getter |
| `adapters/pi/index.ts` | Uses the new defaults; the header comment is updated |
| `packages/core/test/pi-m2.test.ts` (new) | 10 tests |
| `test/fix6`, `test/fix7`, `test/pi-m1` | Updated for `compile_paused` and the new reason texts (see below) |
| `lab/pi/e2e/e2e.mjs` (draft) | Asserts that `compile_call` rows = the stub's compile requests |

### 1. Reason codes

- **Vocabulary:**
  - `no_context`, `no_model`, `cheap_model_missing`;
  - `timeout`, `aborted_by_shutdown`;
  - `stop_reason_error`, `stop_reason_aborted`;
  - `stop_reason_length` (new: the model ran out of output tokens, which a reasoning model can do while thinking, so the JSON is cut off);
  - `thrown`.
- **Timeout vs shutdown:** the bridge checks which signal fired. A provider reply with `stopReason: aborted` after our own signal fired is reported as `timeout` / `aborted_by_shutdown`, not as a provider abort.
- **No free text:** `errorMessage` is never read. `recordCompileError` stores `reason` only through `knownReason`, so any other string becomes `other`.
- **Status codes:** Pi 1.5.2's `AssistantMessage` has **no numeric status field** (only `errorMessage`, which is free text), so Pi errors carry no status. `OpenAICompatibleClient` keeps its HTTP status (`status > 0` only).

### 2. Call log

**Where:** `ask()` wraps the extract, merge, profile and rewrite (drain) calls in core, so it covers any `ModelClient`, not only Pi.

**What each call writes:** one `audit_log` row, `action = 'compile_call'`, with:
- `task`, `tier`, `ms`, `outcome`;
- `tokens_in`, `tokens_out`, `tokens_reasoning` when the client reports them (the Pi bridge reads `msg.usage`).

**Outcomes:** `ok`, `schema` (the reply parsed but failed validation), `bad_json`, a reason code, `http_<status>`, or `other`.

**`valise inspect compile-calls`** prints one line per call (time, task, tier, ms, outcome, tokens), then:
- `total calls`, total ms and total tokens;
- `by task`;
- `by outcome`.

**Not checked:** whether Pi's usage numbers come through the stub in the e2e. Only the unit test with a fake `usage` covers token logging.

### 3. Patience

- **Defaults:** 180 s per call (`VALISE_COMPILE_TIMEOUT_MS`) and 240 s at shutdown (`VALISE_SHUTDOWN_COMPILE_MS`). Both are still overridable.
- **Inferred cause of the smoke failures (not measured):** with the old defaults, the shutdown budget (20 s) was **shorter than one call's timeout (60 s)**, so any call slower than 20 s at quit was aborted by the shutdown cap. That matches both shutdown failures. Session 2's 3 failures in about 3 minutes look like 3 × 60 s timeouts.
- On the re-run, the call log's `outcome` (`timeout` vs `aborted_by_shutdown` vs `stop_reason_error`) and `ms` will confirm or refute this.

### 4. `RetryCapReached` explained (from the code, `compileRange`)

**The counting rule.** `compile_failures` counts transport failures on the same range start (`from`) while the interaction tick has not moved:
- a failure at an unchanged tick adds 1;
- a failure after the tick moved resets the count to 1.

**What happens at 3:** compile writes one marker and then makes no model calls at that tick. It never skips records; skipping is only for content errors.

**The smoke run, in order:**
1. Session 1 quits: shutdown compile → failure 1 (tick 4).
2. Session 2 starts: catch-up compile → failure 2 (tick 4).
3. Turn 5: `turn()`'s catch-up runs **before** turn 5's record is written, so the tick is still 4 → failure 3 → marker, pause.
4. Turn 5's record moves the tick, so later compiles run again; one succeeded at ts …155.

So it is a pause by design, and nothing was dropped. The marker used to be a second `compile_error` row (same timestamp as the 3rd failure): the smoke's **5 `compile_error` rows were 4 failed calls + 1 marker** (inferred from the code; consistent with the timestamps). Now:
- the marker is `action = 'compile_paused'`;
- `compile_error` rows = failed compile runs that the hooks recorded;
- `compile_call` rows = model calls.

`AbortCapReached` (the forget-abort cap) is the same kind of pause marker and moved too.

## Who reads `compile_error` (the orchestrator's request)

Searched in `packages/`, `adapters/`, `lab/pi/e2e/`, `eval/scenarios/`.

**No CLI view reads `compile_error`.** `inspect` shows audit rows only per item (`auditFor(item_id)`), and compile rows have target `compile`.

The readers are tests and the e2e:

| Reader | Reads | After the rename |
|---|---|---|
| `test/fix6.test.ts:66` | the `RetryCapReached` marker | now reads `compile_paused`; passes |
| `test/fix7.test.ts:122` | the `AbortCapReached` marker | now reads `compile_paused`; passes |
| `test/compile-m2.test.ts:238, 257` | real failures (`ModelHttpError`, `SchemaError`) | unchanged; passes |
| `test/pi-m1.test.ts:95` | counted `compile_error ≥ 1` after direct `compile()` calls | **was passing only because of the marker**; see below |
| `lab/pi/e2e/e2e.mjs` | asserts 0 `compile_error` rows | unchanged; passes |

**The pi-m1 test.** `compile()` itself never writes `compile_error`; the hooks' `safeCompile` does. The test's only `compile_error` row was the cap marker. It now asserts the right things: one `compile_call` row with `stop_reason_error` per call, and one `compile_paused` row.

## How it was verified

1. **Tests first (measured).** Before the change, `pi-m2.test.ts` did not load (the new exports did not exist).
2. **After implementing (measured).** 6 tests failed, all expected:
   - fix6 and fix7: the markers were renamed;
   - pi-m1: two text assertions on the old messages, plus the quota test above;
   - pi-m2: two of my own test errors, corrected and stated here:
     - the reason test read `compile_error` after direct `compile()` calls; it now records the way `safeCompile` does;
     - the cap test checked "paused at the same tick" after a `turn()` whose own record had moved the tick. It now does the third failure as a catch-up at the same tick, as in the smoke run, then checks `capped: true` and 0 calls, then a user turn resumes.
3. **Fix-off checks (measured; file restored, `cmp` identical each time).**
   - Cap marker written as `compile_error` again → 3 tests fail (fix6 cap, pi-m1 quota, pi-m2 cap sequence).
   - Call-log action renamed → 7 tests fail (all call-log tests, the pi-m1 quota test and the cap sequence).
   - My first attempt at this check put a `return` inside `finally`. That swallows errors and hung the suite; I stopped it and restored the file at once.
4. **Final run (measured).**
   - `npm test`: **476/476**, exit 0;
   - `npm run typecheck`: exit 0;
   - e2e: `E2E PASS`, with `compile_call rows = compile requests seen by the stub: true` (8 rows, all `ok`, the same tasks in the same order).

### Tests in `test/pi-m2.test.ts`

- **Reason codes:**
  - each of the 9 bridge paths gives its code;
  - the `compile_error` row stores the reason, and an unknown reason (holding user text) is stored as `other`;
  - a provider `errorMessage` with an invented secret gives 0 bytes of the secret (and of the word `quota`) in DB / WAL / SHM after a checkpoint.
- **Call log:**
  - rows = calls, `ok`, no content;
  - outcomes `bad_json`, `schema`, `stop_reason_error`, `http_502`, `other`;
  - token numbers logged;
  - rewrite (drain) calls logged;
  - `inspect compile-calls` output with totals and no content.
- **Defaults:** 180000 / 240000; shutdown > per call; the client's default.
- **The smoke sequence:**
  - shutdown fail, start fail, catch-up fail → 3 `compile_error` rows (all `timeout`), 1 `compile_paused` (`RetryCapReached`), 3 `compile_call` rows, 0 skips;
  - at the same tick the model is not asked;
  - the next user turn compiles both lines (2 items).

## Re-run launch (for the Test session)

Same as M-pi-1, with the new defaults. Use a fresh throwaway DB, or keep `/tmp/valise-smoke/` to continue:

```bash
VALISE_DB=/tmp/valise-smoke/memory.db VALISE_PI_SESSIONS=/tmp/valise-smoke/sessions VALISE_TZ=Asia/Shanghai lab/pi/run.sh --model xai/grok-4.7
```

**Count calls and see failures:**

```bash
node --experimental-sqlite --no-warnings packages/core/src/control/valise.ts --db /tmp/valise-smoke/memory.db inspect compile-calls
```

- `total calls` + chat turns = model calls.
- `by outcome` tells timeouts from shutdown aborts and provider errors.

**Calls made before this change** (the first run's) have no `compile_call` rows. Only calls after this build are counted.

| Variable | Default | Meaning |
|---|---|---|
| `VALISE_DB` | `~/.valisememo/pi-lab.db` | Memory database (use a throwaway path) |
| `VALISE_PI_SESSIONS` | `~/.valisememo/pi-sessions` | Pi session files |
| `VALISE_TZ` | system zone | Time zone |
| `VALISE_CHEAP_MODEL` | unset = active model | `provider/id` for extract / merge / rewrite |
| `VALISE_COMPILE_TIMEOUT_MS` | **`180000`** (was 60000) | Per compile model call |
| `VALISE_SHUTDOWN_COMPILE_MS` | **`240000`** (was 20000) | Total wait at quit, then abort (+ ≤ 2 s to unwind) |

A quit can now block for up to about 4 minutes while a slow model finishes. That is the cost of patience. Lower `VALISE_SHUTDOWN_COMPILE_MS` if it is annoying; the next start compiles whatever was left.

## What is left

- Confirming the timeout cause needs the real re-run (Test session).
- If `stop_reason_length` shows up, the next step is passing a `maxTokens` / reasoning option to `complete()`. Not done; no evidence yet.

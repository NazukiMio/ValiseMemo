# H-reliability-3 — Hermes reliability and installed checks

## Result

Measured on Hermes `4162ecf11f6`, Python 3.11.16 and Node v26.10.0. Both shadow and active verification passed with the local Qwen3 embedding service and sqlite-vec v0.1.9. The verifier used the installed `AIAgent`, actual HTTP requests, the host session database, the Valise database, and a temporary schedule file. Foreground and compile replies came from a deterministic loopback fixture.

## Changes

- `adapters/hermes/__init__.py` and `worker.ts` carry the active user's controls, sent profile/injection IDs, model location, timezone and observed calendar result through the context engine. A clear explicit remember can save the user's exact words before the first request. The memory block reports its outcome. If the model still calls the tool with a paraphrase in that turn, the worker acknowledges the existing save with `{"status":"remembered","scope":"exact_current_user_words"}`. The receipt contains no saved text. An unconfirmed turn goes through the core evidence check.
- `adapters/hermes/tools.py` exposes the remember, correct, forget, view, archive and schedule operations. Successful schedule writes mark the corresponding evidence span so background compilation can still use other content in the same user record.
- The Python scheduler and Node worker use the core's eligible-pending-user count, skip tool rows, and drain remaining batches after a success. The default three attempts use increasing delays. Failed model calls retain the durable watermark and report their attempt count. Starting a fresh host context engine with an existing profile schedules pending work.
- `adapters/hermes/trial.py` provides `init`, `status`, and `verify`. `status` reports `collecting` for configured shadow mode, `waiting` for active mode before a confirmed cross-session delivery, `dependency-failed` for missing dependencies or exhausted compile retries, and `verified` after an eligible item from a previous Valise session was supplied on a successful host turn. It checks the active embedding endpoint and sqlite-vec extension, and reads the Valise database in read-only mode.
- `adapters/hermes/verify_installed.py` exercises the installed delivery path, source records, both SQLite ledgers, and provider failures. `adapters/hermes/profile-overlay.yaml` documents the optional calendar setting.

## Existing calendar integration

Set `valisememo.calendar_read_tool` in the isolated profile to the exact registered name of an existing Hermes read tool. Enable that tool for the session. Its successful response for the requested date range must be JSON text of this form.

```json
{
  "complete": true,
  "events": [
    {
      "id": "fixture-occurrence",
      "title": "陶艺课",
      "date": "2026-11-26",
      "time": "19:00",
      "originalDate": "2026-11-26",
      "status": "scheduled",
      "updatedAt": 1795215600
    }
  ]
}
```

`id` identifies the occurrence. Supply its local civil date and 24-hour time in the Hermes timezone. Optional fields are `originalDate` for a moved recurrence, `status` (`scheduled` or `cancelled`) and `updatedAt` in Unix seconds. Set `complete` only after reading the whole requested range. The adapter accepts at most 200 events and a 64,000-character JSON result from that tool during the same user turn. Missing or incomplete results preserve the local schedule. A fresh confirmed move can return a stale-calendar notice. A unique calendar match plus explicit authorization can return `calendarStatus: "edit_ready"` and a `calendarEdit` with the observed event ID, original and destination dates, time, cancellation flag, idempotency key and optional last-update timestamp. An existing write tool must execute any remote edit and report its own result.

## Verification

Run from the checkout root. The following commands were measured.

```sh
HERMES_SOURCE=/Users/nazukimio/.hermes/hermes-agent
"$HERMES_SOURCE/venv/bin/python" -B adapters/hermes/trial.py verify "$HERMES_SOURCE" \
  --embeddings http://127.0.0.1:62428/v1/embeddings \
  --sqlite-vec /private/tmp/valise-hermes-vector.mIbzR2/vec0.dylib
"$HERMES_SOURCE/venv/bin/python" -B adapters/hermes/trial.py verify "$HERMES_SOURCE"
node --test packages/core/test/pi-m1.test.ts packages/core/test/pi-m2.test.ts
node --test adapters/hermes/schedule.test.ts
node_modules/.bin/tsc --noEmit --strict --noUncheckedIndexedAccess --target esnext \
  --module nodenext --allowImportingTsExtensions --skipLibCheck --types node \
  adapters/hermes/worker.ts adapters/hermes/schedule.test.ts
git diff --check
```

- Measured the same-turn remember receipt, a redundant paraphrased tool call returning the committed result, exactly one matching confirmed item, and a correct first-turn recall in a fresh host session. No private location appeared in the raw-archive response or either model request for a question about somebody else. The current user's safe question may itself match an archive query.
- Measured updated and forgotten items through actual tool returns and subsequent provider requests. The logical forget preserved the original redacted record, removed the withdrawn words from subsequent archive output and previously sent memory views, and kept unrelated wording available. The fixture also exercised request retries, host compaction and a multimodal turn.
- Measured the Thursday 19:00 class moving to Friday November 27 for one week, resuming Thursday December 3. The independent appointment appeared November 22 at 15:00. The file existed and the SQLite user records carried handled spans for each write. The registered synthetic calendar responded through the host tool path. The schedule receipt returned a stale-calendar notice and an edit targeting the observed ID and November 27.
- Measured at least 36 persisted schedule tool outputs and a second eligible user turn. The compiler received dialogue sources and excluded previously handled schedule clauses. A synthetic HTTP 429 triggered another compile request without another foreground request. Three consecutive failures produced a persisted failed state with pending user rows. Restarting the host scheduler and Node worker recovered the pending item without new user input.
- Measured CLI initialization in an empty temporary directory. The template's empty owner IDs yielded `dependency-failed` and exit 1. Filling in synthetic owner IDs yielded `collecting` and exit 0. Active hybrid fixture assertions observed `waiting`, `dependency-failed`, and `verified`. The separate run without vector arguments passed the shadow and active lexical-fallback fixture. The Pi regression files passed 22 tests, the schedule suite passed 11, and the strict adapter typecheck and diff check exited 0.

## Limits

The fixture covers local host behavior and the normalized calendar receipt. It used no Telegram gateway, third-party calendar account, external calendar mutation or live chat/completion provider. A provider-specific calendar response needs an existing tool that exposes the documented fields. The verification flag attests to successful host delivery of cross-session memory. Independent real-model response quality is tracked in the orchestrator's evaluation. No design conflict was found.

# M2-min-1 report: minimal compile

Role: dev. Model: Opus 5.5. Not committed. I did not touch `docs/`, `eval/datasets/` or `future/`. The orchestrator approved the plan on 2026-11-18 with two required changes (watermark clamp, no unhandled rejection); both are in.

**Nothing in this task was run against a real model.** Every reply is hand-written and replayed offline. Whether the prompts work on a real cheap/main model is unmeasured.

## What changed

| File | Change |
|---|---|
| `src/compile/model.ts` (new) | `ModelClient` interface (`complete(req)` → parsed JSON). `requestHash` (sha256 of task + system + user). `ReplayClient(dir, dumpDir?)` reads `<dir>/<task>/<hash>.json`, and on a miss dumps the request and throws `MissingReply`. `RecordingClient` (wraps a real client, saves replies). `OpenAICompatibleClient` (Chat Completions, temperature 0, JSON output). `clientFromEnv()` reads `VALISE_MODEL_BASE_URL / _API_KEY / _CHEAP / _MAIN` (+ `VALISE_RECORD_DIR`). No key is in the repo. |
| `src/compile/schema.ts` (new) | Hand-written validators: `parseExtract`, `parseMerge`, `parseProfile`, `parseRewrite`. Bad replies throw `SchemaError`. Out-of-scope kinds (`commitment`, `rule`) are dropped, not fatal. Evidence ids and merge targets must be ones offered in the request. |
| `src/compile/prompts.ts` (new) | `buildRequest(task, values)` fills `packages/prompts/<task>.md` with values and `<task>.examples.json`. Profile uses the `main` tier, the rest `cheap`. |
| `src/compile/compile.ts` (new) | `compile(db, client, opts)`: drain forget rewrites → rule filter → extract → per candidate: recall similar + merge → status rules → mark staging/sessions compiled, move watermark, one `compile` audit row → profile rewrite if dirty → `truncateWal`. Also `compiledThrough`, `uncompiledUserTurns`, `recordCompileError`, `WATERMARK`. |
| `packages/prompts/` (new) | English templates and examples for extract, merge, profile, rewrite; `README.md`; `fixtures/` with 13 hand-written replies. |
| `src/store/forget.ts` | `clampWatermark` after every record delete (user forget and retention share `dropRawCopies`). |
| `src/hooks.ts` | `preTurn` takes `skipRolloverCheck`. New async `turn(db, input, {compiler, compileOptions, compileEveryTurns})`, described below. |
| `src/index.ts` | Exports the compile modules. |
| `src/capture/directives.ts`, `test/capture-m13.test.ts` | The optional `yihou` form `以后(你)?(每次)?(都)?先(说/给/讲/列/写/回答/告诉)`, with a pair: matches `以后每次都先说结论`, does not match `以后先去趟超市再说`. |
| `test/compile-m2.test.ts` (new) | 10 tests, below. |

### `turn()`
1. If the message is from the user, run `checkRollover`.
2. If it fires, `rollover()`. Then wait for any background compile still running, and compile. So the closed session is compiled before the new session's first injection.
3. `preTurn` without a second rollover check.
4. When `uncompiledUserTurns ≥ compileEveryTurns` (default 20) and no compile is running, start a background compile. The promise is returned as `background` and never rejects.

Every compile failure, on rollover or in the background, is caught. It writes a `compile_error` audit row with only the error class, plus `task` / `status` when present, and never record text. The turn still injects.

### Compile behaviour in brief
- **Watermark.** `flags.compiled_through_rowid`. It moves only after the records part succeeded, so a failed extract or merge leaves it where it was.
- **Rule filter, no model.**
  - Host text is dropped.
  - User chit-chat (`好的`, `thanks!`, …) is dropped unless it was staged as a directive.
  - Exact repeats inside the range are dropped.
  - Assistant lines are cut to 300 chars.
  - A tool record appears only as `tool/<name>: (ok|error)`; its output never reaches the model.
  - With no user line left, no model call is made.
- **Aliases.** Records go to the model as `r1, r2…`, items as `m1…m5`, mapped back afterwards. This saves tokens, the model cannot mangle an id, and the request depends only on content, which replay needs.
- **Merge.**
  - Up to 5 similar items come from M1-2 `recall` (ties sorted by gist, so the request is stable).
  - With no similar item there is no merge call: the relation is `unrelated`.
  - Each relation is applied with store functions:
    - duplicate → `addEvidence`, plus confirm if allowed;
    - supplement → evidence plus `updateItem`;
    - time_update → `supersede`;
    - exception → child item with `parent_id` and `condition`;
    - unsure → `contradicts` evidence plus `contested`;
    - unrelated → `createItem`.
  - If a store rule refuses a candidate, it is skipped with a `compile_skip` audit row and the run continues.
- **Initial status.**
  - The user's own words → `confirmed`.
  - Inferred → `tentative`.
  - Negative → `tentative` until 2 pieces of evidence.
  - An assistant action claim → `tentative`, or `confirmed` when a successful tool record is among its evidence.
  - Sensitive → `candidate`, waiting for consent. It is not merged and is counted in `pendingConsent`.
- **Profile.**
  - Rewritten when an item of importance ≥ 3 changed, or when there is no snapshot yet.
  - Input: locked `self` items first, all importance ≥ 3, and up to 8 others.
  - A reply over the budget is a `SchemaError`.
- **Forget rewrite queue.** For each `reason = 'forget'` row:
  - the item is rewritten from its remaining non-contradicting evidence;
  - `before` / `after` are cleared on all of that item's audit rows;
  - the queue row is deleted and the profile marked dirty.
  - `forget_locked` rows stay in the queue.

## How it was verified

1. **Final run from the repo root (measured).** `npm test` passes **306/306, exit 0**. `npm run typecheck` exits 0. The draft Pi E2E (`timeout 150 node --no-warnings lab/pi/e2e/e2e.mjs`) prints `E2E PASS`, exit 0.
2. **The clamp test fails without the clamp (measured).** I commented out the `clampWatermark(db)` call, ran the test (✖), and restored the line. The test also asserts that SQLite really reused the rowid, so it exercises the real case.
3. **Tests written first.** The fixture tests failed until each reply existed: every missing reply threw `MissingReply` and dumped its request (measured, through the dump-and-author loop). For the two failure tests I did **not** run a before-fix version, because `turn()` did not exist before; they are new behaviour.
4. **The 13 fixtures are all used (inferred).** Each was written in answer to a dumped request. Two of them predate the tie-sort fix; I checked by reading that their requests are unchanged by the sort, and the suite passes with no `MissingReply`.

### Tests in `test/compile-m2.test.ts`

The fixture conversation is invented. Session 1 is 阿澄 in Madrid, UI design. The next day an idle rollover starts session 2: climbing again, a job change to Barcelona, and the gym on rainy Saturdays. It runs through `turn()` / `postTurn()` as an adapter would.

- **Session 1:**
  - the name, the directive `回答用户时先给结论` and climbing (detail 教练老周) are `confirmed`;
  - `不太喜欢香菜` stays `tentative` (one-off negative);
  - `助手称已同步用户的日历` stays `tentative` (claim, no tool);
  - the closed session and staging rows are marked compiled.
- **The new session's first injection** (`周六去哪攀岩好？先给结论。`):
  - it contains the directive staged before the rollover, and the climbing item;
  - a snapshot exists and mentions 阿澄;
  - `sessionStart` for a new host session returns it with `profileItemIds`.
- **Session 2 compile:**
  - the duplicate adds exactly 1 piece of evidence and creates no new item;
  - Madrid → `superseded` with `valid_to_ts` set, and the Barcelona item has `supersedes_id` → Madrid;
  - the gym item is a child of climbing with condition `下雨的周六`;
  - 香菜 stays `tentative`;
  - the profile is rewritten with 巴塞罗那.
- **Idempotent:** a second compile is `noop`, the row counts of 7 tables are unchanged, and the watermark is unchanged.
- **Forget:**
  - `forgetRecords` on `我的攀岩教练叫老周。` queues the climbing item;
  - compile rewrites it without 老周 and empties the queue;
  - the byte search for `老周` over DB / WAL / SHM finds **0 hits**, audit included.
- **Mechanics:**
  - **watermark clamp:** forget the newest record, add a new one (same rowid), and compile picks it up;
  - **failing background compile:** no `unhandledRejection`, one `compile_error` row whose text holds no record or error-message content, watermark unset;
  - **failing rollover compile:** the turn still injects, `compiled = null`, and the audit row is `SchemaError`;
  - **chit-chat only:** no model call, and the watermark moves;
  - **claim backed by a tool:** a successful tool record makes the claim `confirmed`, and the extract request shows `tool/calendar_sync: (ok)` but not the tool output.

## Not verified

- **No real model** (see the top). The prompts have never been run on one.
- **`OpenAICompatibleClient` and `clientFromEnv` have no test.** No network call was made, not even with a fetch stub. They typecheck; that is all.
- **The compile path is not tested in Pi.** The adapter still uses `preTurn`, and wiring `turn()` waits for the user's Pi-hook decision.
- **Sensitive candidates stay `candidate` forever.** No consent flow exists yet.

## Design notes for the orchestrator

- **A profile failure does not roll back the records part.** The watermark has moved and `profile_dirty` stays set, so the next compile retries only the profile. I think this is right; say if the design wants all-or-nothing.
- **M1-2 recall matches almost everything in a small store.** The shared `用户` token in third-person gists does it. So nearly every candidate gets a merge call with up to 5 items: one cheap call per candidate. Fine at this scale. At scale, a tighter similarity cut, or batching candidates into one merge call, would cut cost. Measured: in the fixture, every merge request listed all live items.
- **Rewrite clears `before` / `after` on all of an item's audit rows**, not just the ones holding the forgotten text. That is the simple, safe reading of 04 §4.14 / N12, but the item's edit history is lost.
- **Directives become items through extract.** The prompt makes every staged directive a `directive` / `boundary` candidate. If the model drops one, the staging row is still marked compiled and the directive is lost. A cheap guard would be to keep staging rows that have no item with that record as evidence. It is not done.
- **`turn()` serialises compiles per `Db` object.** Two processes on one DB file are not covered.

## What is left

- Wiring `turn()` into the Pi adapter, after the hook decision. It needs a way to construct the client from env in `lab/pi/run.sh`.
- Recording real replies (`VALISE_RECORD_DIR`) once a model endpoint is chosen, then comparing them against the hand-written ones.

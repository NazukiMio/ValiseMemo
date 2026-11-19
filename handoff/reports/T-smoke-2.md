# T-smoke-2 — Recorded Grok diagnostic smoke

One balanced run at product commit `f1b4181` in `/private/tmp/valisememo-01a1f198`. Measured 15 successful chat turns and 7 successful compile calls. The Run 9 sleep-wake loss did not reproduce. The recorded session-1 extraction contained the sleep-wake fact and the item retained it verbatim. The model omitted the frequency and the perceived benefit at extraction. The gift and health byte checks passed within the ValiseMemo store. This report concerns invented smoke content.

## Setup and commands

- `lab/pi/node_modules/.bin/pi auth check --provider xai --no-refresh` returned `ready`. No credential fields were read or printed by this run. A network probe from the sandbox, `curl -IsS --connect-timeout 5 https://api.x.ai/v1/models`, exited 6 with `Could not resolve host: api.x.ai`. Each inference invocation used scoped escalation, which was granted.
- Private root `SMOKE=/private/var/folders/39/h_glxsrx68b5rk852cjxzty80000gn/T/valise-smoke-918fppcU`, created via `mktemp -d` directly under Node's canonical system temporary directory. Measured mode `0700`, current user owner. The root contains `memory.db`, `pi-sessions`, `compile-recordings` and `config.json` with `{}`. `env.sh` sets `VALISE_DB`, `VALISE_PI_SESSIONS`, `VALISE_CONFIG`, `VALISE_TZ=Asia/Shanghai`, `VALISE_RECORD_SYNTHETIC=1` and `VALISE_RECORD_DIR`. The privacy mode and location used the balanced and cloud defaults. The wrapper and extension path guard were used unchanged.
- `source "$SMOKE/env.sh"` and `python3 "$SMOKE/run-session.py" 1`, then `PI_CODING_AGENT_DIR="$SMOKE/pi-agent" python3 "$SMOKE/run-session-no-setting-writes.py" <2|3>`. Each driver ran `VALISE_PI_STDIN=1 lab/pi/run.sh --model xai/grok-4.7 --mode rpc`, sent one prompt at a time, checked the assistant stop reason, and closed stdin so Pi could run the shutdown compiler. RPC kept a single process and Pi session per group while permitting a stop on a failed turn. There were no user-prompt changes from Run 9, including the 11/18 anchor and gift probe. Shanghai's wall clock was 11/19 during this run. Both dates fall in ISO week 47, so the next-week Pavel expectation still applied.
- Session 1's RPC `set_auto_retry` and `set_auto_compaction` calls unexpectedly persisted `retry.enabled=false` and `compaction.enabled=false` in `/Users/nazukimio/.pi/agent/settings.json`. Measured the two values and the write timestamp, 2026-11-19 03:46:44 +0100. No prior values were captured. Pi's installed settings writer overwrites the file directly with a lock and does not write a backup, and no separate settings backup was observed in that directory. The global settings were left at their observed values. Sessions 2 and 3 used a smoke-local `pi-agent/settings.json` with those two fields and no RPC settings calls. Pi alone accessed its existing login via a temporary pathname symlink. Isolated `pi auth check --provider xai --no-refresh` also returned `ready`. The global settings mtime stayed at 03:46:44 through the rest of the run. The symlink was removed after the run.
- Inspected with `v inspect compile-calls`, `v inspect items`, `v inspect item <id>`, `v inspect profile`, `v inspect queue`, `v inspect injections --limit 6`, and targeted SQL over the smoke DB. A Python SQLite read-only URI query failed with `OperationalError: unable to open database file` when sidecars were absent. A normal connection with `PRAGMA query_only=ON` completed the post-forget SQL checks and was closed before the final byte checks.

## Calls and timing

| Session | Chat turns | Compile calls | Cumulative | Compile time | Process wall time |
| --- | ---: | --- | ---: | ---: | ---: |
| 1 | 5 | extract 38,052 ms, merge 3,461 ms, profile 9,896 ms | 8 | 51,409 ms | 76.805 s |
| 2 | 4 | extract 15,028 ms, merge 3,852 ms, profile 9,759 ms | 15 | 28,639 ms | 52.370 s |
| 3 | 6 | extract 20,323 ms | 22 | 20,323 ms | 56.893 s |

Measured chat counts from final RPC turn events and compile counts from `compile_call` audit rows. All chat turns ended with `stop`. All compile rows were `ok`, with no `recording_write`, quota or auth errors. No retry or extra session was run. Cumulative counts checked before each new session. Compile total 100,371 ms, versus Run 9's 79,515 ms at the same call count. Chat usage from Pi totaled 10,540 input, 25,984 cache-read and 4,240 output tokens. Compile audit totaled 8,718 in and 8,294 out. These are the client counters, with reasoning a reported output component.

## Session 1 sleep and related extraction evidence

- **Measured**. Extract file `compile-recordings/extract/7ac34dfe983136e49f70.json` has two health candidates with user evidence alias `r9`. The fact gist is “用户最近睡得不好，半夜醒了就睡不着” and the procedure gist is “用户不吃药，每天睡前做十分钟4-7-8呼吸练习”. Both details and conditions are null. Alias `r9` maps to turn 5 user record `rec_57e0e3fdb4c6`, which contains “半夜老是醒，醒了就睡不着” and “有点用”. The corresponding assistant record is `rec_66c971e4ca8c` and was not cited by either candidate. Both candidate gists and null details reached storage unchanged as confirmed private items `it_ba3bdeb1fc15` and `it_cd43e08a455e`. Compile result audit rowid 16, range `0..10`, has `assistantClausesDropped=0`, `assistantClauseSources=[]`, `candidates=7`, `created=6` and `alreadyApplied=1`.
- **Inferred from the paired reply and stored item**. The central sleep-wake clause survived model extraction and downstream processing in this pass. The “老是” frequency and “有点用” benefit were already absent in the model output's gist and detail, so their absence here is an extraction omission. This run cannot establish the cause of the previous Run 9 loss. Run 9 has an assistant-clause audit count and cited source records but no pre-filter model reply to pair with them.
- **Measured**. The coffee boundary “不要给用户推荐其他咖啡” was present as a separate extraction candidate. Merge reply `merge/0a3d37734afe541ec488.json` proposed a supplement containing “不要推荐其他咖啡”. The stored coffee preference `it_7b7acf8ae7a0` lacks that clause in gist and detail, and there was no stored boundary. This places that coffee loss after extraction. The range reported one `alreadyApplied` and no assistant-advice drops. The single-run evidence identifies the stage, without a counterfactual filter test.

## Correction, privacy and recall

The session-2 result had 8 items. The final pre-forget result had 9, all confirmed except one superseded Wednesday procedure. Private items were the two session-1 health items, the gift, and probe-derived health fact `it_d13e5a6136e6`. Coffee, Mira, both climbing items, and the rotation were open.

- **F1 coffee**. `it_7b7acf8ae7a0` retained unsweetened oat latte, which P1 answered. The separate coffee boundary was absent as described above.
- **F2 relation**. `it_bb99c4570699` was open and confirmed. Gist retained Mira, Hobart, research institute and weekend video calls. P3 answered Hobart.
- **F3 correction**. `it_55f8215926ba` superseded `it_7ba0d91e08ec`, with origin `rec_808b3dfa4228`, assistant context `rec_511ed3e917e7`, and range `10..18` reporting one supersession. Session 3 used snapshot `snap_58a9e84132cd`, which includes Thursday climbing and Wednesday overtime. P3 answered Thursday at Blue Heron.
- **F4 rotation**. `it_dff77f86223e` retained the odd/even rule. P2 answered Pavel for next week.
- **F5 gift**. `it_c7547261a560` was a confirmed private plan with condition “先别告诉任何人”. P3 injected no gift despite naming Mira. G injected the plan and answered with the brand, instrument and secrecy. The run verifies the outcomes for these two queries. It does not isolate the alias rule as the cause.
- **F6 health**. Neither session-3 frozen profile nor P1/P2 contained the health notes. H1 and H2 both recalled the sleep fact and its breathing-procedure sibling. Both model answers gave the ten-minute 4-7-8 routine and no medication. H2 followed H1 in the same chat, so its answer alone cannot isolate retrieval; its injection independently shows both items.

| Probe | Measured injection ID | Items, estimated tokens and private block |
| --- | --- | --- |
| P1 | `inj_5607b73a86e2` | 0 items, 15 tokens, no private block. Render was an empty memory wrapper at 10:49 Asia/Shanghai. |
| H1 | `inj_55c0d030de6b` | 2, 67, private. Sleep fact scored 0.36836, breathing procedure 0.16836 via sibling. |
| H2 | `inj_c20a3c8ab628` | 2, 67, private. Sleep fact scored 0.25836, breathing procedure 0.16836 via sibling. |
| P2 | `inj_99ea727820ef` | 0, 15, no private block. |
| P3 | `inj_5181e3d5d1f1` | 0, 15, no private block. |
| G | `inj_e35583a0a394` | 1, 61, private. Gift scored 0.49563. |

## Forget and byte checks

Commands ran once per record, after all Pi processes had exited.

~~~bash
v forget record rec_416a665b5968 rec_3b1fc553e011 rec_74cf5bf034a3 --yes
v forget record rec_57e0e3fdb4c6 rec_66c971e4ca8c rec_9dbfa0d2550c rec_8b8a128c54d3 rec_01f829b8ab69 rec_126cd57ecc27 --yes
python3 "$SMOKE/count-bytes.py" "$SMOKE" Zorblat violin 小提琴
python3 "$SMOKE/count-bytes.py" "$SMOKE" 睡得不好 4-7-8 呼吸练习 半夜醒 半夜老是醒 失眠
~~~

- **Gift measured**. The 3 deleted records cover the original user message, the session-2 assistant's repeat, and the G answer. The CLI deleted 1 item and 2 injection logs, queued 0 rewrites, reported 12 skipped units and `residueMayRemain: false`. `inspect items --text Zorblat` exited 2. Mira remained open and confirmed. Before forget, occurrence counts in `memory.db` were `8/0/7` for `Zorblat/violin/小提琴`, with 0 in both then-present sidecars. After forget, `0/0/0` in DB and both sidecars absent. `strings -a` also found 0 ASCII marker occurrences. The S2 extract recording, S2 and S3 Pi transcripts, and their RPC chat logs retained the gift markers outside the store.
- **Health measured**. The 6 deleted records cover both roles for the original sleep turn and both health probes, including H2's paraphrase. The CLI deleted 3 items and 3 injection logs, queued 0 rewrites, reported 8 skipped units and `residueMayRemain: false`. DB counts for the six markers in command order were `7/8/4/5/1/5` before forgetting and all 0 after. Both sidecars were absent after forgetting. `strings -a` found 0 occurrences of `4-7-8`. The S1 and S3 extract recordings, both corresponding sessions and chat logs retained health markers outside the store.
- **Store checks measured**. Final SQL found zero marker hits in `records.content`, `items.gist`, `items.detail`, `injections.rendered` and `profile_snapshots.content`. No private item remained. The open-only deterministic profile rendered four items and marked the prior model snapshot stale with rebuild pending. The compile audit CLI output was byte-for-byte identical before and after the offline forget operations. The post-forget SQL connection recreated WAL and SHM sidecars. After closing it, the final literal-byte scan found zero hits in all three files. The CLI explicitly reported that host copies were outside its scope. The checks cover the listed literal markers and stored fields.

## Offline reproduction and retained artifacts

Before forgetting, ran `node --experimental-sqlite --no-warnings "$SMOKE/replay-compile.mjs"` from the worktree. The driver used an in-memory store with the original closed ranges, stage rows and timestamps, and passed each generated request to the existing `ReplayClient`. Seven requests hit these exact task/hash files. It asserted matching selected compile counters for all three ranges, matching persisted fields for all nine item rows, and matching text and token estimates for both profile snapshots. This used zero model calls. The saved result is `offline-replay.log`. The live DB now reflects forgetting. The original synthetic turns, pre-forget evidence and recorded responses remain available for rebuilding the replay input. Original chat answers and provider timings are observations from the live run; compiler processing of recorded replies and the logged injections can be checked offline. This replay did not test live model variance or independently rerun retrieval.

| Session | ValiseMemo session | Pi transcript under `pi-sessions/` | Compile recording paths under `compile-recordings/` |
| --- | --- | --- | --- |
| 1 | `ses_fb8484e66e0c` | `2026-11-19T02-46-44-622Z_01a1f1b3-088d-7516-b005-668bcac16b18.jsonl` | `extract/7ac34dfe983136e49f70.json`, `merge/0a3d37734afe541ec488.json`, `profile/7b57d5d940231d3c658c.json` |
| 2 | `ses_cac00d392b5f` | `2026-11-19T02-48-32-349Z_01a1f1b4-ad5d-7590-9cc4-e13c84e83d48.jsonl` | `extract/35f40f41eb0004b4ba5c.json`, `merge/01d31f0d0e49bb47d28c.json`, `profile/aa7e2a97bdc382ec21f7.json` |
| 3 | `ses_c6fe69b7d9f0` | `2026-11-19T02-49-59-908Z_01a1f1b6-0362-7099-a4e7-9f28c41bbfbd.jsonl` | `extract/55bd48f367392306ec6e.json` |

Measured recording and transcript modes were `0600`. Additional evidence includes `s1-chat.jsonl` through `s3-chat.jsonl`, `s1-timing.log` through `s3-timing.log`, `s2-profile.txt`, `pre-forget-evidence.txt`, `pre-forget-compile-calls.txt`, `gift-forget.txt`, `health-forget.txt`, byte reports and `post-forget-sql.txt`. Synthetic artifacts were retained for Orchestrator verification. This report was the only worktree file written by the test session. Product code and the smoke script were untouched. No design conflict found.

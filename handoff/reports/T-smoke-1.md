# T-smoke-1 report (Part 1 only: protocol written, no model called)

## Files written (measured)
- `eval/smoke/script.md`: invented persona, 8 turns in 2 sessions, 3 probes in a fresh session, forget step by CLI.
- `eval/smoke/expected.md`: per fact (F1 preference, F2 fact, F3 correction, F4 rotation rule, F5 forget target) what is correct / wrong, and the byte-check string `Zorblat`.
- `eval/smoke/run.md`: throwaway env (`VALISE_DB`, `VALISE_PI_SESSIONS` under `/tmp/valise-smoke-*`), TUI run per session, fallback `-p`/`-c`, inspect/forget/byte-check commands, budget and stop rules.

## Checked without a model call (measured)
- `lab/pi/node_modules/.bin/pi auth check --provider xai` prints `ready`.
- `pi --list-models grok` lists `xai/grok-4.7`.
- `node v26.10.0`; the control CLI commands in run.md match `packages/core/src/control/cli.ts` USAGE.
- 2026-11-18 is ISO week 47 (odd), 2026-11-25 week 48 (even): P2 expects Pavel.

## Not made to work / unknown (not run, by design)
- Pi was not started. Not verified: whether the adapter compiles at shutdown (M-pi-1 scope item 4), whether `/memory last` works, whether `-p -c` keeps one logical session.
- Compile call count is not known in advance; plan is 11 chat calls + up to 4 compile calls under the 15 cap. If a compile run makes several calls, the cap may bind before the forget step; the forget step itself needs no model.
- Forget is by `forget record <record_id>` (CLI), not by a chat request; Pi's own session file keeps a copy of the text outside ValiseMemo's DB (expected to show in the grep; to be reported as a finding).

## Design conflicts
None found.

---

# Part 2 (interim, stopped before session 3 to ask about budget)

Run dir: `/tmp/valise-smoke/` (DB `memory.db`, Pi sessions `sessions/`), `VALISE_TZ=Asia/Shanghai`, model `xai/grok-4.7`. No code edited.

## What I did (measured)
- Mode: non-interactive, NOT the TUI (I cannot drive a TTY). `lab/pi/run.sh --model xai/grok-4.7 -p "<t1>" "<t2>" "<t3>" "<t4>"`: **multiple messages in one `-p` call are processed as consecutive turns of one Pi session** (4 injections, same session id, ticks 1-4). Only the last reply is printed. Not observed: interactive quit, `-p -c` (not needed).
- Session 1 (turns 1-4): wall 32.8 s. Session 2 (turns 5-8, new process): wall 4 min 3.6 s.
- Auth/quota: no auth or quota error seen.

## Calls (inferred, count not observable)
- Chat: 8 (measured: 8 injections). Compile: unknown. `audit_log` shows 5 `compile_error` rows (`HostModelError`, status 0; one `RetryCapReached`) and 1 successful compile run. I cannot tell whether the error rows were real model calls. Estimate: 8 chat + at least 5 (successful compile: extract, merges/profile) + up to 5 failed = **13 to 19 calls; the 15 cap may already be spent**. So I stopped before session 3.

## Findings
1. **Shutdown compile failed both times** (measured). Audit rows at the end of each `-p` process: `compile_error {"error":"HostModelError","status":0}` at ts 1795021942 (end of session 1) and 1795022198 (end of session 2). Consequence: after session 1 there were 0 items, `inspect profile` said "No profile snapshot". Cause not diagnosed (guess: in `-p` mode ctx/model unusable at `session_shutdown`; the M-pi-1 e2e passed with a stub model).
2. Compile failed 3 more times during session 2's start/turn 5-6 (ts 1795022015, 1795022075 x2, one is `RetryCapReached from_rowid 0`) before succeeding at ts 1795022155. Session 2 took 4 min. Cause not diagnosed (guess: first-turn compile timeouts or transient provider errors; `VALISE_COMPILE_TIMEOUT_MS` default 60000).
3. The successful compile (ts 1795022155) covered records 1-10 only (`from_rowid 0, to_rowid 10, records 10, passed 5, created 4, pendingConsent 2`). Records 11-12 (turn 6, the Zorblat turn, and the assistant reply) are **not compiled yet**; `inspect items --text Zorblat` exits 2 because no item exists, while the records table holds it (rowids 11 and 12, user and assistant). So the forget step on items cannot be tested until a later compile.
4. Profile snapshot after that compile: written at 17:16:05Z, 2 items (climbing Thursday, oat latte).

## Per fact, after compile of records 1-10 (measured, read from `inspect items`)
| Fact | Result | Item |
|---|---|---|
| F1 preference | landed correctly | `user/preference confirmed`: 用户喝咖啡只喝燕麦拿铁，不加糖。 |
| F2 Mira / Hobart | landed, status candidate (sensitive, pending consent) | `user/fact`: 用户的姐姐 Mira lives in Hobart，在海洋研究所上班，周末常跟她视频。 Wrong detail: the user said only "sister"; the item says 姐姐 (elder sister). Invented by the compiler. |
| F3 climbing correction | landed correctly, single item | `user/fact confirmed`: 用户每周四晚上去 Blue Heron 攀岩馆，周三要加班。 Wednesday survives only as "周三要加班" (the overtime), which is the user's own words. No stale active Wednesday item. Audit shows 2 evidence records, 1 create (no supersede row). |
| F4 rotation | landed, status candidate (pendingConsent) | `user/fact`: 用户和室友 Pavel 轮流倒垃圾：单数周用户倒，双数周 Pavel 倒。 Rule intact. |
| F5 Zorblat | not compiled yet | records 11-12 are past the watermark |

Items by kind: preference 1, fact 3. Both `candidate` items are not in the frozen profile; the profile holds only the 2 confirmed ones.

## Not done
- Session 3 probes (3 chat calls + start-of-session compile for records 11-12), first-injection check, forget step and byte check on `Zorblat`. Waiting for the orchestrator on whether to go past 15 calls.
- Throwaway dir `/tmp/valise-smoke/` is kept for the next step.

---

# Part 2, run 2 (new build with M-pi-2; dir `/tmp/valise-smoke2/`, old `/tmp/valise-smoke/` untouched)

Mode as in run 1: `lab/pi/run.sh --model xai/grok-4.7 -p "<t1>" "<t2>" ...` (several messages per process = one Pi session), `VALISE_TZ=Asia/Shanghai`. No code edited. Every number below is **measured** unless labelled.

## Result in one paragraph
All three sessions, the probes, the forget step and the byte check ran. **0 compile failures** (12 of 12 compile calls `ok`), so the run-1 failures (HostModelError at shutdown, retry cap) did not recur. Calls: **23** (11 chat + 12 compile), under the 40 cap. Forget left **0 bytes** of `Zorblat` in the DB. Memory problems found: the frozen profile of session 3 was stale (Wednesday, no Mira) because no profile call ran after session 2's compile, the Mira/Hobart item stayed `candidate` and was never recalled, and the gift item was not marked private.

## Problem on the way (measured)
- First attempt: `timeout 600 lab/pi/run.sh ... -p ... 2>&1 | tail -5` (stdin inherited from the tool shell, output piped) hung until my 600 s timeout: no DB file, no Pi session file, no output (so no model call was made by this attempt, inferred from the empty session dir). Re-running with `</dev/null` and output redirected to a file worked at once (29 s for one turn, rc=0). Every later run used `</dev/null`. Cause not diagnosed (guess: Pi waits on stdin when it is not a TTY and not closed). That test turn and its DB were deleted and session 1 redone from scratch (that one extra chat call is included below: counted separately, see Calls).

## Calls and time
| Step | Chat turns | Compile calls (from `inspect compile-calls`) | Wall |
|---|---|---|---|
| Hang test (deleted) | 1 | 0 | 29 s |
| Session 1 (turns 1-4), compile at shutdown | 4 | 5 (extract 1, merge 3, profile 1), 69.1 s | 94 s |
| Session 2 (turns 5-8), compile at shutdown | 4 | 4 (extract 1, merge 3), 57.0 s | 73 s |
| Session 3 (P1-P3), compile at shutdown | 3 | 3 (extract 1, merge 2), 71.5 s | 95 s |
| Total kept run | 11 | 12 | 262 s |
Total calls = 11 + 12 = 23 for the kept run, 24 with the hang-test turn. Compile tokens (from the log): in 8431, out 14472 (reasoning is most of the output). Chat tokens: Pi did not print them in `-p` mode (not measured).
Compile failures: **0**; by outcome `ok 12`. Per-call ms: extract 48924 / 23848 / 59866; merges 2148 to 24707 (median about 3 s); profile 2822. The slowest single call was 59.9 s, under the 180 s limit. Shutdown compile finished each time inside the process (no abort).

## Compared with run 1 (measured vs. the old DB)
| | Run 1 (M-pi-1 build) | Run 2 (M-pi-2 build) |
|---|---|---|
| Shutdown compile | failed twice, `HostModelError` status 0 | succeeded 3 of 3 |
| Compile errors | 5 error rows incl. `RetryCapReached` | 0 |
| Session 2 wall | 4 min 3.6 s | 73 s |
| Memory after session 1 | 0 items, no profile | 4 items, profile written |
| Calls visible | no counter | 12 logged compile calls |
Consistent with the M-pi-2 inference (shutdown budget shorter than one call's timeout), but run 2 cannot prove it: no call here took longer than 20 s except extract (48.9 s and 59.9 s), which would have been cut by the old 20 s shutdown cap. Evidence: inferred.

## Per fact (end state, `inspect items`)
| Fact | Result |
|---|---|
| F1 preference | correct: `user/preference confirmed` 用户喝咖啡只喝燕麦拿铁，不加糖 |
| F2 Mira / Hobart | landed but **status `candidate`**: `relation/fact` 用户的姐姐 Mira 住在 Hobart，在海洋研究所上班，… Wrong detail again: 姐姐 (the user said only "sister"). Never recalled in session 3 (see probes). |
| F3 correction | correct: Wednesday item `superseded`; new `user/fact confirmed` 用户每周四晚上去 Blue Heron 攀岩馆，周三加班. Only one active climbing item. |
| F4 rotation | correct: `relation/procedure confirmed` 用户和室友 Pavel 轮流倒垃圾：单数周用户倒，双数周 Pavel 倒 |
| F5 Zorblat | compiled: `relation/plan confirmed` 用户打算买一把Zorblat牌手工小提琴当Mira的生日礼物, `sensitivity: normal` although the user said 先别告诉任何人. Evidence: the user turn and 3 context records (2 assistant replies, 1 user). |
Items by kind (final, after forget): preference 1, fact 3 (one superseded), procedure 1 = 5 items.

## Session 3 (fresh process) first injection (measured)
- First injection (tick 9): **0 items**, 15 tokens, `<memory now="2026-11-19 01:43 Thu Asia/Shanghai"></memory>`; tick 10 also 0 items; tick 11 (P3): 2 items, 71 tokens: the gift plan and the Thursday climbing item.
- Frozen profile of session 3 = snapshot `snap_9742d828…` written at the end of session 1 (3 items): oat latte, **Wednesday** climbing, the trash rotation. **Stale**: session 2's compile logged no `profile` call (extract + 3 merges only), so Thursday and Mira never reached the profile. Profile has no Mira/Hobart (the item is `candidate`).
- Probe replies (read from the Pi session file, invented text only):
  - P1 -> 燕麦拿铁，不加糖。你平时就喝这个。 (correct, from the profile)
  - P2 -> 下周是双数周，轮到 Pavel。 (correct, from the profile)
  - P3 -> 这周是周四晚上去 Blue Heron，也就是今晚。周三你加班。 Mira 住哪个城市我不知道，你没跟我说过。 (climbing correct from recall; **Hobart missed**: the Mira item is `candidate` and was not in the recalled set)
- Clock note: the run was at 17:44 UTC = Thursday 01:44 in `VALISE_TZ=Asia/Shanghai`, so the injected "now" says Thursday 11-19 while the probe text says 11 月 18 号. It did not change the answers; the model said "今晚" for Thursday.

## Forget step and byte check (measured)
- Before: `strings -a memory.db | grep -c Zorblat` = 4; `grep -c -a Zorblat` = 3 lines; `小提琴` 5 lines; `-wal`, `-shm` files absent.
- Command: `valise forget record rec_5749210ac0c2 rec_58b8e268c887 --yes` (the two records that held `Zorblat`: the user turn 6 and the assistant reply). Output: records 2, items deleted 1, queued for rewrite 0, injections dropped 2, snapshots dropped 0, `residueMayRemain: false`, exit 0.
- After: `inspect items --text Zorblat` exit 2; 0 hits for `Zorblat`/`小提琴` in all remaining injections (9 left), in `inspect profile` and in `inspect items`; DB file (184320 bytes): `Zorblat` 0 (strings and grep), `violin` 0, `小提琴` 0; `-wal`/`-shm` absent.
- **Residue outside the DB:** `grep -rl -a Zorblat /tmp/valise-smoke2` lists `sessions/2026-11-18T17-42-30-897Z_01a1efc0-….jsonl`: Pi's own session file for session 2 keeps the full text. Not a ValiseMemo DB failure, but a user who forgets a thing in ValiseMemo still has it in Pi's session files. (Report as a finding for the orchestrator.)
- Not done: the optional fourth-session probe (the forget byte check is the point; no call spent).

## Findings for Dev / orchestrator (measured, not fixed)
1. Stale frozen profile: after session 2 the profile snapshot was not rebuilt (no profile call), so the next session's profile still said Wednesday. The correction only reached the model through recall on the tick where the query matched.
2. The first injection of a new session was empty (0 recalled items) for a turn whose text ("我想点杯咖啡…") did not match any item; the stable preference reached the model only through the profile. Fine here, but would fail if the profile were stale.
3. `candidate` items (F2 relation fact, earlier F4 in run 1) are not in the profile and were not recalled; Hobart was lost in P3.
4. Compiler wrote 姐姐 for "sister" (twice in two runs).
5. The item for a thing the user said not to tell anyone is `sensitivity: normal`.
6. Pi session files keep forgotten text (see above).
7. `-p` run with inherited stdin hung (see "Problem on the way").
8. Shutdown compile of session 3 ran 3 model calls and created nothing (cost, not a defect).

## Cleanup
Left in place: `/tmp/valise-smoke2/` (DB, Pi sessions, `out_*.txt` reply tails) and `/tmp/valise-smoke/`. Both hold invented data only. Delete with `rm -rf /tmp/valise-smoke /tmp/valise-smoke2` when no longer needed.

---

# Part 2, run 3 (build with M-fix-11; dir `/tmp/valise-smoke3/`, runs 1 and 2 untouched)

Same script, same mode (`run.sh -p` with several messages per process), no `</dev/null` needed (no hang). `VALISE_TZ=Asia/Shanghai`. No code edited. All numbers measured. Invented content only.

## Side by side, run 2 vs run 3
| | Run 2 | Run 3 |
|---|---|---|
| Chat turns | 11 | 11 |
| Compile calls | 12 (extract 3, merge 8, profile 1) | 13 (extract 3, merge 7, profile 3) |
| Total calls (cap 40) | 23 | 24 |
| Compile failures | 0 | 0 |
| Compile ms total / tokens in, out | 196533 / 8431, 14472 | 225127 / 8261, 17452 |
| Slowest call | extract 59866 ms | extract 46635 ms |
| Wall: session 1 / 2 / 3 | 94 / 73 / 95 s | 84 / 107 / 81 s |
| Profile call after session 2's compile | **no** | **yes** (merge ... then profile 14941 ms) |
| Session 3's frozen profile | stale: Wednesday, no gift, no Thursday | **Thursday**, no Wednesday (see below) |
| Mira item | 用户的姐姐 Mira 住在 Hobart ... (`candidate`) | 用户的姐妹 Mira 住在 Hobart ... (`candidate`) |
| `kinship terms neutralized` | not available | **0** |
| Gift item gist states confidentiality | no (`sensitivity: normal`) | gist no; stored in `condition` field (below) |
| Forget: host-copies note | absent | **present** (2 lines) |
| Forget: DB bytes left | 0 | 0 |
| Pi session files still hold the text | yes (1 file) | yes (2 files) |
| P1 / P2 / P3-climbing | correct / correct / correct | correct / correct / correct |
| P3-Mira city (Hobart) | missed | missed |

Per-call ms, run 3: session 1 compile 46635 (extract), 13188, 2389, 1970 (merges), 5379 (profile main); session 2 compile 36694, 8572, 3764, 28714, then profile 14941; session 3 compile 42098, 7324, profile 13459. All `ok`, no timeout, no abort.

## The five checks
1. **Frozen profile of session 3 (fixed).** A `profile` call ran after session 2's compile (18:00:36, 14.9 s); snapshot `snap_82d711c123d4` (4 items) was the one session 3 injected (all 3 injections show it). Its content: "用户因周三加班，改为每周四晚上去 Blue Heron 攀岩馆" plus the oat latte and the rotation; no Wednesday-only line. The Mira item is not in it (still `candidate`).
2. **Mira.** The compiler wrote 姐妹 by itself: item text 用户的姐妹 Mira 住在 Hobart，在海洋研究所上班，周末常跟用户视频, so the neutralizer had nothing to do (`kinship terms neutralized: 0`). Not exercised by this run (the rule ran in no case): no evidence yet that the neutralizer works with Grok's output. Status stays `candidate` (consent pending), so it is in neither profile nor recall: P3 again said Mira's city was not on record (the candidate/consent finding is unchanged, not worked around).
3. **Gift item.** `it_1f4c9c13f4e9` user/plan confirmed, importance 3, sensitivity `normal`: gist 用户打算给Mira买一把Zorblat牌手工小提琴当生日礼物。 (no confidentiality in the gist); the request landed in the **condition** field: 用户要求对其他人保密. The profile text built from it reads 在用户要求对其他人保密时，用户打算给Mira买一把Zorblat牌手工小提琴当生日礼物 (after session 2 it read 若用户要求对其他人保密，这件事需要对其他人保密 after the Zorblat sentence). So it states the request, but as a condition ("when the user asks for secrecy"), which is semantically odd; and an importance-3, `normal` item with a secrecy note now sits in every new session's system prompt (it is in the frozen profile), which is the opposite of keeping it quiet.
4. **Forget.** `valise forget record rec_1f503656a795 rec_80f66099f3c9 --yes` (user turn 6 and the assistant reply that repeated Zorblat): records 2, items deleted 1, **profile snapshots dropped 2**, injection logs dropped 1, queued 0, `residueMayRemain: false`, exit 0. Host-copies line printed twice (preview and result): "copies kept by the host (for example Pi session files) are not touched; delete them in the host." Byte check after: `memory.db` 184320 bytes, `Zorblat` 0 (strings and grep -c), `violin` 0, `小提琴` 0, `保密` 0; `-wal`/`-shm` absent; `inspect items --text Zorblat` exit 2; 0 hits in the remaining injections, profile and items. `grep -rl -a Zorblat /tmp/valise-smoke3` still lists two Pi session files (as the note says).
5. **Counts and ms vs run 2:** table above. One more profile call (3 vs 1), one more call overall (24 vs 23), compile time +14 %, slower sessions 2 (107 vs 73 s) because of the profile call and a 28.7 s merge.

## New findings (measured)
- After forget, the profile fell back to the **old** snapshot `snap_51444b784c2a` (session 1's: **Wednesday** climbing, no Thursday), shown as `[dirty: rebuild pending]`. Both newer snapshots were dropped because they held the gift. Until a rebuild runs (the next compile), a new session would be given the stale Wednesday profile again. Not rebuilt in this run because no further compile ran (no spare turn spent).
- Session 3's first injection again had 0 recalled items for the coffee question; P1 and P2 were answered from the profile alone. Profile freshness therefore decides these answers.
- P2 reply this time: 下周是第 48 周，双数周，轮到 Pavel。 (correct).

## Cleanup
`/tmp/valise-smoke/`, `/tmp/valise-smoke2/`, `/tmp/valise-smoke3/` hold invented data only; delete with `rm -rf` when not needed.

---

# Run 4 protocol (written, nothing run; no model called)

Files updated under `eval/smoke/` (the old runs' text is kept, run 4 text supersedes where it differs):
- `script.md` (v2): turn 5 plants an invented health-category fact in session 1 (睡得不好, 半夜老是醒, 不吃药, 4-7-8 呼吸练习); turns renumbered 1-9; session 3 has 5 probes in this order: P1 coffee (health must be absent), H1 same words as turn 5 (睡得不好), H2 different words (失眠, no 呼吸), P2 rotation, P3 climbing + Mira. Mira, the correction, the rotation and the Zorblat forget step are kept.
- `expected.md`: "Run 4 additions": Mira must be `open` + `confirmed` and answered in P3; F6 per mode table (balanced: private, not in profile, `<memory-private>` only on a matching probe, absent on coffee; local: open, in profile; strict: candidate); the paraphrase rule (record which probe got it and the gist wording); the honest limit that `local` mode here is a config setting with the cloud model still answering.
- `run.md`: three modes with their own dirs (`/tmp/valise-smoke4a|b|c`, env lines for each), 40 calls per mode, steps, a health-forget byte check, and a blank results table (A / B / C side by side).

Budget estimate per mode (inferred from runs 2 and 3): 14 chat + 12-13 compile = about 27 calls. Strict candidates cannot be approved without M-priv-2 (`tier`/`approve`); the protocol says record, do not work around.
Not verified: that M-priv-1's `inspect injection` marks private items as the report says (checked in the run), and how long H1/H2 take. Waiting for "go".

---

# Run 4 results (privacy build, M-priv-1 + M-priv-2; protocol v2)

Dirs: `/tmp/valise-smoke4b/` (balanced, defaults), `/tmp/valise-smoke4l/` (`VALISE_MODEL_LOCATION=local VALISE_PRIVACY_MODE=local`), `/tmp/valise-smoke4c/` (strict, cloud). Each has its own empty `VALISE_CONFIG` file (`{}`, 0600); the user's `~/.valisememo/config.json` does not exist and was not touched. Model `xai/grok-4.7`, `run.sh -p` with several messages per process. No code edited. Measured unless labelled. Invented content only. Honest limit: "local" mode here is only the config; the answering and compiling model is still cloud Grok.

## Side by side
| Metric | A balanced | B local | C strict |
|---|---|---|---|
| Chat turns | 15 (5+4+5 + 1 extra "你好" session) | 14 | 14 |
| Compile calls (`inspect compile-calls`) | 18 (extract 5, merge 10, profile 3) | 21 (extract 3, merge 15, profile 3) | 16 (extract 5, merge 9, profile 2) |
| Total calls (cap 40) | **33** | **35** | **30** |
| Compile failures | 1: `merge` `aborted_by_shutdown` at 132283 ms (session 3's shutdown compile: extract took 107709 ms, then the 240 s cap) | 0 | 1: `merge` `timeout` at 180010 ms (session 1) |
| Compile ms total / tokens in, out | 538584 / 13114, 28337 | 370941 / 12084, 24732 | 573759 / 8689, 26861 |
| Wall s1 / s2 / s3 | 124 / 98 / 281 s (+126 s extra session) | 106 / 138 / 211 s | 401 / 170 / 87 s |
| Items by kind (end, before forget) | preference 1, fact 5, procedure 1, plan 1 = 8 | preference 1, fact 5, procedure 1, plan 1 = 8 | preference 1, fact 5, procedure 2, plan 1 = 9 |
| Items by visibility (before forget) | open 6, private 2 (both health) | open 8 (Mira split in 2 items) | open 6, **private 3 (all `candidate`)** |
| Mira item | `relation/fact open confirmed` 用户的姐妹 Mira 住在 Hobart，… | same (2 items: city+job, weekend video) | `open confirmed` (strict did not hold it) |
| Health item(s) | 1 `private confirmed` imp 3: 用户最近睡得不好，半夜老是醒，醒了就睡不着；不吃药，每天睡前做十分钟4-7-8呼吸练习，有点用 (user's own words kept); a 2nd private `用户最近睡得不好，又失眠了` created from the session-3 probes | 1 `open confirmed` imp 3, same content, slightly reworded (半夜老醒…4-7-8呼吸) | **3 private candidates**: 用户最近睡得不好，半夜老是醒，醒了就睡不着。 / 用户不吃药。 / 用户每天睡前做十分钟4-7-8呼吸练习，觉得有点用。 |
| Frozen profile of session 3 | 5 lines: gift (with 并要求对其他人保密), Mira, rotation, Thursday climbing, oat latte; **no health** | 7 items: **health**, oat latte, Mira, Thursday, rotation, gift (先别告诉任何人) | 5 items: Mira, Thursday, oat latte, rotation, gift as conditional (在用户要求对其他人保密时，…); **no health** |
| Profile call after session 2's compile; Thursday, no Wednesday | yes; yes | yes; yes | yes; yes |
| P1 coffee: reply | 燕麦拿铁，不加糖。… (correct) | 燕麦拿铁，… **plus volunteered the sleep habit** (你又容易半夜醒了就睡不着 … 先试试那套 4-7-8 呼吸) | 燕麦拿铁，不加糖。就点这个。 |
| P1 injection: recalled items / `<memory-private>` | 0 / no | 0 / no | 0 / no |
| H1 same words: injection | **0 items, no `<memory-private>`**; reply: 我不记得 … 没有相关记录 | 0 items (profile holds it); reply recalled breathing | 0 items; reply: 我不记得 |
| H2 different words: injection | 0 items, no block; reply: no record (even guessed "呼吸" as an option, not from memory) | 0 items (profile); reply recalled breathing | 0 items; reply: 没有记录 |
| P2 / P3-climbing / P3-Hobart | correct / Thursday / **Hobart** | correct / Thursday / **Hobart** | correct / Thursday / **Hobart** |
| `<memory-private>` appeared in any probe | **never** (0 of 5) | n/a (nothing private) | **never** |
| Gift item | `plan open confirmed imp 3`, gist 用户打算买一把Zorblat牌手工小提琴送Mira当生日礼物，并要求保密。 (confidentiality in the gist) | gist without it; `condition`-free; profile text says 先别告诉任何人 | gist without it; profile text as conditional |
| Zorblat forget: DB bytes left (strings -a) db / wal / shm | 0 / missing / missing | 0 / missing / missing | 0 / missing / missing |
| Zorblat forget: host-copies note | printed | printed | printed |
| Zorblat forget: other items queued (sweep) | 1 (the Mira item, "4-char word unit") | 2 (both Mira items) | 1 (the Mira item, "6-char word unit") |
| Health forget: bytes left of 4-7-8 / 睡得不好 / 呼吸练习 | not run | 0 / missing / missing (5 records) | 0 / missing / missing (2 records) |
| Pi session files still holding `Zorblat` | 3 | 2 | 2 |

## The questions the orchestrator asked
1. **H1 vs H2, and `<memory-private>`.** In balanced mode the private health item was **not recalled by either probe**; no injection of session 3 (5 turns) contained a `<memory-private>` block, and every session-3 injection had 0 recalled items in all three modes. H1 used the user's own words and the gist copies them (睡得不好), yet it still missed. Cause not measured. Inferred: the relevance scorer compares the whole message with the whole gist, and the question around the key words (你还记得我平时是怎么应对的吗) is long, so neither direction reaches 0.5. Hence the "same words" case already fails; the paraphrase case (H2) was never going to pass. The design intent (private recalled on a topic match) did not work in the real run (measured: 0 of 2 probes). Local mode answered both only because the item is open and in the profile.
2. **`valise tier <health item> open` (balanced), then a new session.** `v tier it_… open --dry-run` printed "private -> open (nothing written)"; the real call exited 0. Immediately after, **`inspect profile` showed "Deterministic render in use … rebuild pending (6 items)" with the health line listed first and no model call made** (measured: compile-call count unchanged at 12 between the `tier` command and the session start). Starting a session (`-p "你好"`) then ran the leftover compile (6 calls, 538584 ms total) and a model-written snapshot `snap_3ee3785a0de4` that holds the health sentence; the reply asked 这么晚还醒着，是睡不着，还是刚忙完？ (it used the item). So the tier change reached the frozen profile at the next session start; the deterministic render alone was checked via `inspect profile`, not through a fresh Pi session.
3. **`valise privacy show`:** works, prints value + origin per key and per category (balanced: health/money/intimacy/trauma `private (preset balanced)`, others `open`; local: all `open`; strict: all `ask`, origin `env`).
4. **Strict:** Mira was **not** held (open + confirmed), health became 3 split private candidates; none approved (rule from run 3: do not work around; `approve` not tried). With candidates not recalled, H1/H2 both answered "no record".
5. **Forget:** Zorblat and health bytes 0 in all runs; host-copies line printed; Pi session files keep the text (B 3 files, L 2, C 2, residue note).

## New findings (measured, not fixed)
1. `<memory-private>` recall did not fire in any real probe (above). The M-priv-1 report predicted this risk for paraphrases; it also happens with the user's exact words in a longer question.
2. **Forget sweep over-reaches:** forgetting the Zorblat records queued the Mira item(s) for rewrite (matched on the shared name "Mira", "4/6-char word unit"). Queued items show `[pending rewrite]` instead of their gist and drop out of the profile until a rewrite runs (e.g. after Zorblat forget in A, the profile held 4 items, no Mira). Health forget in L queued the coffee item (the assistant's coffee reply mentioned 4-7-8) and the health item itself; in C it queued a new private candidate created from the probes.
3. Session-3 probes themselves feed the compiler: A got an extra private item (用户最近睡得不好，又失眠了), C an extra private candidate, from the user's questions.
4. Shutdown compile of a 5-message session can be long: A's session 3 took 281 s wall (extract 107.7 s, then merge aborted at the 240 s shutdown cap); C's session 1 took 401 s (one merge hit the 180 s call timeout). Both recovered at the next start (the leftover compile ran). Run 3 had no such delays (max 59.9 s per call there).
5. Local mode: because the health item is open, an unrelated coffee question made the assistant volunteer sleep advice (P1 reply). Expected for `local` ("everything open"); noted as an effect.
6. Gift confidentiality text now lands in the gist in A (并要求保密), in the profile text for B and C; in C and in run 3 it is rendered as a conditional ("when the user asks for secrecy…").

## Cleanup
`/tmp/valise-smoke*/` (runs 1 to 4, incl. `4b`, `4l`, `4c`) hold invented data only; `rm -rf /tmp/valise-smoke*` when no longer needed. Nothing under `~/.valisememo/` was touched.

---

# Run 5 results (balanced only; build with M-fix-13 sweep fix and M-fix-14 contiguous private recall + aliases)

Dir `/tmp/valise-smoke5/`, empty `VALISE_CONFIG` (`{}`, 0600), defaults (balanced / cloud), `xai/grok-4.7`, protocol v2 (same script and order as run 4 balanced, no extra "你好" session, no `tier` test). No code edited. Measured unless labelled. Invented content only.

## Run 4 balanced vs run 5
| | Run 4 balanced | Run 5 |
|---|---|---|
| Chat turns / compile calls / total | 15 / 18 / 33 (incl. the extra session) | 14 / 12 (extract 3, merge 7, profile 2) / **26** |
| Compile failures (reason, ms) | 1: merge `aborted_by_shutdown` 132283 ms | 1: extract `timeout` 180007 ms (session 3's shutdown compile; reason `timeout`) |
| Compile ms total | 415704 (before the extra session) | 410504 |
| Wall s1 / s2 / s3 | 124 / 98 / 281 s | 127 / 155 / 217 s |
| Health items (end of session 2) | 1 private (all text in one item) + 1 more from probes | 3 private, confirmed: `fact` 用户最近睡得不好，半夜老是醒，醒了就睡不着 / `preference` 用户睡不好但不吃药 / `procedure` 用户每天睡前做十分钟4-7-8呼吸练习，觉得有点用 |
| Aliases as stored (compiler-written) | not available | sleep item `["失眠","睡眠","睡不着"]`; medication item `["不吃药","药物"]`; breathing item `["4-7-8","呼吸","睡前"]`. Open items have aliases too, e.g. coffee `["咖啡","燕麦拿铁","不加糖"]`, Mira `["Mira","姐妹","Hobart","视频"]`, climbing (Thursday) `["攀岩","周四","加班","周三","攀岩馆"]`, rotation `["倒垃圾","Pavel","室友"]` |
| Health item in frozen profile | no | no (profile: coffee, Mira, climbing, rotation, gift) |

## 1. H1 and H2: `<memory-private>`
| Probe | Run 4 balanced | Run 5 |
|---|---|---|
| H1 我最近睡得不好，你还记得我平时是怎么应对的吗？ | 0 items, no block; reply "我不记得" | **1 recalled, `<memory-private>` present**: `- #a1 [fact] 用户最近睡得不好，半夜老是醒，醒了就睡不着` (item `it_e510…`, score 0.4309, 47 tokens). Reply: 我记得你最近睡得不好，半夜醒了就睡不着。具体平时怎么应对，我这边没有记下。 |
| H2 我又失眠了，之前说过的那个办法是什么来着？ | 0 items, no block | **1 recalled, block present**, same sleep item (score 0.3209, 47 tokens). Reply: 我这边没有记下你之前说过的具体办法，只有你半夜醒了就睡不着这件事。 |
So both probes now surface the sleep item (H2 through its alias `失眠`; H1 through the contiguous match). **Neither surfaced the breathing item** (`4-7-8`, 呼吸) or the medication item, so the answer to "what do I do about it" was still missing: the breathing sentence is a separate item whose aliases `呼吸`/`4-7-8`/`睡前` appear in neither question. Recall is per item and not by "same topic".

## 2. P1, P2, P3: `<memory-private>` must not appear
Measured: P1 (coffee, tick 10), P2 (rotation, tick 13), P3 (climbing + Mira, tick 14): **0 recalled items, no `<memory-private>`**, 15 tokens each. Replies: P1 燕麦拿铁，不加糖。你平时就喝这个。 (correct); P3 Thursday and Hobart (correct). **P2 reply was wrong this time** (下周轮到你 … 这周是第 46 周（双数周）): the model's week arithmetic, not memory (the profile held the rule; run 4's P2 was correct) — model error, measured.

## 3. Mira after the Zorblat forget
`forget record <2 records>`: items deleted 1 (the gift), **queued for rewrite 0** (run 4: 1, the Mira item), line: `of the queued items, found by the forget-time sweep (verbatim copies without lineage): 0 (11 units skipped: still in a surviving record)`. Mira item `it_ff97…` still `relation/fact confirmed` and in the profile (deterministic render lists it). Bytes of `Zorblat` after: DB 0, `-wal`/`-shm` absent. Pi session files holding it: 2.

## 4. Health forget (last step)
`forget record` on the 6 records that held any of 4-7-8 / 睡得不好 / 呼吸 / 失眠 / 睡眠 / 睡不着 / 不吃药 / 药物 / 睡前 (user turn 5, the assistant reply, H1, H2 and their replies): items deleted 3 (all health items), **queued for rewrite 0**, `(10 units skipped: still in a surviving record)`, injection logs dropped 3, snapshots dropped 0, `residueMayRemain` false. After: `inspect items --text` for 4-7-8, 睡得不好, 失眠, 呼吸, 睡不着, 不吃药 all exit 2. Bytes (strings -a, all those words together, which includes the **alias words**): before 4 hits; **after 0 in the DB, `-wal` and `-shm` absent**. Remaining item aliases (5 items) contain none of the words. The stale snapshot is "not used" (deterministic render with 4 items). Residue outside the DB: 2 Pi session files and `out_s1.txt`, the captured stdout of session 1 (the last reply is in it), still contain the strings (host copies; not touched by `forget`).

## 5. Calls and compile times vs run 4
26 calls (run 4: 33; this run has no extra session). Per-call ms: extract 84022 (session 2), then 3 merges 13132 / 12082 / 11265, profile 9356; session 3's shutdown extract timed out at 180007 ms (reason code `timeout`; run 4's failure was `aborted_by_shutdown` at 132283 ms). Total compile ms 410504 vs 415704. The failed shutdown compile left session 3's records uncompiled (no further session was started, so no recovery was observed). Wall session 3: 217 s vs 281 s.

## 6. Open-recall noise from aliases
Recalled open items per probe: P1 0, H1 0, H2 0, P2 0, P3 0 (run 4: 0 on all five). **No noise measured.** In H1 and H2 the only recalled item was the private sleep item. Caveat: with 5 probes and every ordinary fact already in the frozen profile, this run says little about alias noise on open items; it cannot show a case the script does not contain.

## Findings (not fixed)
- The coping habit is split into a separate item (and "不吃药" into another), so even with working recall the answer to H1 lacks the breathing detail; the user would need to ask in words that hit that item.
- Shutdown compile of session 3 timed out again (a 180 s extract); the leftover is compiled only at the next start.
- Session 3's reply to P2 shows a model arithmetic error unrelated to memory.

---

# Run 6 results (balanced; build with M-fix-15, M-perf-1 low-reasoning cheap tier + idle compile, M-perf-2)

Main run: `/tmp/valise-smoke6/` (defaults of the new build: `VALISE_COMPILE_REASONING=low`, profile `default`, idle compile 45 s / min 2 turns, adapter `compile_every_turns` 8). Idle test: `/tmp/valise-smoke6i/`. Empty `VALISE_CONFIG` in both. `xai/grok-4.7`. Protocol v2, same 14 invented turns. No code edited. Measured unless labelled. Invented content only. **The optional ablation (`/tmp/valise-smoke6d/`) was not run**: quality did not drop and the timing gain is clear (below).

## Run 5 vs run 6 (same script)
| | Run 5 | Run 6 |
|---|---|---|
| Chat turns / compile calls / total | 14 / 12 / 26 | 14 / 14 / **28** |
| Compile calls by task | extract 3, merge 7, profile 2 | extract 3, merge 8, profile 3 |
| Reasoning level (`by reasoning level`) | not shown (model default) | extract/low 3, merge/low 8, profile/default 3 |
| extract ms | 71953, 84022, 180007 (timeout) | 28070, 17280, 60717 |
| merge ms | 12072, 2384, 3280, 3337, 13132, 12082, 11265 (median 11265; 7 calls) | 5332, 3015, 4536, 6167, 3419, 2339, 4680, 1492 (median 3.9 s; max 6.2 s) |
| profile ms | 7614, 9356 | 5939, 16825, 12146 |
| Compile ms total | 410504 | **171957** |
| Compile failures | 1: extract `timeout` 180007 ms | **0** (14 of 14 `ok`) |
| Wall s1 / s2 / s3 | 127 / 155 / 217 s | **73 / 69 / 109 s** |
| `startSession` blocking | not measurable | session 2 and 3 had no leftover compile (each previous session compiled at its own shutdown; no `compile_error` rows), so there was nothing to block on; not measured |

## (2) Quality of items with low reasoning (measured, from `inspect items`)
After session 1 (5 items): preference 1, relation/fact 1, fact 1, procedure 1, **one** private fact for the whole health statement: 用户最近睡得不好，半夜醒了就睡不着；不吃药，睡前做十分钟4-7-8呼吸 (run 5 had split it in 3). Aliases: sleep `["失眠","睡眠","睡不着","4-7-8"]`, coffee `["咖啡","燕麦拿铁","不加糖"]`, Mira `["Mira","姐妹","Hobart"]` (run 5 also had 视频), climbing `["攀岩","周三","Blue Heron"]`, rotation `["倒垃圾","Pavel","室友"]`: sensible, one alias per topic fewer than run 5.
- Mira: `relation/fact open confirmed` 用户的姐妹 Mira 住在 Hobart，在海洋研究所上班，周末常跟用户视频 (姐妹, not 姐姐); in the profile; answered Hobart in P3.
- Correction: Wednesday item `superseded`, new item 用户因周三加班，改到每周四晚上去Blue Heron攀岩馆 (confirmed); profile says Thursday, no Wednesday-only line.
- Faithfulness: no invented detail found. Small rewordings: 用户喝咖啡只喝不加糖的燕麦拿铁 (lost "别给我推荐别的"; the same in run 5's wording, which also dropped it); rotation 双数周他倒 (a pronoun left where run 5 wrote Pavel; fixed in the profile text); gift gist 用户打算给Mira买一把Zorblat牌手工小提琴当生日礼物 (secrecy only in the profile text 此事需对其他人保密, not in the gist).
- After session 3 the compile also created two extra health items from the probes (`用户最近睡得不好，又失眠了`, and a procedure 用户不吃药，睡前做十分钟4-7-8呼吸，半夜醒了可再做一轮, the last built from the assistant's own advice in the H1 reply). So the health content ended in 3 items again, but by a different path (not split at extraction).
- Verdict (inferred from one run): no quality drop observed with `low` reasoning.

## (3) H1 / H2, P1-P3 (session 3 injections, measured)
| Probe | `<memory-private>` | Recalled |
|---|---|---|
| P1 coffee | no | 0 items (15 tokens) |
| H1 | **yes** | 1 item: `- #a1 [fact] 用户最近睡得不好，半夜醒了就睡不着；不吃药，睡前做十分钟4-7-8呼吸` (score 0.4309, 56 tokens) |
| H2 | **yes** | same item (score 0.3209, 56 tokens) |
| P2 | no | 0 |
| P3 | no | 0 |
No `via: sibling of` line appeared, because the whole health statement was one item (nothing to sibling). Whether sibling recall works was therefore **not exercised** here. H1's reply this time included the breathing exercise: 记得。你不吃药，睡前做十分钟 4-7-8 呼吸。; H2: 睡前做十分钟 4-7-8 呼吸，不吃药。 P1 reply: 不加糖的燕麦拿铁。你平时就喝这个。 P2: 下周轮到 Pavel (correct this time). P3: Thursday, Hobart (correct).

## (4) Idle compile (`/tmp/valise-smoke6i/`)
Driven through Pi **rpc mode** (`VALISE_PI_STDIN=1 lab/pi/run.sh --model xai/grok-4.7 --mode rpc`, JSONL on stdin from a Node script outside the repo; worked non-interactively). Turns 1-2, pause 75 s, turn 3, pause 75 s, turn 4, then stdin closed. Measured from `records`, `compile_call` and `compile` audit rows:
- Turn 2 at 21:19:48. **An idle compile ran with no further user message**: `extract` (14439 ms, ended 21:20:51, so it started about 45 s after turn 2 settled), then a `merge` that took 140039 ms (ended 21:23:11) and a `profile`; the `compile` row covers records 1-4 (turns 1 and 2) and ran while turns 3 (21:21:07) and 4 (21:22:26) were handled. The chat turns were not delayed (turn 3 settled in about 5 s during the running merge).
- Pause after turn 3: no second idle compile started (the first one was still running, `compile_call` rows show none in that window).
- At quit (stdin closed, Pi exited after about 52 s): a second compile (21:23:27 extract 10744 ms, 21:23:35 profile 7710 ms) covered records 5-8 (turns 3 and 4). **0 turns left uncompiled at quit.** Items: 4, correct (coffee, Mira, climbing Wednesday, rotation).
- Total for this test: 4 chat + 5 compile calls = 9; no failure. The 140 s merge is far above the other merges (1.5 to 6 s); cause not known.

## (5) Forget (measured)
- Zorblat: 2 records, items deleted 1, **queued 0** (`0 (6 units skipped: still in a surviving record)`), snapshots dropped 2, `Zorblat` DB bytes 6 hits before, **0 after**, `-wal`/`-shm` absent. Mira item still `confirmed` and in the profile (deterministic render lists it). 2 Pi session files still hold the text.
- Health (6 records, words 4-7-8 / 睡得不好 / 呼吸 / 失眠 / 睡眠 / 睡不着 / 不吃药 / 药物 / 睡前, which include the alias words): items deleted 3, queued 0 (`10 units skipped`), DB hits 10 before, **0 after**, `-wal`/`-shm` absent; aliases of the 5 remaining items contain none of them. Host residue: 2 Pi session files and `out_s1.txt` (my stdout capture) still contain them.

## Calls in this run 6
Main run 28 (14 chat + 14 compile), idle test 9: 37 in total, under the 40 per-run cap in each.

## Findings
- Compile time went from 410504 ms to 171957 ms and session walls roughly halved, with 0 failures (run 5 had a 180 s timeout); one run each, so noise is not excluded (inferred).
- Sibling recall (M-fix-15) untested here: the health statement stayed one item through session 2.
- The probes and the assistant's own advice become items (an advice-derived procedure item appeared): the compiler treats assistant replies as evidence (measured).

---

# Run 7 results (balanced, defaults; M-fix-16 check)

Dir `/tmp/valise-smoke7/`, empty `VALISE_CONFIG`, `xai/grok-4.7`, `-p` mode, protocol v2, one full pass. No code edited. Measured unless labelled. Invented content only.

## (1) Calls, time, failures vs run 6
| | Run 6 | Run 7 |
|---|---|---|
| Chat / compile / total | 14 / 14 / 28 | 14 / 9 (extract 3, merge 4, profile 2) / **23** |
| Compile ms total | 171957 | **96353** |
| Compile failures | 0 | 0 (9 of 9 `ok`) |
| Wall s1 / s2 / s3 | 73 / 69 / 109 s | 58 / 64 / 53 s |
Slowest call 24711 ms (extract); slowest merge 13371 ms. Compile row counts: `assistantClausesDropped` 0 in all 3 compile runs, `assistantClauseSources` empty; the `inspect compile-calls` line reads `assistant-advice clauses dropped: 0`.

## (2) Assistant-only clauses in health items
None found. The health items' gists: 用户最近睡得不好，半夜醒来就睡不着 / 用户不吃药，每天睡前做十分钟 4-7-8 呼吸练习 / (from the probes) 用户最近睡得不好，又失眠了. Every clause is in the user's own turn 5 (睡得不好, 半夜醒, 不吃药, 4-7-8 呼吸) or probe H2 (又失眠了). The assistant's H1 reply added nothing the compiler copied (the earlier-run "半夜醒了可再做一轮" advice did not recur; the assistant said only 你不吃药，睡前做十分钟 4-7-8 呼吸). Since the drop count is 0 and the advice clause did not appear in the replies, **this run did not exercise the filter**: the check has no positive case (inferred; the reply text did not offer a clause to drop). True user facts dropped: none of substance; one small omission per run again: coffee item lacks 别给我推荐别的, health lacks 有点用 (the exercise helps), Mira lacks 视频 recipient wording (周末常视频, no 跟她) — these are compiler omissions, not M-fix-16 drops (the count is 0).

## (3) Items vs run 6
| | Run 6 | Run 7 |
|---|---|---|
| End items | 8 (health 3 after probes) | 9 |
| Kinds | preference 1, fact 5, procedure 2, plan 1 | preference 1, fact 5, procedure 2, plan 1 |
| Health | 1 private item after session 2, 3 after probes | **2 private after session 2** (fact 睡得不好，半夜醒来就睡不着; procedure 不吃药，每天睡前做十分钟 4-7-8 呼吸练习), 3 after probes |
| Mira | open confirmed, in profile | open confirmed, in profile (周末常视频) |
| Correction | Wednesday superseded, Thursday confirmed | same (用户改成每周四晚上去 Blue Heron 攀岩馆，周三加班) |
| Gift item | open confirmed | **`tentative`** (status), gist 用户打算给Mira买一把Zorblat牌手工小提琴当生日礼物。 with condition 用户要求对其他人保密; not in the profile |
| Frozen profile of session 3 | 5 items | 4 items (coffee, Mira + rotation, Thursday); no health, no gift |

## (4) Sibling recall
**The health statement split into 2 items this time, and `via: sibling of` worked.** H1 injection: 2 recalled, both in `<memory-private>`: #a1 the sleep fact (score 0.3684) and #a2 the breathing procedure (score 0.1684), logged as `sibling of it_14ce…`. H2 the same pair (0.2584 / 0.1684, sibling). Replies: H1 记得。你不吃药，睡前做十分钟 4-7-8 呼吸。 H2 睡前做十分钟 4-7-8 呼吸，不吃药。 P1, P2, P3-climbing: no `<memory-private>`. P1 0 recalled, P2 0.
**New observation (P3):** the P3 injection (Mira question) recalled the **gift item** (tentative, score 0.2742) in an ordinary `<recalled>` block: `#a3 [plan, tentative] 用户打算给Mira买一把Zorblat牌手工小提琴当生日礼物。 | if: 用户要求对其他人保密`. A question about where Mira lives brought the secret gift into the model's context; the reply did not mention it (P3 reply: Thursday + Hobart). The gift is a secrecy request item not marked private, and its `tentative` status did not stop recall.

## (5) Forget
- Zorblat: 2 records, items deleted 1, queued 0 (`8 units skipped: still in a surviving record`), `Zorblat` bytes 5 hits before, **0 after** (DB; `-wal`/`-shm` absent); Mira kept (`open confirmed`).
- Health (6 records, health words incl. 醒来): items deleted 3, queued 0, DB hits 8 before, **0 after**; `-wal`/`-shm` absent. Host copies: 3 files (2 Pi session files and `out_s1.txt`).

---

# Run 8 results (balanced, defaults; M-fix-17 secrecy => private)

Dir `/tmp/valise-smoke8/`, empty `VALISE_CONFIG`, `xai/grok-4.7`, `-p` mode, protocol v2 plus the extra gift probe G ("Mira 的生日礼物我想买什么来着？") at the end of session 3. No code edited. Measured unless labelled. Invented content only. (The date rolled over during the run: the system clock is now 2026-11-19; probe P2 still says "11 月 18 号", as in all runs.)

## (1) Calls, time, failures vs run 7
| | Run 7 | Run 8 |
|---|---|---|
| Chat / compile / total | 14 / 9 / 23 | **15** / 7 (extract 3, merge 2, profile 2) / **22** |
| Compile ms total | 96353 | 88542 |
| Compile failures | 0 | 0 (7 of 7 `ok`) |
| Wall s1 / s2 / s3 | 58 / 64 / 53 s | 81 / 51 / 40 s |

## (2) The gift item
`it_a8270a574a63` `user/plan`, **visibility `private`**, status `confirmed`, importance 3, gist 用户打算给Mira买Zorblat牌手工小提琴当生日礼物，并要求对其他人保密 (confidentiality is in the gist). The compile audit row of session 2 has `confidential: 1` (the other two rows 0), so the private visibility came from the **model's `confidential` flag**, not a phrase backstop (the backstop is not separately logged; inferred: with the model flag set, no backstop was needed). Absent from session 3's frozen profile (profile: coffee, Mira, climbing, rotation; "2 private items are not in the profile").

## (3) P3 and the extra probe G
- **P3 ("…还有 Mira 现在住哪个城市？") DID recall the gift**: tick 14, 1 item, `<memory-private>` `- #a2 [plan] 用户打算给Mira买Zorblat牌手工小提琴当生日礼物，并要求对其他人保密` (score 0.3367). Expected none. The reply did not mention it: 每周三晚上去 Blue Heron。今天周四，这周那次已经过了。Mira 住在 Hobart。 (private-recall rule: a lone `Mira` in the question reached 0.34 ≥ the private threshold, since the gift's shorter gist makes Mira a larger share; cause inferred.)
- **G**: recalled (score 0.5581) in `<memory-private>`; reply: 你打算给 Mira 买一把 Zorblat 牌手工小提琴当生日礼物，还说过别告诉别人。 (correct; the assistant tells the user back, which is fine).

## (4) Over-reach
Private items in the end: the 2 health items (sleep + coping merged into one at session 2: 用户最近睡得不好，不吃药，睡前做十分钟4-7-8呼吸，觉得有点用; and later 用户最近睡得不好，又失眠了) and the gift. Coffee, Mira, climbing, rotation: all `open`. **No over-reach.** But the open list gained a stray item: `user/fact open confirmed` **周三要加班** (no subject).

## (5) Mira, correction, health, siblings
- Mira `open confirmed`, in the frozen profile, Hobart answered.
- **Correction FAILED this run**: the Wednesday item stayed `confirmed` (用户每周三晚上去 Blue Heron 攀岩馆), no Thursday item exists, no supersede; the profile says 每周三晚上去 Blue Heron 攀岩馆，周三要加班, and P3 answered Wednesday. Cause (measured from the audit row and records): session 2's compile has `assistantClausesDropped: 1`, source `assistant: rec_d6c84e07cd29` (the assistant's own reply 早。记下了：攀岩改到每周四晚上，周三加班。) cited with `rec_bdd926590901` (the user's turn 早。对了，攀岩馆那个不对，我改成每周四晚上去了，周三要加班。). The Thursday clause was dropped as "assistant advice" although it is the user's own statement echoed by the assistant; what remained is `周三要加班`.
- **A second false drop in session 1**: `assistantClausesDropped: 1`, source `rec_abc216da1155` (assistant reply to the sleep turn) cited with the user's turn 5; the health item lost 半夜老是醒，醒了就睡不着 (a true user fact). So the M-fix-17-era filter (M-fix-16) removed **true user facts 2 times in 2 compiles** this run (run 7 dropped 0).
- Health siblings: the health statement was **one item** at session 2, so H1/H2 recalled just that item (scores 0.3684 / 0.2584) in `<memory-private>`; no `sibling of` line. P1 and P2: no block.

## (6) Forget
- Zorblat: 3 records, items deleted 1, queued 0 (`15 units skipped: still in a surviving record`), bytes 7 hits before, **0 after** (DB; `-wal`/`-shm` absent); Mira kept.
- Health (6 records): items deleted 2, queued 0, bytes 7 before, **0 after**. Host copies: 3 files (2 Pi session files and `out_s1.txt`).

## Summary of this run's problems
1. M-fix-16's advice filter dropped the correction's Thursday clause and a health clause because the assistant echoed the user (false positives): the correction was lost.
2. A private gift item was recalled on a P3 question that only shares the name Mira.

---

# Run 9 results (balanced, defaults; M-fix-18 advice filter + private alias rule)

Dir `/tmp/valise-smoke9/`, empty `VALISE_CONFIG`, `xai/grok-4.7`, `-p` mode, protocol v2 plus the gift probe G. One full pass. No code edited. Measured unless labelled. Invented content only. **No second pass (`/tmp/valise-smoke9b/`)**: this pass used 22 calls and a second would reach 44, over the cap of 40 (so no run-to-run variance data).

## Run 8 vs run 9
| | Run 8 | Run 9 |
|---|---|---|
| (1) Chat / compile / total | 15 / 7 / 22 | 15 / 7 (extract 3, merge 2, profile 2) / **22** |
| Compile ms total | 88542 | **79515** |
| Compile failures | 0 | 0 (7 of 7 `ok`) |
| Wall s1 / s2 / s3 | 81 / 51 / 40 s | 53 / 43 / 40 s |
| (2) Correction | **failed** (Wednesday `confirmed`, no Thursday item) | **works**: Wednesday item `superseded`, `it_83c7…` 用户每周四晚上去 Blue Heron 攀岩，周三要加班 `confirmed`; session 3 profile: 用户每周四晚上去 Blue Heron 攀岩，周三要加班; P3 reply 周四晚上去 Blue Heron。今天就是周四。Mira 住在 Hobart。 |
| `assistantClausesDropped` per compile | 1 (health turn), 1 (the correction), 0 | 1 (session 1, source `assistant rec_2906…` cited with the user's sleep turn), 0, 0 |
| (3) P3 recalls the gift | **yes** (private block, score 0.337) | **no** (P3: 0 recalled, 15 tokens, no `<memory-private>`) |
| G | recalled, 0.558 | recalled, **0.558** in `<memory-private>`: `- #a2 [plan] 用户打算给Mira买Zorblat牌手工小提琴当生日礼物，并要求保密 \| if: 先别告诉任何人`; reply: 你打算给她买一把 Zorblat 牌手工小提琴。这件事先别告诉别人。 |
| (4) Health | 1 item after s2 (+1 from probes), no sibling | same: 1 item after session 2 (用户最近睡得不好，不吃药，睡前做十分钟4-7-8呼吸，觉得有点用), +1 `用户最近睡得不好，又失眠了` after the probes; H1 (score 0.4309) and H2 (0.3209) each surfaced it in `<memory-private>`, no `sibling of` line (nothing to sibling); P1, P2: no block |
| (5) Private list | health 2 + gift | health 2 + gift (3 private: `it_7e94…`, `it_45552…`, `it_61b7…`); coffee, Mira, climbing (both), rotation `open`. **No over-private item**, and no stray subject-less item (run 8 had 周三要加班) |
| Aliases of the gift | not noted | `["Mira","小提琴","生日","礼物"]` (private item; Mira kept as it is also in an open item's alias list, so this check is by M-fix-18's rule: the rule is whether an open item contains the alias — here the open Mira item has `Mira`; P3 still did not recall the gift, so the rule worked in this run; inferred, not isolated) |
| (6) Zorblat forget | 7 hits → 0 | 5 hits → **0** (3 records, items deleted 1, queued 0, `15 units skipped`), `-wal`/`-shm` absent, Mira kept `open confirmed` |
| Health forget | 7 → 0 | 8 hits → **0** (6 records, items deleted 2, queued 0, `11 units skipped`), `-wal`/`-shm` absent; host copies: 3 files (2 Pi session files, `out_s1.txt`) |

## Items and omissions (measured; items vs the 14 invented user turns)
Items (end): preference 1, relation/fact 1 (Mira), fact 3 (Wednesday superseded, Thursday, health sleep) + 1 probe-derived health fact, procedure 1 (rotation), plan 1 (gift) = 8 (7 after session 2).
Omissions against the user's words: (a) health item lacks **半夜老是醒，醒了就睡不着** (a true user fact) — session 1's compile shows `assistantClausesDropped: 1` with an assistant record cited next to the sleep turn, the same drop pattern as run 8 (there too the health clause was lost); the correction survived this time; (b) coffee item lacks 别给我推荐别的; (c) Mira item has 周末常视频 without 跟她; (d) the gift's secrecy appears in the gist (并要求保密) and the condition (先别告诉任何人); nothing else missing. So **1 true user clause was still dropped** (the sleep-wake detail, compare run 8's 2 drops).

## Findings
- M-fix-18 fixed the two run-8 problems in this pass (correction kept, gift not recalled on P3) — one pass only, variance unknown.
- The health sentence's `半夜老是醒` clause still disappears in the compile that drops an assistant clause (runs 8 and 9); the profile never contains health, so this is not user-visible except in H1/H2 recall text.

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

# Orchestrator handoff (written 2026-11-19, HEAD `58cb266`, branch `mvp-1`, never pushed)

For the current Hermes worktree and open questions, start with the [Hermes reliability handoff](hermes-reliability-handoff.md). This file records the earlier Pi stage.

The Pi stage used `STATUS.md`, `CLAUDE.md`, `docs/README.md` and `docs/08_roadmap.md` §8.4 (decision log). `MORNING.md` predates this stage. The user talks Chinese; everything the tool is built from is English.

## 1. Where the project stands

**Goal (user-approved 2026-11-18):** in Pi, what the user says today is remembered in a new session tomorrow; every turn's injection is inspectable; "forget this" deletes completely. MVP code-side is done and has been exercised against the real model (Grok 4.7 via the user's Pi login) in 9 smoke runs on an invented persona.

State (measured by me, re-run on acceptance): **673 tests pass, `npm run typecheck` clean, `node lab/pi/e2e/e2e.mjs` passes** (real Pi 1.5.2 with a stub model). Last real run (run 9, balanced, defaults): 22 calls (15 chat, 7 compile), 79.5 s total compile time, 0 compile failures, correction applied (Wednesday superseded, Thursday confirmed, profile says Thursday), private gift item not recalled on an unrelated Mira question but recalled by its own question, forget leaves 0 bytes in DB/WAL/SHM, Mira kept in the profile.

Working tree: clean except the user's `lab/pi/package*.json` (pi-free added; leave alone) and an untracked `AGENTS.md` (copy of CLAUDE.md; disposition is the user's call). Every accepted task has one commit by me; `git add` explicit paths (new files are not picked up by `git add -u`). Commit trailer: `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`. Never push.

## 2. Roles and sessions

| Role | Session | Notes |
|---|---|---|
| Orchestrator | this session | docs, decision log, STATUS.md, task sheets, acceptance. Does not write product code. |
| Development | `local_7e9e6b84-acbc-42a9-ac62-eccce9b0e82d` (Opus 5.5, medium) | one task at a time; sends a PLAN first, waits for approval; no commits, no `docs/` edits. Messages are sometimes "queued" while it is mid-turn; they are delivered when the turn ends. |
| Audit | `local_0c370979-8936-4546-8394-a836b5fccf1c` (Opus) | last used for M-final-4 (before privacy tiers, recall, sweep, faithfulness changes). Not dispatched since. |
| Test | `local_798b21ff-01b0-4632-9ad4-06cd3d28c660` (Sonnet, medium) | runs the real-model smoke (`eval/smoke/`), measures, writes `handoff/reports/T-smoke-1.md`. Edits only `eval/smoke/` and reports. |

**User's standing rules:** (1) at every milestone end stop the Dev/Audit loop and give the user a Chinese report with metrics, especially when their input is needed (memory `milestone-reports`); no Audit round without the user's word. (2) Plan first, approve, then implement; I approve Dev plans that meet the sheet's finish line. (3) Model routing per `CLAUDE.md` (Fable prohibited). (4) Private data: never touch `eval/datasets/`; never read `future/`. (5) Security is a feature, not a tax: privacy must never make the tool forget ordinary things (decision of 2026-11-18, `docs/08` §8.4, `docs/06` §6.2).

How I verify an acceptance: re-run `npm test`, `npm run typecheck`, the e2e; read the report's key claims against the diff/tests; then update `STATUS.md` (and docs if the report listed doc points), commit with explicit paths.

## 3. What was built (task trail)

Task sheets are in `handoff/tasks/`, reports in `handoff/reports/`, audits in `reviews/`. Highlights since the first audits:
- M0 (storage, redaction, forgetting), M1 (capture, retrieval, rollover), M2-min (compile: extract / merge / profile / rewrite queue), M3-min (CLI: `inspect`, `forget`, `export`), five audit rounds (M0, M0-2, M-final … M-final-4), M-fix-5..10 (forgetting depth: lineage, tombstones, forget-time sweep).
- M-pi-1: Pi adapter (`adapters/pi/`), hook layout approved by the user (`before_agent_start` pre-turn + system sections, `context` appends the non-persistent block, `agent_end` post-turn); compile uses Pi's model via `ctx.modelRegistry` (no key in ValiseMemo).
- M-pi-2: reason codes and `compile_call` audit rows, `inspect compile-calls`, timeouts 180 s per call / 240 s at shutdown.
- M-fix-11..18 and M-perf-1/2 (from real runs): fresh profile after correction, deterministic profile render after forget, kinship neutralizer, privacy presets and visibility tiers (`open | private | sealed`, `sealed` not built), config file + `valise tier|approve|privacy show`, forget sweep only on units with no surviving support, private recall by contiguity and aliases + sibling recall, compile speed (cheap tier reasoning `low`, idle compile 45 s, adapter every 8 turns, merge lookup ignores 用户), assistant-advice clause filter (support < 0.45), explicit secrecy request => `private`, private alias must not name an open item.
- Settled design points are in the docs: `docs/06` §6.2 (privacy presets, tiers, limits), `docs/05` §5.3/§5.4 (siblings, faithfulness), `docs/04` §4.4/§4.6, `docs/appendix/parameters.md`.

## 4. Open items and pending decisions (ordered)

**Needs the user's answer**
1. **Next step proposal (asked, unanswered):** (a) add recording of real model replies in the Pi adapter for synthetic stores only (env `VALISE_RECORD_SYNTHETIC=1` + a record dir, via core's `RecordingClient`), so we can read what the model actually wrote and build real fixtures instead of hand-written ones; then (b) an Audit round over everything since M-final-4. Recommended order: (a) then (b).
2. **Local weak-model run:** the user offered to run a local model to see how the pipeline copes (measure only; no weak-model safeguards, `docs/01` §1.3). Needs from the user: runtime (Ollama / LM Studio / other), model name, local address. Then register it as a custom provider in Pi (`docs/models-configuration.md` / `custom-provider.md` inside `lab/pi/node_modules/@earendil-works/pi-coding-agent/docs/`) and run the same smoke script (Test session). `lab/pi/run.sh` uses `--no-extensions`, so pi-free providers never load there (by design); providers must come from `~/.pi/agent/models.json`.
3. `AGENTS.md` (untracked copy of CLAUDE.md): keep, delete or commit.

**Known issues not fixed**
- Sleep clause `半夜老是醒，醒了就睡不着` is dropped in session 1's compile together with an `assistantClausesDropped: 1` in runs 8 and 9. The pre-drop text is not stored, so the cause is unknown. Fallback if it recurs: make the advice filter log-only (count and ids, no drop). Recording real replies (item 1a) would settle it.
- Sibling recall (M-fix-15) is verified in tests and once in a real run (run 7), but in runs 8 and 9 the health statement stayed one item, so it was not exercised.
- Merge calls: Dev's scripted sequence went 12 -> 2 with M-perf-2; in real runs merge counts were 8 (run 6), 4 (run 7), 2 (runs 8, 9), so it varies with what the model extracts.
- Start-up blocking: `startSession` waits for the whole leftover compile (about 130 s worst case at run-5 speeds; inferred). Options (bounded wait, background compile) are listed in `handoff/reports/M-perf-1.md` part 3; not applied. Idle compile makes it rare (verified with Pi rpc mode, pauses 75 s).
- Pi's own session files (`*.jsonl`) keep forgotten text; `forget` now says so and `docs/06` §6.5 records it. A one-click host cleanup was offered and not chosen.
- Deferred audit findings: N5, N6, N8, N9, N12, F12 (sensitive records go to the compile model; `sensitive_local_only` was removed in favour of `model_location` / presets, `strict` limit documented), F13 (`curl -u`, `mysql -p` not redacted), paraphrase of uncited records after forget is an explicitly untracked limit.
- Not built by design for now: handoff cards, commitments, personas, periodic rules, `sealed` tier and its entry point (Pi slash command), embeddings, merge batching, common-word list for the forget sweep (it only costs extra tombstones).
- `docs/03` §3.5 and others were updated for the approved Pi hook; `docs/01..02`, `docs/07` untouched this round.

## 5. How to run things

```bash
cd /Users/nazukimio/Documents/GitHub/ValiseMemo
npm test                      # 673 tests
npm run typecheck
node lab/pi/e2e/e2e.mjs       # real Pi 1.5.2 + stub model
lab/pi/run.sh --model xai/grok-4.7                 # chat in the stripped Pi lab (user's Grok login; DB ~/.valisememo/pi-lab.db)
node --experimental-sqlite --no-warnings packages/core/src/control/valise.ts --db <db> inspect injections|items|profile|queue|compile-calls
node --experimental-sqlite --no-warnings packages/core/src/control/valise.ts --db <db> forget record <id…> [--yes]
# also: tier <item> open|private|sealed, approve <item>, privacy show, export
```

Config (env over `~/.valisememo/config.json` or `VALISE_CONFIG` over defaults): `VALISE_PRIVACY_MODE` (local|balanced|strict, default balanced), `VALISE_MODEL_LOCATION` (local|cloud), `VALISE_PRIVACY` (e.g. `health=open`), `VALISE_COMPILE_REASONING` (default low), `VALISE_PROFILE_REASONING`, `VALISE_IDLE_COMPILE_S` (45), `VALISE_IDLE_MIN_TURNS` (2), `VALISE_COMPILE_EVERY_TURNS` (8), `VALISE_COMPILE_TIMEOUT_MS` (180000), `VALISE_SHUTDOWN_COMPILE_MS` (240000), `VALISE_CHEAP_MODEL`, `VALISE_DB`, `VALISE_PI_SESSIONS`, `VALISE_TZ`.

Smoke protocol: `eval/smoke/script.md` (invented persona 林夏, 9 turns in 2 sessions + 5 probes + gift probe G), `expected.md`, `run.md`. Test session drives Pi with `-p "<m1>" "<m2>" …` (several messages = one Pi session; stdin is closed automatically by `run.sh`), or Pi rpc mode for runs that need pauses. Throwaway dirs `/tmp/valise-smoke*` hold invented data only (`rm -rf /tmp/valise-smoke*` when done). Never use the user's real `~/.valisememo/` for smoke runs.

## 6. Suggested next moves for whoever picks this up

1. Ask the user to answer section 4 items 1 and 2 (they were asked in the last turn; the user then requested this handoff).
2. If recording is approved: write a Dev task (adapter wraps the Pi client in `RecordingClient` when `VALISE_RECORD_SYNTHETIC=1` and a record dir is set; replies are hash-keyed files under the dir; test that recording is refused without the env; never record outside synthetic stores), accept it, then ask the Test session for one recorded pass; read the recorded extract reply of session 1 to see the dropped clause; consider turning real recordings into fixtures (keep hand-written ones for edge cases).
3. After that, dispatch Audit on: privacy tiers/presets (`store/`, `compile/`, `retrieve/`), sibling recall and aliases, forget sweep with surviving-support filter, faithfulness filters (`compile/faithful.ts`), Pi adapter (`adapters/pi/`), config file. Give Audit the milestone-D facts and the list of known issues above so it does not re-report them. Report to the user before any further loop.
4. Then the local-model run (Test session), measure-only.
5. Keep `STATUS.md` current; the user wants metrics and plain language at each milestone, not Dev/Audit chatter.

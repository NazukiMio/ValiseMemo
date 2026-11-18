# M-pi-1: wire the Pi adapter end to end (hooks, compile through Pi's model, smoke run)

Role: dev. Report to `handoff/reports/M-pi-1.md`. Do not commit.
Suggested: Opus, medium. Plan first and wait for approval before editing.
Depends on: M-fix-10 accepted. Decision approved by the user 2026-11-18 (Pi hook; compile uses the host's model).

## Goal

In the stripped Pi lab, with the user's real Grok login: what the user says in one Pi session is compiled into items, and a new Pi session's first injection contains them. Every turn's injection is viewable with `/memory`. `forget` removes it with 0 residue.

## Scope

1. Commit-ready `adapters/pi/index.ts` (it is the draft that was measured in M1-1): keep the hook layout (`before_agent_start` pre-turn work and system sections, `context` appends the non-persistent block, `agent_end` post-turn).
2. Replace `preTurn`/`sessionStart` with the compile-aware `turn`/`startSession` from `packages/core/src/hooks.ts`. Handle a rollover inside `turn` (new session id, new handles; the frozen profile of the new logical session must reach the system prompt from the next turn on).
3. Model bridge: a `ModelClient` implemented over `ctx.modelRegistry.complete(model, context, options)` (docs: `extensions.md`, "ctx.modelRegistry"). Use Pi's active model for the `main` tier and the same model for `cheap` unless the config names another. No key, token or auth file is read by our code; Pi resolves auth. Failure (quota, network) is a compile error row as today and never reaches the chat; compile retries later per the existing watermark rules. Keep `OpenAICompatibleClient` unchanged.
4. Compile at `session_shutdown` too if the model is still reachable (best effort, bounded by a timeout), so closing Pi and opening it tomorrow works without waiting for idle rollover.
5. Do not record or dump model replies for this run (`RecordingRefused` stays). The smoke store is invented data in a throwaway DB (`VALISE_DB` outside `~/.valisememo/pi-lab.db`).
6. `lab/pi/e2e/` stays a drafts directory; extend it only if it helps the tests below.

## Done when

- `npm test` and `npm run typecheck` pass; new tests cover the bridge with a fake registry (success, quota error, malformed JSON, abort) and the rollover-inside-turn path.
- Existing e2e (`node lab/pi/e2e/e2e.mjs`, stub model) still passes with the compile-aware adapter.
- **Smoke run with the real model** (user's Grok through Pi), budget: stop after 15 model calls in total or at the first quota error, whichever is first. Script: an invented persona, about 8 user turns across 2 sessions (a preference, a correction, a fact, a rotation rule, one thing to forget), then a fresh session. Report, as measured numbers: calls made, tokens if Pi exposes them, items created (by kind), how many of the invented facts landed correctly / wrongly / not at all, whether the second session's first injection contained them, forget residue bytes, wall time. Quote only invented content.
- If a quota error stops the run, say so in the report and stop; the user will add a custom provider.
- Report lists anything in docs/03, 05 that the real run contradicted. Do not edit docs/.

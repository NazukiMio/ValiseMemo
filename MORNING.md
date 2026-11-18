# Morning notes

Updated by the orchestrator, overnight 2026-11-18. Branch `mvp-1` (not pushed). All numbers below were re-run by me unless marked otherwise.

## State in one paragraph

Core of the MVP exists and passes: **397 tests, typecheck clean**. Chat text is captured and redacted, injected as a `<memory>` block (retrieval, handles, rules, directives), logical sessions roll over, a minimal compile turns records into items and a profile (tested **only against hand-written recorded replies, never a real model**), and a CLI inspects and forgets with byte-level zero residue. What is **not** done: the Pi adapter (held for your decision below), a real Pi chat, and the real-model smoke run.

## Needs your decision (in order)

1. **Pi hook for the per-turn `<memory>` block** (docs/03 §3.5 vs Pi 1.5.2).
   - §3.5 says `before_agent_start` injects it. In Pi 1.5.2 a message returned there is saved in the session and re-sent every later turn, so old blocks pile up (contradicts 05 §5.2).
   - Development's draft (`adapters/pi/`, uncommitted): `before_agent_start` only for pre-turn work; `<memory-profile>` into the system prompt (frozen per session); `<memory now=…>` appended as the last message in the non-persistent `context` hook, so it appears exactly once.
   - Measured by Development in real Pi 1.5.2 with a local stub model (no key): 0 tools declared, tick 2, 2 injection rows, exactly one `<memory now>` block per request as the last message, profile identical across turns.
   - My view: sound. If you agree, say "approve Pi hook"; I then edit 03 §3.5 (one line), commit the adapter, and Development wires `turn()` (compile + rollover) into it.
2. **Real-model run.** Needs a provider key in your environment (`VALISE_MODEL_*` for compile; Pi's own config for chat). Nothing is configured on this machine; I did not touch credentials. Budget cap stays 5 USD.
3. **Optional, small:** Pi adds a `<cwd>` section to the system prompt (noise for a companion); say if you want it stripped.

## What was accepted (commits on `mvp-1`)

| Task | Result |
|---|---|
| M0 fixes 1-4 + re-audit | redaction rules (06 §6.2), store enforcement, forgetting with 0 residue, audit-2 findings fixed |
| M1-1 (core hooks, lab skeleton) | accepted; Pi adapter + e2e are uncommitted drafts |
| M1-2 retrieval/rendering | accepted; Chinese char-split beat trigram on a small synthetic set (optimistic, my note) |
| M1-3 core | directives, host text, rollover (fake-clock tests); Pi half waits for decision 1 |
| M2-min-1 / 1b | minimal compile + deterministic fallback so a staged directive is never lost |
| M3-min-1 | `node --experimental-sqlite --no-warnings packages/core/src/control/valise.ts --db <path> inspect\|forget\|export` |
| M1-4 (core scenarios) | 5 synthetic scenarios in `eval/scenarios/`; Pi transcript deferred |

## Audit history of the core (latest first)

- **M-final-2** (`reviews/M-final-2.md`): 0 high / 4 medium / 8 low. Code-side MVP holds (measured by Audit with scripted models: yesterday's items are in tomorrow's new session; every injection is inspectable; forget is 0 bytes including forget during an in-flight compile). The only line that does not hold is the real-model smoke run.
- M-fix-7 (accepted, 397 tests) fixed its stall/budget findings (forget no longer aborts unrelated compiles, one bad record no longer blocks compile forever, standing directives are bounded and scoped, sync `sessionStart` no longer loses compile, DST/offset edges).
- **M-final-3** (running): targeted re-check of the forget-vs-compile intersection logic changed in M-fix-7. Result will be in `reviews/M-final-3.md`; I would not run real private data before it says "holds".
- Earlier M-final (3 high) and M0 audits are closed.

Known and accepted for now: F12 (compile sends `sensitive` records to the compile model; `sensitive_local_only` is not implemented, decide before real private data), F13 (`curl -u`, `mysql -p` not redacted), N6/N8/N9/N12 (model-dependent weaknesses of the extract guards; judge them on the real-model smoke run).

## Design points worth your eye

- **Sensitive facts do not become memories yet.** Compile marks health and similar facts `sensitive`, and 06 §6.2 says they need your consent before becoming items; the consent flow is not built. So "I'm allergic to peanuts" stays a candidate and will not be remembered next session. Decide how consent should work (ask in chat? a CLI step?) before real use.

- Redaction is memory hygiene, not a security product (06 §6.2). Credentials: agent accounts are `account` items with a `secret_ref`; no vault (ideas archived in `future/`, off-limits to dev/audit).
- A user's directive survives a session rollover only through compile (M2-min-1 compiles on rollover). Handoff cards are not built.
- Fixture caveat: every compile behaviour was verified against recorded replies written by hand. Real models may extract differently; the real-model smoke is the first true test.
- Commits: I commit per accepted task, never push. `adapters/` and `lab/pi/e2e/` are intentionally uncommitted.

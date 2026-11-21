# Claude routing and staffing

The Claude counterpart of `GPT.md`. The orchestrator (this repo's coordinating Claude session) applies it when it dispatches work, sets a session's model and effort, or adds a session. Goal: keep quality while spending on the cheapest model that can meet the task's finish line.

## Staff

| Role | Default model / effort | Escalate to | When |
| --- | --- | --- | --- |
| Orchestrator | Opus / medium (user's choice) | — | Design, task sheets, acceptance, reports to the user |
| Dev | Sonnet / high | Opus / medium | Opus for multi-module changes, new subsystems, core memory behavior (`packages/core/src/{compile,retrieve,store}`), or after one rejected acceptance on Sonnet |
| Test | Sonnet / low for prescribed commands and counts; Sonnet / medium when the run needs judgment (switching models, reading discrepant evidence) | Opus / medium | Only for a diagnosis the report could not settle |
| Audit | Opus / medium | — | Formal audits stay on Opus: an audit that misses a finding costs more than the tokens |
| Helper subagents | Haiku for search, classification, summaries, judge spot-checks; Sonnet for code reading | — | Started by any role for a bounded read-only job |

Fable stays prohibited until the user lifts it.

## Rules that keep quality while routing down

1. **The finish line decides, not the label.** A task sheet names its tier. Pick the cheapest one whose finish line can be checked mechanically (tests, counts, a diff). If acceptance needs judgment about memory behavior, prompts or privacy, use Opus.
2. **Escalate once, on evidence.** If a cheaper session fails acceptance once for a capability reason (wrong design reading, a missed edge case, the same bug back), the rework goes to the next tier up. Do not retry a third time on the same tier.
3. **Acceptance is never routed down.** The orchestrator reruns tests and checks the key claims itself. The work can be cheap, the check cannot.
4. **Long, mechanical runs go cheap.** Benchmark runs, replays, count collection: Sonnet / low or Haiku helpers. Analysis of the results is a separate step on a higher tier.
5. **Judges are fixed per run.** A model that scores answers in a benchmark is set in the run config and does not change mid-run. Ten spot-checks per run by hand or by a different model.

## Adding staff

The orchestrator may add a session when it pays for itself, and says so to the user in one line with the reason:
- a second Dev when two task sheets touch disjoint paths and neither needs the other's result;
- a short-lived Test child for a fixed check, so the main Test session's context stays on its experiment series;
- a fresh Audit per formal audit when the previous context would bias it.

Each added session gets a short name, a role from this table, the task sheet, and the working checkout. It ends or is archived when its task is accepted. Record added sessions in `STATUS.md`. Two writers never share paths.

## Context hygiene

Before a session starts a stage that differs from its previous work, the orchestrator resets its conversation (the user approves each reset; the old transcript can be resumed). The brief must then be self-contained: checkout path, branch, task sheet, the rules it needs (`CLAUDE.md`, this file, the relevant `docs/` sections). The repo is the memory between sessions, not the transcript.

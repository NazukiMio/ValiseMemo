# ValiseMemo — project conventions

Long-term memory layer for personal-assistant / companion agents. The design lives in `docs/` (Chinese); start at `docs/README.md`. The decision log is `docs/08_roadmap.md` §8.4. Current progress is in `STATUS.md`.

## Language

- Everything the tool is built from is in English: code, identifiers, schema, compile prompts, skills, memory-block tags and static instructions, config keys, file and directory names, commit messages, handoff files.
- Talk with the user in Chinese. Design docs in `docs/` stay in Chinese.
- User content can be in any language (mostly Chinese). The tool must handle it in redaction, retrieval and rendering, and that handling needs tests with real Chinese sentences.

## Private data

- `eval/datasets/` holds the author's real conversations. Never commit it, and never copy its content into committed files (tests, fixtures, docs, prompts, task sheets).
- Never send it to a model as input to a pipeline, prompt, replay or eval. It is a case file for setting direction, not test data.
- Read it only when the user asks. Then use a subagent that reports summaries, and keep raw content out of the main session.

## Out of scope

`future/` holds the author's ideas for later projects. It is not part of the current work: do not read it unless the user asks.

## Git

- Do not commit or push unless the user asks in this session, or STATUS.md records a user-authorized branch-commit plan (currently: branch `main`, since 2026-11-22; one commit per accepted task, committed by the orchestrator, never pushed).
- Never stage `eval/datasets/`.

## Sessions

Four kinds of session work on this repo. Stay in your own role.

| Role | Does | Does not |
|---|---|---|
| Orchestrator | Maintains `docs/`, the decision log, `STATUS.md`; writes task sheets; reviews reports and accepts or rejects work | Write product code |
| Dev | Picks up one task sheet, implements it with tests, writes a report | Edit `docs/` (flag design conflicts in the report instead) or start work no task sheet covers |
| Audit | Reviews code or docs against the design and writes findings | Fix what it finds |
| Test | Runs lab scenarios and real-model smoke runs, measures, writes `handoff/reports/T-<id>.md`; may add files under `eval/smoke/` | Edit product code, `docs/` or existing tests; fix what it finds |

If the design and the task disagree, or the design is wrong, stop and say so in the report. Do not silently deviate.

## Handoff files

- `STATUS.md`: current milestone, open tasks, where each session's output is. Only the orchestrator edits it.
- `handoff/tasks/<id>.md`: task sheets, written by the orchestrator. `<id>` looks like `M0-fix-1`.
- `handoff/reports/<id>.md`: dev reports, with the same `<id>` as the task they answer.
- `reviews/<topic>.md`: audit findings (for example `reviews/M0.md`).

A report states what changed (files), how it was verified (commands and results), what is left, and any design conflicts.

## Model routing

The user picks the session model. If a task clearly fits a different tier than the one you are running on, say so in one line before starting and let the user decide.

- Sonnet: everyday features, fixes, review, docs, and tests.
- Haiku: classification, summarization, search.
- Opus: multi-file changes, long agent runs, production-critical code.
- Fable (temporarily prohibited, no usage left): migrations, big refactors, hard research, bugs that Opus already failed.

When you start a subagent, give it the cheapest tier above that fits its job. Task sheets name a suggested tier and effort. The orchestrator's rules for routing work to cheaper models without losing quality, and for adding sessions, are in `CLAUDE-ROUTING.md`.

## Working style

- Plan first. No edits before the plan is approved.
- Give a finish line (success criteria), not a list of steps.
- Before saying done, prove it with a real run (tests, a shell command, or the built TUI/desktop app); without one, report the work as not verified.
- In reports and conclusions, say how you know each key result: measured (you ran it), inferred, or guessed.
- Code is thin; the real work is memory behavior, prompts, the memory-block format and real-use feedback. Decide reversible code choices quickly instead of weighing options.
- Do not add safeguards for weak models that leak memory structure; that is out of scope (docs/01 §1.3).

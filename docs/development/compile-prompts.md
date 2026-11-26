# Compile prompts

The service makes up to three kinds of model call per compile batch, all through the route in `valise.json`
(`compile`; see [05 §5.4](../05_lifecycle.md#54-睡眠编译)):

| Call | Prompt | Code |
|---|---|---|
| Batch compile: records and current items in, items, versions and an optional profile out | `SYSTEM` in [compile/experience.ts](../../packages/core/src/compile/experience.ts); its hash is `EXPERIENCE_PROMPT_HASH` | `compile/experience.ts`, driven by [service/batch-compile.ts](../../packages/core/src/service/batch-compile.ts) |
| Cue pass ("applies when" cues for open items; `compile.cues`) | [packages/prompts/cue.md](../../packages/prompts/cue.md) | [compile/cues.ts](../../packages/core/src/compile/cues.ts) |
| Use pass (which injected memories the answer used; `compile.use`) | [packages/prompts/use.md](../../packages/prompts/use.md) | [compile/use.ts](../../packages/core/src/compile/use.ts) |

The v1 per-task templates, their example files and the replay fixtures were retired on 2026-11-26 (moved to the
git-ignored `Deprecated/`).

## Tests

Tests never call a model. They script the replies: `stubFetch` in
[batch-compile.test.ts](../../packages/core/test/service/batch-compile.test.ts) returns fixed HTTP responses, and
the compile tests in `packages/core/test/compile/` pass fixed reply objects. A prompt change shows up as a changed
`EXPERIENCE_PROMPT_HASH` ([experience-labels.test.ts](../../packages/core/test/compile/experience-labels.test.ts)
pins it), so update that test on purpose.

Recorded replies from a real model are not in the repo: recording needs an approved route and costs money
(playbook F9, human approval). Until one is recorded, the compile path is covered only by scripted replies. Use
only invented conversations, and follow the private data rules in [AGENTS.md](../../AGENTS.md) (Private data).

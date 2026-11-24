# Compile prompts

Each compile task uses an English template in [packages/prompts/](../../packages/prompts/) and a fixed
set of examples in `<task>.examples.json`. The [prompt renderer](../../packages/core/src/compile/prompts.ts)
splits the template at `---USER---`, fills `{{name}}` placeholders and renders the examples into the system
prompt. See [the compile lifecycle design](../05_lifecycle.md#54-睡眠编译).

The offline tests replay replies from `eval/replay/compile-fixtures/<task>/<hash>.json`. Each filename
uses the hash of the rendered request, calculated by
[`requestHash`](../../packages/core/src/compile/model.ts). Changes to a template or its examples change
that task's rendered requests and hashes. The M2-min-1 replies were written by hand for an invented
conversation.

## Recording and dumps for synthetic stores

`RecordingClient` writes model replies when `VALISE_RECORD_DIR` is set. `ReplayClient` writes missed
requests when a dump directory is configured. The tests read that directory from `VALISE_DUMP_DIR`.
Each operation writes user content to plain files outside ValiseMemo's forgetting mechanism and
requires `VALISE_RECORD_SYNTHETIC=1`. Use only invented test data and follow the private data rules
in [CLAUDE.md](../../CLAUDE.md). Files use mode `0600`. Newly created directories use mode `0700`,
and existing directories keep their mode.

To author a reply for a synthetic test, run the tests with request dumping enabled.

```bash
VALISE_RECORD_SYNTHETIC=1 VALISE_DUMP_DIR=/tmp/dump npm test
```

Read `/tmp/dump/<task>/<hash>.request.json` and write the corresponding reply as `{ "reply": … }`
in `eval/replay/compile-fixtures/<task>/<hash>.json`. To record a new reply from the model against an
invented conversation, use the recording option in the synthetic smoke protocol (private lab repo: `eval/smoke/run.md`).

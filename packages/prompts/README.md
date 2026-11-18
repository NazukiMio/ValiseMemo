# Compile prompts

English prompt templates for compile (docs/05 §5.4), one per model task, each with a fixed example set
(`<task>.examples.json`) that is rendered into the system prompt. A template is split into system and user
text at the `---USER---` line; `{{name}}` placeholders are filled by `packages/core/src/compile/prompts.ts`.

`fixtures/<task>/<hash>.json` are recorded replies keyed by a hash of the rendered request
(`requestHash` in `compile/model.ts`). Changing a template or its examples changes every hash: re-record with
`VALISE_RECORD_DIR`, or re-author the replies for synthetic tests. The M2-min-1 fixtures are hand-written for
an invented conversation; they were never produced by a real model.

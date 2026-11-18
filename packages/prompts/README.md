# Compile prompts

English prompt templates for compile (docs/05 §5.4), one per model task, each with a fixed example set
(`<task>.examples.json`) that is rendered into the system prompt. A template is split into system and user
text at the `---USER---` line; `{{name}}` placeholders are filled by `packages/core/src/compile/prompts.ts`.

`fixtures/<task>/<hash>.json` are recorded replies keyed by a hash of the rendered request
(`requestHash` in `compile/model.ts`). Changing a template or its examples changes every hash: re-record with
`VALISE_RECORD_DIR`, or re-author the replies for synthetic tests. The M2-min-1 fixtures are hand-written for
an invented conversation; they were never produced by a real model.

## Recording and dumps: synthetic stores only

Recording (`VALISE_RECORD_DIR`, `RecordingClient`) and dumping a missed request (`ReplayClient` with a dump
directory, `VALISE_DUMP_DIR` in the tests) write user content to plain files: every record line of an extract
request, and every gist a model returns. **Forgetting never reaches these files.** So both refuse to run
unless `VALISE_RECORD_SYNTHETIC=1` is set, and that flag is only for stores that hold invented test data.
Never record against a store with real conversations, and never commit files recorded from one (CLAUDE.md,
"Private data"). Files are written `0600` in directories created `0700`; a directory that already existed
keeps its mode.

Authoring a reply for a synthetic test:

```bash
VALISE_RECORD_SYNTHETIC=1 VALISE_DUMP_DIR=/tmp/dump npm test
```

then read `/tmp/dump/<task>/<hash>.request.json` and write `fixtures/<task>/<hash>.json` as `{ "reply": … }`.

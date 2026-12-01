# ValiseMemo — developer conventions

ValiseMemo is a long-term memory layer for personal-assistant and companion agents. This repository holds only what a user installs, plus the human-only design docs. Benchmarks, results, task sheets, reports, reviews and orchestration notes live in the private sibling repo `ValiseMemo-lab`.

## Layout

| Path | Contents |
| --- | --- |
| `packages/core` | Memory runtime (`src/`: one batch compile path in `compile/experience.ts`, driven by `service/batch-compile.ts`; the turn functions in `service/turn.ts`), the `valise` and `valised` bins (`bin/`), tests (`test/<area>/<feature>.test.ts`, areas store, capture, compile, retrieve, iam, control, hooks, service, repo; scenarios in `test/scenarios/`; `test/helpers.ts` has `batchCompile` for scripted batch replies) |
| `packages/prompts` | Prompt templates read by core through `@valisememo/prompts` (`cue.md`, `use.md`) |
| `packages/hermes` | Hermes plugin (Python entry, TS worker, `valise hermes init`) |
| `packages/claude-code` | Claude Code plugin (hooks and MCP server, through the `valised` daemon) |
| `docs/` | Design docs in Chinese, for people only; `docs/spec/verify-playbook.md` is the cold-start verification script |
| `Deprecated/` | Retired files (v1 prompts and fixtures, the Pi extension), kept locally and ignored by git; never imported |

Packages import each other by workspace name and core's named exports only (`@valisememo/core/client`, `/api`, `/daemon`, `/store`, …; see its `exports`), never by `../../` paths across packages. Core has no catch-all entry: inside core, import from the module that defines a name. Each package's `files` field ships only its own runtime files.

## Language

- Everything the tool is built from is in English: code, identifiers, schema, compile prompts, memory-block tags and static instructions, config keys, file names, commit messages.
- Design docs in `docs/` stay in Chinese.
- User content can be in any language, mostly Chinese. Redaction, retrieval and rendering must handle it, with tests that use real Chinese sentences.

## Math and code before prompts

If counts, weights, thresholds or deterministic rules can do it, code does it. A model only does the step code cannot (for example, labelling a sentence's category or extracting a fact); deciding, ranking and learning stay in code. Use a prompt only after a measured run shows a clear capability gap in code, and cite that run (`docs/02 §2.3`, rule 9).

## Docs are human-only

`docs/` never enters the product: no code reads it, resolves a path into it or ships it, and no prompt is built from it. `packages/core/test/repo/docs-isolation.test.ts` enforces this. Comments may cite a section (`docs/06 §6.2`).

## Tests

```sh
npm ci
npm test
npm run typecheck
```

Both must pass before work is reported as done. Prove a change with a real run (tests, a command, or the host) and say how each key result is known: measured, inferred or guessed. Tests use temp dirs and invented content only.

## Private data

The author's real conversations never enter this repo, its tests, fixtures, prompts or docs, and are never sent to a model through a pipeline, replay or eval. Secrets are references only (environment variable names), never values.

## Roles

Sessions work as orchestrator, dev, audit or test, each in its own role. Dev implements one task sheet with tests and does not edit `docs/`; design conflicts go in the report. Task sheets, reports and reviews live in the lab repo.

## Git

See the lab repo's `CLAUDE.md` for orchestration and the commit rule.

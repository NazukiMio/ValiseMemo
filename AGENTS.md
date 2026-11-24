# ValiseMemo — developer conventions

ValiseMemo is a long-term memory layer for personal-assistant and companion agents. This repository holds only what a user installs, plus the human-only design docs. Benchmarks, results, task sheets, reports, reviews and orchestration notes live in the private sibling repo `ValiseMemo-lab`.

## Layout

| Path | Contents |
| --- | --- |
| `packages/core` | Memory runtime (`src/`), the `valise` and `valised` bins (`bin/`), tests (`test/<area>/<feature>.test.ts`, areas store, capture, compile, retrieve, iam, control, hooks, service, repo; scenarios in `test/scenarios/`; compile replay fixtures in `test/fixtures/compile/`) |
| `packages/prompts` | Compile prompt templates and examples, read by core through `@valisememo/prompts` |
| `packages/hermes` | Hermes plugin (Python entry, TS worker, `valise hermes init`) |
| `packages/pi` | Pi extension |
| `packages/claude-code` | Claude Code plugin (hooks and MCP server, through the `valised` daemon) |
| `docs/` | Design docs in Chinese, for people only |

Packages import each other by workspace name (`@valisememo/core`, `@valisememo/core/src/...`), never by `../../` paths across packages. Each package's `files` field ships only its own runtime files.

## Language

- Everything the tool is built from is in English: code, identifiers, schema, compile prompts, memory-block tags and static instructions, config keys, file names, commit messages.
- Design docs in `docs/` stay in Chinese.
- User content can be in any language, mostly Chinese. Redaction, retrieval and rendering must handle it, with tests that use real Chinese sentences.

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

# R-split-1 — Split the repo: installable product here, everything else in ValiseMemo-lab

Entry: branch `main` in `/Users/nazukimio/Documents/GitHub/ValiseMemo` at the commit that adds this sheet. Suggested tier: Opus / high, because it is a multi-file move with path rewiring. Decision: `docs/08_roadmap.md` §8.4, row 2026-11-22.

## Why

A newcomer who clones this repo cannot tell how to use it:
- Install paths run through `eval/`.
- Adapters are not packages.
- `npm test` depends on `eval/`.
- The repo mixes the product with benchmarks, results, 137 handoff files, reviews and orchestration notes.

The user wants this repo to hold only what a user installs, plus human-only docs. The rest moves to a sibling private repo.

## Finish line

1. **Product repo (`ValiseMemo/`) contains only:**
   - `packages/core` (with its tests).
   - `packages/prompts`.
   - `packages/hermes`, moved from `adapters/hermes`.
   - `packages/pi`, moved from `adapters/pi`.
   - `docs/` (human-only; do not edit content).
   - `README.md` and `AGENTS.md`.
   - A short `CLAUDE.md` that points to `AGENTS.md`.
   - `package.json`, `package-lock.json` and `.gitignore`.

   Use `git mv` so history follows. Each package has a `package.json` with a `files` field that excludes tests and anything outside the package. Imports between packages use workspace names, not `../../adapters` paths.
2. **Tests stay self-contained.**
   - Move `eval/scenarios/` into `packages/core/test/scenarios/`.
   - Move `eval/replay/compile-fixtures/` into `packages/core/test/fixtures/compile/`.
   - Core tests that import adapter files import them through the workspace packages.
   - Wire `adapters/hermes/schedule.test.ts` into `npm test`.
   - `npm test` and `npm run typecheck` pass from a fresh clone after `npm ci`.
3. **Docs isolation test.** Add a test that fails if any file under `packages/*/src` (or a Hermes Python file) reads from or resolves a path into `docs/`. Comments that cite a doc section are fine. The `files` fields keep `docs/` out of every package.
4. **CLI.**
   - Register `valise` as a bin. It wraps `packages/core/src/control/valise.ts`, with the existing `inspect` and `forget` commands.
   - Add `valise hermes init --profile-dir <dir>`. It automates the current manual step: merging `profile-overlay.yaml` and linking the plugin, as `docs/hermes-experience.md` "试用配置" describes. It writes only into the directory given and exits if a config already exists. It must never read or write the user's real Hermes profile unless that exact directory is passed. Its tests use a temp dir.
   - `npx valise --help` works.
5. **README.md (English), written for a stranger:**
   - What ValiseMemo is, in 3 lines.
   - Requirements.
   - Install.
   - Use with Hermes: the `init` command and the env vars for the compile model.
   - Use with Pi.
   - Inspect or forget memory.
   - Where the design docs are (Chinese, human-only).

   Every command in it must be one you ran. Remove the Pi-lab and benchmark instructions; those go to the lab README.
6. **Lab repo `~/Documents/GitHub/ValiseMemo-lab`.** Create it with `git init`; no remote.
   - Move into it: `eval/` (all but what item 2 moved), `handoff/`, `reviews/`, `STATUS.md`, `CLAUDE-ROUTING.md`, `GPT.md` and `future/`. Move `future/` as is and do not read it.
   - Its `.gitignore` must ignore `eval/datasets/`, `node_modules/`, `.benchmark-deps/` and `.DS_Store` **before** anything is staged.
   - Its `CLAUDE.md` holds the orchestration conventions (roles, handoff files, private data, git rule: branch `main`, orchestrator commits, never push, never stage `eval/datasets/`). Take them from the current root `CLAUDE.md`.
   - It reaches the product by relative path `../ValiseMemo/packages/...`. Rewrite harness imports accordingly.
   - Its README says how to run each harness.
   - First commit message: `Import from ValiseMemo <source sha>`.
   - Delete from the product repo `MORNING.md` (stale) and `lab/pi/run.sh` (a shim). Their history stays in git.
7. **Lab still works.** Each of the following passes from the lab repo:
   - `node --test eval/public/longmemeval/*.test.mjs`
   - the recall-stress tests
   - the synth tests
   - the benchmark tests
   - the local-model compile tests

   Also run one LongMemEval `--stub` run and compare it with a stub run from before the split: same answers and verdicts. The Pi harness `run.sh` still finds the Pi package. Running Pi e2e needs `npm ci` there; say whether you ran it.
8. **Report** to `handoff/reports/R-split-1.md` **in the lab repo**. List the moved paths, the commands and their results, and anything left.

## Do not touch

- `eval/datasets/` in this checkout. It is the user's private data and is git-ignored. **Do not move, read, copy or list its contents.** The orchestrator moves it after your work.
- `.benchmark-deps/`, likewise; the orchestrator moves it.
- Do not edit `docs/` content. If §8.2 "当前仓库结构" or other docs go stale, list them in the report; the orchestrator updates them.
- No behavior change in core, prompts or retrieval. This is a move-and-package task.
- The stray untracked `AGENTS.md` at the root is an old copy of `CLAUDE.md`. Replace it with the new product `AGENTS.md`: dev conventions for the product repo, in English. Cover language, tests, private data and roles. Give the git rule as "see the lab repo's CLAUDE.md for orchestration".

## Rules

Send a plan first and wait for approval. Do not commit in either repo; the orchestrator commits after acceptance. Mark key claims measured, inferred or guessed. Never print credentials.

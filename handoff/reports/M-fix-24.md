# M-fix-24 — Reject malformed privacy override entries

## Changes

- `packages/core/src/control/config-file.ts`: reject a privacy environment entry containing more than one equals sign with `ConfigError`; the error identifies the setting without echoing its contents. The existing handling of whitespace, empty comma-separated entries, missing equals signs and precedence is otherwise unchanged (inferred from the narrowly scoped condition).
- `packages/core/test/priv2.test.ts`: cover the shared loader, public CLI behavior, non-disclosure, and valid entries with whitespace and empty sections.

## Verification

- Measured baseline: the focused regression failed with `Missing expected exception (ConfigError)` before the parser change.
- Measured: `node --test --experimental-sqlite --no-warnings --test-name-pattern='M-priv-2 config file and precedence' packages/core/test/priv2.test.ts` passed 6/6, including existing precedence coverage.
- Measured: invoking `node --experimental-sqlite --no-warnings packages/core/src/control/valise.ts privacy show` with `VALISE_PRIVACY=health=open=private` and a nonexistent config file exited 1 and printed only `error: VALISE_PRIVACY: each entry must contain exactly one equals sign`.
- Measured: `npm test` failed 1 of 689 tests: the concurrent M-fix-23 `test/fix23.test.ts` regression failed; 688 passed.
- Measured: `npm run typecheck` failed on concurrent M-fix-23 `test/fix23.test.ts:112` (`before` is possibly undefined).

## Remaining work and design conflicts

Full-suite and typecheck results need rerunning after M-fix-23 is complete. No design conflict identified.

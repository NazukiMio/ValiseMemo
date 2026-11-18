# M0-fix-2: storage integrity

Role: dev. Report to `handoff/reports/M0-fix-2.md`. Do not commit.
Suggested: Opus, medium. Plan first and wait for approval before editing.
Depends on: M0-fix-1 accepted (both touch `records.ts`). Audit source: `reviews/M0.md`.

## Finish line

The store enforces the threat-model rules itself, not only through callers' good behavior. Each item below has a test that fails before the change and passes after.

## Items

- **H5** `updateItem`: runtime allowlist of patchable columns (`gist, detail, importance, sensitivity, scope, condition, valid_from_ts, valid_to_ts, suppressed, locked`); unknown keys throw. `status` and `source_type` can never be patched here. Test: the `as any` bypass from the audit throws.
- **M1** source constraints (06 §6.3): a `user_stated` item needs evidence from a `source = user` record; `assistant_inferred` cannot start `confirmed`; an item whose evidence is all `trust = low` cannot be `confirmed`. `appendRecord`: `source = 'user'` requires `role = 'user'`; empty tool names are rejected.
- **L1** `supersede`: bump `version` and write an audit row when setting `valid_to_ts`.
- **L2** user setting `superseded` also sets `valid_to_ts`; the state-machine test must match 04 §4.5 including the `archived` revive path (docs already updated); rename the test so "exactly" is true.
- **L3** DB file and export files `0600`, directories `0700`.
- **L4** export inside one read transaction; include `flags`.
- **L5** discarding a candidate that has children throws a clear error, not a raw FK failure.
- **L8** `appendRecord` rejects an unknown `session_id` (add the check in code; no schema change unless you find one is needed, and say so).
- Also from the audit's "missing tests" table: compiler cannot set or clear `locked` via `updateItem`; `markUsed` on an unknown item throws or returns a result.

## Done when

- Real `npm test` and `npm run typecheck` output in the report.
- Report lists each audit item as fixed / not fixed / design question.

## Part 0: redaction follow-ups from the M0-fix-1 review (do first, same area `capture/redact.ts`)

Spec: `docs/06_privacy_security.md` §6.2, updated 2026-11-18. Four small rule changes plus tests, each with a keep/redact pair:

1. Strict separators (`:` `=` `：`): a value that starts with a CJK character counts as no value (`密码：在便签上` kept, `secret: 今晚吃火锅` kept).
2. Drop the bare `pwd` key name (`pwd: /home/mio` kept). `redactDeep`'s key-name rule still covers `pwd=` style env vars.
3. Natural separators: "mixed case" means an uppercase letter after the first character (`the password is Incorrect` kept, `my password is hunTer22x` redacted).
4. Natural separators: a digits-only value of length ≥ 6 counts as a credential (`我的密码是 123456`, `验证码是 482913` redacted; `验证码是 6 位数` kept).

Also add the new rows to the §6.2 regression test. Mastercard 2-series stays out (documented as a known gap).

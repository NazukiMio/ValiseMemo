# M0-fix-1: redaction over-match and English-base cleanup

Role: dev. Report to `handoff/reports/M0-fix-1.md`. Do not commit.
Suggested: Opus, medium (irreversible redaction, tests matter). Plan first and wait for approval before editing.
Audit source: `reviews/M0.md` (items M5, H4, L6, L7).

## Why

Redaction is irreversible. The `secret-value` rule in `packages/core/src/capture/redact.ts` treats `is` / `是` / `为` like `:` / `=`, so it redacts ordinary sentences. Verified on 2026-11-18:

| Input | Current output |
|---|---|
| 密码是什么我忘了 | 密码是[REDACTED:secret-value] |
| 验证码为什么收不到 | 验证码为[REDACTED:secret-value] |
| 密钥是在哪里配置的 | 密钥是[REDACTED:secret-value] |
| the password is incorrect | the password is [REDACTED:secret-value] |
| my password is weak | my password is [REDACTED:secret-value] |

## Spec

Read `docs/06_privacy_security.md` §6.2, "打码规则" (redaction rules). Summary:

1. Split `secret-value` into two rules:
   - Strict separators `:` `=` `：`: current behavior (redact the value unless it is a placeholder).
   - Natural-language separators `is` / `是` / `为`: redact only if the value looks like a credential. The value runs until whitespace, punctuation or a CJK character; if a CJK character follows the separator directly, there is no value. The value must be ≥ 6 chars and mix at least two character classes (letters + digits, a symbol, or mixed case).
2. English key names are the base. Every Chinese key name stays only if it has paired keep/redact tests.
3. Add the regression set from §6.2 to `packages/core/test/redact.test.ts` (both columns), plus the "密码是abc123然后…" case (should redact `abc123`).
4. Keep the rule names stable where the meaning is unchanged; give the new rule its own name in `[REDACTED:<rule>]` (for example `secret-phrase`) so hit counts show which path fired.

5. M5: card-number needs a valid issuer prefix (3/4/5/6) and length 15/16/19, or a nearby context word; cn-id also needs a valid birth-date segment. Measure false positives with batches of random 13-digit timestamps and 19-digit IDs (target: near zero) plus `ISBN 9787111213826`, and put the measurement in a test.
6. H4: redact every string value in `records.meta` (recursively) before serializing.
7. L7: run `redact()` over `injections.rendered` and profile snapshot text before storing.
8. L6: short values (<4 chars) stay unredacted by design; no code change, but add a test that documents it.

## Also check

- Scan `packages/core/src` for Chinese in identifiers, string literals that reach users or models, and comments. Comments quoting design-doc phrases are fine; anything else becomes English.
- No change to schema in this task.

## Done when

- `npm test` and `npm run typecheck` pass from the repo root.
- Every row of the §6.2 regression table is covered by a test and passes.
- Finish line is measured, not assumed: paste the real `npm test` output and the measured false-positive rates in the report.
- Report lists any Chinese or English sentence you found that the new rules still get wrong.

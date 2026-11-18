# M0-fix-1 report: redaction over-match, number rules, meta/injection redaction

Role: dev. Model: Opus 5.5, medium. Not committed. `docs/` and `eval/datasets/` were not touched or read.
Plan was approved by the user on 2026-11-18 ("Approve, no 2-series").

## What changed

| File | Change |
|---|---|
| `packages/core/src/capture/redact.ts` | `secret-value` now covers strict separators only (`:` `=` `：`). New rule `secret-phrase` covers `is` / `是` / `为` and redacts only when the value looks like a credential: ≥ 6 chars and (letters + digits, or a symbol, or mixed case). The value ends at whitespace, CJK characters, CJK/fullwidth punctuation, quotes, `,` and `;`. Trailing `.!?` are not part of the value. Dropped the `主密码` key name, which `密码` already matches. `card-number` needs Luhn plus either a context word in the 24 chars before (card, visa, mastercard, amex, credit, debit, 卡号, 银行卡, 信用卡, 储蓄卡, 借记卡) or prefix 3/4/5/6 with length 15/16/19. `cn-id` also checks the birth date (1900 ≤ year ≤ current year, real month and day). Rule callbacks now get the text before the match. New export `redactDeep()`. |
| `packages/core/src/store/records.ts` | `records.meta` goes through `redactDeep()` before it is serialized (H4). Hit counts from content and meta are merged into `meta.redactions`. |
| `packages/core/src/store/injections.ts` | `profile_snapshots.content` and `injections.rendered` are redacted before they are stored (L7). |
| `packages/core/test/redact.test.ts` | Rewritten: the §6.2 regression table, keep/redact pairs for each Chinese key name, the L6 short-value test, number rules, seeded false-positive and true-positive batches, meta and injection/snapshot tests. |

No schema change. Rule names that kept their meaning are unchanged (`secret-value`, `card-number`, `cn-id`, and the others).

`redactDeep()` does two things:
- It runs `redact()` on every string in objects and arrays.
- It redacts the whole value when the key name ends in a credential name, for example `password`, `OPENAI_API_KEY` or `auth_token`. Without this, `{password: "hunter2hunter2"}` would get through, because the value alone has no key name to match. Keys like `token_count` and `max_tokens` do not match.

## How it was verified

All of the following were measured (run by me).

1. **The new tests catch the old bugs.** I ran the new `redact.test.ts` against the old rules first, with a stub for `redactDeep`. 20 of 44 failed, including all 7 §6.2 keep sentences and the ISBN.
   - Old false-positive rates: 13-digit timestamps 9.55%, snowflake IDs 10.61%, random 18-digit numbers 17.44%.
2. **Final run from the repo root:** `npm test` gives 71/71 passing, exit 0. `npm run typecheck` (`tsc --noEmit`) exits 0 with no errors. Durations are removed from the output below:

```
✔ §6.2 keep: 密码是什么我忘了
✔ §6.2 keep: 密码是多少来着
✔ §6.2 keep: 密码是不是太简单了
✔ §6.2 keep: 验证码为什么收不到
✔ §6.2 keep: 密钥是在哪里配置的
✔ §6.2 keep: the password is incorrect
✔ §6.2 keep: my password is weak
✔ §6.2 redact: 我的密码是 Tr0ub4dor&3
✔ §6.2 redact: 密码：abc12345
✔ §6.2 redact: my password is hunter2
✔ §6.2 redact: password=hunter2hunter2
✔ natural separator: value stops at the first CJK character      (密码是abc123然后… → 密码是[REDACTED:secret-phrase]然后…)
✔ natural separator: trailing sentence punctuation is kept
✔ cn key 密码: keep / redact
✔ cn key 口令: keep / redact
✔ cn key 密钥: keep / redact
✔ cn key 验证码: keep / redact
✔ cn key 护照: keep / redact
✔ english natural separator keeps plain words
✔ strict separator redacts plain words too (accepted cost, 06 §6.2)
✔ short values (<4 chars) stay by design
✔ card number with context word
✔ card number without context needs issuer prefix and length
✔ ISBN is kept
✔ cn-id needs checksum and a valid birth date
✔ false-positive rates on long numbers
ℹ FP ms timestamp (13 digits): 0.00% of 10000
ℹ FP snowflake id (19 digits): 0.00% of 10000
ℹ FP uniform 19 digits: 4.46% of 10000
ℹ FP uniform 16 digits: 4.73% of 10000
ℹ FP uniform 18 digits (cn-id path): 0.00% of 10000
✔ true-positive rates on generated valid numbers
ℹ TP visa 16 digits: 100.00%
ℹ TP cn-id: 100.00%
✔ records.meta string values are redacted recursively
✔ redactDeep leaves non-credential keys alone
✔ injection rendered text and snapshot content are redacted
… (store, forget, state-machine tests unchanged and passing)
ℹ tests 71
ℹ pass 71
ℹ fail 0
```

### False-positive and true-positive rates

All batches use 10,000 samples from a seeded PRNG, so the numbers are reproducible. Each number is wrapped as `message <n> received`.

| Batch | Before | After |
|---|---|---|
| 13-digit ms timestamps (2017–2030) | 9.55% | **0.00%** |
| 19-digit snowflake IDs (Discord layout, 2023–2026) | 10.61% | **0.00%** |
| uniform random 18 digits (cn-id path) | 17.44% | **0.00%** |
| uniform random 19 digits | 9.90% | 4.46% |
| uniform random 16 digits | 10.00% | 4.73% |
| `ISBN 9787111213826` | redacted | kept |
| true positives: Luhn-valid Visa 16 digits, no context word (2,000) | 100% | 100% |
| true positives: valid cn-id with a real birth date (2,000) | 100% | 100% |

The ~4.5% on uniform 16/19-digit numbers is what the spec leads to. A uniform random number has a 4/9 chance of a 3–6 prefix, and 1/10 of those pass Luhn, which is about 4.4%. Real timestamps and snowflake IDs start with 1, so they are not affected. Order numbers and tracking numbers that start with 3–6 are affected (see below). The test asserts < 6% on these two batches, so a regression would show.

## Sentences the new rules still get wrong

I ran these by hand after the change, using `node` with a probe script outside the repo. Measured.

**Over-redaction (user text destroyed):**

| Input | Output | Cause |
|---|---|---|
| `密码：在便签上` | `密码：[REDACTED:secret-value]` | Strict separator followed by Chinese text. Same for `secret: 今晚吃火锅`. |
| `pwd: /home/mio` | `pwd: [REDACTED:secret-value]` | `pwd` is also the shell command; tool output will hit this. |
| `the password is Incorrect` | `the password is [REDACTED:secret-phrase]` | A capital first letter counts as "mixed case". Same for `token is ExPiReD` and `密码是 iPhone 的那个`. |
| `my password is reset-able` | redacted | A hyphen counts as a symbol. |
| `订单号 4532015112830366` | `订单号 [REDACTED:card-number]` | A 16-digit order number that starts with 4 and passes Luhn. This is the ~4.7% class above. |
| `tracking 4111111111111111` | redacted | Same cause. |

**Missed (plaintext stored):**

| Input | Cause |
|---|---|
| `密码是123456`, `我的密码是 12345678` | Digits only, one character class. This is probably the most common real case for Chinese users (numeric passwords and PINs). It is a direct result of the §6.2 two-class rule. |
| `my password is correcthorse` | Known gap, already listed in §6.2. |
| `我的口令是芝麻开门` | The value is CJK, and the natural-separator rule ends values at CJK by design. |
| `password is: hunter22` | `is:` is neither separator form. Rare. |
| `my password is "hunter2"` | Quotes end the value before it starts. |

## Design conflicts and doc issues (for the orchestrator; `docs/` not edited)

1. **06 §6.2 card prefix 3/4/5/6 leaves out Mastercard 2-series (2221–2720).** As approved, I followed the doc and these numbers are only redacted with a context word nearby. The doc should either add 2221–2720 or say that this is a known gap.
2. **06 §6.2 strict separators against CJK values.** The doc says strict separators redact "plain words" as an accepted cost, with `token: expired` as the example. With Chinese text the cost is larger: `密码：忘了` or `密码：在便签上` lose the user's own words. Suggestion: under strict separators, a value that starts with a CJK character should count as "no value", the same as for natural separators. That would be a one-line change, but it changes the spec, so I did not make it.
3. **06 §6.2 "two character classes" against numeric passwords.** The doc keeps `密码是123456`. If the orchestrator wants these redacted, one option is: digits-only values of length ≥ 6 after a natural separator count as credentials. That risks false positives such as `验证码是 6 位数`. That sentence is still kept, because "6" is shorter than 6 characters, but `密码是 123456 这种太简单` would then be redacted. This needs a decision, not a code fix.
4. **06 §6.2 "mixed case".** A capital first letter makes sentence-initial words count as mixed case. Suggestion: only count mixed case when an uppercase letter appears after the first character.

## Chinese in `packages/core/src`

Scanned with `grep -P '[\x{4e00}-\x{9fff}]'`. Two places remain, and both are allowed:
- Chinese key names inside redaction regexes (`密码`, `口令`, `密钥`, `验证码`, `护照`, and the card context words). Each key name has a keep/redact test pair.
- Two comments in `src/store/forget.ts` that quote design-doc phrases (`"忘掉这件事"`, `"清空某段时间"`).

No identifiers, and no strings that reach users or models, are in Chinese.

## What is left

- Nothing open in this task's scope.
- Items 1–4 above need orchestrator decisions. Any rule changes they lead to would be a follow-up task.

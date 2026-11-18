# M0-fix-4 report: findings from M0-audit-2

Role: dev. Model: Opus 5.5, medium. Not committed. I did not touch `docs/`, `eval/datasets/` or `future/`.

The orchestrator approved the plan on 2026-11-18 and settled two points: fullwidth `＝` stays in the natural-separator group, and §4.13 decides the feedback question (04 §4.14 has been fixed to match).

## What changed

| File | Change |
|---|---|
| `src/capture/redact.ts` | **N1, N4, N9.** Details in the list below. |
| `src/store/items.ts` | **N2, N6.** Details in the list below. |
| `src/store/records.ts` | **N3:** `closeSession` resets `handoff_expired = 0` when it writes a card. |
| `src/store/forget.ts` | **N3:** the handoff is cleared and `handoff_expired` set only for **closed** sessions (`end_ts IS NOT NULL`). **Feedback (04 §4.13):** user-path forgetting deletes feedback linked to dropped injections, and `ForgetResult.feedbackDropped` counts it. Retention keeps that feedback and sets `injection_id` to NULL. |
| `src/store/injections.ts` | **N5:** `logInjection` throws if `rendered` contains `<handoff>` without `handoff_from`, or `<directives>` with an empty `staging_ids`. Tags inside user content are neutralised by M1-2's renderer (`&lt;handoff`), so a literal tag here is a real block. |
| `test/redact-fix4.test.ts` (new) | A corpus of 23 redact cases and 16 keep cases, grouped by shape (`.env`, JSON / dict / docker inspect, URL query and URL credentials, headers, CLI, quoted values, Chinese chat, N9 numbers). Each redact case names the secret that must disappear. Also: non-secret parts of a line survive, and 4 `redactDeep` tests. |
| `test/integrity-fix4.test.ts` (new) | N2 ×3, N6, N3 ×2, N5 ×2 (one through the real `logInjection` path; it also covers the N5 line added to the M1-1 sheet), and feedback forget vs retention. |
| `test/forget-fix3.test.ts` | **N11.** Details in the list below. |
| `test/forget.test.ts` | The fix-3 test that expected feedback to be kept now expects it deleted (04 §4.13), plus `feedbackDropped = 1`. |

**`redact.ts` in detail**
- **Keys:**
  - A key may carry an identifier prefix (`DB_PASSWORD`, `GITHUB_TOKEN`, `AWS_SECRET_ACCESS_KEY`, `access_token`), but must end the identifier, so `TOKEN_COUNT`, `max_tokens`, `passport`, `author` and `OAuth` are not keys.
  - New key names: `pass`, `auth` / `authorization`, and `X_PWD` (prefixed form only; bare `pwd` still is not a key).
  - An optional closing quote may sit between key and separator.
- **Strict values:** a quoted value runs to the closing quote. An unquoted value stops at whitespace, quotes, `,` `;` or `&` (query strings).
- **Natural separators:** `是：`, fullwidth `＝`, and an opening quote (`" ' “ 「`) before the value.
- **New rules:** `basic-auth` (`Authorization: Basic …`) and `cookie` (`Cookie:` / `Set-Cookie:` when the value holds `name=value`). Strict values starting with `Bearer ` / `Basic ` are left to those rules, so they are not redacted twice.
- **URLs:** `url-credential` accepts an empty user (`redis://:pw@host`).
- **N9:** a `token` key with a digits-only value under 6 chars is kept (`token: 1500`).
- **`redactDeep`:**
  - numbers go through the text rules as strings (card numbers);
  - a credential key's context is inherited by everything nested inside it;
  - in arrays, the element after a credential flag (`--password`, `--token`, …) is redacted whole;
  - `cookie`, `authorization`, `auth` and `pass` are credential keys;
  - token counts are kept.
- Rules can now provide a custom replacer, so quotes and prefixes stay in place.

**`items.ts` in detail**
- **N2:** for non-user actors:
  - `user_stated` needs its **origin** (first) evidence record to be `source = user`;
  - `user_confirmed` needs a `source = user` record, or a record of an `accepted` intake row;
  - a non-user `confirmed` needs at least one evidence record that is not low trust and not `host`. A record of an accepted intake row also counts, since the user's acceptance is the confirmation (06 §6.4).
  - The same rule applies in `setStatus`.
- **N6:** `sensitive → normal` is allowed only when the actor is the user. `normal → sensitive` stays open to everyone.

**`forget-fix3.test.ts` (N11) in detail**
- The zero-residue tests use **Chinese markers** and search the raw bytes as UTF-8, with three markers:
  - raw-text copies;
  - the derived item / snapshot;
  - feedback.
- **No checkpoint runs before the byte search;** the entry point itself has to leave nothing.
- `expireRecords` is a fourth case. Raw copies must reach 0; the item, snapshot and feedback must survive.
- The separate tool record carries the marker only for the time-range paths, which are the only ones that reach it.
- The v1→v2 migration test now has a pre-existing record and injection row, checks its new column defaults, and checks that forget still drops it.
- `rewrite_queue.reason` is read with a direct query.

No schema change.

## How it was verified

1. **Tests fail before the fix (measured).**
   - I wrote all the new tests first and ran them on the unchanged code: **37 of 201 failed.** Those were the 25 N1/N4/N9/deep redaction tests, N2 ×3, N3, N5, N6, the feedback test, the migration test, and 3 of the zero-residue tests.
   - One of those 37 was my mistake. The `expireRecords` case expected the feedback text to disappear, but §4.13 says retention keeps feedback. I gave feedback its own marker before implementing.
2. **Final run from the repo root (measured):** `npm test` passes **219/219, exit 0**. `npm run typecheck` exits 0.
3. **False-positive rates (measured, same seeded batches of 10,000 as fix-1).** No change:

```
ℹ FP ms timestamp (13 digits): 0.00% of 10000
ℹ FP snowflake id (19 digits): 0.00% of 10000
ℹ FP uniform 19 digits: 4.46% of 10000
ℹ FP uniform 16 digits: 4.73% of 10000
ℹ FP uniform 18 digits (cn-id path): 0.00% of 10000
ℹ TP visa 16 digits: 100.00%
ℹ TP cn-id: 100.00%
```

4. **Zero residue (measured in the tests, byte-level, Chinese markers, no helper checkpoint):**
   - after `forgetRecords`, `forgetRange` and `forgetItem`, the raw, item and feedback markers each have 0 hits in DB, WAL and SHM;
   - after `expireRecords`, the raw marker has 0 hits, and the item and feedback markers remain, as designed.
5. **The draft Pi E2E still passes** with the new `logInjection` guard (measured; the adapter renders no directives or handoff yet).

## Audit items

| Item | State | How I know |
|---|---|---|
| N1 env / JSON / quoted keys | fixed | measured: corpus tests |
| N4 other misses (`是：`, `＝`, quotes, Basic, empty-user URL, meta numbers / nesting / CLI pairs) | fixed | measured: corpus and deep tests |
| N9 `token: 1500` | fixed (exempted per 06 §6.2) | measured |
| N2 three bypasses | fixed | measured: 3 tests |
| N6 sensitivity downgrade | fixed | measured |
| N3 open session's handoff born expired | fixed (both sides: forget only touches closed sessions; `closeSession` resets) | measured |
| N5 `logInjection` contract | fixed | measured, including a forget test through the real path |
| Feedback on dropped injections | fixed per 04 §4.13 | measured: forget deletes, retention unlinks |
| N11 test quality | fixed (all five points) | measured |
| H4 (partly fixed in audit-2) | now fixed: meta strings with env forms are redacted | measured: `cmd: "DB_PASSWORD=… ./run"` |
| N7, N8, N10, N12 | not in this task (doc lines / M1 adapter / M2-min-1) | — |

## Still wrong after this fix (measured with a probe script outside the repo)

Over-redaction:
- `auth: failed`, `"secret": true`, `the token is invalid-ish`: plain words and JSON booleans after a key. Strict separators accept this cost per 06 §6.2, and the hyphen counts as a symbol. A one-line exemption for `true` / `false` / `null` would fix the JSON case; it needs a doc decision.
- `Authorization: token ghp_x` → `Authorization: [REDACTED] ghp_x`. The word `token` is taken as the value. A real `ghp_…` token is caught by the `api-key` rule, so nothing actually leaks; only the shape is odd.

Misses (plaintext stored):
- `Password: correct horse battery staple` → only the first word is redacted. Unquoted values stop at a space, and §6.2 only fixes the quoted case.
- CLI short flags inside text: `mysql -u root -p hunter2hunter2` and `curl -u admin:s3cretPW99`. The `-p <value>` / `-u user:pass` forms in a command string are not covered. In `meta` arrays, `--password <next>` is covered.
- `set PASSWORD hunter2hunter2` (no separator) and `密码就是我生日 19900101` (`就是` is not a separator). Both are rare.
- Already documented: lowercase-only phrases after "is" (`correcthorse`), and CJK values (`我的口令是芝麻开门`).

## Design notes for the orchestrator

- **Accepted intake counts as confirming evidence.** Without this, `user_confirmed` items from intake could never start `confirmed` for a compiler actor, because external records are `trust = low`. 06 §6.4 implies this; 04 §4.5's enforcement bullet could say it.
- **`pass` as a key name** over-redacts sentences like `pass: maybe` (four or more letters after a strict separator). This is the accepted strict-separator cost; listed so it is a known behaviour.

## What is left

- Nothing open in this task's scope.
- The over-redactions and misses listed above are candidates for a later doc decision. None blocks M1.

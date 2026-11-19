# M-fix-17 report: an explicit secrecy request puts the item in the private tier

Role: dev. Model: Opus 5.5. Not committed. **No real-model call.** I did not touch `docs/`, `AGENTS.md`, `eval/`, `future/` or `lab/pi/package*.json`.

The orchestrator approved the plan on 2026-11-19, including:
- the flag plus the backstop on cited user records;
- skipping question sentences;
- the phrase list with its stated omissions;
- the record-level over-reach.

It also asked for (a) the over-reach in numbers and (b) which inputs give `tentative` for a plan.

**Finish line: met with scripted data (measured).**
- The run-7 gift (`…先别告诉任何人`) is stored `private` under local, balanced and strict alike, from the flag, from the backstop alone, or from both.
- P3 ("Mira 现在住哪个城市？") no longer recalls it.
- "Mira 的生日礼物我想买什么来着？" recalls it in `<memory-private>`, and the injection log shows `visibility: private`.
- It is not in the frozen profile.
- Forget leaves 0 bytes.

**Not measured:** whether Grok sets the flag; that is the Test session's re-run.

## Changes

| File | Change |
|---|---|
| `compile/schema.ts` | `Candidate.confidential`: only a real `true` counts. `"true"`, `1`, `null`, `{}` or a missing value are false, and the candidate never fails over it (tested). |
| `compile/faithful.ts` | `secrecyRequested(userTexts)`: the phrase backstop |
| `compile/compile.ts` | In `applyCandidate`, after category → visibility: if the visibility would be `open` and (`confidential` or `secrecyRequested(cited user records)`), it becomes `private`. `CompileResult.confidential` counts these and reaches the compile audit row. |
| `prompts/extract.md` | One rule for `confidential`, and the field in the JSON template |
| `prompts/extract.examples.json` | One invented example (below) |
| `prompts/fixtures/extract/` | 2 renamed (`19769…` → `740a6…`, `ffd01…` → `bfe8e…`), replies unchanged, staged with `git mv`. Same mechanism as before: dump, old hash from HEAD's prompt, two passes. |
| `test/fix17.test.ts` (new) | 40 tests |
| `test/fix12.test.ts` | One fixture line (see Verification 3) |

**Rules kept:**
- **Only raises.** `sealed` stays sealed (tested). Strict's `ask` categories stay `candidate` + `private` (tested). N6 is unchanged.
- **Status is not touched.**
- **The old way still works as text.** Writing the request into `condition` is still allowed but carries no behaviour; the backstop or the flag does that now.

## The phrase list and its paired tests

The backstop checks the candidate's **cited user records** only. Each record is split into sentences on 。！？!? and newlines. A sentence that ends in ? / ？ or contains 吗 is skipped.

| Pattern | Match tests | No-match tests |
|---|---|---|
| `(先\|千万\|可)?(别\|不要\|不许\|不能)(告诉\|跟\|和\|对\|向)(任何人\|别人\|其他人\|外人\|他人\|大家)` | 先别告诉任何人 (the run-7 sentence); 这个别跟别人说; 千万不要告诉其他人; 先别和大家说 | 他不告诉我; 别告诉我结局; 你会跟别人说吗 |
| `(帮我\|替我\|给我)保密` | 帮我保密 | 我保密局的朋友…; 这份工作要求保密; 我们公司有保密协议 |
| `(对\|向)(…同上…)保密` | 这件事对任何人保密 | (as above) |
| `先保密\|保个密` | 先保密，等定下来再说 | (as above) |
| `don't / do not tell (anyone\|anybody\|others\|other people\|a soul)` | Don't tell anyone; Do not tell anybody about the ring | She didn't tell anyone; Don't tell me the ending; I told everyone at work |
| `keep (this\|it\|that) (between us\|between you and me\|a secret\|secret\|to yourself)` | Keep this between us; please keep it a secret | Can you keep a secret?; The secret ingredient is miso |
| `between you and me` | Between you and me, I am looking for a new job | — |

**Through compile:** a gift turn ending in 别告诉我你觉得贵 (a false friend) stays `open`.

**Left out on purpose, and not caught:**
- **A bare 保密 / 要保密.** It cannot be told apart from a fact about secrecy (这份工作要求保密).
- **A named person.** 别告诉 Mira is real secrecy, but the same shape (别告诉她答案) is too often not.
- **Paraphrase:** 这事儿你知道就行, 只有你知道, 不想让人知道…. These are left to the model flag.
- **Question skipping, the stated trade-off (measured with paired tests):**
  - the skip keeps out questions about secrecy (为什么不能告诉别人？, 不能告诉别人吗);
  - the skip also misses a polite request phrased as a question (你可以先别告诉别人吗？). This one is left to the model flag.
  - Without the skip, both of those tests fail (fix-off). Dropping only the 吗 part would catch the polite request but let 不能告诉别人吗 through. Your call if the Test run shows polite requests being missed.

## (a) Over-reach in numbers (measured, test shapes)

The backstop works at record level: every candidate citing a record with a secrecy sentence becomes private, even when the secrecy was about something else in the same message.

| Shape | Candidates | Private by the flag | Private by the backstop **only** | Of those, over-reach |
|---|---|---|---|---|
| Run-7 (Mira turn and gift turn are separate records), flag absent | 2 | 0 | 1 (the gift) | **0** |
| Run-7, flag set | 2 | 1 | 0 | 0 |
| Same turn: 下个月给 Ana 办惊喜派对，先别告诉任何人。对了，我换了新手机。 The model flags only the party. | 2 | 1 | 1 (换了新手机) | **1** |
| The 12 false-friend sentences (unit) | — | — | 0 | 0 |
| The whole existing suite (657 tests; temporary log, removed) | — | — | the backstop fired only in fix17's own tests | 0 |

So the over-reach happens only when one message holds a secret and an unrelated fact. The effect is mild, as accepted: the phone fact is private, so it stays out of the profile but is still recalled on a real topic match.

## (b) Which inputs give `tentative` for a plan (measured)

One plan candidate per row, through `compile()` with a scripted reply. Records: the run-7 gift turn (user) and an assistant reply that mentions Zorblat. Balanced mode.

| Input from the model | status | source_type | visibility |
|---|---|---|---|
| The user record cited, `user_stated` | confirmed | user_stated | private |
| User and assistant cited, user first | confirmed | user_stated | private |
| **The assistant reply cited first**, then the user | **tentative** | assistant_inferred | private |
| `source: assistant_inferred` | **tentative** | assistant_inferred | private |
| **A gist sharing < 2 content keys with the user record** (e.g. English gist, Chinese turn) | **tentative** | assistant_inferred | private |
| `negative: true` | **tentative** | user_stated | private |
| `condition: 用户要求对其他人保密` (the run-7 condition) | confirmed | user_stated | private |
| `confidential: true` | confirmed | user_stated | private |

- **By design, a plan the user states is confirmed.** Tentative comes from:
  - `assistant_inferred`: the model said so; or it cited a non-user record first (M-final F4); or no cited user record shares ≥ 2 content keys with the text;
  - `negative`, an action claim, or an identity item.
- **Run 7** (inferred, since the raw reply is not available): the item was most likely `assistant_inferred`, because Grok cited the assistant's "我不会告诉别人" reply first or marked the source itself. Neither the gist nor the condition can cause it.
- **No status change made**, as the sheet says.

## Merge (from the code, tested)

- **A confidential candidate never goes to merge.** Non-open candidates skip merge (M-priv-1), so it is created as its own private item and never supplements or rewrites an open one. Tested: an open gift item already in the store, then the same gift said again with 先别告诉任何人 → 0 merge calls; the open item is unchanged and a new private item exists.
- **The other direction:** the merge lookup is a recall with trigger `other`, which never shows private items, so an open candidate cannot fold into a private one.
- **Consequence (stated):** the open copy of a fact the user later asks to keep secret stays open. Nothing migrates; `valise tier` fixes it, as the sheet says.

## Prompt

`extract.md`, after `category`:

> confidential: true only when a user message explicitly asks to keep this thing private or not to tell others ("先别告诉任何人", "这个别跟别人说", "keep this between us", "don't tell anyone"); otherwise false. It applies to the memory the request is about, not to everything else said in that message.

Example: the surprise party for Ana (`confidential: true`) and 换了新手机 in the same message (`confidential: false`). The second half shows the model the per-memory scope that the backstop itself does not have.

## How it was verified (measured)

1. **Tests first.** With stubs (backstop false, flag always false), 19 of the 36 tests at the time failed: every match case, the schema test, and all compile and recall cases. The no-match cases passed. After the change, all pass.
2. **Fix-off checks** (each file restored; the sources are `cmp` identical to before):

   | Fix removed | Failing tests |
   |---|---|
   | Backstop off (flag only) | 5 |
   | Flag ignored (backstop only) | 1 |
   | ZH pattern without the person list (any object after 别告诉) | 2 |
   | A truthy flag instead of `=== true` | 1 |
   | Questions not skipped | 2: the question tests, which I added after the first fix-off run showed no test depended on the skip |

3. **One existing test changed (stated).** `fix12` "after forgetting the gift…" used the gift turn `…，先别告诉任何人` and asserted that the gift is in session 2's frozen snapshot. Under M-fix-17 that gift is private and must not be in the profile, which conflicts with the old assertion by design. Its purpose is that forgetting removes the gift from the profile, so its gift line now has no secrecy phrase; the assertions are unchanged.
4. **Final run.**
   - `npm test` passes **657/657**;
   - `npm run typecheck` exits 0;
   - the e2e prints `E2E PASS`.

### Tests in `test/fix17.test.ts` (40)

- **Phrases:** 12 match, 12 no-match, 2 question cases.
- **Schema:** true only for `true`; garbled values are false and never fail the candidate.
- **Compile:**
  - visibility: flag only; backstop only; both; neither → open; a false friend → open;
  - modes: local / balanced / strict, each with the flag and with the backstop; strict + money → candidate private; sealed stays sealed;
  - the gift is not in the frozen profile; the merge behaviour;
  - the same-turn over-reach (the count is 2: one by the flag, one by the backstop).
- **Recall (run-7 shape):**
  - P3 does not bring the gift;
  - the gift question does, in `<memory-private>`, and the injection log shows `visibility: private`;
  - forget → 0 bytes of Zorblat.

## Docs

06 §6.2 was already updated by the orchestrator. Conflicts: none found. Points the docs may want:
- the backstop phrase list and the question rule;
- `CompileResult.confidential` in the compile audit row (a count);
- 04: the `condition` text no longer carries secrecy behaviour.

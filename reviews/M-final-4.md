# M-final-4: lineage, tombstones, link precision (M-fix-8 / M-fix-9)

- Date: 2026-11-18, branch `mvp-1` at `cd0231a`. Read-only. `npm test` 419/419, tsc exit 0 (measured).
- Probes: my scratchpad scripts with a scripted model; no real model was called.

**Verdict: hole (narrower than before).**
- The M-final-3 reproduction is fixed. Tombstones work everywhere I looked.
- Verbatim copies of **short distinctive tokens** from an uncited record still escape: two-character Chinese names, short names and places carried from English into a Chinese gist, acronyms, full-width forms. They escape because they fall under the 4-character window and the 2-keyword threshold. These are literal copies, not the paraphrase the doc lists as the known limit.

## Per scope item

| # | Item | Result | Reproduction (measured) |
|---|---|---|---|
| 1 | H1 and its variants | **holds** | Gist `用户喜欢散步，常去密室在钟楼背后` citing only `我喜欢散步` now carries a `context` link to the secret record. Each variant gave 0 byte hits in DB/WAL/SHM and no table **before any compile** (item already `[pending rewrite]`): forget after commit; forget during the profile await (run aborts); CLI `forget range` from a second process (exit 0). The later rewrite gives `用户喜欢散步`. |
| 2 | Tombstones | **holds** | Queued item and a `forget_locked` locked item both read `[pending rewrite]`, with detail and condition cleared. The old text is found in no table (audit before/after scrubbed), not in `inspect item`, not in `exportAll`, and not on disk. A next-session turn whose words match does not show it (recall, standing and profile all exclude queued items). A rewrite reply that fails validation leaves the tombstone. The successful rewrite prompt held only the remaining origin record (`狗狗三岁了`), and the result was `用户的狗三岁了`. |
| 3 | Link precision vs misses | **hole** | My battery: **8 of 23 real copies missed**, **3 of 12 unrelated pairs linked**. Details below. |
| 4 | Side effects of `context` | **holds** | `evidence_count` stays 1 with a context link; status and F4 use cited evidence only; `inspect item` lists the relation as `context`. Forgetting a context-only record → item queued and tombstoned (0 hits). Forgetting the origin while only context remains → item deleted. Migration v3 on a populated v2 store: version 3, evidence rows kept, index recreated, `foreign_key_check` clean, forget works afterwards. |
| 5 | Is the limit visible to the user? | **holds** | A missed copy (`小雨`, below) is found by `valise inspect items --text 小雨` (exit 0), so a user who knows what to look for can forget it by hand. Nothing warns them that they need to. |

## H1 (high): short verbatim copies are not linked

- **Where:** `src/compile/compile.ts` `copiedFrom`. It needs a shared 4-character CJK window, an ASCII run of ≥ 8 letters, a ≥ 4-character token with a digit, a capitalised token of ≥ 5 letters, or ≥ 2 shared keywords.
- **End-to-end:** records `我前任叫小雨，别再提了` (uncited) and `我最近在学吉他`. The model's gist `用户在学吉他，想弹给小雨听` cites only the second. The item gets evidence `[origin]` only. After `forgetRecords([前任 record])`, `items` still holds `小雨` (1 byte hit).
- **Missed copies in my battery** (each one a verbatim token):

  | Source record | Gist | Missed token |
  |---|---|---|
  | `我前任叫小雨` | `用户提到小雨` | 2-character name |
  | `她叫王芳` | `用户的同事王芳` | 2-character name |
  | `我前任叫雨` | `用户提到前任雨` | 1-character name |
  | `My cat is called Mimi` | `用户养了一只叫 Mimi 的猫` | short name, English → Chinese |
  | `I live in Brno now` | `用户住在 Brno` | short place, English → Chinese |
  | `bank is ING` | `用户用 ING 银行` | acronym |
  | `京A12345` | `京Ａ１２３４５` | full-width copy |
  | `钟楼` | `钟 楼` | space-split |

- **Linked correctly:** short names inside a Chinese source (`Mimi`, `Brno`, `Muse`), case changes (`TOMASZ`/`tomasz`), `A73`, `0315`, `42号`, drug and allergy terms, punctuation-split `密室、钟楼`, `purple-otter` → `purple otter`, quotes, `豆豆`.
- **Spurious links (cost only: a tombstone and a rewrite call):**
  - `我今天也喜欢吃面` ↔ `用户喜欢今天去跑步`
  - `我觉得还可以` ↔ `用户觉得工作还可以接受`
  - `我在北京` ↔ `用户在北京工作`
- **Why high:** people's names are the most common private token in a companion's memory, and the model copies them verbatim all the time. The doc's known limitation covers paraphrase. A literal two-character name is a copy the user would expect "forget" to remove.
- **Direction:** errors should lean towards linking.
  - Treat any shared CJK run of ≥ 2 characters as a copy, unless both characters are function characters or the run is on a short common-word list (今天, 觉得, 可以, 喜欢…).
  - Treat any shared ASCII token of ≥ 2 letters that is not a function word as a copy. Compare case-insensitively.
  - NFKC-normalise both texts (full-width) and strip inner whitespace in CJK runs before comparing.
  - Spurious links only cost a rewrite.
  - Alternatively, link every user record shown in the extract request whose own keys appear anywhere in the gist (one shared distinctive key, not two).

## Verdict on "forget this deletes completely"

**Does not hold yet, as stated.**
- Holds: forgetting removes every copy the store can trace: raw records, cited items, items that copied ≥ 4 characters or ≥ 2 keywords, snapshots, injection logs, audit text, FTS, WAL. Queued items lose the text immediately (tombstone). No compile has to run first, and a running compile cannot write it back.
- Does not hold: a short verbatim token (a name, a place, an acronym) that the model copied from a record it did not cite stays in the item until the user finds it with `inspect items --text` and forgets that item too. Paraphrase is untracked by design.
- With H1 fixed and the paraphrase limit stated to the user, I would call the line held.

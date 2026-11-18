# M-fix-9 report: precise context links

Role: dev. Model: Opus 5.5, medium. Not committed. I did not touch `adapters/`, `docs/`, `eval/datasets/`, `future/` or `AGENTS.md`. The orchestrator approved the plan on 2026-11-18 and added one check: a lone, short, capitalised ASCII name copied into a gist must link, tested realistically. Done; see below.

## Summary

| Item | State | How I know |
|---|---|---|
| 1 Ignore function characters / words and the probe's generic phrases | fixed | measured: the probe goes from 5/8 to **0/8** spurious |
| 2 Context-only keyword rule; F4 unchanged | fixed | measured: all fix5 / F4 tests pass unchanged; a test pins F4 still matching `一起去` |
| 3 Tests: probe ≤ 1 spurious, real copies link, pinned miss | done | measured |
| 4 Re-measure on the M2 fixture | 0 links (0 spurious) | measured |
| Fresh probe (not in the sheet; guards against tuning to the probe) | **4/8 spurious, 5/5 real copies linked** | measured, below |

## What changed

Only `copiedFrom` in `src/compile/compile.ts`, which is used only by the context linker, plus the new `test/fix9.test.ts`.

- **Masking:** the generic phrases `觉得这个`, `一起去`, `知道了`, `is fine`, `really like` are masked in both texts first.
- **CJK / mixed windows:** a shared 4-character window counts only if it holds at least one character that is not in the function set (`的了是在我你他她它这那有也就都和与及吗呢吧么啊着过个们`) and not punctuation.
- **ASCII, matched on words:**
  - a shared run of consecutive words with ≥ 8 letters that contains a word outside the function list (the sheet's list plus `user is it to a i`); or
  - a shared token of ≥ 4 characters containing a digit (IDs, plates); or
  - a shared capitalised or mixed-case token of ≥ 5 letters, compared case-sensitively on the original text (names and brands: `Tomasz`, `OnePlus`).
- **Keywords:** the F4 `contentKeys` on the masked texts, ignoring keys made only of function characters or words, needing `min(2, n)` shared.
- **F4 itself is unchanged:** `sharesContent` still decides `user_stated`.

## How it was verified

1. **Tests first (measured).** On the M-fix-8 code, 3 of 12 failed:
   - the probe pair test (5 linked);
   - the mixed-case brand `OnePlus` (missed by the old rule);
   - the pinned miss (the old rule linked it).

   The real-copy tests passed before and after; that is their job (they guard against losing recall).
2. **One test correction (stated so Audit can judge it).** My first pinned miss, `这也就那样`, links under the new rule, and correctly so: the window `也就那样` contains `样`, a content character. The pinned miss is now `就是这个了吧` → `用户说就是这个了`: the copied `是这个了` is made only of listed characters. The `这也就那样` case stays in the test as a link.
3. **Final run from the repo root (measured).** `npm test` passes **419/419, exit 0**. `npm run typecheck` exits 0. The draft Pi E2E prints `E2E PASS`. All fix5 (F4) and fix8 (lineage, tombstone) tests pass unchanged.

### Tests in `test/fix9.test.ts`

- **The 8 M-fix-8 probe pairs:** at most 1 links (measured: 0). The two real copies from that probe (`我下周要出差`, `密室在钟楼背后`) still link.
- **Real copies link:**
  - the H1 sentence;
  - the English rare word `Vaultwarden`;
  - **a lone `Tomasz`** (record `我同事 Tomasz 下周来马德里`, gist `用户的同事叫 Tomasz`; nothing else shared);
  - `乌斯怀亚`;
  - the plate `A12345`;
  - `Ollantaytambo` inside a paraphrase;
  - `OnePlus`.
- **Through `compile`:** the gist `用户在设计公司上班，同事叫 Tomasz` cites only the job line; the Tomasz line gets a `context` link.
- **Pinned miss:** `就是这个了吧` → `用户说就是这个了` is not linked (documented limit).
- **F4 untouched:** `sharesContent('我们一起去吧', …一起去爬山)` is still true, and the hostile `嗯，好的明白` case is still false.

## Measurements

**M2 fixture (9 candidates, replayed):** run 1 has 6 candidates and 0 context links; run 2 has 3 candidates and 0. No spurious links, as before.

**The M-fix-8 probe (8 unrelated pairs + 2 real copies):** before **5/8** spurious, after **0/8**; real copies **2/2** before and after.

**A fresh probe I wrote after the fix**, to check I had not just tuned to the first probe (8 unrelated pairs, 5 real copies, all invented):

| Record | Item gist | Result |
|---|---|---|
| 我觉得还行吧 | 用户觉得新工作还行 | spurious link |
| 今天天气不错 | 用户今天去看了牙医 | no |
| 我想一想再说 | 用户想换一个新手机 | no |
| 没事，我自己来 | 用户自己做了晚饭 | no |
| 好啊，可以的 | 用户可以周三下午开会 | no |
| That sounds great | The user thinks Lisbon sounds great for a trip | spurious link |
| I am not sure about that | The user is not sure about moving to Berlin | spurious link |
| Thanks a lot | The user thanks the assistant a lot for the help | spurious link |
| 我女儿叫朵朵，今年五岁 | 用户的女儿叫朵朵 | linked (real) |
| 我的工号是 77821 | 用户工号77821 | linked (real) |
| 我在 Zalando 上买的 | 用户常在 Zalando 购物 | linked (real) |
| 我住在 Calle de Alcalá 附近 | 用户住在 Calle de Alcalá 一带 | linked (real) |
| 我对青霉素过敏 | 用户青霉素过敏 | linked (real) |

**Result: 4/8 spurious, 5/5 real.** The remaining spurious links are verbatim copies of generic chat phrases (`觉得还行`, `sounds great`, `not sure about`, `thanks … a lot`): the gist really does repeat the user's words, they just carry little information.

**Not done:** growing the phrase list until this set also passes would only move the overfit to a third probe. Per the sheet's bias, I left it.

**What it costs:** when a user forgets such a line, an item that repeated those words gets a needless tombstone and one rewrite call. It is never a leak.

**If real use shows the cost matters:** a general fix would be a word-frequency list (top few thousand Chinese and English words) instead of hand-picked phrases. That is a design choice, not a patch.

## Notes for the orchestrator

- **`test/fix8.test.ts` is untracked** in the working tree (`git status`). The M-fix-8 commit seems to have left it out; please add it with the next commit. `fix9.test.ts` is new and also untracked.
- `AGENTS.md` (untracked, repo root) was not touched.

## What is left

- Nothing in this task.
- The paraphrase limit and the frequency-list idea above are for later.
- The Pi adapter waits for the user's hook decision.

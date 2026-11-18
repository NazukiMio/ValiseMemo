# M-fix-14 report: private items are recalled when the topic matches

Role: dev. Model: Opus 5.5, medium. Not committed. **No real-model call.** I did not touch `docs/`, `AGENTS.md`, `eval/`, `future/` or `lab/pi/package*.json`.

The orchestrator approved the plan on 2026-11-18: the contiguity rule, and aliases for **all** items. Its conditions:
- (1) aliases are tolerant of a weak model;
- (2) cap and redaction;
- (3) open-recall numbers before/after, and a spurious-alias test;
- (4) forget coverage of aliases with a byte test.

**Finish line: met with scripted data (measured).**
- H1 (the user's own words inside a longer question) now surfaces the private health item in `<memory-private>`.
- H2 (the paraphrase 失眠) surfaces it through an alias.
- P1, P2 and P3 do not surface it, with or without a spurious alias.

**Not measured:** whether Grok writes useful aliases. That is the Test session's re-run.

## Numbers on the probes (health gist from run 4)

| Probe | Before: relevance / shown? | After: shown? | Through which rule |
|---|---|---|---|
| H1 我最近睡得不好，你还记得我平时是怎么应对的吗？ | 0.444 / **no** | **yes** | contiguous run 最近睡得不好 (5 shared terms) |
| H2 我又失眠了，之前说过的那个办法是什么来着？ | 0 / no | **yes** with aliases (失眠); no without | alias 失眠 |
| P1 我想点杯咖啡，你觉得点什么好？ | 0 / no | no | — |
| P2 下周轮到谁倒垃圾？今天是 11 月 18 号。 | 0 / no | no | — |
| P3 我这周什么时候去攀岩来着？还有 Mira 现在住哪个城市？ | 0 / no | no | — |
| P1/P2/P3 with a spurious alias `咖啡因` on the item | — | no (P1 has 咖啡, not 咖啡因); `咖啡因会不会影响我晚上睡觉` → yes | alias needs all its terms |

Before: measured with the old scorer. After: measured in `test/fix14.test.ts` through `preTurn`.

## Design as built

### Topic match (`retrieve/tokenize.ts`, `topicMatch`)

This is the gate for private and suppressed items in `recall.mayShow`. It passes if any of these holds:
1. **relevance ≥ 0.5 and ≥ 2 distinct shared terms;**
2. **a contiguous run of ≥ 2 shared terms** (overlapping or adjacent in the message) covering ≥ 2 content atoms: 最近睡得不好, or two adjacent Latin words;
3. **every term of one of the item's aliases appears in the message.**

**One deviation from the plan, stated.** The plan kept today's rule (relevance ≥ 0.5 alone) as the first path. My negative tests showed that this rule already let two of them through, because a short message made of one word is fully covered by it:
- `最近怎么样` scores 0.500;
- `Mira 下周来看我` against a private Mira item scores 0.571.

So path 1 also needs ≥ 2 shared terms.
- **Cost:** a lone shared word (`我失眠了` against an item saying 失眠) no longer passes on lexical grounds; it passes through an alias.
- **This also makes suppressed items slightly stricter** (they use the same gate). All existing tests pass unchanged.
- **Open items are not gated:** their recall did not change, measured below.

### Aliases

- **Extract schema:** `aliases` is optional. `looseAliases` silently drops a non-array, non-strings, empty, > 12 characters, stop-word-only (no terms after `analyze`) and duplicate entries, and keeps at most 5. It never fails the candidate (tested with all of these mixed).
- **Store:** migration **v5** `items.aliases TEXT NOT NULL DEFAULT '[]'` (JSON). `cleanAliases` trims, de-duplicates, caps at 8, and **drops any alias that redaction would change**: a secret-looking alias is never stored, not even as `[REDACTED]`.
- **Recall:** aliases are part of the item's index text (FTS candidates and relevance) and of the alias rule. They are **never rendered**; tested that a recalled item's line does not show them.
- **Merge:**
  - a new item takes the candidate's aliases;
  - a supplement unions both sides (cap 8; tested);
  - `time_update` and exception take the candidate's aliases.
- **Audit:** the create audit omits them (like gist); the update audit stores only their **count**. Tested: no alias text in `audit_log`.
- **Forget:**
  - row deletion drops them;
  - the tombstone sets `aliases = '[]'`;
  - the rewrite after a forget sets `aliases: []`, since old aliases may carry forgotten words;
  - the sweep matches gist + detail + condition + **aliases**.

  Byte tests: 0 bytes after deletion, after tombstone, and after a sweep hit through an alias (`Zorblat` as an alias of a coffee item).
- **Prompt:** one rule with the sleep example; the JSON template and two examples carry `aliases`.

## Open-recall effect (orchestrator condition 3)

**Existing fixtures:** no fixture or test item has aliases, and open items have no topic gate, so open recall on them is unchanged. All existing retrieve, recall and M2 tests pass unchanged (measured: 558/558).

**A 30-item store with 10 paraphrase-style probes.** Measured with a scratchpad script that ran `recall` on the committed code (a temporary worktree of HEAD, removed afterwards) and on the new code:

| Code | Items recalled over 10 probes | Relevant | Spurious |
|---|---|---|---|
| Before (HEAD) | 4 | 2 (托莱多, 作品集) | 2 (`用户最近睡眠不好`, via the shared 最近) |
| After, items without aliases | 4 | identical to before | identical |
| After, items with invented aliases | **11** | 9 | the same 2 as before |

**What it means:**
- Aliases mostly add correct hits for paraphrased questions: 失眠 → sleep, 早餐 → coffee, 宠物 → cat, Linux → Fedora, 小说 → book, 摄影 → camera, 钢琴 → 坂本龙一.
- They added no new spurious hits here. The 2 spurious ones (via 最近) were there before.
- Open recall is wider with good aliases. With poor aliases it could be noisier; that depends on the compile model (not measured).

## How it was verified (measured)

1. **Tests first.** `test/fix14.test.ts` (15 tests) did not load before the change (`topicMatch` did not exist). After the first implementation, 1 test failed: the negative-cases test, which is the deviation above.
2. **Fix-off check (file restored, `cmp` identical).** Contiguity rule disabled → 2 tests fail (the H1 `topicMatch` test and the H1 `preTurn` test).
3. **Fixtures rehashed** (the prompt and examples changed; replies unchanged), the same dump → old-hash → `git mv` mechanism, in two passes:
   - `e06a82652eb055caf6d7` → `430e681091bcc382aaa6`;
   - `1203cb2fe1c3083974e1` → `eddbe362c5711d40635d`.
4. **Existing test change:** `retrieve.test.ts` builds a full `ItemRow` literal, which now has `aliases: '[]'`. No other existing test changed.
5. **Final run.**
   - `npm test` passes **558/558**;
   - `npm run typecheck` exits 0;
   - the e2e prints `E2E PASS`.

## Files

| File | Change |
|---|---|
| `src/retrieve/tokenize.ts` | `topicMatch` |
| `src/retrieve/recall.ts` | The gate uses `topicMatch`; index text includes aliases |
| `src/store/schema.ts` | v5 |
| `src/store/items.ts` | `aliases` column and type, `cleanAliases`, `aliasesOf`, `ALIASES_MAX`; audit without alias text |
| `src/compile/schema.ts` | `Candidate.aliases`, `looseAliases` |
| `src/compile/compile.ts` | Aliases to new items, union on supplement, cleared on rewrite |
| `src/store/forget.ts` | Tombstone clears aliases |
| `src/store/sweep.ts` | Matches aliases |
| `packages/prompts/extract.md`, `extract.examples.json` | Alias rule and examples |
| `test/fix14.test.ts` (new) | 15 tests |
| `test/retrieve.test.ts` | Literal |

## Doc lines to change (for the orchestrator; not edited)

- **06 §6.2**, the `private` row ("只在话题相关时召回"): topic match = the user's own message, and one of: relevance ≥ 0.5 with ≥ 2 shared terms; a contiguous run of ≥ 2 shared terms (≥ 3 characters); or one of the item's retrieval aliases appears in the message.
- **04 §4.4**, the items table: add `aliases TEXT NOT NULL DEFAULT '[]'`: retrieval aliases (JSON, ≤ 8, redacted). Indexed for recall, never rendered, never audited as text; cleared by tombstone and by the forget rewrite; covered by the sweep.

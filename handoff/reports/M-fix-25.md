# M-fix-25 — Close two boundaries in the history sweep

## Changes

- `packages/core/src/store/forget.ts` excludes the generated rotation prefix and day, week or multi-day position from the injection text used for matching. It retains the gist, phase label and condition as text candidates. The rule matcher recognizes retrieved item lines in the ordinary and private sections. It uses the stored item order and item kind for exception lines whose heading hides the original kind. It keeps the gist and phase label separate for CJK matching. Pi and stored injection text use their existing render format.
- `packages/core/src/store/forget.ts` checks the feedback of surviving injections that still point to snapshots selected for deletion. It uses the existing normalized literal matcher and removes only matching feedback before clearing those snapshot references. The result counts affected feedback once. Feedback on dropped injections follows the existing cascade, and retention expiry follows its existing path.
- `packages/core/test/fix23.test.ts` covers real rotation rendering through `preTurn` and the linked-feedback case in a file-backed store.

## Measured verification

The history regression tests ran against the baseline store implementation from `95ed39c` and the updated implementation. In each of the three generated rotation cases the baseline dropped the unrelated injection. The fix preserved the rule, exact rendered injection and linked feedback for the day, week and 14-day block formats. The day format was tested on a real exception child. A genuine retired copy of the target word in a gist, phase label, or condition still removed the injection and its feedback. Cases with an ambiguous gist delimiter or a condition that looks like a generated display remained eligible for matching.

The file-backed test measured the unsupported name after forgetting.

| Check | Baseline | Fixed |
| --- | ---: | ---: |
| Feedback rows containing the retired name | 1 | 0 |
| Literal UTF-8 copies in the DB | 1 | 0 |
| Literal UTF-8 copies in the WAL | 0 | 0 |
| Literal UTF-8 copies in the SHM | 0 | 0 |

The fixed store also had zero copies after closing. The clean dynamic injection kept its nonmatching feedback and lost its stale snapshot reference. A separate feedback row containing an unsupported literal retained its link to an unaffected snapshot. The forget result counted both feedback removals, one through the existing dropped-injection cascade and one through the dropped-snapshot link.

The focused command passed 71 tests.

```sh
node --test --experimental-sqlite --no-warnings \
  packages/core/test/forget.test.ts packages/core/test/forget-fix3.test.ts \
  packages/core/test/fix10.test.ts packages/core/test/fix13.test.ts \
  packages/core/test/fix23.test.ts
```

- `npm test` passed 698 tests.
- `npm run typecheck` passed.
- `git diff --check` passed.

## Legacy format

Older injection rows can contain only flattened render text and an ordered list of item IDs. The matcher treats a single complete rotation signature at the expected boundary as generated. A user string that exactly imitates that full signature in the same location can be indistinguishable. Lines with competing delimiters or a position following the apparent start of a condition fall back to matching the full content. An exception line also falls back to full-content matching if the stored item order cannot be aligned or its rule kind cannot be established. These limits follow from the existing persisted format.

No design conflicts or task work remain.

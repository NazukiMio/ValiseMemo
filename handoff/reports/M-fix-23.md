# M-fix-23 — Sweep retired literal copies during forgetting

## Changes

- `packages/core/src/store/sweep.ts` prepares the history matcher from the same normalized units used by the current-item sweep. Surviving raw records still supply support. The document-frequency corpus remains surviving records and current items.
- `packages/core/src/store/forget.ts` removes matching profile snapshots and rendered injections inside the existing forget transaction. A dropped injection's feedback goes with it. A surviving injection that references a dropped snapshot keeps its row and feedback, with the snapshot link cleared. Removed snapshots set `profile_dirty`. The forget generation advances through the existing commit path.
- `packages/core/src/store/forget.ts` decodes the content fields in item-edit audit images and clears each matching image. It preserves the other image when clean and leaves pure metadata events available for inspection. Historical matches do not queue a clean, independently supported current item.
- `packages/core/test/fix23.test.ts` reproduces the two-Han-character residue using a file-backed store, a scripted compiler client, a real turn, and a subsequent item edit. It also tests normalization of text with an escaped newline and checks that generated injection tags, handles, item labels, and audit JSON keys do not count as copies.

## Measured verification

The first test reproduced the failure before the store changes. The fixed run measured the same files immediately after forget and before another compile. The fourth baseline byte occurrence is accounted for by the deliberately seeded feedback on the matching injection.

| Check after forget | Baseline | Fixed |
| --- | ---: | ---: |
| Matching profile snapshots | 1 | 0 |
| Matching rendered injections | 1 | 0 |
| Matching audit images | 1 | 0 |
| Literal UTF-8 occurrences in the DB | 4 | 0 |
| Literal UTF-8 occurrences in the WAL | 0 | 0 |
| Literal UTF-8 occurrences in the SHM | 0 | 0 |

The test rechecked DB, WAL and SHM after close and found zero occurrences. The next logical session used a clean deterministic profile. The item, injection and profile CLI inspection paths exposed no retired literal. The corrected item and its version, the independently supported control, the clean edit image, the clean snapshot, and both clean feedback rows survived. The matching injection and its feedback were removed. The unrelated injection that used the dropped snapshot survived with its reference cleared.

The focused command passed 63 tests.

```sh
node --test --experimental-sqlite --no-warnings \
  packages/core/test/forget.test.ts packages/core/test/forget-fix3.test.ts \
  packages/core/test/fix10.test.ts packages/core/test/fix13.test.ts \
  packages/core/test/fix23.test.ts
```

- `npm test` passed 690 tests in the shared checkout.
- `npm run typecheck` passed.
- `git diff --check` passed.

## Scope and remaining work

The historical scan runs synchronously during forget when eligible units exist. It streams snapshots, injections and audit images, retaining identifiers of matches for cleanup. Runtime grows with stored history size and the number of eligible units. No large-store timing was measured. A matching snapshot, rendered injection, or audit image is cleared as a whole because there is no reliable way to reconstruct just the sensitive segment. The shared policy still skips supported and high-frequency units and can miss paraphrases. The audit scan covers the existing item-edit text fields. Other audit events use fixed metadata.

No design conflicts surfaced. No work remains within M-fix-23.

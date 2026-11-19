# M-fix-20 report

## Changes

- `packages/core/src/retrieve/recall.ts`: filter private aliases against eligible open-item terms before constructing the candidate index, lexical analysis, and explicit alias analyses. Eligible open rows still include profile exclusions. Existing sibling, scope, and suppression logic is unchanged.
- `packages/core/test/fix20.test.ts`: invented Chinese shop regression checks the private item stays out, the open item remains recallable, an excluded open profile item still gates the alias, and the private substantive topic remains recallable.

## Verification

- Measured before the fix: `node --test --experimental-sqlite --no-warnings packages/core/test/fix20.test.ts` failed because the shared alias recalled the private item.
- Measured after the fix: `node --test --experimental-sqlite --no-warnings packages/core/test/fix20.test.ts packages/core/test/fix18.test.ts packages/core/test/fix14.test.ts packages/core/test/fix15.test.ts` passed 49 tests, including valid private aliases and sibling rules.
- Measured: `npm test` passed 675 tests; `npm run typecheck` passed.

## Limitations and design conflicts

No provider calls or real-user data were used. This is deterministic test evidence, not a real-model smoke run. No design conflict found; no remaining task work identified.

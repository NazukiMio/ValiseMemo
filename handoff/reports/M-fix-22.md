# M-fix-22 — Keep explicitly marked content out of strict cloud compilation

## Changes

- `packages/core/src/compile/compile.ts` resolves the privacy gate before draining the rewrite queue or compiling a range. The staging selection and completion update both honor the gate. Marked directives stay pending for the next eligible local range, and their raw records stay stored.
- Forget rewrites defer an entire entry when any surviving origin or support input is marked. The entry keeps its tombstone and queue row, and the drain continues with eligible entries.
- Merge alternatives use the retained markers on their stored evidence, including origin, support, and context links. The compiler drops marked alternatives before taking the top five. A marked item among the profile picks leaves the rebuild dirty so the existing deterministic profile render is used.
- `packages/core/test/strict-compile.test.ts` exercises the four request surfaces using invented Chinese sentences and recording stubs. It checks ordinary extraction and staging, the staging completion path for an already cited record, queue progress past a blocked entry, the merge cutoff, a stored context link created by local compilation, and recovery under local compilation.

## Verification

- **Measured on the baseline.** `node --test --experimental-sqlite --no-warnings packages/core/test/strict-compile.test.ts` reproduced all four cloud request leaks. The local staging control passed.
- **Measured after the fix.** The focused command passed all 5 tests. The cloud stubs received none of the marked literals across the recorded requests. Ordinary facts, ordinary directives, and the eligible queued rewrite compiled. The protected directive and rewrite remained pending until a local compile, and the profile used the deterministic render until a local rebuild.
- **Measured on the shared stage checkout.** `npm test` passed 687 of 687 tests, `npm run typecheck` passed, and `git diff --check` passed for the implementation diff.

## Concurrency and scope

**Inferred from the code.** Capture persists each record's sensitivity with its text. Staging and rewrite selection read the marker and the relevant input together. Strict cloud merge and profile selection use the existing synchronous SQLite transaction helper to read item text and provenance in one database view. The transaction ends before a model call, and the existing forget-generation and write guards still apply to results. Each compile resolves one privacy configuration at entry. These checks did not exercise a separate process changing the store at the instant of selection.

Protection of derived item text depends on retained, explicitly marked provenance. The existing watermark still applies to historic raw records, and pending staging resumes on a later eligible range. Verification used offline stubs. No design conflict or remaining task work was identified.

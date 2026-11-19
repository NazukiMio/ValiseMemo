# M-fix-19 — Preserve a supplement that shares evidence

## Changes

- `packages/core/src/compile/compile.ts` checks a supplement's persisted effect before treating it as already applied. The proposed gist and any supplied detail are compared after store redaction. The merged aliases are compared after store cleaning and capping. Every cited record must also be linked. A write keeps the target ID and uses the existing evidence and versioned update paths.
- `packages/core/test/fix7.test.ts` covers a single invented Chinese turn with both a preference and a boundary. It interrupts compilation after the supplement is stored and before the watermark advances. It checks the target identity, supplemented gist and detail, capped aliases, and single origin link. The retry reaches the supplement decision, records it as already applied, and leaves the target row and evidence unchanged.

## Verification

- **Measured on the baseline.** `node --test --experimental-sqlite --no-warnings --test-name-pattern='a supplement preserves a boundary' packages/core/test/fix7.test.ts` failed with the original preference gist in place of the expected supplemented gist.
- **Measured after the fix.** `node --test --experimental-sqlite --no-warnings --test-name-pattern='a supplement preserves a boundary|N10:|F10:|a supplement on a locked item' packages/core/test/fix7.test.ts packages/core/test/fix6.test.ts` passed all 5 tests. This covers the new regression, the locked target, and the existing reworded, aborted-run, and distinct-same-kind cases.
- **Measured after the fix.** `npm test` passed 675 of 675 tests. `npm run typecheck` and `git diff --check` passed.
- **Measured on the isolated T-smoke-2 case.** An inline driver run with `node --experimental-sqlite --no-warnings --input-type=module` used the original synthetic coffee turn, the two coffee candidates from `extract/7ac34dfe983136e49f70.json`, and the recorded decision from `merge/0a3d37734afe541ec488.json`. Both candidates cite `r1`. The preference and boundary have distinct kinds. The compiler made one scripted merge request and reported `created=1`, `supplemented=1`, and `alreadyApplied=0`. The sole item stored the recorded merged gist with the coffee boundary and one origin link.
- **Inferred from the code and confirmed for the recorded pair.** The earlier candidate check only compares items of the same kind, so a persisted preference does not block this boundary from reaching merge.

## Limitations

The T-smoke-2 check isolated the recorded coffee compiler case. Live model output and the full Pi session were outside this verification. All checks ran offline. No design conflict or remaining task work was identified.

# M-final-5 — Pi MVP audit

**Verdict at 369db655cd948c90924ff2b604d2e619dbe12799: FAIL.** Five high-severity findings affect privacy, forgetting or retention of an explicit instruction. One medium-severity finding concerns a malformed privacy override. The ordinary Pi lifecycle and default recording controls passed.

The comparison starts at `cd0231a`, the M-final-4 baseline. File and line references below refer to `369db65`. All observations used disposable synthetic data, a scripted client, the two indicated recorded smoke replies, or Pi's loopback stub. This report is the only audit deliverable. No provider, private dataset or live memory store was used. Parallel Dev work is outside this verdict.

## Findings

### H1 — Strict cloud compilation discloses explicitly marked content

**Requirement.** Section 6.2 of the privacy design promises local-only compilation of explicitly marked records under strict mode. Scope and visibility are separate settings. The classifier limitation concerns content first identified by the model.

**Measured, three independent paths.**

1. Append a sensitive user directive with a unique marker, add its staging row, and append an ordinary user message. Compile under `strict/cloud` with a stub returning an empty candidates array. Both extract and profile requests contained the marker. One open, confirmed fallback directive was stored. The raw-row filter at `packages/core/src/compile/compile.ts:435` works, but the pending staging query at line 333, extract directives at line 343 and uncited fallback at line 365 bypass it.
2. Create a private item with two supporting records. Keep a sensitive record and forget the other. Under `strict/cloud` the subsequent compile made a rewrite request containing the marked record verbatim and cleared the queue. The call at `packages/core/src/compile/compile.ts:246` supplies no config to the queue drain. Lines 975–981 read and serialize every surviving origin/support.
3. Under `local/local`, compile a marked health record into an open item. Switch to `strict/cloud` and append an ordinary record with only a weekday in common. The next extract excluded the distinct health marker. Both the merge and profile requests contained it in a previously compiled gist. See `packages/core/src/compile/compile.ts:665` and `packages/core/src/compile/compile.ts:934`. The original marked source and its evidence link still existed.

**Correction.** Apply the effective routing policy to all cloud compile inputs, including staging and rewrite evidence. Hold a rewrite that requires marked evidence and keep its tombstone available for local processing. Skip affected derived items when constructing cloud merge/profile inputs and preserve the locally available ordinary memories. Existing evidence can establish whether an item cites an explicitly marked source. No classifier, new tier, or global change to previously selected visibility is needed. Normal Pi turns currently create unmarked records. The first two reproductions use the supported core record mark, as does the existing strict regression.

### H2 — Forget leaves an obsolete short literal in three durable store surfaces

**Requirement.** Section 4.6 requires sweeping unsupported short literals, and section 6.5 includes ValiseMemo's own store in the deletion guarantee. The witness has no surviving raw support, no high-frequency exclusion and no paraphrase.

**Measured.** Use real compile with two user records. One introduces an uncommon two-Han-character name. The other requests a recurring reminder. The scripted extraction produces a confirmed standing directive that copies the name but cites only the reminder. The compiler reported one create, zero context links, and a written profile. Emit an unrelated turn using the original session's empty frozen profile so the standing item is rendered and logged. Edit the item's gist through `updateItem` to remove the name, then forget the name record. The result reported one deleted record, zero swept items, zero dropped snapshots and zero dropped injections. The WAL checkpoint succeeded.

| After forget | Marker hits |
| --- | ---: |
| Current records and current item gists | 0 |
| Profile snapshot rows | 1 |
| Rendered injection rows | 1 |
| Audit before-images | 1 |
| Closed SQLite file, literal UTF-8 occurrences | 3 |

Both sidecars were absent after close. The new-session profile and the earlier injection view both still contained the name. The sweep searches current item fields at `packages/core/src/store/sweep.ts:99`. Snapshot matching at `packages/core/src/store/forget.ts:187`, injection selection at line 199 and audit scrubbing at line 220 depend on current tainted IDs. An earlier version that held a short copy falls outside that set.

**Correction.** Reuse the supported-unit and document-frequency rules when identifying historical copies. Drop matching snapshots and rendered injections with their dependent links/feedback, scrub matching audit text, and invalidate cached profiles in the same forget transaction. Preserve the independently supported, already-corrected item. Verify the stored fields, next-session render and literal DB/WAL/SHM bytes before another compile.

### H3 — An active Pi session either drops the next turn or resends a revoked profile

**Requirement.** Sections 5.1 and 6.5 require capture and inspectability for each turn. Sections 4.6 and 6.2 govern forgetting and topic-only private material. These checks concern newly composed ValiseMemo prompt sections following an explicit control action.

**Measured.** Register the actual adapter with an in-memory ExtensionAPI callback collector and a scripted registry, open its normal file-backed session, and send an initial turn. Change the store using a second connection, then send an unrelated user turn through the registered `before_agent_start` handler.

| Initially frozen profile | Second-connection change | Next ordinary turn |
| --- | --- | --- |
| Stored snapshot with the item | Forget its source record | Handler throws `FOREIGN KEY constraint failed`. A separate real `turn` check found zero rows for the new user text. |
| Deterministic render with the item, null snapshot ID | Forget its source record | Handler succeeds and writes the forgotten marker into its new system-prompt section. |
| Stored snapshot with the item | Apply the same open-to-private update and dirty flag as CLI `tier` | Handler succeeds and puts the private marker in the new system-prompt section. |

The adapter forwards cached IDs at `adapters/pi/index.ts:108`, replaces its cached profile only on a returned refresh at line 118 and emits its cached text at line 123. The core refreshes the profile only on rollover at `packages/core/src/hooks.ts:409`. At `packages/core/src/store/injections.ts:67` a deleted snapshot ID reaches the foreign-key-checked injection insert.

**Correction.** Invalidate the session's frozen profile on a relevant forget or privacy revocation before recording or building another model request. Cover both stored snapshots and deterministic renders, and clear the previous per-turn block if preparing a new turn fails. Keep ordinary session freezing and the stable prefix between control actions. Omitting the stale foreign key alone still emits the revoked text.

### H4 — A blocked multi-term private alias can authorize its own recall

**Requirement.** Section 6.2 excludes an alias shared with an open item's text as the sole topic match for private recall.

**Measured.** Create an open shop-hours fact and a private plan. Give the private plan one four-Han-character alias equal to the shop name. None of its gist, detail or condition mentions the shop. With the open item already in the frozen profile, ask an unrelated question about store hours. The private plan appeared in the per-turn block. With the alias removed and every other input identical, the private plan stayed out.

The explicit alias check removes the colliding alias at `packages/core/src/retrieve/recall.ts:113`, but the text passed to the other topic checks at line 121 already contains all aliases from line 38. A single multi-term alias can satisfy overlap or contiguity by itself. The earlier single-Latin-name regression does not exercise this path.

**Correction.** Retain aliases in candidate search. Compute private topic overlap/contiguity using actual item text and evaluate eligible aliases separately. Preserve direct substantive matches, unique aliases, ordinary recall and the existing sibling rules.

### H5 — A valid same-record supplement loses an explicit boundary

**Requirement.** Sections 5.1 and 5.4 require explicit instructions to survive compilation and a supplement to retain the additional information. Retry handling must remain idempotent.

**Measured.** Use the first two candidates from the T-smoke-2 extract reply `7ac34dfe983136e49f70` and the exact merge reply `0a3d37734afe541ec488` in a fresh in-memory compile. The candidates have different kinds and share origin `r1`. The preference was created, and the merge requested a supplement containing the boundary. With both candidates citing the same record, the compiler returned `alreadyApplied=1`, `supplemented=0`. Only the original preference remained. As a control, add an independent record repeating the same boundary and change only its candidate evidence to `r2`. The same merge reply gave `alreadyApplied=0`, `supplemented=1` and the complete combined gist. Both runs made extract, merge and profile calls.

At `packages/core/src/compile/compile.ts:783`, already-linked evidence alone causes the entire supplement to be dropped before the update at line 810. The early same-kind gist check at line 646 cannot explain this particular loss because the candidate kinds differ. The paired test isolates downstream idempotency from extraction and advice filtering.

**Correction.** Distinguish an already-applied supplement from a new supported clause by checking the intended change against the current target as well as its evidence. Replaying an identical applied operation should leave evidence counts, item versions, aliases and audit writes stable.

### M1 — An invalid privacy override can silently open a category

**Requirement.** M-priv-2 specifies loud validation failures for invalid settings and one config reader shared by Pi and the CLI.

**Measured.** Run `VALISE_CONFIG=/private/tmp/valisememo-audit-no-settings.json VALISE_PRIVACY=health=open=private node --no-warnings packages/core/src/control/valise.ts privacy show` with the named file absent. Exit was 0 and effective health visibility was `open (env)`, weakening the balanced default. At `packages/core/src/control/config-file.ts:36` splitting on every equals sign and destructuring the first two parts discards the invalid suffix.

**Correction.** Require exactly one separator per override and validate the whole key and value. Keep documented per-category overrides and env-over-file precedence.

## Passing checks and limits

- **Measured.** `npm test` passed 673/673 across 92 suites. `npm run typecheck` and `bash -n lab/pi/run.sh` passed. The suite covers balanced/cloud defaults, local/open and strict/pending admission, category overrides, user-only lowering, approval, explicit secrecy and ordinary relation facts. Positive cases covered private direct recall, private siblings sharing user origin/support, sibling caps and budgets, and exclusions for open roots, context/assistant evidence, suppressed, expired or ineligible entries as exercised by the fixtures. A normal open fact can enter the profile and remain available on a new session.
- **Measured.** Existing M-fix-10/13/14 tests exercised short literal copies, normalization, aliases, mixed surviving support, tombstoning and disk checks. For a separate in-flight rewrite probe, forget one of three source records, then forget a second source inside the first rewrite await. The stale response wrote zero rewrites. The item remained a tombstone with one queued rewrite and no marker in the profile. A retry contained only surviving evidence, applied one rewrite and emptied the queue.
- **Measured.** Existing correction tests superseded the old item and rebuilt the profile after a correction/forget. The paired M-fix-16/18 fixtures retained the supported echoed Thursday and sleep clauses and removed the unsupported advice in their examples. Transport failures keep the watermark and pause. Repeated invalid content takes the separately audited skip path. None establishes the cause of Run 9's missing sleep clause. The T-smoke-2 report pairs its own extract reply with storage and locates its frequency/benefit omissions at extraction.
- **Measured.** `node lab/pi/e2e/e2e.mjs` first encountered sandbox loopback `EPERM`, then passed with scoped local loopback permission. Six chat calls produced six logged turns, one memory block per request and no tools. Seven successful compile requests matched seven call audit rows, with zero compile errors on the default path and no recordings. Rollover, shutdown and open-stdin checks passed. Eleven invalid recording configurations were rejected. Two Pi processes produced five private replayable replies for five calls. Schema rejection, invalid JSON, failed writes and shutdown abort had distinct measured outcomes.
- **Inferred from wiring.** Start, rollover, idle and shutdown use the selected compiler wrapper. The model bridge uses the selected Pi model or explicitly configured cheap-tier model. `model_location` is the operator's declaration, not endpoint discovery or provider selection. Core idle-timer/call-coalescing tests passed. A recorded real-Pi idle firing was not independently exercised.
- **Unverified or outside this verdict.** No live model was run and no published reliability rate follows from these cases. Pi/provider copies, retained opt-in synthetic recordings, uncited paraphrases, the known strict classifier boundary and the deferred sealed invocation interface remain outside the deletion/admission claims tested here. The previous smoke driver's global Pi settings write and its later isolated-settings correction are recorded in T-smoke-2. This audit used a temporary Pi agent directory for its real-Pi run. No change to those settings was required.

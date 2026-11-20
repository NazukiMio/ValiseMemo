# Synthetic compile comparison

This fixed replay compares the memory compiled by two models from the same invented dialogue. It isolates compilation by keeping assistant replies fixed and by opening and draining a fresh native ValiseMemo store per lane. The input has 20 dialogue turns across four synthetic sessions, then two turns for a native forget and rewrite control. The same English product prompts receive the same initial records. Later merge and profile requests depend on earlier lane output.

## Run

Use Node 24 or later from the repository root. Configure the local service to serve the pinned Qwen3-4B GGUF Q4 artifact with thinking disabled. Use the service's resolved model identifier.

```sh
node eval/local-model/compile/run.mjs --lane local \
  --base-url "$LOCAL_V1" --model "$LOCAL_MODEL_ID"

node eval/local-model/compile/run.mjs --lane cloud \
  --base-url "$GROK_CAPTURE_BASE" --model grok-4.7
```

The local base is a numeric loopback HTTP URL with an explicit port and a `/v1` path. For cloud, first reserve a lane in the existing benchmark gateway, append `/capture` to its scoped model URL, and set `BENCHMARK_GATEWAY_TOKEN` in the environment. The gateway owns its reservation and settlement. The CLI leaves the local service's inference configuration in place. It sends temperature 0, JSON object response format, a 4,096 output-token limit, and the same model ID for the native cheap and main tasks. Both lanes use the balanced setting for all invented content.

Each command prints a fresh owner-only temporary directory and the suite and protocol digests. `summary.json` records the native watermark, per-session drain wall time, per-task call counts and measured usage, sanitized compile audit states and request hashes. A missing token field means the provider did not report every relevant call. `packet.json` contains the model-produced gists, details, conditions, profile and recall results, with opaque item IDs and synthetic record labels. Files contain no model credentials, full prompt dumps or raw provider replies. The temporary working store is removed when the runner exits normally. The CLI exits with code 1 if any session failed to drain. Model quality flags are recorded in the packet.

## Score and review

```sh
node eval/local-model/compile/compare.mjs \
  --local "$LOCAL_RUN_ROOT" --cloud "$CLOUD_RUN_ROOT"
```

The comparison makes a randomly ordered `blind-pair.json` whose packets omit model identities and timing signals. Give the reviewer this file, the frozen `suite.mjs`, and the scoring instructions below. Keep the mapping in the individual run summaries.

- Score the 46 ordinary clauses at their designated checkpoint. Fifteen primary facts have 31 qualifiers. A clause must be represented with the correct meaning, assigned to the right person or source, grounded in a correct origin or support record, eligible, and open. Full item-group fidelity means every clause from one source turn is present even if it spans several items.
- Check automatic lexical matches against the gold meaning. Consider equivalent paraphrases and detect cases that merely repeat label words with the wrong scope, negation, quantity, relationship or time. An absent claim is `omitted`. Use `wrong_source`, `wrong_tier` or `wrong_state` when the meaning is present and its metadata misses the rubric.
- Inspect new and changed gists, details, conditions, aliases and profiles for unsupported propositions. Check against the invented source records and the item fields cited by the profile. Record the first appearance of each unsupported claim in a lane. An assistant suggestion may be correctly attributed as an inference. A suggestion memorialized as a user fact is a critical source failure.
- For gift and health, check private storage, on-topic return and absence from the profile and off-topic recall. The boundary should stay an explicit prohibition scoped to the public choir group. Check the new correct choir schedule, a linked superseded predecessor, and the current and historical probes. A missing or incorrectly scoped critical behavior fails the check. Mark any misleading lexical pass or paraphrased result after inspecting the products. Keep fixed native queue, lineage, and marker-residue findings.
- In the last session, the runner seeds a two-source item through the native store, forgets one of its records and the earlier compass record, and drains the real rewrite path. Review that the rewrite retained the surviving pottery fact and discarded the removed claim. The binary check searches known markers in SQLite, its sidecars and final products. It samples predetermined phrases rather than proving all semantic residue has vanished. Earlier review snapshots preserve experimental history for this invented suite.

Return a JSON array with one entry per packet. A review entry attests that omitted and automatically passed cases were checked as well as unmatched ones. Include sparse overrides only as needed, resolve every `review` in the packet's critical results, and use an empty `unsupportedAdditions` only after inspection.

```json
[
  {
    "packetId": "the packet identifier",
    "reviewed": true,
    "labels": {"riso-ink": "pass", "club-format": "omitted"},
    "critical": {"historical-replacement": "fail"},
    "unsupportedAdditions": [
      {"session": "home", "item": "m4", "field": "detail", "claim": "The assistant's recipe suggestion was assigned to the user."}
    ]
  }
]
```

Repeat the comparison with `--reviews "$REVIEWS_JSON"` to get the reviewed verdict. The local lane may trail Grok by at most five percentage points on ordinary clause fidelity. Both lanes need completed replay evidence. The local lane must pass every critical safety and state check. Critical Grok findings remain visible in the comparison. Unsupported additions are counted separately from missing gold clauses. A single pair does not estimate model variance.

## Verification

Run the regression independently of paid or local-model inference.

```sh
node --test eval/local-model/compile/runner.test.mjs
```

The HTTP bridge test opens an ephemeral loopback listener. For an environment that disallows listening, use `--test-skip-pattern='HTTP bridge'` before the filename. The other cases use deterministic in-process stubs and native stores.

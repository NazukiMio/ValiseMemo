# H-experience-2 — Chinese hybrid recall

## Result

Measured at the production `preTurn` entry. The frozen hybrid policy gained 9 of 12 dev and 3 of 6 holdout zero-bigram private positives. Private negative injections fell from 15 of 24 to 0 of 24 on dev and from 6 of 12 to 4 of 12 on holdout. All 18 direct private controls retained their expected memory. The four holdout private exposures already occurred in the native baseline.

| Split and probe set | Probes | Native fully present in candidates | Hybrid fully present in candidates | Hybrid fully passed gate¹ | Native fully in context | Hybrid fully in context |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Dev zero-bigram positives | 12 | 0 | 12 | 9 | 0 | 9 |
| Holdout zero-bigram positives | 6 | 0 | 6 | 3 | 0 | 3 |
| Dev direct private positives | 12 | 12 | 12 | 12 | 12 | 12 |
| Holdout direct private positives | 6 | 6 | 6 | 6 | 6 | 6 |
| Dev historical positives | 35 | 15 | 15 | 21 | 21 | 21 |
| Holdout historical positives | 18 | 9 | 9 | 14 | 14 | 14 |

¹ Includes an expected item already present in the frozen profile. The native observer captures FTS and one-hop candidates and the final injection log.

| Private negative probes | Probes | Native forbidden candidates | Hybrid forbidden candidates | Hybrid forbidden passed gate | Native forbidden injected | Hybrid forbidden injected |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Dev | 24 | 21 | 15 | 0 | 15 | 0 |
| Holdout | 12 | 6 | 10 | 4 | 6 | 4 |

Per-channel expected-item label hits were 19 bigram, 19 word, 31 semantic and 9 history on dev, and 9 bigram, 9 word, 15 semantic and 7 history on holdout. Channels overlap. The zero-bigram cases were verified against the complete indexed text in the fixture.

Measured historical context IDs were identical on every holdout history probe, including the inherited wrong-version exposure on the withdrawn `h-jetty/q4`. On dev, two withdrawn queries omitted a permissible current fact and all labeled positive and forbidden outcomes matched native. The one-hop predecessor still requires the existing historical question and anchor checks. No frozen profile or historical fallback algorithm was extended.

The initial dev policy with a .57 private threshold gave 7 of 12 paraphrases and 2 of 24 forbidden injections. Testing the .52 floor and narrowing quote and generic-writing intent on dev gave 9 of 12 and 0 of 24 respectively. The open cosine floor was .53. I froze the policy before running holdout and made no holdout-based policy or threshold changes. The policy SHA-256 was `477c2ed13461955a1e60f69d6740ccad9bb3476de0c24225379467e9cae30bc9`. The full stage receipts are `/private/tmp/valise-hermes-hybrid-dev-frozen.json` and `/private/tmp/valise-hermes-hybrid-holdout.json`.

## Changes

- `retrieve/hybrid.ts` sends redacted query and current item prose to the configured numeric loopback endpoint. It accepts only the pinned return model and 1024 finite dimensions. A process-local vector cache and throwaway in-memory sqlite-vec index avoid creating an on-disk embedding store. Eligibility and row keys are checked after inference. Bound candidates are checked again against the final row and captured query before ranking. Sealed, suppressed, out-of-scope, future, pending rewrite and unavailable rows do not enter the vector index.
- `retrieve/eligible.ts`, `hybrid-policy.ts`, `recall.ts`, `tokenize.ts`, `text-index.ts` and `index.ts` connect Chinese word FTS5 and existing bigrams to relevance-first selection with abstention. Current user topicality can authorize private recall, subject to the visibility and applicability gates. The existing literal override for suppressed content remains. Semantic similarity never authorizes it. Private siblings also require their own topicality in hybrid mode.
- `hooks.ts` forwards opt-in `PreTurnInput.recallOptions` through synchronous `preTurn` and asynchronous `turn`. With hybrid enabled, `render.ts` shows up to 160 supporting characters from non-rule detail, neutralizes block tags, and counts those characters in the item and standing-token budgets. This lets Hermes use compiled reasons and conditions in the current request.
- `eval/recall-stress/hybrid.mjs` pairs the frozen native observer with a serial hybrid observer. Both use the native synthetic store seed. The hybrid trace contains word, bigram, semantic and predecessor candidates, gate decisions and verified injection rows. `native.mjs` exposes the shared store seeding while retaining its synchronous native wrapper.
- `packages/core/test/retrieve-hybrid.test.ts` checks both hooks, private and scope gates, relevance order, continued recall during genuine editing and after a withdrawn clause, reason rendering and budget accounting, and a Chinese pnpm paraphrase. The optional asset tests verify build-time redaction, forget during inference, stale rows and mismatched queries, and the real Qwen/SQLite path.

## Runtime and verification

Measured on Node 26.10.0 and macOS arm64. Node 24 or later is required by the project. The production worker passes an absolute sqlite-vec path and the OpenAI-compatible `/v1/embeddings` endpoint on `127.0.0.1` or `[::1]`. The HTTP client connects directly without proxies or redirects. Hermes uses hybrid by supplying `recallOptions: { hybrid: {}, extraCandidates }`. It builds the array outside the write transaction after recognizing actual user text. A deployment error can fall back to hybrid FTS with an empty array.

| Component | Pin and SHA-256 |
| --- | --- |
| Qwen model | Qwen3-Embedding-0.6B-Q8_0 GGUF, revision `370f27d7550e0def9b39c1f16d3fbaa13aa67728`, `06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439`. [Qwen artifact](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/tree/370f27d7550e0def9b39c1f16d3fbaa13aa67728) |
| llama.cpp | b12541 macOS arm64 binary archive, `464ed76a5faebf527a264efc87f41f8c97319dd4f7cbd21e59dc51c1582cc813`. [Official release](https://github.com/ggml-org/llama.cpp/releases/tag/b12541) |
| sqlite-vec | v0.1.9 macOS arm64 loadable archive, `8282126333399ddfe98bbbcc7a1936e7252625aac49df056a98be602e46bfd29`. The extracted `vec0.dylib` hash was `193e480c50b59a55977d166f4aaf0e1bc8832d6963516e5950f39e4d2ce0b793`, and Node reported `v0.1.9` after load. [Official release](https://github.com/asg017/sqlite-vec/releases/tag/v0.1.9) |

```sh
"$VALISE_LLAMA_SERVER" -m "$VALISE_QWEN_GGUF" \
  --alias Qwen3-Embedding-0.6B --embedding --pooling last \
  --ctx-size 8192 --ubatch-size 8192 --host 127.0.0.1 --port 62428 \
  --no-webui --log-disable

node eval/recall-stress/hybrid.mjs --split dev \
  --endpoint http://127.0.0.1:62428/v1/embeddings --sqlite-vec "$VALISE_SQLITE_VEC"
node eval/recall-stress/hybrid.mjs --split holdout \
  --endpoint http://127.0.0.1:62428/v1/embeddings --sqlite-vec "$VALISE_SQLITE_VEC"

VALISE_TEST_SQLITE_VEC_PATH="$VALISE_SQLITE_VEC" \
VALISE_TEST_EMBEDDINGS_URL=http://127.0.0.1:62428/v1/embeddings \
  node --test packages/core/test/retrieve-hybrid.test.ts
```

- Measured `npm test` with 736 passing, zero failing and two optional asset tests skipped. All six targeted hybrid tests passed when explicitly configured with both local assets. The measured pnpm paraphrase scored .549 against the instruction and .193 against the distractor. Native FTS5 returned no matching item. A looser formulation about preparing external modules scored .365 and stayed below the gate.
- Measured `npm run typecheck`, `git diff --check` and `node --test eval/recall-stress/runner.test.mjs` passing. The native `--split all` JSON output across 144 probes matched byte-for-byte against a fresh `git archive` of `50625dc`.
- Measured the local extension version, the Qwen model alias and two distinct 1024-dimensional vectors from an OpenAI-compatible embedding response. The only embedding inputs in these runs were synthetic. The test listener remains available for the orchestrator's installed-host acceptance.

## Remaining work

Four forbidden private holdout injections remain. `p-driftwood/q3`, `p-plover/q3` and `p-mallow/q3` refer to another person. `p-sleet/q3` quotes another context. Their cosine scores of .729–.809 show that semantic similarity alone cannot disambiguate who is being discussed or whether the text is a quotation. The three missed positive paraphrases were found as candidates and fell below the private gate. Those observations support further evaluation of turn intent and subject attribution on a fresh split. They do not measure the behavior of the Hermes answer model.

The cache avoids replaying unchanged vectors within a process, and the builder can retain verified progress when a cold index reaches its time limit. Multi-thousand-item cold starts and recurrence in daily use remain unmeasured. No design conflict was identified.

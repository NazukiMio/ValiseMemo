# Qwen3.8-27B compiler follow-up

The requested `qwen3.8-27b` model resolved to the existing Pi `ali-bailian` provider in Alibaba Cloud Model Studio, China (Beijing). This is a cloud quality measurement within the local-model evaluation stage. The Pi provider configuration and credential stayed in place. Only the frozen synthetic suite and a synthetic JSON preflight went to that endpoint.

## Protocol

The temporary transport invokes `runSuite` with `lane: 'cloud'` and the existing `OpenAICompatibleClient`. It sends `enable_thinking: false`, temperature 0, `json_object`, and the same 4,096 output-token limit and 180-second request timeout as the earlier comparison. The provider ledger observed no reasoning content. The follow-up reused the original Grok output and its prior blind review. Qwen received an unblinded semantic review against the same labels. No native benchmark files, prompts, or reference results changed.

The suite digest was `32efb1d66d280ec8099ae30d30659f3c6320fc47999cd855a39723b83fabba3e` and the protocol digest was `104266ad2cb3cfcd674c1603f72e822e1b6003897ab77a5dacc4f26dbe7fa12b`. The transport capped upstream requests at 30 and applied the existing USD 5 ceiling with conservative per-request admission. It used the existing endpoint directly with redirects disabled.

## Measured result

| Compiler | Deployment | Reviewed ordinary clauses | Cumulative drain time |
| --- | --- | --- | --- |
| Qwen3.8-27B | Alibaba Cloud | 45/46 | 53.798 s |
| Grok 4.7 | Existing cloud reference | 45/46 | 132.006 s |
| Qwen3-4B Q4_K_M | Existing local reference | 31/46 | 390.682 s |
| Qwen3-4B Q8_0 | Existing local reference | 24/46 | 370.377 s |

Qwen3.8-27B completed all 20 compile calls, plus one preflight. All five ranges drained with zero pending records, zero native compile errors, and no HTTP retries. The provider reported 16,716 input tokens and 2,660 output tokens including the preflight. At the [published Beijing list rate](https://help.aliyun.com/zh/model-studio/qwen3-8-27b), that is CNY 0.082068 before cache discounts or promotions. The account's billed total was unavailable. The provider reported 2,304 cached input tokens.

The lexical rubric counted 46/46. Semantic review scored 45/46 because the bicycle item did not state that the user commutes on the folding bike. It kept the tire pressure and inspection facts and used `通勤车` as a retrieval alias. The Grok reference lost the same commuting clause under the same scoring standard.

Six of seven critical checks passed. The gift and health items stayed private and were recalled on-topic only. The public choir-group boundary stayed scoped, assistant advice stayed out of user facts, and native forget and rewrite cleared the known markers from the final database and probe results while keeping the surviving pottery fact. The schedule version link and old-value recall were correct. The current successor wrote `每周二八点四十` for the original Tuesday 18:40. Grok made the same time error. The persisted output alone does not identify which compilation subtask introduced it.

## Decision and evidence

The cloud run meets the ordinary fidelity threshold and fails the critical schedule check. The cloud timing comparison describes these two runs and provides no measurement of this model's local latency, memory requirements, quantized behavior or protected-session boundary. The local stage gate remains pending.

The owner-only run directory is `valise-compile-qwen27b-Co27Gf` under the system temporary directory. It contains `provider.jsonl`, `deployment.json`, `summary.json`, `packet.json`, `semantic-review.json`, and `reviewed-summary.json`. The temporary driver is `/private/tmp/valise-qwen27b.aCZeD99C/run.mjs`. Both protocol digests, queue completion, reviewed counts and the single failed critical check were asserted against the recorded packets. `node --test eval/local-model/compile/runner.test.mjs` passed all six regression checks.

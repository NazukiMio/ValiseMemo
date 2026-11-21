# Colab infra for Inkling-2-Mini (report, in progress)

Status: PLAN CHANGED by the orchestrator: no Colab API/MCP. The user runs one notebook cell in the Colab web UI. Sections 1-4 are the earlier API research (kept for reference). Section 6 describes the deliverables; section 7 the Kaggle TPU verdict. The cell has NOT been run on a GPU.
Evidence tags: [measured] ran it, [doc] read in official docs, [inferred], [guess].

## 1. How an agent can drive Colab  [doc]
Colab API + hosted MCP endpoint announced Nov 2026 (Medium post by Jack Yang, Google Colab). Available to all users.

- REST (v1beta, `https://colaboratory.googleapis.com/`): runtimes.create / get / list / delete, runtimespecs.list (eligibility per spec), getSubscription (free / Pro / Pro+). OAuth2 scope `https://www.googleapis.com/auth/colaboratory` (read-only variant exists). Discovery doc: `https://colaboratory.googleapis.com/$discovery/rest?version=v1beta`.
- Runtime spec key = {variant: VARIANT_GPU, accelerator: "<name, e.g. T4/L4/A100>", shape: SHAPE_STANDARD|SHAPE_HIGHMEM}. G4 accelerator string is not documented; get it from `list_runtime_specs` [inferred: likely "G4"].
- Runtime = Jupyter server; `connectionInfo.url` + token (header `X-Colab-Runtime-Proxy-Token`), token expires ~1 h, refresh with get_runtime.
- MCP endpoint: `https://colaboratory.googleapis.com/mcp`, transport Streamable HTTP. Tools: create_runtime, list_runtimes, get_runtime, delete_runtime, list_runtime_specs, get_subscription, create_session, list_sessions, delete_session, execute_code.
- execute_code: Python in a Jupyter kernel; returns stdout/stderr/result only (text). Pass a fresh UUID `executionId`; a call is cut at 600 s (DEADLINE_EXCEEDED) but code keeps running -> retry the identical call to reattach. Calls in one session are serial. So: launch servers in the background with `subprocess.Popen`, poll with short calls.
- File transfer: HTTP to connectionInfo.url (`GET /files/{path}`, `PUT /api/contents/{path}`), <50 MB per request.
- Errors: FAILED_PRECONDITION = no capacity for accelerator / usage quota used up / too many active runtimes; RESOURCE_EXHAUSTED = rate limit (back off). Creation is slow and quota-limited.
- Stop: `delete_runtime` (deletes files too). Docs say delete only when user asks. No documented keep-alive API; the runtime should stay assigned while it has an open kernel/activity [guess]. Idle/max-duration limits and G4 CU rate are NOT stated in the Google docs I read.
- G4 CU rate: not in official docs. Third-party tables say RTX PRO 6000 96 GB ~ 8.7 CU/h (~11 h per 100 CU) [secondhand, unverified]. 200 CU -> roughly 23 h at that rate. Check the real rate in Colab UI.

## 2. Auth  [doc]
Google Cloud project with the Colab API enabled (`colaboratory.googleapis.com`), plus OAuth 2.0 client ID/secret. Google's "Configure MCP in an AI application" page gives for Claude Code: create OAuth client in Google Auth Platform (type Web application, redirect `https://claude.ai/api/mcp/auth_callback`) and enter client ID/secret in a custom connector. The page says billing should be enabled on the project (Colab API itself being free is [unknown]) — if billing is demanded, STOP, that is outside our limits.
Claude Code CLI uses a local loopback callback, so a Desktop-type client plus `--callback-port` is probably needed [inferred, to be tested].

## 3. Only the user can do
1. Google Cloud project: enable Colab API; OAuth consent screen (External, add own Gmail as test user); create OAuth client; keep secret private.
2. Add the MCP server in their own Claude Code config and complete browser OAuth consent.
3. Colab subscription must have G4 + CUs on that same Google account; G4 may have no capacity at times.

## 4. Model serving plan  [doc]
- Checkpoint `thinkingmachines/Inkling-2-Mini`: arch `Inkling2LoopForConditionalGeneration`, 26B total / 3.5B active, looped, modelopt quant (~28 GB class), license Apache-2.0.
- vLLM: recipe exists (https://recipes.vllm.ai/thinkingmachines/Inkling-2-Mini) but needs vLLM >= 0.35.0 (PyPI latest is 0.34.0, so NOT released) -> nightly wheel or docker image `vllm/vllm-openai:inkling-2-mini`. Verified hardware: GB200, B300, GB300, H100, H200, DGX Spark. G4 = RTX PRO 6000 Blackwell (sm_120) is NOT on the verified list -> risk. Colab has no docker, so nightly wheel via pip.
- Flags from recipe: `--reasoning-parser inkling`, optional DSpark speculative config (skip first). Thinking control: chat template takes `reasoning_effort` in [0.0, 0.99] (default 0.9); minimum "does not fully disable reasoning" (model card). So "thinking off" will be tested as `chat_template_kwargs: {"reasoning_effort": 0.0}`.
- Fallback llama.cpp (CUDA) with `ggml-org/Inkling-2-Mini-GGUF` Inkling-2-Mini-Q8_0.gguf (27.8 GB), `--jinja`, `-np 16`. Model card warns local-runtime support for looped models is new and speed varies.
- Plan: try vLLM nightly first with a time box; if arch/kernels fail on sm_120, switch to llama.cpp.

## 5. Deploy commands as run / measured throughput / CU used
Not yet run on a GPU (user runs the cell). Nothing measured. CU used so far: 0.

## 6. Deliverables (branch `codex/public-benchmark`, /private/tmp/valise-repo-layout, uncommitted)
- `eval/public/longmemeval/colab/serve_inkling.py`: one Colab cell. nvidia-smi check -> kill old server/tunnel -> vLLM nightly in an isolated uv venv (`--reasoning-parser inkling`, `--max-model-len 65536`, `--max-num-seqs 32`, key via `VLLM_API_KEY`, 25 min time box) -> on any failure fall back to llama.cpp CUDA build + `ggml-org/Inkling-2-Mini-GGUF` Q8_0, `-np 16 --jinja`, 32k/slot (retries 16k, 8k) -> random key -> health + one real test call -> cloudflared quick tunnel -> prints the four `LME_QWEN_*` lines and engine/version -> status loop every 4 min, restarts a dead tunnel. `DRY_RUN=1` runs the same flow against a built-in stub.
- `check.mjs`: loads the env file (default `~/.config/valisememo/colab.env`), prints no key/URL; default-thinking call, thinking-off candidates (`chat_template_kwargs.reasoning_effort` 0.0 / "none", top-level `reasoning_effort`) or your `--extra-body`, burst of N (default 16) with aggregate tok/s, again with the working off-field. Uses the runner's `transport.mjs`.
- `README.md`: run, env file mode 600, tunnel access, restart, stop.
- Offline verification [measured]: `py_compile` passes; `DRY_RUN=1` run printed the env block and status line against the stub; `check.mjs` against a local stub (auth, field detection, burst) gave the expected output, and a wrong key stops with a 401 message. NOT verified: vLLM/llama.cpp install, model load on sm_120, tunnel, real throughput.
- Known risks [inferred]: (a) vLLM nightly may not run on sm_120 (not on the recipe's verified list) -> time-boxed fallback; (b) llama.cpp mainline arch support for `inkling2_loop` is expected (ggml-org GGUF exists) but unverified; CUDA arch is read from nvidia-smi (needs CUDA >= 12.8 for sm_120, else the build fails and the cell stops); (c) Cloudflare ~100 s non-streaming cut (524) vs long thinking calls; (d) model card: "minimum reasoning effort does not fully disable reasoning", and `reasoning_effort` accepts none/minimal/low/medium/high/xhigh/max or 0.0-0.99; (e) key is passed to llama-server on its command line (visible only inside the Colab VM).

## 7. Kaggle TPU v5e-8 verdict (research only)
Verdict: not recommended; do not build now. [inferred from web sources, nothing run]
- Model support: tpu-inference (vLLM's TPU backend; recommended generations v7x, v5e, v6e) lists Qwen3 MoE and gpt-oss; no mention of Inkling in its README/model docs. Its fused-MoE/gmm kernels are marked untested in the support matrix, and an open issue says a layer's KV-cache spec is a hardcoded whitelist (DeepSeek-V4/Mamba). Inkling-2-Mini needs per-pass KV plus conv-state caches (48 each), a gated loop controller and modelopt NVFP4/MXFP8 weights: all new. A community Kaggle TPU project says it had to write its own JAX engine for GLM-5.3-Flash because vLLM TPU lacked kernels. The vLLM recipe for Inkling-2-Mini lists only NVIDIA GPUs (Blackwell, Hopper, DGX Spark). SGLang and others have GPU cookbooks only.
- Tunnel/rules: guides run servers on Kaggle TPU with internet on (needs phone-verified account; ~20 TPU h/week, 9 h session cap). A Kaggle product-feedback thread complains about notebooks turned into public LLM servers via Cloudflare/ngrok and asks Kaggle for detection; I could not read the thread or Kaggle's terms, so whether a private tunnel breaks rules is unconfirmed. Risk: account action.
- Bottom line: expect days of porting for an unsupported architecture, plus policy risk. Colab G4 with GPU engines is the shorter path. A TPU route would only make sense if someone ports the model to tpu-inference/JAX.

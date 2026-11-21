# Colab G4 endpoint for Inkling-2-Mini

Serves `thinkingmachines/Inkling-2-Mini` from a Colab G4 (96 GB) as an OpenAI-compatible endpoint, for the LongMemEval runner (`qwen` route, `LME_QWEN_*`). Synthetic checks only; no dataset content goes through here except what the runner sends during a real run.

## Run the cell
1. Colab: new notebook, Runtime > Change runtime type > **G4 GPU**.
2. Paste all of `serve_inkling.py` into one cell and run it. First run takes 20-40 min (vLLM nightly install and model load, or, if that fails, a llama.cpp CUDA build plus a 27.8 GB download).
3. It ends by printing four `LME_QWEN_*` lines and the engine and version. Then it loops and prints a status line every 4 min; leave the tab open.

## Write the env file on the Mac (mode 600)
```bash
mkdir -p ~/.config/valisememo
umask 077
cat > ~/.config/valisememo/colab.env   # paste the four printed lines, then Ctrl-D
chmod 600 ~/.config/valisememo/colab.env
```
Do not commit this file or paste the key into chat or a repo file.

## How the Mac reaches it
Over the HTTPS Cloudflare quick tunnel (`https://<x>.trycloudflare.com/v1`); the server requires `Authorization: Bearer <key>`. The runner already sends that. Caveat: Cloudflare ends a non-streaming request that takes more than about 100 s (HTTP 524), so keep per-call thinking short (see `check.mjs`).

## Check it
```bash
set -a; . ~/.config/valisememo/colab.env; set +a   # for the runner
node eval/public/longmemeval/colab/check.mjs       # reads the env file itself, prints no key
```
It measures a default-thinking call, "thinking off" candidates (reports which field works; give your own with `--extra-body '{"chat_template_kwargs":{"reasoning_effort":0.0}}'`), and a burst of 16 calls with aggregate tokens/s. Then run the benchmark with the working field, e.g. `--extra-body qwen='{"chat_template_kwargs":{"reasoning_effort":0.0}}'`.

## Restart
Run the cell again: it kills the old server and tunnel first. **The URL and key change every time**, so rewrite the env file. If only the tunnel died, the status loop starts a new one and prints new lines (update `LME_QWEN_BASE_URL`).

## Stop (save compute units)
Colab: Runtime > **Disconnect and delete runtime**. Stopping the cell only ends the status loop; the server keeps running and burning units. Check the unit rate in Colab's resources panel (not stated in Google's docs).

## Offline test
`DRY_RUN=1 python3 serve_inkling.py` serves a local stub instead of the model (no GPU, no tunnel); `LME_PORT`, `LME_WORK`, `LME_STATUS_EVERY_S` override defaults. Optional knobs: `LME_DSPARK=1` (recipe's speculative decoding), `LME_MAX_LEN`, `LME_VLLM_TIMEBOX_S`.

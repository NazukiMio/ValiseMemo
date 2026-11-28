# Local embedding sidecar (optional)

`valise_embed.py` gives the v2 service (`valised`) a local vector channel for `turn.user`. Core does not need it: without an `embedding` block in `valise.json`, recall stays lexical, as before.

- It serves `POST /v1/embeddings` and `GET /health` on `127.0.0.1` only, on a port the OS picks.
- It loads one sentence-transformers model from the local Hugging Face cache. The Hub is forced offline (`HF_HUB_OFFLINE=1`, `TRANSFORMERS_OFFLINE=1`), so nothing is downloaded and no hosted API is called.
- The daemon starts it when it starts, and stops it when it exits (SIGTERM, or EOF on the sidecar's stdin if the daemon dies). The daemon restarts a crashed sidecar on the next turn, at most once a minute.
- Logs carry timings and counts only. They never contain input text, keys or URLs, and the daemon drops them.

## Model and licence

The default preset is `jina-v5-small`: `jinaai/jina-embeddings-v5-text-small`, 1024 dimensions.

**Licence: CC-BY-NC-4.0, non-commercial use only.** For commercial use, choose another model. You can set `model`, `dim`, `query` / `document` (`prefix`, `encode`) and the thresholds yourself, or use the `qwen3-0.6b` preset (Apache-2.0) with a server you run yourself.

Default operating point, measured in the lab (P2-recall-1, persona curve):

- `open_similarity` 0.375;
- `private_similarity` 0.365, which is the lab's open threshold minus 0.01, as the lab runner applied it;
- `timeout_ms` 400. If the query embedding takes longer, the turn runs lexical only.

Thresholds do not carry over between models.

## Set up

Put the model in the cache once, while you are online:

```sh
python3 -m venv ~/.valise/embed-venv
~/.valise/embed-venv/bin/pip install -r packages/core/sidecar/requirements.txt
~/.valise/embed-venv/bin/python -c "from sentence_transformers import SentenceTransformer as S; S('jinaai/jina-embeddings-v5-text-small', trust_remote_code=True)"
```

Then add to `valise.json` next to the store:

```json
{
  "embedding": {
    "preset": "jina-v5-small",
    "sidecar": { "python": "/Users/you/.valise/embed-venv/bin/python", "device": "mps", "dtype": "bf16" }
  }
}
```

The daemon reads it when it starts. A running daemon picks it up on `config.reload`, which `valise setup` sends. `valise status` shows the vector line: model, state (`starting`, `ready`, `down`), coverage (items with a current vector / eligible items), and the last turn's state and time.

If you already run an embedding server on loopback, set `"endpoint": "http://127.0.0.1:<port>/v1/embeddings"` instead of `sidecar`. It must return `{model, data: [{index, embedding}]}` for the configured `model`.

## Vectors

- Item vectors are stored in the memory store, in `item_vec_<model_key>`, and the active model is recorded in `embed_models`.
- They are filled in the background: on start, and after any turn that finds items without a current vector. Each run covers at most 64 items, embedded in batches of 16.
- A restart re-embeds nothing that did not change.
- A change of model, dimension or document settings drops the old vectors and rebuilds them.
- `forget` deletes an item's vector in the same transaction.

## Optional Cross-Encoder reranker (`valise_rerank.py`)

To improve zero-word-overlap implicit recall (alone or paired with `embedding`), add a `rerank` block in `valise.json` reusing the same Python venv:

```json
{
  "rerank": {
    "preset": "bge-reranker-v2-m3",
    "sidecar": { "python": "/Users/you/.valise/embed-venv/bin/python", "device": "mps", "dtype": "bf16" }
  }
}
```

It serves `POST /v1/rerank` and `GET /health` on `127.0.0.1`, scores a widened Top-20 coarse candidate pool under a fail-open `timeout_ms` (default 400 ms), and never downloads models at runtime (`HF_HUB_OFFLINE=1`). If you run your own loopback `/v1/rerank` server, set `"endpoint": "http://127.0.0.1:<port>/v1/rerank"` instead of `sidecar`.

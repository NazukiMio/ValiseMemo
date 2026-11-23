"""Local embedding sidecar for valised (P3-vector-1). Optional: core never imports it.

Serves POST /v1/embeddings ({model, input, input_type: "query"|"document"}) and GET /health on 127.0.0.1 only,
for one sentence-transformers model loaded from the local Hugging Face cache. The Hub is forced offline: the model
must already be in the cache; nothing is downloaded and no hosted API is called.

The daemon starts it with --port 0, reads one line "READY <port>" from stdout, and stops it with SIGTERM or by
closing stdin. Logs (stderr) carry timings and counts only: never input text, keys or URLs.
"""
import argparse
import json
import os
import sys
import threading
import time

# Before any Hugging Face import: cache only, no network, no telemetry.
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer  # noqa: E402

MAX_BODY = 4_000_000
MAX_INPUTS = 64
MAX_CHARS = 8192


def log(msg):
    print(f"valise_embed: {msg}", file=sys.stderr, flush=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--port", type=int, default=0)
    ap.add_argument("--device", default="cpu")
    ap.add_argument("--dtype", default="fp32", choices=["bf16", "fp16", "fp32"])
    ap.add_argument("--dim", type=int, required=True)
    ap.add_argument("--query-encode", default="{}")
    ap.add_argument("--document-encode", default="{}")
    ap.add_argument("--trust-remote-code", action="store_true")
    a = ap.parse_args()
    encode = {"query": json.loads(a.query_encode), "document": json.loads(a.document_encode)}

    import torch
    from sentence_transformers import SentenceTransformer

    dtype = {"bf16": torch.bfloat16, "fp16": torch.float16, "fp32": torch.float32}[a.dtype]
    t0 = time.time()
    device = a.device
    try:
        model = SentenceTransformer(a.model, device=device, model_kwargs={"torch_dtype": dtype},
                                    trust_remote_code=a.trust_remote_code, local_files_only=True)
    except Exception as e:  # noqa: BLE001
        if device == "cpu":
            raise
        log(f"load on {device} failed ({type(e).__name__}); using cpu")
        device = "cpu"
        model = SentenceTransformer(a.model, device=device, model_kwargs={"torch_dtype": dtype},
                                    trust_remote_code=a.trust_remote_code, local_files_only=True)
    lock = threading.Lock()

    def embed(texts, kind):
        with lock:
            v = model.encode(list(texts), batch_size=16, normalize_embeddings=True, convert_to_numpy=True,
                             show_progress_bar=False, **encode[kind])
        return v.astype("float32").tolist()

    # Warm both paths so the first real turn does not pay for lazy initialisation.
    for kind in ("query", "document"):
        dims = len(embed(["warm up"], kind)[0])
        if dims != a.dim:
            log(f"model returned dimension {dims}, config says {a.dim}")
            sys.exit(3)
    log(f"loaded on {device} in {time.time() - t0:.1f}s")

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args):  # no request logging
            pass

        def _send(self, code, obj):
            body = json.dumps(obj).encode("utf-8")
            self.send_response(code)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path == "/health":
                self._send(200, {"model": a.model, "dim": a.dim, "device": device})
            else:
                self._send(404, {"error": "not found"})

        def do_POST(self):
            if self.path != "/v1/embeddings":
                return self._send(404, {"error": "not found"})
            try:
                n = int(self.headers.get("content-length", "0"))
                if n <= 0 or n > MAX_BODY:
                    return self._send(413, {"error": "body size"})
                req = json.loads(self.rfile.read(n))
                inputs = req.get("input")
                if isinstance(inputs, str):
                    inputs = [inputs]
                kind = req.get("input_type")  # required: query and document encodings differ
                if (not isinstance(inputs, list) or not inputs or len(inputs) > MAX_INPUTS
                        or not all(isinstance(t, str) and len(t) <= MAX_CHARS for t in inputs)):
                    return self._send(400, {"error": "input"})
                if kind not in encode:
                    return self._send(400, {"error": "input_type"})
                if req.get("model") not in (None, a.model):
                    return self._send(400, {"error": "model"})
            except (ValueError, json.JSONDecodeError):
                return self._send(400, {"error": "json"})
            t = time.time()
            vecs = embed(inputs, kind)
            ms = (time.time() - t) * 1000
            log(f"{kind} n={len(inputs)} {ms:.1f}ms")
            self._send(200, {"object": "list", "model": a.model,
                             "data": [{"object": "embedding", "index": i, "embedding": v} for i, v in enumerate(vecs)]})

    server = ThreadingHTTPServer(("127.0.0.1", a.port), Handler)
    server.daemon_threads = True

    def watch_stdin():
        # The daemon holds our stdin open; EOF means it is gone.
        try:
            sys.stdin.read()
        finally:
            os._exit(0)

    threading.Thread(target=watch_stdin, daemon=True).start()
    print(f"READY {server.server_address[1]}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()

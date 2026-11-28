"""Local Cross-Encoder rerank sidecar for valised (M2). Optional: core never imports it.

Serves POST /v1/rerank ({model, query, documents}) and GET /health on 127.0.0.1 only,
using sentence_transformers.CrossEncoder loaded strictly from the local Hugging Face cache.
Logs (stderr) carry timings and counts only: never query/document prose, keys, or URLs.
"""
import argparse
import json
import os
import sys
import threading
import time

os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer  # noqa: E402

MAX_BODY = 4_000_000
MAX_DOCS = 64
MAX_CHARS = 8192


def log(msg):
    print(f"valise_rerank: {msg}", file=sys.stderr, flush=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--port", type=int, default=0)
    ap.add_argument("--device", default="cpu")
    ap.add_argument("--dtype", default="fp32", choices=["bf16", "fp16", "fp32"])
    ap.add_argument("--trust-remote-code", action="store_true")
    a = ap.parse_args()

    import torch
    from sentence_transformers import CrossEncoder

    dtype = {"bf16": torch.bfloat16, "fp16": torch.float16, "fp32": torch.float32}[a.dtype]
    t0 = time.time()
    device = a.device
    try:
        model = CrossEncoder(
            a.model,
            device=device,
            automodel_args={"torch_dtype": dtype},
            trust_remote_code=a.trust_remote_code,
            local_files_only=True,
        )
    except Exception as e:  # noqa: BLE001
        if device == "cpu":
            raise
        log(f"load on {device} failed ({type(e).__name__}); using cpu")
        device = "cpu"
        model = CrossEncoder(
            a.model,
            device=device,
            automodel_args={"torch_dtype": dtype},
            trust_remote_code=a.trust_remote_code,
            local_files_only=True,
        )
    lock = threading.Lock()
    sigmoid = torch.nn.Sigmoid()

    def score_pairs(query, docs):
        pairs = [(query, d) for d in docs]
        with lock:
            vals = model.predict(pairs, activation_fn=sigmoid, show_progress_bar=False)
        return [max(0.0, min(1.0, float(v))) for v in vals]

    score_pairs("warm up", ["warm up"])
    log(f"loaded on {device} in {time.time() - t0:.1f}s")

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args):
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
                self._send(200, {"model": a.model, "device": device})
            else:
                self._send(404, {"error": "not found"})

        def do_POST(self):
            if self.path != "/v1/rerank":
                return self._send(404, {"error": "not found"})
            try:
                n = int(self.headers.get("content-length", "0"))
                if n <= 0 or n > MAX_BODY:
                    return self._send(413, {"error": "body size"})
                req = json.loads(self.rfile.read(n))
                query = req.get("query")
                docs = req.get("documents")
                if (
                    not isinstance(query, str)
                    or len(query) > MAX_CHARS
                    or not isinstance(docs, list)
                    or not docs
                    or len(docs) > MAX_DOCS
                    or not all(isinstance(d, str) and len(d) <= MAX_CHARS for d in docs)
                ):
                    return self._send(400, {"error": "input"})
                if req.get("model") not in (None, a.model):
                    return self._send(400, {"error": "model"})
            except (ValueError, json.JSONDecodeError):
                return self._send(400, {"error": "json"})
            t = time.time()
            scores = score_pairs(query, docs)
            ms = (time.time() - t) * 1000
            log(f"rerank n={len(docs)} {ms:.1f}ms")
            self._send(200, {
                "model": a.model,
                "results": [{"index": i, "score": s} for i, s in enumerate(scores)],
            })

    server = ThreadingHTTPServer(("127.0.0.1", a.port), Handler)
    server.daemon_threads = True

    def watch_stdin():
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

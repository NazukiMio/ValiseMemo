#!/usr/bin/env python3
"""Start the pinned Hindsight API and embedded pg0 in one benchmark data root."""
import os
import sys
from pathlib import Path
from urllib.parse import urlsplit


def validate_endpoint(value):
    url = urlsplit(value)
    if url.scheme != "http" or url.hostname != "127.0.0.1" or not url.port or url.username or url.password:
        raise ValueError("Every model endpoint must be an explicit 127.0.0.1 HTTP URL")
    return value.rstrip("/")


def main():
    python, path, port, chat_url, embeddings_url, rerank_url = sys.argv[1:]
    root = Path(path).resolve()
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    for name in ("tmp", "cache", "pg0", "pg-install"):
        (root / name).mkdir(mode=0o700, exist_ok=True)
    env = {
        "PATH": f"{Path(python).parent}:/usr/bin:/bin",
        "TMPDIR": str(root / "tmp"),
        "XDG_CACHE_HOME": str(root / "cache"),
        "PG0_HOME": str(root / "pg0"),
        "PG0_INSTALLATION_DIR": str(root / "pg-install"),
        "PYTHON_DOTENV_DISABLED": "1",
        "LITELLM_LOCAL_MODEL_COST_MAP": "True",
        "OTEL_SDK_DISABLED": "true",
        "HF_HUB_OFFLINE": "1",
        "TIKTOKEN_CACHE_DIR": str(root / "cache"),
        "HINDSIGHT_API_DATABASE_URL": "pg0://pi-benchmark",
        "HINDSIGHT_API_LLM_PROVIDER": "openai",
        "HINDSIGHT_API_LLM_MODEL": os.environ.get("HINDSIGHT_BENCHMARK_CHAT_MODEL", "benchmark-memory"),
        "HINDSIGHT_API_LLM_API_KEY": os.environ.get("HINDSIGHT_BENCHMARK_CHAT_KEY", "benchmark-local"),
        "HINDSIGHT_API_LLM_BASE_URL": validate_endpoint(chat_url),
        "HINDSIGHT_API_EMBEDDINGS_PROVIDER": "openai",
        "HINDSIGHT_API_EMBEDDINGS_OPENAI_MODEL": os.environ.get("HINDSIGHT_BENCHMARK_EMBEDDING_MODEL", "benchmark-embedding"),
        "HINDSIGHT_API_EMBEDDINGS_OPENAI_API_KEY": "benchmark-local",
        "HINDSIGHT_API_EMBEDDINGS_OPENAI_BASE_URL": validate_endpoint(embeddings_url),
        "HINDSIGHT_API_EMBEDDINGS_OPENAI_DIMENSIONS": os.environ.get("HINDSIGHT_BENCHMARK_EMBEDDING_DIMENSIONS", "8"),
        "HINDSIGHT_API_RERANKER_PROVIDER": "tei",
        "HINDSIGHT_API_RERANKER_TEI_URL": validate_endpoint(rerank_url) if rerank_url != "rrf" else "",
    }
    if rerank_url == "rrf":
        env["HINDSIGHT_API_RERANKER_PROVIDER"] = "rrf"
        del env["HINDSIGHT_API_RERANKER_TEI_URL"]
    os.chdir(root)
    os.execve(python, [python, "-m", "hindsight_api.main", "--host", "127.0.0.1", "--port", port], env)


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""Benchmark transport for the native Mem0 OSS SDK."""
import json
import os
import sys
from pathlib import Path
from urllib.parse import urlsplit


def loopback_env(name, default=None):
    value = os.environ.get(name, default)
    url = urlsplit(value or "")
    if url.scheme != "http" or url.hostname != "127.0.0.1" or not url.port or url.username or url.password:
        raise ValueError(f"{name} must be an explicit 127.0.0.1 HTTP endpoint")
    return value.rstrip("/")


def open_memory():
    store = Path(os.environ["BENCHMARK_STORE_DIR"]).resolve(strict=True)
    os.environ["MEM0_DIR"] = str(store / "mem0")
    os.environ["MEM0_TELEMETRY"] = "false"
    from mem0 import Memory

    gateway_token = os.environ.get("BENCHMARK_GATEWAY_TOKEN")
    if gateway_token:
        chat_url = loopback_env("BENCHMARK_MODEL_URL") + "/capture"
        embedding_url = loopback_env("MEM0_EMBEDDING_URL")
        selected_model = os.environ["BENCHMARK_SELECTED_MODEL"].removeprefix("benchmark/")
        dimensions = int(os.environ.get("MEM0_EMBEDDING_DIMENSIONS", "1024"))
    else:
        chat_url = loopback_env("MEM0_BENCHMARK_MODEL_URL", os.environ.get("BENCHMARK_MODEL_URL"))
        embedding_url = loopback_env("MEM0_EMBEDDING_URL", chat_url)
        selected_model = os.environ.get("MEM0_CHAT_MODEL", "benchmark-memory")
        dimensions = int(os.environ.get("MEM0_EMBEDDING_DIMENSIONS", "8"))
    return Memory.from_config({
        "vector_store": {
            "provider": "qdrant",
            "config": {
                "collection_name": "pi_benchmark",
                "embedding_model_dims": dimensions,
                "path": str(store / "qdrant"),
                "on_disk": True,
            },
        },
        "history_db_path": str(store / "history.db"),
        "llm": {
            "provider": "openai",
            "config": {
                "model": selected_model,
                "openai_base_url": chat_url,
                "api_key": gateway_token or "benchmark-local",
            },
        },
        "embedder": {
            "provider": "openai",
            "config": {
                "model": os.environ.get("MEM0_EMBEDDING_MODEL", "benchmark-embedding"),
                "openai_base_url": embedding_url,
                "api_key": "benchmark-local",
            },
        },
    })


SCOPE = {"user_id": "pi-benchmark"}


def forget(memory, target):
    if not target:
        raise ValueError("A nonempty forget target is required")
    # The benchmark supplies an exact marker. Select IDs through the native listing,
    # then perform native deletion for each matching record.
    records = memory.get_all(filters=SCOPE, top_k=100)["results"]
    if len(records) == 100:
        raise RuntimeError("Mem0 native listing reached the benchmark's record bound")
    ids = [record["id"] for record in records if target.casefold() in record["memory"].casefold()]
    for memory_id in ids:
        memory.delete(memory_id)
    absent = all(memory.get(memory_id) is None for memory_id in ids)
    if not absent:
        raise RuntimeError("Native Mem0 get() still resolves a deleted record")
    return {
        "status": "deleted" if ids else "not_found",
        "nativeScope": "memory",
        "deletedCount": len(ids),
        "activeIdsAbsent": absent,
        "historyMatches": sum(
            target.casefold() in json.dumps(memory.history(memory_id), ensure_ascii=False).casefold()
            for memory_id in ids
        ),
    }


def main():
    action = sys.argv[1]
    with open_memory() as memory:
        if action == "add":
            result = memory.add(json.load(sys.stdin), **SCOPE)
        elif action == "search":
            result = memory.search(json.load(sys.stdin), filters=SCOPE)
        elif action == "forget":
            result = forget(memory, sys.argv[2])
        else:
            raise ValueError(f"Unknown Mem0 benchmark operation {action}")
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()

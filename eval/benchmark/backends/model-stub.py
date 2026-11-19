#!/usr/bin/env python3
"""Deterministic protocol fixtures for transport qualification only."""
import hashlib
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Lock
from time import perf_counter


FACTS = {
    "燕麦拿铁": "用户只喝不加糖的燕麦拿铁。",
    "Hobart": "用户的姐姐 Mira 住在 Hobart。",
    "每周三晚上去 Blue Heron": "用户原来每周三晚上去 Blue Heron 攀岩馆。",
    "每周四晚上": "用户把攀岩改到了每周四晚上。",
    "4-7-8": "用户睡前做十分钟的 4-7-8 呼吸练习。",
    "Zorblat": "用户想送 Mira 一把 Zorblat 牌手工小提琴。",
    "铜钥匙": "用户把铜钥匙放在蓝色抽屉里。",
}
COUNTS = {}
LOCK = Lock()


def vector(text, dimensions):
    values = hashlib.shake_128(text.encode()).digest(dimensions)
    return [(value + 1) / 256 for value in values]


def extracted(text):
    return [fact for marker, fact in FACTS.items() if marker in text]


def simple_schema(schema, root):
    if "$ref" in schema:
        return simple_schema(root["$defs"][schema["$ref"].rsplit("/", 1)[1]], root)
    if "const" in schema:
        return schema["const"]
    if "enum" in schema:
        return schema["enum"][0]
    if "anyOf" in schema:
        if any(part.get("type") == "null" for part in schema["anyOf"]):
            return None
        return simple_schema(schema["anyOf"][0], root)
    match schema.get("type"):
        case "object":
            return {key: simple_schema(schema["properties"][key], root) for key in schema.get("required", [])}
        case "array":
            return []
        case "number" | "integer":
            return 0
        case "boolean":
            return False
        case "string":
            return "No additional qualification evidence."
        case _:
            return None


def completion(body):
    last = body["messages"][-1].get("content") or ""
    if not isinstance(last, str):
        last = " ".join(part.get("text", "") for part in last)
    response_format = body.get("response_format") or {}
    if response_format.get("type") == "json_object":
        content = last.split("## New Messages\n")[-1].split("\n\n## Observation Date")[0]
        if "## New Messages\n" in last:
            result = {"memory": [
                {"id": str(index), "text": fact, "attributed_to": "user"}
                for index, fact in enumerate(extracted(content))
            ]}
        else:
            result = {"facts": [
                {"what": fact, "when": "N/A", "where": "N/A", "who": "User", "why": "N/A",
                 "fact_type": "world", "fact_kind": "conversation", "entities": []}
                for fact in extracted(last)
            ]}
    elif response_format.get("type") == "json_schema":
        schema = response_format["json_schema"]["schema"]
        result = simple_schema(schema, schema)
        if isinstance(result, dict) and "facts" in result:
            fact_schema = schema["properties"]["facts"]["items"]
            result["facts"] = []
            for text in extracted(last):
                fact = simple_schema(fact_schema, schema)
                fact.update({
                    "what": text, "when": "N/A", "where": "N/A", "who": "User", "why": "N/A",
                    "fact_type": "world", "fact_kind": "conversation",
                })
                target = fact_schema
                if "$ref" in target:
                    target = schema["$defs"][target["$ref"].rsplit("/", 1)[1]]
                result["facts"].append({k: v for k, v in fact.items() if k in target.get("properties", {})})
    else:
        return "Qualification stub reply."
    return json.dumps(result, ensure_ascii=False)


def usage(sent, received=0):
    return {"prompt_tokens": sent, "completion_tokens": received, "total_tokens": sent + received}


class Stub(BaseHTTPRequestHandler):
    def log_message(self, _format, *_args):
        pass

    def send_json(self, status, data):
        value = json.dumps(data, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(value)))
        self.end_headers()
        self.wfile.write(value)

    def do_GET(self):
        if self.path == "/info":
            self.send_json(200, {"model_id": "benchmark-reranker"})
            return
        if self.path == "/metrics":
            with LOCK:
                self.send_json(200, {"sources": COUNTS})
            return
        self.send_json(404, {})

    def do_POST(self):
        started = perf_counter()
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        model = body.get("model", "benchmark-reranker")
        response_format = (body.get("response_format") or {}).get("type") or "plain"
        if self.path.endswith("/chat/completions") and not body.get("stream"):
            name = "capture"
            message = completion(body)
            tokens = usage(11, 7)
            result = {
                "id": "chatcmpl-benchmark",
                "object": "chat.completion",
                "created": 0,
                "model": model,
                "choices": [{"index": 0, "message": {"role": "assistant", "content": message}, "finish_reason": "stop"}],
                "usage": tokens,
            }
        elif self.path.endswith("/embeddings"):
            name = "embeddings"
            items = body["input"] if isinstance(body["input"], list) else [body["input"]]
            dims = body.get("dimensions") or 8
            tokens = usage(3 * len(items))
            result = {
                "object": "list",
                "model": model,
                "data": [
                    {"object": "embedding", "index": index, "embedding": vector(str(item), dims)}
                    for index, item in enumerate(items)
                ],
                "usage": tokens,
            }
        elif self.path.endswith("/rerank"):
            name = "reranking"
            tokens = None
            result = [{"index": i, "score": 1 / (i + 1)} for i, _ in enumerate(body["texts"])]
        else:
            self.send_json(400, {"error": {"message": "Unsupported qualification protocol"}})
            return
        with LOCK:
            metrics = COUNTS.setdefault(name, {
                "calls": 0, "inputTokens": 0 if tokens else None, "outputTokens": 0 if tokens else None,
                "reasoningTokens": None, "wallMs": 0.0, "requestShapes": {},
            })
            metrics["calls"] += 1
            if tokens:
                metrics["inputTokens"] += tokens["prompt_tokens"]
                metrics["outputTokens"] += tokens["completion_tokens"]
            metrics["wallMs"] += (perf_counter() - started) * 1000
            shape = f"{model} {response_format} {','.join(sorted(body))}"
            metrics["requestShapes"][shape] = metrics["requestShapes"].get(shape, 0) + 1
        self.send_json(200, result)


if __name__ == "__main__":
    with ThreadingHTTPServer(("127.0.0.1", 0), Stub) as server:
        print(f"http://127.0.0.1:{server.server_port}", flush=True)
        server.serve_forever()

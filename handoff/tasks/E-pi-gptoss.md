# E-pi-gptoss: local Pi memory comparison

Start from `1a48dae0f23088d03d5ac04babc669ef77cb3ad2` on `codex/pi-gptoss-benchmark`. This evaluation task uses the existing GPT-OSS service at numeric loopback port 8000 and the unchanged `pi-memory-zh-v1` inputs. Keep Pi 1.5.2, Mem0 OSS 2.2.1, Qdrant 1.18.0 and the pinned local Qwen embedder. Both isolated stores start empty and keep the existing user-facing model settings and privacy treatment.

The development task connects normal Pi session traffic, ValiseMemo compilation and Mem0 capture to the same served model. It preserves stub and paid paths, records upstream usage with unknown counts represented as missing, and verifies a full stub run and separate loopback transport tests.

The real pair uses the server's default reasoning. The separate compiler diagnostic keeps its frozen protocol and explicitly requests `low`. Audit all eleven probe answers with the existing blind packet, and verify native deletion receipts and literal markers in each native store and in the Pi transcript tree. Record per-lane completion, first text, background waits, model calls and token usage. Use the recorded Grok pair as the historical reference.

The orchestrator owns live runs, evidence, local commits and normal shutdown of the confirmed port-8000 listener after acceptance. Any operational interruption is reported with the completed ranges and logs. Hermes, other models and product changes are outside this task.

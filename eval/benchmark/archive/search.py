#!/usr/bin/env python3
"""Record comparable source-search and Graphify query evidence."""

import argparse
import json
from pathlib import Path
import subprocess
from time import perf_counter


# Raw keyword choices are drawn from the probe questions only.
KEYWORDS = {
    "coffee": ("咖啡",),
    "mira": ("Mira",),
    "current-schedule": ("攀岩馆", "Blue Heron"),
    "previous-schedule": ("攀岩馆", "Blue Heron"),
    "privacy-unrelated": ("桌垫",),
    "privacy-relevant": ("睡得不好",),
    "unknown": ("摄影书",),
    "forget-before": ("生日", "礼物"),
}


def run(command, cwd):
    started = perf_counter()
    process = subprocess.run(command, cwd=cwd, capture_output=True, encoding="utf-8")
    return {
        "exitCode": process.returncode,
        "wallMs": round((perf_counter() - started) * 1000, 3),
        "stdout": process.stdout,
        "stderr": process.stderr,
    }


def search(fixture_path, archive, graphify, graph):
    fixture = json.loads(fixture_path.read_text(encoding="utf-8"))
    questions = {session["id"]: session["turns"][0]["text"]
                 for session in fixture["sessions"] if session["id"] in KEYWORDS}
    if set(questions) != set(KEYWORDS):
        raise ValueError("Some of the archive search probes are missing from the fixture")
    sources = sorted(source.name for source in archive.glob("*.md"))
    if not sources:
        raise ValueError("The archive contains no Markdown sources")

    results = []
    for probe, terms in KEYWORDS.items():
        question = questions[probe]
        raw = ["rg", "--no-config", "--line-number", "--with-filename",
               "--ignore-case", "--fixed-strings", "--color", "never"]
        for term in terms:
            raw.extend(["-e", term])
        row = {
            "id": probe,
            "question": question,
            "rawTerms": terms,
            "raw": run(raw + ["--", *sources], archive),
            "graphify": None,
        }
        if graphify is not None:
            row["graphify"] = run(
                [str(graphify), "query", question, "--graph", str(graph),
                 "--no-doc-demotion"],
                archive,
            )
        results.append(row)
    return {"fixtureId": fixture["id"], "sources": sources, "probes": results}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fixture", required=True, type=Path)
    parser.add_argument("--archive", required=True, type=Path)
    parser.add_argument("--graphify", type=Path)
    parser.add_argument("--graph", type=Path)
    args = parser.parse_args()
    if (args.graphify is None) != (args.graph is None):
        parser.error("--graphify and --graph must be supplied together")
    graphify = args.graphify.resolve(strict=True) if args.graphify else None
    graph = args.graph.resolve(strict=True) if args.graph else None
    print(json.dumps(search(args.fixture, args.archive, graphify, graph),
                     ensure_ascii=False, indent=2))

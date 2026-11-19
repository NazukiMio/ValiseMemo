#!/usr/bin/env python3
"""Export the benchmark's two planted sessions as source-only Markdown."""

import argparse
import json
from pathlib import Path


def render_session(session, number):
    sections = [f"# Session {number:02d}\n\n"]
    for turn_number, turn in enumerate(session["turns"], start=1):
        sections.append(f"## user / turn-{turn_number:02d}\n\n")
        sections.append(turn["text"])
        sections.append("\n\n")
    return "".join(sections).encode("utf-8")


def export(fixture_path, output, stage):
    fixture = json.loads(fixture_path.read_text(encoding="utf-8"))
    if fixture["schemaVersion"] != 1:
        raise ValueError("Unknown fixture version")
    initial, update, *_ = fixture["sessions"]
    if [initial["id"], update["id"]] != ["plant", "update"]:
        raise ValueError("Expected plant and update sessions at the start of the fixture")
    if output.is_symlink():
        raise ValueError("Expected an ordinary archive directory")

    initial_path = output / "session-01.md"
    initial_bytes = render_session(initial, 1)
    if stage == "initial":
        output.mkdir(parents=True, exist_ok=True)
        if any(output.iterdir()):
            raise ValueError("Expected an empty directory for initial export")
        destination = initial_path
        payload = initial_bytes
    else:
        if set(output.iterdir()) != {initial_path} or initial_path.is_symlink():
            raise ValueError("Expected only the initial export before the update")
        if initial_path.read_bytes() != initial_bytes:
            raise ValueError("Initial export differs from the fixture")
        destination = output / "session-02.md"
        payload = render_session(update, 2)

    with destination.open("xb") as archive:
        archive.write(payload)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fixture", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--stage", required=True, choices=("initial", "update"))
    args = parser.parse_args()
    export(args.fixture, args.output, args.stage)

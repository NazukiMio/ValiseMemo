#!/usr/bin/env python3
"""Check text files written for AI (skills, prompts, instruction files) against .guardrails/prompt-budget.

Rules, one per line ('#' starts a note line; a glob never contains spaces):
  limit <glob> <max_lines|-> <max_chars|->   the last matching limit line wins for a file
  deny  <glob> <python regex>                  every matching file must not match
  need  <glob> <python regex>                  every matching file must match
Globs are repo-relative: '*' stays inside one folder, '**/' spans folders.
Symlinks are skipped in both modes (the file they point to is checked under its own path);
a covered file that is not UTF-8 text is reported, never skipped.
Exit 0 = clean, 1 = findings (printed to stderr), 2 = unreadable or invalid rules.
"""
import argparse
import os
import re
import subprocess
import sys

DEFAULT_CONFIG = ".guardrails/prompt-budget"


def glob_to_re(pat):
    i, n, out = 0, len(pat), ["^"]
    while i < n:
        if pat[i:i + 3] == "**/":
            out.append("(?:.*/)?")
            i += 3
        elif pat[i:i + 2] == "**":
            out.append(".*")
            i += 2
        elif pat[i] == "*":
            out.append("[^/]*")
            i += 1
        elif pat[i] == "?":
            out.append("[^/]")
            i += 1
        else:
            out.append(re.escape(pat[i]))
            i += 1
    out.append("$")
    return re.compile("".join(out))


def git(root, *args):
    return subprocess.run(["git", "-C", root, "-c", "core.quotePath=false", *args],
                          check=True, capture_output=True).stdout


def parse_rules(text):
    rules, errors = [], []
    for number, raw in enumerate(text.splitlines(), 1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split(None, 2)
        kind = parts[0]
        if kind not in ("limit", "deny", "need") or len(parts) < 3:
            errors.append(f"line {number}: expected 'limit <glob> <lines> <chars>', 'deny <glob> <regex>' or 'need <glob> <regex>'")
            continue
        glob = parts[1]
        if glob.startswith(("/", "./")) or ".." in glob.split("/"):
            errors.append(f"line {number}: glob must be repo-relative without ./ or ..")
            continue
        if kind == "limit":
            caps = parts[2].split()
            if len(caps) != 2 or not all(c == "-" or c.isdigit() for c in caps):
                errors.append(f"line {number}: limit needs two numbers (or '-') for lines and characters")
                continue
            value = tuple(None if c == "-" else int(c) for c in caps)
        else:
            try:
                value = re.compile(parts[2])
            except re.error as exc:
                errors.append(f"line {number}: bad regex ({exc})")
                continue
        rules.append((number, kind, glob, glob_to_re(glob), value))
    return rules, errors


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", default=DEFAULT_CONFIG)
    ap.add_argument("--root", default=".")
    ap.add_argument("--staged", action="store_true", help="check staged files only, reading the index")
    opts = ap.parse_args()
    root = opts.root

    try:
        if opts.staged:
            try:
                config_text = git(root, "show", f":{opts.config}").decode("utf-8")
            except subprocess.CalledProcessError:
                with open(f"{root}/{opts.config}", encoding="utf-8") as fh:
                    config_text = fh.read()
            paths = git(root, "diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z").decode("utf-8").split("\0")
        else:
            with open(f"{root}/{opts.config}", encoding="utf-8") as fh:
                config_text = fh.read()
            paths = git(root, "ls-files", "-co", "--exclude-standard", "-z").decode("utf-8").split("\0")
    except (OSError, UnicodeDecodeError, subprocess.CalledProcessError) as exc:
        print(f"[prompt-check] cannot read rules or file list: {exc}", file=sys.stderr)
        return 2

    rules, errors = parse_rules(config_text)
    if errors:
        for e in errors:
            print(f"[prompt-check] {opts.config} {e}", file=sys.stderr)
        return 2

    paths = sorted(p for p in paths if p)
    try:
        index = git(root, "ls-files", "-s", "-z").decode("utf-8").split("\0")
    except (UnicodeDecodeError, subprocess.CalledProcessError) as exc:
        print(f"[prompt-check] cannot read the git index: {exc}", file=sys.stderr)
        return 2
    links = {e.split("\t", 1)[1] for e in index if e.startswith("120000 ") and "\t" in e}
    hits = []
    used = set()
    for path in paths:
        matched = [r for r in rules if r[3].match(path)]
        if not matched:
            continue
        used.update(r[0] for r in matched)
        if path in links or (not opts.staged and os.path.islink(f"{root}/{path}")):
            continue
        try:
            if opts.staged:
                raw = git(root, "show", f":{path}")
            else:
                with open(f"{root}/{path}", "rb") as fh:
                    raw = fh.read()
            text = raw.decode("utf-8")
        except UnicodeDecodeError:
            hits.append(f"{path}: not UTF-8 text, so its length and wording cannot be checked; save it as UTF-8")
            continue
        except (OSError, subprocess.CalledProcessError) as exc:
            hits.append(f"{path}: cannot be read ({exc})")
            continue
        limits = [r for r in matched if r[1] == "limit"]
        if limits:
            number, _, glob, _, (max_lines, max_chars) = limits[-1]
            lines, chars = text.count("\n"), len(text)
            if max_lines is not None and lines > max_lines:
                hits.append(f"{path}: {lines} lines, limit {max_lines} (rule line {number}: {glob})")
            if max_chars is not None and chars > max_chars:
                hits.append(f"{path}: {chars} characters, limit {max_chars} (rule line {number}: {glob})")
        for number, kind, glob, _, rx in matched:
            if kind == "deny":
                for lineno, line in enumerate(text.splitlines(), 1):
                    m = rx.search(line)
                    if m:
                        hits.append(f"{path}:{lineno}: contains '{m.group(0)}', not allowed here (rule line {number})")
                        break
            elif kind == "need" and not rx.search(text):
                hits.append(f"{path}: must mention /{rx.pattern}/ (rule line {number})")

    if not opts.staged:
        for number, kind, glob, _, _ in rules:
            if number not in used:
                hits.append(f"rule line {number} ({kind} {glob}) matches no file: fix the path or delete the rule")

    for h in hits:
        print(f"[prompt-check] {h}", file=sys.stderr)
    if hits:
        print("[prompt-check] Trim or move text into a file read only when needed. To raise a limit, ask the user first, "
              f"then edit {opts.config} (skill 'make-a-useful-slop', procedure: prompt-check).", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

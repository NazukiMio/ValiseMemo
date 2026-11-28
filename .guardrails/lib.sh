#!/usr/bin/env bash
# Shared helpers for commit-gate.sh and verify.sh (sourced, never executed).

SUPPRESS_RE='eslint-disable|noqa|type:[[:space:]]*ignore|mypy:[[:space:]]*ignore-errors|pyright:[[:space:]]*ignore|pylint:[[:space:]]*disable|//[[:space:]]*nolint|/\*[[:space:]]*nolint|//[[:space:]]*lint:ignore|#[[:space:]]*nosec|@ts-ignore|@ts-expect-error|@ts-nocheck|#!?\[allow\(|shellcheck[[:space:]]+disable'
APPROVED_FILE=".guardrails/approved-suppressions.txt"
PROFILE_FILE=".guardrails/profile"
MANIFEST_FILE=".guardrails/manifest.sha256"

validate_high_risk_paths() {
  local raw=$1 item ws
  [ -n "$raw" ] || return 0
  local -a items=()
  IFS=',' read -r -a items <<<"$raw" || true
  for item in "${items[@]}"; do
    ws="${item%%[![:space:]]*}"
    item="${item#"$ws"}"
    ws="${item##*[![:space:]]}"
    item="${item%"$ws"}"
    [ -n "$item" ] || continue
    case "$item" in
      . | ./* | /* | */ | .. | ../* | */.. | */../*) return 1 ;;
    esac
  done
  return 0
}

MODULES_KNOWN="delivery review structure prompt critique:brief critique:full security:light security:full"

preset_modules() {
  case "$1" in
    medium) echo "delivery critique:brief review security:light" ;;
    heavy) echo "delivery critique:full review structure security:full" ;;
  esac
}

trim() {
  local s=$1 ws
  ws="${s%%[![:space:]]*}"
  s="${s#"$ws"}"
  ws="${s##*[![:space:]]}"
  printf '%s' "${s%"$ws"}"
}

normalize_modules() {
  local raw=$1 item id ids=" " out=""
  local -a items=()
  IFS=',' read -r -a items <<<"$raw" || true
  for item in ${items[@]+"${items[@]}"}; do
    item=$(trim "$item")
    [ -n "$item" ] || continue
    case "$item" in *[[:space:]]*) PROFILE_ERROR="modules must be separated by commas, not spaces ('$item')"; return 1 ;; esac
    case " $MODULES_KNOWN " in
      *" $item "*) ;;
      *) PROFILE_ERROR="unknown module '$item' (known: ${MODULES_KNOWN// /, })"; return 1 ;;
    esac
    id=${item%%:*}
    case "$ids" in *" $id "*) PROFILE_ERROR="module '$id' is listed twice"; return 1 ;; esac
    ids="$ids$id "
    out="$out $item"
  done
  case "$ids" in *" structure "*)
    case "$ids" in *" critique "*) ;; *) PROFILE_ERROR="module 'structure' needs 'critique' (it reads docs/spec/02-arch.md)"; return 1 ;; esac ;;
  esac
  case "$out " in *" security:full "*)
    case "$ids" in *" review "*) ;; *) PROFILE_ERROR="module 'security:full' needs 'review' (the reviewer runs it)"; return 1 ;; esac ;;
  esac
  NORMALIZED_MODULES="${out# }"
}

parse_profile() {
  local src
  PROFILE_ERROR="" PROFILE_PRESET="" PROFILE_MODULES="" PROFILE_HR=""
  if [ "${1:-}" = "--staged" ]; then
    if ! git cat-file -e ":$PROFILE_FILE" 2>/dev/null; then PROFILE_ERROR="no staged .guardrails/profile"; return 1; fi
    src=$(git show ":$PROFILE_FILE") || { PROFILE_ERROR="cannot read the staged profile"; return 1; }
  elif [ -f "$PROFILE_FILE" ]; then
    src=$(cat "$PROFILE_FILE") || { PROFILE_ERROR="cannot read .guardrails/profile"; return 1; }
  else
    PROFILE_ERROR=".guardrails/profile is missing"
    return 1
  fi
  local line seen_hr=0 seen_mod=0 mods=""
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    if [[ "$line" =~ ^[[:space:]]*(#.*)?$ ]]; then
      continue
    elif [[ "$line" =~ ^[[:space:]]*preset=(medium|heavy|standard|strict)[[:space:]]*$ ]]; then
      [ -z "$PROFILE_PRESET" ] || { PROFILE_ERROR="preset= is set twice"; return 1; }
      PROFILE_PRESET="${BASH_REMATCH[1]}"
      [ "$PROFILE_PRESET" = standard ] && PROFILE_PRESET=medium
      [ "$PROFILE_PRESET" = strict ] && PROFILE_PRESET=heavy
    elif [[ "$line" =~ ^[[:space:]]*modules=(.*)$ ]]; then
      [ "$seen_mod" -eq 0 ] || { PROFILE_ERROR="modules= is set twice"; return 1; }
      normalize_modules "${BASH_REMATCH[1]}" || return 1
      mods=$NORMALIZED_MODULES
      seen_mod=1
    elif [[ "$line" =~ ^[[:space:]]*high_risk_paths=(.*)$ ]]; then
      [ "$seen_hr" -eq 0 ] || { PROFILE_ERROR="high_risk_paths= is set twice"; return 1; }
      validate_high_risk_paths "${BASH_REMATCH[1]}" ||
        { PROFILE_ERROR="high_risk_paths must be repo-relative globs without ./, .., or a trailing /"; return 1; }
      PROFILE_HR=$(trim "${BASH_REMATCH[1]}")
      seen_hr=1
    elif [[ "$line" =~ ^[[:space:]]*preset= ]]; then
      PROFILE_ERROR="preset must be medium (standard) or heavy (strict); the light preset installs no gate"
      return 1
    elif [[ "$line" =~ ^[[:space:]]*level= ]]; then
      PROFILE_ERROR="level= was replaced by preset=medium|heavy"
      return 1
    else
      PROFILE_ERROR="unrecognized line '$(trim "$line")'"
      return 1
    fi
  done <<EOF
$src
EOF
  [ -n "$PROFILE_PRESET" ] || { PROFILE_ERROR="preset=medium|heavy is missing"; return 1; }
  if [ "$seen_mod" -eq 1 ]; then PROFILE_MODULES=$mods; else PROFILE_MODULES=$(preset_modules "$PROFILE_PRESET"); fi
}

read_profile() {
  parse_profile "$@" || return 1
  if [ "$PROFILE_PRESET" = heavy ]; then echo strict; else echo standard; fi
}

read_modules() {
  parse_profile "$@" || return 1
  printf '%s\n' "$PROFILE_MODULES"
}

has_module() {
  case " $2 " in *" $1 "* | *" $1:"*) return 0 ;; esac
  return 1
}

profile_problem() {
  parse_profile "$@" && return 1
  printf '%s\n' "$PROFILE_ERROR"
}

read_high_risk_paths() {
  parse_profile "$@" || { echo; return 0; }
  printf '%s\n' "$PROFILE_HR"
}

match_high_risk_files() {
  python3 -I -B -c '
import re, sys

def glob_to_re(pat):
    i, n, out = 0, len(pat), ["^"]
    while i < n:
        if pat[i:i + 3] == "**/":
            out.append("(?:.*/)?"); i += 3
        elif pat[i:i + 2] == "**":
            out.append(".*"); i += 2
        elif pat[i] == "*":
            out.append("[^/]*"); i += 1
        elif pat[i] == "?":
            out.append("[^/]"); i += 1
        else:
            out.append(re.escape(pat[i])); i += 1
    out.append("$")
    return re.compile("".join(out))

pats = [glob_to_re(p.strip()) for p in sys.argv[1].split(",") if p.strip()]
if not pats:
    sys.exit(0)
for raw in sys.stdin:
    path = raw.rstrip("\r\n")
    if path and any(rx.fullmatch(path) for rx in pats):
        print(path)
' "$1"
}

validate_report_schema() {
  python3 -I -B - "$1" "$2" <<'PYEOF'
import json
import re
import sys

with open(sys.argv[1], encoding="utf-8") as f:
    schema = json.load(f)
with open(sys.argv[2], encoding="utf-8") as f:
    doc = json.load(f)

if not isinstance(doc, dict):
    sys.exit(1)
req = set(schema["required"])
props = schema["properties"]
if set(doc.keys()) != req:
    sys.exit(1)
for key, spec in props.items():
    val = doc[key]
    t = spec["type"]
    if t == "string" and not isinstance(val, str):
        sys.exit(1)
    if t == "boolean" and not isinstance(val, bool):
        sys.exit(1)
    if t == "integer" and (isinstance(val, bool) or not isinstance(val, int)):
        sys.exit(1)
    if t == "array":
        if not isinstance(val, list):
            sys.exit(1)
        if spec["items"]["type"] == "string" and not all(isinstance(x, str) for x in val):
            sys.exit(1)
    if "const" in spec and val != spec["const"]:
        sys.exit(1)
    if "enum" in spec and val not in spec["enum"]:
        sys.exit(1)
    if "pattern" in spec and not re.fullmatch(spec["pattern"], val):
        sys.exit(1)
    if "minimum" in spec and val < spec["minimum"]:
        sys.exit(1)
PYEOF
}

manifest_tracks_file() {
  local escaped="${1//./\\.}"
  [ -f "$MANIFEST_FILE" ] && grep -Eq "^[0-9a-fA-F]{64}[[:space:]]+\*?${escaped}$" "$MANIFEST_FILE"
}

manifest_tracks_profile() {
  manifest_tracks_file ".guardrails/profile"
}

manifest_missing_core() {
  local f
  local -a req=(
    .guardrails/profile
    .guardrails/commit-gate.sh
    .guardrails/verify.sh
    .guardrails/comment-guard.py
    .guardrails/prompt-check.py
    .guardrails/lib.sh
    .guardrails/pre-commit
    .guardrails/verify-report.schema.json
  )
  [ -f .guardrails/gate2-init.sha ] && req+=(.guardrails/gate2-init.sha)
  [ -f .guardrails/lang-rules.sh ] && req+=(.guardrails/lang-rules.sh)
  [ -f .guardrails/prompt-budget ] && req+=(.guardrails/prompt-budget)
  for f in "${req[@]}"; do
    manifest_tracks_file "$f" || printf '%s\n' "$f"
  done
}

FIELD_FILES=(package.json pyproject.toml)

# field_digest <name> [config-text]: stdin is the file; hashes only what can weaken checks. Exit 3: needs Python 3.11+.
field_digest() {
  python3 -I -B -c '
import hashlib, json, re, sys
name = sys.argv[1].rsplit("/", 1)[-1]
config = sys.argv[2] if len(sys.argv) > 2 else ""
raw = sys.stdin.buffer.read()
tool = re.compile(r"^(?:typescript|@typescript/.+|globals|.*eslint.*|.*tsconfig.*)$")
hook = re.compile(r"^(?:pre|post)?(?:install|prepare|dependencies)$")
def package(spec):
    spec = re.sub(r"^(?:\./)*node_modules/", "", spec)
    if spec.startswith((".", "/", "node:")):
        return None
    parts = spec.split("/")
    return "/".join(parts[:2]) if spec.startswith("@") else parts[0]
specs = [s for m in re.finditer(r"\"extends\"\s*:\s*(\[[^\]]*\]|\"[^\"]*\")", config) for s in re.findall(r"\"([^\"]+)\"", m.group(1))]
specs += re.findall(r"(?:\bfrom|\brequire\s*\(|\bimport\s*\(|\bimport)\s*[\"\x27]([^\"\x27]+)[\"\x27]", config)
refs = {p for p in map(package, specs) if p}
def keep(dep, version):
    return bool(tool.match(dep)) or dep in refs or not isinstance(version, str) or re.search(r"[:/]", version) is not None
def pick():
    if not raw.strip():
        return {}
    if name == "package.json":
        data = json.loads(raw)
        out = {k: data[k] for k in ("overrides", "resolutions", "patchedDependencies", "type", "eslintConfig",
                                    "trustedDependencies", "workspaces", "catalog", "catalogs") if k in data}
        if isinstance(data.get("pnpm"), dict):
            out["pnpm"] = {k: v for k, v in data["pnpm"].items() if k in ("overrides", "patchedDependencies", "packageExtensions")}
        scripts = data.get("scripts")
        out["scripts"] = {k: v for k, v in scripts.items() if hook.match(k)} if isinstance(scripts, dict) else scripts
        for section in ("dependencies", "devDependencies", "peerDependencies", "optionalDependencies"):
            deps = data.get(section)
            out[section] = {k: v for k, v in deps.items() if keep(k, v)} if isinstance(deps, dict) else deps
        return {k: v for k, v in out.items() if v}
    try:
        import tomllib
    except ImportError:
        sys.exit(3)
    data = tomllib.loads(raw.decode("utf-8"))
    found = data.get("tool", {})
    out = {k: found[k] for k in ("ruff", "mypy", "pytest", "coverage", "uv") if k in found}
    if "requires-python" in data.get("project", {}):
        out["requires-python"] = data["project"]["requires-python"]
    return out
try:
    text = json.dumps(pick(), sort_keys=True, ensure_ascii=False)
except (ValueError, TypeError, AttributeError, UnicodeDecodeError):
    text = "raw:" + hashlib.sha256(raw).hexdigest()
print(hashlib.sha256(text.encode("utf-8")).hexdigest())
' "$@"
}

# config_refs [commit]: tsconfig.json and eslint.config.* text (worktree, or as of <commit>).
config_refs() {
  local f
  if [ -z "${1:-}" ]; then
    for f in tsconfig.json eslint.config.*; do
      if [ -f "$f" ] && [ ! -L "$f" ]; then cat -- "$f"; fi
    done
  else
    while IFS= read -r f; do
      case "$f" in tsconfig.json | eslint.config.*) git show "$1:$f" 2>/dev/null || true ;; esac
    done < <(git ls-tree --name-only "$1" 2>/dev/null || true)
  fi
}

worktree_file() {
  if [ -f "$1" ] && [ ! -L "$1" ]; then cat -- "$1"; fi
}

manifest_entry() {
  awk -v want="$1" '{ path = $2; sub(/^\*/, "", path); if (path == want) print $1 }' "$MANIFEST_FILE"
}

manifest_field_lines() {
  local f digest
  for f in "${FIELD_FILES[@]}"; do
    [ -f "$f" ] && [ ! -L "$f" ] || continue
    git check-ignore -q -- "$f" && continue
    if digest=$(worktree_file "$f" | field_digest "${f##*/}" "$(config_refs)"); then
      printf '%s  %s#fields\n' "$digest" "$f"
    fi
    [ "$f" = package.json ] && continue
    digest=$(worktree_file "$f" | shasum -a 256)
    printf '%s  %s#raw\n' "${digest%% *}" "$f"
  done
}

manifest_fields_missing() {
  local f
  for f in "${FIELD_FILES[@]}"; do
    [ -f "$f" ] && [ ! -L "$f" ] || continue
    git check-ignore -q -- "$f" && continue
    [ -z "$(manifest_entry "$f#fields")" ] || continue
    if worktree_file "$f" | field_digest "${f##*/}" >/dev/null 2>&1; then printf '%s\n' "$f"; fi
  done
}

# manifest_ok: sets MANIFEST_BAD to the files that no longer match the seal.
manifest_ok() {
  MANIFEST_BAD=""
  [ -f "$MANIFEST_FILE" ] || { MANIFEST_BAD=$MANIFEST_FILE; return 1; }
  local plain rc f want raw got
  plain=$(grep -Ev '#(fields|raw)$' "$MANIFEST_FILE" | shasum -a 256 -c - 2>/dev/null)
  rc=$?
  MANIFEST_BAD=$(printf '%s\n' "$plain" | sed -n 's/: FAILED.*$//p')
  [ "$rc" -eq 0 ] || [ -n "$MANIFEST_BAD" ] || MANIFEST_BAD=$MANIFEST_FILE
  for f in "${FIELD_FILES[@]}"; do
    want=$(manifest_entry "$f#fields")
    raw=$(manifest_entry "$f#raw")
    [ -n "$want$raw" ] || continue
    if [ -n "$want" ] && got=$(worktree_file "$f" | field_digest "${f##*/}" "$(config_refs)"); then
      [ "$got" = "$want" ] && continue
    elif [ -n "$raw" ]; then
      got=$(worktree_file "$f" | shasum -a 256)
      [ "${got%% *}" = "$raw" ] && continue
    fi
    MANIFEST_BAD="${MANIFEST_BAD:+$MANIFEST_BAD$'\n'}$f"
  done
  [ -z "$MANIFEST_BAD" ]
}

# field_tamper <old-commit>: FIELD_FILES whose guarded fields differ between <old-commit> and HEAD.
field_tamper() {
  local f old new
  for f in "${FIELD_FILES[@]}"; do
    if old=$({ git show "$1:$f" 2>/dev/null || true; } | field_digest "$f" "$(config_refs "$1")") &&
      new=$({ git show "HEAD:$f" 2>/dev/null || true; } | field_digest "$f" "$(config_refs HEAD)"); then
      [ "$old" = "$new" ] || printf '%s\n' "$f"
    elif [ "$(git rev-parse -q --verify "$1:$f" 2>/dev/null)" != "$(git rev-parse -q --verify "HEAD:$f" 2>/dev/null)" ]; then
      printf '%s\n' "$f"
    fi
  done
}

hidden_index_files() {
  git -c core.quotePath=false ls-files -v | sed -n 's/^[a-zS] //p'
}

forbidden_symlinks() {
  local meta path mode
  while IFS=$'\t' read -r meta path; do
    [ -n "$path" ] || continue
    mode="${meta%% *}"
    [ "$mode" = "120000" ] || continue
    if [ "$(code_kind "$path")" != "none" ] || is_infra_path "$path"; then
      printf '%s\n' "$path"
    else
      case "$path" in
        .gitleaks.toml | .golangci.* | eslint.config.* | tsconfig.json | pyproject.toml | ruff.toml | .ruff.toml | mypy.ini | package.json | .github/workflows/*)
          printf '%s\n' "$path"
          ;;
      esac
    fi
  done < <(git -c core.quotePath=false ls-files -s)
}

check_profile_manifest() {
  [ -f "$MANIFEST_FILE" ] || return 0
  local entry
  entry=$(grep -E '^[0-9a-fA-F]{64}[[:space:]]+\*?\.guardrails/profile$' "$MANIFEST_FILE" || true)
  [ -n "$entry" ] || return 2
  command -v shasum >/dev/null 2>&1 || return 1
  printf '%s\n' "$entry" | shasum -a 256 -c >/dev/null 2>&1 || return 1
  return 0
}

code_kind() {
  case "$1" in
    eslint.config.*) echo none ;;
    *.ts | *.tsx | *.mts | *.cts | *.js | *.jsx | *.mjs | *.cjs) echo ts ;;
    *.py | *.pyi) echo py ;;
    *.go) echo go ;;
    *.rs | *.swift | *.c | *.cpp | *.cc | *.h | *.hpp | *.java | *.kt | *.rb | *.sh | *.bash | *.sql) echo other ;;
    *) echo none ;;
  esac
}

plain_js_only() {
  local f
  [ -f tsconfig.json ] && return 1
  for f in "$@"; do
    case "$f" in *.ts | *.tsx | *.mts | *.cts) return 1 ;; esac
  done
  return 0
}

check_plain_js() {
  local f rc=0 has_cfg jsx=0
  if command -v node >/dev/null 2>&1; then
    for f in "$@"; do
      case "$f" in *.jsx) jsx=1; continue ;; esac
      node --check "$f" || rc=1
    done
  else
    echo "[guardrails] node not found; skipped the JavaScript syntax check." >&2
  fi
  has_cfg=$(find . -maxdepth 1 -name 'eslint.config.*' -print | head -n 1)
  if [ -n "$has_cfg" ]; then
    run_js eslint eslint --max-warnings=0 "$@" || rc=1
  else
    swallow_hits "$@" || rc=1
  fi
  if [ -z "$has_cfg" ] && [ "$jsx" -eq 1 ]; then
    echo "[guardrails] Note: .jsx files are not syntax-checked without eslint.config.*; run lang-forge to add one." >&2
  fi
  return "$rc"
}

syntax_only_ok() {
  [ "$1" = standard ] && [ -z "$2" ]
}

check_plain_py() {
  python3 -I -B - "$@" <<'PYEOF' || return 1
import sys
bad = 0
for name in sys.argv[1:]:
    try:
        with open(name, 'rb') as handle:
            compile(handle.read(), name, 'exec')
    except (OSError, SyntaxError, ValueError) as err:
        print(f'{name}: {err}', file=sys.stderr)
        bad = 1
sys.exit(bad)
PYEOF
  swallow_hits "$@" || return 1
  echo "[guardrails] Note: Python checked for syntax and swallowed errors only (no pyproject.toml); run guardrail-forger to add ruff/mypy when the project grows." >&2
}

# Zero-dependency catch for the most common silent error swallowing when no linter config exists yet.
swallow_hits() {
  python3 -I -B - "$APPROVED_FILE" "$@" <<'PYEOF'
import ast, re, sys

approved_file, names = sys.argv[1], sys.argv[2:]
approved = []
try:
    with open(approved_file, encoding='utf-8') as handle:
        approved = [line.rstrip('\n').split(':', 1) for line in handle if ':' in line and not line.startswith('#')]
except OSError:
    pass
JS_EMPTY = re.compile(r'catch\s*(?:\(\s*[\w$]*\s*\))?\s*\{\s*\}'
                      r'|\.catch\(\s*(?:\(\s*[\w$]*\s*\)|[\w$]+)\s*=>\s*(?:\{\s*\}|null|undefined|void 0)\s*\)')


def broad(node):
    if node is None:
        return True
    if isinstance(node, ast.Tuple):
        return any(broad(item) for item in node.elts)
    return isinstance(node, ast.Name) and node.id in ('Exception', 'BaseException')


def python_hits(text):
    for node in ast.walk(ast.parse(text)):
        if isinstance(node, ast.ExceptHandler) and broad(node.type) and not any(
                isinstance(inner, (ast.Raise, ast.Call)) for stmt in node.body for inner in ast.walk(stmt)):
            yield node.lineno


def js_hits(text):
    for match in JS_EMPTY.finditer(text):
        yield text.count('\n', 0, match.start()) + 1


VENDORED = re.compile(r'(?:^|/)(?:vendor|vendors|third_party|node_modules)/|\.min\.[cm]?js$')

bad = 0
for name in names:
    try:
        with open(name, encoding='utf-8-sig', errors='replace') as handle:
            text = handle.read()
        lines = text.splitlines()
        if not name.endswith('.py') and VENDORED.search(name):
            continue
        hits = sorted(set(python_hits(text) if name.endswith('.py') else js_hits(text)))
        for number in hits:
            line = lines[number - 1] if number <= len(lines) else ''
            if not name.endswith('.py') and len(line) > 500:
                continue
            if any(path == name and needle and needle in line for path, needle in approved):
                continue
            print(f'{name}:{number}: error is swallowed (a catch-all except/catch that neither handles, logs nor re-raises). '
                  'Catch the specific error you expect (e.g. ValueError), or handle, log or re-raise it; '
                  'if ignoring is truly intended, a human adds '
                  f'"{name}:<text on that line>" to .guardrails/approved-suppressions.txt.', file=sys.stderr)
            bad = 1
    except (OSError, SyntaxError, ValueError, RecursionError):
        continue
sys.exit(bad)
PYEOF
}

sh_unguarded() {
  ! { [ -f .guardrails/lang-rules.sh ] && bash .guardrails/lang-rules.sh --covers "${1##*.}"; }
}

check_plain_sh() {
  local f rc=0
  for f in "$@"; do bash -n "$f" || rc=1; done
  if command -v shellcheck >/dev/null 2>&1; then shellcheck -S error "$@" || rc=1; fi
  echo "[guardrails] Note: shell scripts checked for syntax only (no lang-forge rule for sh)." >&2
  return "$rc"
}

is_infra_path() {
  case "$1" in
    .guardrails/*) return 0 ;;
    tests/guardrail-selftest/* | templates/* | skills/make-a-useful-slop/resources/*)
      [ -f skills/make-a-useful-slop/SKILL.md ] && [ -f scripts/install-skill.sh ]
      return ;;
  esac
  return 1
}

# approved-suppressions.txt: one "path:fixed-substring" per line, '#' starts a note line.
approved_suppression() {
  [ -f "$APPROVED_FILE" ] || return 1
  local entry needle
  while IFS= read -r entry; do
    case "$entry" in '' | '#'*) continue ;; esac
    needle="${entry#*:}"
    [ -n "$needle" ] || continue
    if [ "${entry%%:*}" = "$1" ]; then
      case "$2" in *"$needle"*) return 0 ;; esac
    fi
  done <"$APPROVED_FILE"
  return 1
}

# usage: suppression_hits <file> <git diff range/flags...>; prints unapproved added lines.
suppression_hits() {
  local f=$1
  shift
  git -c core.quotePath=false diff "$@" -U0 --no-color -- "$f" |
    grep -E '^\+' | grep -vE '^\+\+\+' | grep -E "$SUPPRESS_RE" |
    while IFS= read -r line; do
      approved_suppression "$f" "${line#+}" || printf '%s: %s\n' "$f" "${line#+}"
    done
}

# usage: suppression_hits_file <file>; prints unapproved suppression lines in tracked file.
suppression_hits_file() {
  local f=$1 line_no rest
  while IFS=: read -r line_no rest; do
    [ -n "$line_no" ] || continue
    approved_suppression "$f" "$rest" || printf '%s:%s: %s\n' "$f" "$line_no" "$rest"
  done < <(grep -nE "$SUPPRESS_RE" -- "$f" 2>/dev/null || true)
}

# run_py <tool> <args...>: direct binary first, then offline uv cache. Returns 127 when unavailable.
run_py() {
  local tool=$1
  shift
  if command -v "$tool" >/dev/null 2>&1; then
    "$tool" "$@"
  elif command -v uv >/dev/null 2>&1; then
    if uv run --offline --quiet --with "$tool" "$tool" --version >/dev/null 2>&1; then
      uv run --offline --quiet --with "$tool" "$tool" "$@"
    else
      printf "[guardrails] Missing Python tool '%s' (not in PATH or local uv cache). Ask the human to approve: uv tool install %s\n" "$tool" "$tool" >&2
      return 127
    fi
  else
    printf "[guardrails] Missing Python tool '%s'. Ask the human to approve: uv tool install %s\n" "$tool" "$tool" >&2
    return 127
  fi
}

# run_js <bin> <npm-package> <args...>: local node_modules, then bunx, then npx.
run_js() {
  local bin=$1 pkg=$2
  shift 2
  if [ -x "node_modules/.bin/$bin" ] && command -v bun >/dev/null 2>&1; then
    bun --bun "node_modules/.bin/$bin" "$@"
  elif [ -x "node_modules/.bin/$bin" ] && node -v >/dev/null 2>&1; then
    "node_modules/.bin/$bin" "$@"
  elif command -v bunx >/dev/null 2>&1; then
    bunx -p "$pkg" "$bin" "$@"
  elif command -v npx >/dev/null 2>&1; then
    npx -p "$pkg" "$bin" "$@"
  else
    printf '[guardrails] Missing JS runner (bunx/npx). Ask the human to approve: brew install oven-sh/bun/bun\n' >&2
    return 127
  fi
}

# has_files <glob> <glob>: any non-vendored file matching either name pattern.
has_files() {
  [ -n "$(find . \( -path ./node_modules -o -path ./.git -o -path ./.venv -o -path ./artifacts -o -path ./templates \) -prune -o \
    \( -name "$1" -o -name "$2" \) -print | head -n 1)" ]
}

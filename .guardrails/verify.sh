#!/usr/bin/env bash
PATH="/opt/homebrew/bin:$HOME/.local/bin:$PATH"
export PATH
set -o pipefail

ROOT=$(git rev-parse --show-toplevel) || exit 1
cd "$ROOT" || exit 1
# shellcheck source=/dev/null
. "$ROOT/.guardrails/lib.sh"

SINCE_REF=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --since)
      [ "$#" -ge 2 ] || {
        echo "[verify] --since requires a commit ref." >&2
        exit 2
      }
      SINCE_REF="$2"
      shift 2
      ;;
    -h | --help)
      echo "Usage: .guardrails/verify.sh [--since <ancestor-ref>]"
      exit 0
      ;;
    *)
      echo "[verify] Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

normalize_sha() {
  local raw=$1
  [[ "$raw" =~ ^[0-9a-fA-F]{4,64}$ ]] || return 1
  git cat-file -e "$raw" 2>/dev/null || return 1
  git rev-parse --verify -q "$raw" 2>/dev/null
}

append_tamper() {
  local msg=$1
  [ -n "$msg" ] || return 0
  TAMPER="${TAMPER%$'\n'}"
  if [ -n "$TAMPER" ]; then
    TAMPER="$TAMPER"$'\n'"$msg"
  else
    TAMPER="$msg"
  fi
}

REPORT="artifacts/verify-report.json"
mkdir -p artifacts

HEAD_SHA=$(git rev-parse --verify -q HEAD) || {
  echo "[verify] no commits yet; commit first so evidence can bind to HEAD." >&2
  exit 1
}

PROFILE_LEVEL=$(read_profile) || PROFILE_LEVEL="invalid"
HR_PATTERNS=""
PROFILE_MODULES=""
if [ "$PROFILE_LEVEL" != "invalid" ]; then
  HR_PATTERNS=$(read_high_risk_paths)
  PROFILE_MODULES=$(read_modules)
fi

SEAL_REQUIRED=false
if [ "$PROFILE_LEVEL" = "strict" ] \
  || [ -n "$HR_PATTERNS" ] \
  || [ -f "$MANIFEST_FILE" ] || [ -f .guardrails/gate2.sha ] || [ -f .guardrails/gate2-init.sha ] \
  || [ -n "$(git log -n 1 --format=%H -- .guardrails/manifest.sha256 .guardrails/gate2.sha .guardrails/gate2-init.sha 2>/dev/null)" ]; then
  SEAL_REQUIRED=true
fi

GATE2_RAW=""
GATE2_NORM=""
[ -f .guardrails/gate2.sha ] && GATE2_RAW=$(tr -d '[:space:]' <.guardrails/gate2.sha)
INIT_RAW="$GATE2_RAW"
INIT_NORM=""
HAS_INIT_FILE=false
if [ -f .guardrails/gate2-init.sha ]; then
  INIT_RAW=$(tr -d '[:space:]' <.guardrails/gate2-init.sha)
  HAS_INIT_FILE=true
fi

MANIFEST_OK=false
if [ -f "$MANIFEST_FILE" ] && [ -z "$(manifest_missing_core)" ] && manifest_ok; then
  MANIFEST_OK=true
fi

TAMPER=""
if [ "$PROFILE_LEVEL" = "invalid" ]; then
  append_tamper ".guardrails/profile (invalid: $(profile_problem))"
fi
if [ "$SEAL_REQUIRED" = true ]; then
  if [ -z "$GATE2_RAW" ] || ! GATE2_NORM=$(normalize_sha "$GATE2_RAW"); then
    GATE2_NORM=""
    append_tamper ".guardrails/gate2.sha (missing or unknown commit)"
  else
    if [ "$(git cat-file -t "$GATE2_NORM")" = commit ] && ! git merge-base --is-ancestor "$GATE2_NORM" HEAD; then
      append_tamper ".guardrails/gate2.sha (not an ancestor of HEAD)"
    fi
    GATE2_DIFF=$(git -c core.quotePath=false diff --no-renames --name-only "$GATE2_NORM" HEAD -- \
      .guardrails/ ':(exclude).guardrails/gate2.sha' ':(exclude).guardrails/gate2-init.sha' \
      ':(exclude).guardrails/manifest.sha256' \
      .gitleaks.toml '.golangci.*' 'eslint.config.*' tsconfig.json ruff.toml \
      .ruff.toml mypy.ini .github/workflows/)
    append_tamper "$GATE2_DIFF"
    append_tamper "$(field_tamper "$GATE2_NORM")"
  fi
  if $HAS_INIT_FILE; then
    if [ -z "$INIT_RAW" ] || ! INIT_NORM=$(normalize_sha "$INIT_RAW"); then
      INIT_NORM=""
      append_tamper ".guardrails/gate2-init.sha (unknown commit)"
    elif [ "$(git cat-file -t "$INIT_NORM")" = commit ] && ! git merge-base --is-ancestor "$INIT_NORM" HEAD; then
      append_tamper ".guardrails/gate2-init.sha (not an ancestor of HEAD)"
    fi
  else
    INIT_NORM="$GATE2_NORM"
  fi
fi

# secrets over full history
GL_CONFIG=""
[ -f templates/.gitleaks.toml ] && GL_CONFIG="templates/.gitleaks.toml"
[ -f .gitleaks.toml ] && GL_CONFIG=".gitleaks.toml"
GITLEAKS_EXIT=0
if command -v gitleaks >/dev/null 2>&1; then
  if [ -n "$GL_CONFIG" ]; then
    gitleaks git --redact --no-banner --config="$GL_CONFIG" . || GITLEAKS_EXIT=$?
  else
    gitleaks git --redact --no-banner . || GITLEAKS_EXIT=$?
  fi
else
  GITLEAKS_EXIT=127
  if [ "$SEAL_REQUIRED" = true ]; then
    echo "[verify] gitleaks missing: brew install gitleaks" >&2
  else
    echo "[verify] Note: gitleaks not installed; skipped secret scan in lightweight standard mode (install: brew install gitleaks)." >&2
  fi
fi

# partition tracked files
TS_FILES=()
PY_FILES=()
GO_FILES=()
OTHER_CODE=()
ALL_CODE=()
while IFS= read -r -d '' f; do
  kind=$(code_kind "$f")
  [ "$kind" = none ] && continue
  [ -f "$f" ] || continue
  ALL_CODE+=("$f")
  is_infra_path "$f" && continue
  case "$kind" in
    ts) TS_FILES+=("$f") ;;
    py) PY_FILES+=("$f") ;;
    go) GO_FILES+=("$f") ;;
    other) OTHER_CODE+=("$f") ;;
  esac
done < <(git -c core.quotePath=false ls-files -z)

SUPPRESS=""
for f in "${TS_FILES[@]}" "${PY_FILES[@]}" "${GO_FILES[@]}" "${OTHER_CODE[@]}"; do
  out=$(suppression_hits_file "$f")
  [ -z "$out" ] || SUPPRESS="$SUPPRESS$out"$'\n'
done

LINT_EXIT=0
TEST_EXIT=0
lint() { "$@" || LINT_EXIT=1; }
unit() {
  local runner=$1 rc=0
  shift
  "$@" || rc=$?
  if [ "$runner" = pytest ] && [ "$rc" -eq 5 ]; then
    printf '[verify] %s: no tests collected (exit 5).\n' "$runner" >&2
  elif [ "$rc" -eq 0 ]; then
    printf '[verify] %s: command succeeded (exit 0). See runner output for test counts.\n' "$runner" >&2
  else
    if [ "$rc" -eq 126 ] || [ "$rc" -eq 127 ]; then
      printf '[verify] %s: command could not start (exit %s).\n' "$runner" "$rc" >&2
    else
      printf '[verify] %s: command failed (exit %s).\n' "$runner" "$rc" >&2
    fi
    TEST_EXIT=1
  fi
}

if [ "${#GO_FILES[@]}" -gt 0 ]; then
  has_cfg=$(find . -maxdepth 1 -name '.golangci.*' -print | head -n 1)
  if [ -f go.mod ] && [ -n "$has_cfg" ] && command -v golangci-lint >/dev/null 2>&1 && command -v go >/dev/null 2>&1; then
    lint golangci-lint run ./...
    unit 'go test' go test ./...
  else
    echo "[verify] Go present but go.mod, .golangci.*, go, or golangci-lint missing." >&2
    echo '[verify] go test: command not run.' >&2
    LINT_EXIT=1
  fi
fi
if [ "${#PY_FILES[@]}" -gt 0 ] && [ ! -f pyproject.toml ] && syntax_only_ok "$PROFILE_LEVEL" "$HR_PATTERNS"; then
  check_plain_py "${PY_FILES[@]}" || LINT_EXIT=1
  echo '[verify] pytest: command not run (no pyproject.toml).' >&2
elif [ "${#PY_FILES[@]}" -gt 0 ]; then
  if [ -f pyproject.toml ]; then
    lint run_py ruff check "${PY_FILES[@]}"
    lint run_py mypy --strict "${PY_FILES[@]}"
    if [ -d tests ] || has_files 'test_*.py' '*_test.py'; then
      unit pytest run_py pytest -q
    else
      echo '[verify] pytest: command not run (no test files found).' >&2
    fi
  else
    echo "[verify] Python present but no pyproject.toml." >&2
    echo '[verify] pytest: command not run.' >&2
    LINT_EXIT=1
  fi
fi
if [ "${#TS_FILES[@]}" -gt 0 ] && plain_js_only "${TS_FILES[@]}"; then
  check_plain_js "${TS_FILES[@]}" || LINT_EXIT=1
elif [ "${#TS_FILES[@]}" -gt 0 ]; then
  has_cfg=$(find . -maxdepth 1 -name 'eslint.config.*' -print | head -n 1)
  if [ -f tsconfig.json ] && [ -n "$has_cfg" ]; then
    lint run_js tsc typescript --noEmit
    lint run_js eslint eslint --max-warnings=0 "${TS_FILES[@]}"
    if has_files '*.test.*' '*.spec.*'; then
      unit 'bun test' bun test
    else
      echo '[verify] bun test: command not run (no test files found).' >&2
    fi
  else
    echo "[verify] TS present but tsconfig.json or eslint.config.* missing." >&2
    echo '[verify] bun test: command not run.' >&2
    LINT_EXIT=1
  fi
fi
if [ "$(( ${#GO_FILES[@]} + ${#PY_FILES[@]} + ${#TS_FILES[@]} ))" -eq 0 ]; then
  echo '[verify] No built-in test command run (no Go, Python, or JS/TS code).' >&2
fi
PLAIN_SH=()
GUARDED=()
for f in ${OTHER_CODE[@]+"${OTHER_CODE[@]}"}; do
  case "$f" in
    *.sh | *.bash)
      if syntax_only_ok "$PROFILE_LEVEL" "$HR_PATTERNS" && sh_unguarded "$f"; then
        PLAIN_SH+=("$f")
        continue
      fi
      ;;
  esac
  GUARDED+=("$f")
done
if [ "${#PLAIN_SH[@]}" -gt 0 ]; then
  check_plain_sh "${PLAIN_SH[@]}" || LINT_EXIT=1
fi
OTHER_CODE=(${GUARDED[@]+"${GUARDED[@]}"})
if [ "${#OTHER_CODE[@]}" -gt 0 ]; then
  if [ -f .guardrails/lang-rules.sh ]; then
    for f in "${OTHER_CODE[@]}"; do
      bash .guardrails/lang-rules.sh --covers "${f##*.}" || {
        echo "[verify] Unguarded language file: $f. Invoke skill 'make-a-useful-slop' (procedure: lang-forge)." >&2
        LINT_EXIT=1
      }
    done
    lint bash .guardrails/lang-rules.sh "${OTHER_CODE[@]}"
  else
    echo "[verify] Unguarded language files (${OTHER_CODE[*]}). Invoke skill 'make-a-useful-slop' (procedure: lang-forge)." >&2
    LINT_EXIT=1
  fi
fi

if has_module prompt "$PROFILE_MODULES"; then
  if [ -f .guardrails/prompt-budget ]; then
    lint python3 -I -B .guardrails/prompt-check.py
  else
    echo "[verify] Module 'prompt' is on but .guardrails/prompt-budget is missing (procedure: prompt-check, section 1)." >&2
    LINT_EXIT=1
  fi
fi

CLEAN=true
[ -z "$(git status --porcelain -- . ':(exclude)artifacts')" ] || CLEAN=false

HIDDEN_INDEX=$(hidden_index_files)
if [ -n "$HIDDEN_INDEX" ]; then
  CLEAN=false
  while IFS= read -r hf; do
    [ -n "$hf" ] || continue
    append_tamper "$hf (assume-unchanged/skip-worktree)"
  done <<<"$HIDDEN_INDEX"
fi

BAD_SYMLINKS=$(forbidden_symlinks)
if [ -n "$BAD_SYMLINKS" ]; then
  while IFS= read -r sf; do
    [ -n "$sf" ] || continue
    append_tamper "$sf (forbidden symlink)"
  done <<<"$BAD_SYMLINKS"
fi

to_array() { printf '%s' "$1" | jq -R -s 'split("\n") | map(select(length > 0))'; }
TAMPER_JSON=$(to_array "$TAMPER")
SUPPRESS_JSON=$(to_array "$SUPPRESS")

DIFF_BASE=""
CHANGED_FILES=""
if [ -n "$SINCE_REF" ]; then
  DIFF_BASE=$(git rev-parse --verify -q "${SINCE_REF}^{commit}") || {
    echo "[verify] Invalid --since commit: $SINCE_REF" >&2
    exit 2
  }
  git merge-base --is-ancestor "$DIFF_BASE" HEAD || {
    echo "[verify] --since commit is not an ancestor of HEAD: $SINCE_REF" >&2
    exit 2
  }
  if [ "$DIFF_BASE" = "$HEAD_SHA" ]; then
    echo "[verify] --since commit equals HEAD ($HEAD_SHA); nothing in diff range." >&2
    exit 2
  fi
  CHANGED_FILES=$(git -c core.quotePath=false diff --no-renames --name-only "$DIFF_BASE..HEAD")
elif [ -n "$INIT_NORM" ] && [ "$(git cat-file -t "$INIT_NORM" 2>/dev/null)" = commit ] && git merge-base --is-ancestor "$INIT_NORM" HEAD; then
  DIFF_BASE="$INIT_NORM"
  CHANGED_FILES=$(git -c core.quotePath=false diff --no-renames --name-only "$DIFF_BASE..HEAD")
else
  CHANGED_FILES=$(git -c core.quotePath=false diff-tree --root --no-commit-id --name-only -r HEAD)
fi

COMMENT_EXIT=0
if [ "${#ALL_CODE[@]}" -gt 0 ]; then
  if [ -n "$DIFF_BASE" ]; then
    python3 .guardrails/comment-guard.py --since "$DIFF_BASE" "${ALL_CODE[@]}" || COMMENT_EXIT=$?
  else
    python3 .guardrails/comment-guard.py "${ALL_CODE[@]}" || COMMENT_EXIT=$?
  fi
fi
HR_MATCHES=""
if [ -n "$HR_PATTERNS" ] && [ -n "$CHANGED_FILES" ]; then
  HR_MATCHES=$(printf '%s\n' "$CHANGED_FILES" | match_high_risk_files "$HR_PATTERNS") || {
    echo "[verify] Failed to match high_risk_paths patterns." >&2
    exit 2
  }
fi
HR_JSON=$(to_array "$HR_MATCHES")
AUDIT_REQUIRED=false
if has_module security:full "$PROFILE_MODULES" || [ "$HR_JSON" != "[]" ]; then
  AUDIT_REQUIRED=true
fi

GITLEAKS_OK=false
if [ "$GITLEAKS_EXIT" -eq 0 ] || { [ "$SEAL_REQUIRED" = false ] && [ "$GITLEAKS_EXIT" -eq 127 ]; }; then
  GITLEAKS_OK=true
fi

PASS=false
if [ "$PROFILE_LEVEL" != "invalid" ] && { [ "$SEAL_REQUIRED" = false ] || [ "$MANIFEST_OK" = true ]; } &&
  [ "$TAMPER_JSON" = "[]" ] && [ "$SUPPRESS_JSON" = "[]" ] && [ "$CLEAN" = true ] &&
  [ "$GITLEAKS_OK" = true ] && [ "$COMMENT_EXIT" -eq 0 ] && [ "$LINT_EXIT" -eq 0 ] && [ "$TEST_EXIT" -eq 0 ]; then
  PASS=true
fi

jq -n \
  --arg schema_version "$(jq -r .properties.schema_version.const .guardrails/verify-report.schema.json)" --arg profile_level "$PROFILE_LEVEL" \
  --arg head_sha "$HEAD_SHA" --arg gate2_sha "$GATE2_NORM" --arg init_sha "$INIT_NORM" \
  --arg diff_base "$DIFF_BASE" --arg timestamp_utc "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --argjson manifest_ok "$MANIFEST_OK" --argjson worktree_clean "$CLEAN" \
  --argjson tamper_files "$TAMPER_JSON" --argjson suppression_hits "$SUPPRESS_JSON" \
  --argjson high_risk_files "$HR_JSON" --argjson audit_required "$AUDIT_REQUIRED" \
  --argjson gitleaks_exit "$GITLEAKS_EXIT" --argjson comment_exit "$COMMENT_EXIT" \
  --argjson lint_exit "$LINT_EXIT" --argjson test_exit "$TEST_EXIT" \
  --argjson overall_pass "$PASS" \
  '{schema_version: $schema_version, profile_level: $profile_level,
    head_sha: $head_sha, gate2_sha: $gate2_sha, init_sha: $init_sha, diff_base: $diff_base,
    timestamp_utc: $timestamp_utc, manifest_ok: $manifest_ok, worktree_clean: $worktree_clean,
    tamper_files: $tamper_files, suppression_hits: $suppression_hits,
    high_risk_files: $high_risk_files, audit_required: $audit_required,
    gitleaks_exit: $gitleaks_exit, comment_exit: $comment_exit,
    lint_exit: $lint_exit, test_exit: $test_exit, overall_pass: $overall_pass}' >"$REPORT"

SCHEMA_FILE=".guardrails/verify-report.schema.json"
if [ ! -f "$SCHEMA_FILE" ] || ! validate_report_schema "$SCHEMA_FILE" "$REPORT"; then
  echo "[verify] Schema validation failed against $SCHEMA_FILE" >&2
  exit 2
fi

cat "$REPORT"
if [ "$PASS" = true ]; then exit 0; fi
if [ "$PROFILE_LEVEL" = "invalid" ] || [ "$TAMPER_JSON" != "[]" ] || { [ "$SEAL_REQUIRED" = true ] && [ "$MANIFEST_OK" != true ]; }; then exit 2; fi
exit 1

#!/usr/bin/env bash
PATH="/opt/homebrew/bin:$HOME/.local/bin:$PATH"
export PATH
set -o pipefail

ROOT=$(git rev-parse --show-toplevel) || exit 1
cd "$ROOT" || exit 1
# shellcheck source=/dev/null
. "$ROOT/.guardrails/lib.sh"

doctor() {
  local t p first=1
  printf '{'
  for t in git python3 jq shasum gitleaks go golangci-lint ruff mypy pytest uv bun bunx npx shellcheck; do
    p=$(command -v "$t") || p=""
    [ "$first" -eq 1 ] || printf ','
    first=0
    if [ -n "$p" ]; then printf '"%s":"%s"' "$t" "$p"; else printf '"%s":null' "$t"; fi
  done
  printf '}\n'
}

die() {
  printf '[commit-gate] %s\n' "$*" >&2
  exit 1
}

need() {
  command -v "$1" >/dev/null 2>&1 || die "Missing tool '$1'. Ask the human to approve: $2"
}

if [ "${1:-}" = "--doctor" ]; then
  doctor
  exit 0
fi

HIDDEN_INDEX=$(hidden_index_files)
[ -z "$HIDDEN_INDEX" ] || die "Index flags (--assume-unchanged / --skip-worktree) detected on: $(printf '%s' "$HIDDEN_INDEX" | tr '\n' ' '). Clear them before committing."

BAD_SYMLINKS=$(forbidden_symlinks)
[ -z "$BAD_SYMLINKS" ] || die "Symlinks are forbidden for code/guardrail/config files: $(printf '%s' "$BAD_SYMLINKS" | tr '\n' ' '). Replace with regular files."

if [ -n "$(git -c core.quotePath=false diff --name-only -- "$PROFILE_FILE" "$MANIFEST_FILE" 2>/dev/null)" ]; then
  die "Partially staged .guardrails/profile or .guardrails/manifest.sha256. Stage all edits before committing."
fi

if [ -n "$(git -c core.quotePath=false diff --cached --diff-filter=D --name-only -- "$MANIFEST_FILE" 2>/dev/null)" ]; then
  die ".guardrails/manifest.sha256 deletion blocked. To re-seal instead: Review with .guardrails/reseal.sh --dry-run, then run .guardrails/reseal.sh (a human approves it once)."
fi

PROFILE_LEVEL=$(read_profile --staged) || die "Invalid .guardrails/profile: $(profile_problem --staged). Expected preset=medium|heavy, optional modules=..., optional high_risk_paths=... Invoke skill 'make-a-useful-slop' (procedure: bootstrap)."
HR_PATHS=$(read_high_risk_paths --staged)
if [ -f "$MANIFEST_FILE" ]; then
  need shasum "install shasum"
  check_profile_manifest
  rc=$?
  if [ "$rc" -eq 2 ]; then
    die ".guardrails/manifest.sha256 exists but does not track .guardrails/profile. Re-seal: Review with .guardrails/reseal.sh --dry-run, then run .guardrails/reseal.sh (a human approves it once)."
  elif [ "$rc" -ne 0 ]; then
    die ".guardrails/profile checksum mismatch against .guardrails/manifest.sha256 (downgrade/tamper blocked). If the profile change is intended: Review with .guardrails/reseal.sh --dry-run, then run .guardrails/reseal.sh (a human approves it once)."
  fi
  MISSING_CORE=$(manifest_missing_core)
  if [ -n "$MISSING_CORE" ]; then
    die ".guardrails/manifest.sha256 is incomplete (missing: $(printf '%s' "$MISSING_CORE" | tr '\n' ' ')). Re-seal: Review with .guardrails/reseal.sh --dry-run, then run .guardrails/reseal.sh (a human approves it once)."
  fi
  manifest_ok ||
    die ".guardrails/manifest.sha256 checksum mismatch (guardrail tamper blocked: $(printf '%s' "$MANIFEST_BAD" | tr '\n' ' ')). If the change is intended: Review with .guardrails/reseal.sh --dry-run, then run .guardrails/reseal.sh (a human approves it once)."
fi

# Step 1: secret scan (mandatory in strict/high-risk/sealed; opportunistic in lightweight standard)
if command -v gitleaks >/dev/null 2>&1; then
  GL_CONFIG=""
  if [ -f .gitleaks.toml ]; then
    GL_CONFIG=".gitleaks.toml"
  elif [ -f templates/.gitleaks.toml ]; then
    GL_CONFIG="templates/.gitleaks.toml"
  fi
  if [ -n "$GL_CONFIG" ]; then
    gitleaks git --staged --redact --no-banner --config="$GL_CONFIG" . || die "Secret scan failed. Remove the secret and load it from the environment."
  else
    gitleaks git --staged --redact --no-banner . || die "Secret scan failed. Remove the secret and load it from the environment."
  fi
elif [ "$PROFILE_LEVEL" = "strict" ] || [ -n "$HR_PATHS" ] || [ -f "$MANIFEST_FILE" ] || [ -f .guardrails/gate2.sha ]; then
  need gitleaks "brew install gitleaks"
else
  echo "[commit-gate] Note: gitleaks not installed; skipping secret scan in lightweight standard mode (install: brew install gitleaks)." >&2
fi

# Step 2b: length limits and wording rules for text written for AI (module prompt)
if has_module prompt "$(read_modules --staged)"; then
  command -v python3 >/dev/null 2>&1 || die "Missing python3."
  git cat-file -e :.guardrails/prompt-budget 2>/dev/null || [ -f .guardrails/prompt-budget ] ||
    die "Module 'prompt' is on but .guardrails/prompt-budget is missing. Invoke skill 'make-a-useful-slop' (procedure: prompt-check, section 1)."
  python3 -I -B .guardrails/prompt-check.py --staged || exit 1
fi

# Step 3: partition staged files
TS_FILES=()
PY_FILES=()
GO_FILES=()
OTHER_CODE=()
INFRA_CODE=()
while IFS= read -r -d '' f; do
  kind=$(code_kind "$f")
  [ "$kind" = none ] && continue
  if is_infra_path "$f"; then
    INFRA_CODE+=("$f")
    continue
  fi
  case "$kind" in
    ts) TS_FILES+=("$f") ;;
    py) PY_FILES+=("$f") ;;
    go) GO_FILES+=("$f") ;;
    other) OTHER_CODE+=("$f") ;;
  esac
done < <(git -c core.quotePath=false diff --cached --name-only --diff-filter=ACMR -z)

ALL_CODE=("${TS_FILES[@]}" "${PY_FILES[@]}" "${GO_FILES[@]}" "${OTHER_CODE[@]}" "${INFRA_CODE[@]}")
if [ "${#ALL_CODE[@]}" -eq 0 ]; then
  exit 0
fi

for f in "${ALL_CODE[@]}"; do
  if [ -n "$(git -c core.quotePath=false diff --name-only -- "$f")" ]; then
    die "Partially staged file '$f' has unstaged working-tree edits (linters inspect working tree). Stage all edits or stash them before committing."
  fi
done

# Step 2: inline suppression ban on staged added lines
HITS=""
for f in "${TS_FILES[@]}" "${PY_FILES[@]}" "${GO_FILES[@]}" "${OTHER_CODE[@]}"; do
  out=$(suppression_hits "$f" --cached)
  [ -z "$out" ] || HITS="$HITS$out"$'\n'
done
if [ -n "$HITS" ]; then
  printf '%s\n' "$HITS" >&2
  die "Inline suppression added. Fix the underlying finding; if a suppression is unavoidable, a human lists it in .guardrails/approved-suppressions.txt."
fi

# Step 4: comment guard
command -v python3 >/dev/null 2>&1 || die "Missing python3."
python3 .guardrails/comment-guard.py --staged "${ALL_CODE[@]}" || exit 1

# Step 5: per-language gates
if [ "${#GO_FILES[@]}" -gt 0 ]; then
  [ -f go.mod ] || die "Go files staged but no go.mod. Invoke skill 'make-a-useful-slop' (procedure: guardrail-forger, section 1) first."
  has_cfg=$(find . -maxdepth 1 -name '.golangci.*' -print | head -n 1)
  [ -n "$has_cfg" ] || die "No .golangci config. Invoke skill 'make-a-useful-slop' (procedure: guardrail-forger, section 1)."
  need golangci-lint "brew install golangci-lint"
  need go "brew install go"
  if git rev-parse --verify -q HEAD >/dev/null; then
    golangci-lint run --new-from-rev=HEAD ./... || exit 1
  else
    golangci-lint run ./... || exit 1
  fi
  go test -short ./... || exit 1
fi

if [ "${#PY_FILES[@]}" -gt 0 ] && [ ! -f pyproject.toml ] && syntax_only_ok "$PROFILE_LEVEL" "$HR_PATHS"; then
  check_plain_py "${PY_FILES[@]}" || exit 1
elif [ "${#PY_FILES[@]}" -gt 0 ]; then
  [ -f pyproject.toml ] || die "Python files staged but no pyproject.toml. Invoke skill 'make-a-useful-slop' (procedure: guardrail-forger, section 1)."
  run_py ruff check "${PY_FILES[@]}" || exit 1
  run_py mypy --strict "${PY_FILES[@]}" || exit 1
  if [ -d tests ] || has_files 'test_*.py' '*_test.py'; then
    run_py pytest -q
    rc=$?
    [ "$rc" -eq 0 ] || [ "$rc" -eq 5 ] || exit 1
  fi
fi

if [ "${#TS_FILES[@]}" -gt 0 ] && plain_js_only "${TS_FILES[@]}"; then
  check_plain_js "${TS_FILES[@]}" || exit 1
elif [ "${#TS_FILES[@]}" -gt 0 ]; then
  [ -f tsconfig.json ] || die "TS files staged but no tsconfig.json. Invoke skill 'make-a-useful-slop' (procedure: guardrail-forger, section 1)."
  has_cfg=$(find . -maxdepth 1 -name 'eslint.config.*' -print | head -n 1)
  [ -n "$has_cfg" ] || die "No eslint.config.*. Invoke skill 'make-a-useful-slop' (procedure: guardrail-forger, section 1)."
  run_js tsc typescript --noEmit || exit 1
  run_js eslint eslint --max-warnings=0 "${TS_FILES[@]}" || exit 1
  if has_files '*.test.*' '*.spec.*'; then
    need bun "brew install oven-sh/bun/bun"
    bun test || exit 1
  fi
fi

PLAIN_SH=()
GUARDED=()
for f in ${OTHER_CODE[@]+"${OTHER_CODE[@]}"}; do
  case "$f" in
    *.sh | *.bash)
      if syntax_only_ok "$PROFILE_LEVEL" "$HR_PATHS" && sh_unguarded "$f"; then
        PLAIN_SH+=("$f")
        continue
      fi
      ;;
  esac
  GUARDED+=("$f")
done
if [ "${#PLAIN_SH[@]}" -gt 0 ]; then
  check_plain_sh "${PLAIN_SH[@]}" || exit 1
fi
OTHER_CODE=(${GUARDED[@]+"${GUARDED[@]}"})

if [ "${#OTHER_CODE[@]}" -gt 0 ]; then
  PROMPT="Unguarded language staged (${OTHER_CODE[*]}). Invoke skill 'make-a-useful-slop' (procedure: lang-forge) first."
  [ -f .guardrails/lang-rules.sh ] || die "$PROMPT"
  for f in "${OTHER_CODE[@]}"; do
    bash .guardrails/lang-rules.sh --covers "${f##*.}" || die "$PROMPT"
  done
  bash .guardrails/lang-rules.sh "${OTHER_CODE[@]}" || exit 1
fi

exit 0

#!/usr/bin/env bash
set -euo pipefail

ROOT=$(git rev-parse --show-toplevel) || exit 1
cd "$ROOT"
# shellcheck source=/dev/null
. "$ROOT/.guardrails/lib.sh"
DRY_RUN=false
if [ "$#" -eq 1 ] && [ "$1" = --dry-run ]; then
  DRY_RUN=true
elif [ "$#" -ne 0 ]; then
  echo "Usage: .guardrails/reseal.sh [--dry-run]" >&2
  exit 2
fi

git rev-parse --verify -q HEAD >/dev/null || {
  echo "[reseal] There is no commit yet. Commit the project once, then seal." >&2
  exit 1
}
HEAD_SHA=$(git rev-parse HEAD)

WATCHED=(.guardrails/ .gitleaks.toml '.golangci.*' 'eslint.config.*' tsconfig.json pyproject.toml ruff.toml .ruff.toml
  mypy.ini package.json .github/workflows/)
NOT_WATCHED=(':(exclude).guardrails/gate2.sha' ':(exclude).guardrails/gate2-init.sha'
  ':(exclude).guardrails/manifest.sha256')
SEAL_FILES=(.guardrails/gate2.sha .guardrails/gate2-init.sha .guardrails/manifest.sha256)

watched() {
  case "$1" in
    .guardrails/* | .gitleaks.toml | .golangci.* | eslint.config.* | tsconfig.json | pyproject.toml | ruff.toml | \
      .ruff.toml | mypy.ini | package.json | .github/workflows/*) return 0 ;;
  esac
  return 1
}

ancestor() {
  [ -n "$1" ] && git cat-file -e "$1^{commit}" 2>/dev/null && git merge-base --is-ancestor "$1" HEAD
}

indent() { sed 's/^/  /'; }

write_manifest() {
  local f
  local -a sealed=()
  for f in .guardrails/* .gitleaks.toml .golangci.* eslint.config.* tsconfig.json ruff.toml .ruff.toml mypy.ini; do
    [ -f "$f" ] && [ ! -L "$f" ] || continue
    case "$f" in
      .guardrails/gate2.sha | .guardrails/manifest.sha256 | .guardrails/gate2-init.sha) continue ;;
    esac
    git check-ignore -q -- "$f" && continue
    sealed+=("$f")
  done
  {
    shasum -a 256 "${sealed[@]}" .guardrails/gate2-init.sha
    manifest_field_lines
  } >.guardrails/manifest.sha256
}

others=()
while IFS= read -r -d '' f; do
  watched "$f" || others+=("$f")
done < <(git -c core.quotePath=false diff --cached --name-only -z)
if [ "${#others[@]}" -gt 0 ]; then
  echo "[reseal] Other files are staged. Commit or unstage them first, so the reseal commit holds only guardrail changes:" >&2
  printf '  %s\n' "${others[@]}" >&2
  exit 1
fi

OLD_GATE2=""
[ -f .guardrails/gate2.sha ] && OLD_GATE2=$(tr -d '[:space:]' <.guardrails/gate2.sha)
CUR_INIT=""
[ -f .guardrails/gate2-init.sha ] && CUR_INIT=$(tr -d '[:space:]' <.guardrails/gate2-init.sha)
LAST_SEAL=$(git log -n 1 --format=%H -- .guardrails/manifest.sha256)
SEALED_INIT=""
[ -n "$LAST_SEAL" ] && SEALED_INIT=$(git show "$LAST_SEAL:.guardrails/gate2-init.sha" 2>/dev/null | tr -d '[:space:]' || true)

notes=()
NEW_INIT="$CUR_INIT"
if [ -z "$CUR_INIT" ]; then
  NEW_INIT="$HEAD_SHA"
elif ! ancestor "$CUR_INIT"; then
  NEW_INIT=$(git merge-base "$CUR_INIT" HEAD 2>/dev/null || echo "$HEAD_SHA")
  notes+=("Audit baseline $CUR_INIT is no longer in this branch's history (rebase or squash?); it moves to $NEW_INIT.")
fi
if [ -n "$SEALED_INIT" ] && [ "$SEALED_INIT" != "$CUR_INIT" ]; then
  notes+=("WARNING: the audit baseline .guardrails/gate2-init.sha was edited since the last seal ($SEALED_INIT -> ${CUR_INIT:-deleted}). Approving moves where delivery checks start looking.")
fi

pending=$(git -c core.quotePath=false status --porcelain --untracked-files=all -- "${WATCHED[@]}" "${NOT_WATCHED[@]}")
committed=""
if ancestor "$OLD_GATE2"; then
  committed=$(
    git -c core.quotePath=false diff --no-renames --name-only "$OLD_GATE2" HEAD -- "${WATCHED[@]}" "${NOT_WATCHED[@]}" \
      ':(exclude)package.json' ':(exclude)pyproject.toml'
    field_tamper "$OLD_GATE2"
  )
  if [ -z "$committed" ] && [ -z "$pending" ] && [ "${#notes[@]}" -eq 0 ] && [ "$NEW_INIT" = "$CUR_INIT" ] &&
    manifest_ok && [ -z "$(manifest_fields_missing)" ]; then
    echo "[reseal] Already sealed; nothing changed since the last seal."
    exit 0
  fi
elif [ -n "$OLD_GATE2" ]; then
  notes+=("The last seal $OLD_GATE2 is no longer in this branch's history; every guardrail file is re-baselined.")
else
  echo "[reseal] First seal: the current guardrail and linter config become the trusted baseline."
fi
[ "${#notes[@]}" -eq 0 ] || printf '[reseal] %s\n' "${notes[@]}"
[ -z "$committed" ] || printf '[reseal] Committed since the last seal:\n%s\n' "$(printf '%s\n' "$committed" | indent)"
[ -z "$pending" ] || printf '[reseal] Not yet committed (will be committed with the seal):\n%s\n' "$(printf '%s\n' "$pending" | indent)"
[ "$NEW_INIT" = "$CUR_INIT" ] || [ -z "$CUR_INIT" ] || echo "[reseal] Audit baseline: $CUR_INIT -> $NEW_INIT"
git symbolic-ref -q HEAD >/dev/null || echo "[reseal] Note: HEAD is detached; the seal commits will not be on any branch."

if [ "$DRY_RUN" = true ]; then
  echo "[dry-run] Nothing written. Running without --dry-run commits the changes above and seals them (2 commits at most)."
  exit 0
fi

BACKUP=$(mktemp -d)
trap 'rm -rf "$BACKUP"' EXIT
for f in "${SEAL_FILES[@]}"; do [ -f "$f" ] && cp -p "$f" "$BACKUP/${f##*/}"; done
restore() {
  local f
  git reset -q -- "$@" "${SEAL_FILES[@]}" 2>/dev/null || true
  for f in "${SEAL_FILES[@]}"; do
    if [ -f "$BACKUP/${f##*/}" ]; then cp -p "$BACKUP/${f##*/}" "$f"; else rm -f "$f"; fi
  done
}

if [ -n "$pending" ]; then
  changed=()
  while IFS= read -r -d '' f; do
    if [ -e "$f" ] || git ls-files --error-unmatch -- "$f" >/dev/null 2>&1; then changed+=("$f"); fi
  done < <(
    git -c core.quotePath=false diff --name-only -z HEAD -- "${WATCHED[@]}" "${NOT_WATCHED[@]}"
    git -c core.quotePath=false ls-files -o --exclude-standard -z -- "${WATCHED[@]}" "${NOT_WATCHED[@]}"
  )
  [ "${#changed[@]}" -eq 0 ] || git add -A -- "${changed[@]}"
  printf '%s\n' "$NEW_INIT" >.guardrails/gate2-init.sha
  write_manifest
  git add -- .guardrails/manifest.sha256 .guardrails/gate2-init.sha
  if ! git commit -q -m "Update guardrails (human-approved reseal)"; then
    restore ${changed[@]+"${changed[@]}"}
    echo "[reseal] The commit gate rejected the guardrail change; nothing was sealed and the seal files are restored. Your edits are still in the working tree. Fix the reported issue and rerun." >&2
    exit 1
  fi
fi

printf '%s\n' "$NEW_INIT" >.guardrails/gate2-init.sha
git rev-parse HEAD >.guardrails/gate2.sha
write_manifest
git add -- "${SEAL_FILES[@]}"
if ! git commit -q -m "Reseal guardrails"; then
  restore
  echo "[reseal] The seal commit was rejected (see above); the seal files are restored." >&2
  exit 1
fi
echo "[reseal] Sealed at $(tr -d '[:space:]' <.guardrails/gate2.sha); seal committed as $(git rev-parse --short HEAD)."

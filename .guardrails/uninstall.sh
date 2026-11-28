#!/usr/bin/env bash
set -euo pipefail

ROOT=$(git rev-parse --show-toplevel) || exit 1
cd "$ROOT"
DRY_RUN=false
FORCE=false
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=true ;;
    --force) FORCE=true ;;
    *)
      echo "Usage: .guardrails/uninstall.sh [--dry-run] [--force]" >&2
      exit 2
      ;;
  esac
done

if [ ! -d .guardrails ] || [ -L .guardrails ]; then
  echo "[uninstall] No .guardrails/ directory in $ROOT; nothing to remove." >&2
  exit 1
fi

hooks=$(git config --local --get core.hooksPath || true)
unset_hooks=false
case "${hooks%/}" in
  .guardrails | ./.guardrails) unset_hooks=true ;;
esac

callers=$(grep -rlsF 'commit-gate.sh' .husky .pre-commit-config.yaml lefthook.yml .lefthook.yml \
  "$(git rev-parse --git-common-dir)/hooks" 2>/dev/null | grep -v '^\.guardrails/' || true)
unsaved=$(git -c core.quotePath=false status --porcelain --ignored -- .guardrails)

if [ -n "$unsaved" ]; then
  echo "[uninstall] .guardrails/ has uncommitted or untracked files that Git cannot restore after deletion:"
  printf '%s\n' "$unsaved" | sed 's/^/  /'
  if [ "$FORCE" = false ] && [ "$DRY_RUN" = false ]; then
    echo "[uninstall] Commit or copy them first, or rerun with --force to delete them anyway." >&2
    exit 1
  fi
fi

if [ "$DRY_RUN" = true ]; then
  echo "[dry-run] would delete .guardrails/"
  [ "$unset_hooks" = false ] || echo "[dry-run] would unset core.hooksPath (.guardrails)"
else
  rm -rf .guardrails
  [ "$unset_hooks" = false ] || git config --local --unset core.hooksPath
  echo "[uninstall] Deleted .guardrails/."
  [ "$unset_hooks" = false ] || echo "[uninstall] Unset core.hooksPath; Git uses its default hooks again."
fi
if [ "$unset_hooks" = false ] && [ -n "$hooks" ]; then
  echo "[uninstall] core.hooksPath stays at '$hooks' because another hook manager owns it."
fi
if [ -n "$callers" ]; then
  echo "[uninstall] These hook files still call commit-gate.sh; remove that call yourself:"
  printf '%s\n' "$callers" | sed 's/^/  /'
fi
echo "[uninstall] Kept for you to decide: .gitleaks.toml, linter configs, docs/spec/, and the artifacts/ line in .gitignore."
echo "[uninstall] Nothing was committed. Review with: git status"
[ "$DRY_RUN" = true ] || echo "[uninstall] To undo: git restore .guardrails && git config core.hooksPath .guardrails"

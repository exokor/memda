#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "$APP_DIR/.." && pwd)"
BRANCH="${CTM_PENDING_DEPLOY_BRANCH:-main}"

if [[ -n "${CTM_VERSION_JSON_FILE:-}" ]]; then
  VERSION_JSON="$(cat "$CTM_VERSION_JSON_FILE")"
else
  PORT="${CTM_PORT:-${DEV_CTM_PORT:-3456}}"
  BASE_URL="${CTM_BASE_URL:-http://127.0.0.1:${PORT}}"
  VERSION_JSON="$(curl -fsS "${BASE_URL}/api/diagnostics/version")"
fi

RUNNING_COMMIT="$(node -e 'const j=JSON.parse(process.argv[1]); process.stdout.write(String(j.commit || ""));' "$VERSION_JSON")"
RUNNING_SHORT="$(node -e 'const j=JSON.parse(process.argv[1]); process.stdout.write(String(j.shortCommit || j.commit || "").slice(0,12));' "$VERSION_JSON")"
RUNNING_DIRTY="$(node -e 'const j=JSON.parse(process.argv[1]); process.stdout.write(j.dirty === null ? "unknown" : String(!!j.dirty));' "$VERSION_JSON")"
BOOTED_AT="$(node -e 'const j=JSON.parse(process.argv[1]); process.stdout.write(String(j.bootedAtIso || ""));' "$VERSION_JSON")"

if [[ -z "$RUNNING_COMMIT" ]]; then
  echo "Could not read running commit from /api/diagnostics/version" >&2
  exit 1
fi

echo "Running CTM: ${RUNNING_SHORT} branch=$(node -e 'const j=JSON.parse(process.argv[1]); process.stdout.write(String(j.branch || ""));' "$VERSION_JSON") dirty=${RUNNING_DIRTY} booted=${BOOTED_AT}"
echo "Pending commits on ${BRANCH} not in running process:"

if ! git -C "$REPO_ROOT" rev-parse --verify "${BRANCH}^{commit}" >/dev/null 2>&1; then
  echo "Branch not found: ${BRANCH}" >&2
  exit 1
fi
if ! git -C "$REPO_ROOT" rev-parse --verify "${RUNNING_COMMIT}^{commit}" >/dev/null 2>&1; then
  echo "Running commit is not present in this checkout: ${RUNNING_COMMIT}" >&2
  exit 1
fi

DELTA="$(git -C "$REPO_ROOT" log --oneline "${RUNNING_COMMIT}..${BRANCH}")"
if [[ -z "$DELTA" ]]; then
  echo "  none"
else
  echo "$DELTA"
fi

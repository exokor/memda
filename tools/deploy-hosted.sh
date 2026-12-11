#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOST=""
REMOTE_RELEASE_ROOT="${CTM_REMOTE_RELEASE_ROOT:-~/.memda/releases}"
RELEASE_ID="${CTM_RELEASE_ID:-$(date -u +%Y%m%dT%H%M%SZ)}"
DRY_RUN=0
RSYNC_ARGS=(--archive --delete --exclude .git --exclude node_modules --exclude packages/ctm/node_modules)
BUILD_SHA="${CTM_BUILD_SHA:-$(git -C "$ROOT" rev-parse --short=12 HEAD 2>/dev/null || true)}"
BUILD_AT="${CTM_BUILD_AT:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}"

usage() {
  cat <<'EOF'
Usage: tools/deploy-hosted.sh HOST [--release-id ID] [--remote-release-root PATH] [--dry-run]

Copies the current checkout to HOST:~/.memda/releases/ID and runs
tools/ctm-update apply --release on the host. This is a simple SSH/rsync deploy
path for hosted-primary machines; it intentionally leaves health and rollback
control to ctm-update/systemd on the host.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --release-id) RELEASE_ID="${2:-}"; shift 2 ;;
    --remote-release-root) REMOTE_RELEASE_ROOT="${2:-}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    --*) echo "Unknown argument: $1" >&2; usage; exit 2 ;;
    *) HOST="$1"; shift ;;
  esac
done

if [[ -z "$HOST" ]]; then
  echo "HOST is required" >&2
  usage
  exit 2
fi

if [[ ! "$RELEASE_ID" =~ ^[A-Za-z0-9._:-]+$ ]]; then
  echo "Invalid release id: use only letters, numbers, dot, underscore, colon, and dash" >&2
  exit 2
fi
if [[ ! "$REMOTE_RELEASE_ROOT" =~ ^[A-Za-z0-9._:~/+-]+$ ]]; then
  echo "Invalid remote release root: unsafe shell characters are not allowed" >&2
  exit 2
fi
for value in "$BUILD_SHA" "$BUILD_AT"; do
  if [[ ! "$value" =~ ^[A-Za-z0-9._:+-]*$ ]]; then
    echo "Invalid build metadata value: unsafe shell characters are not allowed" >&2
    exit 2
  fi
done

REMOTE_RELEASE="$REMOTE_RELEASE_ROOT/$RELEASE_ID"

if [[ "$DRY_RUN" == "1" ]]; then
  echo "dry-run: ssh $HOST mkdir -p $REMOTE_RELEASE"
  printf 'dry-run: rsync'
  printf ' %q' "${RSYNC_ARGS[@]}"
  printf ' %q' "$ROOT/" "$HOST:$REMOTE_RELEASE/"
  printf '\n'
  echo "dry-run: ssh $HOST CTM_BUILD_SHA=$BUILD_SHA CTM_BUILD_AT=$BUILD_AT CTM_RELEASE_ID=$RELEASE_ID $REMOTE_RELEASE/tools/ctm-update apply --release $REMOTE_RELEASE"
  exit 0
fi

ssh "$HOST" "mkdir -p $REMOTE_RELEASE"
rsync "${RSYNC_ARGS[@]}" "$ROOT/" "$HOST:$REMOTE_RELEASE/"
ssh "$HOST" "CTM_BUILD_SHA='$BUILD_SHA' CTM_BUILD_AT='$BUILD_AT' CTM_RELEASE_ID='$RELEASE_ID' $REMOTE_RELEASE/tools/ctm-update apply --release $REMOTE_RELEASE"

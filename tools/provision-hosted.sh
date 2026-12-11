#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CHECK_ONLY=0
DRY_RUN=0
REPO=""
BUNDLE=""

usage() {
  cat <<'EOF'
Usage: tools/provision-hosted.sh [--check] [--dry-run] [--repo URL | --bundle PATH]

Idempotently prepares a Linux user account for a CTM + Memda hosted primary.
By default it renders and installs user-systemd templates under ~/.memda.
Use --check or --dry-run for non-mutating validation.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --check) CHECK_ONLY=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --repo) REPO="${2:-}"; shift 2 ;;
    --bundle) BUNDLE="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage; exit 2 ;;
  esac
done

need() {
  if command -v "$1" >/dev/null 2>&1; then
    printf 'ok   %s\n' "$1"
  else
    printf 'miss %s\n' "$1"
    return 1
  fi
}

NODE_VERSION="$(tr -d '[:space:]' < "$ROOT/.node-version")"
printf 'CTM hosted-primary preflight\n'
printf 'root: %s\n' "$ROOT"
printf 'node: %s\n' "$NODE_VERSION"
printf 'os: %s %s\n' "$(uname -s)" "$(uname -m)"

missing=0
for cmd in git npm systemctl loginctl systemd-notify; do
  need "$cmd" || missing=1
done

if [[ -n "$REPO" && -n "$BUNDLE" ]]; then
  echo "--repo and --bundle are mutually exclusive" >&2
  exit 2
fi

if [[ "$CHECK_ONLY" == "1" ]]; then
  exit "$missing"
fi
if [[ "$DRY_RUN" == "1" ]]; then
  MEMDA_HOME="${MEMDA_HOME:-$HOME/.memda}"
  RELEASE_ROOT="${CTM_RELEASE_ROOT:-$MEMDA_HOME/releases}"
  HOSTED_ENV="${CTM_HOSTED_ENV_PATH:-$MEMDA_HOME/hosted.env}"
  USER_UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
  SERVICE_NAME="${CTM_SERVICE_NAME:-ctm.service}"
  if [[ -n "$REPO" || -n "$BUNDLE" ]]; then
    echo "dry-run: would clone ${REPO:-$BUNDLE} into $RELEASE_ROOT/bootstrap"
  fi
  echo "dry-run: would create $MEMDA_HOME/{data,live-data,releases}"
  echo "dry-run: would render $HOSTED_ENV"
  echo "dry-run: would render $USER_UNIT_DIR/$SERVICE_NAME"
  echo "dry-run: would enable ${CTM_DEADMAN_TIMER_NAME:-ctm-deadman.timer}"
  node "$ROOT/tools/render-deployment-plan.js" --pretty
  exit 0
fi
if [[ "$missing" != "0" ]]; then
  echo "Missing required commands; rerun after installing the preflight dependencies." >&2
  exit 1
fi

if [[ "$(uname -s)" != "Linux" && "$DRY_RUN" != "1" ]]; then
  echo "Refusing real provision on non-Linux host. Use --dry-run to render templates." >&2
  exit 1
fi

MEMDA_HOME="${MEMDA_HOME:-$HOME/.memda}"
RELEASE_ROOT="${CTM_RELEASE_ROOT:-$MEMDA_HOME/releases}"
CURRENT_RELEASE="$RELEASE_ROOT/current"
HOSTED_ENV="${CTM_HOSTED_ENV_PATH:-$MEMDA_HOME/hosted.env}"
USER_UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
SERVICE_NAME="${CTM_SERVICE_NAME:-ctm.service}"

if [[ -n "$REPO" || -n "$BUNDLE" ]]; then
  SOURCE="${REPO:-$BUNDLE}"
  BOOTSTRAP_RELEASE="$RELEASE_ROOT/bootstrap"
  mkdir -p "$RELEASE_ROOT"
  if [[ -d "$BOOTSTRAP_RELEASE/.git" ]]; then
    git -C "$BOOTSTRAP_RELEASE" fetch --all --tags
  else
    git clone "$SOURCE" "$BOOTSTRAP_RELEASE"
  fi
  if [[ "$ROOT" != "$BOOTSTRAP_RELEASE" ]]; then
    exec "$BOOTSTRAP_RELEASE/tools/provision-hosted.sh"
  fi
fi

mkdir -p "$MEMDA_HOME/data" "$MEMDA_HOME/live-data" "$RELEASE_ROOT" "$USER_UNIT_DIR"

if [[ ! -e "$CURRENT_RELEASE" ]]; then
  ln -s "$ROOT" "$CURRENT_RELEASE"
fi

npm ci --prefix "$ROOT/packages/ctm"
npm rebuild --prefix "$ROOT/packages/ctm" better-sqlite3 node-pty
npm ci --prefix "$ROOT/packages/agent"

node "$ROOT/tools/render-deployment-plan.js" --file env > "$HOSTED_ENV"
chmod 600 "$HOSTED_ENV"
node "$ROOT/tools/render-deployment-plan.js" --file systemd > "$USER_UNIT_DIR/$SERVICE_NAME"
node "$ROOT/tools/render-deployment-plan.js" --file deadman > "$USER_UNIT_DIR/${CTM_DEADMAN_SERVICE_NAME:-ctm-deadman.service}"
node "$ROOT/tools/render-deployment-plan.js" --file deadman-timer > "$USER_UNIT_DIR/${CTM_DEADMAN_TIMER_NAME:-ctm-deadman.timer}"
node "$ROOT/tools/render-deployment-plan.js" --file launch > "$ROOT/tools/ctm-launch-hosted.sh"
chmod +x "$ROOT/tools/ctm-launch-hosted.sh"
chmod +x "$ROOT/tools/open-url-headless.sh" "$ROOT/tools/ctm-doctor" "$ROOT/tools/ctm-update" "$ROOT/tools/ctm-tunnel.sh" "$ROOT/tools/deploy-hosted.sh" "$ROOT/tools/ctm-deadman-check" "$ROOT/tools/write-build-info.js"
node "$ROOT/tools/write-build-info.js" "$ROOT" >/dev/null || true

loginctl enable-linger "$USER"
systemctl --user daemon-reload
systemctl --user enable --now "$SERVICE_NAME"
systemctl --user enable --now "${CTM_DEADMAN_TIMER_NAME:-ctm-deadman.timer}"

echo "Hosted primary provisioned."
echo "Recommended exposure:"
node "$ROOT/tools/render-deployment-plan.js" --file tailscale

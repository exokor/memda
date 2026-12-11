#!/bin/bash
# Opt into the CTM + Memda Node version pin.
#
# Writes <repo-root>/.node-version (and .nvmrc) so nvm/fnm and the launchers prefer
# ONE Node — eliminating the better-sqlite3 ABI ping-pong that happens on machines
# with more than one Node (e.g. system + Homebrew, or nvm/fnm switching). Pins to
# the CURRENTLY-RUNNING node by default, which is by definition the version your
# install already works under. The pin is a preference, not a requirement: any Node
# at or above `engines.node` in package.json is accepted by the boot guard.
#
# This is OPTIONAL and OFF by default for npx/create-memda installs: a
# single-Node machine never hits the ABI flip, so most users never need it.
#
# Usage:
#   bash tools/pin-node.sh            # pin to the current `node` version
#   bash tools/pin-node.sh 22.12.0    # pin to an explicit version
#   bash tools/pin-node.sh --unpin    # remove the pin (back to permissive)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [[ ! -d "$ROOT/packages/agent" || ! -d "$ROOT/packages/ctm" ]]; then
  echo "[pin-node] $ROOT does not look like a CTM + Memda checkout (missing packages/agent/ or packages/ctm/)." >&2
  exit 1
fi

if [[ "${1:-}" == "--unpin" ]]; then
  rm -f "$ROOT/.node-version" "$ROOT/.nvmrc"
  echo "[pin-node] Removed .node-version / .nvmrc — Node version is now unpinned (any Node >= engines.node is accepted)."
  exit 0
fi

VERSION="${1:-}"
if [[ -z "$VERSION" ]]; then
  if ! command -v node >/dev/null 2>&1; then
    echo "[pin-node] No node on PATH and no version given. Pass one: bash tools/pin-node.sh 22.12.0" >&2
    exit 1
  fi
  VERSION="$(node --version | tr -d 'v[:space:]')"
fi

# Sanity: a bare semver-ish string.
if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]]; then
  echo "[pin-node] '$VERSION' is not a valid Node version (expected e.g. 22.12.0)." >&2
  exit 1
fi

printf '%s\n' "$VERSION" > "$ROOT/.node-version"
printf '%s\n' "$VERSION" > "$ROOT/.nvmrc"
echo "[pin-node] Pinned CTM + Memda to Node v$VERSION (.node-version + .nvmrc at $ROOT)."
echo "[pin-node] nvm/fnm now select this version and tools/node-bin.sh prefers it for the launchers;"
echo "[pin-node] the boot guard itself only requires Node >= engines.node (package.json)."
echo "[pin-node] Undo with: bash tools/pin-node.sh --unpin"

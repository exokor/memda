#!/bin/bash
# Resolve the Node runtime THIS application root runs on and print its ABSOLUTE
# path on stdout -- or, with `--role`, print the root's own runtime role as one
# line of DATA (`source` / `public`). Exits non-zero (diagnostic on stderr) when
# the runtime cannot be established.
#
# The decision is made in TWO steps, in this order.
#
#   1. THIS script's own FIXED physical root (`pwd -P` of its own directory's
#      parent) is determined FIRST, and its OWN declared `memdaRuntime` role is
#      read through tools/managed-node-bin.js. A PUBLIC root is a shipped payload
#      qualified for ONE runtime tuple: the helper proves that tuple and prints
#      the raw runtime it proved. No pin, no ancestor pin, no branded/notarized
#      candidate, no version label and no PATH node is ever promoted to "the
#      service runtime" for a PUBLIC root.
#   2. Only a SOURCE root reaches the historical pinned resolver below: the pin
#      in <repo-root>/.node-version (single source of truth), resolved through a
#      fixed candidate ladder that deliberately IGNORES ambient PATH so a
#      Homebrew upgrade that repoints /opt/homebrew/bin/node, or a v26-first
#      shell, can never select the wrong ABI for the shared native modules
#      (better-sqlite3, sqlite-vec, tree-sitter).
#
# Node is used ONLY as a metadata BOOTSTRAP for step 1: the FIRST node found on
# PATH (then MEMDA_NOTARIZED_NODE, our own managed nodes, and the versioned
# public runtime cache) is asked to run the fixed helper. Those candidates carry
# NO runtime permission -- they cannot answer for the application root, only the
# root's own proved tuple can -- and the bootstrap child is launched with
# NODE_OPTIONS / NODE_PATH and the inherited npm entry points cleared, so an
# ambient preload or a foreign npm_execpath cannot steer the role read.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd -P)"
HELPER="$ROOT/tools/managed-node-bin.js"

WANT_ROLE=0
for arg in "$@"; do
  case "$arg" in
    --role) WANT_ROLE=1 ;;
    *)
      echo "[node-bin] unsupported argument: $arg (usage: node-bin.sh [--role])" >&2
      exit 78
      ;;
  esac
done

# The metadata-bootstrap candidates, in order. Every one of them is only ever used to RUN the fixed
# helper; the path this script prints is the helper's answer, never a bootstrap candidate.
bootstrap_candidates() {
  if command -v node >/dev/null 2>&1; then command -v node; fi
  if [ -n "${MEMDA_NOTARIZED_NODE:-}" ]; then printf '%s\n' "$MEMDA_NOTARIZED_NODE"; fi
  printf '%s\n' "$HOME/.memda/notarized-node/bin/node"
  printf '%s\n' "$HOME/.memda/notarized-app/Memda.app/Contents/Resources/node"
  printf '%s\n' "$HOME/.memda/bundles/Coding Task Manager.app/Contents/MacOS/Coding Task Manager"
  local cache_node
  for cache_node in "$HOME"/.memda/runtimes/*/*/runtime/bin/node; do
    if [ -e "$cache_node" ]; then printf '%s\n' "$cache_node"; fi
  done
  # Linux boxes install Node via nvm/fnm, so with a non-interactive ssh session
  # that never sources the manager there is no `node` on PATH and none of the macOS Memda paths
  # above exist. Any version found here only RUNS the fixed helper; the pin is still enforced by the
  # candidate ladder below, so a version-globbed bootstrap can never select a mismatched ABI.
  local manager_node
  for manager_node in \
    "$HOME"/.nvm/versions/node/*/bin/node \
    "$HOME"/.local/share/fnm/node-versions/*/installation/bin/node \
    "$HOME"/.fnm/node-versions/*/installation/bin/node; do
    if [ -e "$manager_node" ]; then printf '%s\n' "$manager_node"; fi
  done
  return 0
}

# Run the fixed helper under ONE bootstrap candidate, with the ambient execution/module injection
# points and the inherited npm entry points removed. stderr is dropped: the helper's refusals are
# labels, and a failed candidate is simply skipped in favour of the next one.
run_bootstrap() {
  local bootstrap="$1"
  shift
  env -u NODE_OPTIONS -u NODE_PATH -u npm_execpath -u npm_node_execpath \
    "$bootstrap" "$HELPER" "$@" 2>/dev/null
}

CANDIDATES="$(bootstrap_candidates)"

ROLE=""
while IFS= read -r candidate; do
  [ -n "$candidate" ] || continue
  [ -x "$candidate" ] || continue
  output="$(run_bootstrap "$candidate" --role || true)"
  case "$output" in
    source|public) ROLE="$output"; break ;;
    *) continue ;;
  esac
done <<<"$CANDIDATES"

if [ -z "$ROLE" ]; then
  {
    echo "[node-bin] cannot establish the runtime role of $ROOT."
    echo "  tools/managed-node-bin.js is the only authority for that decision and no usable Node"
    echo "  metadata bootstrap was found to run it under. Install a Node runtime on PATH, or"
    echo "  set MEMDA_NOTARIZED_NODE, then retry. Looked for a bootstrap in:"
    printf '    %s\n' "$CANDIDATES"
  } >&2
  exit 78
fi

# `--role` is a READ-ONLY routing interface for tools/ctm-launch.sh: it reports the root's own role and
# stops. It deliberately performs no pin walk, no resolution and no runtime-side effect.
if [ "$WANT_ROLE" = "1" ]; then
  printf '%s\n' "$ROLE"
  exit 0
fi

# ── PUBLIC: a shipped managed payload. The helper proves THIS root's own tuple and prints the raw
# runtime it proved; nothing here may substitute a candidate, a branded 25 runtime or a PATH node.
if [ "$ROLE" = "public" ]; then
  RESOLVED=""
  while IFS= read -r candidate; do
    [ -n "$candidate" ] || continue
    [ -x "$candidate" ] || continue
    output="$(run_bootstrap "$candidate" || true)"
    case "$output" in
      /*)
        if [ -x "$output" ]; then RESOLVED="$output"; break; fi
        ;;
    esac
  done <<<"$CANDIDATES"
  if [ -z "$RESOLVED" ]; then
    {
      echo "[node-bin] $ROOT is a PUBLIC managed payload whose qualified runtime could not be"
      echo "  proved from its own retained receipt and policy. Reinstall or repair the managed"
      echo "  installation (create-memda) and retry; no PATH/branded/candidate fallback is used"
      echo "  for a managed root."
    } >&2
    exit 78
  fi
  printf '%s\n' "$RESOLVED"
  exit 0
fi

# ── SOURCE: the historical pinned resolver, unchanged (source checkouts). ─────────────────────────
# The application root is found by what the tree IS, never by what its directories are called: the
# root `package.json` carrying the runtime marker `packages/shared/repo-root.js` resolves by (its MARKER_KEY --
# a branded tree spells the same property with its own brand, and the export renames it along with
# the rest of the brand text, here as everywhere). The OSS export moves `packages/agent/` -> `packages/agent/`
# and `packages/ctm/` -> `packages/ctm/`, so a probe spelled against ONE layout's directory
# names matches no tree in the other -- which is how the export's gate came to run a PATH node
# (a stray `/usr/bin/node` v18) with every `$GATE_NPM` phase dying on a missing npm-cli.js.
# The test is a shell-level grep on purpose: this script exists to FIND a node, so it cannot ask one.
find_repo_root() {
  local dir="$1"
  while [[ "$dir" != "/" ]]; do
    if [[ -f "$dir/package.json" ]] \
      && grep -q '"memdaRuntime"[[:space:]]*:[[:space:]]*{' "$dir/package.json" 2>/dev/null; then
      printf '%s\n' "$dir"
      return 0
    fi
    dir="$(dirname "$dir")"
  done
  return 1
}

PIN_ROOT="$(find_repo_root "$SCRIPT_DIR" || true)"

if [[ -z "${PIN_ROOT:-}" || ! -f "$PIN_ROOT/.node-version" ]]; then
  # No application root above this script (nothing carries the runtime marker) or the root it names
  # declares no pin at all: the documented non-source / shipped fallback -- PATH node. A tree that DOES
  # declare a pin never reaches PATH; if its pinned node cannot be found, the run fails below instead.
  if command -v node >/dev/null 2>&1; then
    command -v node
    exit 0
  fi
  echo "[node-bin] no .node-version pin found and no node on PATH" >&2
  exit 1
fi

PIN="$(tr -d 'v[:space:]' < "$PIN_ROOT/.node-version")"
if [[ -z "$PIN" ]]; then
  echo "[node-bin] empty .node-version pin at $PIN_ROOT" >&2
  exit 1
fi

candidates=(
  # Immutable, self-managed runtimes FIRST. A `brew upgrade node` (often dragged in by an
  # unrelated `brew install`) repoints or deletes the Cellar dir below, which would otherwise
  # leave this resolver unable to find the pin -> daemon won't start. These vendored nodes are
  # provisioned by tools/ensure-stable-node.js / create-memda and are not touched by Homebrew, so
  # resolution survives that churn. Every candidate is STILL gated on an exact version match with
  # the pin in the loop below, so a stale vendored node is skipped (it can never select a wrong ABI).
  "$HOME/.memda/notarized-node/bin/node"
  "$HOME/.memda/notarized-app/Memda.app/Contents/Resources/node"
  "$HOME/.memda/bundles/Coding Task Manager.app/Contents/MacOS/Coding Task Manager"
  "/opt/homebrew/Cellar/node/$PIN/bin/node"
  "/usr/local/Cellar/node/$PIN/bin/node"
  "$HOME/.fnm/node-versions/v$PIN/installation/bin/node"
  "$HOME/.local/share/fnm/node-versions/v$PIN/installation/bin/node"
  "$HOME/.nvm/versions/node/v$PIN/bin/node"
)

for c in "${candidates[@]}"; do
  if [[ -x "$c" ]]; then
    got="$("$c" --version 2>/dev/null | tr -d 'v[:space:]')"
    if [[ "$got" == "$PIN" ]]; then
      printf '%s\n' "$c"
      exit 0
    fi
  fi
done

# Last resort: the ambient `node` IF it already equals the pin. Covers system
# installs (nodejs.org pkg, distro packages) where node lives outside Cellar/
# fnm/nvm. We still gate on an exact version match, so this never selects a
# mismatched ABI — it just avoids a false "not found" for non-manager installs.
if command -v node >/dev/null 2>&1; then
  got="$(node --version 2>/dev/null | tr -d 'v[:space:]')"
  if [[ "$got" == "$PIN" ]]; then
    command -v node
    exit 0
  fi
fi

{
  echo "[node-bin] Pinned Node v$PIN not found. CTM + Memda require it so the"
  echo "  shared native modules (better-sqlite3, sqlite-vec, tree-sitter) keep a"
  echo "  stable ABI. Install it, e.g.:"
  echo "    brew install node@${PIN%%.*}     # or: fnm install $PIN / nvm install $PIN"
  echo "  $PIN_ROOT/.node-version pins v$PIN, and no node on PATH is accepted as a substitute."
  echo "  Looked in:"
  printf '    %s\n' "${candidates[@]}"
} >&2
exit 1

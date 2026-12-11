#!/bin/bash
# The ONLY sanctioned way to regenerate a checked-in golden
# file. Refuses to run if the golden is already dirty (so a regen never silently
# absorbs an unrelated in-progress edit), runs the target's regen command from the
# explicit TARGETS map below, then stages exactly the regenerated file(s) and prints
# the diff stat for the human/agent to review before committing.
#
#   bash tools/regen-golden.sh <target>
#   bash tools/regen-golden.sh --changed [--paths a,b,c] [--paths-file <file>] [--base <ref>]
#
# Known targets: route-golden, ws-golden, ws-client-live-golden,
# ws-client-wake-golden, model-identity, oversight-metrics (survey performed via
# `git grep -l "update-snapshots\|regenerate\|golden" packages/ctm/bin
#  packages/ctm/scripts memda`; extend the case statements below in lockstep
# whenever another checked-in golden gains a dedicated generator).
#
# `--changed` is the BATCH-TREE form. The program batch
# integrator (packages/ctm/lib/program/batch-integrate.js) runs the repository's
# `program.regenerate` list ONCE on the combined tree, where every member's change is uncommitted by
# construction (it integrates the members, then collapses them into one diff with
# `git reset --mixed <base>`). So:
#   * only the targets whose SOURCE SCOPE intersects the changed-path list are regenerated; the scope
#     map below mirrors tools/check-isolated-commit.js#GOLDEN_SOURCE_SCOPES, per that file's own
#     "extend this list in lockstep with that script's case statements" note;
#   * a golden that was ALREADY dirty is regenerated anyway and reported as `dirty-before=yes`.
#     Refusing would fail every batch that legitimately carried its own regenerated golden (the
#     refusal stays in force for the single-target form, which is the interactive one);
#   * the changed-path list defaults to `git diff --name-only <base>` PLUS untracked files
#     (`git ls-files --others --exclude-standard`): after the integrator's `reset --mixed` a newly
#     added source file is untracked, and `git diff` alone cannot see it;
#   * a target whose scope did not change is SKIPPED (its generator is never spawned), so the batch
#     pays only for the goldens its own diff can have invalidated.
# Positional targets beyond the first are ignored, exactly as they always were: the one caller that
# passes two at once (tools/split-file/ledgers.js L-12) depends on the historical single-target form.
#
# `oversight-metrics` is
# the first target whose generator is a MODE of a script rather than a whole script: the census gate
# (packages/ctm/bin/program-oversight-gate.js) checks the corpus by default and only rewrites
# its ratchet under `--write-golden`. `target_args` below supplies that flag (empty for every
# pre-existing target, so their invocations are byte-identical to before), which keeps ONE script —
# and therefore one definition of the thresholds and of the corpus — behind both the lint step and the
# regen.

set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="$HOME/.memda/notarized-node/bin:$PATH"

TARGET=""
MODE="direct"
PATHS_CSV=""
PATHS_FILE=""
BASE=""
KNOWN_TARGETS="route-golden ws-golden ws-client-live-golden ws-client-wake-golden model-identity oversight-metrics"

while [ $# -gt 0 ]; do
  case "$1" in
    --changed) MODE="changed" ;;
    --paths) PATHS_CSV="${2:-}"; shift ;;
    --paths-file) PATHS_FILE="${2:-}"; shift ;;
    --base) BASE="${2:-}"; shift ;;
    *) [ -z "$TARGET" ] && TARGET="$1" ;;
  esac
  shift
done

target_cmd() {
  case "$1" in
    route-golden) echo "$ROOT/tools/generate-route-golden.js" ;;
    ws-golden) echo "$ROOT/tools/generate-ws-golden.js" ;;
    ws-client-live-golden) echo "$ROOT/packages/ctm/bin/generate-ws-client-live-golden.js" ;;
    ws-client-wake-golden) echo "$ROOT/packages/ctm/bin/generate-ws-client-wake-golden.js" ;;
    model-identity) echo "$ROOT/tools/generate-model-identity-golden.js" ;;
    oversight-metrics) echo "$ROOT/packages/ctm/bin/program-oversight-gate.js" ;;
    *) echo "" ;;
  esac
}

# Extra argv for a target whose generator is a MODE of its script (see the header). One line per such
# target; empty for every target whose script IS the generator.
target_args() {
  case "$1" in
    oversight-metrics) echo "--write-golden" ;;
    *) echo "" ;;
  esac
}

target_file() {
  case "$1" in
    route-golden) echo "packages/ctm/lint/route-golden.json" ;;
    ws-golden) echo "packages/ctm/lint/ws-golden.json" ;;
    ws-client-live-golden) echo "packages/ctm/lint/ws-client-live-golden.json" ;;
    ws-client-wake-golden) echo "packages/ctm/lint/ws-client-wake-golden.json" ;;
    model-identity) echo "packages/agent/data/model-identity.golden.json" ;;
    oversight-metrics) echo "packages/ctm/lint/oversight-metrics.json" ;;
    *) echo "" ;;
  esac
}

# The source a target's golden PROJECTS. Mirrors tools/check-isolated-commit.js#GOLDEN_SOURCE_SCOPES
# (a trailing slash means "directory prefix"); model-identity is additionally fed by
# packages/agent/llm/model-id-grammar.js and packages/agent/llm/model-makers.js, which tools/generate-model-identity-golden.js
# requires directly.
target_scope() {
  case "$1" in
    route-golden) echo "packages/ctm/server.js packages/ctm/lib/api/ packages/ctm/lib/api-router.js" ;;
    ws-golden) echo "packages/ctm/server.js packages/ctm/lib/ws/ packages/ctm/lib/ws-router.js" ;;
    ws-client-live-golden) echo "packages/ctm/public/" ;;
    ws-client-wake-golden) echo "packages/ctm/public/" ;;
    model-identity) echo "packages/agent/llm/model-id-grammar.js packages/agent/llm/model-makers.js" ;;
    oversight-metrics) echo "packages/ctm/bin/program-oversight-census.js packages/ctm/bin/program-oversight-gate.js packages/ctm/bin/program-oversight-fixture.js" ;;
    *) echo "" ;;
  esac
}

path_in_scope() {
  local file="$1" target="$2" scope
  for scope in $(target_scope "$target"); do
    case "$scope" in
      */) case "$file" in "$scope"*) return 0 ;; esac ;;
      *) [ "$file" = "$scope" ] && return 0 ;;
    esac
  done
  return 1
}

# Run ONE target. $2="1" is the batch form: an already-dirty golden is reported, not refused.
regen_one() {
  local target="$1" batch="${2:-0}"
  local gen_script golden_file dirty=no before after extra
  local -a gen_argv
  gen_script="$(target_cmd "$target")"
  gen_argv=(node "$gen_script")
  extra="$(target_args "$target")"
  [ -n "$extra" ] && gen_argv+=($extra)
  golden_file="$(target_file "$target")"
  if ! git diff --quiet -- "$golden_file" || ! git diff --cached --quiet -- "$golden_file"; then
    dirty="yes"
  fi
  if [ "$dirty" = "yes" ] && [ "$batch" != "1" ]; then
    echo "[regen-golden] refusing: $golden_file already has uncommitted changes -- commit or discard them first" >&2
    git status --short -- "$golden_file" >&2
    return 1
  fi
  before="$(git hash-object -- "$golden_file" 2>/dev/null || echo none)"
  echo "[regen-golden] target=$target: ${gen_argv[*]}"
  if ! "${gen_argv[@]}"; then
    echo "[regen-golden] regen command failed for target=$target" >&2
    return 1
  fi
  git add -- "$golden_file"
  after="$(git hash-object -- "$golden_file" 2>/dev/null || echo none)"
  echo ""
  echo "[regen-golden] staged diff for $golden_file:"
  git diff --cached --stat -- "$golden_file"
  if [ "$batch" = "1" ]; then
    echo "[regen-golden] --changed: target=$target dirty-before=$dirty content-changed=$([ "$before" = "$after" ] && echo no || echo yes)"
  fi
  return 0
}

cd "$ROOT" || exit 1

if [ "$MODE" = "changed" ]; then
  # The changed-path list: explicit csv, explicit file, else the tree's own diff against base (HEAD
  # by default) unioned with untracked files.
  CHANGED="$( {
    if [ -n "$PATHS_CSV" ]; then
      printf '%s\n' "$PATHS_CSV" | tr ',' '\n'
    elif [ -n "$PATHS_FILE" ]; then
      cat "$PATHS_FILE"
    else
      git diff --name-only ${BASE:+"$BASE"} 2>/dev/null || true
      git ls-files --others --exclude-standard 2>/dev/null || true
    fi
  } | sed 's/[[:space:]]*$//' | grep -v '^$' || true )"
  CHANGED_COUNT="$(printf '%s\n' "$CHANGED" | grep -c . || true)"

  STATUS=0
  MATCHED=0
  for target in $KNOWN_TARGETS; do
    HIT=no
    while IFS= read -r file; do
      [ -z "$file" ] && continue
      if path_in_scope "$file" "$target"; then HIT=yes; break; fi
    done <<< "$CHANGED"
    if [ "$HIT" = "no" ]; then
      echo "[regen-golden] --changed: target=$target skipped (no changed path in its source scope)"
      continue
    fi
    MATCHED=$((MATCHED + 1))
    regen_one "$target" 1 || STATUS=1
  done
  if [ "$MATCHED" = "0" ]; then
    echo "[regen-golden] --changed: no target scope intersects $CHANGED_COUNT changed path(s) -- nothing to regenerate"
  fi
  exit "$STATUS"
fi

if [ -z "$TARGET" ] || [ -z "$(target_cmd "$TARGET")" ]; then
  echo "[regen-golden] usage: bash tools/regen-golden.sh <target>" >&2
  echo "[regen-golden]   or:  bash tools/regen-golden.sh --changed [--paths a,b] [--paths-file <file>] [--base <ref>]" >&2
  echo "[regen-golden] known targets: $KNOWN_TARGETS" >&2
  exit 1
fi

regen_one "$TARGET" 0

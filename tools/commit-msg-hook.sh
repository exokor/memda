#!/bin/bash
# commit-msg hook body: the ONLY point in the
# git flow where the commit message and the staged file set are both available at
# once, which is why this rule needs its own hook (pre-commit runs before the
# message is written; other lints only ever look at diffs). Reached only via
# tools/commit-msg-shim.sh (installed by tools/install-hooks.sh) -- safe to preview
# directly: `bash tools/commit-msg-hook.sh <path-to-a-message-file>`.
#
# git invokes commit-msg with $1 = path to a file holding the (possibly
# already-edited) commit message.

set -uo pipefail
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX GIT_OBJECT_DIRECTORY GIT_COMMON_DIR GIT_ALTERNATE_OBJECT_DIRECTORIES
# Split with SHELL PARAMETER EXPANSION, never `dirname`: the node-less-PATH
# guard below runs only AFTER this line, and on a host whose coreutils share a directory
# with `node` (Linux /usr/bin) `dirname` prints "command not found" (exit 127) first, so
# the refusal arrived buried under shell noise and the fail-closed privacy-hook tests
# (which assert the output carries no "command not found") failed. `cd`/`pwd` are bash
# builtins, so nothing here needs an external command.
HOOK_DIR="${0%/*}"; if [ "$HOOK_DIR" = "$0" ]; then HOOK_DIR="."; fi; ROOT="$(cd "$HOOK_DIR/.." && pwd)"
export PATH="$HOME/.memda/notarized-node/bin:$PATH"

# A check that cannot run is never a pass. Every step in this hook -- the privacy message scan,
# the doc-status-lint check and the split-commit trailer check -- is driven by `node`.
# Without this guard, a `node`-less PATH makes each `node ...` call print `node: command not found`
# (exit 127), and the privacy block below reads 127 as a leaked term: the hook would tell the
# author "[commit-msg] blocked: the commit message carries a policy term or a secret" for a
# clean message, i.e. it accused the wrong thing and never said what was missing. Name the real
# problem instead, once, and refuse. No environment variable, flag or file opts out (design rule).
if ! command -v node >/dev/null 2>&1; then
  echo "[commit-msg] blocked: privacy scan unavailable: no runnable 'node' on PATH -- install node (or put it on PATH) and commit again" >&2
  exit 1
fi

MSG_FILE="${1:-}"
if [ -z "$MSG_FILE" ] || [ ! -f "$MSG_FILE" ]; then
  echo "[commit-msg] no message file given -- skipping doc-status-lint check" >&2
  exit 0
fi

STAGED_FILE="$(mktemp)"
trap 'rm -f "$STAGED_FILE"' EXIT
git -C "$ROOT" diff --cached --name-only > "$STAGED_FILE"

# The message and its trailers go through the same
# engine as the staged index does -- gitleaks' own git mode is file-scoped, so the message
# half of the rule is this hook.
#
# WHICH policy the message scan runs under is a property of the TREE, decided below and nowhere
# else -- no env switch, no opt-out flag (design rule):
#   tools mode       the export routing registry exists: the command runs exactly as it always
#                    has, with no --generic-only.
#   destination mode the routing file does not exist (the OSS export ships tools/privacy/** and these
#                    hooks, and the export routing registry routes personal, so it is never exported):
#                    there a scan without --generic-only is a PolicyError (exit 2), i.e. every
#                    commit message is refused by a check that could not run. The same command
#                    therefore runs with --generic-only, the engine's GENERIC policy (structural
#                    rules + gitleaks' default ruleset + any local gitignored denylist; exit 0 when
#                    clean). --generic-only is itself REFUSED (exit 2) when routing.json IS present
#                    (guard c), so this branch can never weaken a tree that carries the tools policy.
# Exit 1 is a leak and exit 2 is unmeasured/PolicyError (no
# pinned gitleaks, an invalid routing.json); both refuse the commit, because a check that could not
# run is never a pass. The report is value-free: it names the message file, the line,
# the check and the rule/term id, never the matched text.
# A tree that does not carry the engine (a fixture that copies only this script, or an older branch)
# cannot run the check, and a check that cannot run is never a pass: the commit
# is REFUSED, exactly as an unmeasured scan is. Never "not run" and continue -- a series whose earlier
# commits carried the hooks but not yet the engine would otherwise commit with
# no privacy scan at all. The fix is to commit on a tree that carries the engine (stack the commit
# after the one that adds it); there is no env switch, flag or file that opts out (design rule).
if [ ! -f "$ROOT/tools/privacy/cli.js" ]; then
  echo "[commit-msg] blocked: privacy scan unavailable: this tree carries no tools/privacy/cli.js at $ROOT -- commit on a tree that carries the engine (stack the commit after the one that adds it)" >&2
  exit 1
else
  # The mode, decided from the tree itself (see the comment above); a plain scalar, because the
  # system bash 3.2 of macOS refuses `"${arr[@]}"` on an EMPTY array under `set -u`.
  PRIVACY_MODE_FLAG=""
  if [ -f "$ROOT/tools/export/routing.json" ]; then
    echo "[commit-msg] privacy: node tools/privacy/cli.js message --file <message>"
  else
    PRIVACY_MODE_FLAG="--generic-only"
    echo "[commit-msg] privacy: destination tree (no routing.json) -- generic mode"
    echo "[commit-msg] privacy: node tools/privacy/cli.js message --file <message> --generic-only"
  fi
  # shellcheck disable=SC2086 (PRIVACY_MODE_FLAG is deliberately a possibly-empty word list)
  node "$ROOT/tools/privacy/cli.js" message --file "$MSG_FILE" --toolsRoot "$ROOT" $PRIVACY_MODE_FLAG
  PRIVACY_RC=$?
  if [ "$PRIVACY_RC" -ne 0 ]; then
    if [ "$PRIVACY_RC" -eq 2 ]; then
      echo "[commit-msg] blocked: the privacy message scan is unmeasured (a check could not run)" >&2
    else
      echo "[commit-msg] blocked: the commit message carries a policy term, PII or a secret (checks: terms, pii, secrets)" >&2
    fi
    echo "[commit-msg] inspect the value-free report: node tools/privacy/cli.js message --file <message>" >&2
    echo "[commit-msg] fix the message, or waive the finding in an isolated commit: node tools/privacy/cli.js allow --help" >&2
    exit 1
  fi
fi

# The EXTERNAL guard. What a commit message must not carry is a policy of the machine that runs
# the hooks, not of this tree, so the guard itself lives OUTSIDE this repo and this tree names nothing
# about it. Which guard to run -- if any -- is the repo's own configuration:
#
#   git config --get memda.externalGuard      -> the guard's path (no default, no fallback)
#   git config --bool memda.leakScanRequired  -> "true" makes an unset or missing guard a REFUSAL
#
# The guard is invoked as `<guard> message "$MSG_FILE" --root "$ROOT"` (`.js` runs under node, anything
# else is executed directly) and prints its own rows to stdout, one per finding. Exit 0 is clean and
# exit 3 is "no finding, but a check did not run" (the guard names it on stderr, and the line passes
# straight through): both allow the commit. Exit 1 (a finding) prints the rows above it and exit 2
# (unmeasured) REFUSE the commit, since a check that cannot run is never a pass; any other exit
# code is treated as unmeasured and also refuses. The report is value-free: the rows name a
# locator, a check and a rule, never the matched text. An unset configuration, or one naming a file
# that is not there, runs no guard: one line on stderr and the commit proceeds, which is what an
# exported tree, carrying no such configuration, always sees -- UNLESS the repo sets
# memda.leakScanRequired=true, in which case "no guard ran" is itself the refusal (see below).
#
# memda.leakScanRequired=true turns the two NOT RUN cases into a refusal (the message-scan
# analogue of the pre-commit hook's rule, so a policy machine cannot let an ungated commit message
# through). An exported tree carries no git config, so unset (or false) keeps the old behaviour
# exactly. The config is read with `git -C "$ROOT" config --bool` (it names no path and no repo).
EXTERNAL_GUARD="$(git -C "$ROOT" config --get memda.externalGuard 2>/dev/null || true)"
LEAK_SCAN_REQUIRED="$(git -C "$ROOT" config --bool memda.leakScanRequired 2>/dev/null || true)"
if [ -z "$EXTERNAL_GUARD" ]; then
  if [ "$LEAK_SCAN_REQUIRED" = "true" ]; then
    echo "[commit-msg] blocked: external guard required (memda.leakScanRequired=true) but NOT RUN: memda.externalGuard is not set" >&2
    exit 1
  fi
  echo "commit-msg: external guard NOT RUN: memda.externalGuard is not set" >&2
elif [ ! -f "$EXTERNAL_GUARD" ]; then
  if [ "$LEAK_SCAN_REQUIRED" = "true" ]; then
    echo "[commit-msg] blocked: external guard required (memda.leakScanRequired=true) but NOT RUN: $EXTERNAL_GUARD not found" >&2
    exit 1
  fi
  echo "commit-msg: external guard NOT RUN: $EXTERNAL_GUARD not found" >&2
else
  EXTERNAL_GUARD_RC=0
  echo "commit-msg: external guard: $EXTERNAL_GUARD message <message> --root $ROOT"
  case "$EXTERNAL_GUARD" in
    *.js) node "$EXTERNAL_GUARD" message "$MSG_FILE" --root "$ROOT" || EXTERNAL_GUARD_RC=$? ;;
    *) "$EXTERNAL_GUARD" message "$MSG_FILE" --root "$ROOT" || EXTERNAL_GUARD_RC=$? ;;
  esac
  case "$EXTERNAL_GUARD_RC" in
    0) : ;;
    3) echo "[commit-msg] external guard: a check did not run (see its NOT RUN line above) -- allowing the commit" >&2 ;;
    1|2)
      echo "[commit-msg] blocked: the external guard refused the commit message (findings above)" >&2
      echo "[commit-msg] fix it: reword the message, then commit again" >&2
      exit 1
      ;;
    *)
      echo "[commit-msg] blocked: the external guard is unmeasured (exit $EXTERNAL_GUARD_RC)" >&2
      exit 1
      ;;
  esac
fi

# The same MIX-UP guard the pre-commit hook runs, so it covers every
# commit path this repo installs (tools/install-hooks.sh installs both hooks). It asks the STAGED index
# whether it carries another workspace repo's content, reading the machine's workspace manifest through
# the ONE reader (packages/shared/workspace-manifest.js) -- never a second copy of that logic. Exit 1
# is a finding and exit 2 is unmeasured (a listed repo unreadable or not a git repo); both refuse, since
# a check that cannot run is never a pass. The report is value-free (path, repo id, other path --
# never a file's contents). Guarded by file presence so a tree that carries no copy (an exported
# destination) runs the message scan alone, exactly as before. No env variable, flag or file opts out.
if [ -f "$ROOT/tools/repo-boundary-check.js" ]; then
  REPO_BOUNDARY_RC=0
  REPO_BOUNDARY_OUT="$(mktemp)" || {
    echo "[commit-msg] blocked: could not allocate the repo-boundary check's report path" >&2
    exit 1
  }
  REPO_BOUNDARY_ERR="$(mktemp)" || {
    echo "[commit-msg] blocked: could not allocate the repo-boundary check's error log" >&2
    rm -f "$REPO_BOUNDARY_OUT"
    exit 1
  }
  node "$ROOT/tools/repo-boundary-check.js" --staged --repo "$ROOT" >"$REPO_BOUNDARY_OUT" 2>"$REPO_BOUNDARY_ERR" || REPO_BOUNDARY_RC=$?
  if [ "$REPO_BOUNDARY_RC" -ne 0 ]; then
    cat "$REPO_BOUNDARY_OUT" >&2
    cat "$REPO_BOUNDARY_ERR" >&2
    if [ "$REPO_BOUNDARY_RC" -eq 1 ]; then
      echo "[commit-msg] blocked: the staged change mixes another workspace repo's content into this one (findings above: path, repo id, other path)" >&2
      echo "[commit-msg] fix it: move each file back to the repo it belongs to, or split the change with: node tools/code-owner.js --split <paths>" >&2
    else
      echo "[commit-msg] blocked: repo-boundary check unmeasured (exit $REPO_BOUNDARY_RC)" >&2
      echo "[commit-msg] fix it: repair the workspace manifest (an entry names a path that is not a readable git checkout)" >&2
    fi
    rm -f "$REPO_BOUNDARY_OUT" "$REPO_BOUNDARY_ERR"
    exit 1
  fi
  rm -f "$REPO_BOUNDARY_OUT" "$REPO_BOUNDARY_ERR"
fi

echo "[commit-msg] doc-status-lint --check-commit-message"
if ! node "$ROOT/tools/doc-status-lint.js" --check-commit-message "$MSG_FILE" --staged-files "$STAGED_FILE" --repo-root "$ROOT"; then
  echo "[commit-msg] blocked: commit message cites a docs/*.html path whose status wasn't touched" >&2
  exit 1
fi

# A commit that stages a
# split manifest (lint/split-manifests/<slug>.json) must end with the trailer
# `Split-File: <entry> plan=<sha256 of the staged plan>`; a non-split commit needs none and may not
# carry one. The proof half (split-file verify --staged) already ran in pre-commit, which cannot see
# the message; this is the one hook where the message and the staged list are both available.
echo "[commit-msg] split-commit trailer check"
if ! node "$ROOT/tools/check-isolated-commit.js" --check-commit-message "$MSG_FILE" --staged-files "$STAGED_FILE" --repo-root "$ROOT"; then
  echo "[commit-msg] blocked: split-commit trailer missing or wrong (see the required line above)" >&2
  exit 1
fi

echo "[commit-msg] ok"

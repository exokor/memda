#!/bin/bash
set -uo pipefail
BOOTSTRAP_DIR="$(cd "$(dirname "$0")" && pwd)"
WT_ROOT="${1:-}"
HOOK_NAME="${2:-}"
shift 2
if [ -z "$WT_ROOT" ] || [ -z "$HOOK_NAME" ]; then echo "[broker-bootstrap] internal invocation error" >&2; exit 2; fi
# ORDER MATTERS. Hook presence is checked BEFORE the broker protocol, and a
# candidate without a hook DEGRADES rather than blocks -- the graceful
# degradation that keeps sibling worktrees committing, and the whole reason
# this shim is a separate tiny file: `.git/hooks/` is shared across every
# worktree of this repo, so this exact file fires for a commit in ANY of them,
# and a sibling worktree on a branch that predates the gate must never have its
# commit blocked by it. Running the protocol check first inverted
# that: every pre-gate worktree -- and any unrelated repo using the shared hooks
# path -- got `blocked: candidate worktree is incompatible with fair broker
# protocol` and could not commit at all.
#
# The protocol gate loses nothing by going second: it exists to stop a candidate
# from RUNNING the gate without fair admission, and a candidate with no hook
# never runs anything.
if [ ! -f "$WT_ROOT/tools/$HOOK_NAME-hook.sh" ]; then
  echo "[$HOOK_NAME-shim] $WT_ROOT has no tools/$HOOK_NAME-hook.sh yet (pre-gate branch) -- skipping" >&2
  exit 0
fi
# Self-refresh. This bootstrap is pinned in the shared common git dir by tools/install-hooks.sh and
# nothing else rewrites it, so a landing that changes the broker protocol code (or any file its
# manifest pins) used to leave every worktree based on the new target refused here until someone
# re-ran the installer by hand. On a refusal, re-pin the installer's bootstrap files from the LANDING
# TARGET's committed blobs (`.ctm.json` landing.target on landing.publish.remote, default
# origin/main) -- landed bytes only, the same fence install-hooks.sh applies -- and retry once. A
# candidate that is still refused by the target's own bootstrap is genuinely incompatible.
refresh_bootstrap_from_target() {
  local ref spec tmp f changed=0
  # Only the pinned shared copy is ever re-pinned: a dispatcher with no bootstrap falls back to the
  # worktree's own tools/ copy of this script, and that checkout must never be written.
  [ "$(basename "$BOOTSTRAP_DIR")" = "ctm-test-broker-bootstrap" ] || return 1
  spec="$(node -e '
    let c = {}; try { c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).landing || {}; } catch {}
    const t = typeof c.target === "string" && c.target.trim() ? c.target.trim() : "main";
    const r = c.publish && typeof c.publish.remote === "string" && c.publish.remote.trim() ? c.publish.remote.trim() : "origin";
    process.stdout.write(r + "/" + t + " " + t);' "$WT_ROOT/.ctm.json" 2>/dev/null)" || return 1
  ref=""
  for candidate in $spec; do
    if git -C "$WT_ROOT" rev-parse -q --verify "$candidate^{commit}" >/dev/null 2>&1; then ref="$candidate"; break; fi
  done
  [ -n "$ref" ] || return 1
  # Serialize with tools/install-hooks.sh (same lock directory); a busy lock means another writer is
  # re-pinning right now, so do not race it.
  local lock="$GIT_COMMON_DIR_FOR_LOCK/ctm-install-hooks.lock"
  mkdir "$lock" 2>/dev/null || return 1
  echo "$$" > "$lock/pid"
  tmp="$(mktemp -d "$BOOTSTRAP_DIR/.refresh.XXXXXX")" || { rm -rf "$lock"; return 1; }
  for f in test-broker-hook-bootstrap.sh test-broker-protocol.js test-broker-context.js test-broker-protocol.manifest.json; do
    if ! git -C "$WT_ROOT" show "$ref:tools/$f" > "$tmp/$f" 2>/dev/null; then rm -rf "$tmp" "$lock"; return 1; fi
    cmp -s "$tmp/$f" "$BOOTSTRAP_DIR/$f" || changed=1
  done
  if [ "$changed" -eq 1 ]; then
    for f in test-broker-hook-bootstrap.sh test-broker-protocol.js test-broker-context.js test-broker-protocol.manifest.json; do
      chmod +x "$tmp/$f"
      mv -f "$tmp/$f" "$BOOTSTRAP_DIR/$f"
    done
    echo "[$HOOK_NAME-shim] re-pinned the shared broker bootstrap from $ref" >&2
  fi
  rm -rf "$tmp" "$lock"
  [ "$changed" -eq 1 ]
}
GIT_COMMON_DIR_FOR_LOCK="$(cd "$BOOTSTRAP_DIR/.." && pwd)"
if ! node "$BOOTSTRAP_DIR/test-broker-protocol.js" --root "$WT_ROOT" >/dev/null; then
  if [ -z "${CTM_BROKER_BOOTSTRAP_REFRESHED:-}" ] && refresh_bootstrap_from_target; then
    CTM_BROKER_BOOTSTRAP_REFRESHED=1 exec bash "$BOOTSTRAP_DIR/test-broker-hook-bootstrap.sh" "$WT_ROOT" "$HOOK_NAME" "$@"
  fi
  echo "[$HOOK_NAME-shim] blocked: candidate worktree is incompatible with fair broker protocol; integrate the broker bootstrap infrastructure before starting tests" >&2
  exit 1
fi
# A worktree whose pre-commit hook PREDATES the privacy step (a branch based before it landed)
# would commit with no privacy scan at all. Such a
# candidate HAS a hook (so the graceful no-hook degradation above does not apply) and is refused like
# an incompatible broker protocol: the fix is the same, take the current hook from main. It runs AFTER
# the protocol check, so an old-protocol worktree is still told CLIENT_PROTOCOL_OLD (the older and
# more specific cause); either way the candidate's hook never runs. The land gate's privacy phase
# scans the train's range as well, so this is the earlier of two refusals.
if [ "$HOOK_NAME" = "pre-commit" ] && ! grep -q 'privacy/cli.js' "$WT_ROOT/tools/$HOOK_NAME-hook.sh"; then
  echo "[$HOOK_NAME-shim] blocked: $WT_ROOT/tools/$HOOK_NAME-hook.sh has no privacy step (a branch based before it landed) -- rebase onto main (or merge main) and commit again" >&2
  exit 1
fi
CTM_TEST_BROKER_CONTEXT="$(node "$BOOTSTRAP_DIR/test-broker-context.js" register --cwd "$WT_ROOT" --owner-pid "$$" --owner-ppid "$PPID")" || exit 1
export CTM_TEST_BROKER_CONTEXT
CTM_TEST_BROKER_DIR="$(node -e 'process.stdout.write(JSON.parse(process.env.CTM_TEST_BROKER_CONTEXT).brokerDir)' )" || exit 1
export CTM_TEST_BROKER_DIR CTM_TEST_BROKER_PROTOCOL_VERSION=2
exec bash "$WT_ROOT/tools/$HOOK_NAME-hook.sh" "$@"

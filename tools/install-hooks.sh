#!/bin/bash
# Installs tools/pre-commit-shim.sh and tools/commit-msg-shim.sh as the repo's real
# `pre-commit` / `commit-msg` git hooks. The pre-push
# gate is retired: git push
# runs no repository test hook, and remove_retired_hook below deletes a
# previously installed managed pre-push hook.
#
# `.git/hooks/` inside a worktree is shared with the main repo via the common
# gitdir — it must never be edited directly from a worktree session. This script
# resolves that shared hooks directory explicitly via `git rev-parse
# --git-common-dir` and symlinks (falling back to copying) the two SHIMS into it.
#
# Why shims, not the real hook bodies directly: `.git/hooks/pre-commit` fires for
# EVERY worktree of this repo, including a sibling worktree checked out on a branch
# that predates this gate. The installed files are therefore tiny, worktree-agnostic
# dispatchers (tools/pre-commit-shim.sh / tools/commit-msg-shim.sh) that resolve the
# CURRENT worktree at run time and degrade to a warning + exit 0 if that worktree has
# no tools/pre-commit-hook.sh / tools/commit-msg-hook.sh yet — never blocking a branch that
# doesn't have the gate. The real hook bodies (tools/pre-commit-hook.sh,
# tools/commit-msg-hook.sh) stay versioned per-branch, in this worktree.
#
# NOT run automatically by any tooling or agent — a human (or the reviewer,
# deliberately) runs this once to opt the shared repo into the gate:
#
#   bash tools/install-hooks.sh
#
# This script writes into the
# SHARED common git dir, so it installs ONLY from a LANDED tree — one whose HEAD is already
# an ancestor of the repo's landing target (`.ctm.json` `landing.target`, default `main`)
# AND whose copies of the files it pins (bin/test-broker-*.{sh,js,json}, tools/ledger-merge.js,
# tools/capability-merge.js) match that HEAD. Both conditions matter: an UNCOMMITTED protocol file in a
# sibling worktree re-pins the shared
# bootstrap and made main and every other worktree fail admission until an emergency landing.
# A refusal is exit 2 before a single file is touched; the deliberate escape hatch is
# `bash tools/install-hooks.sh --from-unlanded "<reason>"`.

set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

# Deliberate override of the landed-tree rule below; the reason is echoed with the warning.
FROM_UNLANDED=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --from-unlanded)
      if [ "$#" -lt 2 ]; then
        echo "install-hooks: --from-unlanded requires a reason argument" >&2
        exit 2
      fi
      FROM_UNLANDED="$2"
      shift 2
      ;;
    --from-unlanded=*)
      FROM_UNLANDED="${1#--from-unlanded=}"
      shift
      ;;
    *)
      echo "install-hooks: unknown argument: $1" >&2
      exit 2
      ;;
  esac
done
if [ -n "$FROM_UNLANDED" ] && [ -z "${FROM_UNLANDED// /}" ]; then
  echo "install-hooks: --from-unlanded requires a non-empty reason" >&2
  exit 2
fi

GIT_COMMON_DIR="$(cd "$ROOT" && git rev-parse --git-common-dir)"
case "$GIT_COMMON_DIR" in
  /*) : ;;
  *) GIT_COMMON_DIR="$ROOT/$GIT_COMMON_DIR" ;;
esac
HOOKS_DIR="$GIT_COMMON_DIR/hooks"
BOOTSTRAP_DIR="$GIT_COMMON_DIR/ctm-test-broker-bootstrap"
mkdir -p "$HOOKS_DIR" "$BOOTSTRAP_DIR"

# Serialize installers that share this common git dir (worktrees of one repo). Unserialized, two
# racing runs failed 17 of 80 on Linux: GNU cp's O_EXCL create ("File exists"), git config's
# config.lock ("could not lock config file"). mkdir is the portable atomic mutex (macOS has no
# flock); a lock whose recorded owner pid is dead is reclaimed; a live holder is waited for <= 60 s.
INSTALL_LOCK="$GIT_COMMON_DIR/ctm-install-hooks.lock"
lock_waits=0
until mkdir "$INSTALL_LOCK" 2>/dev/null; do
  lock_owner="$(cat "$INSTALL_LOCK/pid" 2>/dev/null || true)"
  if [ -n "$lock_owner" ] && ! kill -0 "$lock_owner" 2>/dev/null; then
    echo "install-hooks: reclaiming $INSTALL_LOCK from exited pid $lock_owner"
    rm -rf "$INSTALL_LOCK"
    continue
  fi
  if [ "$lock_waits" -ge 600 ]; then
    echo "install-hooks: another installer (pid ${lock_owner:-unknown}) still holds $INSTALL_LOCK after 60 s" >&2
    exit 1
  fi
  sleep 0.1
  lock_waits=$((lock_waits + 1))
done
trap 'rm -rf "$INSTALL_LOCK"' EXIT
echo "$$" > "$INSTALL_LOCK/pid"

# The landed-tree fence. Refuse BEFORE the first copy below, so a
# refused run leaves every file under $BOOTSTRAP_DIR and $HOOKS_DIR byte-identical (a partial
# re-pin is itself the outage). The declared target is read from the tree's own `.ctm.json`
# (`landing.target`, default `main`); a repo that does not have that ref at all (fresh `git
# init` fixtures) has nothing to compare against and installs as before.
#
# The comparison runs against the target on the
# REMOTE the landing publishes to (`.ctm.json` landing.publish.remote, default `origin`). A shared
# clone is never fast-forwarded, so its LOCAL `<target>` ref lags the landed history and landed work
# would read as unlanded; a remote that is not configured here (= every fixture repo) falls back to
# the local ref, byte for byte as before.
LANDING_CONFIG="$(node -e '
  const fs = require("fs");
  const { execFileSync } = require("child_process");
  const read = (text) => {
    try {
      const landing = JSON.parse(text)?.landing;
      if (!landing || typeof landing.target !== "string" || !landing.target.trim()) return null;
      const publish = landing.publish;
      const remote = publish && typeof publish.remote === "string" && publish.remote.trim() ? publish.remote.trim() : "origin";
      return { target: landing.target.trim(), remote };
    } catch (error) { /* unreadable or invalid .ctm.json -> default target */ }
    return null;
  };
  let config = null;
  try {
    config = read(execFileSync("git", ["-C", process.argv[1], "show", "HEAD:.ctm.json"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
  } catch (error) { config = null; }
  if (config === null) {
    try { config = read(fs.readFileSync(process.argv[2], "utf8")); } catch (error) { config = null; }
  }
  if (config === null) config = { target: "main", remote: "origin" };
  process.stdout.write(`${config.target}\n${config.remote}\n`);
' "$ROOT" "$ROOT/.ctm.json")"
LANDING_TARGET="$(printf '%s\n' "$LANDING_CONFIG" | sed -n '1p')"
LANDING_REMOTE="$(printf '%s\n' "$LANDING_CONFIG" | sed -n '2p')"

# `git fetch <remote> <target>` moves ONLY the remote-tracking ref (refs/remotes/<remote>/<target>);
# no local branch is fast-forwarded. An unreachable remote is not fatal -- the existing
# remote-tracking ref is still the best available answer, and a repo with no such remote at all
# (fixtures) simply keeps the local ref.
LANDING_REF=""
LANDING_DISPLAY="$LANDING_TARGET"
if [ -n "$LANDING_REMOTE" ] && git -C "$ROOT" config --get "remote.$LANDING_REMOTE.url" >/dev/null 2>&1; then
  git -C "$ROOT" fetch --quiet --no-tags -- "$LANDING_REMOTE" "$LANDING_TARGET" >/dev/null 2>&1 || true
  if git -C "$ROOT" rev-parse --verify --quiet "refs/remotes/$LANDING_REMOTE/$LANDING_TARGET^{commit}" >/dev/null 2>&1; then
    LANDING_REF="refs/remotes/$LANDING_REMOTE/$LANDING_TARGET"
    LANDING_DISPLAY="$LANDING_REMOTE/$LANDING_TARGET"
  fi
fi
if [ -z "$LANDING_REF" ] && git -C "$ROOT" rev-parse --verify --quiet "${LANDING_TARGET}^{commit}" >/dev/null 2>&1; then
  LANDING_REF="$LANDING_TARGET"
fi

if [ -n "$LANDING_REF" ]; then
  TARGET_RESOLVES=1
else
  TARGET_RESOLVES=0
fi
if git -C "$ROOT" rev-parse --verify --quiet HEAD >/dev/null 2>&1; then
  HEAD_RESOLVES=1
else
  HEAD_RESOLVES=0
fi

# The fence has TWO conditions, and the second is the one an uncommitted-edit incident needed:
# this script copies WORKING-TREE files ($ROOT/tools/…), not blobs from HEAD. A checkout whose HEAD
# is main can still carry uncommitted `bin/test-broker-*` edits, and pinning those into the shared
# bootstrap breaks every sibling worktree exactly the same way.
# Exactly the files copied out of this checkout: the four bootstrap files pinned into the common
# git dir below and the two merge drivers copied after them.
COPIED_FILES="tools/test-broker-hook-bootstrap.sh tools/test-broker-protocol.js tools/test-broker-context.js tools/test-broker-protocol.manifest.json tools/ledger-merge.js tools/capability-merge.js tools/derived-merge.js"
UNLANDED=0
SOURCE_SHA=""
DIRTY_FILES=""
if [ "$HEAD_RESOLVES" -eq 1 ]; then
  SOURCE_SHA="$(git -C "$ROOT" rev-parse --short=12 HEAD)"
  if [ "$TARGET_RESOLVES" -eq 1 ] && ! git -C "$ROOT" merge-base --is-ancestor HEAD "$LANDING_REF" 2>/dev/null; then
    UNLANDED=1
  fi
  for copied_file in $COPIED_FILES; do
    if [ -n "$(git -C "$ROOT" status --porcelain --untracked-files=all -- "$copied_file" 2>/dev/null)" ]; then
      DIRTY_FILES="${DIRTY_FILES:+$DIRTY_FILES }$copied_file"
    fi
  done
fi

if [ "$HEAD_RESOLVES" -eq 1 ] && { [ "$UNLANDED" -eq 1 ] || [ -n "$DIRTY_FILES" ]; }; then
  if [ -z "$FROM_UNLANDED" ]; then
    if [ -n "$DIRTY_FILES" ]; then
      echo "[install-hooks] refused: $DIRTY_FILES differ from HEAD $SOURCE_SHA; commit and land them first (or pass --from-unlanded \"<reason>\")" >&2
      exit 2
    fi
    echo "[install-hooks] refused: source HEAD $SOURCE_SHA is not on $LANDING_DISPLAY; install from a landed tree (or pass --from-unlanded \"<reason>\")" >&2
    exit 2
  fi
  {
    if [ "$UNLANDED" -eq 1 ]; then
      echo "install-hooks: WARNING: installing from an UNLANDED tree: HEAD $SOURCE_SHA is not on $LANDING_DISPLAY"
    fi
    if [ -n "$DIRTY_FILES" ]; then
      echo "install-hooks: WARNING: the working tree differs from HEAD $SOURCE_SHA: $DIRTY_FILES"
    fi
    echo "install-hooks: WARNING: reason: $FROM_UNLANDED"
    echo "install-hooks: WARNING: worktrees sharing $GIT_COMMON_DIR (git worktree list --porcelain):"
    git -C "$ROOT" worktree list --porcelain 2>/dev/null || true
  } >&2
else
  if [ "$TARGET_RESOLVES" -eq 0 ] || [ "$HEAD_RESOLVES" -eq 0 ]; then
    echo "install-hooks: landing target '$LANDING_DISPLAY' (or HEAD) does not resolve here -- landed-tree check skipped" >&2
  fi
fi

# Pin the bootstrap in the common Git administration directory. Hooks must not
# symlink to an arbitrary disposable worktree: the hook is invoked later, often
# from a different branch whose protocol files may be older.
for bootstrap_file in test-broker-hook-bootstrap.sh test-broker-protocol.js test-broker-context.js test-broker-protocol.manifest.json; do
  cp "$ROOT/tools/$bootstrap_file" "$BOOTSTRAP_DIR/$bootstrap_file"
  chmod +x "$BOOTSTRAP_DIR/$bootstrap_file"
done

install_one() {
  local shim_src="$1" hook_name="$2"
  local dest="$HOOKS_DIR/$hook_name"
  chmod +x "$shim_src"

  if [ -e "$dest" ] && [ ! -L "$dest" ]; then
    # An existing hook we don't manage (a real file, not our symlink) is renamed
    # aside rather than deleted or clobbered -- the human who put it there keeps it.
    local backup="$dest.disabled"
    if [ -e "$backup" ]; then
      backup="$dest.disabled.$(date +%Y%m%d%H%M%S)"
    fi
    mv "$dest" "$backup"
    echo "install-hooks: existing $dest was not a symlink we manage -- moved aside to $backup"
  fi

  local stage="$HOOKS_DIR/.${hook_name}.tmp.$$"
  cp "$shim_src" "$stage"
  chmod +x "$stage"
  mv -f "$stage" "$dest"
  echo "install-hooks: atomically installed stable dispatcher $dest"

}

# The pre-push gate is retired:
# git push runs no repository test hook. Delete a previously installed MANAGED
# pre-push (any version of the retired shim execs the bootstrap with the literal
# "pre-push" argument); anything else is somebody's own hook and is left alone.
remove_retired_hook() {
  local hook_name="$1"
  local marker="test-broker-hook-bootstrap.sh\" \"\$WT_ROOT\" \"${hook_name}\""
  local candidate
  for candidate in "$HOOKS_DIR/$hook_name" "$HOOKS_DIR/$hook_name.disabled"; do
    [ -e "$candidate" ] || continue
    if [ ! -L "$candidate" ] && grep -Fq "$marker" "$candidate"; then
      rm -f "$candidate"
      echo "install-hooks: removed retired managed hook $candidate"
    else
      echo "install-hooks: $candidate is not a managed $hook_name hook -- left in place (git push will run it)"
    fi
  done
}

# OSS leak prevention: every dev checkout gets the pinned gitleaks 8.30.1 in the user
# cache BEFORE the hooks are registered (tools/fetch-gitleaks.js: tarball sha256 pinned in the repo, user cache
# only, no sudo, no PATH change). A failed fetch is reported LOUDLY and the installer exits non-zero at the end;
# the hooks are still installed, and their privacy step reads unmeasured, which refuses the commit (fail closed).
gitleaks_status=0
if [ -f "$ROOT/tools/fetch-gitleaks.js" ]; then
  if ! node "$ROOT/tools/fetch-gitleaks.js"; then
    gitleaks_status=1
    echo "install-hooks: FAILED to fetch the pinned gitleaks 8.30.1 -- commits will be refused (privacy unmeasured) until it is installed; rerun: node tools/fetch-gitleaks.js" >&2
  fi
else
  gitleaks_status=1
  echo "install-hooks: tools/fetch-gitleaks.js is missing from this checkout -- the privacy hooks will read unmeasured" >&2
fi

install_one "$ROOT/tools/pre-commit-shim.sh" "pre-commit"
install_one "$ROOT/tools/commit-msg-shim.sh" "commit-msg"
remove_retired_hook "pre-push"

# The reference-transaction target fence. Installed ONLY for a repository that
# opts in with `.ctm.json` `landing.guard: true` — `land init --guard` is the per-repo opt-in,
# and this script must never fence a repository (or a worktree of one) that never asked for the
# queue. The narrow `land guard install` verb is reused so the installer logic lives in one place;
# `land init` is deliberately NOT called (it would rewrite `.ctm.json` and the agent file).
guard_enabled="$(node -e '
  const fs = require("fs");
  try {
    const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    process.stdout.write(data && data.landing && data.landing.guard === true ? "yes" : "no");
  } catch (error) {
    process.stdout.write("no");
  }
' "$ROOT/.ctm.json")"
if [ "$guard_enabled" = "yes" ]; then
  node "$ROOT/packages/ctm/bin/land.js" guard install
else
  echo "install-hooks: landing guard not enabled (.ctm.json landing.guard)"
fi

# The ledger merge drivers declared in .gitattributes. git reads
# `merge.<name>.driver` ONLY from the repository's git config (never from the tree), so the drivers
# are registered here. git runs a driver from whichever worktree is merging, so the driver is pinned
# beside the hook bootstrap in the common git dir (dependency-free: it requires only `fs`) — never a
# path into this checkout, which may be a disposable worktree. Re-running rewrites the same values.
if [ -f "$ROOT/tools/ledger-merge.js" ]; then
  /bin/cp -f "$ROOT/tools/ledger-merge.js" "$BOOTSTRAP_DIR/ledger-merge.js"
  for ledger_kind in count ceiling union released json dest-owned; do
    git -C "$ROOT" config "merge.ledger-$ledger_kind.name" "ledger-$ledger_kind (tools/ledger-merge.js)"
    git -C "$ROOT" config "merge.ledger-$ledger_kind.driver" "node \"$BOOTSTRAP_DIR/ledger-merge.js\" $ledger_kind %O %A %B"
  done
  echo "install-hooks: registered ledger merge drivers (ledger-count, ledger-ceiling, ledger-union, ledger-released) in $GIT_COMMON_DIR/config"
else
  echo "install-hooks: ledger merge drivers not registered (no tools/ledger-merge.js in this checkout)"
fi

# Same arrangement for the two capability census artifacts (release/capabilities.json and
# tests/fixtures/capability-entrypoints.json): copy the driver beside the bootstrap and register it.
if [ -f "$ROOT/tools/capability-merge.js" ]; then
  /bin/cp -f "$ROOT/tools/capability-merge.js" "$BOOTSTRAP_DIR/capability-merge.js"
  for capability_kind in capabilities entrypoints; do
    git -C "$ROOT" config "merge.capability-$capability_kind.name" "capability-$capability_kind (tools/capability-merge.js)"
    git -C "$ROOT" config "merge.capability-$capability_kind.driver" "node \"$BOOTSTRAP_DIR/capability-merge.js\" $capability_kind %O %A %B"
  done
  echo "install-hooks: registered capability merge drivers (capability-capabilities, capability-entrypoints) in $GIT_COMMON_DIR/config"
else
  echo "install-hooks: capability merge drivers not registered (no tools/capability-merge.js in this checkout)"
fi

# One more driver, `merge=derived`, for the files
# the landing refresh pass REGENERATES (.ctm.json `landing.refresh[].paths`). Same arrangement: copy
# the driver beside the bootstrap and register it, because git reads `merge.<name>.driver` only from
# the repository's config. The driver takes %P as a fourth word (the path it resolved), which the
# ledger/capability drivers do not use.
if [ -f "$ROOT/tools/derived-merge.js" ]; then
  /bin/cp -f "$ROOT/tools/derived-merge.js" "$BOOTSTRAP_DIR/derived-merge.js"
  git -C "$ROOT" config "merge.derived.name" "derived (tools/derived-merge.js)"
  git -C "$ROOT" config "merge.derived.driver" "node \"$BOOTSTRAP_DIR/derived-merge.js\" %O %A %B %P"
  echo "install-hooks: registered derived merge driver (derived) in $GIT_COMMON_DIR/config"
else
  echo "install-hooks: derived merge driver not registered (no tools/derived-merge.js in this checkout)"
fi

if [ "$gitleaks_status" -ne 0 ]; then
  echo "install-hooks: hooks installed, but gitleaks is NOT installed -- see the error above" >&2
  exit 1
fi
echo "install-hooks: done."
echo "install-hooks: preview pre-commit with: bash tools/pre-commit-hook.sh"

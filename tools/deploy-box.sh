#!/usr/bin/env bash
#
# deploy-box.sh — sync local `main` to a box host and (re)start CTM.
#
# Unlike the old temp-ref dance (`git push <remote> main:refs/heads/deploy-<rev>`
# then ff-merge), this pushes straight to the box's checked-out `main` and
# hard-resets its working tree to match. No special branch, no leftover refs.
#
# Mechanism:
#   1. Refuse to deploy over a box checkout with tracked edits: a dirty working
#      tree means agent work (or a hand edit) that `git reset --hard` would
#      discard. The operator must inspect and clean it on the box first.
#   2. Ensure `receive.denyCurrentBranch=ignore` on the box repo so a push to
#      the checked-out branch is accepted (idempotent).
#   3. `git push <remote> <ref>:main` then `git reset --hard <sha>` on the box —
#      the reset makes the working tree exactly match the pushed commit. Tracked
#      drift no longer accrues: the dependency install is frozen (`npm ci`, which
#      never rewrites package.json or the lock), so the checkout stays clean
#      between deploys. node_modules / ~/.memda data are gitignored and untouched.
#   4. Idle-gate the restart: refuse if any session is actively generating
#      (a session's own status "running" in /api/stream/status — not an old
#      "running" entry in its statusEvidence history) unless --force.
#   5. Restart the systemd --user service and wait for /livez + /readyz.
#
# Usage:
#   tools/deploy-box.sh                 # sync main, idle-checked restart
#   tools/deploy-box.sh --force         # restart even if sessions are running
#   tools/deploy-box.sh --no-restart    # sync code only, leave service running
#   tools/deploy-box.sh --ref topic     # push a different local ref onto box main
#   tools/deploy-box.sh --dry-run       # print the plan, change nothing
#   tools/deploy-box.sh --yes           # skip the confirmation prompt
#   tools/deploy-box.sh --install-deps  # npm ci on the box if manifests changed
#
# Every target is a variable with a default that names no owner host, user or path:
#   BOX_REMOTE   the git remote for the box             (default: box)
#   BOX_SSH      the ssh target, user@host              (default: host part of $BOX_REMOTE's URL)
#   BOX_REPO     the box checkout to sync and restart   (default: path part of $BOX_REMOTE's URL)
#   BOX_PORT     the CTM port on the box                (default: 3456)
#   BOX_SERVICE  the systemd --user unit on the box     (default: ctm.service)
#
# npm runs under the same nvm Node the box's CTM launcher pins.
#
set -euo pipefail

# --- Config (env-overridable) -------------------------------------------------
BOX_REMOTE="${BOX_REMOTE:-box}"

# Host part of the remote URL: scp-style user@host:path, or ssh://user@host[:port]/path.
box_ssh_from_remote() {
  local url
  url="$(git remote get-url "$BOX_REMOTE" 2>/dev/null)" || return 0
  case "$url" in
    ssh://*) url="${url#ssh://}"; url="${url%%/*}"; printf '%s' "${url%%:*}" ;;
    *:*) printf '%s' "${url%%:*}" ;;
  esac
}

# Path part of the same URL, so the box checkout needs no owner-path default:
# scp-style `user@host:src/project` -> `src/project` (home-relative on the box),
# ssh://user@host/path -> `/path`. A URL with no path leaves BOX_REPO unset.
box_repo_from_remote() {
  local url path
  url="$(git remote get-url "$BOX_REMOTE" 2>/dev/null)" || return 0
  case "$url" in
    ssh://*) url="${url#ssh://}"; path="${url#*/}" ;;
    *:*) path="${url#*:}" ;;
    *) return 0 ;;
  esac
  # Nothing after the host (or an empty scp path) proves no path; require BOX_REPO then.
  [[ -n "$path" && "$path" != "$url" ]] || return 0
  case "$url" in
    ssh://*) printf '/%s' "$path" ;;
    *) printf '%s' "$path" ;;
  esac
}

BOX_SSH="${BOX_SSH:-$(box_ssh_from_remote)}"
BOX_REPO="${BOX_REPO:-$(box_repo_from_remote)}"
BOX_PORT="${BOX_PORT:-3456}"
BOX_SERVICE="${BOX_SERVICE:-ctm.service}"
REF="${REF:-main}"

FORCE=0
NO_RESTART=0
DRY_RUN=0
ASSUME_YES=0
INSTALL_DEPS=0

SSH_OPTS=(-o StrictHostKeyChecking=accept-new -o ConnectTimeout=10)

usage() {
  # The header comment block only: stop at its first non-comment line.
  awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "${BASH_SOURCE[0]}"
}

die() { echo "deploy-box: $*" >&2; exit 1; }
die_code() { local c="$1"; shift; echo "deploy-box: $*" >&2; exit "$c"; }
step() { echo; echo "=== $* ==="; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --force) FORCE=1; shift ;;
    --no-restart) NO_RESTART=1; shift ;;
    --install-deps) INSTALL_DEPS=1; shift ;;
    --ref) REF="${2:-}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -y|--yes) ASSUME_YES=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1 (see --help)" ;;
  esac
done

[[ -n "$BOX_SSH" ]] || die "no box host: set BOX_SSH or configure the '$BOX_REMOTE' git remote"
[[ -n "$BOX_REPO" ]] || die "no box repo: set BOX_REPO or configure a path on the '$BOX_REMOTE' git remote"

# Refuse to ever target the local primary (localhost:3456) — that is the user's
# live Mac workbench and must never be restarted from here.
case "$BOX_SSH" in
  *localhost*|*127.0.0.1*|*@::1*)
    die "BOX_SSH ($BOX_SSH) looks like the local primary — refusing." ;;
esac

ssh_box() { ssh "${SSH_OPTS[@]}" "$BOX_SSH" "$@"; }
# Run a command inside the box repo dir.
ssh_repo() { ssh_box "cd $BOX_REPO && $*"; }
# A non-interactive SSH shell has no nvm on PATH; load the Node version the
# service launcher pins (falling back to nvm's default) before any npm call.
BOX_NODE_ENV='export NVM_DIR="$HOME/.nvm"; . "$NVM_DIR/nvm.sh" >/dev/null 2>&1; \
  nvm use "$(sed -n "s/^nvm use \([0-9.][0-9.]*\).*/\1/p" ~/.memda/box-launch.sh 2>/dev/null)" >/dev/null 2>&1 \
    || nvm use default >/dev/null 2>&1; \
  command -v npm >/dev/null || { echo "deploy-box: no npm on the box after loading nvm" >&2; false; }'

# --- Preflight ----------------------------------------------------------------
step "Preflight"

git rev-parse --verify "$REF" >/dev/null 2>&1 || die "local ref '$REF' not found"
NEW_SHA="$(git rev-parse "$REF")"
NEW_SHORT="$(git rev-parse --short=12 "$REF")"
git remote get-url "$BOX_REMOTE" >/dev/null 2>&1 || die "git remote '$BOX_REMOTE' not configured"

echo "Local ref     : $REF -> $NEW_SHORT"
echo "Box host      : $BOX_SSH"
echo "Box repo      : $BOX_REPO (branch main)"
echo "Service       : $BOX_SERVICE  (systemctl --user)"

ssh_box true || die "cannot SSH to $BOX_SSH"
OLD_SHA="$(ssh_repo 'git rev-parse HEAD' | tr -d '[:space:]')"
OLD_SHORT="${OLD_SHA:0:12}"
echo "Box HEAD      : $OLD_SHORT"

if [[ "$OLD_SHA" == "$NEW_SHA" ]]; then
  echo "Box is already at $NEW_SHORT."
  if [[ "$NO_RESTART" == "1" ]]; then echo "Nothing to do."; exit 0; fi
  echo "(will still (re)start the service to load it)"
fi

# Warn if dependency manifests changed between the deployed and new commit.
DEPS_CHANGED=0
if [[ "$OLD_SHA" != "$NEW_SHA" ]] && \
   ! git diff --quiet "$OLD_SHA" "$NEW_SHA" -- package.json package-lock.json \
       packages/ctm/package.json packages/ctm/package-lock.json \
       packages/agent/package.json packages/agent/package-lock.json 2>/dev/null; then
  DEPS_CHANGED=1
  echo
  echo "!! Dependency manifests changed between $OLD_SHORT and $NEW_SHORT."
  if [[ "$INSTALL_DEPS" == "1" ]]; then
    echo "   --install-deps set: will run 'npm ci' on the box under the launcher's nvm Node."
  else
    echo "   Not installing deps (pass --install-deps to run 'npm ci' on the box)."
    echo "   If native modules changed you may need to install manually under the launcher's nvm Node."
  fi
fi

# --- Dirty-checkout guard ------------------------------------------------------
# This checkout belongs to the deploy; coding sessions on the box belong in
# worktrees. A tracked edit here (a hand edit, or a session started in the
# checkout itself) would be silently destroyed by the `git reset --hard` in the
# Sync step, so refuse first.
# Untracked files are deliberately ignored: node_modules and ~/.memda data are
# gitignored, and the reset does not delete untracked files anyway.
DIRTY="$(ssh_repo 'git status --porcelain --untracked-files=no')"
if [[ -n "${DIRTY//[[:space:]]/}" ]]; then
  echo "deploy-box: box checkout $BOX_REPO has tracked edits:" >&2
  printf '%s\n' "$DIRTY" >&2
  die_code 4 "refusing to deploy: the reset below would discard these tracked edits. Inspect and clean them on $BOX_SSH (cd $BOX_REPO && git status; commit, stash or discard), then re-run."
fi

# --- Idle gate (evaluated now for the prompt; re-checked before restart) -------
running_count() {
  # Count sessions actively generating. Empty/parse-miss/no-match => 0.
  # statusEvidence is a history (a waiting session still lists the "running"
  # it resumed with), so strip those arrays before counting status fields.
  # The trailing `|| true` keeps grep's "no match" (exit 1) from tripping set -e.
  local json
  json="$(ssh_box "curl -s --max-time 5 http://localhost:$BOX_PORT/api/stream/status" 2>/dev/null || true)"
  printf '%s' "$json" | sed 's/"statusEvidence":\[[^]]*\]//g' \
    | grep -o '"status":"running"' | wc -l | tr -d '[:space:]' || true
}
RUNNING="$(running_count)"; RUNNING="${RUNNING:-0}"
echo "Running sessions: ${RUNNING:-0}"

# --- Confirm ------------------------------------------------------------------
if [[ "$DRY_RUN" == "1" ]]; then
  step "Dry run — planned actions"
  echo "  config: BOX_REMOTE=$BOX_REMOTE  BOX_SSH=$BOX_SSH  BOX_REPO=$BOX_REPO  BOX_PORT=$BOX_PORT  BOX_SERVICE=$BOX_SERVICE"
  echo "  ssh $BOX_SSH 'cd $BOX_REPO && git status --porcelain --untracked-files=no'  # refuse (exit 4) if tracked edits exist"
  echo "  ssh $BOX_SSH git -C $BOX_REPO config receive.denyCurrentBranch ignore"
  echo "  git push $BOX_REMOTE $REF:main"
  echo "  ssh $BOX_SSH 'cd $BOX_REPO && git reset --hard $NEW_SHORT'"
  [[ "$DEPS_CHANGED" == "1" && "$INSTALL_DEPS" == "1" ]] && echo "  ssh ... npm ci (root + packages/*) under the launcher's nvm Node"
  if [[ "$NO_RESTART" == "1" ]]; then
    echo "  (skip restart: --no-restart)"
  else
    echo "  idle-gate: RUNNING=$RUNNING force=$FORCE"
    echo "  ssh $BOX_SSH systemctl --user restart $BOX_SERVICE"
    echo "  poll /livez + /readyz"
  fi
  exit 0
fi

if [[ "$ASSUME_YES" != "1" ]]; then
  [[ -t 0 ]] || die "non-interactive shell: pass --yes to proceed"
  echo
  read -r -p "Deploy $NEW_SHORT to $BOX_SSH and restart? [y/N] " ans
  [[ "$ans" =~ ^[Yy]$ ]] || die "aborted"
fi

# --- Sync ---------------------------------------------------------------------
step "Sync main -> box"
ssh_repo 'git config receive.denyCurrentBranch ignore'
git push "$BOX_REMOTE" "$REF:main"
ssh_repo "git reset --hard $NEW_SHA"
SYNCED="$(ssh_repo 'git rev-parse HEAD' | tr -d '[:space:]')"
[[ "$SYNCED" == "$NEW_SHA" ]] || die "post-sync box HEAD ($SYNCED) != $NEW_SHA"
echo "Box now at $NEW_SHORT."

if [[ "$DEPS_CHANGED" == "1" && "$INSTALL_DEPS" == "1" ]]; then
  step "npm ci (launcher nvm Node)"
  ssh_repo "{ $BOX_NODE_ENV; } && "'npm ci --no-audit --no-fund && \
            (cd packages/ctm && npm ci --no-audit --no-fund) && \
            (cd packages/agent && npm ci --no-audit --no-fund)'
fi

# --- Restart ------------------------------------------------------------------
if [[ "$NO_RESTART" == "1" ]]; then
  step "Done (code synced, service not restarted)"
  echo "Service is still running the previous build in memory."
  echo "Restart later with: ssh $BOX_SSH systemctl --user restart $BOX_SERVICE"
  exit 0
fi

RUNNING="$(running_count)"; RUNNING="${RUNNING:-0}"
if [[ "$RUNNING" -gt 0 && "$FORCE" != "1" ]]; then
  step "Restart blocked — $RUNNING session(s) actively generating"
  echo "Code is synced to $NEW_SHORT on disk, but the service was NOT restarted"
  echo "(it keeps running the old build until restarted)."
  echo "Re-run with --force to restart anyway, or --no-restart to acknowledge."
  exit 3
fi

step "Restart $BOX_SERVICE"
ssh_box "systemctl --user restart $BOX_SERVICE"

step "Validate"
ok=0
for i in $(seq 1 30); do
  live="$(ssh_box "curl -s -o /dev/null -w '%{http_code}' --max-time 4 http://localhost:$BOX_PORT/livez || true")"
  ready="$(ssh_box "curl -s -o /dev/null -w '%{http_code}' --max-time 4 http://localhost:$BOX_PORT/readyz || true")"
  echo "  attempt $i: livez=$live readyz=$ready"
  if [[ "$live" == "200" && "$ready" == "200" ]]; then ok=1; break; fi
  sleep 2
done
active="$(ssh_box "systemctl --user is-active $BOX_SERVICE || true" | tr -d '[:space:]')"
nrestarts="$(ssh_box "systemctl --user show $BOX_SERVICE -p NRestarts --value || true" | tr -d '[:space:]')"
echo "  service: $active  NRestarts=$nrestarts"

if [[ "$ok" != "1" ]]; then
  die "health checks did not go green — inspect: ssh $BOX_SSH journalctl --user -u $BOX_SERVICE -n 80"
fi

step "Deployed $NEW_SHORT to $BOX_SSH"
echo "livez + readyz green, service $active."

#!/bin/bash
# tools/box-gate.sh — run a commit's pre-commit gate on a second host ("the box").
#
# What it does, in one paragraph: the laptop snapshots EXACTLY what it is about to
# commit — `git write-tree` (the index tree T) plus the parents (HEAD, and MERGE_HEAD
# when a merge is in progress) — ships that as a git bundle to a dedicated clone on
# the box, commits it there THROUGH THE REAL pre-commit hook in a throwaway worktree,
# fetches the resulting commit object back, verifies tree and parent identity, and
# only then moves the laptop branch. A box PASS never substitutes for the laptop's
# landing gate: the branch moves to a commit whose tree is byte-identical to
# the tree the laptop staged.
#
# A box run is its own session leader and records its pid, its process group and its
# `ps -o lstart=` identity in $RUNS_DIR/<run-id>/box.pid before it does anything else --
# that record, and nothing else, is what `cancel` uses to find the processes to stop.
#
# Subcommands
#   setup   one-time box preparation: dedicated gate clone (~/src/project-ci/gate-repo),
#           git identity copied from the laptop, real hooks installed, Playwright
#           chromium ready. Idempotent — safe to re-run.
#   doctor  preflight. Prints one line per check ("ok|FAIL|skip <check> <detail>");
#           exits 0 only when no check failed.
#   commit  ship the index tree to the box, commit there, fetch it back, verify, move
#           the branch. The run's throwaway worktree on the box is removed when the run
#           ends — PASS or FAIL — so a finished run leaves no worktree behind; the shipped
#           tree and the box commit stay reachable at refs/box-gate/<run-id> and
#           refs/box-gate/<run-id>-result. --keep keeps the worktree on both ends.
#   cancel  stop a box run that is still in flight: SIGTERM the run's own process groups
#           (the recorded leader's, plus the own group of every live descendant of it),
#           escalate each group that outlives the grace to SIGKILL, then prove nothing is
#           left. A run is started as its OWN session (there is no setsid(1) on macOS, so
#           the launcher calls POSIX::setsid through perl) and writes
#           $RUNS_DIR/<run-id>/box.pid as its first statements, so cancel signals exactly
#           the processes that run created -- never a process chosen by name or argument
#           pattern. The box worktree and refs/box-gate/<run-id> are LEFT in place.
#   prune   reclaim the box worktrees a run left behind. A run now removes its own
#           worktree as it ends, so what is left is an older box-gate's leftovers, a
#           --keep, and a timed-out run. A worktree is removed only when it holds no
#           content off any ref of the gate repo: its directory name matches the run-id
#           shape, its HEAD is reachable from SOME ref (not just main), its index is clean
#           against HEAD or against its own refs/box-gate/<name>, and it has no
#           uncommitted tracked change and no untracked (non-ignored) file. Removals are
#           bounded by BOTH --max-count (keep the newest n) and --max-age-days. A
#           worktree that fails ANY of those is kept and reported, with its reason.
#           Refuses to run at all (non-zero, before any removal) on an unsafe
#           --wt-root, and never removes a path outside --wt-root. --dry-run prints
#           exactly what would be removed and what would be kept and removes nothing.
#
# Usage
#   bash tools/box-gate.sh <setup|doctor|commit|prune> --host <host> [options]
#   bash tools/box-gate.sh cancel <run-id> --host <host>
#
# Options
#   --host <host>            required; may instead be given as $BOX_GATE_HOST
#   --gate-repo <dir>        box gate clone   (default: $HOME/src/project-ci/gate-repo ON THE BOX)
#   --wt-root <dir>          box worktree root (default: $HOME/src/project-ci/gate-wt ON THE BOX)
#   -F, --file <msgfile>     commit message file (commit only, required)
#   --keep                   keep the box worktree after the run ends (commit). By
#                            default the run removes its own worktree on BOTH PASS and
#                            FAIL, because a ref already holds everything it did.
#   --skip-node-modules      skip the node_modules provisioning / playwright
#                            install (both setup and commit). Explicit opt-in only:
#                            the default runs the real thing.
#   --max-count <n>          prune only: keep at least the newest n kept worktrees
#                            (count bound; default 20)
#   --max-age-days <d>       prune only: only a worktree whose directory mtime is at
#                            least d days old is eligible (age bound; default 7)
#   --dry-run                prune only: report what would be removed / kept and
#                            remove nothing
#   -h, --help               this text
#
# Environment
#   BOX_GATE_HOST            default for --host
#   BOX_GATE_SSH             ssh program to use (default "ssh"). The tar transfer and
#                            every remote command go through THIS program, so tests can
#                            substitute a fake.
#   BOX_GATE_DOCTOR_SKIP     space-separated check names to skip in doctor
#                            (ssh gate-repo node npm-cli tmp-space playwright). A
#                            skipped check prints "skip" and is neither ok nor FAIL.
#   BOX_GATE_FAKE_FREE_KB    doctor only: when set, use this value (KiB) as the box's
#                            free space in its temporary directory instead of asking
#                            the box. Test injection for 's >= 12 GiB check.
#   BOX_GATE_WAIT_MIN        whole minutes the client polls the box run's log for its
#                            ^EXIT= line before giving up (default 115; 15 s step, so
#                            460 tries). 115 is the honest worst case for a box gate
#                            (95-115 min) and still fits a 2-hour tools/bounded.js wrapper.
#                            Anything but ^[1-9][0-9]*$ is a usage error before any ssh.
#                            On timeout the client prints the resume recipe and exits 2.
#   BOX_GATE_PRINT_WAIT      test-only: "1" prints "wait-min <n> polls <m>" for the
#                            resolved limit and exits 0 right after validation.
#   BOX_GATE_TEST_FORCE_TIMEOUT
#                            test-only: "1" makes the client's poll give up without
#                            reading the log, so the timeout path is reachable without waiting out
#                            BOX_GATE_WAIT_MIN. Never set outside tests.
#   BOX_GATE_DEDUPE_WAIT_MS  milliseconds the tree-keyed dedupe waits for a gate
#                            already in flight for the same tree before shipping anyway
#                            (default 60000).
#   BOX_GATE_CANCEL_GRACE_S  cancel only: whole seconds (1..600, default 20) to wait for
#                            every target process group to disappear after SIGTERM before
#                            escalating that group to SIGKILL (followed by a 2 s check).
#                            Anything else is a usage error (64) before any ssh.
#
# Exit codes
#   0  committed (branch moved) / setup ok / doctor all-ok / cancel stopped the run (or
#      found nothing of the run's left to stop) / prune ran (even if it removed nothing)
#   1  the box gate FAILed (branch unmoved; the box log's verdict lines are printed) /
#      cancel could not prove the run stopped (the remaining pids are printed)
#   2  refusal: doctor preflight failed, transport/verification failure, unmerged
#      paths, the integration branch, or the tree already has a PASS
#      proof (nothing was shipped; commit locally and the pre-commit hook joins it) /
#      prune refused an unsafe --wt-root (nothing was removed)
#   3  the laptop index or HEAD moved while the box ran — nothing was moved locally and
#      the box commit is kept at refs/box-gate/<runId>-result / cancel found no
#      $RUNS_DIR/<run-id>/box.pid for the run (not started, or a pre-cancel box-gate)
#   64 usage error
#
# Never writes to the box's live ~/src/project — it is only ever cloned FROM.
# Never runs launchctl and never kills processes by pattern.

set -uo pipefail

SCRIPT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
PROG="box-gate"

BOX_HOME=""
GATE_REPO=""
WT_ROOT=""
NM_CACHE=""
RUNS_DIR=""
SSH_PROBE_OK=0
WAIT_MIN=""
POLL_TRIES=""

usage() {
  sed -n '2,118p' "$0" | sed -e 's/^# \{0,1\}//'
}

info() { printf '%s: %s\n' "$PROG" "$*"; }
die()  { printf '%s: %s\n' "$PROG" "$*" >&2; exit 2; }
usage_error() { printf '%s: %s\n' "$PROG" "$*" >&2; usage >&2; exit 64; }

# Single-quote a string for a REMOTE shell (POSIX single-quote escaping). The
# substituted text is never re-expanded locally, so remote `$VAR` stays literal here
# and is expanded on the box.
remote_shq() {
  local s=$1
  s=${s//\'/\'\\\'\'}
  printf "'%s'" "$s"
}

# Minimal JSON string escaping for the literal text this script writes ITSELF
# (sender.json). Backslash first, then the double quote: the reverse order
# would re-escape the backslashes the quote pass just introduced.
json_escape() {
  local s=$1
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  printf '%s' "$s"
}

ssh_run() {
  "$SSH_CMD" "${SSH_OPTS[@]}" -- "$HOST" "$1"
}

# Remove the box worktree a run created, ONCE, on every exit path after the result ref
# exists (cmd_commit's step 5b sets BOX_WT_CLEANUP). It is called from local_run_exit_trap,
# so the fetch/verify `die`s, the "laptop index/HEAD moved" exit 3 and success all clean
# up. A failure to remove is one info warning; it never changes the run's exit code. It is
# a no-op when BOX_WT_CLEANUP is empty (the timeout path, and the "cannot bundle the box
# commit back" die, which are the two cases that keep the worktree) or under --keep.
box_wt_cleanup() {
  [ -n "$BOX_WT_CLEANUP" ] || return 0
  [ "$KEEP" = "1" ] && return 0
  ssh_run "git -C $(remote_shq "$GATE_REPO") worktree remove --force $(remote_shq "$BOX_WT_CLEANUP")" >/dev/null 2>&1 \
    || info "warning: could not remove the box worktree $HOST:$BOX_WT_CLEANUP"
  return 0
}

# ── arguments ────────────────────────────────────────────────────────────────────

SUB=""
HOST="${BOX_GATE_HOST:-}"
GATE_REPO_OPT=""
WT_ROOT_OPT=""
MSG_FILE=""
RUN_ID_ARG=""
KEEP=0
SKIP_NM=0
PRUNE_MAX_COUNT=""
PRUNE_MAX_AGE_DAYS=""
PRUNE_DRY_RUN=0

while [ $# -gt 0 ]; do
  case "$1" in
    setup|doctor|commit|cancel|prune)
      [ -z "$SUB" ] || usage_error "only one subcommand is allowed (got '$SUB' and '$1')"
      SUB="$1"; shift ;;
    --host)
      [ $# -ge 2 ] || usage_error "--host needs a value"
      HOST="$2"; shift 2 ;;
    --gate-repo)
      [ $# -ge 2 ] || usage_error "--gate-repo needs a value"
      GATE_REPO_OPT="$2"; shift 2 ;;
    --wt-root)
      [ $# -ge 2 ] || usage_error "--wt-root needs a value"
      WT_ROOT_OPT="$2"; shift 2 ;;
    -F|--file)
      [ $# -ge 2 ] || usage_error "$1 needs a value"
      MSG_FILE="$2"; shift 2 ;;
    --max-count)
      [ $# -ge 2 ] || usage_error "--max-count needs a value"
      PRUNE_MAX_COUNT="$2"; shift 2 ;;
    --max-age-days)
      [ $# -ge 2 ] || usage_error "--max-age-days needs a value"
      PRUNE_MAX_AGE_DAYS="$2"; shift 2 ;;
    --dry-run)
      PRUNE_DRY_RUN=1; shift ;;
    --keep)
      KEEP=1; shift ;;
    --skip-node-modules)
      SKIP_NM=1; shift ;;
    -h|--help)
      usage; exit 0 ;;
    -*)
      usage_error "unknown argument: $1" ;;
    *)
      # The one bare positional a subcommand takes: `cancel <run-id>`. Every other
      # subcommand still refuses it (today's behaviour, unchanged).
      [ "$SUB" = "cancel" ] || usage_error "unknown argument: $1"
      [ -z "$RUN_ID_ARG" ] || usage_error "cancel takes one run id (got '$RUN_ID_ARG' and '$1')"
      RUN_ID_ARG="$1"; shift ;;
  esac
done

[ -n "$SUB" ] || { usage >&2; exit 64; }
[ -n "$HOST" ] || usage_error "--host <host> is required (or set BOX_GATE_HOST)"

# prune's bounds. Validated ONCE, here, before any ssh — a bad value must never reach a
# half-started prune that could already have deleted a worktree. The count bound keeps at
# least the newest N (>= 1); the age bound is whole days (>= 0), and 0 means "no worktree
# is too young to reclaim".
PRUNE_MAX_COUNT="${PRUNE_MAX_COUNT:-20}"
PRUNE_MAX_AGE_DAYS="${PRUNE_MAX_AGE_DAYS:-7}"
if [ "$SUB" = "prune" ]; then
  if ! [[ "$PRUNE_MAX_COUNT" =~ ^[0-9]+$ ]] || [ "$PRUNE_MAX_COUNT" -lt 1 ]; then
    usage_error "--max-count must be a positive whole number (got '$PRUNE_MAX_COUNT')"
  fi
  if ! [[ "$PRUNE_MAX_AGE_DAYS" =~ ^[0-9]+$ ]]; then
    usage_error "--max-age-days must be a whole number of days (got '$PRUNE_MAX_AGE_DAYS')"
  fi
fi

# cancel <run-id>: the id is the run's own directory name on the box, minted by cmd_commit
# as `date -u +%Y%m%dT%H%M%SZ-<pid>` (step 3). Validated here, ONCE, before any ssh -- a
# path-shaped or empty id must never reach a remote command line.
if [ "$SUB" = "cancel" ]; then
  [ -n "$RUN_ID_ARG" ] || usage_error "cancel requires a run id: bash tools/box-gate.sh cancel <run-id> --host <host>"
  if ! [[ "$RUN_ID_ARG" =~ ^[0-9]{8}T[0-9]{6}Z-[0-9]+$ ]]; then
    usage_error "not a box-gate run id: '$RUN_ID_ARG' (expected YYYYMMDDTHHMMSSZ-<pid>)"
  fi
fi

# cancel's grace: how long a target process group may take to die on SIGTERM before that
# group is SIGKILLed. Validated ONCE, here, before any ssh (same rule as BOX_GATE_WAIT_MIN:
# a bad value must never reach a half-started cancel).
CANCEL_GRACE_S=20
if [ "$SUB" = "cancel" ]; then
  if [ -n "${BOX_GATE_CANCEL_GRACE_S+x}" ]; then
    CANCEL_GRACE_S="$BOX_GATE_CANCEL_GRACE_S"
  fi
  if ! [[ "$CANCEL_GRACE_S" =~ ^[0-9]+$ ]] || [ "$CANCEL_GRACE_S" -lt 1 ] || [ "$CANCEL_GRACE_S" -gt 600 ]; then
    usage_error "BOX_GATE_CANCEL_GRACE_S must be an integer number of seconds 1..600 (got '$CANCEL_GRACE_S')"
  fi
fi

# BOX_GATE_WAIT_MIN: the client's poll budget, in whole minutes. Validated ONCE, here,
# before any ssh — a bad value must never reach a half-started run. The 15 s step is
# fixed, so the try count is derived (WAIT_MIN * 4).
if [ -n "${BOX_GATE_WAIT_MIN+x}" ]; then
  WAIT_MIN="$BOX_GATE_WAIT_MIN"
else
  WAIT_MIN=115
fi
if ! [[ "$WAIT_MIN" =~ ^[1-9][0-9]*$ ]]; then
  usage_error "BOX_GATE_WAIT_MIN must be a positive whole number of minutes (got '$WAIT_MIN')"
fi
POLL_TRIES=$((WAIT_MIN * 4))

# How long the dedupe waits for a gate already IN FLIGHT for this exact tree
# before it gives up and ships the box run anyway. Seconds-ish milliseconds, bounded and small: the
# box gate is the long pole, so joining is a bonus, never a reason to block a lane for an hour.
# Tests shorten it; the default is one minute.
DEDUPE_WAIT_MS="${BOX_GATE_DEDUPE_WAIT_MS:-60000}"
if ! [[ "$DEDUPE_WAIT_MS" =~ ^[0-9]+$ ]]; then
  usage_error "BOX_GATE_DEDUPE_WAIT_MS must be a whole number of milliseconds (got '$DEDUPE_WAIT_MS')"
fi

if [ "${BOX_GATE_PRINT_WAIT:-}" = "1" ]; then
  info "wait-min $WAIT_MIN polls $POLL_TRIES"
  exit 0
fi

SSH_CMD="${BOX_GATE_SSH:-ssh}"
SSH_OPTS=(-o ConnectTimeout=8 -o BatchMode=yes)

# Resolve the box's HOME once so every remote value can be single-quoted safely
# (a literal `$HOME` inside single quotes would never expand on the box).
resolve_box_paths() {
  local out
  out="$("$SSH_CMD" "${SSH_OPTS[@]}" -- "$HOST" 'printf %s "$HOME"' 2>/dev/null)"
  if [ $? -ne 0 ] || [ -z "$out" ]; then
    SSH_PROBE_OK=0
    BOX_HOME="${BOX_HOME:-$HOME}"
  else
    SSH_PROBE_OK=1
    BOX_HOME="$out"
  fi
  GATE_REPO="${GATE_REPO_OPT:-$BOX_HOME/src/project-ci/gate-repo}"
  WT_ROOT="${WT_ROOT_OPT:-$BOX_HOME/src/project-ci/gate-wt}"
  NM_CACHE="$BOX_HOME/src/project-ci/nm-cache"
  RUNS_DIR="$BOX_HOME/src/project-ci/gate-runs"
  return $(( 1 - SSH_PROBE_OK ))
}

# ── doctor ─────────────────────────────────────────────────────────────────

run_doctor() {
  local fails=0
  local skip=" ${BOX_GATE_DOCTOR_SKIP:-} "
  local out box_node box_node_ver laptop_node laptop_ver free_kb need_kb=12582912
  local free_src detail

  is_skipped() { case "$skip" in *" $1 "*) return 0 ;; *) return 1 ;; esac; }
  emit() { printf '%s %s %s\n' "$1" "$2" "$3"; }

  resolve_box_paths

  # 1. ssh reachable
  if is_skipped ssh; then
    emit skip ssh "(BOX_GATE_DOCTOR_SKIP)"
  elif [ "$SSH_PROBE_OK" = "1" ]; then
    emit ok ssh "$HOST reachable via $SSH_CMD"
  else
    emit FAIL ssh "cannot run '$SSH_CMD' against $HOST (ConnectTimeout=8, BatchMode=yes)"
    fails=$((fails + 1))
  fi

  # 2. gate clone present with hooks installed
  if is_skipped gate-repo; then
    emit skip gate-repo "(BOX_GATE_DOCTOR_SKIP)"
  else
    out="$(ssh_run "if [ -d $(remote_shq "$GATE_REPO")/.git ]; then d=\"\$(git -C $(remote_shq "$GATE_REPO") rev-parse --git-common-dir)\"; case \"\$d\" in /*) : ;; *) d=$(remote_shq "$GATE_REPO")/\$d ;; esac; if [ -e \"\$d/hooks/pre-commit\" ]; then printf 'OK %s' \"\$d\"; else printf 'NO_HOOKS %s' \"\$d\"; fi; else printf 'NO_REPO'; fi" 2>/dev/null)"
    case "$out" in
      OK\ *)    emit ok gate-repo "${out#OK } (hooks installed)" ;;
      NO_HOOKS\ *) emit FAIL gate-repo "${out#NO_HOOKS } has no hooks/pre-commit — run: box-gate.sh setup"; fails=$((fails + 1)) ;;
      NO_REPO)  emit FAIL gate-repo "$GATE_REPO missing — run: box-gate.sh setup"; fails=$((fails + 1)) ;;
      *)        emit FAIL gate-repo "cannot inspect $GATE_REPO on $HOST"; fails=$((fails + 1)) ;;
    esac
  fi

  # Resolve the box's pinned node once (used by the node and npm-cli checks).
  out="$(ssh_run "cd $(remote_shq "$GATE_REPO") 2>/dev/null && nb=\"\$(bash tools/node-bin.sh)\" && printf '%s\n' \"\$nb\" && \"\$nb\" -v" 2>/dev/null)"
  box_node="$(printf '%s\n' "$out" | sed -n 1p)"
  box_node_ver="$(printf '%s\n' "$out" | sed -n 2p)"
  laptop_node="$(bash "$SCRIPT_ROOT/tools/node-bin.sh" 2>/dev/null || true)"
  laptop_ver=""
  if [ -n "$laptop_node" ]; then
    laptop_ver="$("$laptop_node" -v 2>/dev/null || true)"
  fi

  # 3. box node resolves through tools/node-bin.sh and matches the laptop's pin
  if is_skipped node; then
    emit skip node "(BOX_GATE_DOCTOR_SKIP)"
  elif [ -z "$box_node" ] || [ -z "$box_node_ver" ]; then
    emit FAIL node "tools/node-bin.sh did not resolve in $GATE_REPO on $HOST"
    fails=$((fails + 1))
  elif [ "$box_node_ver" != "$laptop_ver" ]; then
    emit FAIL node "box $box_node_ver ($box_node) != laptop $laptop_ver ($laptop_node)"
    fails=$((fails + 1))
  else
    emit ok node "$box_node ($box_node_ver)"
  fi

  # 4. npm-cli.js next to that node
  if is_skipped npm-cli; then
    emit skip npm-cli "(BOX_GATE_DOCTOR_SKIP)"
  else
    detail=""
    if [ -n "$box_node" ]; then
      detail="$(ssh_run "$NPM_CLI_FN; npm_cli_for $(remote_shq "$box_node")" 2>/dev/null || true)"
    fi
    if [ -n "$detail" ]; then
      emit ok npm-cli "$detail"
    else
      emit FAIL npm-cli "no npm-cli.js for ${box_node:-<unknown node>} (co-located or Homebrew prefix) on $HOST"
      fails=$((fails + 1))
    fi
  fi

  # 5. >= 12 GiB free in the box's temporary directory (so the 3 GiB test runs, not skips)
  if is_skipped tmp-space; then
    emit skip tmp-space "(BOX_GATE_DOCTOR_SKIP)"
  else
    free_src=""
    if [ -n "${BOX_GATE_FAKE_FREE_KB:-}" ]; then
      free_kb="$BOX_GATE_FAKE_FREE_KB"
      free_src=" (BOX_GATE_FAKE_FREE_KB)"
    else
      free_kb="$(ssh_run "df -Pk \"\$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null || printf '%s' \"\${TMPDIR:-/tmp}\")\" | awk 'NR==2 {print \$4}'" 2>/dev/null)"
    fi
    case "$free_kb" in
      ''|*[!0-9]*)
        emit FAIL tmp-space "cannot read free space in the box tmpdir${free_src}"
        fails=$((fails + 1)) ;;
      *)
        if [ "$free_kb" -ge "$need_kb" ]; then
          emit ok tmp-space "$((free_kb / 1048576)) GiB free in tmpdir (>= 12 GiB)$free_src"
        else
          emit FAIL tmp-space "$((free_kb / 1048576)) GiB free in tmpdir (< 12 GiB)$free_src"
          fails=$((fails + 1))
        fi ;;
    esac
  fi

  # 6. Playwright chromium cache present
  if is_skipped playwright; then
    emit skip playwright "(BOX_GATE_DOCTOR_SKIP)"
  elif ssh_run "for d in \"\${PLAYWRIGHT_BROWSERS_PATH:-}\" \"\$HOME/Library/Caches/ms-playwright\" \"\$HOME/.cache/ms-playwright\"; do [ -n \"\$d\" ] && ls -d \"\$d/chromium-\"* >/dev/null 2>&1 && exit 0; done; exit 1" 2>/dev/null; then
    emit ok playwright "chromium cache present (PLAYWRIGHT_BROWSERS_PATH, ~/Library/Caches or ~/.cache ms-playwright)"
  else
    emit FAIL playwright "no ms-playwright/chromium-* (PLAYWRIGHT_BROWSERS_PATH, ~/Library/Caches, ~/.cache) on $HOST — run: box-gate.sh setup"
    fails=$((fails + 1))
  fi

  # Informational: which machine, how loaded.
  emit info macos "$(ssh_run 'sw_vers -productVersion 2>/dev/null || uname -sr' 2>/dev/null)"
  emit info uptime "$(ssh_run 'uptime' 2>/dev/null)"

  [ "$fails" -eq 0 ]
}

# the npm CLI for a resolved node. The notarized runtime ships it co-located
# (<root>/lib/node_modules/npm); a Homebrew Cellar node does not -- Homebrew installs npm
# under its prefix (/opt/homebrew/lib/node_modules/npm), the part of the path before /Cellar/.
# shellcheck disable=SC2016
NPM_CLI_FN='npm_cli_for() { local n="$1" c; for c in "$(dirname "$(dirname "$n")")/lib/node_modules/npm/bin/npm-cli.js" "${n%%/Cellar/*}/lib/node_modules/npm/bin/npm-cli.js"; do [ -f "$c" ] && { printf "%s\n" "$c"; return 0; }; done; return 1; }'

# the ONE node_modules provisioning rule, prepended to BOTH box-side scripts below (setup and
# commit) exactly like NPM_CLI_FN. It provisions every tree the gate's OWN deps phase checks: the list
# is READ from the tree being provisioned (its own tools/lib-tree-subs.sh -> tools/deps-doctor.js
# TREE_SUBS), never a hand-kept copy. A hand-kept copy drifts, and a tree that drifts out of the list
# fails a deps phase it never had a chance to pass:
#   deps: materialize <sub> skipped (source-absent)
#   deps: <sub> FAIL missing <dep> (wanted <spec>)
# Rules: the list is ctm_load_tree_subs (tools/lib-tree-subs.sh), and a tree whose list
# cannot be read is FATAL (never a silent "no trees to provision"); a sub with no package-lock.json
# is SKIPPED, `npm ci` only and never `npm install`. Needs NODE_BIN, NPM_CLI and CLONE_CP from the
# caller (both scripts set all three before they call this).
#
# Shell: bash 3.2 (macOS /bin/bash) -- no mapfile, no associative arrays. The `cd` (restored on every
# path) keeps the sourcing spelling a BARE repo-root token, which is the one the oss export rewrites
# (tools/ -> tools/) -- a `$WT/bin/...` prefix names no root variable that exporter knows.
NODE_MODULES_FN=$(cat <<'BOXDEPS'
provision_tree_node_modules() {
  local tree="$1" cache_root="$2" saved sub dir sha cache
  saved="$PWD"
  cd "$tree" 2>/dev/null || { echo "box-gate: cannot enter $tree to read its dependency tree list" >&2; return 1; }
  if ! . tools/lib-tree-subs.sh || ! ctm_load_tree_subs "$tree"; then
    echo "box-gate: cannot read the dependency tree list ($tree/bin/lib-tree-subs.sh -> $tree/bin/deps-doctor.js TREE_SUBS) -- refusing to provision no trees at all" >&2
    cd "$saved" 2>/dev/null || true
    return 1
  fi
  for sub in "${CTM_TREE_SUBS[@]}"; do
    dir="$tree${sub:+/$sub}"
    [ -f "$dir/package-lock.json" ] || continue
    sha="$("$NODE_BIN" -e 'const c=require("crypto"),f=require("fs");process.stdout.write(c.createHash("sha256").update(f.readFileSync(process.argv[1])).digest("hex"))' "$dir/package-lock.json")"
    cache="$cache_root/$sha"
    if [ -d "$cache/node_modules" ]; then
      rm -rf "$dir/node_modules"
      "${CLONE_CP[@]}" "$cache/node_modules" "$dir/node_modules"
    else
      mkdir -p "$cache"
      ( cd "$dir" && "$NODE_BIN" "$NPM_CLI" ci )
      rm -rf "$cache/node_modules"
      "${CLONE_CP[@]}" "$dir/node_modules" "$cache/node_modules"
    fi
  done
  cd "$saved" 2>/dev/null || true
  return 0
}
BOXDEPS
)

cmd_doctor() {
  if run_doctor; then
    info "doctor: all checks ok on $HOST"
    exit 0
  fi
  info "doctor: FAILED on $HOST"
  exit 2
}

# ── setup ────────────────────────────────────────────────────────────────────────

cmd_setup() {
  resolve_box_paths || die "cannot reach $HOST via '$SSH_CMD'"
  local name email skip_flag setup_script cmd
  name="$(git config user.name 2>/dev/null || true)"
  email="$(git config user.email 2>/dev/null || true)"
  [ -n "$name" ] || die "laptop git config user.name is not set"
  [ -n "$email" ] || die "laptop git config user.email is not set"
  skip_flag=0
  [ "$SKIP_NM" = "1" ] && skip_flag=1

  info "setup: $HOST (HOME=$BOX_HOME)"
  info "setup: gate repo $GATE_REPO"

  setup_script=$(cat <<'BOXSETUP'
set -uo pipefail
if cp --version >/dev/null 2>&1; then CLONE_CP=(cp -R --reflink=auto); else CLONE_CP=(cp -cR); fi
GATE_REPO=$1; NAME=$2; EMAIL=$3; SKIP_NM=$4
(
  set -e
  if [ ! -d "$GATE_REPO/.git" ]; then
    mkdir -p "$(dirname "$GATE_REPO")"
    # Read-only use of the box's own checkout: clone FROM it, never into it.
    git clone -q "$HOME/src/project" "$GATE_REPO"
  fi
  git -C "$GATE_REPO" config user.name "$NAME"
  git -C "$GATE_REPO" config user.email "$EMAIL"
  # the box's install-hooks.sh calls a bare
  # `node`; a non-login ssh PATH has none, so put the pinned runtime first explicitly.
  NODE_BIN="$(cd "$GATE_REPO" && bash tools/node-bin.sh)"
  export PATH="$(dirname "$NODE_BIN"):$PATH"
  ( cd "$GATE_REPO" && bash tools/install-hooks.sh )
  if [ "$SKIP_NM" != "1" ]; then
    NPM_CLI="$(npm_cli_for "$NODE_BIN")" || { echo "box-gate: no npm-cli.js for $NODE_BIN" >&2; exit 1; }
    # the same rule the commit path uses (provision_tree_node_modules, prepended above) over
    # the tree being gated -- every TREE_SUBS entry with a package-lock.json, lockfile-sha-keyed.
    provision_tree_node_modules "$GATE_REPO" "$HOME/src/project-ci/nm-cache"
    # The browser goes to every provisioned tree that carries playwright (CTM in tools), found from
    # the same list -- never a project directory named here: the oss export renames them, and a
    # literal project path made the exported setup fail (`cd: ... No such file`). A gate
    # list with no playwright anywhere is a broken setup, not a skip.
    PW_TREES=0
    for sub in "${CTM_TREE_SUBS[@]}"; do
      dir="$GATE_REPO${sub:+/$sub}"
      [ -e "$dir/node_modules/.bin/playwright" ] || continue
      ( cd "$dir" && "$NODE_BIN" node_modules/.bin/playwright install chromium )
      PW_TREES=$((PW_TREES + 1))
    done
    [ "$PW_TREES" -gt 0 ] || { echo "box-gate: no tree in the gate's dependency list (TREE_SUBS) carries node_modules/.bin/playwright" >&2; exit 1; }
  fi
)
rc=$?
echo EXIT=$rc
exit $rc
BOXSETUP
)
  setup_script="$NODE_MODULES_FN"$'\n'"$NPM_CLI_FN"$'\n'"$setup_script"

  cmd="bash -c $(remote_shq "$setup_script") box-gate-setup $(remote_shq "$GATE_REPO") $(remote_shq "$name") $(remote_shq "$email") $(remote_shq "$skip_flag")"
  if ssh_run "$cmd"; then
    info "setup: done on $HOST"
    exit 0
  fi
  info "setup: FAILED on $HOST"
  exit 2
}

# ── commit ───────────────────────────────────────────────────────────────────────

# The recovery recipe printed when the client's poll (step 5) runs out. The gate KEEPS
# RUNNING on the box and its commit is real, so this prints every value an operator needs
# to wait for its EXIT= line and, on EXIT=0, to fetch the box commit back exactly the way
# step 5b does. All of it goes to stderr (the run may be scripted; stderr is where die
# writes). Arguments mirror cmd_commit's own state at that moment.
print_resume_recipe() {
  local run_id="$1" run_dir="$2" wt="$3" t="$4" p1="$5" p2="$6" branch="$7"
  local result_ref="refs/box-gate/$run_id-result"
  local parents="$p1"
  [ -n "$p2" ] && parents="$p1 $p2"

  info "TIMEOUT: the box gate keeps running on $HOST - run $run_id" >&2
  info "  remote run dir: $run_dir" >&2
  info "  run log:        $run_dir/run.log" >&2
  info "  wait until:     ssh $HOST \"grep -m1 '^EXIT=' $run_dir/run.log\" prints a line" >&2
  info "  stop it:        tools/box-gate.sh cancel $run_id --host $HOST   # SIGTERM the run's groups, SIGKILL after the grace" >&2
  info "  EXIT=0: the box commit is HEAD of the box worktree $wt - fetch it back exactly as step 5b does:" >&2
  info "    ssh $HOST 'git -C $GATE_REPO update-ref $result_ref \"\$(git -C $wt rev-parse HEAD)\"'" >&2
  info "    ssh $HOST 'git -C $GATE_REPO bundle create $run_dir/r.bundle $result_ref --not $parents'" >&2
  info "    ssh $HOST cat $run_dir/r.bundle > r.bundle" >&2
  info "    git fetch --no-tags r.bundle $result_ref:$result_ref" >&2
  info "    c1=\$(git rev-parse $result_ref)" >&2
  info "    test \"\$(git rev-parse \"\$c1^{tree}\")\" = $t                    # tree must be the shipped tree" >&2
  info "    test \"\$(git rev-list --parents -n1 \"\$c1\")\" = \"\$c1 $parents\"    # parents must be the shipped parents" >&2
  info "    git update-ref refs/heads/$branch \"\$c1\" $p1" >&2
  info "    git merge --quit                                          # only if the shipped index was a merge (second parent: ${p2:-none})" >&2
  info "  EXIT=<anything else>: the gate FAILED - branch $branch stays where it is." >&2
}

# ── the LOCAL run record for a BOX run ───────────────────────────────────────────
#
# A box run used to be invisible locally until it exited: this client polled only for
# the remote `^EXIT=` line, so a gate that died at minute 7 was reported at minute 115.
# The fix is the same one tools/test-gate.sh applies to a LOCAL gate: one durable run
# record under ${XDG_STATE_HOME:-$HOME/.local/state}/ctm-memda/gate-runs/<runId>/, owned
# by the sender's CLAUDE_CODE_SESSION_ID (tools/gate-run-record.js reads the owner itself;
# CTM_SESSION_ID is never a fallback), whose failing.json wakes that session as soon as
# the FIRST terminal phase FAIL lands -- while the remote gate keeps collecting its full
# failure set (the commit path never passes the fail-fast flag).
#
# ADVISORY, like every other record call site (the same shape as tools/test-gate.sh): each
# call is best-effort, a failure is one `[test-gate] run-record: <code>` line on stderr
# from the library, and box-gate's own exit codes, stdout and behaviour never change. If
# the record cannot be started, LOCAL_RUN_DIR stays empty and every later record call is
# a no-op -- exactly today's behaviour plus nothing.
LOCAL_RUN_NODE=""
LOCAL_RUN_ID=""
LOCAL_RUN_DIR=""
LOCAL_RUN_FINISHED=0
LOCAL_RUN_FAILING=0
LOCAL_RUN_TIMEOUT=0
TRAP_TMP_DIR=""
# The box worktree this run created, removed once from the EXIT trap on every path after
# the result ref exists (cmd_commit step 5b). Empty until then, so the timeout path (the
# box is still running) and the "cannot bundle the box commit back" die never remove it.
BOX_WT_CLEANUP=""

# The laptop's pinned node, resolved ONCE (tools/node-bin.sh is this repo's only owner of
# that decision). Empty when it cannot be resolved: every record call is skipped.
resolve_local_run_node() {
  local n=""
  if [ -x "$SCRIPT_ROOT/tools/node-bin.sh" ]; then
    n="$(bash "$SCRIPT_ROOT/tools/node-bin.sh" 2>/dev/null || true)"
  fi
  if [ -z "$n" ]; then
    n="$(command -v node 2>/dev/null || true)"
  fi
  LOCAL_RUN_NODE="$n"
  return 0
}

# One gate-run-record.js invocation. stdout is the caller's (the CLI prints one JSON
# line); a non-zero exit is swallowed here and never reaches box-gate's exit code.
local_run_record() {
  [ -n "$LOCAL_RUN_NODE" ] || return 0
  "$LOCAL_RUN_NODE" "$SCRIPT_ROOT/tools/gate-run-record.js" "$@" || true
  return 0
}

# one record per box run, before the transfer. `start` prints
# {"runId":..,"runDir":..}; both fields are parsed with node (never sed) so a path
# with a character the shell likes and JSON does not still round-trips.
local_run_start() {
  local gate_tmp="$1" json="" run_id="" run_dir=""
  [ -n "$LOCAL_RUN_NODE" ] || return 0
  json="$(local_run_record start --mode box-commit --gate-tmp "$gate_tmp" --pid $$)"
  [ -n "$json" ] || return 0
  run_id="$("$LOCAL_RUN_NODE" -e 'try { process.stdout.write(String((JSON.parse(process.argv[1]) || {}).runId || "")); } catch (error) { /* no parse: no run id */ }' "$json" 2>/dev/null || true)"
  run_dir="$("$LOCAL_RUN_NODE" -e 'try { process.stdout.write(String((JSON.parse(process.argv[1]) || {}).runDir || "")); } catch (error) { /* no parse: no run dir */ }' "$json" 2>/dev/null || true)"
  [ -n "$run_dir" ] || return 0
  LOCAL_RUN_ID="$run_id"
  LOCAL_RUN_DIR="$run_dir"
  return 0
}

# relay the REMOTE gate's first `[test-gate] failing: phase=<p> rc=<n>` line
# into this local record, ONCE (the flag; the library is first-writer-wins anyway, but
# one call means one node process per run). `log_ref` is the reference an operator -- and
# the woken agent -- reads: "<host>:<remote run dir>/run.log".
local_run_mark_failing() {
  local phase="$1" rc="$2" log_ref="$3"
  [ -n "$LOCAL_RUN_DIR" ] || return 0
  [ "$LOCAL_RUN_FAILING" = "1" ] && return 0
  LOCAL_RUN_FAILING=1
  local_run_record failing --run-dir "$LOCAL_RUN_DIR" --run-id "$LOCAL_RUN_ID" --phase "$phase" --rc "$rc" --log "$log_ref" >/dev/null
  return 0
}

# completed.json on EVERY exit path. One guard, so no path can miss it and
# none can write it twice. Verdict from the client's own exit code: 0 PASS, 3
# INCONCLUSIVE (nothing moved locally), everything else FAIL -- except the poll timeout,
# which is INCONCLUSIVE with reason `box-timeout` (the box gate is still running; its
# verdict is not this client's to claim).
local_run_finish() {
  local exit_code="$1" verdict="$2"
  shift 2
  [ "$LOCAL_RUN_FINISHED" = "1" ] && return 0
  LOCAL_RUN_FINISHED=1
  [ -n "$LOCAL_RUN_DIR" ] || return 0
  local reason_args=() reason
  for reason in "$@"; do
    [ -n "$reason" ] || continue
    reason_args+=(--reason "$reason")
  done
  local_run_record finish --run-dir "$LOCAL_RUN_DIR" --run-id "$LOCAL_RUN_ID" --exit "$exit_code" --verdict "$verdict" ${reason_args[@]+"${reason_args[@]}"} >/dev/null
  return 0
}

# The single EXIT trap: the record's completed.json AND the staging-dir cleanup, so no
# exit path (die/0/1/3/2) can reach one without the other. `local rc=$?` must stay the
# first statement -- the trap's own commands would otherwise overwrite the status.
local_run_exit_trap() {
  local rc=$?
  local verdict="FAIL"
  local reasons=()
  case "$rc" in
    0) verdict="PASS" ;;
    3) verdict="INCONCLUSIVE" ;;
  esac
  if [ "$LOCAL_RUN_TIMEOUT" = "1" ]; then
    verdict="INCONCLUSIVE"
    reasons=("box-timeout")
  fi
  local_run_finish "$rc" "$verdict" ${reasons[@]+"${reasons[@]}"}
  # The tree-keyed RUN RECORD this run published at start is CLOSED here, on
  # every exit path, so a `check` in another worktree never waits on a run that is already over.
  box_run_record_finish "$verdict"
  # The run's own box worktree, removed ONCE on every path after the result ref exists: the
  # fetch/verify `die`s, the "laptop index/HEAD moved" exit 3, and success. A no-op on every
  # earlier exit (the timeout, the un-bundlable box commit) and under --keep.
  box_wt_cleanup
  if [ -n "$TRAP_TMP_DIR" ]; then
    rm -rf "$TRAP_TMP_DIR"
  fi
  return 0
}

# ── the tree-keyed gate dedupe + JSON run record ─────────────────────────────────
#
# Two jobs, both in tools/gate-dedupe.js so they are unit-testable without ssh:
#   * `check`  BEFORE anything is shipped: a tree that already has a PASS proof, or a gate in
#              flight, is joined instead of being gated a second time ("three same-commit
#              gates"). Nothing is created when the answer is `join` -- in particular no new run
#              directory.
#   * `record` the run this client starts, next to the local run dir, as
#              {runId, tree, tip, branch, host, pid, startedAtMs, endedAtMs, verdict} -- opened
#              before the transfer and closed by the EXIT trap, so the next asker can see it.
#
# ADVISORY, exactly like the local run record: a dedupe helper that cannot answer leaves the box
# gate running as it always did, and a record that cannot be written never changes an exit code.
GATE_DEDUPE=""
[ -f "$SCRIPT_ROOT/tools/gate-dedupe.js" ] && GATE_DEDUPE="$SCRIPT_ROOT/tools/gate-dedupe.js"
# The pid the run record is keyed on: THIS client, which owns the run for its whole life.
BOX_RUN_RECORD_DIR=""

box_run_record() {
  [ -n "$GATE_DEDUPE" ] || return 0
  [ -n "$LOCAL_RUN_NODE" ] || resolve_local_run_node
  [ -n "$LOCAL_RUN_NODE" ] || return 0
  [ -n "$BOX_RUN_RECORD_DIR" ] || return 0
  "$LOCAL_RUN_NODE" "$GATE_DEDUPE" record --dir "$BOX_RUN_RECORD_DIR" --pid $$ "$@" || true
  return 0
}

box_run_record_start() {
  local tree="$1" tip="$2" branch="$3" run_id="$4" host=""
  host="$(hostname -s 2>/dev/null || hostname 2>/dev/null || printf 'unknown')"
  box_run_record --run-id "$run_id" --tree "$tree" --tip "$tip" --branch "$branch" --host "$host" >/dev/null
  return 0
}

box_run_record_finish() {
  local verdict="$1"
  [ -n "$BOX_RUN_RECORD_DIR" ] || return 0
  box_run_record --verdict "$verdict" --ended-at-ms "$(date +%s)000" >/dev/null
  return 0
}

# the sender ledger entry that lands in the remote run dir beside the bundle.
# The box-side path is derived from run_id on the box; nothing here is re-derived, so a
# clock skew between the two machines cannot make the sender un-findable.
write_sender_json() {
  local dir="$1" host sid
  host="$(hostname -s 2>/dev/null || hostname 2>/dev/null || printf 'unknown')"
  sid="${CLAUDE_CODE_SESSION_ID:-}"
  # umask 077 in a subshell: the temp file is 0600 from creation, never chmod'd after.
  ( umask 077; printf '{"schemaVersion":1,"senderHost":"%s","senderSessionId":"%s","senderPid":%s,"sentAtMs":%s}\n' \
      "$(json_escape "$host")" "$(json_escape "$sid")" "$$" "$(date +%s)000" > "$dir/sender.json" )
  return 0
}

cmd_commit() {
  local unmerged branch run_id tmp_dir t p1 p2 git_dir c0 wt result_ref
  local box_main bundle not_args cmd i poll_line rc_box c1

  [ -n "$MSG_FILE" ] || usage_error "commit requires -F <message file>"
  [ -f "$MSG_FILE" ] || usage_error "message file not found: $MSG_FILE"

  # Refusals (laptop side, before anything is shipped).
  unmerged="$(git diff --name-only --diff-filter=U)"
  if [ -n "$unmerged" ]; then
    die "refusing: unmerged paths present: $(printf '%s ' $unmerged)"
  fi
  branch="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
  case "$branch" in
    ''|HEAD) die "refusing: HEAD is detached (check out the branch you want the box to commit on)" ;;
    main|master) die "refusing: box-gate does not commit the integration branch ($branch); integration stays 'land submit'" ;;
  esac

  # NEVER gate the same tree twice. This runs before the doctor preflight, the
  # transfer and the run-dir creation, so joining a proof or an in-flight run costs nothing and
  # creates nothing. A dedupe helper that cannot answer (missing, unreadable stores) is
  # `proceed`: the box gate then behaves exactly as it did before this rule existed.
  if [ -n "$GATE_DEDUPE" ]; then
    local dedupe_tree dedupe_common dedupe_rc dedupe_out dedupe_decision dedupe_verdict dedupe_proof
    dedupe_tree="$(git write-tree)"
    dedupe_common="$(git rev-parse --git-common-dir)"
    case "$dedupe_common" in /*) : ;; *) dedupe_common="$(git rev-parse --show-toplevel)/$dedupe_common" ;; esac
    resolve_local_run_node
    if [ -n "$LOCAL_RUN_NODE" ]; then
      dedupe_rc=0
      dedupe_out="$("$LOCAL_RUN_NODE" "$GATE_DEDUPE" check --git-dir "$dedupe_common" --tree "$dedupe_tree" --wait-ms "$DEDUPE_WAIT_MS" 2>&1)" || dedupe_rc=$?
      dedupe_decision="$(printf '%s\n' "$dedupe_out" | sed -n 's/^decision=//p' | tail -1)"
      dedupe_verdict="$(printf '%s\n' "$dedupe_out" | sed -n 's/^verdict=//p' | tail -1)"
      dedupe_proof="$(printf '%s\n' "$dedupe_out" | sed -n 's/^proof_path=//p' | tail -1)"
      if [ "$dedupe_rc" -eq 0 ] && [ "$dedupe_decision" = "join_proof" ]; then
        info "tree $dedupe_tree already has a PASS proof${dedupe_proof:+ ($dedupe_proof)}; joining it — no box run started"
        die "refusing: the tree is already proven; commit locally, the pre-commit hook joins the proof"
      fi
      if [ "$dedupe_rc" -eq 0 ] && [ "$dedupe_decision" = "join_run" ] && [ "$dedupe_verdict" = "PASS" ]; then
        info "a gate for tree $dedupe_tree PASSed while this run waited; joining it — no box run started"
        die "refusing: the tree is already proven by the run just joined; commit locally, the pre-commit hook joins the proof"
      fi
    fi
  fi

  if ! run_doctor; then
    die "doctor preflight failed on $HOST — nothing was sent"
  fi

  run_id="$(date -u +%Y%m%dT%H%M%SZ)-$$"
  t="$(git write-tree)"
  p1="$(git rev-parse HEAD)"
  git_dir="$(git rev-parse --git-dir)"
  p2=""
  if [ -f "$git_dir/MERGE_HEAD" ]; then
    p2="$(tr -d '[:space:]' < "$git_dir/MERGE_HEAD")"
  fi
  c0="$(git commit-tree "$t" -p "$p1" ${p2:+-p "$p2"} -m box-gate-transfer)"
  git update-ref "refs/box-gate/$run_id" "$c0" || die "cannot record the transfer commit"

  info "run $run_id: tree $t parent $p1${p2:+ $p2}"

  tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/box-gate.XXXXXX")" || die "cannot create a temp dir"
  # No temp-file leak on ANY exit path (die/1/3/0): the failure modes keep the
  # BOX worktree for inspection, never the laptop's staging dir. The one EXIT trap also
  # writes the local run record's completed.json -- see local_run_exit_trap.
  TRAP_TMP_DIR="$tmp_dir"
  trap 'local_run_exit_trap' EXIT

  # the LOCAL run record, started before the transfer so the sender's session can
  # be woken by the first remote FAIL. Advisory: a record that cannot be started leaves
  # LOCAL_RUN_DIR empty and every later record call a no-op.
  resolve_local_run_node
  local_run_start "$tmp_dir"
  # Publish the tree-keyed run record beside it, so a gate asked for this same tree
  # while the box runs joins THIS run (tools/gate-dedupe.js `findInflightRun`). Closed by the EXIT
  # trap; empty LOCAL_RUN_DIR (no pinned node) simply means no run record, exactly as before.
  BOX_RUN_RECORD_DIR="$LOCAL_RUN_DIR"
  box_run_record_start "$t" "$p1" "$branch" "$run_id"

  cp "$MSG_FILE" "$tmp_dir/msg.txt" || die "cannot read $MSG_FILE"

  box_main="$(ssh_run "git -C $(remote_shq "$GATE_REPO") rev-parse main" 2>/dev/null || true)"
  if [ -n "$box_main" ] && git rev-parse --verify --quiet "${box_main}^{commit}" >/dev/null 2>&1; then
    git bundle create "$tmp_dir/x.bundle" "refs/box-gate/$run_id" --not "$box_main" >/dev/null \
      || die "cannot create the transfer bundle"
  else
    info "box main ($box_main) not present locally — sending a full bundle"
    git bundle create "$tmp_dir/x.bundle" "refs/box-gate/$run_id" >/dev/null \
      || die "cannot create the transfer bundle"
  fi

  # 3. transfer (3 attempts, 3 s apart). sender.json rides with the bundle
  # into $RUNS_DIR/$run_id/ on the box, so a box run records WHO sent it (the
  # admission ledger's input).
  write_sender_json "$tmp_dir"
  local attempt
  local transferred=0
  for attempt in 1 2 3; do
    if COPYFILE_DISABLE=1 tar -cf - -C "$tmp_dir" x.bundle msg.txt sender.json \
        | "$SSH_CMD" "${SSH_OPTS[@]}" -- "$HOST" "mkdir -p $(remote_shq "$RUNS_DIR/$run_id") && tar -xf - -C $(remote_shq "$RUNS_DIR/$run_id")"; then
      transferred=1
      break
    fi
    [ "$attempt" -lt 3 ] && { info "transfer attempt $attempt failed; retrying in 3 s"; sleep 3; }
  done
  [ "$transferred" = "1" ] || die "cannot transfer the bundle to $HOST"
  local run_dir="$RUNS_DIR/$run_id"

  # 4. box: one detached here-doc'd script so an ssh drop cannot kill the run
  local box_script
  box_script=$(cat <<'BOXSCRIPT'
set -uo pipefail
if cp --version >/dev/null 2>&1; then CLONE_CP=(cp -R --reflink=auto); else CLONE_CP=(cp -cR); fi
RUN_DIR=$1; T=$2; P1=$3; P2=$4; RUN_ID=$5; GATE_REPO=$6; WT_ROOT=$7; NM_CACHE=$8; SKIP_NM=$9; KEEP=${10}
# FIRST statements: the run's own identity, so `cancel` can prove it is stopping THIS run
# and not a stranger that inherited the pid. The launcher put us in a session of our own
# (POSIX::setsid), so pgid == pid and our group holds this run and nothing else; `start` is
# the same `ps -o lstart=` identity the rest of the repo uses (tools/test-broker-context.js
# processStart), read under the same LC_ALL=C TZ=UTC so the two machines cannot disagree.
# Written tmp+mv: a reader never sees half a record.
BOX_PID=$$
BOX_PGID="$(LC_ALL=C TZ=UTC ps -o pgid= -p "$$" 2>/dev/null | tr -d ' ')"
BOX_START="$(LC_ALL=C TZ=UTC ps -o lstart= -p "$$" 2>/dev/null | tr -s ' ' | sed -e 's/^ //' -e 's/ *$//')"
(
  umask 077
  printf 'pid=%s\npgid=%s\nstart=%s\n' "$BOX_PID" "$BOX_PGID" "$BOX_START" > "$RUN_DIR/box.pid.tmp.$$"
)
mv "$RUN_DIR/box.pid.tmp.$$" "$RUN_DIR/box.pid"
# The worktree path is resolved OUTSIDE the subshell: a FAILED gate removes it below, and
# the outer script must be able to see it.
WT="$WT_ROOT/$RUN_ID"
(
  set -e
  REF="refs/box-gate/$RUN_ID"
  cd "$GATE_REPO"
  git fetch "$RUN_DIR/x.bundle" "$REF:$REF"
  mkdir -p "$WT_ROOT"
  git worktree add --detach "$WT" "$P1"
  cd "$WT"
  git read-tree --reset -u "$T"   # index AND working tree = T, so lockfiles/node_modules match what is gated
  if [ -n "$P2" ]; then
    printf '%s\n' "$P2" > "$(git rev-parse --git-dir)/MERGE_HEAD"
  fi
  NODE_BIN="$(bash tools/node-bin.sh)"
  NPM_CLI="$(npm_cli_for "$NODE_BIN")" || { echo "box-gate: no npm-cli.js for $NODE_BIN" >&2; exit 1; }
  # npm lifecycle scripts and the hook call bare `node`; a non-login ssh PATH has none.
  export PATH="$(dirname "$NODE_BIN"):$PATH"
  # provision every tree the gate's deps phase will check, from the GATED TREE's own list
  # (tools/lib-tree-subs.sh, prepended above with the rest of the shared rule) -- never a hand-kept
  # copy, which is how a sub can end up uninstalled while still listed as required.
  if [ "$SKIP_NM" != "1" ]; then
    provision_tree_node_modules "$WT" "$NM_CACHE"
  fi
  MSG="$RUN_DIR/msg.txt"
  if [ -s "$MSG" ] && [ -n "$(tail -c 1 "$MSG")" ]; then printf '\n' >> "$MSG"; fi
  # The host is named by a short hash of its short hostname, never the name itself: a Mac's default
  # hostname embeds its owner's account name, and the commit-msg privacy hook rightly blocks that
  # (a box can pass every gate phase and then have commit-msg refuse the trailer).
  GATE_HOST_LABEL="host-$("$NODE_BIN" -e 'process.stdout.write(require("crypto").createHash("sha256").update(require("os").hostname().split(".")[0]).digest("hex").slice(0, 8))')"
  printf 'Gate-Host: %s macOS %s node %s\n' \
    "$GATE_HOST_LABEL" "$(sw_vers -productVersion 2>/dev/null || uname -r)" "$("$NODE_BIN" -v)" >> "$MSG"
  git commit -F "$MSG"
)
rc=$?
# A run that ends FAILED removes its own throwaway worktree here. PASS and FAIL are the
# only two ends this script has, and each leaves the worktree's content held by a ref: the
# shipped tree T by refs/box-gate/$RUN_ID always, and (on a PASS) the box commit by
# refs/box-gate/$RUN_ID-result. So the worktree holds nothing a ref does not, and it is
# removed -- unless --keep (KEEP=1). A removal failure is a warning and NEVER changes the
# EXIT= value printed below, which must stay the LAST line of this script's output.
if [ "$rc" != "0" ] && [ "$KEEP" != "1" ] \
   && git -C "$GATE_REPO" worktree list --porcelain 2>/dev/null | grep -Fxq "worktree $WT"; then
  if git -C "$GATE_REPO" worktree remove --force "$WT" >/dev/null 2>&1; then
    echo "box-gate: removed failed-run worktree $WT (tree kept at refs/box-gate/$RUN_ID)"
  else
    echo "box-gate: warning: could not remove the failed-run worktree $WT" >&2
  fi
fi
echo EXIT=$rc
BOXSCRIPT
)
  box_script="$NODE_MODULES_FN"$'\n'"$NPM_CLI_FN"$'\n'"$box_script"

  local skip_flag=0
  [ "$SKIP_NM" = "1" ] && skip_flag=1
  # The run is a SESSION LEADER of its own, so its process group holds this run and nothing
  # else -- that is what makes `cancel`'s `kill -TERM -<pgid>` exact. macOS ships no
  # setsid(1); perl ships on both platforms, and POSIX::setsid() is a two-line launcher.
  # nohup execs perl and perl execs bash, so the pid a run records ($RUN_DIR/box.pid) is
  # its leader for the run's whole life. `setsid` failing is fatal, never silent.
  local setsid_launcher
  setsid_launcher="perl -MPOSIX -e $(remote_shq 'POSIX::setsid() or die "box-gate: setsid: $!"; exec @ARGV') --"
  # A box with no perl cannot start a session leader at all: refuse HERE, loudly, instead of
  # leaving the client to poll a run that never began.
  cmd="command -v perl >/dev/null 2>&1 || { echo 'box-gate: perl is required on the box (macOS has no setsid(1))' >&2; exit 1; }; nohup $setsid_launcher bash -c $(remote_shq "$box_script") box-gate-box $(remote_shq "$run_dir") $(remote_shq "$t") $(remote_shq "$p1") $(remote_shq "$p2") $(remote_shq "$run_id") $(remote_shq "$GATE_REPO") $(remote_shq "$WT_ROOT") $(remote_shq "$NM_CACHE") $(remote_shq "$skip_flag") $(remote_shq "$KEEP") > $(remote_shq "$run_dir/run.log") 2>&1 < /dev/null & echo BOX_GATE_STARTED"
  ssh_run "$cmd" >/dev/null || die "cannot start the box gate on $HOST"
  info "box gate started on $HOST (log: $run_dir/run.log)"

  # 5. bounded poll: <= BOX_GATE_WAIT_MIN min (default 115), 15 s step
  # (CLAUDE.md: never an unbounded watcher). ONE ssh per step reads BOTH lines: the run's
  # `^EXIT=` and the FIRST `[test-gate] failing: phase=<p> rc=<n>` line the remote
  # gate prints the moment a phase ends in a terminal FAIL (tools/test-gate.sh). That
  # line is relayed into the local record ONCE, so the sender hears at minute ~7 instead
  # of minute 115 -- while the remote keeps collecting its full failure set.
  [ "${BOX_GATE_TEST_FORCE_TIMEOUT:-}" = "1" ] && POLL_TRIES=0
  rc_box=""
  local poll_out="" poll_fail="" poll_phase="" poll_rc=""
  local poll_saw_exit=0
  for ((i = 0; i < POLL_TRIES; i++)); do
    poll_out="$(ssh_run "grep -m1 '^\[test-gate\] failing: ' $(remote_shq "$run_dir/run.log") 2>/dev/null; grep -m1 '^EXIT=' $(remote_shq "$run_dir/run.log") 2>/dev/null" 2>/dev/null || true)"
    poll_fail=""
    rc_box=""
    poll_saw_exit=0
    # A here-string-free read loop: the here-document keeps this in the CURRENT shell, so
    # the three values it fills survive the loop.
    while IFS= read -r poll_line; do
      case "$poll_line" in
        EXIT=*) poll_saw_exit=1; rc_box="${poll_line#EXIT=}" ;;
        '[test-gate] failing: '*) [ -n "$poll_fail" ] || poll_fail="${poll_line#'[test-gate] failing: '}" ;;
        *) ;;
      esac
    done <<EOF
$poll_out
EOF
    if [ -n "$poll_fail" ]; then
      poll_phase="${poll_fail#phase=}"
      poll_phase="${poll_phase%% *}"
      poll_rc=""
      case "$poll_fail" in
        *' rc='*) poll_rc="${poll_fail#* rc=}"; poll_rc="${poll_rc%% *}" ;;
      esac
      local_run_mark_failing "$poll_phase" "$poll_rc" "$HOST:$run_dir/run.log"
    fi
    [ "$poll_saw_exit" = "1" ] && break
    sleep 15
  done
  # `rc_box` empty is the "no verdict" predicate (a malformed `EXIT=` counts as no verdict),
  # kept so the exit code for that degenerate log is exactly what it was.
  if [ "$poll_saw_exit" != "1" ] || [ -z "$rc_box" ]; then
    # The record says INCONCLUSIVE + box-timeout (local_run_exit_trap): the gate on the
    # box is still running, so its verdict is not this client's to claim.
    LOCAL_RUN_TIMEOUT=1
    print_resume_recipe "$run_id" "$run_dir" "$WT_ROOT/$run_id" "$t" "$p1" "$p2" "$branch"
    die "timed out after $WAIT_MIN min waiting for the box gate; log: $HOST:$run_dir/run.log"
  fi

  if [ "$rc_box" != "0" ]; then
    info "box gate FAILED on $HOST (exit $rc_box); branch $branch unmoved"
    info "box log: $HOST:$run_dir/run.log"
    ssh_run "grep -E '^\[test-gate\] (FAIL|VERDICT)' $(remote_shq "$run_dir/run.log") 2>/dev/null || true" || true
    if [ "$KEEP" = "1" ]; then
      info "kept the box worktree $HOST:$WT_ROOT/$run_id (--keep)"
    else
      info "the box worktree was removed; to inspect the run, recreate it: git -C $GATE_REPO worktree add --detach $WT_ROOT/$run_id refs/box-gate/$run_id"
    fi
    exit 1
  fi

  # 5b. fetch the commit the box made and verify identity with what we shipped
  wt="$WT_ROOT/$run_id"
  result_ref="refs/box-gate/$run_id-result"
  not_args="--not $(remote_shq "$p1")"
  [ -n "$p2" ] && not_args="$not_args $(remote_shq "$p2")"
  ssh_run "set -e; C1=\"\$(git -C $(remote_shq "$wt") rev-parse HEAD)\"; git -C $(remote_shq "$GATE_REPO") update-ref $(remote_shq "$result_ref") \"\$C1\"; git -C $(remote_shq "$GATE_REPO") bundle create $(remote_shq "$run_dir/r.bundle") $(remote_shq "$result_ref") $not_args" >/dev/null 2>&1 \
    || die "cannot bundle the box commit back from $HOST (worktree kept at $wt)"
  # The result ref now exists, so the worktree holds nothing a ref does not: every later
  # exit (the fetch/verify dies, exit 3, success) removes it, once, from the EXIT trap.
  BOX_WT_CLEANUP="$wt"
  ssh_run "cat $(remote_shq "$run_dir/r.bundle")" > "$tmp_dir/r.bundle" \
    || die "cannot copy the result bundle back from $HOST"

  git fetch --no-tags "$tmp_dir/r.bundle" "$result_ref:$result_ref" >/dev/null 2>&1 \
    || die "cannot fetch the box commit into this repo"
  c1="$(git rev-parse "$result_ref")"

  local box_tree box_parents expected
  box_tree="$(git rev-parse "$c1^{tree}")"
  if [ "$box_tree" != "$t" ]; then
    die "box commit $c1 has tree $box_tree, expected $t — branch unmoved"
  fi
  box_parents="$(git rev-list --parents -n1 "$c1")"
  expected="$c1 $p1"
  if [ -n "$p2" ]; then
    expected="$c1 $p1 $p2"
  fi
  if [ "$box_parents" != "$expected" ]; then
    die "box commit parents [$box_parents] != [$expected] — branch unmoved"
  fi

  local now_tree now_head
  now_tree="$(git write-tree)"
  now_head="$(git rev-parse HEAD)"
  if [ "$now_tree" != "$t" ] || [ "$now_head" != "$p1" ]; then
    info "the laptop index/HEAD moved while the box ran — branch $branch unmoved"
    info "the box commit is kept at $result_ref"
    exit 3
  fi

  git update-ref "refs/heads/$branch" "$c1" "$p1" || die "cannot move refs/heads/$branch"
  if [ -n "$p2" ]; then
    git merge --quit >/dev/null 2>&1 || true
  fi
  info "committed $c1 on $HOST"

  # The worktree is removed by the EXIT trap (box_wt_cleanup) unless --keep; nothing to do
  # here but report the keep. No double removal: the trap is the single removal site.
  [ "$KEEP" = "1" ] && info "kept the box worktree $HOST:$wt"
  exit 0
}

# ── cancel ───────────────────────────────────────────────────────────────────────
# Stop a box run that is still in flight. The run's own process group is recorded in
# $RUN_DIR/box.pid by the box script (pid == pgid, plus the `ps -o lstart=` identity the
# rest of this repo uses), and cancel signals EXACTLY the groups that run created: the
# recorded leader's own group, plus the own group of every live DESCENDANT of that leader
# (tools/bounded.js puts the gate in a group of its own and forwards SIGTERM to its group --
# that is the TERM path this must reach). Never a process chosen by name or argument
# pattern, never launchctl (the header's promise), and never a signal to a pid whose
# identity no longer matches: a REUSED pid is signalled not at all.
#
# Three ssh rounds, one per step: (a) read the run record, (b) verify + signal + prove on
# the box, (c) record the outcome in the run dir. The box worktree and
# refs/box-gate/<run-id> are LEFT in place: cancel stops processes, it deletes no work.
cmd_cancel() {
  local run_id="$1"
  local run_dir wt result_ref
  local read_script read_out rc_read has_pid log_exit
  local rec_pid rec_pgid rec_start
  local stop_script stop_out rc_stop
  local ident groups killed remain verdict groups_disp how
  local finish_script rc_finish user_name laptop utc user_json laptop_json

  resolve_box_paths || true
  run_dir="$RUNS_DIR/$run_id"
  wt="$WT_ROOT/$run_id"
  result_ref="refs/box-gate/$run_id"

  # (a) ONE round: the run record and the run.log's own ^EXIT= line, so a run that already
  # finished is recognised BEFORE anything is signalled (and its log is left byte for byte).
  read_script=$(cat <<'BOXREAD'
set -uo pipefail
RD=$1
if [ -f "$RD/box.pid" ]; then
  printf 'BOX_GATE_HAS_PID=1\n'
  sed -n 's/^/BOX_GATE_PIDFILE_/p' "$RD/box.pid"
else
  printf 'BOX_GATE_HAS_PID=0\n'
fi
printf 'BOX_GATE_LOG_EXIT=%s\n' "$(grep -m1 '^EXIT=' "$RD/run.log" 2>/dev/null || true)"
BOXREAD
)
  rc_read=0
  read_out="$(ssh_run "bash -c $(remote_shq "$read_script") box-gate-cancel-read $(remote_shq "$run_dir")" 2>/dev/null)" || rc_read=$?
  [ "$rc_read" -eq 0 ] || die "cancel: cannot read the run record for $run_id on $HOST (ssh exit $rc_read)"

  has_pid="$(printf '%s\n' "$read_out" | sed -n 's/^BOX_GATE_HAS_PID=//p' | tail -1)"
  log_exit="$(printf '%s\n' "$read_out" | sed -n 's/^BOX_GATE_LOG_EXIT=//p' | tail -1)"
  rec_pid="$(printf '%s\n' "$read_out" | sed -n 's/^BOX_GATE_PIDFILE_pid=//p' | tail -1)"
  rec_pgid="$(printf '%s\n' "$read_out" | sed -n 's/^BOX_GATE_PIDFILE_pgid=//p' | tail -1)"
  rec_start="$(printf '%s\n' "$read_out" | sed -n 's/^BOX_GATE_PIDFILE_start=//p' | tail -1)"

  if [ "$has_pid" != "1" ]; then
    info "cancel: run $run_id has no box.pid (not started, or started by an older box-gate)"
    exit 3
  fi
  if [ -n "$log_exit" ]; then
    info "cancel: run $run_id already finished ($log_exit)"
    exit 0
  fi
  info "cancel: run $run_id is in flight on $HOST (leader pid ${rec_pid:-?} pgid ${rec_pgid:-?})"

  # (b)+(d) ONE round: identity, target groups, SIGTERM, grace, SIGKILL, and the proof that
  # nothing of the run is left. All of it runs ON THE BOX (the poll is 1 s x grace, so doing
  # it here would be one ssh per second).
  stop_script=$(cat <<'BOXSTOP'
set -uo pipefail
RD=$1; REC_PID=$2; REC_START=$3; GRACE=$4
PSF="${TMPDIR:-/tmp}/box-gate-cancel-$$.ps"
trap 'rm -f "$PSF"' EXIT

alive() { kill -0 "$1" 2>/dev/null; }
norm_start() { LC_ALL=C TZ=UTC ps -o lstart= -p "$1" 2>/dev/null | tr -s ' ' | sed -e 's/^ //' -e 's/ *$//'; }
norm_arg() { printf '%s' "$1" | tr -s ' ' | sed -e 's/^ //' -e 's/ *$//'; }
# A zombie (stat Z) has already exited and only waits for its parent to reap it: it can
# neither run nor be signalled, so it is never a target and never counts as left behind.
snapshot() { ps -A -o pid=,ppid=,pgid=,stat= 2>/dev/null | awk '$4 !~ /^Z/' > "$PSF" || true; }
running() { awk -v p="$1" '$1 + 0 == p + 0 { f = 1 } END { exit !f }' "$PSF"; }
members_of_group() { awk -v g="$1" '$3 + 0 == g + 0 { print $1 }' "$PSF"; }
busy_groups() {
  local g out=""
  snapshot
  for g in $TARGET_PGIDS; do
    if [ -n "$(members_of_group "$g")" ]; then out="$out $g"; fi
  done
  printf '%s' "$out"
}

# (b) identity: the pid must be ALIVE and its lstart must still be the one the run wrote.
# Gone, or a different start (the pid was reused), means this is not the run: an EMPTY
# target set, and nothing at all is signalled.
IDENT=dead
if [[ "$REC_PID" =~ ^[0-9]+$ ]] && [ "$REC_PID" -gt 1 ] && alive "$REC_PID"; then
  if [ -n "${REC_START// /}" ] && [ "$(norm_start "$REC_PID")" = "$(norm_arg "$REC_START")" ]; then IDENT=ok; else IDENT=reused; fi
fi

# (c) the target set: the leader's process group, plus the own group of every live
# descendant of the leader (walked through ppid). Only numbers from ps -- never a name, a
# command line, or an argument pattern. Groups 0 and 1 are never targets.
TARGET_PGIDS=""; DESC_PIDS=""
if [ "$IDENT" = "ok" ]; then
  snapshot
  ALL="$REC_PID"; FRONTIER="$REC_PID"
  while [ -n "$FRONTIER" ]; do
    NEXT=""
    for p in $FRONTIER; do
      for k in $(awk -v pp="$p" '$2 + 0 == pp + 0 { print $1 }' "$PSF"); do
        if [[ " $ALL " == *" $k "* ]]; then continue; fi
        ALL="$ALL $k"; NEXT="$NEXT $k"
      done
    done
    FRONTIER="$NEXT"
  done
  for p in $ALL; do
    g="$(awk -v pp="$p" '$1 + 0 == pp + 0 { print $3; exit }' "$PSF")"
    if [[ ! "$g" =~ ^[0-9]+$ ]]; then continue; fi
    [ "$g" -gt 1 ] || continue
    if [[ " $TARGET_PGIDS " == *" $g "* ]]; then continue; fi
    TARGET_PGIDS="$TARGET_PGIDS $g"
  done
  for p in $ALL; do
    [ "$p" = "$REC_PID" ] && continue
    DESC_PIDS="$DESC_PIDS $p"
  done
fi

for g in $TARGET_PGIDS; do
  if [[ ! "$g" =~ ^[0-9]+$ ]]; then continue; fi
  [ "$g" -gt 1 ] || continue
  kill -TERM -"$g" 2>/dev/null || true
done

WAITED=0
while [ -n "$(busy_groups)" ] && [ "$WAITED" -lt "$GRACE" ]; do
  sleep 1
  WAITED=$((WAITED + 1))
done

# Anything still in a target group after the grace gets exactly one SIGKILL, then 2 s.
KILLED=""
STILL="$(busy_groups)"
if [ -n "$STILL" ]; then
  for g in $STILL; do
    if [[ ! "$g" =~ ^[0-9]+$ ]]; then continue; fi
    [ "$g" -gt 1 ] || continue
    kill -KILL -"$g" 2>/dev/null || true
    KILLED="$KILLED $g"
  done
  sleep 2
fi

# (d) prove it: no member of any target group, and no live descendant of the leader.
snapshot
REMAIN=""
for p in $DESC_PIDS; do
  if running "$p"; then REMAIN="$REMAIN $p"; fi
done
for g in $TARGET_PGIDS; do
  for p in $(members_of_group "$g"); do
    if [[ " $REMAIN " == *" $p "* ]]; then continue; fi
    REMAIN="$REMAIN $p"
  done
done

printf 'BOX_GATE_CANCEL_IDENT=%s\n' "$IDENT"
printf 'BOX_GATE_CANCEL_GROUPS=%s\n' "$(printf '%s' "$TARGET_PGIDS" | sed -e 's/^ *//' -e 's/ *$//')"
printf 'BOX_GATE_CANCEL_KILLED=%s\n' "$(printf '%s' "$KILLED" | sed -e 's/^ *//' -e 's/ *$//')"
printf 'BOX_GATE_CANCEL_REMAIN=%s\n' "$(printf '%s' "$REMAIN" | sed -e 's/^ *//' -e 's/ *$//')"
BOXSTOP
)
  rc_stop=0
  stop_out="$(ssh_run "bash -c $(remote_shq "$stop_script") box-gate-cancel-stop $(remote_shq "$run_dir") $(remote_shq "$rec_pid") $(remote_shq "$rec_start") $(remote_shq "$CANCEL_GRACE_S")" 2>/dev/null)" || rc_stop=$?
  [ "$rc_stop" -eq 0 ] || die "cancel: the stop step failed on $HOST (ssh exit $rc_stop)"

  ident="$(printf '%s\n' "$stop_out" | sed -n 's/^BOX_GATE_CANCEL_IDENT=//p' | tail -1)"
  groups="$(printf '%s\n' "$stop_out" | sed -n 's/^BOX_GATE_CANCEL_GROUPS=//p' | tail -1)"
  killed="$(printf '%s\n' "$stop_out" | sed -n 's/^BOX_GATE_CANCEL_KILLED=//p' | tail -1)"
  remain="$(printf '%s\n' "$stop_out" | sed -n 's/^BOX_GATE_CANCEL_REMAIN=//p' | tail -1)"

  verdict="stopped"
  [ -n "$remain" ] && verdict="not-fully-stopped"

  # (e) ONE round: end the client's wait (the poll reads `^EXIT=`), and leave the run dir a
  # durable record of what was stopped -- how, by whom, and what (if anything) survived.
  user_name="$(id -un 2>/dev/null || printf '%s' "${USER:-unknown}")"
  laptop="$(hostname -s 2>/dev/null || hostname 2>/dev/null || printf 'unknown')"
  utc="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  user_json="$(json_escape "$user_name")"
  laptop_json="$(json_escape "$laptop")"

  finish_script=$(cat <<'BOXFINISH'
set -uo pipefail
# STOPPED_GROUPS, not GROUPS: $GROUPS is one of bash's own special arrays, and assigning
# to it fails the whole script (silently, rc=1) on macOS's bash 3.2.
RD=$1; RUN_ID=$2; STOPPED_GROUPS=$3; KILLED=$4; IDENT=$5; VERDICT=$6; USER_NAME=$7; LAPTOP=$8; UTC=$9
json_num_array() { local out="[" s="" x; for x in $1; do out="$out$s$x"; s=","; done; printf '%s]' "$out"; }
# The run speaks for itself exactly once: a run that already wrote ^EXIT= keeps its own
# verdict, and a cancelled one ends the wait instead of sitting out BOX_GATE_WAIT_MIN.
# Only a PROVEN stop ends it: with a survivor the run may still write its own EXIT=.
if [ "$VERDICT" = "stopped" ] && ! grep -q '^EXIT=' "$RD/run.log" 2>/dev/null; then
  printf '[box-gate] CANCELLED by %s@%s at %s\nEXIT=130\n' "$USER_NAME" "$LAPTOP" "$UTC" >> "$RD/run.log"
fi
(
  umask 077
  printf '{"schemaVersion":1,"runId":"%s","identity":"%s","verdict":"%s","groups":%s,"killed":%s,"cancelledBy":"%s","cancelledByHost":"%s","cancelledAtUtc":"%s"}\n' \
    "$RUN_ID" "$IDENT" "$VERDICT" "$(json_num_array "$STOPPED_GROUPS")" "$(json_num_array "$KILLED")" "$USER_NAME" "$LAPTOP" "$UTC" > "$RD/cancelled.json.tmp.$$"
)
mv "$RD/cancelled.json.tmp.$$" "$RD/cancelled.json"
BOXFINISH
)
  rc_finish=0
  ssh_run "bash -c $(remote_shq "$finish_script") box-gate-cancel-finish $(remote_shq "$run_dir") $(remote_shq "$run_id") $(remote_shq "$groups") $(remote_shq "$killed") $(remote_shq "$ident") $(remote_shq "$verdict") $(remote_shq "$user_json") $(remote_shq "$laptop_json") $(remote_shq "$utc")" >/dev/null 2>&1 || rc_finish=$?
  [ "$rc_finish" -eq 0 ] || info "warning: could not write the cancel record in $run_dir on $HOST"

  groups_disp="${groups:-<none>}"
  how="TERM ok"
  [ -n "$killed" ] && how="KILL needed for $killed"

  if [ "$ident" != "ok" ]; then
    info "cancel: run $run_id was not signalled: pid ${rec_pid:-?} is gone or is no longer the process that wrote box.pid (PID reuse)"
  fi
  if [ -n "$remain" ]; then
    info "cancel: run $run_id NOT fully stopped: pids $remain remain"
    info "cancel: worktree $HOST:$wt and ref $result_ref are left in place"
    exit 1
  fi
  info "cancel: run $run_id stopped (groups: $groups_disp, $how)"
  info "cancel: log $run_dir/run.log; worktree $HOST:$wt and ref $result_ref are left in place"
  info "cancel: to clean up on the box: ssh $HOST 'git -C $GATE_REPO worktree remove --force $wt' ; git update-ref -d $result_ref"
  exit 0
}

# ── prune ────────────────────────────────────────────────────────────────────────
# Reclaim the box worktrees a run left behind. A run now removes its OWN worktree as it
# ends (PASS or FAIL — see cmd_commit and the BOXSCRIPT cleanup), so what is left to
# prune is an older box-gate's leftovers, a --keep, and a timed-out run. Nothing else
# pruned the old ones and they grew without bound.
#
# The rule is "holds no content off any ref, or keep": a worktree is removed only when it
# is BEYOND the newest --max-count, OLDER than --max-age-days, named like a run id, its
# HEAD is reachable from SOME ref of the gate repo (not just main), its index is clean
# against HEAD or (for a failed-run worktree) against its own refs/box-gate/<name>, and it
# has no uncommitted tracked change and no untracked (non-ignored) file. Everything else is
# kept and reported, with the reason it was kept. All of it runs ON THE BOX in ONE ssh
# round (the candidates and their git metadata live there), exactly like cancel.
#
# Safety: the box refuses to run at all (exit 2, before any removal) when --wt-root is
# empty, is /, is the box $HOME, is not a directory, or holds no worktree the gate repo
# recognises. A candidate is always an immediate child of --wt-root, so a path outside
# it can never be removed. --dry-run reports the same decisions and removes nothing.
cmd_prune() {
  local prune_script cmd rc dry
  resolve_box_paths || die "cannot reach $HOST via '$SSH_CMD'"

  # The path-form refusals are checked here too, so the common mistakes cost no ssh
  # round-trip; the box repeats them (its $HOME and its filesystem are the authoritative
  # ones) before it removes anything.
  case "$WT_ROOT" in
    '') die "refusing: --wt-root resolved to an empty path" ;;
    /)  die "refusing: --wt-root must not be /" ;;
  esac

  dry=0
  [ "$PRUNE_DRY_RUN" = "1" ] && dry=1

  prune_script=$(cat <<'BOXPRUNE'
set -uo pipefail
WT_ROOT=$1; GATE_REPO=$2; MAX_COUNT=$3; MAX_AGE_DAYS=$4; DRY_RUN=$5; NOW=$6

refuse() { printf 'box-gate: prune: refusing: %s\n' "$1" >&2; exit 2; }

# if-tests, not `case`: macOS /bin/bash 3.2 mis-parses case patterns' `)` inside
# this $(cat <<'BOXPRUNE') substitution ("syntax error near unexpected token;;").
[ -n "$WT_ROOT" ] || refuse "--wt-root is empty"
[ "$WT_ROOT" != "/" ] || refuse "--wt-root must not be /"
[ "$WT_ROOT" != "$HOME" ] || refuse "--wt-root must not be \$HOME ($HOME)"
[ -d "$WT_ROOT" ] || refuse "--wt-root is not a directory: $WT_ROOT"
git -C "$GATE_REPO" rev-parse --git-dir >/dev/null 2>&1 || refuse "not a git repository: $GATE_REPO"

# GNU stat first (Linux), BSD stat as the fallback (macOS): each is wrong on the other
# platform and fails cleanly there, so trying in order is portable.
mtime_of() {
  local p=$1 m
  m="$(stat -c %Y "$p" 2>/dev/null)" || m=""
  [ -n "$m" ] || m="$(stat -f %m "$p" 2>/dev/null)"
  printf '%s' "$m"
}

# The worktrees THIS gate repo recognises. A candidate is only ever a path git knows
# about AND an immediate child of $WT_ROOT -- the two facts that make removal provable.
wt_list="$(git -C "$GATE_REPO" worktree list --porcelain 2>/dev/null | sed -n 's/^worktree //p')"
is_registered() { printf '%s\n' "$wt_list" | grep -Fxq "$1"; }

rows=""
registered=0
for p in "$WT_ROOT"/*; do
  [ -d "$p" ] || continue
  [ "$(dirname "$p")" = "$WT_ROOT" ] || continue
  if is_registered "$p"; then registered=$((registered + 1)); fi
  mt="$(mtime_of "$p")"
  [ -n "$mt" ] || mt=0
  # printf -v, never $(...): command substitution strips the trailing newline, which
  # would concatenate every row into one line and hand `read` a single multi-path field.
  printf -v rows '%s%s %s\n' "$rows" "$mt" "$p"
done

# The safety rule: nothing to prune is not the same as a safe root -- a root
# the gate repo does not know is a mistake, and it is refused rather than silently
# treated as empty.
[ "$registered" -gt 0 ] || refuse "no git-recognised worktree of $GATE_REPO under $WT_ROOT"

sorted="$(printf '%s' "$rows" | sort -k1,1nr -k2,2)"

scanned=0; kept=0; removed=0; freed=0; idx=0
while read -r mt p; do
  [ -n "$p" ] || continue
  scanned=$((scanned + 1))
  name="${p##*/}"
  reason=""
  if ! is_registered "$p"; then
    reason="not a registered worktree of the gate repo"
  else
    idx=$((idx + 1))
    if [ "$idx" -le "$MAX_COUNT" ]; then
      reason="within the newest $MAX_COUNT (count bound)"
    else
      age_days=$(( (NOW - mt) / 86400 ))
      if [ "$age_days" -lt "$MAX_AGE_DAYS" ]; then
        reason="younger than ${MAX_AGE_DAYS}d (age bound)"
      elif ! [[ "$name" =~ ^[0-9]{8}T[0-9]{6}Z-[0-9]+$ ]]; then
        # (a) Real boxes hold HAND-MADE worktrees under the same root; only a run-id name
        # can be one this script created, so anything else is never removed.
        reason="not a box-gate run worktree"
      else
        # (b) HEAD must be reachable from SOME ref of the gate repo -- not just main: a
        # failed run's HEAD is the sender's base P1, often a lane commit. `^<objectname>`
        # labels every ref as an exclusion revision, so any commit rev-list still reaches
        # is on no ref at all (annotated tags peel and are handled the same way).
        head_c="$(git -C "$p" rev-parse HEAD 2>/dev/null)"; rc_head=$?
        if [ "$rc_head" -ne 0 ] || [ -z "$head_c" ]; then
          reason="cannot resolve HEAD"
        else
          excl="$(git -C "$GATE_REPO" for-each-ref --format='^%(objectname)' 2>/dev/null)"; rc_excl=$?
          if [ "$rc_excl" -ne 0 ]; then
            reason="cannot list the gate repo refs"
          else
            reach="$(printf '%s\n' "$excl" | git -C "$GATE_REPO" rev-list --stdin -n1 "$head_c" 2>/dev/null)"; rc_reach=$?
            if [ "$rc_reach" -ne 0 ]; then
              reason="cannot walk the gate repo refs"
            elif [ -n "$reach" ]; then
              reason="commits not on any ref"
            fi
          fi
        fi
        # (c) The staged index must be held by HEAD OR -- for a failed-run worktree, whose
        # commit never happened -- by refs/box-gate/<name>, whose tree is exactly the
        # shipped tree T. `diff --cached --quiet` exits 1 when they differ, >1 on error.
        if [ -z "$reason" ]; then
          rc_idx=0
          git -C "$p" diff --cached --quiet HEAD 2>/dev/null || rc_idx=$?
          if [ "$rc_idx" -gt 1 ]; then
            reason="cannot compare the index with HEAD"
          elif [ "$rc_idx" -eq 1 ]; then
            run_ref="refs/box-gate/$name"
            if git -C "$GATE_REPO" rev-parse --verify --quiet "$run_ref^{commit}" >/dev/null 2>&1; then
              rc_ref=0
              git -C "$p" diff --cached --quiet "$run_ref" 2>/dev/null || rc_ref=$?
              if [ "$rc_ref" -eq 1 ]; then
                reason="staged changes not held by any ref"
              elif [ "$rc_ref" -gt 1 ]; then
                reason="cannot compare the index with $run_ref"
              fi
            else
              reason="staged changes not held by any ref"
            fi
          fi
        fi
        # (d) The working tree: no modified tracked file, and no untracked file that is not
        # git-ignored (an ignored node_modules is not content).
        if [ -z "$reason" ]; then
          rc_wt=0
          git -C "$p" diff --quiet 2>/dev/null || rc_wt=$?
          if [ "$rc_wt" -gt 1 ]; then
            reason="cannot read the working tree diff"
          elif [ "$rc_wt" -eq 1 ]; then
            reason="uncommitted changes"
          else
            unt_rc=0
            unt="$(git -C "$p" ls-files --others --exclude-standard 2>/dev/null)" || unt_rc=$?
            if [ "$unt_rc" -ne 0 ]; then
              reason="cannot list untracked files"
            elif [ -n "$unt" ]; then
              reason="untracked files"
            fi
          fi
        fi
      fi
    fi
  fi
  if [ -n "$reason" ]; then
    kept=$((kept + 1))
    printf 'box-gate: prune: keep %s (%s)\n' "$p" "$reason"
    continue
  fi
  sz_kb="$(du -sk "$p" 2>/dev/null | awk 'NR==1 { print $1 }')"
  [ -n "$sz_kb" ] || sz_kb=0
  if [ "$DRY_RUN" = "1" ]; then
    printf 'box-gate: prune: would remove %s (%s KiB)\n' "$p" "$sz_kb"
    continue
  fi
  if git -C "$GATE_REPO" worktree remove --force "$p" >/dev/null 2>&1; then
    removed=$((removed + 1))
    freed=$((freed + sz_kb * 1024))
    printf 'box-gate: prune: remove %s (%s KiB)\n' "$p" "$sz_kb"
  else
    kept=$((kept + 1))
    printf 'box-gate: prune: keep %s (git worktree remove failed)\n' "$p"
  fi
done <<EOF
$sorted
EOF

[ "$DRY_RUN" = "1" ] || git -C "$GATE_REPO" worktree prune >/dev/null 2>&1 || true

if [ "$DRY_RUN" = "1" ]; then
  printf 'box-gate: prune: summary scanned=%s kept=%s removed=%s freed_bytes=%s dry_run=1\n' "$scanned" "$kept" "$removed" "$freed"
else
  printf 'box-gate: prune: summary scanned=%s kept=%s removed=%s freed_bytes=%s\n' "$scanned" "$kept" "$removed" "$freed"
fi
exit 0
BOXPRUNE
)

  cmd="bash -c $(remote_shq "$prune_script") box-gate-prune $(remote_shq "$WT_ROOT") $(remote_shq "$GATE_REPO") $(remote_shq "$PRUNE_MAX_COUNT") $(remote_shq "$PRUNE_MAX_AGE_DAYS") $(remote_shq "$dry") $(remote_shq "$(date +%s)")"
  rc=0
  ssh_run "$cmd" || rc=$?
  exit "$rc"
}

case "$SUB" in
  setup)  cmd_setup ;;
  doctor) cmd_doctor ;;
  commit) cmd_commit ;;
  cancel) cmd_cancel "$RUN_ID_ARG" ;;
  prune)  cmd_prune ;;
  *)      usage_error "unknown subcommand: $SUB" ;;
esac

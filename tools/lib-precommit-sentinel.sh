#!/bin/bash
# The pre-commit
# staged-snapshot sentinel. Sourced by tools/pre-commit-hook.sh; defines a function
# ONLY -- sourcing this file has no side effects, so tests can source it directly.
#
# Why: a commit gate's snapshot `.worktrees/precommit-staged.XXXXXX`
# can vanish mid-run and nothing records when or
# who. The snapshot is created `--lock`ed, which makes every git-mediated
# remover fail loudly instead of silently deleting it; an `rm -rf` is still not
# stopped, so this sentinel records the loss time, a process-metadata snapshot and
# the worktree list for the next occurrence.
#
# It never deletes, retries or re-materializes anything, and it never
# changes the gate's rc/verdict handling -- it only writes evidence and returns.
#
# Requires from the sourcing script:
#   ROOT  -- the checkout that owns .worktrees (the log's home, and the git
#            command's -C target)

# snapshot_sentinel <snapshot-dir>
# Sleeps 1 s between checks (cheapest probe that works for a non-root user; an
# fseventsd stall rules out fs.watch on this host). On the FIRST loss
# of <snapshot-dir>/.git it writes one evidence log and prints one line to stderr,
# then returns. Uses `node -e` for the millisecond timestamp -- macOS `date` has
# no sub-second format.
snapshot_sentinel() {
  local dir="$1"
  while sleep 1; do
    [ -e "$dir/.git" ] && continue
    # The hook's teardown stops this subshell with a plain kill + wait. Once a loss
    # is seen, ignore that TERM so the teardown's wait lets the evidence finish
    # instead of truncating it mid-write (two `node -e` starts can outlast the gate).
    trap '' TERM
    local at log
    at="$(node -e 'process.stdout.write(new Date().toISOString())')"
    log="$ROOT/.worktrees/precommit-staged-lost.$(basename "$dir").$(node -e 'process.stdout.write(String(Date.now()))').log"
    {
      echo "lost-at: $at"
      echo "path: $dir"
      # Collect numeric/time metadata only. Process arguments can contain credentials;
      # do not collect command/args/comm/environment and try to redact them afterward.
      ps -axo pid,ppid,pgid,lstart,etime
      echo '--- worktrees'
      git -C "$ROOT" worktree list --porcelain
    } > "$log" 2>&1
    echo "[pre-commit] snapshot root vanished at $at; evidence: $log" >&2
    return 0
  done
}

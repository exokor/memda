#!/bin/bash
# Pre-commit hook body: the isolated-commit check,
# then the fast gate (unit tier + this commit's changed-file selection).
#
# Reached only via tools/pre-commit-shim.sh (installed as the shared .git/hooks/
# pre-commit by tools/install-hooks.sh) -- safe to run directly at any time to preview
# what a commit would enforce: `bash tools/pre-commit-hook.sh`.

set -uo pipefail
# CRITICAL: git exports GIT_DIR (and friends) into hook
# processes. Anything spawned from here that runs its own `git init`/`git add -A`/
# `git commit` against a DIFFERENT directory (e.g. a test fixture's tmpdir) would
# silently operate on the REAL repo instead if these leaked through -- this is
# exactly how a test's mkRepo() helper could wipe the real gitdir. Strip them
# before anything else runs, hooks are the entry point.
# The ONE value kept: the index THIS commit writes. `git commit <paths>`, `git commit -a` and some
# hook runners commit an alternate index named by GIT_INDEX_FILE, so the privacy scan below must read
# that index -- not .git/index -- or the content being committed is never scanned. It is captured
# (absolute: git may pass it relative to the hook's cwd) and handed ONLY to that scan, never exported
# to anything else this hook spawns.
COMMIT_INDEX_FILE="${GIT_INDEX_FILE:-}"
case "$COMMIT_INDEX_FILE" in ''|/*) : ;; *) COMMIT_INDEX_FILE="$PWD/$COMMIT_INDEX_FILE" ;; esac
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX GIT_OBJECT_DIRECTORY GIT_COMMON_DIR GIT_ALTERNATE_OBJECT_DIRECTORIES
# The hook lives in this tree's OWN bin directory, whose NAME is not portable: `bin`
# in tools, `tools` in the oss export (the exporter renames that directory). Derive the
# name from the SAME resolution ROOT uses, one line below, so the two can never
# disagree. $0 is this tree's real hook path, never a symlink into the hooks dir: the
# installed .git/hooks/pre-commit (tools/install-hooks.sh) is a COPIED dispatcher
# (tools/pre-commit-shim.sh) which execs tools/test-broker-hook-bootstrap.sh with the
# resolved worktree root, and that bootstrap execs `bash "$WT_ROOT/tools/<name>-hook.sh"`
# -- i.e. this file, at its tree-relative path. So the directory of $0 is always this
# tree's bin directory (`ROOT`'s basename), never the shared hooks directory.
# Split with SHELL PARAMETER EXPANSION, never `dirname`/`basename`: the
# node-less-PATH guard below is reached only after these lines have run, and on a host
# whose coreutils share a directory with `node` (Linux /usr/bin) both commands print
# "command not found" (exit 127) before the guard can name the real problem -- the
# refusal arrived buried under shell noise, and the two fail-closed privacy-hook tests
# (which assert the output carries no "command not found") failed. `cd` and `pwd` are
# bash builtins, so nothing here needs an external command.
HOOK_DIR="${0%/*}"; [ "$HOOK_DIR" = "$0" ] && HOOK_DIR="."
BIN_DIR_ABS="$(cd "$HOOK_DIR" && pwd)"; BIN_NAME="${BIN_DIR_ABS##*/}"; ROOT="$(cd "$HOOK_DIR/.." && pwd)"
# The CTM package directory, written as the path map's own SOURCE spelling (the layout table the gate
# script beside this one carries): the OSS export re-spells it in this file exactly as it re-spells
# every other path here, so a file that lives in that package (the `land` CLI) is found in either
# layout. Never spelled at a use site.
CTM_PKG_DIR="packages/ctm/"
# The trailing slash is the directory spelling the path map reads; the joinable form is what the one
# use site below needs.
CTM_PKG_DIR="${CTM_PKG_DIR%/}"
export PATH="$HOME/.memda/notarized-node/bin:$PATH"

# A check that cannot run is never a pass. Every step in this hook -- the isolated-commit
# check, the privacy scan and the staged gate -- is driven by `node`. Without this guard, a
# `node`-less PATH makes git run the hook anyway: each `node ...` call prints `node: command not
# found` (exit 127) and the hook refuses for the WRONG reason -- it reported
# "[pre-commit] blocked: isolated-commit violation (see rule quoted above)" for a commit with nothing wrong with
# it, and the privacy block below would have reported an "unexpected failure (exit 127)".
# Name the real problem instead, once, and refuse.
# No environment variable, flag or file opts out (design rule: no opt-out flags).
if ! command -v node >/dev/null 2>&1; then
  echo "[pre-commit] blocked: privacy scan unavailable: no runnable 'node' on PATH -- install node (or put it on PATH) and commit again" >&2
  exit 1
fi

# The HOOK root lowers its own OS priority to CTM_BACKGROUND_NICE (default 10)
# before it spawns the isolated-commit check, the privacy scan or the staged gate, so every check this hook
# runs -- and every test child under it -- inherits it and CTM's main thread wins the CPU on a
# loaded box. Placed after the node guard above because it runs on `node`. It never raises
# priority, never throws, and `|| true` keeps a priority HINT from ever failing a commit
# (tools/background-priority.js).
node "$ROOT/tools/background-priority.js" --pid $$ >/dev/null 2>&1 || true

echo "[pre-commit] isolated-commit check"
if ! node "$ROOT/tools/check-isolated-commit.js"; then
  echo "[pre-commit] blocked: isolated-commit violation (see rule quoted above)" >&2
  exit 1
fi

# An ARM-B trial lane commit must carry a CTM-written checkpoint review
# receipt approving THIS staged tree. The whole decision lives in tools/checkpoint-receipt-check.js
# so it is unit-testable; the check is INERT until a lane marker says `trialArm: 'B'`, so every
# non-trial checkout (and every pre-trial lane) behaves exactly as before.
#
# It is placed here, right after the isolated-commit check and BEFORE the privacy scan and every gate, so an arm-B commit
# with no review is refused early and cheaply -- the author is told to request a review, not to wait
# out a gate and then be refused.
#
# The check is a property of the TREE. A checkout that carries this hook but predates the check (its
# tools/checkpoint-receipt-check.js absent -- an accepted failure mode for a stale worktree, and the
# shape of a partial test-fixture tree) behaves exactly as it did before. This guard is NOT an opt-out
# (design rule): no variable, flag or file an author can set skips the check, and any tree that carries
# the script always runs it -- which is every lane worktree, cut from main after this landed.
echo "[pre-commit] checkpoint: trial arm B review receipt"
CHECKPOINT_CHECK="$ROOT/tools/checkpoint-receipt-check.js"
if [ -f "$CHECKPOINT_CHECK" ]; then
  # The commit's OWN index (captured at the top of this hook), and only when this commit writes an
  # ALTERNATE one. git reads an EMPTY GIT_INDEX_FILE as an EMPTY index -- verified on git 2.43,
  # `GIT_INDEX_FILE= git write-tree` prints the empty tree 4b825dc... -- so an empty value must
  # vanish rather than be passed, the same "empty means unset" the privacy scan's CLI applies at its
  # own edge. Only this one command is given the index; nothing else this hook spawns inherits it.
  CHECKPOINT_RC=0
  if [ -n "$COMMIT_INDEX_FILE" ]; then
    GIT_INDEX_FILE="$COMMIT_INDEX_FILE" node "$CHECKPOINT_CHECK" || CHECKPOINT_RC=$?
  else
    node "$CHECKPOINT_CHECK" || CHECKPOINT_RC=$?
  fi
  if [ "$CHECKPOINT_RC" -ne 0 ]; then
    echo "[pre-commit] blocked: trial arm B commit has no approving checkpoint review for this staged tree (see above)" >&2
    exit 1
  fi
else
  # The script is absent from this tree. That is fine for an older checkout, but never for an arm-B
  # lane: removing the file from the working tree must not be a way around the check.
  CHECKPOINT_GIT_DIR="$(git -C "$ROOT" rev-parse --absolute-git-dir 2>/dev/null || true)"
  if [ -n "$CHECKPOINT_GIT_DIR" ] && [ -f "$CHECKPOINT_GIT_DIR/ctm-program-lane.json" ] \
    && grep -Eq '"trialArm"[[:space:]]*:[[:space:]]*"B"' "$CHECKPOINT_GIT_DIR/ctm-program-lane.json"; then
    echo "[pre-commit] blocked: trial arm B lane but tools/checkpoint-receipt-check.js is missing from this tree" >&2
    exit 1
  fi
fi

# "The level
# follows the diff" -- the COMMIT-TIME raise. tools/review-level-check.js reads this worktree's lane
# marker, re-classifies the paths THIS lane authored (its own non-merge commits and any hand-resolved
# conflict hunks since the merge-base, plus the staged index), and, when the observed level sits above
# the marker's, rewrites the marker and prints one line. It NEVER refuses the commit (the work
# stays, the `land submit` gate decides) and exits 0 on any internal error.
#
# PLACED right after the arm-B check and BEFORE the privacy scan and every gate, matching the arm-B
# block: it is a cheap read of the marker, not a gate. The bash guard reads the marker FIRST (as the
# arm-B block does) so a commit on a tree with NO lane marker -- the vast majority -- never pays the
# node startup cost: the script is run only when the marker exists and carries a `reviewLevel`.
REVIEW_LEVEL_CHECK="$ROOT/tools/review-level-check.js"
if [ -f "$REVIEW_LEVEL_CHECK" ]; then
  REVIEW_GIT_DIR="$(git -C "$ROOT" rev-parse --absolute-git-dir 2>/dev/null || true)"
  if [ -n "$REVIEW_GIT_DIR" ] && [ -f "$REVIEW_GIT_DIR/ctm-program-lane.json" ] \
    && grep -Eq '"reviewLevel"[[:space:]]*:' "$REVIEW_GIT_DIR/ctm-program-lane.json"; then
    node "$REVIEW_LEVEL_CHECK" "$ROOT" || true
  fi
fi

# No session data in source: `.deflake` logs and receipts are LOCAL, gitignored
# evidence and are NEVER committed. This step is a HARD REFUSAL: any staged ADDED/MODIFIED path with a
# `.deflake` directory component blocks the commit. The neutral-log check this replaced is
# now moot -- nothing under `.deflake` may be staged at all -- but `tools/deflake-log-sanitize.js` keeps
# its writer side (it still scrubs the local log before `deflake.sh` copies it into the state store).
#
# The staged-path probe below reads THIS commit's index (`--diff-filter=AM`, added/modified), so a
# `.deflake` path already tracked and left alone is not what this refuses (the tracked set is empty by
# `git rm --cached`); only a path this commit would (re-)introduce is.
deflake_staged_paths() {
  # git reads an EMPTY GIT_INDEX_FILE as an EMPTY index (verified on git 2.43: `GIT_INDEX_FILE=
  # git write-tree` prints the empty tree 4b825dc...), so an empty value must vanish rather than be
  # passed -- the same "empty means unset" the checkpoint block above applies at its own edge.
  if [ -n "$COMMIT_INDEX_FILE" ]; then
    GIT_INDEX_FILE="$COMMIT_INDEX_FILE" git -C "$ROOT" diff --cached --name-only --diff-filter=AM
  else
    git -C "$ROOT" diff --cached --name-only --diff-filter=AM
  fi
}
echo "[pre-commit] deflake: no staged .deflake/** path is ever committed"
# `*/.deflake/*` or `.deflake/*` anywhere; a `.deflake`-prefixed sibling is not a match (the same
# directory-component boundary the writer's isDeflakePath applies). `grep` reads the whole stream (no
# -q) so the producer is never killed by SIGPIPE under `set -o pipefail`.
if deflake_staged_paths | grep -E '(^|/)\.deflake/' >/dev/null; then
  echo "[pre-commit] blocked: tests/.deflake is local evidence and is never committed; cite it by content hash (a quarantine entry's 'deflake sha256:<16hex> <pass>/<runs> pass', or a release commit's 'Whole-File-Pass-Receipt:' trailer), then unstage the .deflake path (git rm --cached)" >&2
  exit 1
fi

# fixture-provenance: a staged GOLDEN/FIXTURE file must not carry
# owner provenance. A pre-public audit found real session material saved as a test golden, a real
# terminal capture and a real pasted session under tests/**/golden/ and tests/**/fixtures/; every
# pattern scan passed them, because the leaked material is natural-language prose. This check judges
# the STAGED index (via GIT_INDEX_FILE, exactly as the checks above do) for owner NAMES (`owner-`,
# `real-`, `capture`), provenance WORDING and prose SHAPE (a long chat/CJK block). It is inert when
# no in-scope path is staged and refuses on a finding (exit 1) or an unjudgeable index (exit 2) --
# there is no bypass variable, flag or file (owner rule). `--tree` is the publish-time/nightly half
# of the same lint. A tree that does not carry the lint (a partial fixture tree) skips it.
echo "[pre-commit] fixture-provenance: staged golden/fixture files carry no owner provenance"
FIXTURE_PROVENANCE_LINT="$ROOT/tools/fixture-provenance-lint.js"
if [ -f "$FIXTURE_PROVENANCE_LINT" ]; then
  FIXTURE_PROVENANCE_RC=0
  if [ -n "$COMMIT_INDEX_FILE" ]; then
    GIT_INDEX_FILE="$COMMIT_INDEX_FILE" node "$FIXTURE_PROVENANCE_LINT" --staged --root "$ROOT" || FIXTURE_PROVENANCE_RC=$?
  else
    node "$FIXTURE_PROVENANCE_LINT" --staged --root "$ROOT" || FIXTURE_PROVENANCE_RC=$?
  fi
  if [ "$FIXTURE_PROVENANCE_RC" -eq 1 ]; then
    echo "[pre-commit] blocked: a staged golden/fixture file carries owner provenance (rows above name a path, a rule and a locator -- never the matched text)" >&2
    echo "[pre-commit] fix it: rename the file or directory away from owner-/real-/capture, reword the provenance claim, or prove the fixture synthetic in lint/fixture-provenance.allow.json" >&2
    exit 1
  elif [ "$FIXTURE_PROVENANCE_RC" -ne 0 ]; then
    echo "[pre-commit] blocked: fixture-provenance could not judge the staged index (exit $FIXTURE_PROVENANCE_RC)" >&2
    echo "[pre-commit] fix it: repair the error it names (it says what could not be read); no file was judged" >&2
    exit 1
  fi
fi

# Person names, media files, private docs and real-life examples: the staged index must add no
# "First Last" person-name pair to a fixture or test string, no image or video file outside
# lint/media-files.allow.json (pinned by content hash), no note or evidence file
# outside lint/doc-files.allow.json (the private-doc guard; see CLAUDE.md "Design docs"), and no
# real-life example outside the owner's own approvals (tools/real-life-lint.js; see CLAUDE.md
# "Standing rule"). Rows name a path and a rule -- never the matched name. No bypass.
for STAGED_LINT in person-name media-file doc-file real-life; do
  STAGED_LINT_JS="$ROOT/tools/$STAGED_LINT-lint.js"
  [ -f "$STAGED_LINT_JS" ] || continue
  echo "[pre-commit] $STAGED_LINT: staged files"
  STAGED_LINT_RC=0
  if [ -n "$COMMIT_INDEX_FILE" ]; then
    GIT_INDEX_FILE="$COMMIT_INDEX_FILE" node "$STAGED_LINT_JS" --staged --root "$ROOT" || STAGED_LINT_RC=$?
  else
    node "$STAGED_LINT_JS" --staged --root "$ROOT" || STAGED_LINT_RC=$?
  fi
  if [ "$STAGED_LINT_RC" -eq 1 ]; then
    if [ "$STAGED_LINT" = person-name ]; then
      echo "[pre-commit] blocked: a staged fixture or test string carries a person's name (rows above give path:line)" >&2
      echo "[pre-commit] fix it: use a synthetic placeholder (Alice Example, Casey Placeholder; see lint/person-name.allow.json)" >&2
    elif [ "$STAGED_LINT" = doc-file ]; then
      echo "[pre-commit] blocked: a staged design doc, note or evidence file is not kept in this public repository" >&2
      echo "[pre-commit] fix it: write it in the maintainers' private docs repository (git config --get memda.privateDocsDir); see CLAUDE.md \"Design docs\"" >&2
    elif [ "$STAGED_LINT" = real-life ]; then
      echo "[pre-commit] blocked: a staged change adds a real-life example (rows above give path:line and family)" >&2
      echo "[pre-commit] fix it: use a synthetic placeholder (an Example surname, Exampleville, Examplecorp, example.com, +1-555-01xx; packages/shared/test-synthetic.js). Only the user's own words can approve a real one: node tools/real-life-lint.js approve" >&2
    else
      echo "[pre-commit] blocked: a staged image or video file is not an allowlisted app icon" >&2
      echo "[pre-commit] fix it: screenshots and recordings never go in the source; describe the state in text" >&2
    fi
    exit 1
  elif [ "$STAGED_LINT_RC" -ne 0 ]; then
    if [ "$STAGED_LINT" = real-life ]; then
      echo "[pre-commit] blocked: real-life-lint could not judge the staged index (unmeasured private family or unverifiable approval; rows above name which)" >&2
    else
      echo "[pre-commit] blocked: $STAGED_LINT could not judge the staged index (exit $STAGED_LINT_RC)" >&2
    fi
    exit 1
  fi
done

# The privacy scan, on the staged index, before
# anything here materializes or tests a tree. tools/privacy/scan.js classifies every staged path with
# THIS tree's export routing registry -- an oss-routed path gets its names, terms and secrets, any
# other path its secrets only -- and the check set below is the scan's scope. It is the
# same engine the commit gate's privacy phase and the export run.
#
# WHICH policy the scan runs under is a property of the TREE, decided below and nowhere else: there
# is no env switch and no opt-out flag an author can pass, because a run under another policy would
# be a check that did not happen (design rule).
#   tools mode       the export routing registry exists -- this checkout, and every tree that
#                    carries the tools policy. The command runs exactly as it always has, with no
#                    --generic-only.
#   destination mode the routing file does not exist. The OSS export ships tools/privacy/** and these
#                    hooks, and the export routing registry routes personal, so it is never exported:
#                    in such a tree a scan without --generic-only is a PolicyError (exit 2), i.e.
#                    every commit is refused by a check that could not run rather than by a finding.
#                    The same command therefore runs with --generic-only, the engine's GENERIC
#                    policy (structural rules + gitleaks' default ruleset + any local gitignored
#                    denylist; verdict `generic-only`, exit 0 when clean). --generic-only is itself
#                    REFUSED (exit 2) when routing.json IS present (guard c), so this branch can
#                    never weaken a tree that carries the tools policy. It also passes --source dest:
#                    a destination's staged paths ARE destination paths, so there is no routing to
#                    apply, and the engine must not look for one (the default for --staged is
#                    `tools`, the index of the repo being committed).
# `private-content` is NOT in the set on
# purpose: its hash index is built from a rev by `cli.js index`, and a check asked for without its
# input is unmeasured -- that would refuse every commit rather than scan one. Exit 1 is a
# leak and exit 2 is unmeasured/PolicyError (a missing or mis-versioned gitleaks, an invalid
# routing.json); both refuse the commit, because a check that could not run is never a pass.
# The report is value-free by construction: a line names path, line, check and rule/term id,
# never a matched value.
# A tree that does not carry the engine at all (a copied hook fixture, or a branch that predates the engine)
# cannot run the check, and a check that cannot run is never a pass: the commit is
# REFUSED, exactly as an unmeasured scan is. Never "not run" and continue --
# an integration series whose earlier commits carried the hooks but not yet the engine committed with
# no privacy scan at all. The fix is to commit on a tree that carries the engine (stack the commit
# after the one that adds it); there is no env switch, flag or file that opts out (design rule).
if [ ! -f "$ROOT/tools/privacy/cli.js" ]; then
  echo "[pre-commit] blocked: privacy scan unavailable: this tree carries no tools/privacy/cli.js at $ROOT -- commit on a tree that carries the engine (stack the commit after the one that adds it)" >&2
  exit 1
else
  # The mode, decided from the tree itself (see the comment above). A plain scalar rather than an
  # array: this hook runs under `set -u`, where the system bash 3.2 of macOS refuses `"${arr[@]}"`
  # on an EMPTY array -- an expandable flag that is empty must vanish, and word splitting is the
  # point here (SC2086).
  #
  # `PRIVACY_SOURCE_FLAG` is the source ORIGIN (--source dest) and is set in destination mode only:
  # every other invocation keeps exactly the argv it always had, which is what "tools mode is
  # byte-identical" means here.
  PRIVACY_MODE_FLAG=""
  PRIVACY_SOURCE_FLAG=""
  # ONE target-side base, computed HERE -- before anything is scanned or
  # materialized -- and handed to the `--plan-base` probes below as the same value, so privacy
  # admission and test selection can never disagree about which side of a merge this commit is.
  #
  # The selector itself is tools/privacy/commit-base.js -- the SAME selection rule this file used to
  # apply inline, re-expressed in JS (not a byte-for-byte copy of the shell it replaced): the newest
  # of HEAD, then each MERGE_HEAD oid in order, that is an ancestor of this repo's landing target
  # (refs/heads/main:.ctm.json's landing.target, else main). No readable target config, no candidate,
  # or no ancestry proof means the empty string, i.e. exactly the full staged scan this hook has
  # always run. A malformed/unreadable merge state is exit 2 (fixed, value-free), which REFUSES the
  # commit: an unmeasured selection is never read as "no base", and no privacy check is skipped
  # because the helper could not answer.
  PLAN_BASE_OID=""
  if ! PLAN_BASE_OID="$(node "$ROOT/tools/privacy/cli.js" commit-base --repo "$ROOT")"; then
    echo "[pre-commit] blocked: the staged commit base could not be resolved (see the privacy message above); nothing was scanned or materialized" >&2
    exit 1
  fi
  # The same helper owns the landing-target read (refs/heads/main:.ctm.json's landing.target, else
  # main), so the program pre-check below compares the current branch against the SAME target this
  # selection used instead of parsing the config a second time. A tree with no readable config leaves
  # it empty, and `${LANDING_TARGET:-main}` then supplies the default exactly as before.
  LANDING_TARGET="$(node -e 'process.stdout.write(String(require(process.argv[1]).landingTarget(process.argv[2]) || ""))' "$ROOT/tools/privacy/commit-base.js" "$ROOT" 2>/dev/null)" || LANDING_TARGET=""
  PRIVACY_BASE_FLAG=""
  if [ -f "$ROOT/tools/export/routing.json" ]; then
    echo "[pre-commit] privacy: node tools/privacy/cli.js scan --staged --checks names,terms,pii,secrets,gitleaks,hashed-terms,corpus-fp"
  else
    PRIVACY_MODE_FLAG="--generic-only"
    PRIVACY_SOURCE_FLAG="--source dest"
    echo "[pre-commit] privacy: destination tree (no routing.json) -- generic mode"
    echo "[pre-commit] privacy: node tools/privacy/cli.js scan --staged --checks names,terms,pii,secrets,gitleaks,hashed-terms,corpus-fp --generic-only --source dest"
  fi
  if [ -n "$PLAN_BASE_OID" ]; then
    PRIVACY_BASE_FLAG="--changed-from $PLAN_BASE_OID"
    echo "[pre-commit] privacy: staged delta measured from the target-side base $PLAN_BASE_OID"
  fi
  # Disk-leak fix: this block runs BEFORE the EXIT trap below (cleanup_staged_tmp),
  # so the report is released on EVERY path here by hand -- the trap cannot see the exits above
  # it. Measured before the fix: one `pre-commit-privacy.*` file left in the host TMPDIR per
  # refused commit (the report was only removed on the clean path, and the failure path exited
  # through its own `exit 1`). The report is value-free and re-derivable, so nothing is lost:
  # the refusal prints the exact command that writes another one.
  if ! PRIVACY_JSON="$(mktemp "${TMPDIR:-/tmp}/pre-commit-privacy.XXXXXX")"; then
    echo "[pre-commit] blocked: could not allocate the privacy report path" >&2
    exit 1
  fi
  # shellcheck disable=SC2086 (the flag scalars are deliberately possibly-empty word lists)
  # The commit's own index (captured above, empty = the default .git/index): tools/privacy/cli.js reads
  # GIT_INDEX_FILE at its edge for a --staged source, and only this one command is given it.
  GIT_INDEX_FILE="$COMMIT_INDEX_FILE" node "$ROOT/tools/privacy/cli.js" scan --staged --repo "$ROOT" \
    --checks names,terms,pii,secrets,gitleaks,hashed-terms,corpus-fp $PRIVACY_MODE_FLAG $PRIVACY_SOURCE_FLAG $PRIVACY_BASE_FLAG \
    --json "$PRIVACY_JSON"
  PRIVACY_RC=$?
  if [ "$PRIVACY_RC" -ne 0 ]; then
    case "$PRIVACY_RC" in
      1) PRIVACY_WHY="a leak on the staged index" ;;
      2) PRIVACY_WHY="unmeasured (a check could not run: no pinned gitleaks, an invalid routing.json, or a commit base that could not be resolved)" ;;
      *) PRIVACY_WHY="an unexpected failure (exit $PRIVACY_RC)" ;;
    esac
    echo "[pre-commit] blocked: privacy scan reports $PRIVACY_WHY" >&2
    echo "[pre-commit] checks were: names, terms, pii, secrets, gitleaks, hashed-terms, corpus-fp (names/terms/pii apply to oss-routed paths only)" >&2
    echo "[pre-commit] inspect the value-free report (path, line, check, rule/term id only) by writing one:" >&2
    echo "[pre-commit]   node tools/privacy/cli.js scan --staged --repo $ROOT --json <file>" >&2
    echo "[pre-commit] fix the finding, or waive it in an isolated commit: node tools/privacy/cli.js allow --help" >&2
    rm -f "$PRIVACY_JSON"
    exit 1
  fi
  rm -f "$PRIVACY_JSON"
  # A MIX-UP guard git cannot give -- content or files that belong
  # to ANOTHER workspace repo staged into THIS one. It reads the machine's workspace manifest
  # (packages/shared/workspace-manifest.js, the ONE reader) and compares the staged blobs' git ids
  # against the other repos' own tracked sets, so a copy-paste across two checkouts is refused at the
  # commit. The tool (tools/repo-boundary-check.js) is value-free (paths, repo ids, codes -- never a
  # file's contents). Exit 1 is a finding; exit 2 is unmeasured (a listed repo unreadable or not a git
  # repo at an existing path) and refuses too, because a check that cannot run is never a pass;
  # exit 0 covers a clean index, a machine with no OTHER workspace repo, and a machine with no
  # workspace manifest at all. There is no flag, env var or file that skips this step. It is guarded
  # by file presence so a tree that carries no copy (an exported destination) runs the privacy scan
  # alone, exactly as before, and it is a DESTINATION-mode-and-tools-mode check alike (unlike the
  # tools-only checks below, it reads no routing.json).
  REPO_BOUNDARY_CHECK="$ROOT/tools/repo-boundary-check.js"
  if [ -f "$REPO_BOUNDARY_CHECK" ]; then
    REPO_BOUNDARY_STARTED="$SECONDS"
    REPO_BOUNDARY_RC=0
    if ! REPO_BOUNDARY_OUT="$(mktemp "${TMPDIR:-/tmp}/pre-commit-repo-boundary.XXXXXX")"; then
      echo "[pre-commit] blocked: could not allocate the repo-boundary check's report path" >&2
      exit 1
    fi
    if ! REPO_BOUNDARY_ERR="$(mktemp "${TMPDIR:-/tmp}/pre-commit-repo-boundary.XXXXXX")"; then
      echo "[pre-commit] blocked: could not allocate the repo-boundary check's error log" >&2
      rm -f "$REPO_BOUNDARY_OUT"
      exit 1
    fi
    node "$REPO_BOUNDARY_CHECK" --staged --repo "$ROOT" >"$REPO_BOUNDARY_OUT" 2>"$REPO_BOUNDARY_ERR" || REPO_BOUNDARY_RC=$?
    REPO_BOUNDARY_SECONDS=$((SECONDS - REPO_BOUNDARY_STARTED))
    if [ "$REPO_BOUNDARY_RC" -ne 0 ]; then
      cat "$REPO_BOUNDARY_OUT" >&2
      cat "$REPO_BOUNDARY_ERR" >&2
      if [ "$REPO_BOUNDARY_RC" -eq 1 ]; then
        echo "[pre-commit] blocked: the staged change mixes another workspace repo's content into this one (findings above: path, repo id, other path)" >&2
        echo "[pre-commit] fix it: move each file back to the repo it belongs to, or split the change with: node tools/code-owner.js --split <paths>" >&2
      else
        echo "[pre-commit] blocked: repo-boundary check unmeasured (exit $REPO_BOUNDARY_RC)" >&2
        echo "[pre-commit] fix it: repair the workspace manifest (an entry names a path that is not a readable git checkout)" >&2
      fi
      rm -f "$REPO_BOUNDARY_OUT" "$REPO_BOUNDARY_ERR"
      exit 1
    fi
    rm -f "$REPO_BOUNDARY_OUT" "$REPO_BOUNDARY_ERR"
    echo "[pre-commit] repo-boundary ${REPO_BOUNDARY_SECONDS}s"
  fi
  # The privacy step asks ONE more question of the SAME staged index -- does any
  # public-bound staged file hold a REAL session id? The scan above cannot see one: a bare 8-hex
  # session prefix is not UUID-shaped, and only the machine-local private session index can tell a real
  # prefix from a made-up one. The full gate's privacy phase already asks it
  # (tools/test-gate.sh's PRIVACY_SESSION_IDS), but under land-first a merge-first commit never reaches
  # that phase -- a real prefix staged into an oss-routed test can be committed and
  # reached the memda-oss sync with no local check complaining. So the sub-check runs HERE, inside the
  # privacy step and on the same index (the one GIT_INDEX_FILE names when a hook runner set it), so the
  # hook still gives one privacy verdict:
  #   * exit 1 (a real token) blocks the commit, exactly as the scan's own leak does;
  #   * exit 2 (the check could not read the staged index or the routing) is unmeasured, and a check
  #     that cannot run is never a pass: it refuses too;
  #   * exit 0 passes, including the two honest could-not-apply reports the check prints itself -- no
  #     private session index on this machine, or a tree with no export routing to scope public
  #     files by (a destination tree).
  # It is guarded because it is a machine-local tools-side check: tools/audit/** routes personal, so the
  # OSS export carries no copy and its commits run the privacy scan alone, exactly as before. Its report
  # is value-free (path and count, never a token), and its elapsed time is printed so the hook's own
  # budget stays visible.
  SESSION_IDS_CHECK="$ROOT/tools/audit/check-public-session-ids.js"
  if [ -f "$SESSION_IDS_CHECK" ]; then
    SESSION_IDS_STARTED="$SECONDS"
    SESSION_IDS_RC=0
    # The check's stderr is kept as well as shown: an unmeasured run fails closed (every commit on this
    # machine blocks while an index is present), so the blocking line must quote the check's own error,
    # and a finding is believed only when the check printed its FAIL line. A crash that exits 1 (node's
    # uncaught-exception code) is therefore reported as unmeasured with its message, never as an id.
    if ! SESSION_IDS_ERR="$(mktemp "${TMPDIR:-/tmp}/pre-commit-session-ids.XXXXXX")"; then
      echo "[pre-commit] blocked: could not allocate the session-id check's error log" >&2
      exit 1
    fi
    GIT_INDEX_FILE="$COMMIT_INDEX_FILE" node "$SESSION_IDS_CHECK" --staged --repo "$ROOT" 2>"$SESSION_IDS_ERR" || SESSION_IDS_RC=$?
    SESSION_IDS_SECONDS=$((SECONDS - SESSION_IDS_STARTED))
    cat "$SESSION_IDS_ERR" >&2
    if [ "$SESSION_IDS_RC" -ne 0 ]; then
      if [ "$SESSION_IDS_RC" -eq 1 ] && grep -q 'FAIL: .* real session-id token' "$SESSION_IDS_ERR"; then
        echo "[pre-commit] blocked: session-id check reports a real session id in a public-bound staged file" >&2
        echo "[pre-commit] fix it: replace the id with a made-up one, or run tools/audit/scrub-session-ids.js --write on those files" >&2
      else
        # The check's own error: its first line that names one, else its first non-empty line.
        SESSION_IDS_CAUSE="$(grep -m1 -E 'error:|Error' "$SESSION_IDS_ERR" || grep -m1 -v '^[[:space:]]*$' "$SESSION_IDS_ERR" || true)"
        SESSION_IDS_CAUSE="${SESSION_IDS_CAUSE:-no error text (exit $SESSION_IDS_RC)}"
        echo "[pre-commit] blocked: session-id check unmeasured (exit $SESSION_IDS_RC): $SESSION_IDS_CAUSE" >&2
        echo "[pre-commit] fix it: repair that error (a bad or stale index: rebuild it with tools/audit/build-session-index.js); no file was judged" >&2
      fi
      rm -f "$SESSION_IDS_ERR"
      exit 1
    fi
    rm -f "$SESSION_IDS_ERR"
    echo "[pre-commit] privacy: session-ids ${SESSION_IDS_SECONDS}s"
    # The WHOLE-index counterpart of that per-part warning. The per-part warning above only
    # fires while a commit is being judged, and it compares the index to the commit; this one is about
    # the index ITSELF going stale on a machine whose daily refresh stopped running. The check's
    # --stale-warning mode resolves the same index and prints ONE value-free line when its OLDEST part is
    # more than 7 days old (the fix: node tools/audit/refresh-session-index.js). It is a WARNING, never a
    # gate: a missing/malformed index or a check that cannot load prints nothing, and no exit code moves.
    SESSION_IDS_STALE="$(node "$SESSION_IDS_CHECK" --stale-warning 2>/dev/null || true)"
    if [ -n "$SESSION_IDS_STALE" ]; then
      printf '[pre-commit] warning: %s\n' "$SESSION_IDS_STALE" >&2
    fi
  fi
  # The full gate's oss-isolation-lint phase asks this over a whole rev; a merge-first
  # commit never reaches it, so the STAGED index is asked here: is an UNKNOWN UUID-shaped string being
  # committed into a public-bound file? Exit 1 blocks as a finding, exit 2 is unmeasured and refuses
  # too, exit 0 covers a clean index and the check's own could-not-apply report. It is guarded
  # despite the export tooling routing `retired` (the export carries no copy), and its report is
  # value-free: paths and counts only.
  STAGED_UUIDS_CHECK="$ROOT/tools/export/check-staged-uuids.js"
  if [ -f "$STAGED_UUIDS_CHECK" ]; then
    STAGED_UUIDS_STARTED="$SECONDS"
    STAGED_UUIDS_RC=0
    STAGED_UUIDS_BASE=""
    [ -n "$PLAN_BASE_OID" ] && STAGED_UUIDS_BASE="--changed-from $PLAN_BASE_OID"
    if ! STAGED_UUIDS_ERR="$(mktemp "${TMPDIR:-/tmp}/pre-commit-staged-uuids.XXXXXX")"; then
      echo "[pre-commit] blocked: could not allocate the uuid check's error log" >&2
      exit 1
    fi
    # shellcheck disable=SC2086 (STAGED_UUIDS_BASE is a deliberately possibly-empty word list)
    GIT_INDEX_FILE="$COMMIT_INDEX_FILE" node "$STAGED_UUIDS_CHECK" --staged --repo "$ROOT" $STAGED_UUIDS_BASE 2>"$STAGED_UUIDS_ERR" || STAGED_UUIDS_RC=$?
    STAGED_UUIDS_SECONDS=$((SECONDS - STAGED_UUIDS_STARTED))
    cat "$STAGED_UUIDS_ERR" >&2
    if [ "$STAGED_UUIDS_RC" -ne 0 ]; then
      if [ "$STAGED_UUIDS_RC" -eq 1 ] && grep -q 'FAIL: .* unknown uuid-shaped' "$STAGED_UUIDS_ERR"; then
        echo "[pre-commit] blocked: unknown uuid-shaped string in a public-bound staged file (paths and counts above)" >&2
        echo "[pre-commit] fix it: replace it with an obviously synthetic placeholder (a repeated run or low-entropy id; see tools/export/lib/uuid-shaped.js classify) or prove it synthetic in lint/uuid-allow.json (isolated commit)" >&2
      else
        STAGED_UUIDS_CAUSE="$(grep -m1 -E 'error:|Error' "$STAGED_UUIDS_ERR" || grep -m1 -v '^[[:space:]]*$' "$STAGED_UUIDS_ERR" || true)"
        STAGED_UUIDS_CAUSE="${STAGED_UUIDS_CAUSE:-no error text (exit $STAGED_UUIDS_RC)}"
        echo "[pre-commit] blocked: uuid check unmeasured (exit $STAGED_UUIDS_RC): $STAGED_UUIDS_CAUSE" >&2
        echo "[pre-commit] fix it: repair the error it names (it says what could not be read); no file was judged" >&2
      fi
      rm -f "$STAGED_UUIDS_ERR"
      exit 1
    fi
    rm -f "$STAGED_UUIDS_ERR"
    echo "[pre-commit] privacy: staged-uuids ${STAGED_UUIDS_SECONDS}s"
  fi
  # The full gate's
  # oss-isolation-lint phase asks `routes --check` over a whole rev, and a merge-first commit never
  # reaches it -- so an added or renamed path with no destination could land and only be found by the
  # next sync. The STAGED index is asked here instead: every staged ADDED/RENAMED path must route to a
  # non-null destination in the STAGED export routing registry, so a commit that adds a rule and the
  # file it routes together still passes. Exit 1 blocks as a finding, exit 2 is unmeasured and
  # refuses too, exit 0 covers a clean index and the check's own not-applicable report (a
  # destination tree carries no routing). It is guarded despite the export tooling routing `retired` (the
  # export carries no copy), and its report is value-free: paths only, never a file's contents.
  STAGED_ROUTES_CHECK="$ROOT/tools/export/check-staged-routes.js"
  if [ -f "$STAGED_ROUTES_CHECK" ]; then
    STAGED_ROUTES_STARTED="$SECONDS"
    STAGED_ROUTES_RC=0
    STAGED_ROUTES_BASE=""
    [ -n "$PLAN_BASE_OID" ] && STAGED_ROUTES_BASE="--changed-from $PLAN_BASE_OID"
    if ! STAGED_ROUTES_ERR="$(mktemp "${TMPDIR:-/tmp}/pre-commit-staged-routes.XXXXXX")"; then
      echo "[pre-commit] blocked: could not allocate the staged-routes check's error log" >&2
      exit 1
    fi
    # shellcheck disable=SC2086 (STAGED_ROUTES_BASE is a deliberately possibly-empty word list)
    GIT_INDEX_FILE="$COMMIT_INDEX_FILE" node "$STAGED_ROUTES_CHECK" --staged --repo "$ROOT" $STAGED_ROUTES_BASE 2>"$STAGED_ROUTES_ERR" || STAGED_ROUTES_RC=$?
    STAGED_ROUTES_SECONDS=$((SECONDS - STAGED_ROUTES_STARTED))
    cat "$STAGED_ROUTES_ERR" >&2
    if [ "$STAGED_ROUTES_RC" -ne 0 ]; then
      if [ "$STAGED_ROUTES_RC" -eq 1 ] && grep -q 'FAIL: .* route to no destination' "$STAGED_ROUTES_ERR"; then
        echo "[pre-commit] blocked: a staged added/renamed path routes to no destination (paths above)" >&2
        echo "[pre-commit] fix it: add a rule to tools/export/routing.json (isolated commit if it changes privacy) or move the file under a routed directory" >&2
      else
        STAGED_ROUTES_CAUSE="$(grep -m1 -E 'error:|Error' "$STAGED_ROUTES_ERR" || grep -m1 -v '^[[:space:]]*$' "$STAGED_ROUTES_ERR" || true)"
        STAGED_ROUTES_CAUSE="${STAGED_ROUTES_CAUSE:-no error text (exit $STAGED_ROUTES_RC)}"
        echo "[pre-commit] blocked: staged-routes check unmeasured (exit $STAGED_ROUTES_RC): $STAGED_ROUTES_CAUSE" >&2
        echo "[pre-commit] fix it: repair the error it names (it says what could not be read); no file was judged" >&2
      fi
      rm -f "$STAGED_ROUTES_ERR"
      exit 1
    fi
    rm -f "$STAGED_ROUTES_ERR"
    echo "[pre-commit] privacy: staged-routes ${STAGED_ROUTES_SECONDS}s"
  fi
  # The company gate judged every surface EXCEPT the one a commit
  # actually is -- the index being written. Its whole-tree surface is unusable in a hook (minutes,
  # thousands of pre-existing findings, exit 2), so a company/privacy hit that
  # reached a commit was found only by the NEXT OSS sync round. The gate's own `--staged` surface reads
  # THAT index -- the same GIT_INDEX_FILE the scan above reads, through the ENGINE's own index reader,
  # never a second one -- and measures only the staged added/modified/copied delta, taking each file's
  # bytes from the index (never the working tree) and feeding them through the same per-file measurement
  # path the existing surfaces use, so a finding here renders exactly as a `--tree` finding does.
  # TOOLS MODE ONLY, by the same test this block already uses to choose --generic-only/--source dest: a
  # destination tree carries neither the company policy nor its review/term inputs, and running it there
  # would be an unmeasured check that refuses every commit. In destination mode the step is skipped
  # exactly as before.
  # Exit 1 blocks as a finding, exit 2 is unmeasured (an index that cannot be read) and refuses too --
  # a check that cannot run is never a pass. The gate's report is value-free by construction:
  # path, line, check, rule and a sha prefix only, never a matched value. There is no env
  # variable, flag or file that skips this step (design rule: no opt-out).
  # ONE narrow exception: the gate's two machine-local private inputs (people.txt and
  # session-index.json) live only on a box they were copied to, and on a box that does not carry them
  # a check that cannot run must NOT refuse every commit. So the step passes
  # `--missing-private-inputs could-not-apply`, and a run whose ONLY unmeasured entries are those two
  # ABSENT files (never present-but-broken) exits 0 with the verdict `could-not-apply`: the step then
  # prints a LOUD could-not-apply line naming the missing files -- never the `privacy: company-gate Ns`
  # pass line -- and continues. A finding still wins (exit 1), and any other unmeasured entry still
  # refuses (exit 2); the flag skips no check and can never mask a hit.
  if [ -f "$ROOT/tools/export/routing.json" ]; then
    COMPANY_GATE_STARTED="$SECONDS"
    COMPANY_GATE_RC=0
    COMPANY_GATE_BASE=""
    [ -n "$PLAN_BASE_OID" ] && COMPANY_GATE_BASE="--changed-from $PLAN_BASE_OID"
    if ! COMPANY_GATE_ERR="$(mktemp "${TMPDIR:-/tmp}/pre-commit-company-gate.XXXXXX")"; then
      echo "[pre-commit] blocked: could not allocate the company-gate check's error log" >&2
      exit 1
    fi
    # The finding lines go to STDOUT (the gate's report), so they are printed as they arrive; only the
    # gate's own errors are captured, for the refusal message below.
    # shellcheck disable=SC2086 (COMPANY_GATE_BASE is a deliberately possibly-empty word list)
    GIT_INDEX_FILE="$COMMIT_INDEX_FILE" node "$ROOT/tools/privacy/cli.js" company-gate --staged --repo "$ROOT" --missing-private-inputs could-not-apply $COMPANY_GATE_BASE 2>"$COMPANY_GATE_ERR" || COMPANY_GATE_RC=$?
    COMPANY_GATE_SECONDS=$((SECONDS - COMPANY_GATE_STARTED))
    cat "$COMPANY_GATE_ERR" >&2
    if [ "$COMPANY_GATE_RC" -ne 0 ]; then
      if [ "$COMPANY_GATE_RC" -eq 1 ]; then
        echo "[pre-commit] blocked: company gate reports a company/privacy finding on the staged index (path, line, check and rule above -- never a matched value)" >&2
        echo "[pre-commit] fix it: remove or replace the hit, or route the file away from the OSS export; only STAGED files are judged, so fixing and re-adding is enough" >&2
      else
        COMPANY_GATE_CAUSE="$(grep -m1 -E 'error:|Error' "$COMPANY_GATE_ERR" || grep -m1 -v '^[[:space:]]*$' "$COMPANY_GATE_ERR" || true)"
        COMPANY_GATE_CAUSE="${COMPANY_GATE_CAUSE:-no error text (exit $COMPANY_GATE_RC)}"
        echo "[pre-commit] blocked: company gate unmeasured (exit $COMPANY_GATE_RC): $COMPANY_GATE_CAUSE" >&2
        echo "[pre-commit] fix it: repair the error it names (it says what could not be read); no file was judged" >&2
      fi
      rm -f "$COMPANY_GATE_ERR"
      exit 1
    fi
    # Exit 0: either a real pass, or the could-not-apply (the gate printed its own line naming
    # the missing files, captured above). The two must NOT read the same, so the could-not-apply case
    # prints its own loud lines -- naming the missing files and how to install them -- and a DISTINCT
    # timing line instead of the pass line `privacy: company-gate Ns`.
    if COMPANY_GATE_CNA="$(grep -m1 'company-gate: could-not-apply' "$COMPANY_GATE_ERR")"; then
      echo "[pre-commit] could-not-apply: the company gate could NOT apply on this machine -- this commit is NOT gated by its company/people or session-id checks" >&2
      echo "[pre-commit] $COMPANY_GATE_CNA" >&2
      echo "[pre-commit] install the missing private file(s) under \$XDG_CONFIG_HOME/ctm-memda/company-gate/ (people.txt and session-index.json) to enable the check on this box" >&2
      echo "[pre-commit] design rule: a check whose machine-local input is absent does not refuse the commit" >&2
      rm -f "$COMPANY_GATE_ERR"
      echo "[pre-commit] privacy: company-gate could-not-apply ${COMPANY_GATE_SECONDS}s"
    else
      rm -f "$COMPANY_GATE_ERR"
      echo "[pre-commit] privacy: company-gate ${COMPANY_GATE_SECONDS}s"
    fi
  fi
  # The company-scrub step. It is
  # ROUTE-AWARE: the detector blocks (exit 1) ONLY a short-form company identifier on a staged line
  # whose routed destination ERRORS on the `company` class (`oss`, `site`), and reports -- never
  # blocks -- the same identifier on a personal/company/retired-routed path, because the OSS/site
  # export is the one surface where the short form leaks; a personal/company path legitimately carries
  # it. Directly after the company-gate step, in the same tools-mode block, with the same shape:
  # elapsed seconds on pass; exit 1 (a finding) and exit 2 (unmeasured) both refuse, because a check
  # that cannot run is never a pass. Guarded by the tool's own presence: tools/company-scrub/**
  # routes personal, so the OSS export (memda-oss) carries no copy and skips the step silently. The
  # report is value-free (rule 4): path, line, rule and destination only, never a matched value. There
  # is no env opt-out (design rule).
  if [ -f "$ROOT/tools/company-scrub/cli.js" ]; then
    COMPANY_SCRUB_STARTED="$SECONDS"
    COMPANY_SCRUB_RC=0
    if ! COMPANY_SCRUB_ERR="$(mktemp "${TMPDIR:-/tmp}/pre-commit-company-scrub.XXXXXX")"; then
      echo "[pre-commit] blocked: could not allocate the company-scrub check's error log" >&2
      exit 1
    fi
    # The finding lines go to STDOUT (the tool's report): they are CAPTURED, not streamed, and printed
    # below only when the step refuses -- a pass prints nothing but the timing line, keeping the hook's
    # output short. Only the tool's own errors are captured to the file, for the refusal message below.
    COMPANY_SCRUB_OUT="$(GIT_INDEX_FILE="$COMMIT_INDEX_FILE" node "$ROOT/tools/company-scrub/cli.js" detect --staged --gate --root "$ROOT" 2>"$COMPANY_SCRUB_ERR")" || COMPANY_SCRUB_RC=$?
    COMPANY_SCRUB_SECONDS=$((SECONDS - COMPANY_SCRUB_STARTED))
    if [ "$COMPANY_SCRUB_RC" -ne 0 ]; then
      if [ -n "$COMPANY_SCRUB_OUT" ]; then printf '%s\n' "$COMPANY_SCRUB_OUT"; fi
      cat "$COMPANY_SCRUB_ERR" >&2
      if [ "$COMPANY_SCRUB_RC" -eq 1 ]; then
        echo "[pre-commit] blocked: company-scrub reports a short-form company identifier on an oss/site-routed staged line (path, line, rule above -- never a matched value)" >&2
        echo "[pre-commit] fix it: node tools/company-scrub/cli.js remove --paths <file> --write, or rename the identifier; personal/company-routed paths are report-only" >&2
      else
        COMPANY_SCRUB_CAUSE="$(grep -m1 -E 'error:|Error' "$COMPANY_SCRUB_ERR" || grep -m1 -v '^[[:space:]]*$' "$COMPANY_SCRUB_ERR" || true)"
        COMPANY_SCRUB_CAUSE="${COMPANY_SCRUB_CAUSE:-no error text (exit $COMPANY_SCRUB_RC)}"
        echo "[pre-commit] blocked: company-scrub unmeasured (exit $COMPANY_SCRUB_RC): $COMPANY_SCRUB_CAUSE" >&2
      fi
      rm -f "$COMPANY_SCRUB_ERR"
      exit 1
    fi
    rm -f "$COMPANY_SCRUB_ERR"
    echo "[pre-commit] privacy: company-scrub ${COMPANY_SCRUB_SECONDS}s"
  fi
fi

# The EXTERNAL guard, run right after the privacy step above. What a staged commit must not
# carry is a policy of the machine that runs the hooks, not of this tree, so the guard itself lives
# OUTSIDE this repo and this tree names nothing about it. Which guard to run -- if any -- is the
# repo's own configuration:
#
#   git config --get memda.externalGuard      -> the guard's path (no default, no fallback)
#   git config --bool memda.leakScanRequired  -> "true" makes an unset or missing guard a REFUSAL
#
# The guard is invoked as `<guard> staged --root "$ROOT"` (`.js` runs under node, anything else is
# executed directly) and prints its own rows to stdout, one per finding. Exit 0 is clean and exit 3 is
# "no finding, but a check did not run" (the guard names it on stderr, and the line passes straight
# through): both allow the commit. Exit 1 (a finding) prints the rows above it and exit 2 (unmeasured)
# REFUSE the commit, since a check that cannot run is never a pass; any other exit code is
# treated as unmeasured and also refuses. The report is value-free: the rows name a locator, a
# check and a rule, never the matched text. An unset configuration, or one naming a file that is not
# there, runs no guard: one line on stderr and the commit proceeds, which is what an exported tree,
# carrying no such configuration, always sees -- UNLESS the repo sets memda.leakScanRequired=true, in
# which case "no guard ran" is itself the refusal (see below). This step sits OUTSIDE the fast-mode
# switch above: no environment variable, flag or file skips it (design rule).
#
# memda.leakScanRequired=true turns the two NOT RUN cases into a refusal. A policy machine sets
# it so a silently unset or moved guard cannot let an ungated commit through; an exported tree carries
# no git config, so unset (or false) keeps the old "one line and proceed" behaviour exactly. The
# config is read with `git -C "$ROOT" config --bool` (it names no path and no repo), so nothing here
# reveals where the guard lives.
EXTERNAL_GUARD="$(git -C "$ROOT" config --get memda.externalGuard 2>/dev/null || true)"
LEAK_SCAN_REQUIRED="$(git -C "$ROOT" config --bool memda.leakScanRequired 2>/dev/null || true)"
if [ -z "$EXTERNAL_GUARD" ]; then
  if [ "$LEAK_SCAN_REQUIRED" = "true" ]; then
    echo "[pre-commit] blocked: external guard required (memda.leakScanRequired=true) but NOT RUN: memda.externalGuard is not set" >&2
    exit 1
  fi
  echo "pre-commit: external guard NOT RUN: memda.externalGuard is not set" >&2
elif [ ! -f "$EXTERNAL_GUARD" ]; then
  if [ "$LEAK_SCAN_REQUIRED" = "true" ]; then
    echo "[pre-commit] blocked: external guard required (memda.leakScanRequired=true) but NOT RUN: $EXTERNAL_GUARD not found" >&2
    exit 1
  fi
  echo "pre-commit: external guard NOT RUN: $EXTERNAL_GUARD not found" >&2
else
  EXTERNAL_GUARD_RC=0
  echo "pre-commit: external guard: $EXTERNAL_GUARD staged --root $ROOT"
  case "$EXTERNAL_GUARD" in
    *.js) node "$EXTERNAL_GUARD" staged --root "$ROOT" || EXTERNAL_GUARD_RC=$? ;;
    *) "$EXTERNAL_GUARD" staged --root "$ROOT" || EXTERNAL_GUARD_RC=$? ;;
  esac
  case "$EXTERNAL_GUARD_RC" in
    0) : ;;
    3) echo "[pre-commit] external guard: a check did not run (see its NOT RUN line above) -- allowing the commit" >&2 ;;
    1|2)
      echo "[pre-commit] blocked: the external guard refused the staged change (findings above)" >&2
      echo "[pre-commit] fix it: address the finding in the staged files, then commit again" >&2
      exit 1
      ;;
    *)
      echo "[pre-commit] blocked: the external guard is unmeasured (exit $EXTERNAL_GUARD_RC)" >&2
      exit 1
      ;;
  esac
fi

# Gate the STAGED INDEX, not the working tree. Before
# this fix, this hook ran test-gate.sh against whatever files happened to be on
# disk -- `git add -p` a hunk, leave a red edit sitting unstaged next to it, and
# the hook tested the unstaged mess (wrong verdict either direction: a genuinely
# red staged change could pass because the unstaged tree looked fine, or a green
# staged change could get blocked by unrelated unstaged noise). `git write-tree`
# snapshots exactly what `git commit` would use; `git archive` of that tree-ish
# materializes it into a scratch dir with no worktree/commit-ish plumbing needed
# (the cheapest option that still preserves the repo's layout -- see
# tools/test-gate.sh's --merged-tree for the sibling temp-worktree pattern this
# mirrors). node_modules is untracked, so each project's install is symlinked in
# from THIS checkout rather than reinstalled -- keeps hook wall-time sane.
# Under $ROOT/.worktrees (gitignored, same home as nightly-gate's worktree), NOT
# $TMPDIR: several tests are location-sensitive by design (e.g.
# tests/hermetic-agent-launch-guard.test.js resolves production entrypoints
# relative to the repo tree) and legitimately fail when the tree runs from
# /var/folders — observed as 60 phantom failures on this hook's first live run.
#
# BEFORE creating another one, reclaim what earlier runs left. The snapshot this
# hook is about to materialize is released by the EXIT trap below, but a hook that is SIGKILLed (a
# CTM restart, tools/bounded.js's SIGTERM followed 1 s later by SIGKILL, a session teardown) never runs
# that trap -- these accumulate over time (some with a full tree, some whose `.git` file
# the interrupted cleanup had already removed, so `git worktree remove` refused them, and some whose
# directory was already gone but whose LOCKED entry `git worktree prune` therefore never dropped).
# tools/precommit-staged-sweep.js removes only entries that are provably dead (see its header): the
# gate pid is gone, HEAD is the snapshot commit and nothing else is unreachable from it, nothing
# inside has been touched for 2 h, and no live process holds a cwd/open file inside it. It is
# scoped to `precommit-staged.*` under a `.worktrees` directory and touches nothing else, it is
# bounded (--max 3, --deadline-ms 20000), and its stdout/stderr are discarded: it can never change
# this hook's verdict. Guarded like the optional helpers just below, so a checkout that predates
# it sweeps nothing and behaves exactly as it did before.
PRECOMMIT_SWEEP="$ROOT/$BIN_NAME/precommit-staged-sweep.js"
[ -f "$PRECOMMIT_SWEEP" ] || PRECOMMIT_SWEEP=""
if [ -n "$PRECOMMIT_SWEEP" ]; then
  node "$PRECOMMIT_SWEEP" --repo "$ROOT" >/dev/null 2>&1 || true
fi
mkdir -p "$ROOT/.worktrees"
STAGED_TMP="$(mktemp -d "$ROOT/.worktrees/precommit-staged.XXXXXX")"
# The staged snapshot is a checkout in THIS repo's layout, so its bin directory has the
# same NAME as ours (BIN_NAME above). Spelled through the variable, not the literal
# `bin`, so the export -- where that directory is `tools` -- runs the gate that is
# actually there instead of a path that does not exist.
STAGED_BIN="$STAGED_TMP/$BIN_NAME"
# The machine-level program batch gate SLOT and the tree-keyed gate
# DEDUPE helper. Both are resolved once, here, so the EXIT trap below can release the slot on every
# exit path (a hook that dies mid-gate must never leave the machine's one program gate slot held).
# A checkout that predates those helpers has neither file: every use below is guarded, and the hook then
# behaves byte-for-byte as it did before.
PROGRAM_GATE_SLOT="$ROOT/tools/program-gate-slot.js"
[ -f "$PROGRAM_GATE_SLOT" ] || PROGRAM_GATE_SLOT=""
GATE_DEDUPE="$ROOT/tools/gate-dedupe.js"
[ -f "$GATE_DEDUPE" ] || GATE_DEDUPE=""
# BATCH_SLOT_HELD is 1 only while THIS hook owns the machine program batch gate slot (see `acquire` below).
BATCH_SLOT_HELD=0
# Bounds: how long a batch commit waits for the machine slot, and how long a lane pre-check
# waits for a batch gate to finish. Both are FINITE by construction (CLAUDE.md: never an unbounded
# watcher); on timeout the helper exits 75 and the hook refuses the commit rather than piling on.
BATCH_SLOT_WAIT_MS="${BATCH_SLOT_WAIT_MS:-900000}"
PRECHECK_SLOT_WAIT_MS="${PRECHECK_SLOT_WAIT_MS:-900000}"
DEDUPE_WAIT_MS="${DEDUPE_WAIT_MS:-900000}"
# The snapshot is created `--lock`ed (see the `worktree add`
# below), so a git-mediated remover needs `--force --force` -- a single
# `--force` now fails loudly instead of silently deleting the live snapshot.
# Stop the sentinel by ITS OWN pid BEFORE removing the snapshot, so the
# hook's own teardown is never reported as a loss. Both are silent and both are
# guarded: the sentinel only exists on a checkout that has the sourced lib.
cleanup_staged_tmp() {
  # This function is the only thing that reclaims the snapshot worktree below, and it
  # is routinely interrupted (a second signal arriving mid-cleanup, a SIGKILL a second later). Ignore
  # further INT/TERM/HUP for the rest of the teardown, so a signal that lands while we are already
  # cleaning up cannot cut the cleanup short or re-enter this function.
  trap '' INT TERM HUP
  # UNLOCK FIRST, before anything slow. It is one fast git call, and it is what
  # makes a cut-off cleanup recoverable: an entry left UNLOCKED is one `git worktree prune` (and
  # tools/precommit-staged-sweep.js on the next run) can reclaim, whereas a locked one is unreclaimable
  # without --force -- several were directories already gone and still
  # locked, so prune had never been able to drop them. The steps below (`node` for the slot release,
  # the sentinel wait, `git worktree remove` over a 12k-17k file tree) are the slow ones and may
  # never run; this one must.
  git -C "$ROOT" worktree unlock "$STAGED_TMP" >/dev/null 2>&1 || true
  # Host-TMPDIR scratch goes FIRST: this hook is frequently stopped mid-gate (a
  # session stop, a runner deadline) and the trap then runs inside a teardown whose killer may
  # SIGKILL it a second later. The gate log is the one entry this function owns in the HOST
  # temp dir, nothing reads it after the gate has decided, and the steps below are the slow
  # ones (the sentinel wait, a `node` start for the slot release, `git worktree remove`), so
  # releasing it here is what survives a SIGTERM-then-SIGKILL teardown.
  rm -f "${GATE_LOG:-}"
  # Disk-leak fix: the privacy report is released on every path AFTER this trap too.
  # The block above already removes it on its own two exits (which the trap cannot see), so this
  # is the belt for a path that reached the trap with the file still set -- nothing else reads it.
  rm -f "${PRIVACY_JSON:-}"
  if [ -n "${SNAPSHOT_SENTINEL_PID:-}" ]; then
    kill "$SNAPSHOT_SENTINEL_PID" 2>/dev/null || true
    wait "$SNAPSHOT_SENTINEL_PID" 2>/dev/null || true
  fi
  # The machine's one program batch gate slot is released on EVERY exit path, so a
  # killed/blocked hook never leaves the next batch waiting on a dead pid (the next acquirer would
  # reclaim it, but this keeps the common case clean).
  if [ "${BATCH_SLOT_HELD:-0}" = "1" ] && [ -n "${PROGRAM_GATE_SLOT:-}" ]; then
    node "$PROGRAM_GATE_SLOT" release --pid $$ >/dev/null 2>&1 || true
  fi
  git -C "$ROOT" worktree remove --force --force "$STAGED_TMP" >/dev/null 2>&1 || true
  rm -rf "$STAGED_TMP"
}
# Trap INT/TERM/HUP EXPLICITLY, each handler exiting 128+signal (130/143/129), so the
# EXIT trap above does the cleanup on every catchable signal AND the hook's exit status is a NUMBER
# the caller can read. Bash defers a trap until the foreground child exits, so a signal during a long
# gate runs this only once the gate process is gone -- which is exactly when cleanup_staged_tmp is
# safe to run. With the default disposition: bash DOES run the EXIT trap after
# INT/TERM/HUP, but reports the death as a signal (`code null, signal SIGTERM`) instead of a status,
# and SIGKILL runs nothing at all. Those uncatchable deaths are the worktree pile-up, and
# tools/precommit-staged-sweep.js -- run at the top of this hook -- is what reclaims them; these traps
# are what keep the catchable ones orderly.
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
trap cleanup_staged_tmp EXIT

TREE_ISH="$(git -C "$ROOT" write-tree 2>&1)"
if [ $? -ne 0 ]; then
  echo "[pre-commit] blocked: git write-tree failed (unmerged index?): $TREE_ISH" >&2
  exit 1
fi
# A bare `git archive | tar` materialization has NO .git — doc-status-lint's
# `git cat-file -e` SHA verification (and anything else git-aware in the gate)
# fails wholesale in such a tree (observed: 196 phantom doc problems on the first
# live run of this hook). A detached worktree at a throwaway commit of the staged
# tree keeps full git context; the dangling temp commit is gc-fodder, never a ref.
SNAPSHOT_PARENTS=(-p HEAD)
# The snapshot's OTHER parents, in MERGE_HEAD order. The plan
# base is chosen from HEAD plus these (see the --plan-base block below the gate-argv
# probes): an author's merge-of-main has the branch at HEAD and main at MERGE_HEAD.
MERGE_HEAD_OIDS=()
MERGE_HEAD_PATH="$(git -C "$ROOT" rev-parse --git-path MERGE_HEAD 2>&1)"
if [ $? -ne 0 ] || [ -z "$MERGE_HEAD_PATH" ]; then
  echo "[pre-commit] blocked: could not locate MERGE_HEAD: $MERGE_HEAD_PATH" >&2
  exit 1
fi
case "$MERGE_HEAD_PATH" in /*) : ;; *) MERGE_HEAD_PATH="$ROOT/$MERGE_HEAD_PATH" ;; esac
if [ -e "$MERGE_HEAD_PATH" ]; then
  if [ ! -r "$MERGE_HEAD_PATH" ]; then
    echo "[pre-commit] blocked: MERGE_HEAD is not readable: $MERGE_HEAD_PATH" >&2
    exit 1
  fi
  if ! MERGE_HEAD_CONTENT="$(cat "$MERGE_HEAD_PATH")"; then
    echo "[pre-commit] blocked: could not read MERGE_HEAD: $MERGE_HEAD_PATH" >&2
    exit 1
  fi
  MERGE_HEAD_COUNT=0
  while IFS= read -r MERGE_HEAD_OID || [ -n "$MERGE_HEAD_OID" ]; do
    if [ -z "$MERGE_HEAD_OID" ]; then
      echo "[pre-commit] blocked: MERGE_HEAD contains an empty commit id" >&2
      exit 1
    fi
    case "$MERGE_HEAD_OID" in *[!0-9a-fA-F]*)
      echo "[pre-commit] blocked: MERGE_HEAD contains an invalid commit id" >&2
      exit 1
    esac
    if ! git -C "$ROOT" cat-file -e "$MERGE_HEAD_OID^{commit}" 2>/dev/null; then
      echo "[pre-commit] blocked: MERGE_HEAD names an unknown commit" >&2
      exit 1
    fi
    SNAPSHOT_PARENTS+=(-p "$MERGE_HEAD_OID")
    MERGE_HEAD_OIDS+=("$MERGE_HEAD_OID")
    MERGE_HEAD_COUNT=$((MERGE_HEAD_COUNT + 1))
  done <<< "$MERGE_HEAD_CONTENT"
  if [ "$MERGE_HEAD_COUNT" -eq 0 ]; then
    echo "[pre-commit] blocked: MERGE_HEAD is empty" >&2
    exit 1
  fi
fi
STAGED_COMMIT="$(git -C "$ROOT" commit-tree "$TREE_ISH" "${SNAPSHOT_PARENTS[@]}" -m "pre-commit staged-index snapshot (temporary, unreferenced)")"
if [ -z "$STAGED_COMMIT" ]; then
  echo "[pre-commit] blocked: could not snapshot the staged index" >&2
  exit 1
fi
rmdir "$STAGED_TMP" 2>/dev/null || true
if ! git -C "$ROOT" worktree add --detach --lock --reason "pre-commit gate pid $$" --quiet "$STAGED_TMP" "$STAGED_COMMIT"; then
  echo "[pre-commit] blocked: could not materialize the staged index worktree" >&2
  exit 1
fi
# The gate must validate the exact staged runtime, not the compatible working tree.
GIT_COMMON_DIR="$(git -C "$ROOT" rev-parse --git-common-dir)"
case "$GIT_COMMON_DIR" in /*) : ;; *) GIT_COMMON_DIR="$ROOT/$GIT_COMMON_DIR" ;; esac

# --- Never gate the same tree twice --------------------------------
# BEFORE any gate branch below (the resolver lane, the program lane pre-check, the full commit
# gate): if this exact staged tree already has a PASS proof in the landing queue's proof store, or
# a gate for it is IN FLIGHT on this machine, this commit joins that run instead of starting a
# third gate on it ("three same-commit gates").
#
# The decision lives in tools/gate-dedupe.js so it is unit-testable: exit 0 = JOIN (do not gate),
# exit 1 = proceed (no proof, no live in-flight run). Any other exit code — an unreadable store, a
# missing helper on a checkout that predates the dedupe helper — is "proceed", i.e. gate exactly as before: a
# dedupe that cannot answer must never turn a red tree green.
if [ -n "$GATE_DEDUPE" ]; then
  DEDUPE_TREE="$(git -C "$ROOT" rev-parse --verify --quiet "$TREE_ISH^{tree}" 2>/dev/null)" || DEDUPE_TREE=""
  [ -n "$DEDUPE_TREE" ] || DEDUPE_TREE="$TREE_ISH"
  DEDUPE_RC=0
  DEDUPE_OUT="$(node "$GATE_DEDUPE" check --git-dir "$GIT_COMMON_DIR" --tree "$DEDUPE_TREE" --wait-ms "$DEDUPE_WAIT_MS" 2>&1)" || DEDUPE_RC=$?
  DEDUPE_DECISION="$(printf '%s\n' "$DEDUPE_OUT" | sed -n 's/^decision=//p' | tail -1)"
  DEDUPE_VERDICT="$(printf '%s\n' "$DEDUPE_OUT" | sed -n 's/^verdict=//p' | tail -1)"
  if [ "$DEDUPE_RC" -eq 0 ] && [ "$DEDUPE_DECISION" = "join_proof" ]; then
    echo "[pre-commit] proof exists for $DEDUPE_TREE; joining it"
    echo "$DEDUPE_OUT"
    exit 0
  fi
  if [ "$DEDUPE_RC" -eq 0 ] && [ "$DEDUPE_DECISION" = "join_run" ] && [ "$DEDUPE_VERDICT" = "PASS" ]; then
    echo "[pre-commit] a gate for $DEDUPE_TREE already PASSed (in-flight run joined); not gating again"
    echo "$DEDUPE_OUT"
    exit 0
  fi
  case "$DEDUPE_DECISION" in
    proceed) : ;;
    *) echo "[pre-commit] gate dedupe unavailable (rc=$DEDUPE_RC); running the normal gate" ;;
  esac
fi

VERIFIER="$GIT_COMMON_DIR/ctm-test-broker-bootstrap/test-broker-protocol.js"
[ -f "$VERIFIER" ] || VERIFIER="$ROOT/tools/test-broker-protocol.js"
if ! node "$VERIFIER" --root "$STAGED_TMP" >/dev/null; then
  echo "[pre-commit] blocked: staged index is incompatible with the fair broker protocol" >&2
  exit 1
fi
. "$ROOT/tools/lib-tree-subs.sh"
if ! ctm_load_tree_subs "$ROOT"; then
  echo "[pre-commit] blocked: cannot read the dependency tree list (tools/deps-doctor.js TREE_SUBS)" >&2
  exit 1
fi
# Borrow each tree's install into the staged snapshot AND rebind in-repo `file:` dependencies
# to the STAGED tree (tools/deps-doctor.js --materialize, list = TREE_SUBS). A wholesale symlink
# would resolve the linked runtime package back into the live checkout, so the hook would gate
# live bytes while claiming to gate the staged index (a linked-tree failure on `ws`).
# The source is ctm_dep_source, which is THIS committing tree when it has installs and
# otherwise the canonical checkout -- a fresh `git worktree add` has no node_modules, so
# borrowing from the committing tree alone links nothing (four trees symlinked by hand).
# A committing tree can be
# PARTIALLY linked -- only some TREE_SUBS trees set up by hand -- and one --source then skips the
# rest with `source-absent`, failing the staged deps phase although the canonical checkout holds a
# complete install for every one (the linked trees).
# ctm_dep_fallback names the canonical checkout PER PROJECT (empty when there is none, which
# deps-doctor reads as "no fallback" -- today's behaviour, byte for byte).
if ! node "$ROOT/tools/deps-doctor.js" --materialize --source "$(ctm_dep_source "$ROOT")" --fallback-source "$(ctm_dep_fallback "$ROOT")" --target "$STAGED_TMP"; then
  echo "[pre-commit] blocked: dependency materialization failed for the staged snapshot" >&2
  exit 1
fi
# Verify-or-die: background-invoked runs of this hook produced staged
# trees whose <package>/node_modules symlink was ABSENT — module resolution then
# walked UP out of the staged tree into the live checkout's stale root node_modules
# (strip-ansi without ansi-regex) and ~47 DB-heavy test files failed with misleading
# "Cannot find module" errors. A missing link must be ITS OWN loud error, never a
# tree-walking mystery. Also assert the link actually resolves.
for SUB in "${CTM_TREE_SUBS[@]}"; do
  [ -n "$SUB" ] || continue
  DST="$STAGED_TMP/$SUB/node_modules"
  if [ -d "$ROOT/$SUB/node_modules" ] && [ ! -e "$DST/.package-lock.json" ] && [ ! -d "$DST" ]; then
    echo "[pre-commit] blocked: staged-tree node_modules link missing or dangling: $DST (ls follows)" >&2
    ls -ld "$DST" "$STAGED_TMP/$SUB" >&2 || true
    exit 1
  fi
done

# The staged worktree is disposable, but result JSON and its output artifacts are
# evidence. Link only the ignored per-project receipt directory back to this
# checkout; quarantine state and every tracked input remain in the
# staged tree. The adapter canonicalizes this immediate symlink parent before it
# records receipt and output paths, so deleting STAGED_TMP cannot strand links.
# The root tests/.results holds the persisted plan-*.json every
# project receipt's planPath points at, so it is linked back the same way.
# WHICH trees those are is the materializer's own list (tools/deps-doctor.js TREE_SUBS, loaded
# above), never a directory name spelled here: each tree's own array names that tree's package
# directories, so the loop is right in every layout. Its first element is
# the repository root (the empty string), which is the "." this loop used to name by hand, and a
# tree the checkout does not carry simply has no tests/ directory to link.
for SUB in "${CTM_TREE_SUBS[@]}"; do
  LIVE_RESULTS="$ROOT/$SUB/tests/.results"
  STAGED_RESULTS="$STAGED_TMP/$SUB/tests/.results"
  if [ -d "$ROOT/$SUB/tests" ] && [ ! -e "$STAGED_RESULTS" ]; then
    mkdir -p "$LIVE_RESULTS" "$(dirname "$STAGED_RESULTS")"
    ln -s "$LIVE_RESULTS" "$STAGED_RESULTS"
  fi
done

# The pre-commit hook runs
# --commit (unit tiers + lint + substrates + --changed selection); the Playwright
# render phases and the integration tiers run on pre-push (--fast) / nightly (--full).
#
# The staged snapshot's OWN tools/test-gate.sh may predate
# --commit/--root/routing (e.g. checking out an old commit, or a branch that
# hasn't picked up those flags yet). Detect that and fall back to the MAIN
# checkout's gate (which has --root and routing) pointed AT the staged
# snapshot via --root, instead of running a stale gate that doesn't understand
# --commit. HOOK_REPO_ROOT is the checkout that owns this hook (hooks are
# shared via .git/hooks across worktrees) -- derive it from git-common-dir's
# parent, since $ROOT here is the worktree that triggered the commit, not
# necessarily the checkout the shared hook lives in.
GIT_COMMON_DIR_REAL="$(git -C "$ROOT" rev-parse --git-common-dir)"
case "$GIT_COMMON_DIR_REAL" in
  /*) : ;;
  *) GIT_COMMON_DIR_REAL="$ROOT/$GIT_COMMON_DIR_REAL" ;;
esac
HOOK_REPO_ROOT="$(cd "$GIT_COMMON_DIR_REAL/.." && pwd)"

staged_gate_args=(--commit)
if grep -q MODE_STAGED_SNAPSHOT "$STAGED_BIN/test-gate.sh" 2>/dev/null; then
  staged_gate_args+=(--staged-snapshot)
fi
main_gate_args=(--commit)
if grep -q MODE_STAGED_SNAPSHOT "$HOOK_REPO_ROOT/tools/test-gate.sh" 2>/dev/null; then
  main_gate_args+=(--staged-snapshot)
fi

# Hand the gate the TARGET side of this snapshot instead of
# letting it default to HEAD~1. For an ordinary commit HEAD~1 is the branch's own
# parent and nothing changes; for an author's merge-of-main, HEAD~1 is the branch and
# MERGE_HEAD is main, so the default gated MAIN's delta (branch-file coverage 0/4..7/9,
# then a broad fallback).
#
# The base is computed ONCE, above, by tools/privacy/commit-base.js -- the same
# value the privacy scan just measured its staged delta from -- and this block only
# forwards it. Its selection rule is unchanged (newest candidate among HEAD and each
# MERGE_HEAD oid that is an ancestor of the landing target branch, which is what the
# queue's own LAND_BASE is); keeping ONE computation is what stops admission from
# scanning main's incoming files and then selecting the branch's delta.
#
# Any miss (no readable target config, none an ancestor, a staged gate predating
# --plan-base) passes nothing, i.e. exactly today's behaviour.
if [ -n "$PLAN_BASE_OID" ]; then
  # Feature-detect the flag on whichever gate will actually run (the same shape as the
  # MODE_STAGED_SNAPSHOT probe above): an older staged/main gate must never be handed
  # an argv it does not understand.
  if grep -q -- '--plan-base' "$STAGED_BIN/test-gate.sh" 2>/dev/null; then
    staged_gate_args+=(--plan-base "$PLAN_BASE_OID")
  fi
  if grep -q -- '--plan-base' "$HOOK_REPO_ROOT/tools/test-gate.sh" 2>/dev/null; then
    main_gate_args+=(--plan-base "$PLAN_BASE_OID")
  fi
fi

INCONCLUSIVE_MSG="[pre-commit] blocked: INCONCLUSIVE — the host could not admit the test runners within the admission budget, or test infrastructure failed (cause below when the runner named one); no test failed. Re-run when sibling gates finish."

# The runner prints one `[test-infra] INCONCLUSIVE ...` line
# naming the spawn error code and the missing run root; echo it beside the verdict.
GATE_LOG="$(mktemp "${TMPDIR:-/tmp}/pre-commit-gate.XXXXXX")"
print_inconclusive() {
  echo "$INCONCLUSIVE_MSG" >&2
  grep -h '^\[test-infra\] INCONCLUSIVE' "$GATE_LOG" | tail -1 >&2
  rm -f "$GATE_LOG"
}

# The PASS this hook just checked is a PROOF, and it is worth exactly as
# much to the landing queue as one the queue runs itself -- without this, the queue re-runs the
# author's identical commit gate and the 20-60 min local gate is
# wasted. Recording is BEST-EFFORT and never fatal: a proof that cannot be written costs one gate
# run later, never a commit now.
#
# `land record-proof` resolves the target policy and the gates hash itself, so the only thing
# this side has to get right is WHICH (tree, plan base) pair the gate that just ran actually
# measured: `--plan-base` is only appended to an argv whose gate supports it, and a snapshot gated
# without it was measured against its own first parent (HEAD) by default.
# The CLI lives in the CTM PACKAGE (`$CTM_PKG_DIR`, from this file's layout table), so the path is
# derived there and never written out: the OSS export finds `packages/ctm/bin/land.js` where this
# checkout has `packages/ctm/bin/land.js`. The staged snapshot is preferred (it is the tree
# being committed); the checkout is the fallback. A tree that carries neither is reported -- a
# silent skip is the one outcome this resolution must never have, because the landing queue would
# then re-run the gate without anyone knowing why.
resolve_record_proof_land() {
  local tree land
  for tree in "$STAGED_TMP" "$HOOK_REPO_ROOT"; do
    land="$tree/$CTM_PKG_DIR/bin/land.js"
    if [ -f "$land" ] && grep -q -- 'record-proof' "$land" 2>/dev/null; then
      printf '%s\n' "$land"
      return 0
    fi
  done
  echo "[pre-commit] record-proof SKIPPED -- $HOOK_REPO_ROOT/$CTM_PKG_DIR/bin/land.js not found" >&2
  return 1
}
PROOF_LAND="$(resolve_record_proof_land)" || PROOF_LAND=""
GATE_SECONDS=0
# A proof for a gate that
# tolerated base-red identities says so. tools/gate-base-red.js already printed one
# `[test-gate] TOLERATED base-red <key> (evidence: ...)` line per identity into the gate transcript;
# this reads them back out of $GATE_LOG and adds the `toleratedBaseRed` array. ADDITIVE
# and advisory: it merges one field into the proof `land record-proof` just wrote (a reader ignores
# unknown fields, so the store stays byte-compatible), and a proof that cannot be annotated is still a
# valid proof -- the tolerance already happened in the gate's own verdict.
add_tolerated_base_red_to_proof() {
  local proof="$1"
  [ -n "$proof" ] && [ -f "$proof" ] || return 0
  grep -F '[test-gate] TOLERATED base-red ' "${GATE_LOG:-}" 2>/dev/null | node -e '
    const fs = require("node:fs");
    const PREFIX = "[test-gate] TOLERATED base-red ";
    let text = "";
    process.stdin.on("data", (chunk) => { text += chunk; });
    process.stdin.on("end", () => {
      const rows = text.split("\n").filter(Boolean);
      if (!rows.length) return;
      const keys = rows.map((line) => {
        const key = line.slice(line.indexOf(PREFIX) + PREFIX.length);
        return key.replace(/ \(evidence:.*\)$/, "");
      });
      const file = process.argv[1];
      let proof;
      try { proof = JSON.parse(fs.readFileSync(file, "utf8")); } catch (error) { return; /* a proof we cannot parse is not ours to edit */ }
      if (!proof || typeof proof !== "object" || Array.isArray(proof)) return;
      proof.toleratedBaseRed = keys;
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(proof, null, 2)}\n`);
      fs.renameSync(tmp, file);
    });
  ' "$proof" || true
  return 0
}
record_gate_proof() {
  local gate_args=("$@") arg plan_base_rev="" tree="" out="" rc=0
  [ -n "$PROOF_LAND" ] || return 0
  for arg in "${gate_args[@]}"; do
    if [ "$arg" = "--plan-base" ]; then plan_base_rev="$PLAN_BASE_OID"; break; fi
  done
  if [ -z "$plan_base_rev" ]; then
    plan_base_rev="$(git -C "$ROOT" rev-parse --verify --quiet 'HEAD^{commit}' 2>/dev/null)" || plan_base_rev=""
  fi
  # A root commit has no parent to prove against: nothing to record, and no complaint either.
  [ -n "$plan_base_rev" ] || return 0
  tree="$(git -C "$ROOT" rev-parse --verify --quiet "$TREE_ISH^{tree}" 2>/dev/null)" || tree=""
  if [ -z "$tree" ]; then
    tree="$(git -C "$ROOT" rev-parse --verify --quiet "$STAGED_COMMIT^{tree}" 2>/dev/null)" || tree=""
  fi
  [ -n "$tree" ] || return 0
  out="$(cd "$ROOT" && node "$PROOF_LAND" record-proof \
    --tree "$tree" \
    --plan-base "$plan_base_rev" \
    --log "$GATE_LOG" \
    --seconds "$GATE_SECONDS" \
    --commit "$STAGED_COMMIT" 2>&1)"
  rc=$?
  # Exactly one line either way, and never the hook's own exit status (a proof is an
  # optimization, and the gate has already decided). A refusal explains itself on stderr
  # (`[land] record-proof: refused (flaky)`), so BOTH streams are captured and the last line --
  # the proof path on success, the refusal reason on failure -- is what gets reported.
  if [ "$rc" -eq 0 ] && [ -n "$out" ]; then
    echo "[pre-commit] proof recorded: ${out##*$'\n'}"
    add_tolerated_base_red_to_proof "${out##*$'\n'}"
  else
    echo "[pre-commit] proof not recorded ($rc: ${out##*$'\n'})"
  fi
  return 0
}

# --- FAST MODE ------------------------------------------------------------------
# FAST MODE. Under land-first a commit's PASS is no longer a landing condition
# (packages/ctm/lib/landing/land-first.js#proofRequired is false and the post-merge verifier
# re-tests the newest target tip), yet this hook handed every commit to tools/test-gate.sh --commit --
# slow and contention-heavy, most of it waiting for
# test-broker slots behind concurrent gates. In fast mode the hook runs only the
# checks a commit can be held to in minutes -- tools/fast-precommit.js drives the CTM and Memda lint
# chains, the root file-size ratchet, closure-policy-rebind --check, the create-memda template build
# and the focused tests that cover the staged delta -- and the FULL suite still runs once, in the
# post-merge verifier.
#
# The switch reads exactly as packages/ctm/lib/landing/land-first.js reads its own flag:
# `LAND_FIRST` is ON unless it is the literal 0. There is one kill switch for an operator who wants
# the old gate back, and it is named in the mode line:
#   CTM_PRECOMMIT_FULL=1   runs today's full commit gate, byte for byte
#   LAND_FIRST=0           the same, through the land-first flag itself
# Both are read HERE and nowhere else; the node runner is told what to do by this argv only, so no
# second truthiness parser can drift from this one.
FAST_MODE=0
if [ "${LAND_FIRST:-1}" != "0" ] && [ "${CTM_PRECOMMIT_FULL:-0}" != "1" ]; then
  FAST_MODE=1
fi
# A tree that carries neither copy of the runner must not commit UNCHECKED, and it must not refuse
# either: the full commit gate is strictly MORE checking than the fast subset, so the honest
# degradation is today's gate, said out loud. This is the shape of a checkout that predates the fast runner
# (a branch being committed on a tree that has not picked it up, an integration fixture, the OSS
# export's transition) -- never a way to opt out, because there is nothing to opt out of: the commit
# is gated either way.
if [ "$FAST_MODE" = "1" ] && [ ! -f "$STAGED_BIN/fast-precommit.js" ] && [ ! -f "$HOOK_REPO_ROOT/tools/fast-precommit.js" ]; then
  echo "[pre-commit] fast runner absent from this tree (no tools/fast-precommit.js in the staged snapshot or the checkout); running the full commit gate instead"
  FAST_MODE=0
fi
if [ "$FAST_MODE" = "1" ]; then
  echo "[pre-commit] fast mode (land-first): fast checks only; the post-merge verifier runs the full suite. CTM_PRECOMMIT_FULL=1 runs the full gate."
fi

# The fast-check PHASE, shared by the ordinary commit path and the program lane pre-check. Program
# lanes and batch commits use fast mode too. It runs tools/fast-precommit.js over the STAGED
# snapshot, so a verdict describes the bytes being committed and never the author's working tree.
# It also sets FAST_COMMAND to the exact command line it ran -- the program pre-check receipt
# must name the command that actually produced the PASS.
#
# The runner is resolved the way the resolver lane resolves its own script: the STAGED tree's copy
# first (it is the tree being committed), then the checkout that owns this hook. The probe above
# already turned FAST_MODE off when neither exists, so the refusal here is a defensive assertion --
# one that can only fire if the tree changed under the hook -- and it is still a refusal, never a
# silent skip (a check that cannot run is never a pass). Plain scalars, not arrays: this hook
# runs under `set -u`, where macOS's system bash 3.2 rejects `"${arr[@]}"` on an EMPTY array.
FAST_COMMAND=""
run_fast_checks() {
  local runner="" rc=0 runner_root_arg=""
  if [ -f "$STAGED_BIN/fast-precommit.js" ]; then
    runner="$STAGED_BIN/fast-precommit.js"
    runner_root_arg="$STAGED_TMP"
  elif [ -f "$HOOK_REPO_ROOT/tools/fast-precommit.js" ]; then
    runner="$HOOK_REPO_ROOT/tools/fast-precommit.js"
    runner_root_arg="$STAGED_TMP"
  fi
  if [ -z "$runner" ]; then
    echo "[pre-commit] blocked: fast pre-commit runner unavailable: no tools/fast-precommit.js in the staged snapshot ($STAGED_TMP) or the checkout ($HOOK_REPO_ROOT)" >&2
    return 1
  fi
  # --base is the SAME target-side base the privacy admission and the full gate measured from
  # Fast selection and the gate can never disagree about which side of a merge this
  # commit is. When it is empty the runner keeps tools/test-gate.sh's own snapshot-mode default
  # (HEAD~1), so an ordinary commit selects exactly the gate's delta.
  if [ -n "$PLAN_BASE_OID" ]; then
    printf -v FAST_COMMAND '%q ' node "$runner" --root "$runner_root_arg" --base "$PLAN_BASE_OID"
  else
    printf -v FAST_COMMAND '%q ' node "$runner" --root "$runner_root_arg"
  fi
  FAST_COMMAND="${FAST_COMMAND% }"
  # The same snapshot watchdog the gate branches below arm for the whole run.
  if declare -F snapshot_sentinel >/dev/null; then
    snapshot_sentinel "$STAGED_TMP" & SNAPSHOT_SENTINEL_PID=$!
  fi
  if [ -n "$PLAN_BASE_OID" ]; then
    node "$runner" --root "$runner_root_arg" --base "$PLAN_BASE_OID" | tee "$GATE_LOG"
  else
    node "$runner" --root "$runner_root_arg" | tee "$GATE_LOG"
  fi
  rc=${PIPESTATUS[0]}
  # A fast PASS is NEVER a gate proof. Land-first needs no proof at admission, and writing a
  # "commit gate PASS" for a run that was the fast subset would be a lie in the proof store, so
  # record_gate_proof is not called on this path at all.
  return "$rc"
}

# The sentinel lives in its own sourced file so it can be tested
# directly (tests-integration/pre-commit-hook-snapshot-sentinel.test.js). Sourcing
# is best-effort, never fatal: a checkout that predates the sentinel lib (e.g. the fallback
# branch below, or a test fixture that copies only this script) simply runs its
# gate unwatched rather than dying on a missing lib.
# shellcheck source=tools/lib-precommit-sentinel.sh
[ -r "$ROOT/tools/lib-precommit-sentinel.sh" ] && . "$ROOT/tools/lib-precommit-sentinel.sh"

# --- The RESOLVER lane -------------------------------------------
# This commit may be the RESOLUTION of a `land sync` conflict: a merge of two sides that were each
# gated separately, sitting on the resolver branch `sync/origin-<origin12>` and about to be re-landed
# through the queue as a `kind:"resolve"` job. Gating it with the commit gate would re-run a
# 20-60 min gate on a delta the author never wrote; tools/resolve-fast-gate.sh gates the paths the
# resolution actually decided and nothing else.
#
# The lane is chosen ONLY by repository state -- the branch, the resolver record the CTM resolver
# writes (<git-common-dir>/landing/resolver.json), and being mid-merge -- never by an environment
# variable. All three conditions are one predicate, `tools/resolve-fast-gate.sh --lane-check`, so the
# rule lives in exactly one place; when it is false (including on a checkout that predates that script and
# has no such script) this hook behaves byte-for-byte as it did before.
#
# The staged snapshot is a commit, but not the AUTHOR's commit, so the two sides are passed
# explicitly: HEAD (the branch side, mid-merge) and MERGE_HEAD (the origin side that was being
# merged). The gate script's header documents this mode.
RESOLVE_GATE=""
if [ -f "$STAGED_BIN/resolve-fast-gate.sh" ]; then
  RESOLVE_GATE="$STAGED_BIN/resolve-fast-gate.sh"
elif [ -f "$HOOK_REPO_ROOT/tools/resolve-fast-gate.sh" ]; then
  RESOLVE_GATE="$HOOK_REPO_ROOT/tools/resolve-fast-gate.sh"
fi
RESOLVE_PARENTS=()
if [ -n "$RESOLVE_GATE" ] && (cd "$ROOT" && bash "$RESOLVE_GATE" --lane-check >/dev/null 2>&1); then
  RESOLVE_HEAD_OID="$(git -C "$ROOT" rev-parse --verify --quiet 'HEAD^{commit}' 2>/dev/null)" || RESOLVE_HEAD_OID=""
  if [ -n "$RESOLVE_HEAD_OID" ] && [ "${#MERGE_HEAD_OIDS[@]}" -eq 1 ]; then
    RESOLVE_PARENTS=("$RESOLVE_HEAD_OID" "${MERGE_HEAD_OIDS[0]}")
  fi
fi

if [ "${#RESOLVE_PARENTS[@]}" -eq 2 ]; then
  echo "[pre-commit] resolver lane: $RESOLVE_GATE --root $STAGED_TMP --parents ${RESOLVE_PARENTS[*]}"
  # Same snapshot watchdog as the two commit-gate branches below.
  if declare -F snapshot_sentinel >/dev/null; then
    snapshot_sentinel "$STAGED_TMP" & SNAPSHOT_SENTINEL_PID=$!
  fi
  GATE_STARTED="$SECONDS"
  bash "$RESOLVE_GATE" --root "$STAGED_TMP" --parents "${RESOLVE_PARENTS[@]}" | tee "$GATE_LOG"; rc=${PIPESTATUS[0]}
  GATE_SECONDS=$((SECONDS - GATE_STARTED))
  if [ "$rc" -ne 0 ]; then
    echo "[pre-commit] blocked: resolve-fast-gate failed above (resolver lane, staged index)" >&2
    exit 1
  fi
  if ! grep -Fqx '[test-gate] VERDICT: PASS' "$GATE_LOG"; then
    echo "[pre-commit] blocked: resolve-fast-gate exited 0 without [test-gate] VERDICT: PASS" >&2
    rm -f "$GATE_LOG"
    exit 1
  fi
  # This PASS is NOT a proof of the commit gate (`landing.gates`), so it is never handed
  # to `record_gate_proof` — the queue still owns the full gate for a resolved gate failure, and the
  # fast gate's own (tree, gates-hash) key is what the queue consults for a resolved conflict.
  rm -f "$GATE_LOG"
  echo "[pre-commit] ok (resolver lane)"
  exit 0
fi

# --- The PROGRAM LANE pre-check lane ------------------------
# A program lane does NOT run the full commit gate: it hands in to a program batch, and
# the FULL gate belongs to that batch's own commit. What a lane's commit runs is the focused
# selection, `tools/test-gate.sh --commit` with the staged snapshot/base arguments, and a pre-check receipt
# (`<git-dir>/ctm-program-precheck/<tree>.json`) that `program_handin` consumes.
#
# The lane is chosen ONLY by repository state: CTM writes `<git-dir>/ctm-program-lane.json` at lane
# creation (packages/ctm/lib/program/lane-marker.js) and this hook READS it -- a plain file
# read, never a hub call, so a commit never depends on CTM being up. The whole predicate lives in
# tools/program-precheck-mode.js so it can be unit-tested; it answers `full` unless the marker exists,
# parses, names THIS branch, and that branch is not main/master/the landing target. Every doubtful
# input (no marker, detached HEAD, a marker for another branch, an unreadable marker) is `full`, so a
# checkout that predates that marker, the landing queue's own commits and the batch commit all behave
# exactly as they did before.
#
# The hook-skipping flag is never used here and never will be: the pre-check is a weaker, faster
# GATE, not a way around one. A pre-check FAIL blocks the commit exactly as the full gate does.
PRECHECK_HELPER=""
if [ -f "$ROOT/tools/program-precheck-mode.js" ]; then
  PRECHECK_HELPER="$ROOT/tools/program-precheck-mode.js"
fi
PRECHECK_GIT_DIR="$(git -C "$ROOT" rev-parse --git-dir 2>/dev/null)" || PRECHECK_GIT_DIR=""
case "$PRECHECK_GIT_DIR" in
  /*) : ;;
  *) PRECHECK_GIT_DIR="$ROOT/$PRECHECK_GIT_DIR" ;;
esac
PRECHECK_BRANCH="$(git -C "$ROOT" symbolic-ref --quiet --short HEAD 2>/dev/null)" || PRECHECK_BRANCH=""
PRECHECK_MODE=""
PRECHECK_REASON=""
PRECHECK_RECEIPT=""
PRECHECK_PROGRAM=""
PRECHECK_TICKET=""
if [ -n "$PRECHECK_HELPER" ] && [ -n "$PRECHECK_GIT_DIR" ] && [ -n "$PRECHECK_BRANCH" ]; then
  while IFS='=' read -r PRECHECK_KEY PRECHECK_VALUE; do
    case "$PRECHECK_KEY" in
      mode) PRECHECK_MODE="$PRECHECK_VALUE" ;;
      reason) PRECHECK_REASON="$PRECHECK_VALUE" ;;
      receipt_path) PRECHECK_RECEIPT="$PRECHECK_VALUE" ;;
      program_id) PRECHECK_PROGRAM="$PRECHECK_VALUE" ;;
      ticket_id) PRECHECK_TICKET="$PRECHECK_VALUE" ;;
    esac
  done < <(node "$PRECHECK_HELPER" --git-dir "$PRECHECK_GIT_DIR" --branch "$PRECHECK_BRANCH" --landing-target "${LANDING_TARGET:-main}" --tree "$TREE_ISH" 2>/dev/null)
fi
# A marker that was FOUND but not used is worth one line: it is the shape of a real mistake (a lane
# branch renamed, a stale marker) rather than the ordinary "this is not a lane commit" case.
case "$PRECHECK_REASON" in
  branch_mismatch|marker_unreadable|marker_incomplete)
    echo "[pre-commit] program lane marker present but not used ($PRECHECK_REASON); running the full commit gate" ;;
esac

if [ "$PRECHECK_MODE" = "program-precheck" ]; then
  if [ "$FAST_MODE" = "1" ]; then
    # A lane commit runs the fast checks, and the receipt names THAT command -- `program_handin`
    # and its readers must see what actually ran, not the full gate this path no longer starts.
    echo "[pre-commit] program pre-check: $PRECHECK_PROGRAM/$PRECHECK_TICKET on $PRECHECK_BRANCH ($PRECHECK_REASON) — running fast checks; recording a program pre-check receipt"
  else
    echo "[pre-commit] program pre-check: $PRECHECK_PROGRAM/$PRECHECK_TICKET on $PRECHECK_BRANCH ($PRECHECK_REASON) — running commit selection (${staged_gate_args[*]}); recording a program pre-check receipt"
  fi
  # Gates are a program resource — at most ONE program batch gate per machine at
  # a time, and a lane pre-check NEVER runs beside one. Wait (bounded) for the machine slot to be
  # free; the helper prints who holds it while waiting, and exits 75 on timeout, which refuses this
  # commit instead of piling a lane pre-check on top of the batch gate.
  # Fast mode starts no full gate, so it takes no gate slot (the slot serializes GATES).
  if [ "$FAST_MODE" = "0" ] && [ -n "$PROGRAM_GATE_SLOT" ]; then
    SLOT_RC=0
    node "$PROGRAM_GATE_SLOT" wait-free --wait-ms "$PRECHECK_SLOT_WAIT_MS" || SLOT_RC=$?
    if [ "$SLOT_RC" -ne 0 ]; then
      echo "[pre-commit] blocked: a program batch gate holds the machine slot (wait-free rc=$SLOT_RC after ${PRECHECK_SLOT_WAIT_MS}ms); re-run once it finishes" >&2
      exit 1
    fi
  fi
  GATE_STARTED="$SECONDS"
  if [ "$FAST_MODE" = "1" ]; then
    rc=0
    run_fast_checks || rc=$?
    GATE_SECONDS=$((SECONDS - GATE_STARTED))
    PRECHECK_GATE_COMMAND="$FAST_COMMAND"
    # The same two-way read as the ordinary fast branch above -- rc=3 is the slot broker's
    # ADMISSION_EXIT_CODE (nothing was judged, so no receipt is written and the "failed" line would be
    # false); every other non-zero is a real pre-check failure. This matches the NON-fast program
    # pre-check path below, which already routes the gate's rc=3 through print_inconclusive.
    if [ "$rc" -eq 3 ]; then
      print_inconclusive
      exit "$rc"
    elif [ "$rc" -ne 0 ]; then
      echo "[pre-commit] blocked: the program pre-check failed above (fast mode, staged index)" >&2
      exit 1
    fi
  else
    # Same snapshot watchdog as the commit-gate branches below.
    if declare -F snapshot_sentinel >/dev/null; then
      snapshot_sentinel "$STAGED_TMP" & SNAPSHOT_SENTINEL_PID=$!
    fi
    printf -v PRECHECK_GATE_COMMAND '%q ' bash "$STAGED_BIN/test-gate.sh" "${staged_gate_args[@]}"
    PRECHECK_GATE_COMMAND="${PRECHECK_GATE_COMMAND% }"
    bash "$STAGED_BIN/test-gate.sh" "${staged_gate_args[@]}" | tee "$GATE_LOG"; rc=${PIPESTATUS[0]}
    GATE_SECONDS=$((SECONDS - GATE_STARTED))
    # One convention at the hook boundary -- a gate verdict of INCONCLUSIVE (rc=3) is
    # propagated AS 3, exactly as the fast branches above do (see the note there). A genuine
    # failure stays exit 1 and success stays 0. `git commit` reads any non-zero as "hook declined"
    # and exits 1 itself, so code 3 is what a wrapper/log reader sees, never what git reports.
    if [ "$rc" -eq 3 ]; then
      print_inconclusive
      exit "$rc"
    elif [ "$rc" -ne 0 ]; then
      echo "[pre-commit] blocked: the program pre-check failed above (staged index)" >&2
      exit 1
    fi
    if ! grep -Fqx '[test-gate] VERDICT: PASS' "$GATE_LOG"; then
      echo "[pre-commit] blocked: the program pre-check exited 0 without [test-gate] VERDICT: PASS" >&2
      rm -f "$GATE_LOG"
      exit 1
    fi
  fi
  # The receipt IS what this mode produces: `program_handin` refuses a lane whose tip has no PASSED
  # pre-check, so a commit that cannot record one would be a commit the program cannot take in.
  # Refuse it here, where the author can see why, instead of at hand-in time.
  if [ -z "$PRECHECK_RECEIPT" ]; then
    echo "[pre-commit] blocked: program pre-check produced no receipt path" >&2
    rm -f "$GATE_LOG"
    exit 1
  fi
  if ! PRECHECK_RECEIPT_OUT="$(node "$PRECHECK_HELPER" --write-receipt \
        --git-dir "$PRECHECK_GIT_DIR" --tree "$TREE_ISH" \
        --program-id "$PRECHECK_PROGRAM" --ticket-id "$PRECHECK_TICKET" \
        --branch "$PRECHECK_BRANCH" --verdict PASS --command "$PRECHECK_GATE_COMMAND" 2>&1)"; then
    echo "[pre-commit] blocked: could not write the program pre-check receipt: $PRECHECK_RECEIPT_OUT" >&2
    rm -f "$GATE_LOG"
    exit 1
  fi
  # This PASS is NOT the commit gate's proof — the program batch commit runs that — so it
  # is never handed to `record_gate_proof`.
  rm -f "$GATE_LOG"
  echo "[pre-commit] ok (program pre-check; receipt: ${PRECHECK_RECEIPT_OUT##*$'\n'})"
  exit 0
fi

# --- A PROGRAM BATCH commit holds the machine's one program gate slot ---
# The integrator stamps its own commit process with `CTM_PROGRAM_BATCH_GATE=<batchId>`
# through its injected `deps.commit`; the id is read by the node helper (never by lib/, which must
# use the repo's env helper — flag-lint), and an ordinary commit has no id and takes no slot.
#
# The slot is taken BEFORE the full gate below and released by the EXIT trap, so two programs
# closing batches on one machine gate SEQUENTIALLY and a lane pre-check never runs beside
# it. A slot that is still held after BATCH_SLOT_WAIT_MS refuses the commit rather than
# stacking a second program gate on the machine.
# Fast mode starts no full gate, so it takes no slot.
if [ "$FAST_MODE" = "0" ] && [ -n "$PROGRAM_GATE_SLOT" ]; then
  BATCH_GATE_ID="$(node "$PROGRAM_GATE_SLOT" batch-id 2>/dev/null || true)"
  if [ -n "$BATCH_GATE_ID" ]; then
    SLOT_RC=0
    node "$PROGRAM_GATE_SLOT" acquire --batch "$BATCH_GATE_ID" --tree "$TREE_ISH" --pid $$ --wait-ms "$BATCH_SLOT_WAIT_MS" || SLOT_RC=$?
    if [ "$SLOT_RC" -ne 0 ]; then
      echo "[pre-commit] blocked: could not take the machine program batch gate slot for $BATCH_GATE_ID (rc=$SLOT_RC after ${BATCH_SLOT_WAIT_MS}ms)" >&2
      exit 1
    fi
    BATCH_SLOT_HELD=1
    echo "[pre-commit] program batch gate $BATCH_GATE_ID holds the machine slot (tree $TREE_ISH)"
  fi
fi

if [ "$FAST_MODE" = "1" ]; then
  # The ordinary commit path under land-first. There is no verdict line to parse --
  # tools/fast-precommit.js's exit status IS the verdict, and any non-zero status blocks the commit
  # (a failed lint, a failed focused test, a check that could not run at all). record_gate_proof is
  # deliberately not called: a fast PASS is not the commit gate's proof.
  echo "[pre-commit] fast checks (staged index, materialized at $STAGED_TMP)"
  GATE_STARTED="$SECONDS"
  rc=0
  run_fast_checks || rc=$?
  GATE_SECONDS=$((SECONDS - GATE_STARTED))
  # TWO different things reach this line with a non-zero status, and the hook must not call
  # both a FAIL. rc=3 is tools/test-slot-broker's ADMISSION_EXIT_CODE: tools/fast-precommit.js judged
  # NOTHING -- the broker refused the runners a slot -- so no check failed and the FAIL text below
  # ("a fast pre-commit check failed above") would be false, and printing it would name the wrong cause.
  # print_inconclusive spells the INCONCLUSIVE verdict once (never a pass). Every
  # OTHER non-zero status is a real red. record_gate_proof stays uncalled on both, and the
  # distinct status is propagated (exit "$rc") so a wrapper or log reader can tell the two apart --
  # git reads any non-zero as "hook declined", so the commit is refused either way.
  if [ "$rc" -eq 3 ]; then
    print_inconclusive
    exit "$rc"
  elif [ "$rc" -ne 0 ]; then
    echo "[pre-commit] blocked: a fast pre-commit check failed above (staged index); the post-merge verifier runs the full suite" >&2
    exit 1
  fi
  rm -f "$GATE_LOG"
  echo "[pre-commit] ok (fast mode)"
  exit 0
fi

if ! grep -q MODE_COMMIT "$STAGED_BIN/test-gate.sh" 2>/dev/null; then
  echo "[pre-commit] staged gate predates --commit; using main's gate against the snapshot"
  echo "[pre-commit] tools/test-gate.sh ${main_gate_args[*]} --root $STAGED_TMP (main checkout: $HOOK_REPO_ROOT)"
  # Watch the snapshot for the whole gate run: a git-based remover is refused by
  # the lock; this catches the `rm -rf` class the lock cannot stop.
  if declare -F snapshot_sentinel >/dev/null; then
    snapshot_sentinel "$STAGED_TMP" & SNAPSHOT_SENTINEL_PID=$!
  fi
  GATE_STARTED="$SECONDS"
  bash "$HOOK_REPO_ROOT/tools/test-gate.sh" "${main_gate_args[@]}" --root "$STAGED_TMP" | tee "$GATE_LOG"; rc=${PIPESTATUS[0]}
  GATE_SECONDS=$((SECONDS - GATE_STARTED))
  # The same one convention -- gate rc=3 (INCONCLUSIVE) is propagated as 3; a genuine red
  # stays 1, success stays 0. record_gate_proof is reached only on the success path below.
  if [ "$rc" -eq 3 ]; then
    print_inconclusive
    exit "$rc"
  elif [ "$rc" -ne 0 ]; then
    echo "[pre-commit] blocked: test-gate failed above (staged index, via main's gate)" >&2
    exit 1
  fi
  if ! grep -Fqx '[test-gate] VERDICT: PASS' "$GATE_LOG"; then
    echo "[pre-commit] blocked: test-gate exited 0 without [test-gate] VERDICT: PASS" >&2
    rm -f "$GATE_LOG"
    exit 1
  fi
  record_gate_proof "${main_gate_args[@]}"
else
  echo "[pre-commit] tools/test-gate.sh ${staged_gate_args[*]} (staged index, materialized at $STAGED_TMP)"
  # Evidence on the first loss of the snapshot, one line to stderr.
  if declare -F snapshot_sentinel >/dev/null; then
    snapshot_sentinel "$STAGED_TMP" & SNAPSHOT_SENTINEL_PID=$!
  fi
  GATE_STARTED="$SECONDS"
  bash "$STAGED_BIN/test-gate.sh" "${staged_gate_args[@]}" | tee "$GATE_LOG"; rc=${PIPESTATUS[0]}
  GATE_SECONDS=$((SECONDS - GATE_STARTED))
  # The ordinary-path counterpart of the same convention -- gate rc=3 (INCONCLUSIVE) is
  # propagated as 3; a genuine red stays 1, success stays 0. record_gate_proof is reached only on
  # the success path below, so no gate proof is recorded after an INCONCLUSIVE or a failed run.
  if [ "$rc" -eq 3 ]; then
    print_inconclusive
    exit "$rc"
  elif [ "$rc" -ne 0 ]; then
    echo "[pre-commit] blocked: test-gate failed above (staged index)" >&2
    exit 1
  fi
  if ! grep -Fqx '[test-gate] VERDICT: PASS' "$GATE_LOG"; then
    echo "[pre-commit] blocked: test-gate exited 0 without [test-gate] VERDICT: PASS" >&2
    rm -f "$GATE_LOG"
    exit 1
  fi
  record_gate_proof "${staged_gate_args[@]}"
fi

rm -f "$GATE_LOG"
echo "[pre-commit] ok"

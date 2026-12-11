#!/bin/bash
# The ONE list of
# dependency trees every worktree materializer links node_modules into. It is
# tools/deps-doctor.js's exported TREE_SUBS, read rather than copied: three
# hand-maintained copies in nightly-gate.sh, test-gate.sh and pre-commit-hook.sh
# drifted from it before.
#
# Bash 3.2 compatible (macOS default /bin/bash): no mapfile, no associative arrays.
#
# Public entry point: ctm_load_tree_subs <repo-root>
# Sets the global array CTM_TREE_SUBS (the repo root tree is the empty string).
# Returns non-zero, with CTM_TREE_SUBS empty, when the list cannot be read -- a
# caller must treat that as fatal, never as "no trees to link".
ctm_load_tree_subs() {
  CTM_TREE_SUBS=()
  # The root goes through ROOT (not "$1/...") so the oss export's root-variable rewrite can map
  # tools/deps-doctor.js to its exported path (tools/deps-doctor.js); a positional arg is invisible to it.
  local out sub ROOT="$1"
  out="$(node -e 'for (const s of require(process.argv[1]).TREE_SUBS) console.log(s || ".")' "$ROOT/tools/deps-doctor.js")" || return 1
  while IFS= read -r sub; do
    [ -n "$sub" ] || continue
    [ "$sub" = . ] && sub=""
    CTM_TREE_SUBS+=("$sub")
  done <<< "$out"
  [ "${#CTM_TREE_SUBS[@]}" -gt 0 ]
}

# Every dependency materializer chooses its --source through
# THIS function, never with its own copy of the rule. A fresh `git worktree add` carries tracked
# files only, so its TREE_SUBS trees have no node_modules and borrowing installs from the committing
# tree links nothing (a sync worktree could not commit until every node_modules tree --
# the workspace packages and the linked trees -- was symlinked by hand).
#
# Public entry point: ctm_dep_source <repo-root> -- prints the directory to hand to
# tools/deps-doctor.js --materialize's --source, and nothing else:
#   * <repo-root> when any TREE_SUBS tree under it has node_modules (a directory, or a symlink to
#     one) -- the ordinary case, behaviour unchanged;
#   * otherwise the canonical checkout, the parent of the git common dir, whose installs the
#     worktree borrows (the idiom already used by tools/test-gate.sh's landing block);
#   * <repo-root> again when there is no canonical checkout to fall back to -- git failed, the
#     common dir is ".", the canonical path is not a directory, or the canonical checkout IS
#     <repo-root>. The deps phase then reports against <repo-root> exactly as it does today, so a
#     resolution failure is never a silent switch to a different path.
#
# Reads the tree list through ctm_load_tree_subs (above); never re-declares it.
ctm_dep_source() {
  local root="$1" sub common canonical
  ctm_load_tree_subs "$root" || { printf '%s\n' "$root"; return 0; }
  for sub in "${CTM_TREE_SUBS[@]}"; do
    if [ -d "$root${sub:+/$sub}/node_modules" ]; then
      printf '%s\n' "$root"
      return 0
    fi
  done
  common=""
  if common="$(git -C "$root" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)"; then :; else common=""; fi
  canonical=""
  if [ -n "$common" ] && [ "$common" != "." ]; then
    canonical="$(dirname "$common")"
  fi
  if [ -z "$canonical" ] || [ ! -d "$canonical" ] || [ "$canonical" = "$root" ]; then
    printf '%s\n' "$root"
    return 0
  fi
  printf '%s\n' "$canonical"
}

# The canonical checkout as a SECOND, PER-PROJECT source for tools/deps-doctor.js
# --materialize's --fallback-source. A partially-linked worktree (some TREE_SUBS trees linked by hand,
# not all) fails the deps phase even though the canonical checkout has a complete install for every
# one (the linked trees reported `source-absent`).
#
# Public entry point: ctm_dep_fallback <repo-root> -- prints the canonical checkout (the parent of the
# git common dir, the SAME computation ctm_dep_source above uses) when it exists and is not
# <repo-root>, and NOTHING otherwise, always exiting 0. Not a second copy of the source rule: it never
# decides which checkout to use, it names the one the caller may borrow from, so a plain
# `--source "$(ctm_dep_source "$ROOT")"` continues to reproduce today's behaviour when passed nothing.
ctm_dep_fallback() {
  local root="$1" common canonical
  common=""
  if common="$(git -C "$root" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)"; then :; else common=""; fi
  canonical=""
  if [ -n "$common" ] && [ "$common" != "." ]; then
    canonical="$(dirname "$common")"
  fi
  if [ -z "$canonical" ] || [ ! -d "$canonical" ] || [ "$canonical" = "$root" ]; then
    return 0
  fi
  printf '%s\n' "$canonical"
}

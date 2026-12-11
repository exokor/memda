#!/bin/bash
# Change-class routing for
# `tools/test-gate.sh --commit`. Classifies the staged/changed file set into
# exactly one class per path (first match wins) and derives the phase set
# that class combination needs to run. --fast and --full are UNCHANGED by
# this file -- test-gate.sh only calls into it when MODE_COMMIT=1.
#
# Bash 3.2 compatible (macOS default /bin/bash): no associative arrays.
#
# Public entry point: compute_change_classes "$@" (one path per argument).
# Sets these globals as output:
#   CLASSES_SUMMARY   -- human line, e.g. "docs (3 files), tests (1 file)"
#   SELECTED_PHASES   -- space-separated, deduped phase-name list (may be empty)
#   SKIP_LOCK         -- 1 if the caller should skip the host-wide gate lock
#   TOUCHED_CTM_LINT / TOUCHED_MEMDA_LINT -- 1 when the lint-config-only path
#     touched that project's lint config (used to pick the lint chain phase)

# The bin directory's NAME in THIS tree ('bin' in the tools checkout, 'tools' in the OSS
# export, which renames the directory) -- derived from this file's own location, never
# spelled (tools/deflake.sh's idiom). Every `tools...` pattern below uses it: a spelled 'bin'
# classifies nothing in the export, where the same file lives at tools/lib-test-gate-classes.sh.
BIN_DIR_NAME="$(basename "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)")"
[ -n "$BIN_DIR_NAME" ] || BIN_DIR_NAME="bin"

# The paths `<root>/.ctm.json#landing.refresh[].paths` /
# `landing.regenerate[].paths` own -- the GENERATED files the landing train regenerates.
# Newline-separated, set by the CALLER before compute_change_classes (tools/test-gate.sh sets it
# from tools/landing-derived-paths.js --root "$ROOT"). Empty (the default, and the fixture/test
# case) means the `derived` class does not exist: classification is byte-identical to base.
DERIVED_PATHS="${DERIVED_PATHS:-}"

# _is_derived_path PATH -- 0 when PATH is one of the DERIVED_PATHS lines.
# Bash 3.2 compatible: a newline-delimited membership match, never an associative array. The
# leading/trailing newlines make a whole-line match possible for the first and last entry.
_is_derived_path() {
  local p="$1"
  [ -n "$DERIVED_PATHS" ] || return 1
  case "
$DERIVED_PATHS
" in
    *"
$p
"*) return 0 ;;
  esac
  return 1
}

# classify_one_path PATH -- prints exactly one class name.
classify_one_path() {
  local p="$1"
  # `derived` is checked FIRST, before every other class. A generated file that happens to
  # live under a docs/, tests/ or project directory is still generated: it never widens the
  # phase list and never sets SHELL_CLASS_BROAD.
  if _is_derived_path "$p"; then echo derived; return; fi
  case "$p" in
    */docs/*|docs/*|*.md|MEMORY.md) echo docs; return ;;
  esac
  # An npm lockfile is a build
  # INPUT for exactly one project's install, so it gets its own class. It must not fall to `other`
  # (which selects no lane at all -- a gate that passes while testing nothing) and must not become
  # `infra` (which widens to the whole legacy phase list -- the opposite over-reach). Checked
  # before the `infra` arm so `*/package.json`'s manifest rule never swallows a lockfile.
  case "$p" in
    package-lock.json|*/package-lock.json) echo lockfile; return ;;
  esac
  case "$p" in
    "$BIN_DIR_NAME"/test-*|"$BIN_DIR_NAME"/lib-test-*|"$BIN_DIR_NAME"/pre-commit-*|"$BIN_DIR_NAME"/pre-push-*|"$BIN_DIR_NAME"/lint-parallel.js|"$BIN_DIR_NAME"/classify-test-groups.js|"$BIN_DIR_NAME"/flaky-*|*/tests/test-groups.json|package.json|*/package.json)
      echo infra; return ;;
  esac
  case "$p" in
    */tests/*|*/tests-integration/*|*/tests-e2e/*|*/tests-slow/*|tests/*|tests-integration/*) echo tests; return ;;
  esac
  case "$p" in
    */lint/*|"$BIN_DIR_NAME"/*-lint.js|lint/*) echo lint-config; return ;;
  esac
  case "$p" in
    packages/ctm/public/*) echo public; return ;;
  esac
  case "$p" in
    packages/ctm/*) echo ctm-src; return ;;
  esac
  case "$p" in
    packages/agent/*|packages/agent/*) echo memda-src; return ;;
  esac
  case "$p" in
    packages/shared/*|packages/shared/*|"$BIN_DIR_NAME"/*) echo shared-src; return ;;
  esac
  echo other
}

# _dedupe_words WORDS... -- prints deduped, order-preserved, space-separated.
_dedupe_words() {
  local w seen=""
  for w in "$@"; do
    [ -z "$w" ] && continue
    case " $seen " in
      *" $w "*) ;;
      *) seen="$seen $w" ;;
    esac
  done
  echo "$seen" | sed 's/^ *//; s/ *$//'
}

# `privacy` is NOT listed here on purpose. This file's ALL_PHASES is the broad
# fallback the class routing itself computes, and two existing contracts compare that computation
# verbatim (tests-integration/test-gate-classes.test/init/01.js:641,650). The phase is made
# unconditional for --commit by tools/test-gate.sh, exactly like release-contracts (the append beside
# the class routing): every change class selects it, including the
# ones that never reach this function's broad branch.
ALL_PHASES="release-contracts test-substrate create-memda-unit ctm-unit memda-unit shared ctm-changed memda-changed ctm-lint memda-lint ctm-render-edited"
ROOT_GROUP="release-contracts test-substrate create-memda-unit"

compute_change_classes() {
  CNT_derived=0; CNT_docs=0; CNT_tests=0; CNT_lintconfig=0; CNT_infra=0; CNT_public=0
  CNT_ctmsrc=0; CNT_memdasrc=0; CNT_sharedsrc=0; CNT_other=0; CNT_lockfile=0
  # Which project's install a changed lockfile pins. A root lockfile sets neither,
  # and takes the root obligations (`$ROOT_GROUP`) alone.
  LOCK_CTM=0; LOCK_MEMDA=0
  TOUCHED_CTM=0; TOUCHED_MEMDA=0; ROOT_TESTS_TOUCHED=0
  # A staged render spec/helper schedules the commit-lane
  # ctm-render-edited phase. This is the ONLY targeted trigger -- a product-only
  # commit selects nothing.
  TOUCHED_RENDER=0
  LINT_CTM=0; LINT_MEMDA=0
  local f cls
  for f in "$@"; do
    [ -z "$f" ] && continue
    cls="$(classify_one_path "$f")"
    case "$f" in
      packages/ctm/tests/rendering/*|packages/ctm/tests/rendering/*) TOUCHED_RENDER=1 ;;
    esac
    case "$cls" in
      derived) CNT_derived=$((CNT_derived+1)) ;;
      docs) CNT_docs=$((CNT_docs+1)) ;;
      tests)
        CNT_tests=$((CNT_tests+1))
        case "$f" in
          packages/agent/*|packages/agent/*) TOUCHED_MEMDA=1 ;;
          packages/ctm/*|packages/ctm/*) TOUCHED_CTM=1 ;;
          tests/*|tests-integration/*) ROOT_TESTS_TOUCHED=1 ;;
        esac
        ;;
      lint-config)
        CNT_lintconfig=$((CNT_lintconfig+1))
        case "$f" in
          packages/agent/*|packages/agent/*) LINT_MEMDA=1 ;;
          packages/ctm/*|packages/ctm/*) LINT_CTM=1 ;;
          *) LINT_CTM=1; LINT_MEMDA=1 ;;
        esac
        ;;
      infra) CNT_infra=$((CNT_infra+1)) ;;
      lockfile)
        CNT_lockfile=$((CNT_lockfile+1))
        # The lockfile's own directory decides which project's install it pins, so the lanes
        # added below are the ones that install can break -- never the whole legacy gate.
        case "$f" in
          packages/ctm/package-lock.json|packages/ctm/package-lock.json) LOCK_CTM=1 ;;
          packages/agent/package-lock.json|packages/agent/package-lock.json) LOCK_MEMDA=1 ;;
        esac
        ;;
      public) CNT_public=$((CNT_public+1)) ;;
      ctm-src) CNT_ctmsrc=$((CNT_ctmsrc+1)) ;;
      memda-src) CNT_memdasrc=$((CNT_memdasrc+1)) ;;
      shared-src) CNT_sharedsrc=$((CNT_sharedsrc+1)) ;;
      other) CNT_other=$((CNT_other+1)) ;;
    esac
  done

  local total=$((CNT_derived + CNT_docs + CNT_tests + CNT_lintconfig + CNT_infra + CNT_public + CNT_ctmsrc + CNT_memdasrc + CNT_sharedsrc + CNT_other + CNT_lockfile))

  # --- build the human summary line, fixed class order, only nonzero classes.
  local parts="" label n
  for label in derived docs tests lint-config infra lockfile public ctm-src memda-src shared-src other; do
    case "$label" in
      derived) n=$CNT_derived ;;
      docs) n=$CNT_docs ;;
      tests) n=$CNT_tests ;;
      lint-config) n=$CNT_lintconfig ;;
      infra) n=$CNT_infra ;;
      lockfile) n=$CNT_lockfile ;;
      public) n=$CNT_public ;;
      ctm-src) n=$CNT_ctmsrc ;;
      memda-src) n=$CNT_memdasrc ;;
      shared-src) n=$CNT_sharedsrc ;;
      other) n=$CNT_other ;;
    esac
    if [ "$n" -gt 0 ]; then
      if [ "$n" -eq 1 ]; then
        parts="${parts:+$parts, }$label (1 file)"
      else
        parts="${parts:+$parts, }$label ($n files)"
      fi
    fi
  done

  SKIP_LOCK=0
  if [ "$total" -eq 0 ]; then
    CLASSES_SUMMARY="none"
    SELECTED_PHASES=""
    return 0
  fi
  CLASSES_SUMMARY="$parts"

  # Every class contributes its own obligations. Do not return from a
  # class-specific branch: mixed changes are a union, so adding a path cannot
  # remove a phase.
  local phases=""
  if [ "$CNT_docs" -gt 0 ]; then phases="$phases doc-lint"; fi
  if [ "$ROOT_TESTS_TOUCHED" -eq 1 ]; then phases="$phases test-substrate release-contracts ctm-lint"; fi
  if [ "$TOUCHED_CTM" -eq 1 ]; then phases="$phases ctm-unit ctm-changed"; fi
  if [ "$TOUCHED_MEMDA" -eq 1 ]; then phases="$phases memda-unit memda-changed"; fi
  # A staged render spec/helper schedules the commit-lane
  # ctm-render-edited phase -- and nothing else does. test-gate.sh guards it on
  # MODE_COMMIT=1, so --fast/--full never run it.
  if [ "$TOUCHED_RENDER" -eq 1 ]; then phases="$phases ctm-render-edited"; fi
  if [ "$LINT_CTM" -eq 1 ]; then phases="$phases ctm-lint"; fi
  if [ "$LINT_MEMDA" -eq 1 ]; then phases="$phases memda-lint"; fi

  # A lockfile pins the install for exactly ONE project, so it selects the
  # lanes that project's install backs -- never nothing (class `other` selects no lane at all) and
  # never the whole legacy gate (class `infra` widens to $ALL_PHASES). A project lockfile carries
  # exactly the phases its own source change carries: the root obligations plus that project's
  # unit/changed/lint lanes. A root lockfile pins the root install, so it carries the root
  # obligations ($ROOT_GROUP) alone. This is a union like every other class -- a mixed delta keeps
  # every obligation, and an `infra` sibling still widens the whole list below.
  if [ "$CNT_lockfile" -gt 0 ]; then
    phases="$phases $ROOT_GROUP"
    if [ "$LOCK_CTM" -eq 1 ]; then phases="$phases ctm-unit ctm-changed ctm-lint"; fi
    if [ "$LOCK_MEMDA" -eq 1 ]; then phases="$phases memda-unit memda-changed memda-lint"; fi
  fi

  # infra / other / shared-src present anywhere -> today's full --commit behaviour.
  # With planner authority ON (default; CTM_GATE_PLANNER_AUTHORITY unset or
  # != 0) ONLY real gate infrastructure -- class `infra` -- widens this way. Classes
  # `other` and `shared-src` no longer widen and no longer reach here: the planner's own
  # result stands (graph closure, component fallback, or its `fallback: 'broad'` uncertainty).
  # CTM_GATE_PLANNER_AUTHORITY=0 restores today's three-class test exactly.
  if [ "${CTM_GATE_PLANNER_AUTHORITY:-1}" != "0" ]; then
    if [ "$CNT_infra" -gt 0 ]; then
      SELECTED_PHASES="$(_dedupe_words $phases $ALL_PHASES)"
      return 0
    fi
  elif [ "$CNT_infra" -gt 0 ] || [ "$CNT_other" -gt 0 ] || [ "$CNT_sharedsrc" -gt 0 ]; then
    SELECTED_PHASES="$(_dedupe_words $phases $ALL_PHASES)"
    return 0
  fi

  # Every project-owned test, source, or public change also owns that project's
  # lint chain. Each selected chain runs once before the direct project runners.
  if [ "$TOUCHED_CTM" -eq 1 ] || [ "$CNT_ctmsrc" -gt 0 ] || [ "$CNT_public" -gt 0 ]; then
    phases="$phases ctm-lint"
  fi
  if [ "$TOUCHED_MEMDA" -eq 1 ] || [ "$CNT_memdasrc" -gt 0 ]; then
    phases="$phases memda-lint"
  fi

  # Source obligations compose with the docs, test and lint obligations above.
  if [ "$CNT_ctmsrc" -gt 0 ]; then
    phases="$phases $ROOT_GROUP ctm-unit ctm-changed"
  fi
  if [ "$CNT_memdasrc" -gt 0 ]; then
    phases="$phases $ROOT_GROUP memda-unit memda-changed"
  fi
  if [ "$CNT_public" -gt 0 ]; then
    phases="$phases ctm-unit ctm-changed"
  fi
  SELECTED_PHASES="$(_dedupe_words $phases)"
  if [ "$CNT_docs" -eq "$total" ]; then SKIP_LOCK=1; fi
  return 0
}

#!/bin/bash
# Install the nightly-gate launchd agent DURABLY.
#
# Why an installer at all. `launchctl bootstrap gui/$UID <plist>` loads a
# plist for the CURRENT login session only, and
# `launchctl print gui/501/local.ctm-memda-nightly-gate` answered "Could not find
# service". `bootstrap` loads a plist into the CURRENT login session only; nothing
# re-loads a plist that lives inside the repo. The directory ~/Library/LaunchAgents is
# the persistence mechanism -- launchd loads it at login -- so this script renders the
# template (tools/launchd/local.ctm-memda-nightly-gate.plist, placeholders @ROOT@,
# @HOME@, @NODE_BIN@) with this host's real paths and installs the rendered copy
# there. Idempotent: a second run installs byte-identical content.
#
# The ONLY label this script may ever touch is `local.ctm-memda-nightly-gate`. Root
# CLAUDE.md's Service Management section names `com.memda.server` and the `com.ctm.*`
# jobs as the PRIMARY CTM/Memda control jobs ("launchctl against com.memda.server ==
# restarting the primary CTM"), so any label with those prefixes is refused, and the
# refusal happens before a single byte is written or any launchctl is invoked. The
# label is an argument of the refusal predicate (not a global) so it can be probed
# with other labels via `--label <label>`.
#
# usage: install-nightly-schedule.sh [--print] [--dry-run] [--no-load] [--label <label>]
#                                    [--platform <darwin|linux>]
#
#   --print    render to stdout and exit; writes nothing (not even into $HOME)
#   --dry-run  --print PLUS the agreement check this installer exists to keep: read the
#              script path back OUT of the rendered unit/plist and fail (exit 1) unless
#              that file exists. Proves unit + script agree without installing or running
#              anything.
#   --no-load  render + lint + install, but do not call launchctl
#   --label    override the label, for the refusal check only; any label other than
#              the fixed nightly label is refused (exit 2, nothing written)
#   --platform render the OTHER platform's unit (dry-run/--print only), so the macOS
#              launchd plist can be inspected from a Linux host and vice versa
#
# The render step is `sed` over the committed template; the result is checked with
# `plutil -lint` BEFORE it is installed, because launchd silently ignores a malformed
# plist -- the exact class of silent failure this change exists to remove.
#
# Load sequence (skipped with --no-load): enable -> bootout (tolerated "not loaded")
# -> bootstrap -> `launchctl print` must succeed, else exit 1. launchctl is never
# called for any other label, and never with a mutating verb against com.ctm.*/
# com.memda.*.

set -euo pipefail
# CRITICAL: see tools/pre-commit-hook.sh's header comment.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX GIT_OBJECT_DIRECTORY GIT_COMMON_DIR GIT_ALTERNATE_OBJECT_DIRECTORIES

DEFAULT_LABEL='local.ctm-memda-nightly-gate'
# Root CLAUDE.md: these two prefixes name the LIVE primary CTM/Memda control jobs.
PROTECTED_LABEL_PREFIXES=('com.memda.' 'com.ctm.')

PRINT_ONLY=0
DRY_RUN=0
DO_LOAD=1
LABEL="$DEFAULT_LABEL"
RENDER_PLATFORM=''

case "$(uname -s)" in
  Linux) HOST_PLATFORM=linux ;;
  *) HOST_PLATFORM=darwin ;;
esac

usage() {
  cat <<'USAGE'
usage: install-nightly-schedule.sh [--print] [--dry-run] [--no-load] [--label <label>]
                                   [--platform <darwin|linux>]

  --print         render the plist to stdout and exit (touches nothing)
  --dry-run       --print, and verify the script path the rendered unit executes
                  exists (exit 1 otherwise); installs and runs nothing
  --no-load       install the plist but do not call launchctl
  --label <x>     label to validate; any label other than
                  local.ctm-memda-nightly-gate is refused (com.memda.*/com.ctm.*
                  name the primary CTM/Memda control jobs and are refused first)
  --platform <p>  render for darwin|linux instead of this host (dry-run/--print only)
USAGE
}

# label_refusal <label>: prints the reason <label> must NOT be installed and returns 0
# when it must be refused; prints nothing and returns 1 when the label is allowed.
# Takes the label as an argument rather than reading a global so callers (and tests)
# can probe arbitrary labels.
label_refusal() {
  local label="$1" prefix
  for prefix in "${PROTECTED_LABEL_PREFIXES[@]}"; do
    case "$label" in
      "$prefix"*)
        printf "refusing label '%s': '%s*' names a PRIMARY CTM/Memda control job (root CLAUDE.md); a mutating launchctl verb against it restarts the user's live workbench" "$label" "$prefix"
        return 0
        ;;
    esac
  done
  if [ "$label" != "$DEFAULT_LABEL" ]; then
    printf "refusing label '%s': this installer only manages '%s'" "$label" "$DEFAULT_LABEL"
    return 0
  fi
  return 1
}

# --- argument parsing, then label validation BEFORE anything else ----------------
while [ "$#" -gt 0 ]; do
  case "$1" in
    --print) PRINT_ONLY=1 ;;
    --dry-run) PRINT_ONLY=1; DRY_RUN=1 ;;
    --no-load) DO_LOAD=0 ;;
    --platform)
      if [ "$#" -lt 2 ]; then
        printf '[install-nightly-schedule] --platform requires a value\n' >&2
        usage >&2
        exit 2
      fi
      RENDER_PLATFORM="$2"
      shift
      ;;
    --platform=*) RENDER_PLATFORM="${1#--platform=}" ;;
    --label)
      if [ "$#" -lt 2 ]; then
        printf '[install-nightly-schedule] --label requires a value\n' >&2
        usage >&2
        exit 2
      fi
      LABEL="$2"
      shift
      ;;
    --label=*) LABEL="${1#--label=}" ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      printf '[install-nightly-schedule] unknown argument: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
  shift
done

if refusal="$(label_refusal "$LABEL")"; then
  printf '[install-nightly-schedule] %s\n' "$refusal" >&2
  exit 2
fi

# --- resolve paths: the template is this script's sibling; @ROOT@ is the MAIN ----
# checkout, even when this runs from a linked worktree (the job must execute merged
# main, not a feature branch).
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
TEMPLATE="$SCRIPT_DIR/launchd/$DEFAULT_LABEL.plist"

if [ ! -f "$TEMPLATE" ]; then
  printf '[install-nightly-schedule] template not found: %s\n' "$TEMPLATE" >&2
  exit 1
fi

if ! GIT_COMMON_DIR="$(git -C "$SCRIPT_DIR" rev-parse --path-format=absolute --git-common-dir)"; then
  printf '[install-nightly-schedule] cannot resolve the main checkout (git rev-parse --git-common-dir failed)\n' >&2
  exit 1
fi
ROOT="$(cd -- "$(dirname -- "$GIT_COMMON_DIR")" && pwd -P)"

# The MAIN checkout's entry-script directory. It is THIS script's own directory NAME (the templates
# are rendered from it, and the exported tree names it `tools/` where the source tree names it
# `tools/`), read off the script rather than spelled out, so no template ever carries a layout token
# that the OSS export would have to rewrite -- and the export does not rewrite `@ROOT@/bin/...`.
BIN_DIR="$ROOT/$(basename -- "$SCRIPT_DIR")"

if [ -z "${RENDER_PLATFORM:-}" ]; then RENDER_PLATFORM="$HOST_PLATFORM"; fi
case "$RENDER_PLATFORM" in
  linux|darwin) ;;
  *)
    printf '[install-nightly-schedule] --platform must be darwin or linux (got %s)\n' "$RENDER_PLATFORM" >&2
    exit 2
    ;;
esac
# Rendering another platform is a REPAIR/BUILD-TIME inspection (proving the unit and the script
# agree on a host the unit is not for); it never installs, so it may not reach the load path.
if [ "$RENDER_PLATFORM" != "$HOST_PLATFORM" ] && [ "$PRINT_ONLY" != 1 ]; then
  printf '[install-nightly-schedule] --platform %s renders only; it cannot install on this host\n' "$RENDER_PLATFORM" >&2
  exit 2
fi

if [ -z "${HOME:-}" ]; then
  printf '[install-nightly-schedule] HOME is not set\n' >&2
  exit 1
fi
HOME_DIR="$HOME"

# The script path the rendered unit/plist EXECUTES, read back out of the rendered text rather than
# recomputed, so a template naming a directory the renderer does not substitute is caught.
rendered_script_path() {
  case "$1" in
    linux) sed -n 's/^ExecStart="[^"]*" "\([^"]*\)".*$/\1/p' "$2" ;;
    darwin)
      awk '/<key>ProgramArguments<\/key>/{ seen = 1; next }
           seen && /<string>/{ n += 1; if (n == 2) { sub(/^[[:space:]]*<string>/, ""); sub(/<\/string>[[:space:]]*$/, ""); print; exit } }' "$2"
      ;;
  esac
}
# --dry-run: the unit and the script it runs must agree. Nothing is installed and nothing runs.
verify_rendered_script() {
  local platform="$1" file="$2" script
  script="$(rendered_script_path "$platform" "$file")"
  if [ -z "$script" ]; then
    printf '[install-nightly-schedule] --dry-run: could not read the executed script path out of the rendered %s output\n' "$platform" >&2
    return 1
  fi
  if [ ! -f "$script" ]; then
    printf '[install-nightly-schedule] --dry-run: the rendered %s unit executes %s, which does not exist\n' "$platform" "$script" >&2
    return 1
  fi
  printf '[install-nightly-schedule] --dry-run: %s unit executes %s (exists)\n' "$platform" "$script" >&2
  return 0
}

# Linux: the same tick under a systemd
# USER timer -- templates systemd/<label>.{service,timer} beside this script, installed into
# ~/.config/systemd/user/ (the directory the user manager loads at start; `loginctl
# enable-linger` keeps it running without a login). Same flags, same label refusal above:
# --print renders both units to stdout, --no-load installs without calling systemctl. Linted
# with `systemd-analyze --user verify` before install, as launchd plists are with plutil.
# portability: the platform is RENDER_PLATFORM (not `uname -s`), so `--platform linux` can render
# and inspect the systemd units from a macOS host and vice versa; on this host the two are the same.
if [ "$RENDER_PLATFORM" = linux ]; then
  # tools/node-bin.sh is a memda-oss tool (routing rule core: tools/**), so the checkout this script runs
  # from may not carry it: the core may be the checkout BESIDE it, named through the ONE
  # shared helper (tooling/core-path/index.js) -- it reads MEMDA_CORE_DIR and answers the tools layout
  # <core>/bin and the public layout <core>/tools. A tree without the helper is a
  # tools-layout checkout (a fixture), whose core tools are its own tools.
  CORE_TOOLS="$ROOT/tools"
  if [ -f "$ROOT/tooling/core-path/index.js" ]; then
    if ! CORE_TOOLS="$(node -e 'process.stdout.write(require(process.argv[1]).corePath("tools"))' "$ROOT/tooling/core-path/index.js")" || [ -z "$CORE_TOOLS" ]; then
      printf '[install-nightly-schedule] cannot resolve the core checkout (tooling/core-path/index.js); set MEMDA_CORE_DIR to a memda-oss checkout\n' >&2
      exit 1
    fi
  fi
  if ! NODE_PATH_RESOLVED="$(bash "$CORE_TOOLS/node-bin.sh")" || [ -z "$NODE_PATH_RESOLVED" ]; then
    printf '[install-nightly-schedule] cannot resolve the pinned node (tools/node-bin.sh)\n' >&2
    exit 1
  fi
  NODE_BIN="$(dirname -- "$NODE_PATH_RESOLVED")"
  UNIT_DIR="$HOME_DIR/.config/systemd/user"
  RENDER_DIR="$(mktemp -d "${TMPDIR:-/tmp}/ctm-memda-nightly-gate.XXXXXX")"
  trap 'rm -rf "$RENDER_DIR"' EXIT
  sd_escape() { sed -e 's/[\\&|]/\\&/g'; }
  for SUFFIX in service timer; do
    UNIT_TEMPLATE="$SCRIPT_DIR/systemd/$DEFAULT_LABEL.$SUFFIX"
    if [ ! -f "$UNIT_TEMPLATE" ]; then
      printf '[install-nightly-schedule] template not found: %s\n' "$UNIT_TEMPLATE" >&2
      exit 1
    fi
    sed -e "s|@ROOT@|$(printf '%s' "$ROOT" | sd_escape)|g" \
        -e "s|@BIN_DIR@|$(printf '%s' "$BIN_DIR" | sd_escape)|g" \
        -e "s|@NODE_BIN@|$(printf '%s' "$NODE_BIN" | sd_escape)|g" \
        "$UNIT_TEMPLATE" > "$RENDER_DIR/$DEFAULT_LABEL.$SUFFIX"
    if grep -qE '@[A-Z_]+@' "$RENDER_DIR/$DEFAULT_LABEL.$SUFFIX"; then
      printf '[install-nightly-schedule] rendered unit still contains an unrendered @PLACEHOLDER@: %s\n' "$UNIT_TEMPLATE" >&2
      exit 1
    fi
  done
  if command -v systemd-analyze >/dev/null 2>&1; then
    if ! VERIFY_OUT="$(systemd-analyze --user verify "$RENDER_DIR/$DEFAULT_LABEL.service" "$RENDER_DIR/$DEFAULT_LABEL.timer" 2>&1)"; then
      printf '[install-nightly-schedule] rendered units failed systemd-analyze --user verify:\n%s\n' "$VERIFY_OUT" >&2
      exit 1
    fi
  else
    # Cross-platform inspection only (`--platform linux` on a host without systemd); the install
    # path on a real Linux host always has the tool.
    printf '[install-nightly-schedule] warning: systemd-analyze is not on PATH; the rendered units were not verified\n' >&2
  fi
  if [ "$DRY_RUN" = 1 ] && ! verify_rendered_script linux "$RENDER_DIR/$DEFAULT_LABEL.service"; then
    exit 1
  fi
  if [ "$PRINT_ONLY" = 1 ]; then
    cat "$RENDER_DIR/$DEFAULT_LABEL.service" "$RENDER_DIR/$DEFAULT_LABEL.timer"
    exit 0
  fi
  mkdir -p "$UNIT_DIR"
  for SUFFIX in service timer; do
    install -m 644 "$RENDER_DIR/$DEFAULT_LABEL.$SUFFIX" "$UNIT_DIR/$DEFAULT_LABEL.$SUFFIX"
    printf '[install-nightly-schedule] installed %s (mode 644)\n' "$UNIT_DIR/$DEFAULT_LABEL.$SUFFIX" >&2
  done
  if [ "$DO_LOAD" = 1 ]; then
    systemctl --user daemon-reload
    systemctl --user enable --now "$DEFAULT_LABEL.timer"
    if ! systemctl --user is-active --quiet "$DEFAULT_LABEL.timer"; then
      printf '[install-nightly-schedule] systemctl --user is-active %s.timer failed: the timer did not load\n' "$DEFAULT_LABEL" >&2
      exit 1
    fi
    printf '[install-nightly-schedule] loaded %s.timer (systemd --user)\n' "$DEFAULT_LABEL" >&2
  fi
  exit 0
fi
NODE_BIN="$HOME_DIR/.memda/notarized-node/bin"

LOG_DIR="$HOME_DIR/Library/Logs/ctm-memda-nightly"
LAUNCH_AGENTS_DIR="$HOME_DIR/Library/LaunchAgents"
INSTALLED_PLIST="$LAUNCH_AGENTS_DIR/$DEFAULT_LABEL.plist"

# --- render ----------------------------------------------------------------------
# The substitution values land in XML element content, so they are escaped twice:
# XML first (`&` -> `&amp;`, `<` -> `&lt;`, `>` -> `&gt;` -- all legal in a path), then
# for sed's `|` delimiter (`\` and `&`). Without the XML pass a checkout or HOME
# containing `&` renders a plist that plutil rejects ("unknown ampersand-escape
# sequence"), i.e. the installer would fail on a perfectly legal path.
xml_escape() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'
}
# stdin -> stdout: escape sed's replacement metacharacters (`\`, the `|` delimiter, and
# the `&` that means "the whole match").
sed_escape() { sed -e 's/[\\&|]/\\&/g'; }
render_value() { xml_escape "$1" | sed_escape; }

render_template() {
  sed -e "s|@ROOT@|$(render_value "$ROOT")|g" \
      -e "s|@BIN_DIR@|$(render_value "$BIN_DIR")|g" \
      -e "s|@HOME@|$(render_value "$HOME_DIR")|g" \
      -e "s|@NODE_BIN@|$(render_value "$NODE_BIN")|g" \
      "$TEMPLATE"
}

RENDERED="$(mktemp "${TMPDIR:-/tmp}/ctm-memda-nightly-gate.XXXXXX")"
cleanup_rendered() { rm -f "$RENDERED"; }
trap cleanup_rendered EXIT

render_template > "$RENDERED"

# plutil's "file: OK" chatter is kept off stdout -- stdout carries the plist itself
# under --print.
if command -v plutil >/dev/null 2>&1; then
  if ! PLUTIL_OUT="$(plutil -lint "$RENDERED" 2>&1)"; then
    printf '[install-nightly-schedule] rendered plist failed plutil -lint: %s\n%s\n' "$TEMPLATE" "$PLUTIL_OUT" >&2
    exit 1
  fi
else
  # Cross-platform inspection only (`--platform darwin` on a host without plutil); the install
  # path on a real macOS host always has it. The unrendered-placeholder check below still runs.
  printf '[install-nightly-schedule] warning: plutil is not on PATH; the rendered plist was not linted\n' >&2
fi

if grep -qE '@[A-Z_]+@' "$RENDERED"; then
  printf '[install-nightly-schedule] rendered plist still contains an unrendered @PLACEHOLDER@: %s\n' "$TEMPLATE" >&2
  exit 1
fi

if [ "$DRY_RUN" = 1 ] && ! verify_rendered_script darwin "$RENDERED"; then
  exit 1
fi

if [ "$PRINT_ONLY" = 1 ]; then
  cat "$RENDERED"
  exit 0
fi

# --- install ---------------------------------------------------------------------
mkdir -p "$LOG_DIR" "$LAUNCH_AGENTS_DIR"
install -m 644 "$RENDERED" "$INSTALLED_PLIST"
printf '[install-nightly-schedule] installed %s (mode 644)\n' "$INSTALLED_PLIST" >&2

# --- load (this label only) ------------------------------------------------------
if [ "$DO_LOAD" = 1 ]; then
  # Spec step 5-8. P3: a stale disable record blocks loading, so clear it first.
  DOMAIN="gui/$(id -u)"
  if ! launchctl enable "$DOMAIN/$DEFAULT_LABEL"; then
    printf '[install-nightly-schedule] warning: launchctl enable %s failed; continuing\n' "$DOMAIN/$DEFAULT_LABEL" >&2
  fi
  # Expected to fail with "Could not find service" on a first install.
  launchctl bootout "$DOMAIN/$DEFAULT_LABEL" >/dev/null 2>&1 || true
  launchctl bootstrap "$DOMAIN" "$INSTALLED_PLIST"
  if ! launchctl print "$DOMAIN/$DEFAULT_LABEL" >/dev/null; then
    printf '[install-nightly-schedule] launchctl print %s failed: the job did not load\n' "$DOMAIN/$DEFAULT_LABEL" >&2
    exit 1
  fi
  printf '[install-nightly-schedule] loaded %s\n' "$DOMAIN/$DEFAULT_LABEL" >&2
fi

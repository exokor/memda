#!/usr/bin/env bash
#
# claude-sandbox-host.sh — a host fix for Claude Code's sandbox on Ubuntu
# 24.04 hosts that enforce kernel.apparmor_restrict_unprivileged_userns.
#
# Run it as your NORMAL USER, never with sudo: install/uninstall call sudo
# themselves, and verify must run as the user who runs Claude (it refuses as root).
#
# It installs ONE new AppArmor profile file and ONE root-owned launcher, and it
# removes both again. It never changes a sysctl, never edits a stock profile and
# never runs from CTM at boot. `install` passes -W, so the parser also writes a
# compiled cache entry; `status` reports those entries and `uninstall` removes
# them (cache root = the parent of `$SUDO $PARSER --print-cache-dir`).
#
# Usage:
#   tools/claude-sandbox-host.sh <status|install|verify|uninstall> [--dry-run] [--json]
#
# Env overrides (tests only):
#   CTM_SANDBOX_HOST_SUDO         privileged runner, default "sudo"
#   CTM_SANDBOX_HOST_PROFILE_DIR  AppArmor profile dir, default /etc/apparmor.d
#   CTM_SANDBOX_HOST_LIBEXEC      launcher tree, default /usr/local/libexec/ctm-claude-sandbox
#   CTM_SANDBOX_HOST_PARSER       AppArmor parser, default "apparmor_parser"
#   CTM_SANDBOX_HOST_JOURNAL      journal reader, default "journalctl -k"
#   CTM_SANDBOX_HOST_PROC_SYS     sysctl tree, default /proc/sys
#   CTM_SANDBOX_HOST_AA_FS        AppArmor securityfs, default /sys/kernel/security/apparmor
#   CTM_SANDBOX_HOST_BWRAP        distro bwrap, default /usr/bin/bwrap
#   CTM_SANDBOX_HOST_CLAUDE       Claude binary (realpath) for the Claude check, default `command -v claude`
#   CTM_SANDBOX_HOST_UID          uid used by verify's root refusal, default `id -u`
#
# status prints cache_entries: the sorted `<cache root>/*/ctm-claude-sandbox`
# compiled-profile files (null when the cache root cannot be read); uninstall
# removes exactly those files, never a glob.
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
SOURCE_DIR="$REPO_ROOT/packages/ctm/lib/host-sandbox"

SUDO_CMD="${CTM_SANDBOX_HOST_SUDO:-sudo}"
PROFILE_DIR="${CTM_SANDBOX_HOST_PROFILE_DIR:-/etc/apparmor.d}"
LIBEXEC="${CTM_SANDBOX_HOST_LIBEXEC:-/usr/local/libexec/ctm-claude-sandbox}"
PARSER="${CTM_SANDBOX_HOST_PARSER:-apparmor_parser}"
JOURNAL_CMD="${CTM_SANDBOX_HOST_JOURNAL:-journalctl -k}"
PROC_SYS="${CTM_SANDBOX_HOST_PROC_SYS:-/proc/sys}"
AA_FS="${CTM_SANDBOX_HOST_AA_FS:-/sys/kernel/security/apparmor}"
BWRAP="${CTM_SANDBOX_HOST_BWRAP:-/usr/bin/bwrap}"
HOST_UID="${CTM_SANDBOX_HOST_UID:-$(id -u)}"

PROFILE_SOURCE="$SOURCE_DIR/ctm-claude-sandbox.apparmor"
LAUNCHER_SOURCE="$SOURCE_DIR/ctm-claude-sandbox-bwrap.sh"
STOCK_SOURCE="$SOURCE_DIR/stock-bwrap-userns-restrict.txt"

PROFILE_INSTALLED="$PROFILE_DIR/ctm-claude-sandbox"
LAUNCHER_INSTALLED="$LIBEXEC/bin/bwrap"
INSTALLED_PROFILE_NAME="ctm-claude-sandbox"

# The three profiles the source defines, in load order.
PROFILE_NAMES=(
  ctm-claude-sandbox-launcher
  ctm-claude-sandbox-bwrap
  ctm-claude-sandbox-child
)

# Claude 2.1.332's helper chain (kept identical to
# worker-launch-sandbox.js REVIEW_SHELL_HELPER_BWRAP_ARGS / REVIEW_SHELL_HELPER_ASSERT).
REVIEW_SHELL_HELPER_BWRAP_ARGS=(--ro-bind / / --dev /dev --unshare-pid --unshare-user --cap-drop ALL --proc /proc --unshare-net --die-with-parent --)
# Exit 0 only if BOTH sandbox layers hold: the nested user namespace is refused
# (exit 3 = open) AND the helper's second layer left user.max_user_namespaces at 0
# (exit 4 = the write was refused).
REVIEW_SHELL_HELPER_ASSERT='unshare -U true 2>/dev/null && exit 3; [ "$(cat /proc/sys/user/max_user_namespaces)" = 0 ] || exit 4; exit 0'

DRY_RUN=false
JSON=false
COMMAND=""

# Prints the whole leading `#`-comment block (line 1 is the shebang) and stops at
# the first line of code, so the usage text is never out of range.
usage() {
  awk 'NR > 1 { if ($0 !~ /^#/) exit; sub(/^# ?/, ""); print }' "${BASH_SOURCE[0]}"
}

die() { printf 'claude-sandbox-host: %s\n' "$*" >&2; exit 1; }
refuse() { printf 'claude-sandbox-host: refusing: %s\n' "$*" >&2; exit 2; }

# --- small helpers ------------------------------------------------------------

sha256_of() {
  local f="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$f" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$f" | awk '{print $1}'
  else
    die "neither sha256sum nor shasum is on PATH"
  fi
}

# sha256 of a file, or the literal token null when it is absent.
sha256_or_null() {
  if [ -f "$1" ]; then sha256_of "$1"; else printf 'null'; fi
}

# Value of a sysctl file under $PROC_SYS, or null when unreadable/absent.
sysctl_value() {
  local f="$PROC_SYS/kernel/$1"
  if [ -r "$f" ]; then tr -d '[:space:]' < "$f"; else printf 'null'; fi
}

# Reads the loaded-profile list. $AA_FS/profiles is mode 0444 but securityfs
# refuses an unprivileged open, so fall back to $SUDO_CMD cat. Prints the list
# and returns 0 on success; returns non-zero when it cannot be read.
read_aa_profiles() {
  local out
  if [ -r "$AA_FS/profiles" ] && out=$(cat "$AA_FS/profiles" 2>/dev/null); then
    printf '%s' "$out"
    return 0
  fi
  if out=$("$SUDO_CMD" cat "$AA_FS/profiles" 2>/dev/null); then
    printf '%s' "$out"
    return 0
  fi
  return 1
}

# The AppArmor compiled-profile cache root: the PARENT of `$PARSER --print-cache-dir`
# (that unprivileged call fails with "Permission denied", so it goes through $SUDO).
# Prints the absolute path, or returns 1 when the cache root cannot be read.
cache_root() {
  local out
  if ! out="$("$SUDO_CMD" "$PARSER" --print-cache-dir 2>/dev/null)"; then
    return 1
  fi
  out="${out//[[:space:]]/}"
  [ -n "$out" ] || return 1
  dirname "$out"
}

# The compiled cache entries for this profile, one per line, sorted: the files
# `$CACHE_ROOT/*/ctm-claude-sandbox` (-W writes one; the boot loader's
# --write-cache writes another). Returns 1 and prints nothing when the cache
# root is unknown.
read_cache_entries() {
  local root
  if ! root="$(cache_root)"; then
    return 1
  fi
  # `find` exits 1 when the cache root does not exist yet (a clean host, or the
  # first install); under `set -o pipefail` that would otherwise make this
  # function report the root as unknown. A root we could read is known: it just
  # has no entries.
  "$SUDO_CMD" find "$root" -mindepth 2 -maxdepth 2 -type f -name "$INSTALLED_PROFILE_NAME" 2>/dev/null | sort || true
}

# Prints true|false|null for one profile name, given the globals set by
# read_aa_profiles: AA_READABLE (1/0) and AA_TEXT.
loaded_value() {
  if [ "$AA_READABLE" != 1 ]; then
    printf 'null'
    return
  fi
  if printf '%s\n' "$AA_TEXT" | awk '{print $1}' | grep -qx "$1"; then
    printf 'true'
  else
    printf 'false'
  fi
}

json_string() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  printf '"%s"' "$s"
}

# A JSON array of strings from $1 (newline-separated paths), or null when
# $2 says the source was unreadable.
json_path_array() {
  local text="$1" known="$2" first=true item
  if [ "$known" != 1 ]; then
    printf 'null'
    return
  fi
  printf '['
  while IFS= read -r item; do
    [ -n "$item" ] || continue
    if $first; then first=false; else printf ', '; fi
    json_string "$item"
  done <<< "$text"
  printf ']'
}

# --- refusal gate (before any write) ------------------------------------------

preflight() {
  [ "$(uname -s)" = Linux ] || refuse "not Linux"
  [ -d "$AA_FS" ] || refuse "AppArmor securityfs absent ($AA_FS)"
  [ -x "$BWRAP" ] || refuse "distro bwrap absent ($BWRAP)"
  [ -e "$PROFILE_DIR/abi/4.0" ] || refuse "AppArmor abi/4.0 feature dir absent ($PROFILE_DIR/abi/4.0)"
  [ -f "$PROFILE_SOURCE" ] || refuse "profile source missing ($PROFILE_SOURCE)"
  [ -f "$LAUNCHER_SOURCE" ] || refuse "launcher source missing ($LAUNCHER_SOURCE)"
  if ! "$PARSER" -Q -K --skip-cache -I "$PROFILE_DIR" "$PROFILE_SOURCE" >/dev/null 2>&1; then
    refuse "profile source fails: $PARSER -Q -K --skip-cache ($PROFILE_SOURCE)"
  fi
}

# --- status -------------------------------------------------------------------

# Sets: ST_STATE, ST_NOTE, and ST_JSON_* scalars used by both the text and JSON
# renderers. Read-only: no sudo write, no filesystem mutation.
collect_status() {
  local sys_userns sys_unconfined sys_clone
  local stock_bwrap stock_unpriv
  local inst_profile_sha src_profile_sha inst_launcher_sha src_launcher_sha
  local launcher_uid launcher_mode launcher_stat
  local any_file=false both_files=true files_equal=true cache_present=false

  sys_userns="$(sysctl_value apparmor_restrict_unprivileged_userns)"
  sys_unconfined="$(sysctl_value apparmor_restrict_unprivileged_unconfined)"
  sys_clone="$(sysctl_value unprivileged_userns_clone)"
  ST_SYS_USERNS="$sys_userns"
  ST_SYS_UNCONFINED="$sys_unconfined"
  ST_SYS_CLONE="$sys_clone"

  stock_bwrap="$(sha256_or_null "$PROFILE_DIR/bwrap-userns-restrict")"
  stock_unpriv="$(sha256_or_null "$PROFILE_DIR/unprivileged_userns")"
  ST_STOCK_BWRAP="$stock_bwrap"
  ST_STOCK_UNPRIV="$stock_unpriv"

  if AA_TEXT="$(read_aa_profiles)"; then AA_READABLE=1; else AA_READABLE=0; AA_TEXT=""; fi
  ST_LOADED_LAUNCHER="$(loaded_value ctm-claude-sandbox-launcher)"
  ST_LOADED_BWRAP="$(loaded_value ctm-claude-sandbox-bwrap)"
  ST_LOADED_CHILD="$(loaded_value ctm-claude-sandbox-child)"

  inst_profile_sha="$(sha256_or_null "$PROFILE_INSTALLED")"
  inst_launcher_sha="$(sha256_or_null "$LAUNCHER_INSTALLED")"
  src_profile_sha="$(sha256_of "$PROFILE_SOURCE")"
  src_launcher_sha="$(sha256_of "$LAUNCHER_SOURCE")"
  ST_INST_PROFILE_SHA="$inst_profile_sha"
  ST_INST_LAUNCHER_SHA="$inst_launcher_sha"
  ST_SRC_PROFILE_SHA="$src_profile_sha"
  ST_SRC_LAUNCHER_SHA="$src_launcher_sha"

  # launcher owner uid / mode, or null when absent.
  if launcher_stat="$(stat -c '%u %a' "$LAUNCHER_INSTALLED" 2>/dev/null)"; then
    launcher_uid="${launcher_stat%% *}"
    launcher_mode="${launcher_stat##* }"
  else
    launcher_uid="null"
    launcher_mode="null"
  fi
  ST_LAUNCHER_UID="$launcher_uid"
  ST_LAUNCHER_MODE="$launcher_mode"

  # Compiled cache entries: null (unknown) when the cache root cannot be read.
  if ST_CACHE_ENTRIES="$(read_cache_entries)"; then
    ST_CACHE_KNOWN=1
  else
    ST_CACHE_KNOWN=0
    ST_CACHE_ENTRIES=""
  fi
  [ -n "$ST_CACHE_ENTRIES" ] && cache_present=true

  # state: absent | installed | drifted. Files decide presence and drift; when
  # the loaded list is unreadable, state is computed from the files alone. A
  # leftover cache entry with no installed files is `drifted`, never `absent`.
  [ -f "$PROFILE_INSTALLED" ] && any_file=true
  [ -f "$LAUNCHER_INSTALLED" ] && any_file=true
  [ -f "$PROFILE_INSTALLED" ] || both_files=false
  [ -f "$LAUNCHER_INSTALLED" ] || both_files=false
  [ "$inst_profile_sha" = "$src_profile_sha" ] || files_equal=false
  [ "$inst_launcher_sha" = "$src_launcher_sha" ] || files_equal=false

  ST_NOTE="null"
  if ! $any_file; then
    if $cache_present; then ST_STATE="drifted"; else ST_STATE="absent"; fi
  elif ! $both_files; then
    ST_STATE="drifted"
  elif $files_equal; then
    if [ "$AA_READABLE" = 1 ]; then
      if [ "$ST_LOADED_LAUNCHER" = true ] && [ "$ST_LOADED_BWRAP" = true ] && [ "$ST_LOADED_CHILD" = true ]; then
        ST_STATE="installed"
      else
        ST_STATE="drifted"
      fi
    else
      ST_STATE="installed"
    fi
  else
    ST_STATE="drifted"
  fi

  if [ "$AA_READABLE" != 1 ]; then
    ST_NOTE="\"AppArmor profile list unreadable; state computed from installed files only\""
  fi
}

status_json() {
  local generated_at
  generated_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  cat <<EOF
{
  "generated_at": $(json_string "$generated_at"),
  "state": $(json_string "$ST_STATE"),
  "note": $ST_NOTE,
  "sysctl": {
    "apparmor_restrict_unprivileged_userns": $(json_scalar "$ST_SYS_USERNS"),
    "apparmor_restrict_unprivileged_unconfined": $(json_scalar "$ST_SYS_UNCONFINED"),
    "unprivileged_userns_clone": $(json_scalar "$ST_SYS_CLONE")
  },
  "stock_sha256": {
    "bwrap-userns-restrict": $(json_scalar "$ST_STOCK_BWRAP"),
    "unprivileged_userns": $(json_scalar "$ST_STOCK_UNPRIV")
  },
  "profiles": {
    "ctm-claude-sandbox-launcher": $ST_LOADED_LAUNCHER,
    "ctm-claude-sandbox-bwrap": $ST_LOADED_BWRAP,
    "ctm-claude-sandbox-child": $ST_LOADED_CHILD
  },
  "profile": {
    "installed_sha256": $(json_scalar "$ST_INST_PROFILE_SHA"),
    "source_sha256": $(json_scalar "$ST_SRC_PROFILE_SHA")
  },
  "launcher": {
    "uid": $(json_scalar "$ST_LAUNCHER_UID"),
    "mode": $(json_scalar "$ST_LAUNCHER_MODE"),
    "installed_sha256": $(json_scalar "$ST_INST_LAUNCHER_SHA"),
    "source_sha256": $(json_scalar "$ST_SRC_LAUNCHER_SHA")
  },
  "cache_entries": $(json_path_array "$ST_CACHE_ENTRIES" "$ST_CACHE_KNOWN")
}
EOF
}

# A JSON scalar: null, a number, or a quoted string.
json_scalar() {
  case "$1" in
    null | '') printf 'null' ;;
    *[!0-9]*) json_string "$1" ;;
    *) printf '%s' "$1" ;;
  esac
}

status_text() {
  printf 'state: %s\n' "$ST_STATE"
  printf 'sysctl apparmor_restrict_unprivileged_userns: %s\n' "$ST_SYS_USERNS"
  printf 'sysctl apparmor_restrict_unprivileged_unconfined: %s\n' "$ST_SYS_UNCONFINED"
  printf 'sysctl unprivileged_userns_clone: %s\n' "$ST_SYS_CLONE"
  printf 'stock bwrap-userns-restrict sha256: %s\n' "$ST_STOCK_BWRAP"
  printf 'stock unprivileged_userns sha256: %s\n' "$ST_STOCK_UNPRIV"
  printf 'profile ctm-claude-sandbox-launcher loaded: %s\n' "$ST_LOADED_LAUNCHER"
  printf 'profile ctm-claude-sandbox-bwrap loaded: %s\n' "$ST_LOADED_BWRAP"
  printf 'profile ctm-claude-sandbox-child loaded: %s\n' "$ST_LOADED_CHILD"
  printf 'installed profile sha256: %s (source %s)\n' "$ST_INST_PROFILE_SHA" "$ST_SRC_PROFILE_SHA"
  printf 'installed launcher sha256: %s (source %s)\n' "$ST_INST_LAUNCHER_SHA" "$ST_SRC_LAUNCHER_SHA"
  printf 'launcher uid/mode: %s/%s\n' "$ST_LAUNCHER_UID" "$ST_LAUNCHER_MODE"
  if [ "$ST_CACHE_KNOWN" != 1 ]; then
    printf 'cache entries: unknown\n'
  elif [ -z "$ST_CACHE_ENTRIES" ]; then
    printf 'cache entries: none\n'
  else
    printf 'cache entries:\n'
    local entry
    while IFS= read -r entry; do
      [ -n "$entry" ] || continue
      printf '  %s\n' "$entry"
    done <<< "$ST_CACHE_ENTRIES"
  fi
}

# --- privileged command runner ------------------------------------------------

run_priv() {
  if $DRY_RUN; then
    printf 'DRY-RUN: %s %s\n' "$SUDO_CMD" "$*"
    return 0
  fi
  "$SUDO_CMD" "$@"
}

# True when both installed files equal the sources AND all three profiles are
# loaded. Uses direct reads only, so an idempotent install runs no sudo.
is_installed_clean() {
  local aa_text
  [ -f "$PROFILE_INSTALLED" ] || return 1
  [ -f "$LAUNCHER_INSTALLED" ] || return 1
  [ "$(sha256_of "$PROFILE_INSTALLED")" = "$(sha256_of "$PROFILE_SOURCE")" ] || return 1
  [ "$(sha256_of "$LAUNCHER_INSTALLED")" = "$(sha256_of "$LAUNCHER_SOURCE")" ] || return 1
  if aa_text="$(read_aa_profiles)"; then
    :
  else
    return 1
  fi
  local n
  for n in "${PROFILE_NAMES[@]}"; do
    printf '%s\n' "$aa_text" | awk '{print $1}' | grep -qx "$n" || return 1
  done
  return 0
}

# --- subcommands --------------------------------------------------------------

cmd_status() {
  collect_status
  if $JSON; then status_json; else status_text; fi
}

cmd_install() {
  if is_installed_clean; then
    printf 'already installed\n'
    exit 0
  fi
  run_priv install -d -o root -g root -m 0755 "$LIBEXEC/bin"
  run_priv install -o root -g root -m 0755 "$LAUNCHER_SOURCE" "$LAUNCHER_INSTALLED"
  run_priv install -o root -g root -m 0644 "$PROFILE_SOURCE" "$PROFILE_INSTALLED"
  # A failed load leaves both files in place (status then reads `drifted`, and
  # uninstall cleans them up), but say so loudly: the caller must undo it.
  if ! run_priv "$PARSER" -r -W "$PROFILE_INSTALLED"; then
    printf 'install: profile load failed; run: tools/claude-sandbox-host.sh uninstall\n' >&2
    exit 1
  fi
  if $DRY_RUN; then
    printf 'DRY-RUN: nothing written\n'
  else
    printf 'installed: %s and %s; profiles loaded\n' "$PROFILE_INSTALLED" "$LAUNCHER_INSTALLED"
  fi
}

# --- verify --------------------------------------------------------

VERIFY_FAILED=0

pass() { printf 'PASS %s %s\n' "$1" "$2"; }
fail() { printf 'FAIL %s %s\n' "$1" "$2"; VERIFY_FAILED=1; }

v1_status() {
  collect_status
  printf 'V-1 stock sha256 bwrap-userns-restrict=%s unprivileged_userns=%s\n' "$ST_STOCK_BWRAP" "$ST_STOCK_UNPRIV"
  if [ "$ST_STATE" = installed ]; then
    pass V-1 "status=installed"
  else
    fail V-1 "status=$ST_STATE (expected installed)"
  fi
}

V2_EXPECTED_LABEL='ctm-claude-sandbox-bwrap//&ctm-claude-sandbox-child (enforce)'

v2_chain_label() {
  local label err rc err_first
  if [ ! -x "$LAUNCHER_INSTALLED" ]; then
    fail V-2 "launcher not executable: $LAUNCHER_INSTALLED"
    return
  fi
  err="$(mktemp)"
  set +e
  label="$("$LAUNCHER_INSTALLED" --ro-bind / / --dev /dev --proc /proc --unshare-user -- cat /proc/self/attr/current 2>"$err")"
  rc=$?
  set -e
  err_first="$(head -n1 "$err")"
  rm -f "$err"
  if [ "$rc" != 0 ]; then
    fail V-2 "launcher chain exited $rc; stderr: ${err_first:-<empty>}"
    return
  fi
  if [ "$label" = "$V2_EXPECTED_LABEL" ]; then
    pass V-2 "label=$label"
  else
    fail V-2 "label='$label' (expected '$V2_EXPECTED_LABEL')"
  fi
}

claude_realpath() {
  if [ -n "${CTM_SANDBOX_HOST_CLAUDE:-}" ]; then
    realpath "$CTM_SANDBOX_HOST_CLAUDE"
  else
    realpath "$(command -v claude)"
  fi
}

v3_helper_chain() {
  local claude start err rc err_first err_text journal_out journal_rc
  if ! claude="$(claude_realpath 2>/dev/null)" || [ -z "$claude" ]; then
    fail V-3 "claude binary not found (set CTM_SANDBOX_HOST_CLAUDE)"
    return
  fi
  if [ ! -x "$LAUNCHER_INSTALLED" ]; then
    fail V-3 "launcher not executable: $LAUNCHER_INSTALLED"
    return
  fi
  start="$(date +%s)"
  err="$(mktemp)"
  set +e
  "$LAUNCHER_INSTALLED" "${REVIEW_SHELL_HELPER_BWRAP_ARGS[@]}" \
    /usr/bin/env ARGV0=apply-seccomp "$claude" /bin/sh -c "$REVIEW_SHELL_HELPER_ASSERT" 2>"$err"
  rc=$?
  set -e
  local err_text
  err_text="$(cat "$err")"
  rm -f "$err"
  err_first="$(printf '%s\n' "$err_text" | head -n1)"

  if [ "$rc" != 0 ]; then
    case "$rc" in
      3) fail V-3 "nested userns open" ;;
      4) fail V-3 "user.max_user_namespaces not 0 (helper second layer missing)" ;;
      *) fail V-3 "helper chain exit=$rc (expected 0); stderr: ${err_first:-<empty>}" ;;
    esac
    return
  fi
  if printf '%s' "$err_text" | grep -q 'could not set user.max_user_namespaces'; then
    fail V-3 "stderr: could not set user.max_user_namespaces"
    return
  fi
  # shellcheck disable=SC2086
  set +e
  journal_out=$("$SUDO_CMD" $JOURNAL_CMD --since "@$start" --no-pager 2>/dev/null)
  journal_rc=$?
  set -e
  if [ "$journal_rc" != 0 ]; then
    fail V-3 "journal unreadable ($SUDO_CMD $JOURNAL_CMD)"
    return
  fi
  if printf '%s' "$journal_out" | grep -q 'apparmor="DENIED".*profile="ctm-claude-sandbox-'; then
    fail V-3 "journal shows a DENIED naming a ctm-claude-sandbox profile"
    return
  fi
  pass V-3 "helper chain exit=0, no DENIED, no userns error"
}

v4_unchanged_host() {
  local claude rc err err_text
  local ok=true
  if claude="$(claude_realpath 2>/dev/null)" && [ -n "$claude" ] && [ -x "$BWRAP" ]; then
    err="$(mktemp)"
    set +e
    "$BWRAP" "${REVIEW_SHELL_HELPER_BWRAP_ARGS[@]}" \
      /usr/bin/env ARGV0=apply-seccomp "$claude" /bin/sh -c "$REVIEW_SHELL_HELPER_ASSERT" 2>"$err"
    rc=$?
    set -e
    err_text="$(cat "$err")"
    rm -f "$err"
    if [ "$rc" = 0 ]; then
      fail V-4 "stock bwrap chain unexpectedly exited 0"
      ok=false
    elif ! printf '%s' "$err_text" | grep -q 'setgroups'; then
      fail V-4 "stock bwrap chain failed without the setgroups error"
      ok=false
    fi
  else
    fail V-4 "cannot run the stock-bwrap control (claude or $BWRAP missing)"
    ok=false
  fi
  if unshare -Ur true 2>/dev/null; then
    fail V-4 "unshare -Ur true unexpectedly succeeded"
    ok=false
  fi
  if $ok; then pass V-4 "stock path still restricted"; fi
}

v5_printed() {
  printf 'V-5 (not run, needs env auth) node packages/ctm/bin/review-shell-probe.js --assert --path-prefix %s/bin\n' "$LIBEXEC"
}

cmd_verify() {
  # Verifying as root is meaningless: the checks below would run as a different identity
  # than the user Claude runs as, and `unshare -Ur true` succeeds for root.
  if [ "$HOST_UID" = 0 ]; then
    printf 'claude-sandbox-host: run verify as the user who runs Claude, without sudo\n' >&2
    exit 2
  fi
  v1_status
  v2_chain_label
  v3_helper_chain
  v4_unchanged_host
  v5_printed
  exit "$VERIFY_FAILED"
}

cmd_uninstall() {
  local present=false entries="" entry
  if [ -e "$PROFILE_INSTALLED" ] || [ -e "$LAUNCHER_INSTALLED" ] || [ -d "$LIBEXEC" ]; then
    present=true
  fi
  # Cache entries count as present too: a partial state can be a cache entry
  # with neither file. `find` is a read, so it is safe in --dry-run.
  if entries="$(read_cache_entries)"; then :; else entries=""; fi
  if [ -n "$entries" ]; then present=true; fi
  if ! $present; then
    printf 'already uninstalled\n'
    exit 0
  fi
  # Unload the profiles only when the profile file exists AND the loaded list
  # shows at least one of our three names (or cannot be read at all). A partial
  # install (launcher only) or a file that was never loaded must not trip the
  # parser — and must not abort the removal below.
  if [ -e "$PROFILE_INSTALLED" ]; then
    local aa_text
    if aa_text="$(read_aa_profiles)"; then
      if printf '%s\n' "$aa_text" | awk '{print $1}' | grep -qxE 'ctm-claude-sandbox-(launcher|bwrap|child)'; then
        run_priv "$PARSER" -R "$PROFILE_INSTALLED"
      fi
    else
      run_priv "$PARSER" -R "$PROFILE_INSTALLED"
    fi
  fi
  run_priv rm -f "$PROFILE_INSTALLED"
  run_priv rm -f "$LAUNCHER_INSTALLED"
  # One rm per entry — never a glob (a glob in rm could reach another profile).
  if [ -n "$entries" ]; then
    while IFS= read -r entry; do
      [ -n "$entry" ] || continue
      run_priv rm -f "$entry"
    done <<< "$entries"
  fi
  run_priv rmdir "$LIBEXEC/bin" "$LIBEXEC" || true
  if $DRY_RUN; then
    printf 'DRY-RUN: nothing removed\n'
  else
    printf 'uninstalled: %s and %s\n' "$PROFILE_INSTALLED" "$LAUNCHER_INSTALLED"
  fi
}

# --- argument parsing ---------------------------------------------------------

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=true ;;
    --json) JSON=true ;;
    -h | --help) usage; exit 0 ;;
    -*) printf 'claude-sandbox-host: unknown flag %s\n' "$arg" >&2; usage >&2; exit 64 ;;
    *) if [ -n "$COMMAND" ]; then printf 'claude-sandbox-host: too many arguments\n' >&2; usage >&2; exit 64; fi; COMMAND="$arg" ;;
  esac
done

case "$COMMAND" in
  status) preflight; cmd_status ;;
  install) preflight; cmd_install ;;
  verify) preflight; cmd_verify ;;
  uninstall) preflight; cmd_uninstall ;;
  "") usage >&2; exit 64 ;;
  *) printf 'claude-sandbox-host: unknown subcommand %s\n' "$COMMAND" >&2; usage >&2; exit 64 ;;
esac

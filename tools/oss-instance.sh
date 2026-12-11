#!/bin/bash
# Persistent OSS staging instance of CTM + Memda, side by side with the LIVE primary.
#
#   bash tools/oss-instance.sh start [--copy-from-primary [--yes]] [--live-network] [--no-images] [--routed-only]
#        [--allow-stale-checkout]
#        --routed-only: sessions run only on routed models; no login preflight, nothing copied or linked
#        from the real home (no .gitconfig, no keychain, no Codex auth), passed on to dev.sh.
#        --allow-stale-checkout: override the target-revision check below and start anyway (prints the
#        evidence it would otherwise refuse on).
#   bash tools/oss-instance.sh start --network-allowlist-file <path> [--copy-from-primary [--yes]] [...]
#        Narrow, caller-owned live egress for routed sessions: <path> is a 0600 file owned by the
#        caller holding ONE exact provider host per line (blank lines and # comments allowed). It is
#        passed to dev.sh verbatim as CTM_DEV_NETWORK_ALLOWLIST, and it is accepted on data copied
#        from the primary WITHOUT OSS_ALLOW_LIVE_WITH_COPIED, because the deny list below refuses
#        Slack, Google mail/calendar/drive, GitHub, tailnet and relay hosts by name -- so a copy of
#        the primary's tokens cannot be dialed from here. A plain --live-network keeps its refusal.
#   bash tools/oss-instance.sh stop
#   bash tools/oss-instance.sh status
#   bash tools/oss-instance.sh logs [-f]
#   bash tools/oss-instance.sh reset          # asks first; deletes only ~/.memda-oss
#
# Egress fence: inside the egress fence the only route out is an HTTP CONNECT proxy on
# loopback, handed to this script as HTTPS_PROXY/HTTP_PROXY (both cases), NO_PROXY/no_proxy and
# NODE_USE_ENV_PROXY=1, plus the agent off-switches. Those are passed on to dev.sh through its
# `env -i`, but ONLY a loopback proxy value; anything else is refused (exit 2) before anything starts.
#
# Fixed ports: CTM 6456, Memda 6457, OAuth proxy 6458, native mTLS 6459, MCP gateway 6460
# (OSS_CTM_PORT=<base> moves the whole +0..+4 block; 5000-5004 and 3456-3460 are refused).
# Everything lives in ~/.memda-oss (OSS_DIR overrides): data/ (DBs), home/ (sandbox HOME),
# logs/, config.json (plugin list, passed as MEMDA_PLUGINS_CONFIG).
#
# Target revision: `start` refuses a STALE checkout — the trial/soak instance must not build from
# a tree that does not contain the locally-known upstream ref (a checkout behind its destination ref can
# still lack a security fix that landed upstream). It compares `git merge-base --is-ancestor @{u} HEAD`
# against the LAST FETCHED upstream and never fetches; the operator fast-forwards.
# Detached/unborn/upstream-less checkouts print a warning and
# continue. Where the security-parity checker is present, it runs bound to the
# DESTINATION ref and refuses on its exit 1. `--allow-stale-checkout` overrides both.
# Both rules bind the OSS DESTINATION layout (tools/oss-instance.sh): in this tools repository the same
# evidence is informational, so a diverged tools development checkout is never blocked here.
#
# Built on tools/dev.sh (--reuse/--refresh + --sandbox-home); this wrapper adds: fixed ports, a
# persistent non-/tmp data dir, a scrubbed environment (nothing inherited from a primary-spawned
# shell -- CTM_*, MEMDA_*, MEMDA_*, tokens -- can reach the instance), daemonization with a
# pidfile, and stop/status/logs/reset. It never connects to, signals or restarts the primary.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
ROOT="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel 2>/dev/null || (cd "$SCRIPT_DIR/.." && pwd -P))"

# The REAL home from the passwd database, never $HOME: this script may be run from inside an OSS
# session, whose HOME is the sandbox home.
REAL_USER="$(id -un)"
REAL_HOME="$(eval echo "~$REAL_USER")"
[[ -d "$REAL_HOME" ]] || { echo "[oss] cannot resolve the real home of $REAL_USER" >&2; exit 1; }

OSS_DIR="${OSS_DIR:-$REAL_HOME/.memda-oss}"
DATA_DIR="$OSS_DIR/data"
SANDBOX_HOME="$OSS_DIR/home"
LOG_DIR="$OSS_DIR/logs"
LOG_FILE="$LOG_DIR/oss-instance.log"
PID_FILE="$OSS_DIR/oss-instance.pid"
CONFIG_FILE="$OSS_DIR/config.json"
COPIED_MARKER="$OSS_DIR/.copied-from-primary"
PRIMARY_DATA_DIR="${OSS_PRIMARY_DATA_DIR:-$REAL_HOME/.memda/data}"

CTM_PORT="${OSS_CTM_PORT:-6456}"
INSTANCE_TAG="dev-oss-$CTM_PORT"

die() { echo "[oss] $*" >&2; exit 1; }

find_first() { local f; for f in "$@"; do [[ -e "$f" ]] && { echo "$f"; return 0; }; done; return 1; }
DEV_SH="$(find_first "$SCRIPT_DIR/dev.sh" "$ROOT/tools/dev.sh" "$ROOT/tools/dev.sh")" || die "cannot find dev.sh next to $0 or in $ROOT/{bin,tools}"
NODE_BIN="$(bash "$(dirname "$DEV_SH")/node-bin.sh")" || die "could not resolve the pinned Node (node-bin.sh)"

# --- layout ------------------------------------------------------------------------------------
# WHICH TREE this is. The export RENAMES this repository's bin directory (`tools/` here, `tools/` in the
# destination), so this uses the probe the repository already has (packages/shared/repo-root.js's binDirName():
# the candidate directory under $ROOT that carries the bin probe script) rather than inventing one.
#
# The two layouts are different things and the target-revision rules below bind only the destination:
#   * `tools`        an exported OSS DESTINATION checkout (tools/oss-instance.sh). This is the trial
#                    tree the rule is about, so ancestry and parity BLOCK here.
#   * `tools-layout` this TOOLS repository (tools/oss-instance.sh). The destination is a separate
#                    checkout: a diverged or behind tools development checkout is NOT evidence
#                    of a stale OSS destination, so nothing here blocks -- the ancestry evidence and
#                    the parity leg are informational and the local tools trial workflow is unchanged.
LAYOUT_BIN_DIR="$(find_first "$ROOT/tools/bounded.js" "$ROOT/tools/node-bin.sh" "$ROOT/tools/bounded.js" "$ROOT/tools/node-bin.sh" || true)"
case "$(basename "$(dirname "${LAYOUT_BIN_DIR:-$SCRIPT_DIR}")")" in
  tools) OSS_LAYOUT=destination ;;
  *)     OSS_LAYOUT=tools-layout ;;
esac
PLUGIN_CLI="$(find_first "$ROOT/packages/shared/plugin-host/cli.js" "$ROOT/packages/shared/plugin-host/cli.js" || true)"
# The checkout's private plugin dir, when present: OSS_INTERNAL_PLUGIN overrides it, so a plugin that
# lives elsewhere is still loaded. It is only ever used when the directory EXISTS -- a checkout that
# carries none starts with an empty plugin list, never with a path that is not there.
INTERNAL_PLUGIN="${OSS_INTERNAL_PLUGIN:-$ROOT/internal}"

# --- port policy -------------------------------------------------------------------------------
# The instance owns the WHOLE +0..+4 block (packages/installer/lib/service.js:27-40): +1 Memda, +2 OAuth
# proxy, +3 native mTLS, +4 MCP gateway. Every one of them is refused inside a primary's ranges, so
# a shadow can never bind a port the live install answers on.
[[ "$CTM_PORT" =~ ^[1-9][0-9]{0,4}$ ]] || die "OSS_CTM_PORT must be a canonical decimal port, got: $CTM_PORT"
(( CTM_PORT + 4 <= 65535 )) || die "OSS_CTM_PORT too large: $CTM_PORT (+4 must be a TCP port)"
PORTS=("$CTM_PORT" "$((CTM_PORT + 1))" "$((CTM_PORT + 2))" "$((CTM_PORT + 3))" "$((CTM_PORT + 4))")
for p in "${PORTS[@]}"; do
  if (( (p >= 5000 && p <= 5004) || (p >= 3456 && p <= 3460) )); then
    die "refusing port $p: 5000-5004 and 3456-3460 belong to a primary CTM/Memda"
  fi
done

# --- MCP gateway pins --------------------------------------------------------------------------
# The shadow runs its OWN MCP gateway on port+4 and reads its own config, never the primary's (a
# gateway that bound the primary's port or read ~/.memda/mcp-gateway.json would act on the primary's
# live install). The names are the installer's own (packages/installer/lib/service.js:34-40, read back by
# packages/agent/lib/mcp-gateway-env.js), in BOTH brand spellings: the source tree's prefix and the one the
# export renames it to. They are built from a prefix table rather than written out, because a
# name may be spelled only ONCE across this tree (tests/env-name-collisions.test.js: the export maps
# both brand prefixes onto the destination's single prefix, so two literals would collapse into the
# same dead name there).
GATEWAY_PORT=$((CTM_PORT + 4))
GATEWAY_CONFIG="$DATA_DIR/mcp-gateway.json"
GATEWAY_TOKEN_FILE="$DATA_DIR/live-data/mcp-gateway-admin-$GATEWAY_PORT.token"
GATEWAY_PREFIXES=("MEMDA_" "MEMDA_")
GATEWAY_ROLES=("MCP_GATEWAY_PORT" "MCP_GATEWAY_CONFIG" "MCP_GATEWAY_ADMIN_TOKEN_FILE")
GATEWAY_ENV_EXTRA=()

# read_env NAME: the caller's value for an environment variable named at runtime. `eval` because
# ${!name} is bash 4+ and macOS still ships bash 3.2; NAME is only ever built from the fixed tables
# above, never from caller input.
read_env() { eval "printf '%s' \"\${$1:-}\""; }

# resolve_gateway_pins fills GATEWAY_ENV_EXTRA with NAME=value for every pin in both spellings: the
# caller's own value when it set one, the shadow's own pin otherwise. A caller value outside the
# shadow's own bounds is REFUSED rather than silently replaced, and with no caller value at all the
# defaults reach the instance -- so a shadow can never inherit or fall back to the primary's gateway
# port or config file.
resolve_gateway_pins() {
  local role prefix name given default
  for role in "${GATEWAY_ROLES[@]}"; do
    case "$role" in
      MCP_GATEWAY_PORT) default="$GATEWAY_PORT" ;;
      MCP_GATEWAY_CONFIG) default="$GATEWAY_CONFIG" ;;
      *) default="$GATEWAY_TOKEN_FILE" ;;
    esac
    for prefix in "${GATEWAY_PREFIXES[@]}"; do
      name="$prefix$role"
      given="$(read_env "$name")"
      if [[ -n "$given" ]]; then
        if [[ "$role" == "MCP_GATEWAY_PORT" ]]; then
          [[ "$given" =~ ^[0-9]+$ ]] || die "$name must be a TCP port number, got: $given"
          (( given == GATEWAY_PORT )) || die "refusing $name=$given: a shadow runs its OWN MCP gateway on the instance port +4 (:$GATEWAY_PORT)"
        else
          case "$given" in
            "$OSS_DIR"/*) ;;
            *) die "refusing $name=$given: the shadow's gateway config/token file must stay under OSS_DIR ($OSS_DIR)" ;;
          esac
        fi
      else
        given="$default"
      fi
      GATEWAY_ENV_EXTRA+=("$name=$given")
    done
  done
}
# Run at load: a caller pin outside the shadow's own block refuses every verb before anything is
# created or started.
resolve_gateway_pins

# --- egress fence pass-through (`start`) --------------------------------------------------------
# Inside the egress fence the instance runs in a network namespace whose ONLY exit is
# an HTTP CONNECT proxy on loopback: buildInnerEnv (the egress fence's inner-env builder) exports
# HTTPS_PROXY/HTTP_PROXY/https_proxy/http_proxy=http://127.0.0.1:<port>, NO_PROXY/no_proxy=
# 127.0.0.1,localhost,::1, NODE_USE_ENV_PROXY=1 and the agent off-switches. `env -i` below rebuilds
# dev.sh's WHOLE environment, so unless they are handed over here every one of them is dropped and
# CTM, its model-proxy child and the agent CLIs cannot reach any upstream inside the fence.
#
# Only a LOOPBACK proxy may be passed on -- a value that is not exactly
# `http://127.0.0.1:<port>` or `http://localhost:<port>` (port 1-65535) is REFUSED with exit 2:
# silently passing a remote proxy (or one carrying credentials) would send the instance's traffic
# through a caller-chosen host, and silently dropping it would leave a fenced instance with no exit
# at all. NO_PROXY/no_proxy and NODE_USE_ENV_PROXY=1 ride along only with a proxy that IS passed;
# with no proxy there is nothing to route through, so they are dropped. The off-switches can only
# turn traffic OFF, so they ride along on their own, and only at the value 1 (the same shape as the
# CTM off-switches below).
FENCE_PROXY_VARS=(HTTPS_PROXY HTTP_PROXY https_proxy http_proxy)
FENCE_NO_PROXY_VARS=(NO_PROXY no_proxy)
FENCE_OFF_SWITCHES=(
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC DISABLE_AUTOUPDATER DISABLE_TELEMETRY
  DISABLE_ERROR_REPORTING DO_NOT_TRACK OPENCODE_DISABLE_TELEMETRY
)
FENCE_ENV_EXTRA=()

# A refusal here is exit 2 (not `die`, which is 1): the caller handed this script a proxy it must not
# bind the instance to, and the caller's own shell env is the thing to fix.
refuse_env() { echo "[oss] $*" >&2; exit 2; }

# is_loopback_proxy VALUE: true only for exactly `http://127.0.0.1:<port>` or
# `http://localhost:<port>`, port 1-65535 as a canonical decimal (no leading zero, no scheme other
# than http, no credentials, no path). `https://` is refused: the fence's exit is a plain HTTP
# CONNECT proxy on loopback, and a caller's https_proxy would be dialed as if it were one.
is_loopback_proxy() {
  [[ "$1" =~ ^http://(127\.0\.0\.1|localhost):([1-9][0-9]{0,4})$ ]] || return 1
  (( BASH_REMATCH[2] >= 1 && BASH_REMATCH[2] <= 65535 ))
}

# resolve_fence_env fills FENCE_ENV_EXTRA with the caller's fence environment, bounds-checked. Called
# from cmd_start only (a read-only verb never reflects a caller's shell into anything), and BEFORE
# anything is created, so a refused proxy starts nothing -- the same contract as the allowlist.
resolve_fence_env() {
  FENCE_ENV_EXTRA=()
  local name value proxy_passed=0
  for name in "${FENCE_PROXY_VARS[@]}"; do
    value="$(read_env "$name")"
    [[ -n "$value" ]] || continue
    is_loopback_proxy "$value" \
      || refuse_env "refusing $name (value not shown): only a loopback HTTP proxy (http://127.0.0.1:<port> or http://localhost:<port>, port 1-65535) may be passed to the instance -- a remote proxy or credentials in the URL are refused"
    FENCE_ENV_EXTRA+=("$name=$value")
    proxy_passed=1
  done
  if (( proxy_passed )); then
    for name in "${FENCE_NO_PROXY_VARS[@]}"; do
      value="$(read_env "$name")"
      [[ -n "$value" ]] || continue
      [[ "$value" =~ ^[A-Za-z0-9.,:*-]+$ ]] \
        || refuse_env "refusing $name (value not shown): a passed NO_PROXY may hold only [A-Za-z0-9.,:*-]"
      FENCE_ENV_EXTRA+=("$name=$value")
    done
    [[ "$(read_env NODE_USE_ENV_PROXY)" == "1" ]] && FENCE_ENV_EXTRA+=("NODE_USE_ENV_PROXY=1")
  fi
  for name in "${FENCE_OFF_SWITCHES[@]}"; do
    [[ "$(read_env "$name")" == "1" ]] && FENCE_ENV_EXTRA+=("$name=1")
  done
  return 0
}

# --- narrow outbound allowlist (`start --network-allowlist-file`) -------------------------------
# A shadow on a migrated copy of a real home must not dial the primary's accounts, so live egress is
# available only through a CALLER-OWNED list of exact provider hosts. Everything on the deny list
# below is refused by name (the entry itself and every name under it), which is what makes the list
# safe on copied data; a plain --live-network (dev.sh's own list, which carries slack.com) keeps its
# refusal there.
#
# The list reaches dev.sh as CTM_DEV_NETWORK_ALLOWLIST, which dev.sh uses verbatim AND skips its own
# plugin dev-host append for (tools/dev.sh:~723-728) -- so the effective allowlist is exactly this
# file. Nothing here writes CTM_NETWORK_ALLOWLIST: dev.sh derives it.
#
# The relay tenant domain is the product's own and is owned by ONE constant,
# packages/shared/product-identity.js RELAY_BASE_DOMAIN, which the oss export renames in step with this tree.
# It is READ at runtime rather than spelled here, so this script carries no brand literal the export
# would have to keep in step (tests/env-name-collisions.test.js and renameText).

# The product's relay base domain. Read once per run that passes --network-allowlist-file; a run that
# never passes the option never pays for the read.
relay_domain() {
  local value=""
  value="$("$NODE_BIN" -e 'process.stdout.write(String(require(process.argv[1]).RELAY_BASE_DOMAIN || ""))' \
    "$ROOT/packages/shared/product-identity.js" 2>/dev/null)" || value=""
  [[ -n "$value" ]] || die "cannot read RELAY_BASE_DOMAIN from $ROOT/packages/shared/product-identity.js (needed to refuse the product's relay hosts)"
  printf '%s' "$value"
}

# The refused families, one `suffix|rule` per line: the suffix itself AND every name under it
# (`.suffix`) is refused, so one row covers a whole family (`slack.com` covers `mcp.slack.com`).
# Google's mail/calendar/drive hosts are refused EXACTLY, never as the bare `googleapis.com` suffix:
# a model host (generativelanguage.googleapis.com) lives under that suffix and must stay allowed. The
# product's own relay tenant sits under the domain this file's RELAY_BASE_DOMAIN read returned.
deny_rows() {
  printf '%s\n' \
    'slack.com|slack.com family' \
    'slack-edge.com|slack-edge.com family' \
    'gmail.googleapis.com|gmail.googleapis.com (Google mail API)' \
    'mail.google.com|mail.google.com (Google mail)' \
    'calendar.google.com|calendar.google.com (Google calendar)' \
    'drive.google.com|drive.google.com (Google drive)' \
    'docs.google.com|docs.google.com (Google docs)' \
    'www.googleapis.com|www.googleapis.com (Google APIs)' \
    'accounts.google.com|accounts.google.com (Google accounts)' \
    'oauth2.googleapis.com|oauth2.googleapis.com (Google OAuth)' \
    'github.com|github.com' \
    'api.github.com|api.github.com' \
    'githubusercontent.com|githubusercontent.com' \
    'ghcr.io|ghcr.io (GitHub container registry)' \
    'ts.net|ts.net (tailnet)' \
    'tailscale.com|tailscale.com family' \
    'tailscale.io|tailscale.io family' \
    "$1|$1 (the product's relay domain)"
}

# The deny table, loaded ONCE per run (bash 3.2 has no associative arrays, so the rule rides in a
# parallel array). Loading it once is what keeps the relay constant read -- a node spawn -- to one.
DENY_SUFFIXES=()
DENY_RULES=()
load_deny_rows() {
  if (( ${#DENY_SUFFIXES[@]} > 0 )); then return 0; fi
  local suffix rule
  while IFS='|' read -r suffix rule; do
    [[ -n "$suffix" ]] || continue
    DENY_SUFFIXES+=("$suffix")
    DENY_RULES+=("$rule")
  done < <(deny_rows "$(relay_domain)")
}

# ONE entry, refused or not. Only the offending entry is ever printed -- never the file, never the
# entries around it. Refusal is a `die`: nothing is created and dev.sh is never reached.
validate_allowlist_entry() {
  local entry="$1" i suffix
  case "$entry" in
    *'*'*) die "network allowlist: refusing '$entry': no wildcard -- name every exact host" ;;
    */*) die "network allowlist: refusing '$entry': no URL, scheme or path -- one exact host name per line" ;;
    *:*) die "network allowlist: refusing '$entry': no scheme, no port and no IPv6 literal -- one exact host name per line" ;;
    .*|*.) die "network allowlist: refusing '$entry': no leading or trailing dot" ;;
  esac
  [[ "$entry" != *[[:space:]]* ]] || die "network allowlist: refusing '$entry': whitespace inside a host name"
  if [[ "$entry" =~ ^[0-9]+(\.[0-9]+){3}$ ]]; then
    die "network allowlist: refusing '$entry': IP literals are not allowed -- name a host"
  fi
  [[ "$entry" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] \
    || die "network allowlist: refusing '$entry': not an exact lowercase DNS host name with at least one dot (a-z, 0-9, '-' between labels)"
  for (( i = 0; i < ${#DENY_SUFFIXES[@]}; i++ )); do
    suffix="${DENY_SUFFIXES[$i]}"
    [[ "$entry" == "$suffix" || "$entry" == *".$suffix" ]] \
      && die "network allowlist: refusing '$entry': denied: ${DENY_RULES[$i]}"
    # The guard admits every subdomain of a listed entry (suffix match), so an entry that is a
    # PARENT of a denied host (googleapis.com, google.com) would let that host through: refuse it.
    [[ "$suffix" == *".$entry" ]] \
      && die "network allowlist: refusing '$entry': denied: it would admit $suffix (${DENY_RULES[$i]})"
  done
  return 0
}

# The file: a regular, caller-owned, 0600 file of exact host names. Fills NETWORK_ALLOWLIST_CSV with
# the entries joined by commas (dev.sh's CTM_DEV_NETWORK_ALLOWLIST grammar).
validate_allowlist_file() {
  local file="$1" mode owner line entry
  [[ -e "$file" ]] || die "--network-allowlist-file: no such file: $file"
  [[ -f "$file" && ! -L "$file" ]] || die "--network-allowlist-file: $file must be a regular file"
  [[ -r "$file" ]] || die "--network-allowlist-file: $file is not readable"
  # GNU first: GNU `stat -f` means filesystem status and would print filesystem info, so `stat -f
  # '%u' FILE` must never win; BSD/macOS `stat -c` fails with nothing on stdout.
  owner="$(stat -c '%u' "$file" 2>/dev/null)" || owner="$(stat -f '%u' "$file" 2>/dev/null)" || owner=''
  [[ "$owner" == "$(id -u)" ]] || die "--network-allowlist-file: $file must be owned by the caller (uid $(id -u)), got uid ${owner:-unknown}"
  mode="$(stat -c '%a' "$file" 2>/dev/null)" || mode="$(stat -f '%Lp' "$file" 2>/dev/null)" || mode=''
  [[ "$mode" == "600" ]] || die "--network-allowlist-file: $file must have mode 0600 (owner read/write, no group or other bits), got ${mode:-unknown}"

  load_deny_rows
  local -a entries=()
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%%#*}"
    # Trim leading/trailing whitespace (bash 3.2-safe: no ${var//} on a pattern class).
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"
    [[ -z "$line" ]] && continue
    entry="$line"
    validate_allowlist_entry "$entry"
    entries+=("$entry")
  done < "$file"
  (( ${#entries[@]} > 0 )) || die "--network-allowlist-file: $file lists no hosts"
  NETWORK_ALLOWLIST_CSV="$(IFS=,; printf '%s' "${entries[*]}")"
}

# --- target-revision verification (`start`) -----------------------------------------------------
# A trial/soak instance must not build from a STALE checkout. A checkout behind its destination
# ref can lack a security fix that already landed; the rule is that no trial/soak
# instance builds from it, and this makes the gap mechanical instead of remembered.
#
# `start` runs it BEFORE anything is created or started, and refuses with exit 2 -- the caller's
# checkout is the thing to fix, the same class as the fence and allowlist refusals above, and nothing
# is created. The question is `git merge-base --is-ancestor @{u} HEAD`: does HEAD contain the
# locally-known upstream ref? It compares against the LAST FETCHED upstream and NEVER fetches, moves a
# ref or writes to any checkout; the operator fast-forwards, and the message says how.
#
# A detached, unborn or upstream-less HEAD cannot be verified at all: a warning line names that and the
# run continues, so a plain dev checkout is never broken by this.
#
# The security-parity leg REUSES the existing checker (never a second
# implementation) bound to the DESTINATION ref, which is the lesson: with `--ref` set to the
# tree's own sha the checker answers a different question and reads 0 for a tree that is missing
# fixes. Its exit 1 refuses; exit 2 (unmeasured) warns only. The checker is not shipped in the export,
# so an exported destination tree carries no checker and this leg is simply skipped there.
#
# --allow-stale-checkout is the explicit override: the same evidence is printed as a warning and the
# run proceeds.
#
# LAYOUT (see the layout block above): the refusal for a diverged/behind checkout binds the OSS
# DESTINATION layout, which is the tree the rule is about. In this tools repository the check is
# INFORMATIONAL -- a tools checkout that has diverged from its own upstream says nothing about the OSS
# destination the instance is built from (that destination lives in its own checkout), so the local
# tools trial workflow is unchanged. The parity leg is likewise
# informational there: this script has no "qualification evidence" mode to make it blocking for, so a
# tools-layout start is never refused by it (one warning line, not the whole row dump).
ALLOW_STALE_CHECKOUT=0

# The security-parity checker, when this checkout carries it (source layout). A destination tree
# carries none.
# SCRIPT_DIR is this script's own directory (see the layout block above), so this single spelling is
# correct in both layouts: `tools/` here, `tools/` in the destination. No `$ROOT/tools/...` fallback is
# needed -- and one would be dead code, since the checker is not shipped in the export.
parity_checker() {
  local candidate="$SCRIPT_DIR/audit/security-parity.js"
  [[ -f "$candidate" ]] || return 1
  echo "$candidate"
}

warn_target_unverified() {
  echo "[oss] target revision NOT VERIFIED: $1; starting anyway" >&2
}

# run_security_parity REF: the checker bound to the DESTINATION ref. Only its exit 1 refuses (the
# brief's contract); exit 2 and every other code warn, naming the code, so a checker that cannot
# measure never blocks a start.
run_security_parity() {
  local ref="$1" checker out rc rows
  checker="$(parity_checker)" || { echo "[oss] security parity: checker not present in this layout; skipped"; return 0; }
  rc=0
  out="$("$NODE_BIN" "$checker" --tree "$ROOT" --repo "$ROOT" --ref "$ref" 2>&1)" || rc=$?
  if (( rc == 0 )); then
    echo "[oss] security parity: the checkout carries every expected marker at $ref"
    return 0
  fi
  if (( rc != 1 )); then
    printf '%s\n' "$out" >&2
    warn_target_unverified "security parity could not be measured at $ref (exit $rc)"
    return 0
  fi
  if [[ "$OSS_LAYOUT" != destination ]]; then
    # Tools layout: informational (see the layout block). One line, not the whole row dump.
    rows="$(printf '%s\n' "$out" | grep -c '^MISSING ' 2>/dev/null || true)"
    [[ -n "$rows" ]] || rows=0
    warn_target_unverified "security parity: this tools checkout is missing $rows marker row(s) at $ref (informational: the OSS destination is a separate checkout)"
    return 0
  fi
  printf '%s\n' "$out" >&2
  if (( ALLOW_STALE_CHECKOUT )); then
    echo "[oss] --allow-stale-checkout: proceeding despite the missing marker row(s) at $ref (evidence above)" >&2
    return 0
  fi
  echo "[oss] refusing to start: the checkout is missing security markers the destination ref $ref carries (rows above)" >&2
  echo "[oss]   Fast-forward it to $ref, then start again, or pass --allow-stale-checkout." >&2
  exit 2
}

# Refuses (exit 2, nothing started) when HEAD does not contain the locally-known upstream ref. Safe on
# any directory: a tree that is not the top of a git checkout, an unborn HEAD, a detached HEAD and a
# branch with no upstream all warn and continue.
verify_target_revision() {
  local top root_phys top_phys head_sha upstream_ref upstream_sha behind
  top="$(git -C "$ROOT" rev-parse --show-toplevel 2>/dev/null || true)"
  if [[ -z "$top" ]]; then
    warn_target_unverified "$ROOT is not a git checkout"
    return 0
  fi
  # `git -C <dir>` walks UP: only a directory that IS the top of its checkout names this tree's
  # revision. Compared PHYSICALLY, so a symlinked ancestor (macOS /tmp -> /private/tmp) is not a
  # false mismatch.
  root_phys="$(cd "$ROOT" 2>/dev/null && pwd -P)" || root_phys="$ROOT"
  top_phys="$(cd "$top" 2>/dev/null && pwd -P)" || top_phys="$top"
  if [[ "$root_phys" != "$top_phys" ]]; then
    warn_target_unverified "$ROOT is not the top of its git checkout ($top)"
    return 0
  fi
  head_sha="$(git -C "$ROOT" rev-parse --verify HEAD 2>/dev/null || true)"
  if [[ -z "$head_sha" ]]; then
    warn_target_unverified "HEAD is unborn in $ROOT"
    return 0
  fi
  upstream_ref="$(git -C "$ROOT" rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null || true)"
  if [[ -z "$upstream_ref" ]]; then
    warn_target_unverified "HEAD ($head_sha) is detached or its branch has no upstream ref"
    return 0
  fi
  upstream_sha="$(git -C "$ROOT" rev-parse --verify "${upstream_ref}^{commit}" 2>/dev/null || true)"
  if [[ -z "$upstream_sha" ]]; then
    warn_target_unverified "the upstream ref $upstream_ref does not resolve locally in $ROOT"
    return 0
  fi
  if git -C "$ROOT" merge-base --is-ancestor "$upstream_ref" HEAD 2>/dev/null; then
    echo "[oss] target revision: HEAD $head_sha contains $upstream_ref ($upstream_sha); checkout is not stale"
    run_security_parity "$upstream_ref"
    return 0
  fi
  behind="$(git -C "$ROOT" rev-list --count "HEAD..$upstream_ref" 2>/dev/null || echo '?')"
  if [[ "$OSS_LAYOUT" != destination ]]; then
    # Tools layout (tools/oss-instance.sh): informational only. A tools development checkout that has
    # diverged from or fallen behind its own upstream is not evidence of a stale OSS destination -- the
    # destination is a separate checkout -- so the local tools trial workflow is unchanged.
    echo "[oss] target revision: HEAD $head_sha is $behind commit(s) behind $upstream_ref ($upstream_sha) -- informational in a tools checkout; a diverged tools tree is not a stale OSS destination"
    run_security_parity "$upstream_ref"
    return 0
  fi
  {
    echo "[oss] refusing to start: the target checkout does not contain its upstream ref -- a stale or divergent checkout is not a trial/soak target"
    echo "[oss]   checkout:       $ROOT"
    echo "[oss]   HEAD:           $head_sha"
    echo "[oss]   upstream ref:   $upstream_ref ($upstream_sha)"
    echo "[oss]   commits behind: $behind"
    echo "[oss]   Fast-forward it to its upstream (git -C \"$ROOT\" merge --ff-only $upstream_ref), then start again."
    echo "[oss]   Compared against the LAST FETCHED upstream; this script never fetches."
    echo "[oss]   To start anyway, pass --allow-stale-checkout."
  } >&2
  if (( ALLOW_STALE_CHECKOUT )); then
    echo "[oss] --allow-stale-checkout: proceeding despite the stale checkout above" >&2
  else
    exit 2
  fi
  run_security_parity "$upstream_ref"
  return 0
}

listeners_on() { lsof -nP -tiTCP:"$1" -sTCP:LISTEN 2>/dev/null || true; }


# PID of the dev.sh launcher we started, if it is still that launcher.
launcher_pid() {
  local pid
  [[ -f "$PID_FILE" ]] || return 1
  pid="$(sed -n 's/^pid=//p' "$PID_FILE" | head -n 1)"
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  ps -o command= -p "$pid" 2>/dev/null | grep -q "dev.sh" || return 1
  echo "$pid"
}

http_code() { curl -s -o /dev/null -m 3 -w '%{http_code}' "$1" 2>/dev/null || true; }

print_urls() {
  echo "  CTM dashboard: http://127.0.0.1:$CTM_PORT"
  echo "  Memda:        http://127.0.0.1:$((CTM_PORT + 1))"
  echo "  OAuth proxy:   127.0.0.1:$((CTM_PORT + 2))   native mTLS: 127.0.0.1:$((CTM_PORT + 3))"
  echo "  MCP gateway:   127.0.0.1:$GATEWAY_PORT   config: $GATEWAY_CONFIG"
  echo "  Data:          $DATA_DIR"
  echo "  Sandbox HOME:  $SANDBOX_HOME"
  echo "  Plugins:       $CONFIG_FILE"
  echo "  Log:           $LOG_FILE"
}

# --- sandbox home ------------------------------------------------------------------------------
# dev.sh --sandbox-home links ~/Library/Keychains (so the existing claude.ai login answers) and
# writes .claude/settings.json + .claude.json trust for this repo. Here we only add what an OSS
# coding session needs on top, each as a COPY or a read-only use:
#   - .gitconfig: copied once (git identity for commits); never linked, so `git config --global`
#     inside an OSS session cannot rewrite the real one.
#   - OSS_SANDBOX_LINK_DIRS: an optional space-separated list of directory names under the real
#     home to symlink in (for a plugin that only READS its config dir); empty by default, and an
#     entry that is not a plain directory name under the real home is REFUSED.
# --routed-only (ROUTED_ONLY=1): neither of the two -- nothing from the real home is copied or linked
# in, and a non-empty OSS_SANDBOX_LINK_DIRS is refused rather than silently ignored.
ROUTED_ONLY=0
prepare_sandbox_home() {
  mkdir -p "$SANDBOX_HOME"
  chmod 700 "$OSS_DIR" "$SANDBOX_HOME" 2>/dev/null || true
  if [[ "$ROUTED_ONLY" == "1" ]]; then
    local requested_links="${OSS_SANDBOX_LINK_DIRS:-}"
    [[ -z "${requested_links//[[:space:]]/}" ]] || die "--routed-only refuses OSS_SANDBOX_LINK_DIRS: a routed-only home links nothing from the real home"
    return 0
  fi
  if [[ -f "$REAL_HOME/.gitconfig" && ! -e "$SANDBOX_HOME/.gitconfig" ]]; then
    cp "$REAL_HOME/.gitconfig" "$SANDBOX_HOME/.gitconfig"
  fi
  # `read -a` splits on whitespace WITHOUT pathname expansion, so an entry like `*` is refused below
  # instead of being expanded against the launcher's cwd.
  local link_dir link_dirs=()
  read -r -a link_dirs <<< "${OSS_SANDBOX_LINK_DIRS:-}"
  for link_dir in ${link_dirs[@]+"${link_dirs[@]}"}; do
    case "$link_dir" in
      ""|*/*|.|..|*[*?[]*) die "OSS_SANDBOX_LINK_DIRS: refusing '$link_dir': every entry must be a plain directory name under the real home (no '/', no glob characters, not '.' or '..')" ;;
    esac
    if [[ -d "$REAL_HOME/$link_dir" && ! -e "$SANDBOX_HOME/$link_dir" ]]; then
      ln -s "$REAL_HOME/$link_dir" "$SANDBOX_HOME/$link_dir"
    fi
  done
}

# The plugin config is created once for the checkout the instance is started from: it names the
# checkout's private plugin dir, when that directory is there, and NO plugin when it is not (an
# exported or public tree carries none, so its config is an empty list -- never a path to a missing
# dir). While the file is still exactly what this script generated it follows the checkout it is
# started from (so starting from a lane worktree loads THAT tree's plugin dir); once hand-edited it
# is never touched again.
ensure_plugin_config() {
  local autogen="$OSS_DIR/.config-autogen"
  local plugin_dir="$INTERNAL_PLUGIN"
  [[ -d "$plugin_dir" ]] || plugin_dir=""
  if [[ -f "$CONFIG_FILE" && -f "$autogen" ]] \
    && cmp -s "$CONFIG_FILE" "$autogen" \
    && ! grep -qF "\"$plugin_dir\"" "$CONFIG_FILE"; then
    rm -f "$CONFIG_FILE"
  fi
  if [[ ! -f "$CONFIG_FILE" ]]; then
    "$NODE_BIN" -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({ plugins: process.argv.slice(2) }, null, 2) + "\n")' \
      "$CONFIG_FILE" ${plugin_dir:+"$plugin_dir"}
    cp "$CONFIG_FILE" "$autogen"
    echo "[oss] wrote $CONFIG_FILE (plugins: ${plugin_dir:-none})"
  fi
}

# --- the box's OWN memory MCP entry ---------------
# A session created from a hub on this box takes its MCP servers from THIS box's own config root.
# CTM's core profile reads `<home>/.claude.json`
# (packages/ctm/lib/lifecycle-wake-experiment.js resolveCoreClaudeMcpServers) and SKIPS a name
# that is absent -- so a sandbox home that never received `mcpServers["memda"]` serves every session
# a `--mcp-config` carrying only the box-minted `ctm-chrome` mount, and the box cannot remember
# anything.
#
# The sandbox instance therefore materializes that entry ITSELF, into its OWN sandbox HOME, reusing
# the product's existing writer (packages/agent/lib/mcp-integration.js ensureMcpIntegrations -- no second
# writer). The stdio bridge it writes is self-relative: it names no host and no port.
#
# TWO writes, both through the product's own writers, both guarded:
#   * the client config (`<sandbox home>/.claude.json`) -- ensureMcpIntegrations;
#   * the endpoint file (`<box code root>/.mcp-endpoint.json`) -- writeMcpEndpoint
#     in packages/agent/lib/mcp-endpoint-file.js, the same writer the boot-time auto-config run reaches at
#     packages/agent/lib/mcp-ownership.js:164 and that the MEMDA_MCP_AUTO_CONFIG=0 pin skips. The entry's
#     bridge is self-relative and names no port, so the bridge resolves its port at spawn --
#     MEMDA_PORT env, then CTM_PORT+1, then this file (resolveMcpPorts). A client that starts the
#     bridge with NEITHER env var would otherwise fall back to 3457, a DIFFERENT instance's Memda --
#     the cross-instance reach that is forbidden. Recording this host's own port here
#     makes the resolution depend on the host, not on an inherited environment.
#
# Guards keep each write honest, because "we passed --sandbox-home to dev.sh" is NOT by itself proof
# of where a writer's HOME lands: dev.sh is handed `HOME=$REAL_HOME` here on purpose (it needs the
# real home to link the keychain) and only exports the sandbox home later.
#   1. bash  -- the client-config write target must physically resolve to `<OSS_DIR>/home` and must
#      not be the real home; the endpoint write target must physically resolve inside THIS box's code
#      root (`$ROOT`). Anything else refuses, logged and non-fatal (the instance still boots).
#   2. node  -- each writer's own target is re-checked against the location declared here
#      (realpath, path.resolve as the fallback for a target that does not exist yet) before a single
#      file is touched.
# The switch is the documented opt-out (ON in source, never enabled via plist/.env):
# MEMDA_MCP_AUTO_CONFIG=0 skips both writes.
mcp_write_home() {
  local oss_resolved sandbox_resolved real_resolved
  oss_resolved="$(cd "$OSS_DIR" 2>/dev/null && pwd -P)" || {
    echo "[oss] memory MCP entry: refusing to write -- '$OSS_DIR' is not a directory" >&2; return 1; }
  sandbox_resolved="$(cd "$SANDBOX_HOME" 2>/dev/null && pwd -P)" || {
    echo "[oss] memory MCP entry: refusing to write -- the sandbox home '$SANDBOX_HOME' is not a directory" >&2; return 1; }
  real_resolved="$(cd "$REAL_HOME" 2>/dev/null && pwd -P)" || real_resolved=""
  if [[ "$sandbox_resolved" != "$oss_resolved/home" || "$sandbox_resolved" == "$real_resolved" ]]; then
    echo "[oss] memory MCP entry: refusing to write -- '$sandbox_resolved' is not the sandbox home '$oss_resolved/home'" >&2
    return 1
  fi
  printf '%s' "$sandbox_resolved"
}

# The box's own code root: the endpoint file the stdio bridge reads lives beside the memda
# package inside this box's checkout. Guarded the same way as mcp_write_home -- the package must
# physically resolve inside `$ROOT`, both resolved with cd/pwd -P so a symlinked ancestor (macOS
# /tmp -> /private/tmp) is not a false refusal. Refusal is logged and non-fatal: the caller passes an
# empty code root down, so the endpoint write is skipped while the box still boots with its memory
# entry. This is what keeps the write off a hub's or another instance's tree.
mcp_write_code_root() {
  local pkg_resolved root_resolved
  pkg_resolved="$(cd "$1" 2>/dev/null && pwd -P)" || {
    echo "[oss] memory MCP endpoint: refusing to write -- '$1' is not a directory" >&2; return 1; }
  root_resolved="$(cd "$ROOT" 2>/dev/null && pwd -P)" || {
    echo "[oss] memory MCP endpoint: refusing to write -- cannot resolve this box's code root '$ROOT'" >&2; return 1; }
  case "$pkg_resolved/" in
    "$root_resolved"/*) printf '%s' "$root_resolved" ;;
    *) echo "[oss] memory MCP endpoint: refusing to write -- '$pkg_resolved' is outside this box's code root '$root_resolved'" >&2; return 1 ;;
  esac
}

write_sandbox_mcp_entry() {
  if [[ "$(read_env MEMDA_MCP_AUTO_CONFIG)" == "0" ]]; then
    echo "[oss] memory MCP entry: skipped (MEMDA_MCP_AUTO_CONFIG=0)"
    return 0
  fi
  local home_dir memda_pkg memda_port code_root
  home_dir="$(mcp_write_home)" || return 0
  # One candidate: the export rewrites the tools-side package path to the destination's own; a
  # destination-only spelling ships a path that resolves nowhere (the export's script-path check refuses it).
  memda_pkg="$(find_first "$ROOT/packages/agent" || true)"
  if [[ -z "$memda_pkg" || ! -f "$memda_pkg/lib/mcp-integration.js" ]]; then
    echo "[oss] memory MCP entry: skipped -- no memda package beside the checkout ($ROOT)" >&2
    return 0
  fi
  # Empty on refusal (logged by mcp_write_code_root): the node layer then skips only the endpoint
  # write, leaving the memory entry above it unaffected.
  code_root="$(mcp_write_code_root "$memda_pkg")" || code_root=""
  memda_port="$((CTM_PORT + 1))"
  env -i "HOME=$home_dir" "PATH=${PATH:-/usr/bin:/bin}" "TMPDIR=${TMPDIR:-/tmp/}" \
    "MEMDA_MCP_AUTO_CONFIG=1" "CTM_PORT=$CTM_PORT" "MEMDA_PORT=$memda_port" \
    "$NODE_BIN" -e '
      const fs = require("node:fs");
      const path = require("node:path");
      const [pkgDir, homeDir, sandboxHome, port, ctmPort, codeRoot] = process.argv.slice(1);
      // GUARD: the write path itself asserts the target is the sandbox home. A mismatch is
      // logged and exits 0 (non-fatal) instead of writing into any other HOME. Compared PHYSICALLY
      // (realpath, path.resolve as the fallback for a target that does not exist yet) because the
      // bash layer above already resolved symlinks: a comparison that did not would FALSE-REFUSE
      // whenever the path carries a symlinked ancestor (macOS /tmp -> /private/tmp, a symlinked
      // home), i.e. it would silently leave this box without its own memory entry.
      const real = (p) => {
        try { return fs.realpathSync.native(path.resolve(p)); } catch { /* expected: the target does not exist yet -- compare the literal path instead */ return path.resolve(p); }
      };
      if (real(homeDir) !== real(sandboxHome)) {
        console.warn("[oss] memory MCP entry: refusing to write -- " + homeDir + " is not the sandbox home " + sandboxHome);
        process.exit(0);
      }
      // Record the port of THIS box in the code root of THIS box, through the product writer
      // (the same writeMcpEndpoint the boot-time auto-config run reaches in mcp-ownership.js:164,
      // which the MEMDA_MCP_AUTO_CONFIG=0 pin skips), so the bridge the entry above registers
      // resolves to this box own Memda even with no MEMDA_PORT/CTM_PORT in its environment.
      // Guarded the same way as the home write: the target must resolve inside the box code root
      // (the bash layer already resolved it; this re-checks). Written before the registration, so a
      // client that spawns the bridge right after never sees a missing file. Non-fatal throughout.
      if (codeRoot) {
        try {
          const mcpEndpoint = require(path.join(pkgDir, "lib", "mcp-endpoint-file.js"));
          const endpointDir = real(path.dirname(mcpEndpoint.ENDPOINT_FILE));
          const rootReal = real(codeRoot);
          if (endpointDir !== rootReal && !endpointDir.startsWith(rootReal + path.sep)) {
            console.warn("[oss] memory MCP endpoint: refusing to write -- " + endpointDir + " is outside the box code root " + rootReal);
          } else {
            mcpEndpoint.writeMcpEndpoint({ memdaPort: Number(port), ctmPort: Number(ctmPort) });
            console.log("[oss] memory MCP endpoint: wrote " + mcpEndpoint.ENDPOINT_FILE + " (memdaPort " + port + ")");
          }
        } catch (error) {
          console.warn("[oss] memory MCP endpoint: write failed (non-fatal): " + ((error && error.message) || error));
        }
      }
      const { ensureMcpIntegrations } = require(path.join(pkgDir, "lib", "mcp-integration.js"));
      ensureMcpIntegrations(Number(port), { homeDir: real(homeDir) })
        .then((rows) => {
          const changed = rows.filter((row) => row.kind === "mcp_config" && (row.action === "added" || row.action === "updated")).length;
          const detected = rows.some((row) => row.kind === "mcp_config" && row.action !== "not_installed");
          if (!detected) {
            // In spirit: a silent no-op is exactly the state that starved the box before, so it
            // says so out loud (the sandbox home has no client config the writer could target).
            console.warn("[oss] memory MCP entry: no client config detected in " + real(homeDir) + " -- nothing written");
            return;
          }
          console.log("[oss] memory MCP entry: " + (changed ? changed + " client config(s) written" : "already configured") + " in " + real(homeDir));
        })
        .catch((error) => {
          // Non-fatal: a box that cannot write its own entry still boots and still serves sessions.
          console.warn("[oss] memory MCP entry: write failed (non-fatal): " + ((error && error.message) || error));
        });
    ' "$memda_pkg" "$home_dir" "$SANDBOX_HOME" "$memda_port" "$CTM_PORT" "$code_root"
}

has_dbs() { compgen -G "$DATA_DIR/*.db" >/dev/null 2>&1; }

# --- commands ----------------------------------------------------------------------------------
cmd_start() {
  local copy=0 yes=0 live=0 no_images=0 allowlist_file=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --copy-from-primary) copy=1 ;;
      --yes|-y) yes=1 ;;
      --live-network) live=1 ;;
      --network-allowlist-file)
        [[ $# -ge 2 ]] || die "--network-allowlist-file needs a path"
        allowlist_file="$2"
        shift
        ;;
      --no-images) no_images=1 ;;
      --routed-only) ROUTED_ONLY=1 ;;
      --allow-stale-checkout) ALLOW_STALE_CHECKOUT=1 ;;
      *) die "unknown start option: $1" ;;
    esac
    shift
  done

  # FIRST: the target revision is verified before anything is created or started -- and before
  # the already-running early-out below, so a stale checkout can never read as a green start. A
  # refusal here (exit 2) has created nothing.
  verify_target_revision

  local pid
  if pid="$(launcher_pid)"; then
    echo "[oss] already running (launcher pid $pid)"
    print_urls
    return 0
  fi
  for p in "${PORTS[@]}"; do
    [[ -z "$(listeners_on "$p")" ]] || die "port $p is already in use by pid(s) $(listeners_on "$p" | tr '\n' ' ')-- not ours (no live launcher in $PID_FILE); refusing to start"
  done

  # The allowlist is validated BEFORE anything is created: a refused entry starts nothing at all.
  local allowlist_csv=""
  if [[ -n "$allowlist_file" ]]; then
    validate_allowlist_file "$allowlist_file"
    allowlist_csv="$NETWORK_ALLOWLIST_CSV"
  fi

  # The fence's proxy environment is bounds-checked here too, before anything is created: a refused
  # proxy starts nothing (FENCE_ENV_EXTRA is consumed when the scrubbed environment is built below).
  resolve_fence_env

  mkdir -p "$DATA_DIR" "$LOG_DIR"
  prepare_sandbox_home
  ensure_plugin_config

  local mode_flag="--reuse"
  local -a extra_env=()
  if [[ "$copy" == "1" ]]; then
    [[ -d "$PRIMARY_DATA_DIR" ]] || die "primary data dir not found: $PRIMARY_DATA_DIR (set OSS_PRIMARY_DATA_DIR)"
    [[ "$(cd "$PRIMARY_DATA_DIR" && pwd -P)" != "$(cd "$DATA_DIR" && pwd -P)" ]] || die "primary data dir == OSS data dir"
    if has_dbs && [[ "$yes" != "1" ]]; then
      read -r -p "[oss] $DATA_DIR already has DBs; overwrite them with a snapshot of the primary? [y/N] " answer
      [[ "$answer" == "y" || "$answer" == "Y" ]] || die "aborted"
    fi
    mode_flag="--refresh"
    # dev.sh --refresh snapshots via tools/sqlite-snapshot.js: the primary DBs are opened
    # readonly and copied with SQLite's online backup API; images/scrollback are read-only syncs.
    extra_env+=("DEV_SOURCE_CTM_DATA_DIR=$PRIMARY_DATA_DIR" "DEV_SOURCE_MEMDA_DATA_DIR=$PRIMARY_DATA_DIR")
    date +%s > "$COPIED_MARKER"
  fi
  # A plain --live-network (dev.sh's own list, which carries slack.com) is refused on copied data.
  # --network-allowlist-file is NOT: its list is caller-owned and the deny list above keeps every
  # account host out of it, which is the whole point of the option.
  if [[ "$live" == "1" && -z "$allowlist_file" && -f "$COPIED_MARKER" && "${OSS_ALLOW_LIVE_WITH_COPIED:-0}" != "1" ]]; then
    die "refusing --live-network on data copied from the primary: its Slack/Gmail tokens, schedules and hosted-sync settings would run a SECOND time against the same accounts. Run 'reset' first, or set OSS_ALLOW_LIVE_WITH_COPIED=1 if you really mean it."
  fi

  local -a dev_args=("$mode_flag" --sandbox-home "$SANDBOX_HOME")
  [[ "$live" == "1" || -n "$allowlist_file" ]] && dev_args+=(--live-network)
  [[ "$no_images" == "1" ]] && dev_args+=(--no-images)
  if [[ "$ROUTED_ONLY" == "1" ]]; then
    dev_args+=(--routed-only)
    echo "[oss] agent auth: routed-only; provider login preflight skipped; credential seeding skipped"
  fi

  # Scrubbed environment: `env -i` drops EVERYTHING inherited (CTM_PORT=5000,
  # CTM_PROCESS_ROLE, CTM_MANAGED_BY_LAUNCHD, MEMDA_API_TOKEN, CTM_SESSION_ID, ANTHROPIC_*, ...);
  # only the basics below, the shadow's own MCP gateway pins (GATEWAY_ENV_EXTRA, resolved and
  # bounds-checked at load) and what we set explicitly reach dev.sh. HOME is the REAL home here on
  # purpose: dev.sh needs it to link the keychain and seed the Codex login, and then exports
  # HOME=<sandbox> itself before the server starts.
  local -a env_args=(
    "HOME=$REAL_HOME" "USER=$REAL_USER" "LOGNAME=$REAL_USER"
    "PATH=${PATH:-/usr/bin:/bin:/usr/sbin:/sbin}" "SHELL=${SHELL:-/bin/zsh}"
    "TERM=xterm-256color" "LANG=${LANG:-en_US.UTF-8}" "TMPDIR=${TMPDIR:-/tmp/}"
    "DEV_CTM_PORT=$CTM_PORT" "DEV_INSTANCE_TAG=$INSTANCE_TAG" "MEMDA_DEV_DIR=$DATA_DIR"
    # MEMDA_DEV_PLUGIN_HOME: dev.sh re-exports MEMDA_PLUGINS_CONFIG/MEMDA_PLUGINS_PATH from
    # DEV_PLUGIN_HOME (dev.sh:384,583,649), defaulting to `<data dir>/plugin-home` and SEEDING it
    # from the real ~/.memda/config.json. Without this pin the config below is written and then
    # ignored, and the instance runs the OWNER'S plugin list instead. Pointing the plugin home at
    # OSS_DIR makes the instance read its own `$OSS_DIR/config.json` (created by ensure_plugin_config
    # above) and keeps it unseeded/un-chmodded: dev.sh only seeds and chmods a home it owns itself
    # (dev.sh:429) -- a caller's MEMDA_DEV_PLUGIN_HOME is left exactly as it is.
    "MEMDA_DEV_PLUGIN_HOME=$OSS_DIR"
    # MEMDA_MCP_AUTO_CONFIG=0 reaches the INSTANCE on purpose, and it is not the box's memory entry:
    # the wrapper writes that entry itself, into the sandbox home, with the sandbox guard above
    # (write_sandbox_mcp_entry). Dev.sh exports HOME=<sandbox> only AFTER this scrubbed
    # env has been handed down, so a server-side auto-config run is the one path that could still
    # reach the real ~/.claude.json if that ordering ever changed; keeping it off leaves the
    # wrapper's guarded write as the only writer for this host.
    "MEMDA_PLUGINS_CONFIG=$CONFIG_FILE" "MEMDA_MCP_AUTO_CONFIG=0"
    "CTM_DISABLE_MS_TUNNEL_RECOVERY=1" "CTM_DISABLE_UPDATE_CHECKS=1" "MEMDA_DISABLE_UPDATE_CHECKS=1"
  )
  env_args+=("${GATEWAY_ENV_EXTRA[@]+"${GATEWAY_ENV_EXTRA[@]}"}")
  # Off-switches a caller may pass through, and ONLY with the value 0 (a shadow on a copied home
  # turns these off; nothing here can turn a feature on): the program watchdog/drain, queued-prompt
  # auto-send, and telemetry in both brand spellings.
  local fence_name fence_prefix
  for fence_name in CTM_SUPER_AGENT CTM_QUEUE_AUTOSEND CTM_TELEMETRY; do
    [[ "$(read_env "$fence_name")" == "0" ]] && env_args+=("$fence_name=0")
  done
  for fence_prefix in "${GATEWAY_PREFIXES[@]}"; do
    fence_name="${fence_prefix}TELEMETRY"
    [[ "$(read_env "$fence_name")" == "0" ]] && env_args+=("$fence_name=0")
  done
  [[ -n "${SSH_AUTH_SOCK:-}" ]] && env_args+=("SSH_AUTH_SOCK=$SSH_AUTH_SOCK")
  # The egress fence's proxy environment (validated in resolve_fence_env): without it `env -i` above
  # would drop every one of them and the fenced instance could not reach any upstream.
  env_args+=("${FENCE_ENV_EXTRA[@]+"${FENCE_ENV_EXTRA[@]}"}")
  # CTM_DEV_NETWORK_ALLOWLIST: the caller's own list (validated above), verbatim. dev.sh reads it
  # INSTEAD OF its default list and skips its plugin dev-host append (tools/dev.sh:~723-728), so the
  # effective allowlist is exactly the file. `env -i` would drop a caller's own value, which is why
  # it is handed over here. Without the option, no such variable reaches the child.
  [[ -n "$allowlist_csv" ]] && env_args+=("CTM_DEV_NETWORK_ALLOWLIST=$allowlist_csv")
  env_args+=("${extra_env[@]+"${extra_env[@]}"}")

  {
    echo ""
    echo "===== $(date '+%Y-%m-%d %H:%M:%S') oss-instance start: dev.sh ${dev_args[*]} (root $ROOT)"
  } >> "$LOG_FILE"

  # Daemonize: new session (perl setsid, so the terminal's Ctrl+C/SIGHUP never reach it), stdin
  # from /dev/null, output appended to the log. perl -> env -> bash all exec, so $! IS the dev.sh
  # launcher pid (the same pid dev.sh writes into data/.ctm-dev-active).
  cd "$ROOT"
  nohup perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV or die "exec: $!"' -- \
    env -i "${env_args[@]}" /bin/bash "$DEV_SH" "${dev_args[@]}" \
    >> "$LOG_FILE" 2>&1 < /dev/null &
  local launcher="$!"
  printf 'pid=%s\nport=%s\nroot=%s\nstarted_at=%s\n' "$launcher" "$CTM_PORT" "$ROOT" "$(date +%s)" > "$PID_FILE"
  disown "$launcher" 2>/dev/null || true

  echo "[oss] launcher pid $launcher; waiting for CTM :$CTM_PORT and Memda :$((CTM_PORT + 1)) ..."
  local i ctm="" memda=""
  for i in $(seq 1 180); do
    kill -0 "$launcher" 2>/dev/null || { echo "[oss] launcher exited during boot; last log lines:" >&2; tail -n 30 "$LOG_FILE" >&2; rm -f "$PID_FILE"; exit 1; }
    ctm="$(http_code "http://127.0.0.1:$CTM_PORT/livez")"
    memda="$(http_code "http://127.0.0.1:$((CTM_PORT + 1))/healthz")"
    [[ "$ctm" == "200" && "$memda" == "200" ]] && break
    sleep 1
  done
  if [[ "$ctm" != "200" ]]; then
    echo "[oss] CTM did not answer /livez within 180 s (still booting?). Check: bash $0 status / logs" >&2
  elif [[ "$memda" != "200" ]]; then
    echo "[oss] CTM is up; Memda /healthz not 200 yet ($memda) -- it may still be starting"
  else
    echo "[oss] up"
  fi
  # This box's own memory MCP entry, into this box's own sandbox home.
  # AFTER boot on purpose: dev.sh creates the sandbox home's `.claude.json` (onboarding + repo
  # trust) as part of its own --sandbox-home prep, and the writer only targets a client config that
  # already exists -- so writing first would land on a home the writer does not detect a client in.
  # Non-fatal in every failure mode: a box that cannot write its own entry still boots and serves.
  write_sandbox_mcp_entry
  print_urls
}

cmd_stop() {
  local pid=""
  pid="$(launcher_pid || true)"
  if [[ -z "$pid" && ! -f "$DATA_DIR/.ctm-dev-active" ]]; then
    # Nothing of ours is recorded. Never touch a listener we did not start.
    local busy=""
    for p in "${PORTS[@]}"; do [[ -n "$(listeners_on "$p")" ]] && busy="$busy $p"; done
    [[ -n "$busy" ]] && echo "[oss] not running per $PID_FILE, but ports$busy are in use by something else -- left alone"
    echo "[oss] not running"
    rm -f "$PID_FILE"
    return 0
  fi
  # dev.sh --stop: SIGTERM to the launcher recorded in data/.ctm-dev-active (its EXIT trap stops
  # CTM/Memda on OUR ports), then the data dir's session-host records, then a sweep of processes
  # whose environment carries CTM_DATA_DIR=<our data dir> exactly. Nothing else is signalled.
  env -i "HOME=$REAL_HOME" "PATH=${PATH:-/usr/bin:/bin:/usr/sbin:/sbin}" "TMPDIR=${TMPDIR:-/tmp/}" \
    "MEMDA_DEV_DIR=$DATA_DIR" /bin/bash "$DEV_SH" --stop "$CTM_PORT"
  rm -f "$PID_FILE"
}

cmd_status() {
  local pid
  if pid="$(launcher_pid)"; then
    echo "[oss] running (launcher pid $pid)"
  else
    echo "[oss] not running"
  fi
  echo "  CTM    /livez   -> $(http_code "http://127.0.0.1:$CTM_PORT/livez")"
  echo "  Memda /healthz -> $(http_code "http://127.0.0.1:$((CTM_PORT + 1))/healthz")"
  print_urls
  [[ -f "$COPIED_MARKER" ]] && echo "  Data copied from primary at $(date -r "$(cat "$COPIED_MARKER")" 2>/dev/null || cat "$COPIED_MARKER")"
  if [[ -n "$PLUGIN_CLI" && -f "$CONFIG_FILE" ]]; then
    echo "  Plugin host (MEMDA_PLUGINS_CONFIG=$CONFIG_FILE):"
    env -i "HOME=$SANDBOX_HOME" "PATH=${PATH:-/usr/bin:/bin}" "MEMDA_PLUGINS_CONFIG=$CONFIG_FILE" \
      "$NODE_BIN" "$PLUGIN_CLI" status 2>&1 | sed 's/^/    /'
  fi
}

cmd_logs() {
  [[ -f "$LOG_FILE" ]] || die "no log yet: $LOG_FILE"
  if [[ "${1:-}" == "-f" ]]; then tail -n 100 -f "$LOG_FILE"; else tail -n 200 "$LOG_FILE"; fi
}

cmd_reset() {
  launcher_pid >/dev/null && die "running -- run 'stop' first"
  [[ -d "$OSS_DIR" ]] || { echo "[oss] nothing to reset ($OSS_DIR does not exist)"; return 0; }
  # Only ever this script's own dir: refuse anything that is not a dedicated .memda-oss* dir.
  case "$(basename "$OSS_DIR")" in .memda-oss*) ;; *) die "refusing to delete unexpected dir $OSS_DIR" ;; esac
  [[ "$OSS_DIR" != "$REAL_HOME" && "$OSS_DIR" != "$REAL_HOME/.memda" ]] || die "refusing to delete $OSS_DIR"
  read -r -p "[oss] delete $OSS_DIR (OSS data, sandbox home, logs, plugin config)? [y/N] " answer
  [[ "$answer" == "y" || "$answer" == "Y" ]] || die "aborted"
  # The sandbox home holds a SYMLINK to the real keychain dir (and any OSS_SANDBOX_LINK_DIRS); remove links first so
  # nothing can ever recurse through them.
  find "$OSS_DIR" -type l -exec rm -f {} +
  rm -rf "$OSS_DIR"
  echo "[oss] removed $OSS_DIR"
}

usage() { sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; }

cmd="${1:-start}"
[[ $# -gt 0 ]] && shift
case "$cmd" in
  start) cmd_start "$@" ;;
  stop) cmd_stop ;;
  status) cmd_status ;;
  logs) cmd_logs "$@" ;;
  reset) cmd_reset ;;
  -h|--help|help) usage ;;
  *) usage >&2; exit 2 ;;
esac

#!/bin/bash
# End-to-end smoke test of the thin installer (slow: runs a real `npm ci`; NOT part of the unit tier).
#
#   bash packages/installer/tests-smoke/smoke.sh [scratch-dir]
#
# Installs from THIS checkout (--source) into <scratch>/install with HOME=<scratch>/home, starts CTM +
# Memda on 7556/7557 (SMOKE_PORT=<n> overrides the base; the install uses n..n+4) from a scrubbed environment (env -i), checks CTM /livez and Memda /healthz,
# then stops and uninstalls. Before and after, it hashes the files a bad installer could touch in the
# REAL home (Claude/Codex config, mcp/hooks sections, LaunchAgents) and fails if any changed.
# It never connects to any port other than the install's own n..n+4.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO="$(cd "$HERE/../../.." && pwd -P)"
CLI="$REPO/packages/installer/bin/create-memda.js"
SCRATCH="${1:-${SMOKE_SCRATCH:-/private/tmp/installer-smoke}}"
PORT="${SMOKE_PORT:-7556}"   # the install uses PORT..PORT+4 (CTM, Memda, OAuth proxy, native, MCP gateway)
NODE_BIN="$(command -v node)"
REAL_HOME="$("$NODE_BIN" -p 'require("os").userInfo().homedir')"   # passwd home, not the possibly-overridden $HOME

case "$SCRATCH" in /|"$REAL_HOME"|"$REAL_HOME"/) echo "refusing scratch dir $SCRATCH" >&2; exit 2;; esac
rm -rf "$SCRATCH"; mkdir -p "$SCRATCH/home" "$SCRATCH/tmp"
INSTALL="$SCRATCH/install"
CUSTOM_DATA="$SCRATCH/custom-memda-data"   # a non-default --data-dir: gws state must NOT follow it

# A pre-existing primary's gws routing under the scratch HOME, plus an unmarked user-owned ~/bin/gws: an install
# must leave all five byte-identical (its own map, setup hint and token cache live in <install>/gws, its wrapper
# and sidecar in <install>/bin, whatever --data-dir says).
PRIMARY_GWS_FILES=(
  "$SCRATCH/home/.memda/data/gws-account-map.json"
  "$SCRATCH/home/.memda/data/gws-setup-path"
  "$SCRATCH/home/.memda/data/gws-token-cache.json"
  "$SCRATCH/home/.memda/bin/gws"
  "$SCRATCH/home/bin/gws"
)
mkdir -p "$SCRATCH/home/.memda/data" "$SCRATCH/home/.memda/bin" "$SCRATCH/home/bin"
printf '%s' '{"version":1,"default":"primary@example.com","accounts":{"primary@example.com":{"configDir":"/primary"}}}' > "${PRIMARY_GWS_FILES[0]}"
printf '%s' '/primary/checkout/setup.js' > "${PRIMARY_GWS_FILES[1]}"
printf '%s' '{"primary@example.com":{"token":"primary-token","exp":1}}' > "${PRIMARY_GWS_FILES[2]}"
printf '%s\n' '#!/bin/sh' '# the primary wrapper (older body, must not be overwritten)' > "${PRIMARY_GWS_FILES[3]}"
chmod 755 "${PRIMARY_GWS_FILES[3]}"
printf '%s\n' '#!/bin/sh' 'echo "my own unmarked gws"' > "${PRIMARY_GWS_FILES[4]}"
chmod 755 "${PRIMARY_GWS_FILES[4]}"
hash_primary_gws() { /usr/bin/shasum -a 256 "${PRIMARY_GWS_FILES[@]}"; }
GWS_BEFORE="$(hash_primary_gws)"

hash_real_home() {
  "$NODE_BIN" - "$REAL_HOME" <<'JS'
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const home = process.argv[2];
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const out = [];
const file = (p) => { try { out.push(`${sha(fs.readFileSync(p))}  ${p}`); } catch { out.push(`absent  ${p}`); } };
file(path.join(home, '.claude/settings.json'));
file(path.join(home, '.codex/config.toml'));
try {
  const j = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
  const sub = { mcpServers: j.mcpServers || null, hooks: j.hooks || null,
    projectMcp: Object.fromEntries(Object.entries(j.projects || {}).map(([k, v]) => [k, v && v.mcpServers || null])) };
  out.push(`${sha(JSON.stringify(sub))}  ${path.join(home, '.claude.json')} (mcpServers+hooks sections)`);
} catch { out.push('absent  .claude.json'); }
const la = path.join(home, 'Library/LaunchAgents');
try { for (const f of fs.readdirSync(la).sort()) if (/memda|ctm/i.test(f)) file(path.join(la, f)); } catch {}
console.log(out.join('\n'));
JS
}

fail() { echo "SMOKE FAIL: $*" >&2; cw stop --dir "$INSTALL" >/dev/null 2>&1 || true; exit 1; }
# Scrubbed: nothing from the caller (CTM_PORT, CTM_PROCESS_ROLE, MEMDA_API_TOKEN, ...) reaches the CLI.
# Only `install` gets --data-dir: every later command must take the data dir from the install marker.
cw() { env -i HOME="$SCRATCH/home" PATH="$PATH" TMPDIR="$SCRATCH/tmp" LANG=en_US.UTF-8 "$NODE_BIN" "$CLI" "$@"; }
code() { /usr/bin/curl -s -o /dev/null -w '%{http_code}' --max-time 3 "$1" || true; }

BEFORE="$(hash_real_home)"

echo "== doctor"; cw doctor --dir "$INSTALL" --port $PORT --source "$REPO"
echo "== install"; cw install "$INSTALL" --source "$REPO" --port $PORT --data-dir "$CUSTOM_DATA" || fail "install"
[ -d "$INSTALL/source/node_modules" ] || fail "node_modules missing"
# An UNMARKED file at the install's own wrapper destination is somebody else's: the first start must leave it
# untouched and write no sidecar; only after it is removed does a second start install the wrapper.
FOREIGN_WRAPPER="$INSTALL/bin/gws"
mkdir -p "$INSTALL/bin"
printf '%s\n' '#!/bin/sh' 'echo "someone elses gws at the install destination"' > "$FOREIGN_WRAPPER"
chmod 755 "$FOREIGN_WRAPPER"
FOREIGN_SUM="$(/usr/bin/shasum -a 256 "$FOREIGN_WRAPPER")"
echo "== start"; cw start --dir "$INSTALL" --wait 120 || fail "start"
t0=$SECONDS
c=""; w=""
while [ $((SECONDS - t0)) -lt 120 ]; do
  c="$(code http://127.0.0.1:$PORT/livez)"; w="$(code http://127.0.0.1:$((PORT + 1))/healthz)"
  [ "$c" = 200 ] && [ "$w" = 200 ] && break
  sleep 2
done
echo "CTM /livez=$c  Memda /healthz=$w"
[ "$c" = 200 ] && [ "$w" = 200 ] || fail "health"
cw status --dir "$INSTALL"
# The MCP gateway must bind THIS install's n+4 (not the default 3458), and the listener must belong to
# the install's process tree. The gateway is forked after the HTTP servers, so wait for it.
INSTALL_PID="$("$NODE_BIN" -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).pid' "$INSTALL/run/ctm.pid" 2>/dev/null || true)"
[ -n "$INSTALL_PID" ] || fail "cannot read the install pid from $INSTALL/run/ctm.pid"
gw=""
t1=$SECONDS
while [ $((SECONDS - t1)) -lt 90 ]; do
  gw="$(/usr/sbin/lsof -nP -iTCP:$((PORT + 4)) -sTCP:LISTEN -t 2>/dev/null | head -1 || true)"
  [ -n "$gw" ] && break
  sleep 2
done
[ -n "$gw" ] || fail "MCP gateway is not listening on $((PORT + 4))"
in_tree() { # $1 = pid, $2 = ancestor pid
  local p="$1" i=0
  while [ -n "$p" ] && [ "$p" -gt 1 ] && [ $i -lt 30 ]; do
    [ "$p" = "$2" ] && return 0
    p="$(/bin/ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')"; i=$((i + 1))
  done
  return 1
}
in_tree "$gw" "$INSTALL_PID" || fail "port $((PORT + 4)) listener pid $gw is not in the install's process tree (pid $INSTALL_PID)"
echo "MCP gateway listening on $((PORT + 4)) (pid $gw, install pid $INSTALL_PID)"
# No listener of THIS install may sit on the default gateway port 3458 (listeners not in our tree are not ours).
for other in $(/usr/sbin/lsof -nP -iTCP:3458 -sTCP:LISTEN -t 2>/dev/null || true); do
  if in_tree "$other" "$INSTALL_PID"; then fail "install process $other listens on 3458"; fi
done
[ -d "$CUSTOM_DATA" ] || fail "custom data dir $CUSTOM_DATA was not used"
[ "$GWS_BEFORE" = "$(hash_primary_gws)" ] || fail "the primary's ~/.memda gws routing files changed while the install was running"
# Memda refreshes its gws routing at boot (best effort, async): give it a moment, then require the install's
# state to live under <install>/gws and the wrapper + sidecar under <install>/bin.
t2=$SECONDS
while [ $((SECONDS - t2)) -lt 60 ] && [ ! -f "$INSTALL/gws/gws-account-map.json" ]; do sleep 2; done
[ -f "$INSTALL/gws/gws-account-map.json" ] || fail "the install's gws routing map is not in $INSTALL/gws"
# The map is written right after the wrapper attempt, so its presence means the refuse-to-overwrite path has run.
[ "$FOREIGN_SUM" = "$(/usr/bin/shasum -a 256 "$FOREIGN_WRAPPER")" ] || fail "an unmarked $FOREIGN_WRAPPER was overwritten"
[ ! -e "$INSTALL/bin/gws.state-dir" ] || fail "a sidecar was written next to an unmarked wrapper"
echo "unmarked $FOREIGN_WRAPPER left untouched, no sidecar written"
echo "== restart after removing the unmarked wrapper"
cw stop --dir "$INSTALL" || fail "stop (first run)"
sleep 2
rm -f "$FOREIGN_WRAPPER"
cw start --dir "$INSTALL" --wait 120 || fail "second start"
t3=$SECONDS
while [ $((SECONDS - t3)) -lt 60 ] && [ ! -f "$INSTALL/bin/gws.state-dir" ]; do sleep 2; done
grep -q 'Generic gws account router' "$INSTALL/bin/gws" 2>/dev/null || fail "the second start did not install the Memda wrapper"
[ -f "$INSTALL/bin/gws" ] && [ -f "$INSTALL/bin/gws.state-dir" ] || fail "the install's gws wrapper/sidecar are not in $INSTALL/bin"
[ "$(cat "$INSTALL/bin/gws.state-dir")" = "$INSTALL/gws" ] || fail "sidecar does not name $INSTALL/gws"
ls "$CUSTOM_DATA"/gws-* >/dev/null 2>&1 && fail "gws files leaked into the custom data dir"
[ "$GWS_BEFORE" = "$(hash_primary_gws)" ] || fail "the primary's ~/.memda gws routing files changed while the install was running"
echo "primary gws routing files untouched while running (install wrote: $(cd "$INSTALL" && ls gws/gws-* bin/gws bin/gws.state-dir 2>/dev/null | tr '\n' ' '))"
echo "== stop"; cw stop --dir "$INSTALL" || fail "stop"
sleep 2
for p in $PORT $((PORT + 1)) $((PORT + 2)) $((PORT + 3)) $((PORT + 4)); do
  [ -z "$(/usr/sbin/lsof -nP -iTCP:$p -sTCP:LISTEN -t 2>/dev/null || true)" ] || fail "port $p still listening after stop"
done
echo "== uninstall (data kept)"; cw uninstall --dir "$INSTALL" --yes || fail "uninstall"
[ ! -e "$INSTALL/source" ] && [ ! -e "$INSTALL/.create-memda.json" ] || fail "uninstall left files"
[ -d "$CUSTOM_DATA" ] || fail "uninstall removed the data dir"
[ ! -e "$INSTALL/gws" ] && [ ! -e "$INSTALL/bin" ] || fail "uninstall left $INSTALL/gws or $INSTALL/bin"

[ "$GWS_BEFORE" = "$(hash_primary_gws)" ] || fail "the primary's ~/.memda gws routing files changed (start/stop/uninstall)"
echo "primary gws routing files byte-identical after start/stop/uninstall"

AFTER="$(hash_real_home)"
if [ "$BEFORE" != "$AFTER" ]; then
  # Print only the changed files' paths, never the hashes themselves.
  echo "real-home files whose hash changed:" >&2
  diff <(printf '%s\n' "$BEFORE") <(printf '%s\n' "$AFTER") | awk '/^[<>]/ { print $3 }' >&2 || true
  fail "real-home config changed"
fi
echo "real-home config files untouched"
echo "SMOKE OK"

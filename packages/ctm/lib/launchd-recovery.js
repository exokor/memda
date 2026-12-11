'use strict';

// Self-recovery for the launchd-managed CTM primary (com.memda.server).
//
// CTM restarts itself via process.exit(42) and relies on launchd KeepAlive to respawn — but
// KeepAlive frequently PARKS the exit, so a detached helper kickstarts the (still-loaded) job.
// A worse failure mode is an external `launchctl bootout` with no follow-up `bootstrap` — e.g.
// a botched plist reload to add an env var. That UNLOADS the job entirely: KeepAlive has nothing
// to respawn, and `kickstart` fails because the service no longer exists. CTM then stays dead.
// until the job is bootstrapped again.
//
// This module builds the detached /bin/sh recovery script. It now recovers BOTH cases:
//   - job LOADED but parked (no running pid)  → `launchctl kickstart`
//   - job UNLOADED (booted out)               → `launchctl bootstrap <plist>` then kickstart
// It is bounded (~maxIterations seconds), acts at most once, and is fully suppressed by a
// no-respawn sentinel file (written by an intentional uninstall/stop) so it never fights a
// deliberate teardown. The bootstrap branch also only fires when the plist still exists, so an
// uninstall (which removes the plist) is never resurrected.
//
// Pure + injectable so the script can be unit-tested without spawning real launchd jobs.

const path = require('path');
const os = require('os');
const fs = require('fs');

function _home(env = process.env) {
  return env.HOME || os.homedir();
}

// Sentinel that suppresses respawn. Lives under ~/.memda/logs so it's co-located with the
// service logs and survives nothing it shouldn't. Written by `install-service.sh --uninstall`
// (and any deliberate stop), cleared on (re)install.
function noRespawnSentinelPath(env = process.env) {
  return path.join(_home(env), '.memda', 'logs', '.ctm-no-respawn');
}

function plistPathForLabel(label, env = process.env) {
  return path.join(_home(env), 'Library', 'LaunchAgents', `${label}.plist`);
}

function isLaunchdManagedPrimary(env = process.env) {
  return env.CTM_MANAGED_BY_LAUNCHD === '1' && !env.DEV_CTM_PORT;
}

// Single-quote a string for safe interpolation into a /bin/sh command.
function _shSingleQuote(value) {
  return `'${String(value == null ? '' : value).replace(/'/g, `'\\''`)}'`;
}

// The force-kill target.
// Accept a number or a numeric string; anything else (a payload, a float, a negative, 0/1) yields
// null and the whole force-kill branch is omitted rather than interpolated. The value that reaches
// /bin/sh is always a validated integer literal, never the caller's raw text.
function _parseOldPid(value) {
  if (typeof value === 'number') return Number.isInteger(value) && value > 1 ? value : null;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return parsed > 1 ? parsed : null;
  }
  return null;
}

// `restartId` names the ledger row. Same shape the ledger's own boundedId accepts,
// tightened to the ledger line's alphabet; anything else is '' and the ledger line is dropped (the
// line requires an id -- a force-kill must never be written unattributable).
const _RESTART_ID_RE = /^[A-Za-z0-9-]{1,80}$/;

function buildRestartRecoveryScript(opts = {}) {
  // These come from operator env, but they are interpolated into /bin/sh, so re-validate to a
  // safe shape regardless: a launchd label is [A-Za-z0-9._-]; uid/port are integers; paths are
  // single-quoted. Anything unexpected falls back to the safe default rather than reaching sh.
  const rawLabel = String(opts.label || 'com.memda.server');
  const label = /^[A-Za-z0-9._-]+$/.test(rawLabel) ? rawLabel : 'com.memda.server';
  const port = String(Number.parseInt(opts.port, 10) || 3456);
  const uidNum = Number.parseInt(opts.uid, 10);
  if (!Number.isInteger(uidNum) || uidNum < 0) {
    throw new Error('buildRestartRecoveryScript requires a non-negative integer uid');
  }
  const uid = String(uidNum);
  const maxIter = Math.max(10, Math.min(600, Number(opts.maxIterations) || 60));
  const graceIter = Math.max(1, Math.min(maxIter - 1, Number(opts.graceIterations) || 8));
  const plist = _shSingleQuote(opts.plistPath || '');
  const sentinel = _shSingleQuote(opts.sentinelPath || '');
  const svc = `gui/${uid}/${label}`;

  // The force-kill backstop for a process that declared exit and lived.
  // `oldPid` is the OLD primary's own pid (the process that spawns this script); a process is the
  // same process only if BOTH the pid and its `ps -o lstart=` start time match (PIDs are reused).
  // Every value is validated to a sh-safe shape before interpolation, exactly like label/uid/port:
  // a hostile `oldPid` omits the branch entirely rather than reaching /bin/sh.
  const oldPid = _parseOldPid(opts.oldPid);
  const parsedExitGrace = Number.parseInt(opts.exitGraceIterations, 10);
  const exitGrace = Math.max(3, Math.min(maxIter - 1, Number.isInteger(parsedExitGrace) ? parsedExitGrace : 10));
  const ledger = _shSingleQuote(opts.ledgerPath || '');
  const restartId = _RESTART_ID_RE.test(String(opts.restartId || '')) ? String(opts.restartId) : '';
  const rid = _shSingleQuote(restartId);
  const forceKillBranch = oldPid != null;

  // Loop: poll health; once back, exit. After the grace window, if launchd shows no running pid,
  // recover — kickstart a loaded-but-parked job, or bootstrap an unloaded one (only if its plist
  // still exists). The sentinel aborts recovery at any point. When the caller passed an old pid,
  // the loop ALSO SIGKILLs exactly that pid (same start time) once past the exit grace, so a
  // process that called exit and wedged can never keep the job dark.
  return [
    `sentinel=${sentinel}; plist=${plist}; svc='${svc}';`,
    ...(forceKillBranch
      ? [`old=${oldPid}; oldstart=$(ps -o lstart= -p "$old" 2>/dev/null); killed=0; ledger=${ledger}; rid=${rid};`]
      : []),
    `if [ -n "$sentinel" ] && [ -f "$sentinel" ]; then exit 0; fi;`,
    `acted=0;`,
    `for i in $(seq 1 ${maxIter}); do`,
    `  sleep 1;`,
    `  if [ -n "$sentinel" ] && [ -f "$sentinel" ]; then exit 0; fi;`,
    ...(forceKillBranch
      ? [
        `  if [ "$killed" = 0 ] && [ -n "$oldstart" ] && [ "$i" -gt ${exitGrace} ]; then`,
        `    if [ "$(ps -o lstart= -p "$old" 2>/dev/null)" = "$oldstart" ]; then`,
        `      kill -9 "$old" 2>/dev/null; killed=1;`,
        `      if [ -n "$ledger" ] && [ -n "$rid" ]; then printf '{"at":"%s","method":"api","restartId":"%s","stage":"old_process_force_killed","oldPid":%s,"exitCause":"force-killed","graceSec":%s}\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$rid" "$old" "${exitGrace}" >> "$ledger"; fi;`,
        `    else killed=1; fi;`,
        `  fi;`,
      ]
      : []),
    `  if curl -sf -m2 "http://localhost:${port}/api/health" >/dev/null 2>&1; then exit 0; fi;`,
    `  if [ "$acted" = 0 ] && [ "$i" -gt ${graceIter} ]; then`,
    `    if launchctl print "$svc" >/dev/null 2>&1; then`,
    `      if ! launchctl print "$svc" 2>/dev/null | grep -qE 'pid = [1-9]'; then`,
    `        launchctl kickstart -k "$svc" >/dev/null 2>&1; acted=1;`,
    `      fi;`,
    `    elif [ -n "$plist" ] && [ -f "$plist" ]; then`,
    `      launchctl bootstrap "gui/${uid}" "$plist" >/dev/null 2>&1;`,
    `      launchctl kickstart -k "$svc" >/dev/null 2>&1; acted=1;`,
    `    fi;`,
    `  fi;`,
    `done`,
  ].join(' ');
}

// (report-only boot check): existing installs' plists predate the
// `ProcessType`/`Interactive` key that install-service.sh / create-memda.js now write (keeps
// the whole CTM process tree out of launchd's utility scheduling band, pri 20). Report the
// plist's current state so a boot-time caller can warn the user to re-run the installer.
// Never throws: an unreadable/missing plist reports present:false rather than raising.
// `present` means "the ProcessType key exists at all" (any value); `interactive` means its
// value is exactly 'Interactive'. Kept distinct so a plist with e.g. ProcessType=Adaptive is
// reported truthfully (key present, just not the band we want) rather than as "no ProcessType".
// Async (no new synchronous fs on the main thread) — resolves, never rejects; an
// unreadable/missing plist resolves to present:false rather than throwing.
async function launchdProcessTypeStatus({ plistPath, readFile = fs.promises.readFile } = {}) {
  let text = '';
  try {
    text = await readFile(plistPath, 'utf8');
  } catch {
    return { present: false, interactive: false, value: '', plistPath };
  }
  const match = /<key>ProcessType<\/key>\s*<string>([^<]*)<\/string>/.exec(text);
  if (!match) return { present: false, interactive: false, value: '', plistPath };
  return { present: true, interactive: match[1] === 'Interactive', value: match[1], plistPath };
}

module.exports = {
  noRespawnSentinelPath,
  plistPathForLabel,
  buildRestartRecoveryScript,
  isLaunchdManagedPrimary,
  launchdProcessTypeStatus,
};

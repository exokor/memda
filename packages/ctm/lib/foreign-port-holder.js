'use strict';

// Once the instance lock
// (lib/instance-lock.js) is HELD, a primary-port EADDRINUSE is not our own restart lingering — the
// lock already proved no same-dataDir CTM is alive — so it is a FOREIGN process (another home, or a
// legacy runtime). Name it with a bounded `lsof`, write one boot row with `startedBecause.blockedBy`,
// and exit INSTANCE_LOCK_EXIT so the service manager backs off instead of fighting for the port.
//
// Both effects are best-effort and can never throw: this runs on the boot-failure path, where a
// diagnostic must never be the thing that breaks the exit. Async (its child + ledger write are
// awaited by the caller) so the main thread never blocks on lsof.

const { INSTANCE_LOCK_EXIT } = require('./instance-lock');
// The repo's ONE launcher (lib/process-launch.js): brokered off the main thread where a broker is
// running, node:child_process otherwise, and the sanctioned path for a short child that must not add
// a native-launch ratchet site (packages/ctm/lint/main-thread-native-launch-ceiling.json).
const processLaunch = require('./process-launch');
// The program name lives in the platform seam (platform-seam-lint pattern 9); the launcher stays ours.
const { launchLsof } = require('@memda/shared/platform/proc-info');

// One bounded `lsof -nP -iTCP:<port> -sTCP:LISTEN` through lib/process-launch (the repo's launcher).
// Resolves '' for any failure — lsof missing, a non-zero exit (nothing matched), or the 2 s cap — so
// the probe can never throw or hang the exit path.
function runLsofListeners(port) {
  return new Promise((resolve) => {
    launchLsof(
      processLaunch.execFile,
      ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN'],
      { encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL' },
      (error, stdout) => { resolve(error ? '' : String(stdout || '')); }
    );
  });
}

async function reportForeignPortHolder({ port, logger = console, appendBootRow = null } = {}) {
  const blockedBy = { port: Number(port), holderPid: undefined, holderCommand: undefined };
  let line = '';
  try {
    const stdout = await runLsofListeners(port);
    const rows = String(stdout || '').split('\n').map((row) => row.trim()).filter(Boolean);
    // rows[0] is the header; the first data row is the holder.
    if (rows.length > 1) {
      line = rows[1];
      const pid = Number(line.split(/\s+/)[1]);
      if (Number.isSafeInteger(pid) && pid > 0) blockedBy.holderPid = pid;
      blockedBy.holderCommand = line.slice(0, 240);
    }
  } catch { /* expected: lsof is best-effort — a missing binary, a slow box, or "no match" never blocks the exit */ }
  try {
    logger.error(
      `[startup] primary port ${port} is held by a foreign process${line ? `: ${line}` : ' (lsof unavailable)'} ` +
      `— exiting ${INSTANCE_LOCK_EXIT}`
    );
  } catch { /* expected: a logger that throws must not stop the exit */ }
  try {
    // BLOCKER (reported): lib/restart-ledger.js appendBootRow (line 550) rebuilds `startedBecause`
    // from a whitelist that does NOT include `blockedBy`, so this row does not carry it until that
    // file is changed (which this WP may not edit). The row itself is still written, attributing the
    // boot; the caller also reports `blockedBy` on the console line above.
    const write = appendBootRow || ((row) => require('./restart-ledger').appendBootRow(row));
    write({ startedBecause: { kind: 'unknown', blockedBy } });
  } catch { /* expected: ledgering is diagnostics and never blocks boot */ }
  return blockedBy;
}

module.exports = { runLsofListeners, reportForeignPortHolder };

'use strict';

// The startup sweep of the dns-sd advertiser orphaned when CTM's process group is SIGKILLed:
// orphaned `_ctm-join._tcp` advertisers.
//
// The long-lived advertiser (lib/pool-discovery.js `startAdvertising`) is spawned detached by the
// spawn broker and is now run under workers/pool-advertiser-supervisor.js, which reaps it when its
// owner dies. This sweep is the backstop for advertisements that ALREADY orphaned before that
// supervisor existed (or in a crash window). It runs TWICE: once at CTM boot (`createBootSweep`,
// so a box that never opens another pairing window still clears its own leftover) and again before a
// new advertisement starts (server/init/06.js).
//
// OWNERSHIP IS PROVEN, NEVER GUESSED. Dev instances and the primary CTM share one machine, so a
// sweep that kills by name or by service type would take someone else's advertisement down. A pid is
// signalled only when ALL of these hold:
//   * its executable basename is exactly `dns-sd` or `avahi-publish-service`;
//   * its argv names this service type (`_ctm-join._tcp`);
//   * its argv carries the exact TXT `id=<this instanceId>`;
//   * its argv carries this listener's port;
//   * its parent pid is 1 (ORPHANED) -- so a live CTM's advertiser, which is parented to that CTM's
//     spawn broker or to the supervisor, is never touched.
// Anything unproven is left alone.
//
// The `ps` read is an injectable launcher (`ps -axo pid=,ppid=,command=`) so the parsing and the
// selection are unit-tested with no child process at all.

const { execFile: launchThroughBroker } = require('./process-launch');
const procInfo = require('@memda/shared/platform/proc-info');

// The service type both backends advertise -- kept identical to lib/pool-discovery.js's own
// constant; a mismatch here would silently sweep nothing.
const SERVICE_TYPE = '_ctm-join._tcp';

// A process whose parent is pid 1 has been re-parented to launchd/init: its CTM is gone.
const ORPHAN_PPID = 1;

const PS_TIMEOUT_MS = 4000;
const PS_MAX_BUFFER = 4 * 1024 * 1024;

// The daemon executables this sweep may ever signal (both come from the launch argv).
const ADVERTISER_EXECUTABLES = new Set(['dns-sd', 'avahi-publish-service']);

/** A valid TCP port, or null. */
function _validPort(value) {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

function _escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * One `ps -axo pid=,ppid=,command=` line -> `{ pid, ppid, command }`, or null when the line is not
 * a full row (blank, or a header when the caller forgot `=`).
 *
 * @returns {{pid:number, ppid:number, command:string}|null}
 */
function parsePsLine(line) {
  const match = /^\s*(\d+)\s+(\d+)\s+(.*\S)\s*$/.exec(String(line === undefined || line === null ? '' : line));
  if (!match) return null;
  return { pid: Number(match[1]), ppid: Number(match[2]), command: match[3] };
}

/** Every `{ pid, ppid, command }` row in a full `ps -axo pid=,ppid=,command=` snapshot. */
function parsePsSnapshot(text) {
  const rows = [];
  for (const line of String(text === undefined || text === null ? '' : text).split('\n')) {
    const row = parsePsLine(line);
    if (row) rows.push(row);
  }
  return rows;
}

/**
 * True only for THIS CTM's advertiser argv. A display name may contain spaces, so the match is
 * anchored on the invariant tokens rather than a positional split: the executable basename, the
 * service type, the exact `id=` TXT token, and the port immediately before the TXT (`local <port>
 * id=` for dns-sd, `_ctm-join._tcp <port> id=` for avahi).
 *
 * @returns {boolean}
 */
function isOwnedAdvertiserCommand(command, { instanceId, port } = {}) {
  const cmd = String(command === undefined || command === null ? '' : command).trim();
  if (!cmd) return false;
  const exe = cmd.split(/\s+/)[0].split('/').pop();
  if (!ADVERTISER_EXECUTABLES.has(exe)) return false;
  if (!cmd.includes(SERVICE_TYPE)) return false;
  const id = _escapeRegExp(String(instanceId === undefined || instanceId === null ? '' : instanceId).trim());
  if (!id) return false;
  const portNumber = _validPort(port);
  if (portNumber === null) return false;
  // `id=<instanceId>` must be a WHOLE txt token -- a prefix of a longer id is a different instance.
  if (!new RegExp(`(^|\\s)id=${id}(\\s|$)`).test(cmd)) return false;
  // The SRV port, immediately before the TXT both backends append.
  if (!new RegExp(`(^|\\s)${portNumber}\\s+id=`).test(cmd)) return false;
  return true;
}

/**
 * The pids among `rows` that are this CTM's own ORPHANED advertiser (see the file header).
 *
 * @returns {number[]}
 */
function selectOrphanedAdvertisers(rows, { instanceId, port, orphanPpid = ORPHAN_PPID } = {}) {
  const pids = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.ppid !== orphanPpid) continue;
    if (!isOwnedAdvertiserCommand(row.command, { instanceId, port })) continue;
    pids.push(row.pid);
  }
  return pids;
}

function _readPs(launcher) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; resolve(value); } };
    try {
      procInfo.launchPs(launcher, ['-axo', 'pid=,ppid=,command='], { timeout: PS_TIMEOUT_MS, maxBuffer: PS_MAX_BUFFER, encoding: 'utf8' }, (error, stdout) => {
        done(error && !stdout ? '' : String(stdout === undefined || stdout === null ? '' : stdout));
      });
    } catch {
      // expected: a launcher that throws synchronously is "no snapshot", never a sweep failure.
      done('');
    }
  });
}

/**
 * Reap every ORPHANED advertiser this instance owns (see the file header). Never throws, never
 * rejects, never signals an unproven pid; a bad input or an unreadable `ps` simply sweeps nothing.
 *
 * @param {object} input
 * @param {string} input.instanceId this CTM's own minted instance id (the TXT `id=`)
 * @param {number} input.port the LAN listener's port (the SRV port)
 * @param {Function} [input.execFile] injectable `ps` launcher (default: the brokered execFile)
 * @param {Function} [input.kill] injectable signal sink (default: `process.kill`)
 * @param {object} [input.logger] `{warn}` sink; defaults to console
 * @returns {Promise<{swept:number[]}>}
 */
async function sweepOrphanedAdvertisers({
  instanceId,
  port,
  execFile = launchThroughBroker,
  kill = process.kill.bind(process),
  logger,
} = {}) {
  try {
    const id = String(instanceId === undefined || instanceId === null ? '' : instanceId).trim();
    const portNumber = _validPort(port);
    if (!id || portNumber === null) return { swept: [] };
    const text = await _readPs(execFile);
    const pids = selectOrphanedAdvertisers(parsePsSnapshot(text), { instanceId: id, port: portNumber });
    const swept = [];
    for (const pid of pids) {
      if (pid === process.pid) continue; // never ourselves: a launchd-managed CTM also has ppid 1
      try {
        kill(pid, 'SIGKILL');
        swept.push(pid);
      } catch (error) {
        if (error && error.code === 'ESRCH') continue; // expected: the orphan exited between the ps read and the kill
        // REPORT: an orphan we proved we own but could not signal (EPERM) is left to the next sweep.
        _warn(logger, '[pool-discovery] could not reap orphaned advertiser', pid, (error && error.message) || error);
      }
    }
    if (swept.length) _warn(logger, `[pool-discovery] reaped ${swept.length} orphaned advertiser(s):`, swept.join(','));
    return { swept };
  } catch (error) {
    // REPORT: the sweep is a best-effort backstop and must never fail the caller that is starting a
    // new advertisement.
    _warn(logger, '[pool-discovery] orphan sweep failed:', (error && error.message) || error);
    return { swept: [] };
  }
}

/**
 * The BOOT-TIME sweep. The per-window `sweepOrphanedAdvertisers` above only runs when a
 * pairing window opens, so a box that never shows another code again would keep an orphaned
 * advertiser from a hard-killed CTM forever. This returns a `bootSweep()` that CTM calls once at
 * startup with the SAME strict ownership proof — exact `id=` TXT, this listener's port, ppid 1.
 *
 * The port is deterministic (`CTM_LAN_PORT`, else the primary port + `LAN_PORT_OFFSET`), so the
 * caller derives it rather than remembering a previous run's; the identity is read through an
 * injected accessor. An identity that is not primed yet sweeps NOTHING (no guess is ever made), and
 * a sweep that throws or rejects is reported once and swallowed — boot is never failed by a backstop.
 *
 * @param {object} input
 * @param {{ getCachedInstanceId: () => (string|null) }} input.identityAccess the process's identity accessor
 * @param {number} input.port the LAN listener's port (the SRV port)
 * @param {Function} [input.sweep] injectable sweep (default: `sweepOrphanedAdvertisers`)
 * @param {object} [input.logger] `{warn}` sink; defaults to console
 * @returns {() => Promise<{swept:number[]}>} never rejects
 */
function createBootSweep({ identityAccess, port, sweep = sweepOrphanedAdvertisers, logger } = {}) {
  return function bootSweep() {
    let instanceId = '';
    try {
      instanceId = String((identityAccess && typeof identityAccess.getCachedInstanceId === 'function'
        ? identityAccess.getCachedInstanceId()
        : '') || '').trim();
    } catch {
      instanceId = ''; // expected: identity is not primed -- nothing is proven, so nothing is swept
    }
    if (!instanceId) return Promise.resolve({ swept: [] });
    return Promise.resolve()
      .then(() => sweep({ instanceId, port, logger }))
      .catch((error) => {
        // REPORT: a boot backstop that throws (or rejects) must never take boot down with it.
        _warn(logger, '[pool-discovery] boot orphan sweep failed:', (error && error.message) || error);
        return { swept: [] };
      });
  };
}

/** One warn line (never a throw) — the caller's sink, defaulting to console. Mirrors pool-discovery.js. */
function _warn(logger, ...args) {
  const sink = logger && typeof logger.warn === 'function' ? logger : console;
  try {
    sink.warn(...args);
  } catch {
    // expected: an injected warn sink that throws must never fail the sweep itself.
  }
}

module.exports = {
  SERVICE_TYPE,
  ORPHAN_PPID,
  parsePsLine,
  parsePsSnapshot,
  isOwnedAdvertiserCommand,
  selectOrphanedAdvertisers,
  sweepOrphanedAdvertisers,
  createBootSweep,
};

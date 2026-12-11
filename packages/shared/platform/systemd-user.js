'use strict';

// The ONE place this tree spells the systemd USER service manager's program names.
//
// A box can swap the CTM server's heap out, and every swap-in stalls the main loop
// for seconds. The units this repo generates put `MemorySwapMax=0` in; the live path reaches the boxes
// provisioned before that, through a drop-in plus a LIVE `set-property --runtime` on the running
// unit — two `systemctl --user` calls `tools/fleet-apply.js` makes to a machine that is not this one.
//
// A service-manager program literal (pattern 12) maps to the platform
// seam, so the program names live HERE and each caller passes only the verb part: the seam owns the
// `--user` selector, the bounded wait and the stdio shape, and no file outside `packages/shared/platform/`
// spells the program the service manager is reached by. This module now spells BOTH user
// service-manager programs: `systemctl` (control) and `journalctl` (the user journal it reads).
//
// Node core only, and synchronous like its caller: `tools/fleet-apply.js` is a one-shot script whose
// service-manager calls are already `spawnSync`. Every dependency (the spawn function, the timeout) is
// injectable, so a test drives a recording `spawnSyncImpl` and never runs a real service manager.

const { spawnSync } = require('node:child_process');

/** A bounded wait: a `systemctl --user` call must never hang an apply on a wedged manager. */
const DEFAULT_TIMEOUT_MS = 5000;

/**
 * A bounded wait for a `journalctl --user` read: a journal grep is a read of a possibly huge journal,
 * so it is allowed a longer wall-clock than a control call — but never an unbounded one on a wedged
 * manager.
 */
const DEFAULT_JOURNAL_TIMEOUT_MS = 30000;

/** The exec buffer `journalctl --user -o cat` can need: a matched journal is still megabytes of text. */
const DEFAULT_JOURNAL_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * Run `systemctl --user <args...>` and hand back the RAW `spawnSync` result — `{status, stdout, stderr}`
 * on a manager that ran, `{error}` when it could not be launched at all. The caller reads
 * `status`/`stderr`; this seam never throws on a non-zero exit and never parses the output, so one
 * function serves `daemon-reload` and `set-property` alike.
 *
 * @param {string[]} args the argv AFTER the `--user` selector (e.g. `['daemon-reload']`)
 * @param {{spawnSyncImpl?: Function, timeoutMs?: number}} [options]
 * @returns {{status?: number|null, stdout?: string, stderr?: string, error?: Error}}
 */
function systemctlUser(args, { spawnSyncImpl = spawnSync, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return spawnSyncImpl('systemctl', ['--user', ...args], {
    encoding: 'utf8',
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/**
 * Run `journalctl --user <args...>` and hand back the RAW `spawnSync` result — `{status, stdout, stderr}`
 * on a journal that was read, `{error}` when it could not be launched at all. The caller reads
 * `status`/`stdout`; this seam never throws on a non-zero exit and never parses the output, because
 * `journalctl --grep` exits 1 when nothing matches — a non-zero status is data, not a failure.
 *
 * @param {string[]} args the argv AFTER the `--user` selector (e.g. `['-o', 'cat', '--grep', 'x']`)
 * @param {{spawnSyncImpl?: Function, timeoutMs?: number, maxBuffer?: number}} [options]
 * @returns {{status?: number|null, stdout?: string, stderr?: string, error?: Error}}
 */
function journalctlUser(args, {
  spawnSyncImpl = spawnSync,
  timeoutMs = DEFAULT_JOURNAL_TIMEOUT_MS,
  maxBuffer = DEFAULT_JOURNAL_MAX_BUFFER,
} = {}) {
  return spawnSyncImpl('journalctl', ['--user', ...args], {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

module.exports = { systemctlUser, journalctlUser };

'use strict';

// The HUB-SIDE fan-out behind `GET /api/pool/plugins` and the
// `plugin_drift` entry in `GET /api/pool/status`.
//
// One `collect()` fans out over the pool's machine rows IN PARALLEL: the local box's own
// `machine.state` op for the row that is THIS machine, and a per-box peer call (a 4000 ms deadline
// each) for every other. A peer that times out or errors becomes an `Error` entry — the pure diff
// (`./drift.js`) reads that as `unreachable` — while the boxes that DID answer still return. The
// result is the `PoolDrift` view plus its content key.
//
// CACHE, NOT FAN-OUT, ON THE STATUS PATH: `collect()` caches its `PoolDrift` for `cacheMs`
// (30 s), and `cached()` answers the last one with NO I/O. `lib/pool-status.js` reads only `cached()`
// — the status request never dials a box — while the report route calls `collect()`.
//
// Everything is injectable, so the unit test drives a fan-out with no socket, no real clock and no
// timer: `listMachines`, `runSelf`, `callPeer`, `readExpected`, `now`, `setTimeoutFn`/`clearTimeoutFn`,
// `cacheMs`, `peerTimeoutMs` and `selfInstanceId`. The module never throws from `collect()`/`cached()`.

const { computePoolDrift } = require('./drift');

const DEFAULT_CACHE_MS = 30000;
const DEFAULT_PEER_TIMEOUT_MS = 4000;

function _str(value, max = 200) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

/** A machine row's id, by any of its spellings (`instanceId` is the registry's own). */
function _rowId(row) {
  return _str(row && (row.instanceId || row.instance_id || row.machineId), 160);
}

/** A report's own id (`instanceId`, or `machineId` for a hand-built fixture). */
function _reportId(report) {
  if (!report || typeof report !== 'object') return '';
  return _str(report.instanceId === undefined ? report.machineId : report.instanceId, 160);
}

function _namedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** Resolve the self-instance-id dep (a string, or a function read once per collect). Never throws. */
function _resolveSelfId(source) {
  if (!source) return '';
  if (typeof source === 'function') {
    try {
      return _str(source(), 160);
    } catch {
      return ''; // expected: an unreadable identity means "self is unnamed here", never a thrown collect
    }
  }
  return _str(source, 160);
}

/**
 * @param {object} [deps]
 * @param {() => Array<object>} [deps.listMachines]  the pool's machine rows
 * @param {() => Promise<object|null>} [deps.runSelf] the local `machine.state` result (or null)
 * @param {(row: object, opts: {timeoutMs:number, machineId:string}) => Promise<object>} [deps.callPeer]
 *        one peer's `machine.state` result; a rejection/timeout is `unreachable`
 * @param {() => ({value:*, rev:*}|null)} [deps.readExpected] the register's `{ value, rev }`
 * @param {() => number} [deps.now]
 * @param {Function} [deps.setTimeoutFn]
 * @param {Function} [deps.clearTimeoutFn]
 * @param {string|Function} [deps.selfInstanceId]
 * @param {() => Array<object>} [deps.listHarnessPlugins]  the plugin-host harness contributions
 * @param {number} [deps.cacheMs=30000]
 * @param {number} [deps.peerTimeoutMs=4000]
 */
function createPluginCollector(deps = {}) {
  const source = deps && typeof deps === 'object' ? deps : {};
  const listMachines = typeof source.listMachines === 'function' ? source.listMachines : () => [];
  const runSelf = typeof source.runSelf === 'function' ? source.runSelf : async () => null;
  const callPeer = typeof source.callPeer === 'function' ? source.callPeer : null;
  const readExpected = typeof source.readExpected === 'function' ? source.readExpected : () => null;
  const now = typeof source.now === 'function' ? source.now : () => Date.now();
  const setTimeoutFn = typeof source.setTimeoutFn === 'function' ? source.setTimeoutFn : setTimeout;
  const clearTimeoutFn = typeof source.clearTimeoutFn === 'function' ? source.clearTimeoutFn : clearTimeout;
  const cacheMs = Number.isFinite(source.cacheMs) && source.cacheMs >= 0 ? source.cacheMs : DEFAULT_CACHE_MS;
  const peerTimeoutMs = Number.isFinite(source.peerTimeoutMs) && source.peerTimeoutMs > 0
    ? source.peerTimeoutMs
    : DEFAULT_PEER_TIMEOUT_MS;
  const selfInstanceId = source.selfInstanceId;
  // The plugin-host `listHarnessPlugins()` seam. Grouped with the register read because both
  // feed the effective expected harness set; an injected fake lets the unit test pass its own list.
  const listHarnessPlugins = source.listHarnessPlugins;

  let cachedDrift = null;
  let cachedAt = 0;

  function _rows() {
    try {
      const rows = listMachines();
      return Array.isArray(rows) ? rows : [];
    } catch {
      return []; // expected: an unreadable catalog reads as "no boxes", never a thrown collect
    }
  }

  /** The register value + rev. `readExpected` answers `{ value, rev }` (the adapter store is not read). */
  function _expectedPair() {
    let read = null;
    try {
      read = readExpected();
    } catch {
      read = null; // expected: an unreadable register is "no expectation set", never a thrown collect
    }
    if (!read || typeof read !== 'object') return { value: null, rev: null };
    return {
      value: read.value === undefined ? null : read.value,
      rev: read.rev === undefined ? null : read.rev,
    };
  }

  /** Run the local op once. A null/throw becomes an Error so the diff reads the box as unreachable. */
  async function _selfReport() {
    try {
      const report = await runSelf();
      if (report === undefined || report === null) {
        return _namedError('machine_unreachable', 'the local machine.state returned no report');
      }
      return report;
    } catch (error) {
      return error instanceof Error ? error : _namedError('machine_unreachable', 'the local machine.state failed');
    }
  }

  /**
   * One peer's report, bounded by `peerTimeoutMs`. The timer is part of the collector (not left to
   * `callPeer`), so a peer that never answers is observed as a timeout here even with a stubbed call.
   */
  function _peerReport(row, machineId) {
    if (typeof callPeer !== 'function') {
      return Promise.resolve(_namedError('machine_unreachable', `'${machineId}' is unreachable`));
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      let timer = null;
      try {
        timer = setTimeoutFn(() => finish(_namedError('machine_timeout', `'${machineId}' did not answer within ${peerTimeoutMs}ms`)), peerTimeoutMs);
        if (timer && typeof timer.unref === 'function') timer.unref();
      } catch {
        timer = null; // expected: a timer that cannot arm still runs the call and resolves below
      }
      Promise.resolve()
        .then(() => callPeer(row, { timeoutMs: peerTimeoutMs, machineId }))
        .then(
          (report) => {
            if (timer) clearTimeoutFn(timer);
            finish(report === undefined || report === null
              ? _namedError('machine_unreachable', `'${machineId}' returned no report`)
              : report);
          },
          (error) => {
            if (timer) clearTimeoutFn(timer);
            finish(error instanceof Error ? error : _namedError('machine_unreachable', `'${machineId}' is unreachable`));
          },
        );
    });
  }

  /**
   * Fan out over the pool's boxes and diff against the register. Serves the 30 s cache unless
   * `force` is set. The self box is always reported: the row that names THIS machine runs the local
   * op, and when no row names it the local op still contributes its own box.
   */
  async function collect({ force = false } = {}) {
    const at = now();
    if (!force && cachedDrift && at - cachedAt < cacheMs) return cachedDrift;

    const { value: expectedValue, rev } = _expectedPair();
    const rows = _rows();
    let selfId = _resolveSelfId(selfInstanceId);
    let selfReport = null;
    let selfSettled = false;

    // Without an injected identity, learn self by running the local op FIRST (a cheap in-process
    // read), so the self row is never dialled as a peer.
    if (!selfId) {
      selfReport = await _selfReport();
      selfSettled = true;
      selfId = _reportId(selfReport);
    }

    const reports = new Map();
    const tasks = [];
    for (const row of rows) {
      const id = _rowId(row);
      if (!id || (selfId && id === selfId)) continue;
      tasks.push(_peerReport(row, id).then((report) => { reports.set(id, report); }));
    }
    if (!selfSettled) tasks.push(_selfReport().then((report) => { selfReport = report; }));
    await Promise.all(tasks);

    const selfKey = selfId || _reportId(selfReport);
    if (selfKey) reports.set(selfKey, selfReport);

    const drift = computePoolDrift(expectedValue, reports, { rev, listHarnessPlugins });
    cachedDrift = drift;
    cachedAt = at;
    return drift;
  }

  /** The last collected `PoolDrift`, or null. NO I/O — the status path reads only this. */
  function cached() {
    return cachedDrift;
  }

  /** THAT box's `machine.state` result, or null (self → the local op; a peer → one bounded call). */
  async function fetchMachineReport(machineId) {
    const id = _str(machineId, 160);
    if (!id) return null;
    const selfId = _resolveSelfId(selfInstanceId);
    if (selfId && id === selfId) {
      const report = await _selfReport();
      return report instanceof Error ? null : report;
    }
    const row = _rows().find((candidate) => _rowId(candidate) === id);
    if (!row) return null;
    const report = await _peerReport(row, id);
    return report instanceof Error ? null : report;
  }

  return { collect, cached, fetchMachineReport };
}

// ---- the process singleton the status path reads (server/init/09.js sets it) ----------------------
//
// lib/pool-status.js must answer `GET /api/pool/status` from the cache with no fan-out, and it takes
// its own dependencies lazily (`_defaults()`), so the one collector the boot built is published here
// and read lazily. An unset singleton reads as null — no collector, no `plugin_drift` problem.

let _shared = null;

/** Publish the process's collector (server/init/09.js). Returns the value stored. */
function setSharedCollector(collector) {
  _shared = collector && typeof collector.cached === 'function' ? collector : null;
  return _shared;
}

/** The process's collector, or null when none was published (a bare unit harness, an early boot). */
function sharedCollector() {
  return _shared;
}

function _resetSharedForTests() {
  _shared = null;
}

module.exports = {
  DEFAULT_CACHE_MS,
  DEFAULT_PEER_TIMEOUT_MS,
  createPluginCollector,
  setSharedCollector,
  sharedCollector,
  _resetSharedForTests,
};

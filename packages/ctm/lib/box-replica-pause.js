'use strict';

// The runtime PAUSE switch for the box database replica, persisted WITHOUT a CTM restart.
//
// WHY. The replica pass (lib/box-replica-source.js#runReplicaPass, scheduled by lib/box-replica-client.js)
// was switched only by the env flag MEMDA_BOX_DB_REPLICA (default ON), so turning it off needed env + a
// CTM restart. In production a box pushed GBs through a metered relay and the only remedy was env +
// restart. This module is the persisted, restart-free half of that switch: one small JSON file in the
// data dir that the box-side gate (lib/box-replica-source.js#replicaPassEnabled) consults.
//
// CACHE, NEVER A SYNC READ. `replicaPassEnabled()` is a SYNCHRONOUS gate run on the MAIN thread, so it
// must never touch the filesystem (a `fs.readFileSync` there is exactly what lib/main-thread-lint.js
// refuses). This module therefore keeps ONE in-memory cache `{paused, reason, at}` and refreshes it
// ASYNCHRONOUSLY (`fs.promises.readFile`):
//   * once on module load (a kick-off refresh),
//   * on a light UNREF'D timer (REFRESH_INTERVAL_MS) — so a pause written by ANOTHER process is picked up
//     within one interval — and
//   * immediately after `writeReplicaPause` (the writer's own process sees its own write at once).
// `replicaPauseState()` is the synchronous cache read the gate uses; `refreshReplicaPause()` is the
// Promise a caller (or a test) awaits for fresh state. There is no synchronous filesystem call anywhere
// in this module, so no exemption ledger entry is needed.
//
// PRECEDENT (lib/agent-cli-prefs.js). A data-dir JSON file read tolerantly — an absent, unreadable or
// garbled file is "nothing is paused", never a throw, and a garbled file is reported ONCE — and written
// temp-then-rename so a crash mid-write can never leave a truncated file a later read would misread.
//
// SHAPE. `<dataDir>/box-replica-pause.json` = `{ "paused": true, "reason": "<text>", "at": <ms> }`. Only
// `paused === true` pauses; absent file, invalid JSON, a non-object value and `paused` not exactly true
// are all "not paused" — the DEFAULT IS ENABLED, exactly as lib/agent-cli-prefs.js defaults to
// "nothing is disabled" ("Unknown != Dead").

const fs = require('node:fs');
const path = require('node:path');
const { renameReplace } = require('@memda/shared/platform/fs-replace.js');
const { getDataDir } = require('./data-dir');

const PAUSE_FILENAME = 'box-replica-pause.json';
// The refresh cadence for the unref'd timer: a pause written by another process is picked up within this
// long. Light enough to be free (one small file every 30 s), fast enough that an owner's switch is felt.
const REFRESH_INTERVAL_MS = 30_000;

/** The canonical "not paused" state, as a fresh object each time (never share a mutable singleton). */
function _notPaused() {
  return { paused: false, reason: '', at: 0 };
}

// THE ONE piece of state this module keeps: the last successfully-read (or just-written) pause state.
let _cache = _notPaused();
// The data dir the cache follows. `null` means the canonical CTM data dir (lib/data-dir.js). An explicit
// `refreshReplicaPause({dataDir})` pins it, so a later timer tick follows the SAME dir rather than
// silently falling back to the canonical one.
let _activeDataDir = null;
// A monotonic sequence so only the LATEST-initiated refresh may write the cache: a slow kick-off read
// can never clobber the state a newer explicit refresh (or a write) has already published.
let _refreshSeq = 0;
// The one "we already said this file is garbled" marker: the signature (path + raw bytes) of the last
// garbled read we warned about. "Once" is per distinct bad content, so a tick every 30 s warns once, and
// a file that CHANGES to a new garbled state is reported again.
let _lastGarbledSignature = '';
// The unref'd refresh timer, started on module load; stoppable for tests via stopReplicaPauseTimer().
let _timer = null;

/** The pause file path for `dataDir` (default the pinned dir, else the canonical CTM data dir). */
function pauseFileFor({ dataDir } = {}) {
  return path.join(dataDir || _activeDataDir || getDataDir(), PAUSE_FILENAME);
}

/** Report a garbled pause file ONCE per distinct content, through `warn` (default console.warn). */
function _warnGarbled(file, raw, warn) {
  const signature = `${file}\u0000${raw}`;
  if (signature === _lastGarbledSignature) return;
  _lastGarbledSignature = signature;
  const sink = typeof warn === 'function' ? warn : console.warn;
  try {
    sink(`[box-replica] pause file is not a JSON object at ${file}; treating the replica as NOT paused`);
  } catch {
    // expected: a log sink fault costs only the console line -- the tolerant read has already answered
  }
}

/** Map a parsed JSON value to a pause state. A non-object (or an array) is garbled ⇒ "not paused". */
function _stateFromParsed(parsed, file, raw, warn) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    _warnGarbled(file, raw, warn);
    return _notPaused();
  }
  const at = Number(parsed.at);
  return {
    paused: parsed.paused === true,
    reason: parsed.reason == null ? '' : String(parsed.reason),
    at: Number.isFinite(at) && at > 0 ? Math.trunc(at) : 0,
  };
}

/**
 * Read the pause file ASYNCHRONOUSLY and publish it to the cache. NEVER rejects (an absent/unreadable
 * file is "not paused"); a garbled file is reported ONCE through `warn`. Resolves to the current cache.
 *
 * @param {{dataDir?: string, warn?: Function}} [opts]
 * @returns {Promise<{paused: boolean, reason: string, at: number}>}
 */
async function refreshReplicaPause({ dataDir, warn } = {}) {
  if (dataDir) _activeDataDir = dataDir;
  const seq = ++_refreshSeq;
  const file = pauseFileFor();
  let raw;
  try {
    raw = await fs.promises.readFile(file, 'utf8');
  } catch {
    // expected: no pause file / unreadable is "not paused"
    if (seq === _refreshSeq) _cache = _notPaused();
    return replicaPauseState();
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    _warnGarbled(file, raw, warn);
    if (seq === _refreshSeq) _cache = _notPaused();
    return replicaPauseState();
  }
  const next = _stateFromParsed(parsed, file, raw, warn);
  if (seq === _refreshSeq) _cache = next; // a newer refresh/write already published ⇒ keep ITS state
  return replicaPauseState();
}

/**
 * The cached pause state — SYNCHRONOUS, filesystem-free, for the main-thread gate
 * (lib/box-replica-source.js#replicaPassEnabled) and the reason-wiring caller
 * (lib/box-replica-client.js `evaluateBoxReplicaGate`). Returns a COPY so a caller cannot mutate the
 * cache. Uses the most recent refresh (module-load kick-off, timer tick, explicit call, or a write).
 *
 * @returns {{paused: boolean, reason: string, at: number}}
 */
function replicaPauseState() {
  return { paused: _cache.paused, reason: _cache.reason, at: _cache.at };
}

/** A clock value in ms: `now` may be a function or a number; anything unparsable degrades to Date.now(). */
function _nowMs(now) {
  try {
    const value = Number(typeof now === 'function' ? now() : (now === undefined ? Date.now() : now));
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : Date.now();
  } catch {
    return Date.now(); // expected: a throwing injected clock degrades to the wall clock
  }
}

/**
 * Persist the pause state, atomically (tmp file in the same directory, then renameReplace — the same
 * write seam lib/agent-cli-prefs.js#setAgentEnabled uses), and publish it to the cache IMMEDIATELY so the
 * writing process sees its own change without waiting for a refresh. Resolves to the written state. A
 * write that could not be persisted REJECTS (after logging): the caller must surface it and never report
 * a switch that did not take effect.
 *
 * @param {{dataDir?: string, paused?: boolean, reason?: string, now?: (() => number)|number}} [opts]
 * @returns {Promise<{paused: boolean, reason: string, at: number}>}
 */
async function writeReplicaPause({ dataDir, paused = false, reason = '', now } = {}) {
  if (dataDir) _activeDataDir = dataDir;
  const file = pauseFileFor();
  const payload = { paused: paused === true, reason: reason == null ? '' : String(reason), at: _nowMs(now) };
  const dir = path.dirname(file);
  const temp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now().toString(36)}.tmp`);
  try {
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(temp, `${JSON.stringify(payload, null, 2)}\n`);
    await renameReplace(temp, file, { fs });
  } catch (error) {
    console.error('[box-replica-pause] failed to write the pause file:', error.message);
    try { await fs.promises.unlink(temp); } catch { /* expected: the temp file was never created, or is already renamed away */ }
    throw error; // RETHROW: a pause that did not persist must reach the caller as a failure
  }
  // Publish at once, and invalidate any in-flight refresh so it cannot clobber this write.
  _cache = payload;
  _refreshSeq += 1;
  return { ...payload };
}

/** One timer tick: refresh off the pinned/canonical dir; a read fault keeps the last good cache. */
function _tick() {
  refreshReplicaPause().catch(() => { /* expected: a transient read fault keeps the last good cache */ });
}

/**
 * Start the unref'd refresh timer (idempotent). Called on module load; exported so a caller can restart
 * it after stopReplicaPauseTimer(). `unref()` means the timer never keeps the process alive.
 *
 * @param {{intervalMs?: number}} [opts]
 * @returns {NodeJS.Timeout}
 */
function startReplicaPauseTimer({ intervalMs = REFRESH_INTERVAL_MS } = {}) {
  if (_timer) return _timer;
  const period = Math.max(1000, Number(intervalMs) || REFRESH_INTERVAL_MS);
  _timer = setInterval(_tick, period);
  if (typeof _timer.unref === 'function') _timer.unref();
  return _timer;
}

/** Stop the refresh timer (idempotent). Exported so a test can leave no live handle behind. */
function stopReplicaPauseTimer() {
  if (_timer) {
    clearInterval(_timer);
    _timer = null;
  }
}

/**
 * Test seam: stop the timer, drop the cache to "not paused", unpin the data dir and invalidate any
 * in-flight refresh, so one test's pause state cannot leak into the next.
 */
function _resetReplicaPauseForTests() {
  stopReplicaPauseTimer();
  _refreshSeq += 1; // invalidate any refresh already in flight
  _cache = _notPaused();
  _activeDataDir = null;
  _lastGarbledSignature = '';
}

// Kick off the refresh cycle on module load: an immediate async read (so the cache is fresh within a
// tick) and the unref'd timer. Wrapped so a restricted environment without timers cannot fail a load.
try {
  startReplicaPauseTimer();
  refreshReplicaPause().catch(() => { /* expected: a missing/garbled initial read is "not paused" */ });
} catch {
  // expected: no timer support -- the gate falls back to the default "not paused" cache
}

module.exports = {
  PAUSE_FILENAME,
  REFRESH_INTERVAL_MS,
  pauseFileFor,
  refreshReplicaPause,
  replicaPauseState,
  writeReplicaPause,
  startReplicaPauseTimer,
  stopReplicaPauseTimer,
  _resetReplicaPauseForTests,
};

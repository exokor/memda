'use strict';

// The two hook facts the unblock ladder cannot get from the
// status ledger — "did a tool call RETURNED for this session, and when" (the cheapest progress
// evidence) and "is this session repeating the SAME failing call" (the loop rung).
//
// WHY IN MEMORY, AND WHY BOUNDED. The facts are a diagnostic ring, never a record: the durable
// progress evidence is `oneoff_attempts.progress_at` (lib/oneoff/ledger.js), which the reaper writes
// from these facts each tick. So nothing here survives a CTM restart — the ladder then reads the
// attempt's own `progress_at`, which is the honest state, and the loop ring refills from the next
// failures. The store keeps at most MAX_SESSIONS sessions (LRU by last touch) and at most
// MAX_FAILURES failures per session, and it keeps a session ONLY while it has an open ledger row
// (`isTracked`), so a box with 400 human sessions holds facts for the handful of one-off attempts.
//
// NO NEW HOOK KINDS. The feed is lib/api/ingress.js#handleClaudeHook, on the PostToolUse /
// PostToolUseFailure / stop routes CTM already receives; the digests are sha256 over a stable JSON of
// the tool input / the error text, first 16 hex — never the raw payload, so no command text or file
// content is retained here (the same rule bin/claude-hook.js already keeps on the wire).
//
// Nothing in this module writes a table, an event row or a prompt.

const crypto = require('node:crypto');

const DEFAULT_MAX_SESSIONS = 256;
const DEFAULT_MAX_FAILURES = 8;
/** A StopFailure payload is recorded verbatim, bounded — an oversized error is truncated JSON. */
const DEFAULT_MAX_ERROR_BYTES = 2048;
/** The shared store's tracked-verdict memo: a hook storm must not turn into a SQL read per call. */
const TRACKED_TTL_MS = 30_000;

function stringOf(value) {
  return value === undefined || value === null ? '' : String(value);
}

function intOf(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.trunc(number) : fallback;
}

/**
 * A stable JSON rendering of `value`: object keys are sorted at every level so the same tool input
 * hashes the same way whatever order the provider serialised it in. Depth- and size-tolerant: a
 * cyclic or unserialisable value falls back to its string form rather than throwing on a hook path.
 */
function stableJson(value, depth = 0, seen = null) {
  if (value === null || value === undefined) return 'null';
  const type = typeof value;
  if (type !== 'object') return JSON.stringify(type === 'bigint' ? String(value) : value);
  if (depth > 6) return '"…"';
  const seenSet = seen || new Set();
  if (seenSet.has(value)) return '"…"';
  seenSet.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => stableJson(item, depth + 1, seenSet)).join(',')}]`;
    }
    const keys = Object.keys(value).sort();
    const parts = keys.map((key) => `${JSON.stringify(key)}:${stableJson(value[key], depth + 1, seenSet)}`);
    return `{${parts.join(',')}}`;
  } catch {
    // HANDLE: a getter that throws (or a Proxy) still has to yield a digest — the ladder only groups
    // failures by it, and a constant digest for one unreadable input is the honest answer.
    return '"[unserialisable]"';
  } finally {
    seenSet.delete(value);
  }
}

/** sha256 of a stable JSON of `value` / of the error text, first 16 lowercase hex. */
function digestOf(value) {
  const text = typeof value === 'string' ? value : stableJson(value);
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}

/** The StopFailure error object, verbatim when it fits, otherwise bounded JSON text. */
function boundedError(error, maxBytes = DEFAULT_MAX_ERROR_BYTES) {
  if (error === undefined || error === null) return null;
  if (typeof error === 'string') return error.length > maxBytes ? `${error.slice(0, maxBytes)}…` : error;
  let text;
  try {
    text = JSON.stringify(error);
  } catch {
    // HANDLE: a cyclic/unserialisable error object is recorded by its string form; the ladder reads
    // only `at` from this record, so nothing downstream depends on the shape.
    text = String(error);
  }
  if (text === undefined) return String(error);
  return text.length > maxBytes ? `${text.slice(0, maxBytes)}…` : JSON.parse(text);
}

function emptyFacts() {
  return { lastToolReturnAt: 0, failures: [], lastStopFailure: null };
}

/**
 * The hook-fact store.
 *
 * @param {object} [deps]
 * @param {Function} [deps.isTracked] `(ctmSessionId) => boolean` — "does this session have an open
 *   one-off ledger row?". A store built WITHOUT one keeps every session it is told about (bounded),
 *   which is what a test wants; production wiring passes the ledger read (see `facts()` below).
 * @param {number} [deps.maxSessions] the LRU bound (default 256).
 * @param {number} [deps.maxFailures] the failure-ring bound (default 8).
 * @param {number} [deps.maxErrorBytes] the StopFailure error bound (default 2 KB).
 * @returns {{noteToolReturn: Function, noteToolFailure: Function, noteStopFailure: Function,
 *            read: Function, size: Function, clear: Function, isTrackedNow: Function}}
 */
function createHookFacts({
  isTracked = null,
  maxSessions = DEFAULT_MAX_SESSIONS,
  maxFailures = DEFAULT_MAX_FAILURES,
  maxErrorBytes = DEFAULT_MAX_ERROR_BYTES,
} = {}) {
  // Named `kept`, not `sessions`: bin/session-access-lint.js counts the raw-TEXT pattern
  // `sessions.get(` / `.set(` / `.delete(` / `.has(` per file, and this is a private store, not CTM's
  // session map (the lint documents that limitation itself).
  const kept = new Map();
  const tracked = typeof isTracked === 'function' ? isTracked : null;
  const limit = Math.max(1, intOf(maxSessions, DEFAULT_MAX_SESSIONS));
  const failureLimit = Math.max(1, intOf(maxFailures, DEFAULT_MAX_FAILURES));

  /** The caller's predicate, read SAFE: an unreadable ledger row keeps nothing (never a throw). */
  function isTrackedNow(ctmSessionId) {
    if (!tracked) return true;
    try {
      return tracked(ctmSessionId) === true;
    } catch {
      // expected: an unreadable ledger read is "not tracked" — the store is additive bookkeeping and
      // must never fail the hook that feeds it
      return false;
    }
  }

  /** The entry for `id`, creating it and touching the LRU — or null when the session is not tracked. */
  function entryFor(ctmSessionId) {
    const id = stringOf(ctmSessionId);
    if (!id) return null;
    if (!isTrackedNow(id)) return null;
    let entry = kept.get(id);
    if (entry) {
      kept.delete(id); // re-insert: Map iteration order is the LRU order
    } else {
      entry = emptyFacts();
    }
    kept.set(id, entry);
    while (kept.size > limit) {
      const oldest = kept.keys().next();
      if (oldest.done) break;
      kept.delete(oldest.value);
    }
    return entry;
  }

  /** A tool call RETURNED for this session. */
  function noteToolReturn(ctmSessionId, at = Date.now()) {
    const entry = entryFor(ctmSessionId);
    if (!entry) return null;
    entry.lastToolReturnAt = Math.max(entry.lastToolReturnAt, intOf(at, Date.now()));
    return entry.lastToolReturnAt;
  }

  /**
   * The loop rung: one FAILED tool call. Only the digests are kept — `tool` names the tool for the
   * reason text, `inputDigest`/`errorDigest` are what make two failures "the same" failing step.
   */
  function noteToolFailure(ctmSessionId, { tool = '', inputDigest = '', errorDigest = '', at = Date.now() } = {}) {
    const entry = entryFor(ctmSessionId);
    if (!entry) return null;
    const record = {
      tool: stringOf(tool),
      inputDigest: stringOf(inputDigest),
      errorDigest: stringOf(errorDigest),
      at: intOf(at, Date.now()),
    };
    entry.failures.push(record);
    if (entry.failures.length > failureLimit) entry.failures.splice(0, entry.failures.length - failureLimit);
    return record;
  }

  /** The provider-error row: the turn ended on a provider error (recorded verbatim, bounded). */
  function noteStopFailure(ctmSessionId, { hookEventName = 'StopFailure', error = null, at = Date.now() } = {}) {
    const entry = entryFor(ctmSessionId);
    if (!entry) return null;
    const record = {
      hookEventName: stringOf(hookEventName) || 'StopFailure',
      error: boundedError(error, maxErrorBytes),
      at: intOf(at, Date.now()),
    };
    entry.lastStopFailure = record;
    return record;
  }

  /**
   * Everything the ladder asks about one session. A session with no facts reads the EMPTY record —
   * never null, never a throw: "no evidence" and "no session" must look the same to a caller that
   * only wants to know whether a nudge is due.
   * @returns {{lastToolReturnAt: number, failures: object[], lastStopFailure: object|null}}
   */
  function read(ctmSessionId) {
    const id = stringOf(ctmSessionId);
    const entry = id ? kept.get(id) : null;
    if (!entry) return emptyFacts();
    kept.delete(id);
    kept.set(id, entry); // read = use (LRU)
    return {
      lastToolReturnAt: intOf(entry.lastToolReturnAt, 0),
      failures: entry.failures.map((failure) => ({ ...failure })),
      lastStopFailure: entry.lastStopFailure ? { ...entry.lastStopFailure } : null,
    };
  }

  return {
    noteToolReturn,
    noteToolFailure,
    noteStopFailure,
    read,
    size: () => kept.size,
    clear: () => kept.clear(),
    isTrackedNow,
  };
}

// ── the process's shared store ───────────────────────────────────────────────────────────────────
//
// ONE store per CTM process, because there is one hook ingress and one reaper. Its `isTracked` is the
// ledger read (an OPEN row only, the states below), memoised for TRACKED_TTL_MS so a tool-call storm in
// some unrelated session costs a map hit rather than a SQL read.

let _facts = null;
let _ledger = null;
let _trackedMemo = new Map();

/** The core handle, resolved lazily (lib/api/fleet.js's `_coreHandle` pattern) — never at require time. */
function coreLedger() {
  if (_ledger) return _ledger;
  try {
    const { createOneOffLedger } = require('./ledger');
    const dbModule = require('../../db');
    const db = dbModule && typeof dbModule.getDomainDb === 'function'
      ? dbModule.getDomainDb('core')
      : (dbModule ? dbModule.getDb() : null);
    if (!db) return null;
    _ledger = createOneOffLedger({ db });
  } catch (error) {
    // REPORT: the facts store is optional bookkeeping; a process that cannot build a ledger simply
    // keeps nothing (`isTracked` below answers false) and the ladder falls back to the reaper's other
    // progress evidence.
    console.warn(`[oneoff] hook facts have no ledger to filter by: ${(error && error.message) || error}`);
    return null;
  }
  return _ledger;
}

/** "Does this session have an OPEN one-off ledger row?" — memoised, LRU-bounded. */
function isTrackedByLedger(ctmSessionId) {
  const id = stringOf(ctmSessionId);
  if (!id) return false;
  const cached = _trackedMemo.get(id);
  if (cached && Date.now() - cached.at < TRACKED_TTL_MS) return cached.ok;
  let ok = false;
  try {
    const ledger = coreLedger();
    const row = ledger ? ledger.bySession(id) : null;
    ok = Boolean(row) && ['spawning', 'running', 'ending'].includes(stringOf(row.state));
  } catch {
    // expected: an unreadable ledger reads as "not tracked" — see isTrackedNow above
    ok = false;
  }
  _trackedMemo.set(id, { at: Date.now(), ok });
  if (_trackedMemo.size > DEFAULT_MAX_SESSIONS) {
    const oldest = _trackedMemo.keys().next();
    if (!oldest.done) _trackedMemo.delete(oldest.value);
  }
  return ok;
}

/** The process's ONE hook-fact store (built on first use). */
function facts() {
  if (_facts) return _facts;
  _facts = createHookFacts({ isTracked: isTrackedByLedger });
  return _facts;
}

/** Test seam: forget the shared store, the resolved ledger and the tracked memo. */
function _resetForTests() {
  _facts = null;
  _ledger = null;
  _trackedMemo = new Map();
}

module.exports = {
  createHookFacts,
  facts,
  digestOf,
  stableJson,
  boundedError,
  DEFAULT_MAX_SESSIONS,
  DEFAULT_MAX_FAILURES,
  DEFAULT_MAX_ERROR_BYTES,
  _resetForTests,
};

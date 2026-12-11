'use strict';

// The ONE harness the writing-rules job and the daily claim loop share.
//
// SCOPE DECISION. A full port of the writing steps into `runClaimLoop`
// is OUT OF SCOPE. Writing keeps its own job name, descriptor, schedule, rows and every step that has
// no claim equivalent (the model-driven maintain step, wording candidates and their held-out
// re-verification, legacy retirement, the set evaluation). What the two jobs SHARE is the primitives
// below — one way to decide "inputs unchanged", one way to decide that a learned statement restates an
// owner statement, and one run-record shape — plus the ONE claim-domain registry
// (`memory/claim-domains.js`, where a `writing` domain is registered). `runClaimLoop` SKIPS every
// registered domain whose `noteType` is not `'claim'`; the `writing` domain it skips runs on its own
// job (`memory/writing-rules.js#refreshWritingRules`, `#writingRulesJobDescriptor`).
//
// KV ENCODING. Both jobs store a kv value as `JSON.stringify(value)` under a plain string key
// and read it back by parsing the stored JSON string: the writing job through the raw `{getKv, setKv}`
// pair of its `defaultKvStore`, the claim loop through the `{get, set}` JSON pair `_jsonKv` wraps that
// same store into. These helpers accept EITHER shape, so a checkpoint written by either job before this
// module existed — `writing-rules:input:<surface>`'s object, `claim-loop:input:<domain>`'s fingerprint
// string — still reads as unchanged.

const { normaliseStatement } = require('../brain/agent-memory-writing');

// ── small local helpers ───────────────────────────────────────────────────────────────────────────
function _isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Recursively key-sorted JSON, so object key order never decides a comparison.
function _canonical(value) {
  if (Array.isArray(value)) return `[${value.map(_canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${_canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

/**
 * Wrap a raw kv store (`{getKv, setKv}` — values stored as JSON strings) as the jobs' own JSON helpers
 * (`{get, set}`). A store handed in already in the `{get, set}` shape is used as-is, so a test can
 * inject a Map-backed double directly.
 */
function _jsonKv(store) {
  if (store && typeof store.get === 'function' && typeof store.set === 'function') return store;
  const raw = store || {};
  return {
    get(key) {
      let value;
      try {
        value = typeof raw.getKv === 'function' ? raw.getKv(key) : null;
      } catch {
        return null; // expected: a brain without kv_store (bootstrap) has no checkpoint yet
      }
      if (value === null || value === undefined || value === '') return null;
      if (typeof value === 'object') return value;
      try {
        return JSON.parse(String(value));
      } catch {
        return null; // expected: a malformed kv document is treated as absent, never a crash
      }
    },
    set(key, value) {
      if (typeof raw.setKv !== 'function') {
        throw new Error('claim-harness: the kv store has no setKv write');
      }
      raw.setKv(key, JSON.stringify(value));
    },
  };
}

// ── the checkpoint ────────────────────────────────────────────────────────────────────────────────
/**
 * The value stored under `key`, decoded exactly as both jobs store it: a JSON string, or a value
 * already in the store's own object form. `null` when nothing (or nothing parseable) is stored.
 *
 * @param {object} kv the raw `{getKv, setKv}` pair, or the jobs' own `{get, set}` JSON pair
 * @param {string} key
 * @returns {*} the stored value, or null
 */
function readCheckpoint(kv, key) {
  return _jsonKv(kv).get(key);
}

/**
 * Step 1 — are the two checkpoint values the same input? Deep, key-order-independent equality of
 * two plain objects (the writing job's checkpoint is one), and plain `===` equality for the claim
 * loop's fingerprint string. `undefined` and `null` are the same value (an absent checkpoint).
 *
 * @param {*} previous the stored value
 * @param {*} current this run's value
 * @returns {boolean}
 */
function checkpointUnchanged(previous, current) {
  return _canonical(previous) === _canonical(current);
}

/**
 * Step 1 — store `value` under `key` in the one kv encoding. A failed checkpoint write is logged
 * and never fatal: the work the checkpoint records already happened.
 *
 * @param {object} kv the raw `{getKv, setKv}` pair, or the jobs' own `{get, set}` JSON pair
 * @param {string} key
 * @param {*} value
 * @param {{warn?:Function}} [log]
 * @param {string} [label='claim-harness'] the log prefix the calling job wants on a failed write
 */
function writeCheckpoint(kv, key, value, log, label = 'claim-harness') {
  try {
    _jsonKv(kv).set(key, value);
  } catch (err) {
    // REPORT: a failed checkpoint write is logged and never fatal — the work already happened.
    if (log && typeof log.warn === 'function') {
      log.warn(`[${label}] checkpoint write failed: ${err && err.message ? err.message : err}`);
    }
  }
}

// ── the "restates" decision ───────────────────────────────────────────────────────────────────────
/** The statement a stated note restates: its `summary`, or its `text` (a caller's plain text view). */
function _statementOf(note) {
  if (typeof note === 'string') return note;
  if (!_isPlainObject(note)) return '';
  if (typeof note.summary === 'string') return note.summary;
  return typeof note.text === 'string' ? note.text : '';
}

/**
 * The ONE "a learned statement restates an owner statement" decision. Returns the
 * FIRST entry of `stated` whose statement it restates, or null.
 *
 * THE TWO CALLERS DIFFER IN ONE RESPECT, and that difference is passed in rather than re-decided here:
 * the claim loop only counts a stated claim in the SAME SITUATION (`applies_when`) — pass
 * `situationOf` + `candidateSituation` + `sameSituation` to require it — while the writing job's
 * maintenance compares the statements alone, its read already scoped to one surface (
 * `writing-rules.js`'s `same_as_stated`). Neither caller's decision is changed by sharing this.
 *
 * @param {{candidateText?:string, stated?:object[], normalise?:Function,
 *   situationOf?:(note:object)=>object, candidateSituation?:object,
 *   sameSituation?:(a:object, b:object)=>boolean}} args
 * @returns {object|null} the stated note it restates, or null
 */
function restatesStated({
  candidateText = '', stated = [], normalise = normaliseStatement,
  situationOf = null, candidateSituation = undefined, sameSituation = null,
} = {}) {
  const target = normalise(candidateText);
  const situationGate = typeof sameSituation === 'function' && typeof situationOf === 'function';
  for (const note of Array.isArray(stated) ? stated : []) {
    if (!_isPlainObject(note)) continue;
    if (situationGate && !sameSituation(situationOf(note), candidateSituation)) continue;
    if (normalise(_statementOf(note)) === target) return note;
  }
  return null;
}

// ── the run record ────────────────────────────────────────────────────────────────────────────────
/**
 * Step 5 — the ONE run-record shape: the run's ISO `at`, then the caller's own counts-only units
 * under the caller's own top-level keys. `at` is the record's own stamp and can never be overridden by
 * a unit. Record KEY ORDER is the caller's unit order, so a stored record is byte-identical to the one
 * the job built inline before this module existed.
 *
 * @param {{at:string, units?:object}} args
 * @returns {object} `{ at, ...units }`
 */
function runRecord({ at, units = {} } = {}) {
  const record = { at };
  for (const [key, value] of Object.entries(_isPlainObject(units) ? units : {})) {
    if (key === 'at') continue;
    record[key] = value;
  }
  return record;
}

module.exports = {
  readCheckpoint,
  checkpointUnchanged,
  writeCheckpoint,
  restatesStated,
  runRecord,
};

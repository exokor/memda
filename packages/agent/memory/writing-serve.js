'use strict';

// The SERVE GATE for learned writing rules.
//
// A learned rule (`origin: 'summarized'`) reaches a draft only while its surface's latest serve
// record says `serve: true` AND that record's `rules_fp` equals the fingerprint of the surface's
// CURRENT active learned rules. A stated rule (`origin: 'stated'`, the owner's own words) is
// always served. With no record, learned rules are withheld. The record is written by the daily job
// from a `split: 'validation'` eval; it carries numbers and labels only, never rule text.
//
// This is a LEAF module on purpose: it requires nothing from `memory/writing-pack.js` or
// `memory/writing-rules.js`, so both can require it without a cycle. The pack READS with a plain
// brain/sqlite handle (`db`); the job WRITES through its `kv` shim (`{ setKv }` →
// `brainWrite('setKv')`, the same write owner as `writeCheckpoint`), so a record never takes a raw
// write on the read handle. The kv value is the one encoding the writing jobs use (`JSON.stringify`
// under a plain key — memory/claim-harness.js), read here either through a raw kv store (`{getKv}` /
// `{get}`) or, as the pack has it, straight from the `kv_store` table that `brain.getKv` reads.

const crypto = require('node:crypto');

// The kv key holding `{ [surface]: ServeRecord }`.
const SERVE_KEY = 'writing-rules:serve';

/** The one kv decode: a JSON string, a value already in object form, or null. */
function _decode(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(String(value));
  } catch {
    return null; // expected: a malformed kv document is treated as absent, never a crash
  }
}

/**
 * The whole serve map from any of the three handles this module is given: a raw kv store
 * (`{getKv}`), the jobs' own JSON store (`{get}`), or a plain brain/sqlite handle (read straight
 * from `kv_store`, the table `brain.getKv` reads — how the pack reads with `db`).
 */
function _readMap(kvOrDb) {
  if (!kvOrDb) return null;
  try {
    if (typeof kvOrDb.getKv === 'function') return _decode(kvOrDb.getKv(SERVE_KEY));
    if (typeof kvOrDb.get === 'function') return _decode(kvOrDb.get(SERVE_KEY));
    if (typeof kvOrDb.prepare === 'function') {
      const row = kvOrDb.prepare('SELECT value FROM kv_store WHERE key = ?').get(SERVE_KEY);
      return _decode(row ? row.value : null);
    }
  } catch {
    return null; // expected: a brain without kv_store (bootstrap) has no serve record yet
  }
  return null;
}

/**
 * Store the whole serve map in the one kv encoding, through the WRITE OWNER the caller holds — the
 * job passes its `kv` shim (`{ setKv }` → `brainWrite('setKv')`), so the record rides the same
 * single-writer path as every other writing-job kv (`writeCheckpoint`); the pack never writes.
 */
function _writeMap(kvOrDb, map) {
  if (!kvOrDb) return;
  if (typeof kvOrDb.setKv === 'function') { kvOrDb.setKv(SERVE_KEY, JSON.stringify(map)); return; }
  if (typeof kvOrDb.set === 'function') { kvOrDb.set(SERVE_KEY, map); }
}

/** The active notes the store lists for a rule surface (`surface` plus its `all` wildcard rows). */
function _activeNotes(db, surface) {
  if (!db) return [];
  const listed = require('../brain/agent-memory-writing')
    .createWritingNotes({ brain: { getDb: () => db } })
    .listWritingNotes({ surface, statuses: ['active'] });
  return Array.isArray(listed && listed.notes) ? listed.notes : [];
}

/**
 * The sha256 hex of the sorted `${id}:${revision}` of the LEARNED (`origin !== 'stated'`) notes.
 * Two rule sets with the same ids and revisions fingerprint the same; a revised or added learned rule
 * changes it, so a record written before the change no longer matches (the stale-rule guard).
 *
 * @param {object[]} notes a surface's active writing notes
 * @returns {string}
 */
function learnedRulesFingerprint(notes) {
  const rows = (Array.isArray(notes) ? notes : [])
    .filter((note) => note && note.origin !== 'stated')
    .map((note) => `${note.id}:${note.revision}`);
  rows.sort();
  return crypto.createHash('sha256').update(rows.join('\n')).digest('hex');
}

/**
 * The serve record for one surface, or null when nothing is stored.
 *
 * @param {object} kvOrDb a raw kv store, a `{get}` store, or a plain brain/sqlite handle
 * @param {string} surface the rule surface (`chat` | `email` | `text` | `document` | `all`)
 * @returns {object|null}
 */
function readServeRecord(kvOrDb, surface) {
  const map = _readMap(kvOrDb);
  if (!map || typeof map !== 'object') return null;
  const record = map[surface];
  return record && typeof record === 'object' ? record : null;
}

/**
 * Write one surface's serve record into the map under `SERVE_KEY`, preserving the others.
 * Read-modify-write goes through the SAME store: the read and the write both use the caller's handle,
 * so the job's `kv` shim (`getKv`/`setKv`) reads and writes the same place.
 *
 * @param {object} kvOrDb the job's `kv` shim (`{setKv}` → `brainWrite('setKv')`), or a `{set}` store
 * @param {string} surface the rule surface
 * @param {object} record the `ServeRecord` (numbers and labels only)
 */
function writeServeRecord(kvOrDb, surface, record) {
  const current = _readMap(kvOrDb);
  const map = current && typeof current === 'object' ? { ...current } : {};
  map[surface] = record;
  _writeMap(kvOrDb, map);
}

/**
 * The pack's serve filter for one surface: a stated note is always served; a
 * learned note only while the surface's record says `serve: true` AND its `rules_fp` matches the
 * surface's current active learned rules. No record, `serve: false`, or a fingerprint mismatch
 * withholds the learned note.
 *
 * @param {object} db a plain brain/sqlite handle (the pack's own handle)
 * @param {string} surface the rule surface
 * @param {{notes?:object[], record?:object|null}} [opts] `notes` overrides the surface read: the job
 *   passes the SAME list it fingerprinted (its store facade), so an injected in-memory store stays
 *   consistent with its own record. `record` overrides the store read: the job passes the record its
 *   serve gate JUST wrote (the write owner's write may not be visible on the read handle yet). The
 *   pack passes neither and reads both the surface and the record from `db`.
 * @returns {(note:object) => boolean}
 */
function servedRuleFilter(db, surface, opts = {}) {
  // `record` is honoured even when null (an explicit "no record"), so the job's just-written record is
  // never confused with a store read; omitting the key falls back to the store.
  const record = Object.prototype.hasOwnProperty.call(opts, 'record')
    ? opts.record
    : readServeRecord(db, surface);
  const notes = opts.notes || null;
  let fingerprint = null;
  let computed = false;
  const fp = () => {
    if (!computed) { fingerprint = learnedRulesFingerprint(notes || _activeNotes(db, surface)); computed = true; }
    return fingerprint;
  };
  return (note) => {
    if (!note || note.origin === 'stated') return true;
    if (!record || record.serve !== true) return false;
    return record.rules_fp === fp();
  };
}

module.exports = {
  SERVE_KEY,
  learnedRulesFingerprint,
  readServeRecord,
  writeServeRecord,
  servedRuleFilter,
};

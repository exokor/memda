'use strict';

// Ordered stable_key stream comparison used by the CTM<->Memda storage migration script
// (tools/conversation-storage-v2-migration.js; the scheduled projection-parity job that also
// used it was removed in the 2026-10-08 job cleanup).
// Both sides are streams of { stable_key, kind, text } rows ordered by stable_key; rows may also
// carry turn_id and content_hash, which are compared only when both sides provide them.

const crypto = require('node:crypto');

function quoteIdentifier(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

// True when both sides provide the field and the values differ.
function _differs(left, right) {
  if (left == null || right == null) return false;
  return String(left) !== String(right);
}

// Conversation view: CTM's durable store carries nine kinds; Memda's
// projection is a text-search projection whose CHECK constraint has only ever
// accepted these four. Every CTM↔Memda comparison (and the rebuild that feeds
// it) must speak in terms of this set, or a perfectly clean pair reads as
// diverged simply because reasoning/progress/context rows have nowhere to live
// on the Memda side.
const MEMDA_PROJECTABLE_KINDS = Object.freeze([
  'user_prompt', 'assistant_final', 'assistant_progress_summary', 'assistant_context_summary',
]);
const MEMDA_PROJECTABLE_KINDS_SQL = MEMDA_PROJECTABLE_KINDS.map((kind) => `'${kind}'`).join(',');

// The keyset page SQL is built here, once, so the plan meta-test
// (packages/ctm/tests/conversation-storage-verify-cost.test.js) can read the exact statement
// this module prepares through `_keysetQueriesForTest` instead of asserting a drifted copy.
function _stableKeyRowsSql(table, projectableKindsOnly) {
  const kindClause = projectableKindsOnly
    ? `AND kind IN (${MEMDA_PROJECTABLE_KINDS_SQL}) ` : '';
  return `SELECT stable_key,kind,text FROM ${quoteIdentifier(table)}
      WHERE stable_key>? ${kindClause}ORDER BY stable_key LIMIT ?`;
}

// `cancelled` is the cooperative-cancel check, honoured at every PAGE boundary: the shadow
// (tools/conversation-storage-v2-migration.js shadowCtmToMemda) consumes this stream on a live
// boot's worker thread, and a caller that has asked it to stop must not wait for the whole corpus.
function* stableKeyRows(db, table, {
  batchLimit = 500, projectableKindsOnly = false, cancelled = () => false,
} = {}) {
  const bounded = Math.max(1, Math.min(2000, Number(batchLimit) || 500));
  // Prepared ONCE per walk. Preparing per page re-compiled the statement on every page of
  // the verify walk.
  const select = db.prepare(_stableKeyRowsSql(table, projectableKindsOnly));
  let afterKey = '';
  while (!cancelled()) {
    const rows = select.all(afterKey, bounded);
    if (!rows.length) return;
    for (const row of rows) yield row;
    afterKey = String(rows[rows.length - 1].stable_key);
    if (rows.length < bounded) return;
  }
}

function hashCanonicalRecord(hash, row) {
  const stableKey = String(row.stableKey || row.stable_key || '');
  const kind = String(row.kind || '');
  const textHash = row.text_hash
    ? (Buffer.isBuffer(row.text_hash) ? row.text_hash.toString('hex') : String(row.text_hash).toLowerCase())
    : crypto.createHash('sha256').update(String(row.text || '')).digest('hex');
  hash.update(`${stableKey.length}:${stableKey}${kind.length}:${kind}${textHash}\n`);
}

// Both streams arrive ordered by `stable_key` under SQLite's BINARY
// collation, which IS UTF-8 byte order. String.localeCompare orders by the host locale (ICU)
// instead, and the two disagree wherever a key's locale weight differs from its bytes -- '-' vs
// '_' vs '.' (U+002D/U+005F/U+002E all sort below the letters as bytes but not in ICU), or 'B' vs
// 'a' (byte order is case-sensitive). A merge that used localeCompare over byte-ordered streams
// therefore reported phantom missing/extra rows on a pair that was never diverged.
function _isAsciiKey(value) {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) > 0x7f) return false;
  }
  return true;
}

function compareStableKeys(left, right) {
  const a = String(left);
  const b = String(right);
  if (a === b) return 0;
  // ASCII fast path: for pure-ASCII keys the UTF-16 code-unit order IS the byte order, and `<`/`>`
  // allocate nothing (the merge does this over a large corpus).
  if (_isAsciiKey(a) && _isAsciiKey(b)) return a < b ? -1 : 1;
  // A non-ASCII key on either side: compare real UTF-8 bytes -- code-unit order is NOT byte order
  // once astral characters (surrogate pairs) are involved.
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function compareStableKeyStreams(expectedRows, actualRows, { allowExtra = false, allowMissing = false } = {}) {
  const expectedIterator = expectedRows[Symbol.iterator]();
  const actualIterator = actualRows[Symbol.iterator]();
  const expectedHash = crypto.createHash('sha256');
  const actualHash = crypto.createHash('sha256');
  let expected = expectedIterator.next();
  let actual = actualIterator.next();
  let expectedCount = 0;
  let actualCount = 0;
  let missing = 0;
  let extra = 0;
  let changed = 0;
  const missingKeys = [];
  const extraKeys = [];
  const changedKeys = [];
  while (!expected.done || !actual.done) {
    if (expected.done) {
      hashCanonicalRecord(actualHash, actual.value);
      actualCount += 1;
      extra += 1;
      if (extraKeys.length < 20) extraKeys.push(actual.value.stable_key);
      actual = actualIterator.next();
      continue;
    }
    if (actual.done) {
      hashCanonicalRecord(expectedHash, expected.value);
      expectedCount += 1;
      missing += 1;
      if (missingKeys.length < 20) missingKeys.push(expected.value.stable_key);
      expected = expectedIterator.next();
      continue;
    }
    const order = compareStableKeys(expected.value.stable_key, actual.value.stable_key);
    if (order < 0) {
      hashCanonicalRecord(expectedHash, expected.value);
      expectedCount += 1;
      missing += 1;
      if (missingKeys.length < 20) missingKeys.push(expected.value.stable_key);
      expected = expectedIterator.next();
      continue;
    }
    if (order > 0) {
      hashCanonicalRecord(actualHash, actual.value);
      actualCount += 1;
      extra += 1;
      if (extraKeys.length < 20) extraKeys.push(actual.value.stable_key);
      actual = actualIterator.next();
      continue;
    }
    hashCanonicalRecord(expectedHash, expected.value);
    hashCanonicalRecord(actualHash, actual.value);
    expectedCount += 1;
    actualCount += 1;
    const expectedTextHash = crypto.createHash('sha256').update(String(expected.value.text || '')).digest('hex');
    const actualTextHash = crypto.createHash('sha256').update(String(actual.value.text || '')).digest('hex');
    if (expected.value.kind !== actual.value.kind || expectedTextHash !== actualTextHash
      || _differs(expected.value.turn_id, actual.value.turn_id)
      || _differs(expected.value.content_hash, actual.value.content_hash)) {
      changed += 1;
      if (changedKeys.length < 20) changedKeys.push(expected.value.stable_key);
    }
    expected = expectedIterator.next();
    actual = actualIterator.next();
  }
  return {
    ok: (allowMissing || missing === 0) && (allowExtra || extra === 0) && changed === 0,
    expectedCount,
    actualCount,
    missing,
    extra,
    changed,
    missingKeys,
    extraKeys,
    changedKeys,
    expectedDigest: expectedHash.digest('hex'),
    actualDigest: actualHash.digest('hex'),
  };
}

// Every keyset-paged statement this module prepares, for the EXPLAIN QUERY PLAN
// meta-test. Exported rather than copied into the test so the assertion cannot drift from the SQL.
function _keysetQueriesForTest() {
  return [
    {
      name: 'stableKeyRows',
      sql: _stableKeyRowsSql('conversation_projection_v2', false),
      params: ['', 500],
      db: 'memda',
    },
  ];
}

module.exports = {
  MEMDA_PROJECTABLE_KINDS,
  MEMDA_PROJECTABLE_KINDS_SQL,
  _keysetQueriesForTest,
  compareStableKeys,
  hashCanonicalRecord,
  stableKeyRows,
  compareStableKeyStreams,
};

'use strict';

// The PROBE RECEIPT store.
//
// One row per door call: what ran, at which rev, with which outcome, and a bounded tail of
// its output. The row is what makes `test_run`/`probe_run` evidence CHECKED and what a
// reviewer cites by id (`PR-<12hex>`). This hands `lookupReceipts` to the evidence check; nothing in
// the review path calls this module yet (no caller is wired).
//
// The table itself is created by the ensure-only migration lib/migrations/v91-probe-receipts.js; this
// module only reads and writes it. Storage rules that must not drift:
//   * `output_tail` keeps the LAST 4096 bytes of stdout+stderr (the tail is what a failure shows);
//   * `output_sha256` is computed by the CALLER over the FULL output (the store only stores it, so a
//     truncated tail can never be mistaken for the whole);
//   * every statement is parameterised — no id or text is ever interpolated into SQL.

const crypto = require('node:crypto');

const RECEIPT_ID_RE = /^PR-[0-9a-f]{12}$/;
const RECEIPT_KINDS = Object.freeze(['test', 'probe']);
const REQUESTER_ROLES = Object.freeze(['lead', 'worker', 'reviewer']);
const REV_LABELS = Object.freeze(['head', 'merge_base']);
const OUTPUT_TAIL_MAX = 4096;
// A `SELECT … WHERE id IN (?,…)` may not exceed SQLite's parameter limit; 500 keeps every statement
// far below it while still collapsing a realistic citation list into one round trip.
const LOOKUP_CHUNK = 500;

/** `'PR-' || 12 lowercase hex` — the id form used here, 48 bits of crypto randomness. */
function newReceiptId() {
  return 'PR-' + crypto.randomBytes(6).toString('hex');
}

/** The LAST `OUTPUT_TAIL_MAX` bytes of `value`, decoded back to a string. */
function tailBytes(value) {
  if (value == null) return '';
  const bytes = Buffer.from(String(value), 'utf8');
  if (bytes.length <= OUTPUT_TAIL_MAX) return bytes.toString('utf8');
  return bytes.subarray(bytes.length - OUTPUT_TAIL_MAX).toString('utf8');
}

/**
 * Insert one receipt row. Validates the closed vocabularies the table's CHECK constraints name, so a
 * bad value is a `TypeError` at the call site rather than an opaque SQLITE_CONSTRAINT.
 *
 * @param {{prepare:Function}} db a better-sqlite3 handle with probe_receipts ensured
 * @param {object} row
 * @returns {object} the stored row, including the generated `id`
 */
function insertReceipt(db, row = {}) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError('db is required');
  const {
    lane_ticket_id = null,
    requester_session,
    requester_role,
    kind,
    rev_label,
    rev_sha,
    files_json = null,
    script_sha256 = null,
    interpreter = null,
    exit_code = null,
    timed_out = 0,
    duration_ms,
    output_tail = '',
    output_sha256,
    created_at,
  } = row;

  if (!RECEIPT_KINDS.includes(kind)) throw new TypeError(`kind must be one of ${RECEIPT_KINDS.join(', ')}`);
  if (!REV_LABELS.includes(rev_label)) throw new TypeError(`rev_label must be one of ${REV_LABELS.join(', ')}`);
  if (!REQUESTER_ROLES.includes(requester_role)) throw new TypeError(`requester_role must be one of ${REQUESTER_ROLES.join(', ')}`);
  if (typeof requester_session !== 'string' || !requester_session) throw new TypeError('requester_session is required');
  if (typeof rev_sha !== 'string' || !rev_sha) throw new TypeError('rev_sha is required');
  if (typeof output_sha256 !== 'string' || !output_sha256) throw new TypeError('output_sha256 is required');
  if (!Number.isInteger(duration_ms)) throw new TypeError('duration_ms must be an integer');

  const stored = {
    id: newReceiptId(),
    lane_ticket_id,
    requester_session,
    requester_role,
    kind,
    rev_label,
    rev_sha,
    files_json,
    script_sha256,
    interpreter,
    exit_code: exit_code == null ? null : exit_code,
    timed_out: timed_out ? 1 : 0,
    duration_ms,
    output_tail: tailBytes(output_tail),
    output_sha256,
    created_at: created_at == null ? Date.now() : created_at,
  };

  db.prepare(`
    INSERT INTO probe_receipts (
      id, lane_ticket_id, requester_session, requester_role, kind, rev_label, rev_sha,
      files_json, script_sha256, interpreter, exit_code, timed_out, duration_ms,
      output_tail, output_sha256, created_at)
    VALUES (
      @id, @lane_ticket_id, @requester_session, @requester_role, @kind, @rev_label, @rev_sha,
      @files_json, @script_sha256, @interpreter, @exit_code, @timed_out, @duration_ms,
      @output_tail, @output_sha256, @created_at)`).run(stored);

  return stored;
}

/**
 * Read-only lookup by receipt id (the evidence check). Ids that are not `PR-<12hex>` are ignored
 * rather than looked up, so a prose citation cannot reach SQL. Returns a Map of id -> row; an id with
 * no row is simply absent from the Map.
 *
 * @param {{prepare:Function}} db
 * @param {string[]} ids
 * @returns {Map<string, object>}
 */
function lookupReceipts(db, ids) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError('db is required');
  const found = new Map();
  const wanted = [];
  const seen = new Set();
  for (const id of Array.isArray(ids) ? ids : []) {
    if (typeof id !== 'string' || !RECEIPT_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    wanted.push(id);
  }
  for (let offset = 0; offset < wanted.length; offset += LOOKUP_CHUNK) {
    const chunk = wanted.slice(offset, offset + LOOKUP_CHUNK);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db.prepare(`SELECT * FROM probe_receipts WHERE id IN (${placeholders})`).all(...chunk);
    for (const row of rows) found.set(row.id, row);
  }
  return found;
}

module.exports = {
  insertReceipt,
  lookupReceipts,
  RECEIPT_ID_RE,
  RECEIPT_KINDS,
  REQUESTER_ROLES,
  REV_LABELS,
  OUTPUT_TAIL_MAX,
};

'use strict';

/*
 * Extraction of
 * the durable session-diagnostics WRITER boundary out of db.js, which is at its file-size
 * ceiling. This is a pure move plus the model-switch receipt special case — retention policy,
 * constants, SQL and the sweep helper all stay in db.js (legacy source-contract tests read
 * them there), and db.js keeps exporting `addSessionDiagnostic` / `flushSessionDiagnostics`
 * with the same mutation-registry entries.
 *
 * The ONLY behavioral addition: a `model-switch` payload is a validated, canonical
 * SwitchEvent (lib/model-switch-event.js) whose explicit nulls must survive, and whose
 * retained receipts deduplicate by session + evidenceId inside the same immediate insertion
 * transaction. Generic diagnostics keep the old sanitization and shapes byte-for-byte.
 */

const {
  validateModelSwitchEvent,
  modelSwitchSemanticKey,
  MODEL_SWITCH_EVENT_INVALID_CODE,
  MODEL_SWITCH_EVENT_CONFLICT_CODE,
} = require('../model-switch-event');

const MODEL_SWITCH_EVENT = 'model-switch';
// Inserts commit
// in bounded chunks of at most this many rows, and each session's retention sweep runs in its
// OWN transaction AFTER all inserts have committed.
const SESSION_DIAGNOSTIC_INSERT_BATCH_MAX = 500;
// A rejection summary is bounded: a malformed batch must not be able to turn its own
// explanation into an unbounded response payload.
const SESSION_DIAGNOSTIC_REJECTION_LIMIT = 20;
// …and bounded in BYTES as well as entries. `sessionId` / `evidenceId` are caller-supplied text and
// a validation `reason` can quote an arbitrary unknown key, so none of them may be copied through
// verbatim: the code and reason come from fixed sets and the ids are UTF-8-capped references.
const SESSION_REFERENCE_MAX_BYTES = 256;
const EVIDENCE_REFERENCE_MAX_BYTES = 64;
const SAFE_REJECTION_CODES = Object.freeze(new Set([
  MODEL_SWITCH_EVENT_INVALID_CODE, MODEL_SWITCH_EVENT_CONFLICT_CODE,
]));
const SAFE_REJECTION_REASONS = Object.freeze(new Set([
  'invalid', 'session_mismatch', 'conflict', 'retained_corrupt',
]));

function _sanitizeDiagnosticDetails(details) {
  const out = {};
  for (const [key, value] of Object.entries(details || {})) {
    if (value == null) continue;
    if (typeof value === 'string') {
      out[key] = value.length > 500 ? `${value.slice(0, 497)}...` : value;
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value;
    } else if (Array.isArray(value)) {
      out[key] = value.slice(0, 20).map((item) => (
        typeof item === 'string' && item.length > 200 ? `${item.slice(0, 197)}...` : item
      ));
    } else if (typeof value === 'object') {
      out[key] = _sanitizeDiagnosticDetails(value);
    }
  }
  return out;
}

// UTC timestamp string matching SQLite's datetime('now') format, so batched
// inserts carry the same shape as the legacy per-row datetime('now') default.
function _utcSqliteTimestamp(ts) {
  const d = ts != null ? new Date(ts) : new Date();
  const iso = Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
  return iso.replace('T', ' ').replace(/\.\d+Z$/, '');
}

// Run a batch function inside an IMMEDIATE transaction (read-then-write upgrade). Falls back to
// the default transaction runner on a handle whose transaction() carries no .immediate (e.g. a
// test double).
function _runImmediate(txn, arg) {
  return typeof txn.immediate === 'function' ? txn.immediate(arg) : txn(arg);
}

function _typedRefusal(code, reason, detail) {
  const error = new Error(`${code}: ${reason}`);
  error.code = code;
  error.reason = reason;
  if (detail !== undefined) error.detail = detail;
  return error;
}

function _parseDetails(json) {
  try {
    const parsed = JSON.parse(json || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// A UTF-8-safe prefix (never splits a code point, never counts code units).
function _utf8Prefix(value, maxBytes) {
  const text = String(value == null ? '' : value);
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (used + size > maxBytes) break;
    out += ch;
    used += size;
  }
  return out;
}

function _safeRejectionCode(value) {
  const text = String(value == null ? '' : value);
  return SAFE_REJECTION_CODES.has(text) ? text : MODEL_SWITCH_EVENT_INVALID_CODE;
}

function _safeRejectionReason(value) {
  const text = String(value == null ? '' : value);
  return SAFE_REJECTION_REASONS.has(text) ? text : 'invalid';
}

/*
 * The rejection summary counts EVERY rejected entry but retains only the
 * first SESSION_DIAGNOSTIC_REJECTION_LIMIT of them, so a hostile batch cannot make the writer hold
 * (or return) an unbounded array just to have it sliced at the end.
 */
function _rejectionSink() {
  const entries = [];
  let count = 0;
  return {
    push(sessionId, code, reason, evidenceId) {
      count += 1;
      if (entries.length >= SESSION_DIAGNOSTIC_REJECTION_LIMIT) return;
      entries.push(Object.freeze({
        sessionId: _utf8Prefix(sessionId, SESSION_REFERENCE_MAX_BYTES),
        code: _safeRejectionCode(code),
        reason: _safeRejectionReason(reason),
        ...(evidenceId === undefined ? {} : { evidenceId: _utf8Prefix(evidenceId, EVIDENCE_REFERENCE_MAX_BYTES) }),
      }));
    },
    get count() { return count; },
    get entries() { return entries; },
  };
}

/*
 * A replay path must VALIDATE the retained event it parsed, never trust raw
 * JSON from the row. Returns the canonical retained event, or null when the stored value is not a
 * usable receipt — the caller decides whether that is a typed refusal (single) or a bounded
 * rejection summary entry (batch).
 */
function _readRetainedSwitch(row, sessionId) {
  let retained;
  try {
    retained = validateModelSwitchEvent(_parseDetails(row.details_json));
  } catch {
    return null;
  }
  // A retained row filed under a DIFFERENT session is not this session's evidence —
  // it is never returned as a replay, never mutated, and never projected.
  if (sessionId !== undefined && retained.owner.ctmSessionId !== sessionId) return null;
  return retained;
}

/*
 * Validate a candidate model-switch payload for this outer diagnostic session id. The outer id
 * must equal the event's own owner session id — a caller cannot file one session's switch
 * evidence under another session's row.
 */
function _validateSwitchPayload(sessionId, candidate) {
  const event = validateModelSwitchEvent(candidate);
  if (event.owner.ctmSessionId !== sessionId) {
    throw _typedRefusal(MODEL_SWITCH_EVENT_INVALID_CODE, 'session_mismatch');
  }
  return event;
}

function _flattenSwitchReceipt(sessionId, id, event) {
  return { id, session_id: sessionId, event: MODEL_SWITCH_EVENT, ...event };
}

function createSessionDiagnosticStore({ getDomainDb, retentionStatements, sweepRetention } = {}) {
  if (typeof getDomainDb !== 'function') throw new TypeError('getDomainDb is required');
  if (typeof retentionStatements !== 'function') throw new TypeError('retentionStatements is required');
  if (typeof sweepRetention !== 'function') throw new TypeError('sweepRetention is required');

  // session_diagnostics is telemetry-domain — see the note this replaced in db.js: the
  // direct main-thread exit-flush call bypasses worker dispatch, and a bare getDb() there hit
  // the base file's renamed-away table once `telemetry` flipped.
  function _telemetryDb() { return getDomainDb('telemetry'); }

  const INSERT_SQL = "INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?, ?, ?, datetime('now'))";
  const INSERT_BATCH_SQL = 'INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?, ?, ?, ?)';
  // Lookup by the ONE identity a receipt is deduplicated on. json_extract keeps this bounded to
  // the retained history of a single session instead of decoding every row in JS.
  const SELECT_RETAINED_SQL = `
    SELECT id, details_json FROM session_diagnostics
     WHERE session_id = ? AND event = ? AND json_extract(details_json, '$.evidenceId') = ?
     ORDER BY id ASC LIMIT 1
  `;

  /*
   * Dedup + insert for one validated switch receipt, inside the caller's IMMEDIATE transaction.
   * Identical semantic fields replay onto the FIRST retained receipt (no new row, no changed
   * receipt time); only a still-null observationRevision may be filled, and a reused id with
   * conflicting semantics is a typed conflict with no overwrite.
   */
  /*
   * A real production bug: a prepared batch row carries `event: 'model-switch'`
   * (the diagnostic event NAME) and `special: <validated canonical event>`. Reading
   * `row.event.evidenceId` therefore looked up `undefined`, and `JSON.stringify(row.event)`
   * persisted the literal string "model-switch" instead of a receipt — so a batched switch row was
   * unfindable by replay and carried no canonical fields at all. Every switch-specific read/write
   * below goes through `row.special`.
   */
  function _applySwitchRow(row, selectRetained, insertBatch, updateDetails, rejections) {
    const event = row.special;
    const existing = selectRetained.get(row.sessionId, MODEL_SWITCH_EVENT, event.evidenceId);
    if (existing) {
      const retained = _readRetainedSwitch(existing, row.sessionId);
      if (!retained) {
        rejections.push(row.sessionId, MODEL_SWITCH_EVENT_INVALID_CODE, 'retained_corrupt', event.evidenceId);
        return 0;
      }
      if (modelSwitchSemanticKey(retained) !== modelSwitchSemanticKey(event)) {
        rejections.push(row.sessionId, MODEL_SWITCH_EVENT_CONFLICT_CODE, 'conflict', event.evidenceId);
        return 0;
      }
      if (retained.observationRevision == null && event.observationRevision != null) {
        updateDetails.run(JSON.stringify({ ...retained, observationRevision: event.observationRevision }), existing.id);
      }
      return 0;
    }
    insertBatch.run(row.sessionId, MODEL_SWITCH_EVENT, JSON.stringify(event), row.createdAt);
    return 1;
  }

  /*
   * Single diagnostic write. Unchanged for every generic event; a `model-switch` event goes
   * through canonical validation and the receipt dedup transaction, and a malformed or
   * mismatched one is a typed refusal with no row.
   */
  function addSessionDiagnostic(sessionId, event, details = {}) {
    const cleanSessionId = String(sessionId || '').trim();
    const cleanEvent = String(event || '').trim() || 'event';
    if (!cleanSessionId) return null;
    const d = _telemetryDb();
    if (cleanEvent === MODEL_SWITCH_EVENT) {
      const validated = _validateSwitchPayload(cleanSessionId, details);
      const selectRetained = d.prepare(SELECT_RETAINED_SQL);
      const insertBatch = d.prepare(INSERT_BATCH_SQL);
      const updateDetails = d.prepare('UPDATE session_diagnostics SET details_json = ? WHERE id = ?');
      const txn = d.transaction(() => {
        const existing = selectRetained.get(cleanSessionId, MODEL_SWITCH_EVENT, validated.evidenceId);
        if (existing) {
          const retained = _readRetainedSwitch(existing, cleanSessionId);
          if (!retained) throw _typedRefusal(MODEL_SWITCH_EVENT_INVALID_CODE, 'retained_corrupt', existing.id);
          if (modelSwitchSemanticKey(retained) !== modelSwitchSemanticKey(validated)) {
            throw _typedRefusal(MODEL_SWITCH_EVENT_CONFLICT_CODE, 'conflict', existing.id);
          }
          if (retained.observationRevision == null && validated.observationRevision != null) {
            updateDetails.run(JSON.stringify({ ...retained, observationRevision: validated.observationRevision }), existing.id);
            return _flattenSwitchReceipt(cleanSessionId, existing.id, { ...retained, observationRevision: validated.observationRevision });
          }
          return _flattenSwitchReceipt(cleanSessionId, existing.id, retained);
        }
        const result = insertBatch.run(cleanSessionId, MODEL_SWITCH_EVENT, JSON.stringify(validated), _utcSqliteTimestamp());
        return _flattenSwitchReceipt(cleanSessionId, result.lastInsertRowid, validated);
      });
      const row = _runImmediate(txn);
      sweepRetention(d, retentionStatements(d), cleanSessionId);
      return row;
    }
    const payload = _sanitizeDiagnosticDetails(details);
    const result = d.prepare(INSERT_SQL).run(cleanSessionId, cleanEvent, JSON.stringify(payload));
    sweepRetention(d, retentionStatements(d), cleanSessionId);
    // No flushWal() here — the WAL is durable on commit, and the throttled periodic checkpoint
    // (flushWal trailing timer) owns flushing. Calling it on every diagnostic write made the
    // checkpoint contend with the write storm for the single writer lock.
    return { id: result.lastInsertRowid, session_id: cleanSessionId, event: cleanEvent, ...payload };
  }

  /*
   * Batched diagnostic writer: persist a coalesced array of diagnostics in bounded chunks (one
   * writer-lock acquire / one commit per chunk) and run the per-session retention sweep at most
   * once per affected session, each session in its own transaction after the inserts commit.
   * `entries`: [{ sessionId, event, details, createdAt }].
   */
  function flushSessionDiagnostics(entries) {
    const list = Array.isArray(entries) ? entries : [];
    const prepared = [];
    const rejections = _rejectionSink();
    const sessions = new Set();
    for (const e of list) {
      if (!e) continue;
      const sid = String(e.sessionId || '').trim();
      if (!sid) continue;
      const event = String(e.event || '').trim() || 'event';
      if (event === MODEL_SWITCH_EVENT) {
        // One malformed model event is rejected on its own; it never discards the batch.
        let validated = null;
        try {
          validated = _validateSwitchPayload(sid, e.details);
        } catch (error) {
          rejections.push(sid, error?.code, error?.reason);
          continue;
        }
        prepared.push({ sessionId: sid, event, special: validated, createdAt: e.createdAt || _utcSqliteTimestamp() });
        sessions.add(sid);
        continue;
      }
      const payload = _sanitizeDiagnosticDetails(e.details || {});
      prepared.push({ sessionId: sid, event, json: JSON.stringify(payload), createdAt: e.createdAt || _utcSqliteTimestamp() });
      sessions.add(sid);
    }
    const rejectionSummary = () => (rejections.count
      ? { rejected: rejections.entries, rejectedCount: rejections.count }
      : {});
    if (!prepared.length) {
      return { inserted: 0, sessionsSwept: 0, ...rejectionSummary() };
    }
    const d = _telemetryDb();
    const insertBatch = d.prepare(INSERT_BATCH_SQL);
    const selectRetained = d.prepare(SELECT_RETAINED_SQL);
    const updateDetails = d.prepare('UPDATE session_diagnostics SET details_json = ? WHERE id = ?');
    const retention = retentionStatements(d);
    let inserted = 0;
    // Phase 1 — INSERTs only, ≤ SESSION_DIAGNOSTIC_INSERT_BATCH_MAX rows per transaction.
    const insertChunk = d.transaction((rows) => {
      for (const row of rows) {
        if (row.special) {
          inserted += _applySwitchRow(row, selectRetained, insertBatch, updateDetails, rejections);
          continue;
        }
        insertBatch.run(row.sessionId, row.event, row.json, row.createdAt);
        inserted += 1;
      }
    });
    for (let i = 0; i < prepared.length; i += SESSION_DIAGNOSTIC_INSERT_BATCH_MAX) {
      _runImmediate(insertChunk, prepared.slice(i, i + SESSION_DIAGNOSTIC_INSERT_BATCH_MAX));
    }
    // Phase 2 — retention, one session per transaction (DELETEs never share a txn with inserts).
    const sweepSession = d.transaction((sid) => sweepRetention(d, retention, sid));
    for (const sid of sessions) _runImmediate(sweepSession, sid);
    return { inserted, sessionsSwept: sessions.size, ...rejectionSummary() };
  }

  return { addSessionDiagnostic, flushSessionDiagnostics };
}

module.exports = {
  createSessionDiagnosticStore,
  SESSION_DIAGNOSTIC_INSERT_BATCH_MAX,
  SESSION_DIAGNOSTIC_REJECTION_LIMIT,
  MODEL_SWITCH_EVENT,
  _sanitizeDiagnosticDetails,
  _utcSqliteTimestamp,
};

'use strict';

// The BOX's
// report-delivery buffer — the thin store over `program_forward_outbox`.
//
// THE SCHEMA IS NOT HERE. The DDL lives in lib/migrations/v105-program-forward-outbox.js — the
// sanctioned DDL home (lint/ddl-outside-runner.config.json) and a SCHEMA_SOURCE_FILE
// (lib/db-schema-source-files.js), exactly as v103-program-launch.js owns the launch receipt beside it.
// This module is the thin store on top: it holds NO raw DDL and calls the migration's ensure-only guard
// on first use.
//
// WHO CALLS THIS. lib/program/tl-forward.js#beforeRoute/forwardCall — the box-side hook that forwards a
// TL's program route to the home. When the forward fails with a transport `machine_unreachable` /
// `hub_unreachable` for the REPORT path ONLY, the request is written here and answered
// `{ok:true, queued:true}`. The drain (lib/program/reconcile.js#reconcileForwardOutbox) replays every
// pending row with its STORED `delivery_id`, and the home's `program_inbox` dedupes it.
//
// WHY THE CALLER OWNS THE ENSURE (and this module stops being a schema home). The store is required by
// lib/program/tl-forward.js, which is on a program test path; a require from here to lib/migrations/**
// would be fine, but keeping the DDL in v105 (as v103 does) keeps the two lists in lib/db-*.js the one
// schema authority. The ensure is idempotent and remembered per handle by v105 itself, so a caller may
// ensure on every write.
//
// ENSURE-ONLY, NO BOOT CALL. Nothing calls this module at boot (there is no ladder step — the ladder is
// frozen); a machine that never forwards to an unreachable home never grows the table. Every reader
// degrades to an EMPTY answer on a missing table, never a throw.

const { ensureProgramForwardOutboxSchema } = require('../migrations/v105-program-forward-outbox');

/** The idempotent ensure on a raw handle — v105 remembers the handle, so this is cheap on a repeat call. */
function ensureForwardOutboxStore(db) {
  if (db) ensureProgramForwardOutboxSchema({ getDb: () => db });
  return db;
}

/** One parsed outbox row, or null. A garbled `body_json` reads as a `{}` body, never a throw. */
function toOutboxRow(row) {
  if (!row) return null;
  let body = {};
  try {
    const parsed = JSON.parse(String(row.body_json));
    body = parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    body = {}; // expected: a corrupt payload column is "an empty body", never a throw
  }
  return {
    delivery_id: String(row.delivery_id || ''),
    home_instance_id: String(row.home_instance_id || ''),
    method: String(row.method || ''),
    path: String(row.path || ''),
    body,
    caller_session_id: String(row.caller_session_id || ''),
    attempt_count: Number(row.attempt_count) || 0,
    next_retry_at_ms: Number(row.next_retry_at_ms) || 0,
    created_at_ms: Number(row.created_at_ms) || 0,
  };
}

function asBodyJson(body) {
  if (typeof body === 'string') return body;
  return JSON.stringify(body === undefined ? {} : body);
}

/**
 * Buffer ONE forward. The `delivery_id` is the PRIMARY KEY, so a repeat of the same delivery is a no-op
 * (The id is fixed when the source is written, never minted twice). Returns `{ok, queued}` where
 * `queued` is true when this call WROTE the row (a re-enqueue of an existing id is `queued:false`, still
 * `ok:true` — the row is there either way).
 * @param {object} db an already-ensured core handle
 * @param {{deliveryId:string, homeInstanceId:string, method:string, path:string, body?:object|string,
 *   callerSessionId:string, nextRetryAtMs?:number, createdAtMs?:number}} input
 * @returns {{ok:true, queued:boolean, delivery_id:string}}
 */
function enqueueForwardOutbox(db, input = {}) {
  const deliveryId = String(input.deliveryId || '').trim();
  if (!deliveryId) throw new Error('enqueueForwardOutbox: deliveryId is required');
  const ms = Number.isFinite(Number(input.createdAtMs)) ? Number(input.createdAtMs) : Date.now();
  const retryMs = Number.isFinite(Number(input.nextRetryAtMs)) ? Number(input.nextRetryAtMs) : ms;
  const outcome = db.prepare(`INSERT OR IGNORE INTO program_forward_outbox
      (delivery_id, home_instance_id, method, path, body_json, caller_session_id, attempt_count, next_retry_at_ms, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`).run(
    deliveryId,
    String(input.homeInstanceId == null ? '' : input.homeInstanceId),
    String(input.method == null ? '' : input.method),
    String(input.path == null ? '' : input.path),
    asBodyJson(input.body),
    String(input.callerSessionId == null ? '' : input.callerSessionId),
    retryMs,
    ms,
  );
  return { ok: true, queued: Number(outcome && outcome.changes) > 0, delivery_id: deliveryId };
}

/**
 * The buffered forwards due for a replay NOW, oldest first. An unreadable table answers `[]` (a machine
 * that never buffered one has nothing to drain), never a throw.
 * @param {object} db an already-ensured core handle
 * @param {{nowMs?:number, limit?:number}} [options]
 * @returns {Array<object>}
 */
function listForwardOutbox(db, options = {}) {
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const limit = Number.isFinite(Number(options.limit)) && Number(options.limit) > 0 ? Math.trunc(Number(options.limit)) : 50;
  if (!db || typeof db.prepare !== 'function') return [];
  try {
    return db.prepare(`SELECT * FROM program_forward_outbox
        WHERE next_retry_at_ms <= ? ORDER BY created_at_ms ASC, rowid ASC LIMIT ?`)
      .all(nowMs, limit)
      .map(toOutboxRow)
      .filter(Boolean);
  } catch {
    return []; // expected: no program_forward_outbox table yet -> nothing buffered
  }
}

/** Count the rows still buffered (a cheap diagnostic; `[]`/0 on a missing table). */
function countForwardOutbox(db) {
  if (!db || typeof db.prepare !== 'function') return 0;
  try {
    const row = db.prepare('SELECT COUNT(*) AS n FROM program_forward_outbox').get();
    return row ? Number(row.n) || 0 : 0;
  } catch {
    return 0; // expected: no table yet -> nothing buffered
  }
}

/**
 * Record a failed replay attempt: bump the count and move the row's own retry clock. NEVER THROWS — a
 * failed write here only means the next drain re-reads the same row.
 * @returns {{ok:boolean}}
 */
function bumpForwardOutboxAttempt(db, { deliveryId, nextRetryAtMs } = {}) {
  const id = String(deliveryId || '').trim();
  if (!id) return { ok: false };
  try {
    db.prepare('UPDATE program_forward_outbox SET attempt_count = attempt_count + 1, next_retry_at_ms = ? WHERE delivery_id = ?')
      .run(Number.isFinite(Number(nextRetryAtMs)) ? Number(nextRetryAtMs) : Date.now(), id);
    return { ok: true };
  } catch {
    return { ok: false }; // expected: a row already deleted by a concurrent drain -> nothing to bump
  }
}

/** Drop a delivered row (the buffer is emptied the moment the home answers `ok:true`). */
function deleteForwardOutbox(db, deliveryId) {
  const id = String(deliveryId || '').trim();
  if (!id) return { ok: false };
  try {
    db.prepare('DELETE FROM program_forward_outbox WHERE delivery_id = ?').run(id);
    return { ok: true };
  } catch {
    return { ok: false }; // expected: no table yet -> nothing to delete
  }
}

module.exports = {
  ensureForwardOutboxStore,
  enqueueForwardOutbox,
  listForwardOutbox,
  countForwardOutbox,
  bumpForwardOutboxAttempt,
  deleteForwardOutbox,
  toOutboxRow,
};

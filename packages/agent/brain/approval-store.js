'use strict';

// Approval store — the only writer of `approvals`.
//
// ONE row per outward action that needs a human decision. The row
// carries the WHOLE `buildExternalActionEnvelope()` output verbatim
// (`envelope_json`), so the surface that renders the card and the sender that
// finally fires both read the same bytes the decision was made about — no
// re-derivation, no drift.
//
// State machine (migration 92's CHECK):
//   pending → approved   (markApprovalDecided 'approve' / 'approve_always')
//   pending → rejected   (markApprovalDecided 'reject')
//   pending → expired    (TTL: the jobs tick)
//   approved → sent      (the sender resolved)
//   approved → failed    (the sender threw — result_json = {error})
//   rejected|expired|sent|failed are terminal.
//
// Every transition is a compare-and-swap (`WHERE id = ? AND state = ?`), which is
// what makes a double-approve a no-op instead of a second send.
//
// The three composite transitions the surfaces reach —
// `requestApproval` (row + inbox item), `markApprovalDecided` (the
// expiry check, the CAS and exact-target policy insert) and
// `setApprovalResult` — live HERE rather than in actions/approvals.js. They
// are pure DB: no sender, no network, nothing that needs a credential or a
// provider client, so they can run in the brain owner process, which is the only
// process holding the write handle. The outward SEND that follows
// `markApprovalDecided` is the caller's job (actions/approvals.js) — that split is
// what lets the owner stay credential-free.
//
// Raw `FROM approvals` SQL stays in this storage layer. Factory shape mirrors
// brain/inbox-store.js: `module.exports = ({ getDb }) => ({ ... })`.
//
// This module requires only sibling stores (policy-store, inbox-store), never
// brain.js, so mounting it in brain.js at module scope cannot close a cycle.

const crypto = require('node:crypto');

const createPolicyStoreModule = require('./policy-store');
const createInboxStoreModule = require('./inbox-store');

const STATES = Object.freeze(['pending', 'approved', 'rejected', 'expired', 'sent', 'failed']);
const TERMINAL_STATES = Object.freeze(['rejected', 'expired', 'sent', 'failed']);
const DECISIONS = Object.freeze(['approve', 'approve_always', 'reject']);

// A pending approval lapses after seven days. The store owns the TTL because
// the store is what stamps `expires_at_ms`; actions/approvals.js re-exports it.
const APPROVAL_TTL_MS = 604800000;

const TARGET_MAX = 1000;
const ORIGIN_MAX = 500;
const KEY_MAX = 500;
const LIMIT_MIN = 1;
const LIMIT_MAX = 500;
const DEFAULT_LIST_LIMIT = 50;

function invalidApproval(message) {
  const error = new Error(message);
  error.code = 'invalid_approval';
  return error;
}

function parseJsonObject(json) {
  if (typeof json !== 'string' || json === '') return null;
  try {
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_error) {
    // expected: result_json is written by whatever ran the sender, and an
    // unparseable body must not make the approval row unreadable — it degrades
    // to null and the raw text stays in the database for inspection.
    return null;
  }
}

function rowToApproval(row) {
  if (!row) return null;
  return {
    id: row.id,
    capability: row.capability,
    target: row.target,
    envelope: parseJsonObject(row.envelope_json),
    envelope_json: row.envelope_json,
    origin: row.origin,
    state: row.state,
    idempotency_key: row.idempotency_key,
    created_at_ms: row.created_at_ms,
    decided_at_ms: row.decided_at_ms,
    expires_at_ms: row.expires_at_ms,
    result: parseJsonObject(row.result_json),
    result_json: row.result_json,
  };
}

function clampLimit(limit) {
  const n = Number(limit);
  if (!Number.isFinite(n)) return DEFAULT_LIST_LIMIT;
  return Math.min(LIMIT_MAX, Math.max(LIMIT_MIN, Math.trunc(n)));
}

function assertState(state) {
  if (!STATES.includes(state)) {
    throw invalidApproval(`state must be one of ${STATES.join(', ')} (got ${JSON.stringify(state)})`);
  }
}

// A clock value crossing the owner IPC boundary must be a NUMBER, never a
// function (a function in the arguments throws DataCloneError in
// `child_process`'s structured-clone serializer). A caller that hands one over
// gets an error rather than a value the owner cannot read.
function epochMs(value, label = 'now') {
  const raw = typeof value === 'function' ? value() : value;
  const ms = Math.trunc(Number(raw == null ? Date.now() : raw));
  if (!Number.isFinite(ms)) throw invalidApproval(`${label} must be a finite epoch-ms number`);
  return ms;
}

function oneLine(value, max) {
  const text = String(value == null ? '' : value);
  if (text.length > max) throw invalidApproval(`value must be at most ${max} characters`);
  return text;
}

function createApprovalStoreModule({ getDb }) {
  const selectById = () => getDb().prepare('SELECT * FROM approvals WHERE id = ?');
  const selectPendingByKey = () => getDb().prepare("SELECT * FROM approvals WHERE idempotency_key = ? AND state = 'pending'");
  // Any state, newest first. Ties broken by id so the answer is stable even
  // when two rows share a millisecond.
  const selectNewestByKey = () => getDb().prepare(
    'SELECT * FROM approvals WHERE idempotency_key = ? ORDER BY created_at_ms DESC, id DESC LIMIT 1'
  );

  /**
   * The idempotency key is `domain:payloadHash` with no time component, so
   * "at most one OPEN approval per envelope" is the invariant — enforced by the
   * partial unique index idx_approvals_pending_key, not by the caller. An insert
   * that loses the race (or a caller that forgot to look first) reports
   * `created: false` and returns the row that already holds the key.
   */
  function createApproval(input = {}, { now = Date.now } = {}) {
    const capability = oneLine(input.capability, TARGET_MAX).trim();
    if (capability === '') throw invalidApproval('capability must be a non-empty string');
    const target = oneLine(input.target, TARGET_MAX).trim();
    if (target === '') throw invalidApproval('target must be a non-empty string');
    const origin = oneLine(input.origin, ORIGIN_MAX).trim();
    if (origin === '') throw invalidApproval('origin must be a non-empty string');
    const idempotencyKey = oneLine(input.idempotencyKey, KEY_MAX);
    if (idempotencyKey.trim() === '') throw invalidApproval('idempotencyKey must be a non-empty string');
    if (typeof input.envelopeJson !== 'string' || input.envelopeJson === '') {
      throw invalidApproval('envelopeJson must be the serialized envelope');
    }
    const createdAtMs = Number(input.createdAtMs);
    if (!Number.isFinite(createdAtMs)) throw invalidApproval('createdAtMs must be a finite epoch-ms number');
    const expiresAtMs = Number(input.expiresAtMs);
    if (!Number.isFinite(expiresAtMs)) throw invalidApproval('expiresAtMs must be a finite epoch-ms number');

    const id = 'apr_' + crypto.randomBytes(8).toString('hex');
    const at = typeof now === 'function' ? now() : now;
    const result = getDb().prepare(`
      INSERT INTO approvals
        (id, capability, target, envelope_json, origin, state, idempotency_key,
         created_at_ms, decided_at_ms, expires_at_ms, result_json)
      VALUES
        (@id, @capability, @target, @envelope_json, @origin, 'pending', @idempotency_key,
         @created_at_ms, NULL, @expires_at_ms, NULL)
      ON CONFLICT (idempotency_key) WHERE state = 'pending' DO NOTHING
    `).run({
      id,
      capability,
      target,
      envelope_json: input.envelopeJson,
      origin,
      idempotency_key: idempotencyKey,
      created_at_ms: Math.trunc(createdAtMs),
      expires_at_ms: Math.trunc(expiresAtMs),
    });
    if (result.changes === 0) {
      const existing = rowToApproval(selectPendingByKey().get(idempotencyKey));
      if (existing) return { approval: existing, created: false };
      // The insert lost the race AND the winner already left `pending` between
      // the two statements: the caller asked for a durable record and the key is
      // now free, so this is a retry, not a silent no-op.
      throw invalidApproval('approval insert conflicted but no pending row holds the key; retry');
    }
    return { approval: rowToApproval(selectById().get(id)), created: true };
  }

  function getApproval(id) {
    return rowToApproval(selectById().get(String(id)));
  }

  function findPendingByIdempotencyKey(key) {
    return rowToApproval(selectPendingByKey().get(String(key)));
  }

  /**
   * The NEWEST row holding this key in ANY state — the read that
   * replaces the old `getKv`/`setKv` idempotency record.
   *
   * `findPendingByIdempotencyKey` is deliberately narrower (the partial unique
   * index only covers `state = 'pending'`), so it cannot answer "did this exact
   * payload already go out?". An owner saying "yes" twice in one turn would then
   * find no pending row, mint a SECOND row and send a second time. This read is
   * what lets `actions/approvals.js`'s `approveEnvelope` tell "already sent"
   * from "never decided" before it writes anything.
   */
  function findApprovalByKey(key) {
    return rowToApproval(selectNewestByKey().get(String(key)));
  }

  function listApprovals({ state = null, capability = null, limit = null } = {}) {
    const states = state == null ? null : (Array.isArray(state) ? state : [state]);
    if (states) {
      if (states.length === 0) throw invalidApproval('state must name at least one state');
      for (const value of states) assertState(value);
    }
    const conditions = [];
    const params = [];
    if (states) {
      conditions.push(`state IN (${states.map(() => '?').join(', ')})`);
      params.push(...states);
    }
    if (capability != null) {
      conditions.push('capability = ?');
      params.push(String(capability));
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const size = limit == null ? DEFAULT_LIST_LIMIT : clampLimit(limit);
    const rows = getDb().prepare(`
      SELECT * FROM approvals
      ${where}
      ORDER BY created_at_ms DESC, id DESC
      LIMIT ?
    `).all(...params, size);
    return rows.map(rowToApproval);
  }

  /**
   * Owner side: the durable row AND its one inbox item, or the row
   * that already holds `envelope.idempotencyKey` while still pending.
   *
   * Same contract as the pre-fix caller-side `requestApproval`, moved one process
   * over: it is pure DB (a SELECT, an INSERT and an inbox upsert), so it belongs
   * where the write handle is. The inbox item is written AFTER the approval row
   * exists — never the other way round — and is keyed by the row id, so
   * `approval:<id>` can only ever produce one item.
   */
  function requestApproval({ envelope, capability, target, origin, now } = {}) {
    if (!envelope || typeof envelope !== 'object') throw invalidApproval('requestApproval requires an envelope');
    const at = epochMs(now);
    const existing = findPendingByIdempotencyKey(envelope.idempotencyKey);
    if (existing) return existing;

    const created = createApproval({
      capability,
      target,
      origin,
      envelopeJson: JSON.stringify(envelope),
      idempotencyKey: envelope.idempotencyKey,
      createdAtMs: at,
      expiresAtMs: at + APPROVAL_TTL_MS,
    }, { now: at });
    if (!created.created) return created.approval;

    createInboxStoreModule({ getDb }).addInboxItem({
      kind: 'approval',
      title: `${created.approval.capability} → ${created.approval.target}`,
      sourceRef: `approval:${created.approval.id}`,
      priority: 1,
      dedupeKey: `approval:${created.approval.id}`,
      payload: { approval_id: created.approval.id },
    }, { now: () => at });

    return created.approval;
  }

  /**
   * The human decision, owner side. `now` is a NUMBER (see
   * epochMs). Returns `{approval, changed}` when the CAS was reached, or
   * `{error, approval?}` when it was refused:
   *   - `invalid_decision` — not one of DECISIONS;
   *   - `not_found`        — no such row;
   *   - `approval_expired` — the TTL lapsed; the row is marked `expired` first
   *                          and an expired approval is never a licence to send.
   * `changed: false` means the row had already left `pending`, so the caller must
   * NOT send (that is what makes a double click a no-op instead of a second email).
   */
  function markApprovalDecided(id, { decision, now } = {}) {
    if (!DECISIONS.includes(decision)) return { error: 'invalid_decision' };
    const at = epochMs(now);
    const row = getApproval(id);
    if (!row) return { error: 'not_found' };
    if (row.state === 'expired') return { error: 'approval_expired', approval: row };
    if (row.state !== 'pending') return { approval: row, changed: false };
    if (row.expires_at_ms <= at) {
      return { error: 'approval_expired', approval: expireIfOverdue(id, { now: at }).approval };
    }

    const nextState = decision === 'reject' ? 'rejected' : 'approved';
    const decided = markDecided(id, { state: nextState, decidedAtMs: at });
    if (!decided.changed || !decided.approval) {
      return { approval: decided.approval || getApproval(id), changed: false };
    }
    if (decision === 'approve_always') {
      // The standing rule is the EXACT target — "always" is about this
      // recipient/subject, never a glob the owner did not say out loud. A repeat
      // of the same rule is a no-op (the store's UNIQUE handles it).
      createPolicyStoreModule({ getDb }).createPolicy({
        capability: decided.approval.capability,
        target_pattern: decided.approval.target,
        decision: 'allow',
        note: 'approve always',
      }, { now: at });
    }
    return { approval: decided.approval, changed: true };
  }

  /** The state CAS. `changed: false` means the row was not `pending`. */
  function markDecided(id, { state, decidedAtMs }) {
    assertState(state);
    const at = Number(decidedAtMs);
    if (!Number.isFinite(at)) throw invalidApproval('decidedAtMs must be a finite epoch-ms number');
    const result = getDb().prepare(
      "UPDATE approvals SET state = ?, decided_at_ms = ? WHERE id = ? AND state = 'pending'"
    ).run(state, Math.trunc(at), String(id));
    return { changed: result.changes > 0, approval: rowToApproval(selectById().get(String(id))) };
  }

  /**
   * The second half: the send outcome, owner side. `result_json` is the
   * serialized sender result (actions/senders/index.js's resultJsonFor clamps it
   * to 4000 chars before it crosses the IPC boundary). Only an `approved` row can
   * take a result, so a replayed sender cannot overwrite a terminal state, and
   * `decided_at_ms` is left alone — it records when the HUMAN decided.
   */
  function setApprovalResult(id, { state, result_json }) {
    if (state !== 'sent' && state !== 'failed') {
      throw invalidApproval(`result state must be 'sent' or 'failed' (got ${JSON.stringify(state)})`);
    }
    const result = getDb().prepare(
      "UPDATE approvals SET state = ?, result_json = ? WHERE id = ? AND state = 'approved'"
    ).run(state, result_json == null ? null : String(result_json), String(id));
    return { changed: result.changes > 0, approval: rowToApproval(selectById().get(String(id))) };
  }

  /** The TTL sweep. Returns how many rows lapsed (0 on a quiet tick). */
  function expirePending({ now = Date.now } = {}) {
    const at = typeof now === 'function' ? now() : now;
    const value = Math.trunc(Number(at));
    if (!Number.isFinite(value)) throw invalidApproval('now must be a finite epoch-ms number');
    return getDb().prepare(
      "UPDATE approvals SET state = 'expired', decided_at_ms = ? WHERE state = 'pending' AND expires_at_ms <= ?"
    ).run(value, value).changes;
  }

  /** The per-row half: refuse a decision on a row whose TTL lapsed. */
  function expireIfOverdue(id, { now = Date.now } = {}) {
    const at = typeof now === 'function' ? now() : now;
    const value = Math.trunc(Number(at));
    if (!Number.isFinite(value)) throw invalidApproval('now must be a finite epoch-ms number');
    const result = getDb().prepare(
      "UPDATE approvals SET state = 'expired', decided_at_ms = ? WHERE id = ? AND state = 'pending' AND expires_at_ms <= ?"
    ).run(value, String(id), value);
    return { changed: result.changes > 0, approval: rowToApproval(selectById().get(String(id))) };
  }

  return {
    requestApproval,
    markApprovalDecided,
    createApproval,
    getApproval,
    findPendingByIdempotencyKey,
    findApprovalByKey,
    listApprovals,
    markDecided,
    setApprovalResult,
    expirePending,
    expireIfOverdue,
  };
}

module.exports = createApprovalStoreModule;
module.exports.STATES = STATES;
module.exports.TERMINAL_STATES = TERMINAL_STATES;
module.exports.DECISIONS = DECISIONS;
module.exports.APPROVAL_TTL_MS = APPROVAL_TTL_MS;

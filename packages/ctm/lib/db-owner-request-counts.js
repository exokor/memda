'use strict';

// MEASUREMENT ONLY.
//
// After every hub boot the DB-owner worker absorbs a brief storm of expired requests
// (hundreds of thousands to millions, mostly runtime-event / session-diagnostic writes) while catchUpTranscriptFiles
// occupies the writer. Nothing on the client side says WHICH producers issue them, so these
// counters attribute every request() attempt — including the ones REFUSED before they ever
// reach the worker — to the minute it was issued: per worker op, and per runtime-event /
// session-diagnostic NAME for the event writers.
//
// Stated bounds (enforced below, no I/O and no allocation beyond the current bucket):
//   * a fixed ring of the last REQUEST_COUNT_RING_MINUTES one-minute buckets;
//   * at most REQUEST_COUNT_KEY_MAX distinct op keys and REQUEST_COUNT_KEY_MAX distinct event
//     keys per bucket — every further key folds into `_other`;
//   * O(1) work per request (one clock read, one ring index, one map write).
const REQUEST_COUNT_RING_MINUTES = 30;
const REQUEST_COUNT_KEY_MAX = 64;
const REQUEST_COUNT_KEY_CLIP = 80;
// `refused` = the client never handed the op to the worker (quarantine, circuit breaker, worker
// not running, worker died/recycled mid-flight). Non-timeout failures are `error`.
const REQUEST_COUNT_OUTCOMES = Object.freeze(['ok', 'timeout', 'refused', 'error']);

// Errors that mean "the client refused / could not reach the worker" rather than "the op ran
// and failed" — the refused share of the boot storm.
const REQUEST_REFUSED_CODES = new Set([
  'CTM_DB_OWNER_OP_QUARANTINED',
  'CTM_DB_OWNER_WORKER_DEGRADED',
  'CTM_DB_OWNER_WORKER_DISABLED',
  'CTM_DB_OWNER_WORKER_EXITED',
  'CTM_DB_OWNER_WORKER_FATAL',
  'CTM_DB_OWNER_WORKER_RECYCLED',
  'CTM_DB_OWNER_ISOLATION_RECYCLED',
  'CTM_DB_OWNER_CLOSED',
  'CTM_DB_OWNER_CLOSING',
]);

function _requestCountOutcome(error) {
  return error && REQUEST_REFUSED_CODES.has(error.code) ? 'refused' : 'error';
}

// Ops whose payload carries a runtime-event / session-diagnostic NAME. BOTH dispatch shapes
// reach this client: the direct worker op (payload = { events | entries } — see
// workers/db-owner-worker.js case 'appendRuntimeEventsBatch' and db.js flushSessionDiagnostics)
// and the generic `runDbMutation` wrapper (payload = { action, args } — server.js's
// configureOwnerMutations dispatch for db.js's appendRuntimeEvent/addSessionDiagnostic).
// addSessionDiagnostic has no separate batch op: db.js's flushSessionDiagnostics IS its batch
// form (its entries each carry the diagnostic name in `event`).
const RUNTIME_EVENT_WRITE_OPS = new Set([
  'appendRuntimeEvent',
  'appendRuntimeEventsBatch',
  'addSessionDiagnostic',
  'flushSessionDiagnostics',
]);

function _eventNameText(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  return text ? text.slice(0, REQUEST_COUNT_KEY_CLIP) : '';
}

// The NAME a runtime-event / diagnostic row is written under: `type` for ctm_runtime_events
// (db.js normalizeRuntimeEvent) and `event` for session_diagnostics (db.js addSessionDiagnostic's
// second argument, and a flush entry's `event`). Tolerates the object or the bare-string form.
function _runtimeEventName(candidate) {
  if (typeof candidate === 'string') return _eventNameText(candidate);
  if (!candidate || typeof candidate !== 'object') return '';
  return _eventNameText(candidate.type) || _eventNameText(candidate.event)
    || _eventNameText(candidate.kind) || _eventNameText(candidate.name);
}

// Names contributed by ONE request, or null when this op is not an event/diagnostic write.
// A batch contributes one entry per element. An unnamed write still counts, as 'unknown'.
function _runtimeEventNamesFor(op, payload) {
  if (!payload || typeof payload !== 'object') return null;
  const action = op === 'runDbMutation' ? String(payload.action || '') : String(op || '');
  if (!RUNTIME_EVENT_WRITE_OPS.has(action)) return null;
  const args = Array.isArray(payload.args) ? payload.args : null;
  const batch = Array.isArray(payload.events) ? payload.events
    : (Array.isArray(payload.entries) ? payload.entries : null);
  if (batch) return batch.map((item) => _runtimeEventName(item) || 'unknown');
  if (args && Array.isArray(args[0])) {
    return args[0].map((item) => _runtimeEventName(item) || 'unknown');
  }
  // Diagnostics take their name from the second db.js argument (the first is the session id);
  // runtime events are the event object itself.
  const single = action === 'addSessionDiagnostic'
    ? (_runtimeEventName(payload.event) || _runtimeEventName(payload.kind) || _runtimeEventName(args?.[1]))
    : (_runtimeEventName(payload.event) || _runtimeEventName(args?.[0]) || _runtimeEventName(payload));
  return [single || 'unknown'];
}

function _minuteStartMs(nowMs) {
  return Math.floor(nowMs / 60000) * 60000;
}

function _newOpCounts() {
  return { requested: 0, ok: 0, timeout: 0, refused: 0, error: 0 };
}

// Fixed-size per-minute request counter. Takes its clock as an option so tests can drive
// simulated minutes without sleeping (the client itself has no time injection).
class DbOwnerRequestsPerMinute {
  constructor(options = {}) {
    this.enabled = options.enabled !== false;
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.ringMinutes = Math.max(1, Math.trunc(Number(options.ringMinutes)) || REQUEST_COUNT_RING_MINUTES);
    this.keyMax = Math.max(1, Math.trunc(Number(options.keyMax)) || REQUEST_COUNT_KEY_MAX);
    this._buckets = [];
  }

  // The current minute's bucket, created on demand — at most one push + one eviction per
  // minute boundary, so the per-request cost stays O(1).
  _bucket() {
    const minuteStartMs = _minuteStartMs(this.now());
    const last = this._buckets[this._buckets.length - 1];
    if (last && last.minuteStartMs === minuteStartMs) return last;
    const bucket = { minuteStartMs, byOp: {}, byEvent: {}, opKeys: 0, eventKeys: 0 };
    this._buckets.push(bucket);
    while (this._buckets.length > this.ringMinutes) this._buckets.shift();
    return bucket;
  }

  _opEntry(bucket, op) {
    const key = String(op || 'unknown').slice(0, REQUEST_COUNT_KEY_CLIP);
    const existing = bucket.byOp[key];
    if (existing) return existing;
    if (bucket.opKeys >= this.keyMax) {
      if (!bucket.byOp._other) bucket.byOp._other = _newOpCounts();
      return bucket.byOp._other;
    }
    const entry = _newOpCounts();
    bucket.byOp[key] = entry;
    bucket.opKeys += 1;
    return entry;
  }

  _bumpEvent(bucket, name) {
    const key = String(name || 'unknown').slice(0, REQUEST_COUNT_KEY_CLIP);
    if (bucket.byEvent[key] !== undefined) {
      bucket.byEvent[key] += 1;
      return;
    }
    if (bucket.eventKeys >= this.keyMax) {
      bucket.byEvent._other = (bucket.byEvent._other || 0) + 1;
      return;
    }
    bucket.byEvent[key] = 1;
    bucket.eventKeys += 1;
  }

  recordRequest(op, payload) {
    if (!this.enabled) return;
    const bucket = this._bucket();
    this._opEntry(bucket, op).requested += 1;
    const names = _runtimeEventNamesFor(op, payload);
    if (!names) return;
    for (const name of names) this._bumpEvent(bucket, name);
  }

  recordOutcome(op, outcome) {
    if (!this.enabled) return;
    const key = REQUEST_COUNT_OUTCOMES.includes(outcome) ? outcome : 'error';
    this._opEntry(this._bucket(), op)[key] += 1;
  }

  // Oldest bucket first, the current minute last. Empty when the flag turns attribution off.
  snapshot() {
    if (!this.enabled) return [];
    return this._buckets.map((bucket) => {
      const byOp = {};
      for (const [op, counts] of Object.entries(bucket.byOp)) byOp[op] = { ...counts };
      return { minuteStartMs: bucket.minuteStartMs, byOp, byEvent: { ...bucket.byEvent } };
    });
  }
}

module.exports = { DbOwnerRequestsPerMinute, requestCountOutcome: _requestCountOutcome };

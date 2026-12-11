'use strict';

// The HUB-side relayed typing rollup — the row that did not exist. Local sessions write
// their `typing-latency-rollup` row where the session runs (lib/typing-interaction-trace.js); a
// session the hub only RELAYS as a mirror wrote nothing on the hub, so the owner-visible
// key-to-paint distribution of a relayed session was unmeasured.
//
// The hub has the browser's stamps (the `input` frame carries `interactionId` +
// `interactionStartedAt`, and the browser's `ack` carries the interaction ids it painted) and it has
// the link truth (lib/relay-link-rtt.js). The BOX's own offsets (PTY-written / frame-offered) and
// its load arrive on the EXISTING frame meta. This
// module joins the three into one row per (machine, session, minute) and emits it through the same
// `recordDiagnostic` sink the local rollup uses, under the same event name, with the additive
// fields: `relayed: true`, `machine`, `linkRttP50Ms`, `linkRttP95Ms`, `linkDownMs`, `boxLoad1`,
// `boxCpuSome10`, `boxMainLoopBlockedMs`.
//
// A row exists only for OWNER-VISIBLE keys. `noteRelayedInput` is called with `hasViewer`
// true only when a hub browser is actually viewing the session; a hidden/programmatic input (no
// state-sync viewer) and an input with no browser keydown stamp (`interactionStartedAt` 0) are
// dropped before any bucket is created, so they can never write a relayed row.
//
// Local sessions never reach this module: nothing calls note* for them, so a local row carries none
// of the new fields.
//
// Module state, like lib/relay-input-rollup.js: PURE (the clock and the sink are the caller's),
// bounded (ROLLUP_MAX_BUCKETS, oldest dropped), with an unref'd backstop tick so a burst followed by
// silence is still written within ~60-75 s. Nothing here requires the relay back, so lib/** stays
// acyclic.

const relayLinkRtt = require('./relay-link-rtt');
const lqWiring = require('./link-quality-wiring'); // link-quality: the box meta's second consumer (the estimator's cause attribution)

const ROLLUP_BUCKET_MS = 60000; // per-MINUTE buckets.
const ROLLUP_FLUSH_TICK_MS = 15000; // the backstop tick: a bucket is written within ~60-75 s of its first key.
const ROLLUP_MAX_BUCKETS = 256; // bounded memory: cap open buckets, evict the oldest.
const ROLLUP_MAX_KEYS = 512; // per bucket: the interactionIds held for the ack join.

/** Open buckets, keyed `machine \0 session`; module state (mirrors lib/relay-input-rollup.js). */
const _buckets = new Map();
/** The last box meta seen per `machine \0 session`, so a frame that arrives before a key still counts. */
const _boxMeta = new Map();
let _timer = null;

function _str(value, max = 200) {
  if (value === undefined || value === null) return '';
  return String(value).slice(0, max);
}

function _numOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function _key(machine, sessionId) {
  return `${machine}\u0000${sessionId}`;
}

function _armTimer() {
  if (_timer) return;
  /* deadline-exempt: the rollup's backstop flush tick — unref'd, reports a closed minute, and is cleared by _resetForTests(); never a recovery or resume deadline */
  _timer = setInterval(() => {
    try {
      flushRelayTypingRollups();
    } catch {
      /* expected: a flush fault must never break the backstop tick */
    }
  }, ROLLUP_FLUSH_TICK_MS);
  if (_timer && typeof _timer.unref === 'function') _timer.unref();
}

function _clearTimer() {
  if (!_timer) return;
  try {
    clearInterval(_timer);
  } catch {
    /* expected: an interval that already fired and was cleared is a no-op */
  }
  _timer = null;
}

function _percentile(sorted, q) {
  if (!sorted.length) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[index];
}

function _openBucket(deps, machine, sessionId, now) {
  const key = _key(machine, sessionId);
  let bucket = _buckets.get(key);
  // a bucket closes when the minute rolls over on the next event.
  if (bucket && now - bucket.startMs >= ROLLUP_BUCKET_MS) {
    _emitBucket(bucket);
    _buckets.delete(key);
    bucket = null;
  }
  if (!bucket) {
    while (_buckets.size >= ROLLUP_MAX_BUCKETS) { const oldest = _buckets.keys().next().value; _emitBucket(_buckets.get(oldest)); _buckets.delete(oldest); }
    bucket = { machine, sessionId, startMs: now, count: 0, painted: 0, ktp: [], keys: new Map(), deps };
    _buckets.set(key, bucket);
  }
  return bucket;
}

/**
 * Record one owner-visible RELAYED keystroke on the hub. Called from the relay's dispatch seam for
 * a mirror session's `input` frame.
 *
 * @param {{ now?: () => number, recordDiagnostic?: Function }} deps
 * @param {{ machine: string, sessionId: string, interactionId?: string, keydownAt: number,
 *           agentType?: string, clientId?: string, hasViewer: boolean }} entry
 *   `hasViewer` is true iff a hub browser is viewing the session; `keydownAt` is the browser's
 *   `interactionStartedAt`. A hidden/programmatic input (`hasViewer` false) or one with no
 *   keydown stamp (`keydownAt` not a positive finite number) writes nothing.
 */
function noteRelayedInput(deps, entry) {
  if (!entry || entry.hasViewer !== true) return; // Never an owner-invisible key
  const keydownAt = Number(entry.keydownAt);
  if (!Number.isFinite(keydownAt) || keydownAt <= 0) return; // browserKeydownMs 0 -> not owner-visible
  const machine = _str(entry.machine);
  const sessionId = _str(entry.sessionId);
  if (!machine || !sessionId) return;
  const d = deps && typeof deps === 'object' ? deps : {};
  const now = typeof d.now === 'function' ? Number(d.now()) : Date.now();
  const bucket = _openBucket(d, machine, sessionId, now);
  bucket.count += 1;
  if (entry.agentType) bucket.agentType = _str(entry.agentType, 60);
  if (entry.clientId) bucket.clientId = _str(entry.clientId, 120);
  const interactionId = _str(entry.interactionId, 120);
  if (interactionId && bucket.keys.size < ROLLUP_MAX_KEYS) bucket.keys.set(interactionId, keydownAt);
  _armTimer();
}

/**
 * Record the browser's paint of relayed keys (the `ack` frame's interaction ids). Joins each id to
 * its keydown and contributes one key-to-paint sample when the span is a real, non-negative one.
 */
function noteRelayedAck(deps, entry) {
  if (!entry) return;
  const machine = _str(entry.machine);
  const sessionId = _str(entry.sessionId);
  if (!machine || !sessionId) return;
  const bucket = _buckets.get(_key(machine, sessionId));
  if (!bucket) return;
  const at = Number.isFinite(Number(entry.at)) ? Number(entry.at) : (typeof deps?.now === 'function' ? Number(deps.now()) : Date.now());
  const ids = Array.isArray(entry.interactionIds) ? entry.interactionIds.slice(0, 64) : [];
  for (const raw of ids) {
    const interactionId = _str(raw, 120);
    if (!interactionId) continue;
    const keydownAt = bucket.keys.get(interactionId);
    if (!Number.isFinite(keydownAt)) continue;
    bucket.keys.delete(interactionId);
    const ktpMs = at - keydownAt;
    if (Number.isFinite(ktpMs) && ktpMs >= 0) {
      bucket.ktp.push(ktpMs);
      bucket.painted += 1;
    }
  }
}

/**
 * Record the box's frame meta — its load and its PTY-written frame-offered offsets. The
 * last meta in the minute is the one the row reports; meta arriving before any key is still kept, so
 * the first key of the minute carries it.
 */
function noteRelayedFrameMeta(deps, machine, sessionId, frame) {
  const meta = frame && typeof frame === 'object' ? frame.boxMeta : null;
  if (!meta || typeof meta !== 'object') return;
  // link-quality: the same meta feeds
  // the box's estimator, which attributes a slow link to 'box-busy' or 'network'. Flag OFF: a no-op.
  lqWiring.noteBoxMeta(machine, meta, deps);
  const id = _str(machine);
  const sid = _str(sessionId);
  if (!id || !sid) return;
  const key = _key(id, sid);
  const entry = {
    boxLoad1: _numOrNull(meta.load1),
    boxCpuSome10: _numOrNull(meta.cpuSome10),
    boxMainLoopBlockedMs: _numOrNull(meta.mainLoopBlockedMs),
    ptyWrittenP95Ms: _numOrNull(meta.ptyWrittenP95Ms),
    emitOfferedP95Ms: _numOrNull(meta.emitOfferedP95Ms),
    frameSentP95Ms: _numOrNull(meta.frameSentP95Ms),
  };
  if (_boxMeta.size >= ROLLUP_MAX_BUCKETS && !_boxMeta.has(key)) _boxMeta.delete(_boxMeta.keys().next().value);
  _boxMeta.set(key, entry);
}

/** The one diagnostic row for a closed bucket. */
function _detailsOf(bucket) {
  const ktp = bucket.ktp.slice().sort((a, b) => a - b);
  const meta = _boxMeta.get(_key(bucket.machine, bucket.sessionId)) || {};
  const link = relayLinkRtt.linkStatsFor(bucket.machine, Math.floor(bucket.startMs / 60000) * 60000, bucket.deps);
  return {
    sessionId: bucket.sessionId,
    clientId: bucket.clientId || '',
    provider: bucket.agentType || '',
    minuteStartedAt: bucket.startMs,
    count: bucket.count,
    paintedCount: bucket.painted,
    ktpSamples: ktp.length,
    // The "existing fields" of the local row, at the same names: a reader can compare a relayed
    // row with a local one without a second code path. Relay gaps it cannot measure stay 0.
    p50Ms: _percentile(ktp, 0.5),
    p95Ms: _percentile(ktp, 0.95),
    p99Ms: _percentile(ktp, 0.99),
    maxMs: ktp.length ? ktp[ktp.length - 1] : 0,
    // The local row's invariant is count === paintedCount + unpainted. A relayed bucket is TERMINAL
    // at flush (it is dropped here, so no later paint can join it), which makes the keys the join did
    // not complete exactly the unpainted ones — a hard 0 would read as "every key painted" while
    // paintedCount says otherwise.
    unpainted: Math.max(0, bucket.count - bucket.painted),
    unpaintedByLastStage: {}, // the relay cannot stage a key that never painted: no stage evidence
    unpaintedMaxMs: 0,
    ptyWrittenP95Ms: meta.ptyWrittenP95Ms == null ? 0 : meta.ptyWrittenP95Ms,
    frameSentP95Ms: meta.frameSentP95Ms == null ? 0 : meta.frameSentP95Ms,
    emitOfferedP95Ms: meta.emitOfferedP95Ms == null ? 0 : meta.emitOfferedP95Ms,
    // additive fields — the relay/box truth of this minute.
    relayed: true,
    machine: bucket.machine,
    linkRttP50Ms: link.rttP50Ms,
    linkRttP95Ms: link.rttP95Ms,
    linkDownMs: link.linkDownMs,
    boxLoad1: meta.boxLoad1 == null ? 0 : meta.boxLoad1,
    boxCpuSome10: meta.boxCpuSome10 == null ? null : meta.boxCpuSome10, // PSI is Linux-only; null means "not measured here"
    boxMainLoopBlockedMs: meta.boxMainLoopBlockedMs == null ? 0 : meta.boxMainLoopBlockedMs,
  };
}

function _emitBucket(bucket) {
  if (!bucket || bucket.count <= 0) return; // No owner-visible key -> no row
  const sink = bucket.deps && typeof bucket.deps.recordDiagnostic === 'function' ? bucket.deps.recordDiagnostic : null;
  if (!sink) return;
  try {
    sink(bucket.sessionId, 'typing-latency-rollup', _detailsOf(bucket));
  } catch {
    /* expected: a diagnostics-sink fault must never break relayed frame delivery */
  }
}

/**
 * flush. Write every open bucket whose minute has elapsed and drop it. Called by the unref'd
 * backstop timer and directly by a test (advance the injected clock past ROLLUP_BUCKET_MS first).
 * Returns the number of rows written.
 */
function flushRelayTypingRollups() {
  let written = 0;
  for (const [key, bucket] of [..._buckets]) {
    const now = bucket.deps && typeof bucket.deps.now === 'function' ? Number(bucket.deps.now()) : Date.now();
    if (now - bucket.startMs < ROLLUP_BUCKET_MS) continue;
    _emitBucket(bucket);
    _buckets.delete(key);
    written += 1;
  }
  if (_buckets.size === 0) _clearTimer();
  return written;
}

/** Test seam: the buckets, the box-meta cache and the backstop timer are process-lifetime state. */
function _resetForTests() {
  _buckets.clear();
  _boxMeta.clear();
  _clearTimer();
}

module.exports = {
  ROLLUP_BUCKET_MS,
  ROLLUP_FLUSH_TICK_MS,
  ROLLUP_MAX_BUCKETS,
  noteRelayedInput,
  noteRelayedAck,
  noteRelayedFrameMeta,
  flushRelayTypingRollups,
  _resetForTests,
};

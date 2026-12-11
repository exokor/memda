'use strict';

// The session-list broadcast's fan-out payload
// (`{ type: 'sessions', restoring, sessions: [...] }`) used to go through ONE synchronous
// `JSON.stringify` of the whole array on the main thread (`broadcast:stringify` [perf-lag] —
// the same shape of block `buildSlicedPayloads` already
// removed from the BUILD side. The primary path now serialises once, off the main thread, via
// the `serializeSessionListPayload` read-pool op (server.js `_finishBroadcast`); this module is
// the on-main FALLBACK for when the pool is unavailable/breaker-open, so the fallback can never
// regress to the single whole-collection stringify this module forbids.
//
// `serializeSessionListSliced` builds the sessions-array TEXT in slices of `yieldEvery` elements
// (stringifying each element with the real `JSON.stringify` — never a hand-rolled escaper),
// yielding the event loop between slices with the same primitive `buildSlicedPayloads` uses. The
// non-array envelope fields (`type`, `restoring`, and any others the caller passes) are stringified
// normally via one `JSON.stringify` call on a skeleton object where `sessions` is replaced by a
// unique sentinel string, so envelope encoding (key order, undefined-omission, escaping) is 100%
// native — only the array's own text is spliced in afterward. This makes the result byte-identical
// to `JSON.stringify(payload)` for any envelope shape, not just the exact 3-key broadcast envelope.
const _SENTINEL_RAW = '\u0000CTM_BROADCAST_SLICE_SENTINEL\u0000';
const _SENTINEL_QUOTED = JSON.stringify(_SENTINEL_RAW);
const crypto = require('node:crypto');
const { ADMISSION_RESULTS, DEFAULTS: ADMISSION_DEFAULTS } = require('./ws-send-admission');
// The row key of the delta is the SAME canonicalisation the consumers use (`rowIdKey`), so it
// comes from the one UMD core the page and the hub link share rather than being restated here.
// So is the hash's as-of projection (`canonicalRowForHash`) — the producer and the
// consumer that re-projects those rows must agree on what "the same row, later" means, and the one
// module that both sides already load is the only place that can promise that.
// And so is the row diff (`diffRowPaths`) — the paths a patch names are read back by the
// consumer's own applier, so both halves of a patch come from this one module.
// And the as-of re-projection (`reprojectRow`) — a patch's VALUES belong to the frame's
// clock, and the only code that knows what a row looks like once it has been moved to that clock is
// the consumer's own projection, from the same module.
const { rowIdKey, canonicalRowForHash, diffRowPaths, reprojectRow } = require('../public/js/core/session-list-delta-client');

function _defaultYieldTick() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function serializeSessionListSliced(payload, opts = {}) {
  const yieldEvery = Math.max(1, Number(opts.yieldEvery) || 64);
  const yieldBytes = Math.max(1, Number(opts.yieldBytes) || 256 * 1024);
  const yieldTick = opts.yieldTick || _defaultYieldTick;
  const runSlice = opts.runSlice || ((fn) => fn());
  const sessions = Array.isArray(payload?.sessions) ? payload.sessions : [];
  const n = sessions.length;
  const parts = new Array(n);

  let i = 0;
  let pendingRecord = null;
  while (i < n) {
    const sliceStart = i;
    let serializedBytes = 0;
    runSlice(() => {
      while (i < n && i - sliceStart < yieldEvery) {
        // Hold a row that crossed the previous slice's byte boundary rather than
        // stringifying it again after yielding: `toJSON` is observable work.
        const record = pendingRecord || (() => {
          const result = JSON.stringify(sessions[i]);
          const serialized = result === undefined ? 'null' : result;
          return { serialized, bytes: Buffer.byteLength(serialized) };
        })();
        pendingRecord = null;
        if (i > sliceStart && serializedBytes + record.bytes > yieldBytes) {
          pendingRecord = record;
          break;
        }
        parts[i] = record.serialized;
        i += 1;
        serializedBytes += record.bytes;
        // A record larger than the byte budget is valid work by itself. Finish it once,
        // then yield before the next record instead of repeatedly retrying it in a hot loop.
        if (record.bytes > yieldBytes) break;
      }
    });
    if (i < n) await yieldTick();
  }
  const sessionsJson = `[${parts.join(',')}]`;

  const skeleton = JSON.stringify({ ...payload, sessions: _SENTINEL_RAW });
  const idx = skeleton.indexOf(_SENTINEL_QUOTED);
  if (idx === -1) {
    throw new Error('broadcast-serialize: sentinel not found in envelope skeleton');
  }
  return skeleton.slice(0, idx) + sessionsJson + skeleton.slice(idx + _SENTINEL_QUOTED.length);
}

// Worker-side (already off-main) serialisation: one plain `JSON.stringify` of the exact envelope
// shape `_finishBroadcast` builds, no slicing needed since this runs on the read-pool worker
// thread, not the main loop. Kept here (not inlined in workers/read-pool-worker.js) so the two
// serialisation paths — the primary off-thread op and the on-main fallback above — share one
// normalization of the envelope shape and stay trivially byte-identical to each other.
// The one capability this module defines. Spelled here (the fan-out is its reader) and in
// lib/remote-machine-create.js (the dialer that declares it), the same two-site spelling
// lib/tunnel-ws-compression.js already documents for the token shape `[a-z0-9-]{1,32}`.
const SESSIONS_DELTA_CAP = 'sessions-delta';

// One flag gates
// the lean browser list stream for rollback: default ON, off only for an explicit '0'. Read per call.
function parityEnabled(env = process.env) { return String((env && env.CTM_HUB_DESKTOP_PARITY) || '') !== '0'; }
// The minimum interval between two DEBOUNCED session-list flushes, so between two debounced frames
// to any socket (every browser socket receives every flush). Immediate triggers do not wait for it.
const LIST_DELTA_MIN_INTERVAL_MS = 250;
let _lastSessionListFlushAt = 0;
// The flush clock the floor measures from (server/parts/46-heartbeat-token.js `_doBroadcastSessionList`).
function noteSessionListFlush(at = Date.now()) { _lastSessionListFlushAt = Number(at) || 0; }
// The delay a newly armed debounce timer waits: its own `baseMs`, stretched so the flush lands no sooner
// than LIST_DELTA_MIN_INTERVAL_MS after the previous flush of either kind. Flag off = `baseMs`.
function debouncedListFlushDelayMs(baseMs, at = Date.now()) {
  if (!parityEnabled()) return baseMs;
  return Math.max(baseMs, LIST_DELTA_MIN_INTERVAL_MS - ((Number(at) || 0) - _lastSessionListFlushAt));
}

// What the socket last declared with `view`. A `window-hidden` declaration marks it silent for
// the session-list stream (server/parts/46-heartbeat-token.js `_partitionSessionClients` leaves it
// out of the browser fan-out, so its cursor goes stale and the next frame it gets is the full list —
// the base-mismatch path of `_frameForClient`). The next non-hidden declaration clears the mark and
// asks the registered wake handler for ONE frame, so the woken page is never left with an old list.
let _sessionListWakeHandler = null;
function onSessionListViewWake(handler) { _sessionListWakeHandler = typeof handler === 'function' ? handler : null; }
function noteSessionListView(ws, msg) {
  if (!ws || typeof ws !== 'object' || !msg || msg.type !== 'view') return null;
  const wasHidden = ws._sessionListHidden === true;
  if (msg.reason === 'window-hidden') {
    if (!parityEnabled()) return null;
    ws._sessionListHidden = true;
    return wasHidden ? null : 'hidden';
  }
  if (!wasHidden) return null;
  ws._sessionListHidden = false;
  try { if (_sessionListWakeHandler) _sessionListWakeHandler(ws); }
  catch (error) { console.error('[broadcast] session-list wake handler failed:', error && (error.stack || error.message || error)); }
  return 'wake';
}

// (browser stream only): the delta whose `order` equals its base's order, with `order` replaced by
// `orderUnchanged:true` IN PLACE (same key position). `rowHashes` are the frame's own `[id, hash]`
// pairs, so the order text is rebuilt exactly as `_deltaJson` wrote it; `order` is always followed
// only by envelope scalars, so the LAST occurrence is the field (a row value cannot come after it).
// null = no lean form (the text was not found); the caller then sends the delta as built.
function leanOrderDelta(delta, rowHashes) {
  if (typeof delta !== 'string' || !Array.isArray(rowHashes)) return null;
  const orderText = ',"order":[' + rowHashes.map((entry) => _jsonId(entry && entry[0])).join(',') + ']';
  const at = delta.lastIndexOf(orderText);
  if (at < 0) return null;
  return delta.slice(0, at) + ',"orderUnchanged":true' + delta.slice(at + orderText.length);
}

function _sameOrder(baseRowHashes, rowHashes) {
  if (!Array.isArray(baseRowHashes) || !Array.isArray(rowHashes) || baseRowHashes.length !== rowHashes.length) return false;
  for (let i = 0; i < rowHashes.length; i += 1) {
    if (!baseRowHashes[i] || !rowHashes[i] || baseRowHashes[i][0] !== rowHashes[i][0]) return false;
  }
  return true;
}

// `env` for a serializer-built session-list string, without a JSON.parse + JSON.stringify per
// socket. The string is JSON.stringify output (or spliced from it), so `JSON.stringify(JSON.parse(s))`
// is `s` and stamping appends `env` as the LAST key: the result is byte-identical to the parse/stamp/
// stringify path. `stamp(stub)` is the caller's own stamper (it advances that socket's env serial).
// Returns { payload, decoded } (decoded = the `{ type, env }` stub the caller's counters read), or null
// for anything that is not such a string — the caller then takes its ordinary path.
const _SESSION_LIST_PREFIXES = [['{"type":"sessions-delta",', 'sessions-delta'], ['{"type":"sessions",', 'sessions']];
function stampSessionListEnv(payload, stamp) {
  if (typeof payload !== 'string' || typeof stamp !== 'function' || payload.charCodeAt(payload.length - 1) !== 125) return null;
  for (const [prefix, type] of _SESSION_LIST_PREFIXES) {
    if (!payload.startsWith(prefix)) continue;
    const stub = { type };
    stamp(stub);
    if (!stub.env || typeof stub.env !== 'object') return null;
    return { payload: payload.slice(0, -1) + ',"env":' + JSON.stringify(stub.env) + '}', decoded: stub };
  }
  return null;
}

function serializeSessionListEnvelope(payload) {
  return JSON.stringify({
    type: payload?.type,
    restoring: payload?.restoring,
    sessions: Array.isArray(payload?.sessions) ? payload.sessions : [],
    // The hub's "a registered box has not delivered its catalog yet" count
    // rides the sessions frame (server.js _finishBroadcast adds it only when a machine is enabled).
    // Carry it when present so the off-main path matches the sliced on-main one byte for byte;
    // a zero-machine envelope stays the exact three-key object it has always been.
    ...(payload && payload.machinesPending !== undefined ? { machinesPending: payload.machinesPending } : {}),
    // A PEER catalog stream names the provider instance
    // that owns every row it carries, plus that stream's epoch, on the full payload AND every delta.
    // Both are absent for the browser stream, so its bytes are exactly what they were (the earlier
    // conditional spreads above only fire when a caller assigned the field).
    ...(payload && payload.catalogOwnerInstanceId !== undefined ? { catalogOwnerInstanceId: payload.catalogOwnerInstanceId } : {}),
    ...(payload && payload.catalogEpoch !== undefined ? { catalogEpoch: payload.catalogEpoch } : {}),
    // Remote-catalog partial frame: a peer frame says whether the box withheld rows it could not
    // prove it owns; absent for the browser stream, so its bytes are unchanged.
    ...(payload && payload.complete !== undefined ? { complete: payload.complete } : {}),
    // Every sessions frame carries the
    // broadcast's `listSeq`, the cursor a `sessions-delta` is diffed against. Last key, so the
    // earlier payload is byte-identical up to the appended field for a client that never declares
    // the capability. Absent (not `undefined`-valued) when the caller did not assign one, so the
    // worker op stays usable from a test harness that builds a bare envelope.
    ...(payload && payload.listSeq !== undefined ? { listSeq: payload.listSeq } : {}),
  });
}

// server.js glue: DI factory so the read-pool call + breaker + on-main-fallback wiring for
// `_finishBroadcast` lives here, not in server.js (which is at its file-size ceiling). Callers
// inject the server's own `_offthreadRead`/`createReadPoolBreaker`/perf-probe wrapper; this module
// stays pure/unit-testable and server.js keeps a one-call construction site.
function createBroadcastPayloadSerializer({
  offthreadRead, createBreaker, runSyncProbed, wsSend, onSendError, isSnapshotCurrent, onObsolete,
  timeoutMs = 2000, degradeAfter = 2, cooldownMs = 5000, coalesceKey = 'sessions-broadcast',
  // The bulk high-water the drain flush waits for. Matches ws-send-admission's default, so
  // "flush when bufferedAmount <= this" is exactly "the next send admits" (no manual retry loop).
  bulkHighWaterBytes = ADMISSION_DEFAULTS.bulkHighWaterBytes,
  // The fallback drain check when the socket emits no 'drain' (a plain `ws` does not).
  // Tests pin it small so a mock-timer advance is deterministic and never a real sleep.
  drainPollMs = 250,
  // The clock each frame's `asOf` names. `Date.now` in production; a test/replay seam
  // can pin it so a delta's `asOf` and the rows a client re-projects onto it are one known instant.
  now = Date.now,
}) {
  for (const [name, callback] of [['isSnapshotCurrent', isSnapshotCurrent], ['onObsolete', onObsolete]]) {
    if (callback !== undefined && typeof callback !== 'function') throw new TypeError(name + ' must be a function');
  }
  const breaker = createBreaker({ degradeAfter, cooldownMs });
  // The LATEST-WINS
  // deferral of a full peer-catalog frame. A bulk `sessions` frame over the bulk high-water is not
  // dropped and never closes the socket (ws-send-admission returns DEFERRED_BULK); when the CALLER
  // opted in (`deferFullBulk`, the peer stream only), this serializer keeps AT MOST ONE pending full
  // frame per socket -- a newer full frame replaces it -- and writes it once the socket drains
  // (`bufferedAmount <= bulkHighWaterBytes`), via the socket's own 'drain' event when it has one and
  // a `drainPollMs` check otherwise. The pending frame is the RAW payload (un-stamped by `_wsSend`),
  // so re-writing it through the same `wsSend` choke point stamps `env` exactly once.
  const _pendingFull = new WeakMap(); // ws -> { frame, listSeq }
  const _drainTimers = new WeakMap(); // ws -> Timeout
  const _drainListeners = new WeakMap(); // ws -> the one-shot 'drain' listener registered for it
  const _bulkHighWater = Math.max(0, Number(bulkHighWaterBytes) || 0);
  const _drainPollMs = Math.max(1, Number(drainPollMs) || 250);

  function _clearDrainTimer(ws) {
    const timer = _drainTimers.get(ws);
    if (timer) { clearTimeout(timer); _drainTimers.delete(ws); }
  }

  function _clearDrainListener(ws) {
    const fn = _drainListeners.get(ws);
    if (!fn) return;
    _drainListeners.delete(ws);
    if (typeof ws.removeListener === 'function') {
      try { ws.removeListener('drain', fn); } catch {
        /* expected: a socket being torn down may refuse a removeListener; the pending is cleared anyway */
      }
    }
  }

  function _dropPendingFull(ws) {
    _pendingFull.delete(ws);
    _clearDrainTimer(ws);
    _clearDrainListener(ws);
  }

  /**
   * Write the one pending full frame for `ws` if the socket has drained. Returns
   * 'sent' (written, the client cursor now names this frame's `listSeq`), 'still-deferred' (the
   * socket is still over the bulk high-water, or the write raced back over it), or 'none' (nothing
   * pending, or the socket is gone). A delivered write advances `_sessionsListSeq`/`_sessionsListOrderSeq`
   * to the pending frame's sequence, so the next frame is a `sessions-delta` against exactly the frame
   * the peer actually holds -- never a second full resend.
   */
  function flushPendingFull(ws) {
    const pending = ws && _pendingFull.get(ws);
    if (!pending) return 'none';
    if (ws.readyState !== 1) { _dropPendingFull(ws); return 'none'; }
    // Still over the mark: keep the frame pending and re-arm, so the poll keeps checking until the
    // socket drains (a one-shot check would strand the frame the moment it first fired early).
    if (Number(ws.bufferedAmount || 0) > _bulkHighWater) { _armDrainFlush(ws); return 'still-deferred'; }
    _pendingFull.delete(ws);
    _clearDrainTimer(ws);
    _clearDrainListener(ws);
    let result;
    try { result = wsSend(ws, pending.frame); }
    catch { result = ADMISSION_RESULTS.DROPPED_BACKPRESSURE; }
    if (result === ADMISSION_RESULTS.SENT) {
      ws._sessionsListSeq = pending.listSeq;
      ws._sessionsListOrderSeq = pending.listSeq;
      return 'sent';
    }
    // The buffer grew back over the mark (or the write failed) between the check and the send: keep
    // the frame pending and re-arm the drain check rather than losing it.
    if (ws.readyState === 1) { _pendingFull.set(ws, pending); _armDrainFlush(ws); }
    return 'still-deferred';
  }

  function _armDrainFlush(ws) {
    if (!_pendingFull.has(ws)) return;
    // A one-shot drain listener, registered at most once per pending episode; a socket that has one
    // flushes on its own 'drain', and the poll below is the fallback for one that never emits it.
    if (!_drainListeners.has(ws) && typeof ws.once === 'function') {
      const onDrain = () => { _drainListeners.delete(ws); flushPendingFull(ws); };
      try {
        ws.once('drain', onDrain);
        _drainListeners.set(ws, onDrain);
      } catch {
        /* expected: a socket that refuses a listener still has the poll below as its drain check */
      }
    }
    if (_drainTimers.has(ws)) return;
    const timer = setTimeout(() => { _drainTimers.delete(ws); flushPendingFull(ws); }, _drainPollMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    _drainTimers.set(ws, timer);
  }
  // The on-main fallback is a FULL list only: it has no row-hash base to diff against, so it
  // yields `delta: null` and clears the base — the next frame therefore diffs against nothing and is
  // itself full. Shape-matched to the worker's `decodeResult` so the fan-out is path-agnostic.
  const onMain = (envelope) => serializeSessionListSliced(envelope, {
    yieldEvery: 64,
    runSlice: fn => runSyncProbed('broadcast:stringify', fn,
      { context: () => ({ sessions: envelope.sessions.length, fallback: 1 }) }),
  }).then(full => ({ full, delta: null, rowHashes: null }));
  const stats = { sent: 0, skipped: 0, mainFallback: 0, superseded: 0 };
  // The broadcast sequence and the row-hash base the next delta is diffed against.
  // `listSeq` advances once per serialization and is the number every client cursor is set to; the
  // base is committed only for a serialization that produced a usable payload, so a superseded or
  // refused frame can never make the next delta claim a base no client holds (a mismatch simply
  // sends the full list).
  let listSeq = 0;
  let listBase = null;
  // `coalesceKey` lets the read-pool worker supersede a queued older frame (`_offthreadRead`
  // forwards it on). Refused work is retained for the existing heartbeat to retry;
  // only a disabled pool (CTM_READ_POOL_UNAVAILABLE) runs sliced stringify on main.
  const onFail = (envelope, error) => {
    if (error && error.code === 'CTM_BROADCAST_INVALID_RESULT') throw error;
    if (error && error.code === 'CTM_READ_POOL_UNAVAILABLE') {
      stats.mainFallback += 1;
      return onMain(envelope);
    }
    stats.skipped += 1;
    if (/superseded/.test(String(error && error.message))) stats.superseded += 1;
    return null;
  };
  // The op now takes `{ envelope, base }` and answers with the dual payload frame,
  // decoded by this module's own `decodeResult` (the producer and the framing live here, so there is
  // no cycle back through the consumer module). The op envelope also carries `asOf`,
  // and ONLY for the op — the wrapper below is a copy, so the on-main fallback (which stringifies the
  // whole envelope object) and the full payload both stay exactly the bytes they were.
  const serialize = (envelope, asOf) => offthreadRead({
    breaker, op: 'serializeSessionListPayload', timeoutMs,
    payload: { envelope: asOf === undefined ? envelope : { ...envelope, asOf }, base: listBase }, coalesceKey,
    onSuccess: (res) => {
      if (!res || !Buffer.isBuffer(res.__resultBuffer) || !res.__resultBuffer.length) {
        throw Object.assign(new TypeError('broadcast serializer worker returned an invalid result Buffer'),
          { code: 'CTM_BROADCAST_INVALID_RESULT' });
      }
      return decodeResult(res.__resultBuffer);
    },
    onFail: (error) => onFail(envelope, error),
  });
  let active = null;
  let pending = null;
  let generation = 0;
  let coalesced = 0;
  let failures = 0;
  let epoch = 0;
  let deliveredGeneration = 0;
  let deliveredSignature = null;
  // (measurement only): the structural parts behind `deliveredSignature`, kept in lockstep with
  // it so a non-elided frame can report WHY it was not elided. Nothing branches on these — no elision
  // or delivery decision reads `deliveredParts`, `record.parts` or `record.elision`.
  let deliveredParts = null;
  // A flush whose only recipients are `sessions-poke` sockets is a
  // CONTENTLESS notification — it must never be the base a browser delta is diffed against. Sharing
  // `deliveredSignature`/`listSeq` with it (or letting it commit a row-hash base) is exactly how an
  // empty catalog would poison a consumer that had just been handed a solicited full list, so the
  // notification path keeps its OWN one-scalar baseline — not a map, not a retention list — written by
  // `notifyChanged` and compared only against itself.
  let notifiedSignature = null;

  // The SAME string `signatureOf` returned before (byte-identical — nothing about the value
  // changes), but reported alongside the parts it was built from and, when it gives up and returns
  // null, the cause: 'fresh' / 'disabled' / 'no-row-signature'. Pure measurement.
  function describeSignature(options) {
    if (options.fresh) return { signature: null, parts: null, nullCause: 'fresh' };
    if (!options.elideNoop || !Array.isArray(options.sourceSessions)) {
      return { signature: null, parts: null, nullCause: 'disabled' };
    }
    let signature = '';
    const rows = [];
    for (const session of options.sourceSessions) {
      const memo = session._lightPayloadMemo;
      if (options.isMemoBypass?.(session) || !memo) {
        // A memo-bypassed row (type==='memda') never gets a `_lightPayloadMemo`, so today it
        // poisons the whole signature and NOTHING ever elides once one is present (0 elided live).
        // The caller may instead hand back a signature for the row exactly as it was BUILT; when it
        // does, an unchanged frame inside the row's clock granularity (idleMin) can still elide.
        // Absent/empty → today's null, so nothing that used to send starts eliding.
        const part = typeof options.bypassRowSignature === 'function' ? options.bypassRowSignature(session) : null;
        if (typeof part !== 'string' || !part) {
          return { signature: null, parts: null, nullCause: 'no-row-signature' };
        }
        signature += part + '\x1e';
        rows.push({ id: session && session.id, part, bypass: true });
        continue;
      }
      signature += memo.key + '\x1e';
      rows.push({ id: session && session.id, part: memo.key, bypass: false });
    }
    // extraSignature: envelope state the local rows do not carry — the machine hub's remote rows, and
    // the `restoring` flag + `machinesPending` count, so a frame that differs only in
    // those is never elided.
    const extra = options.extraSignature ? '#' + options.extraSignature : '';
    return {
      signature: signature + '#' + options.sourceSessions.length + extra,
      parts: { rows, count: options.sourceSessions.length, extra },
      nullCause: null,
    };
  }

  // (measurement only): the first matching reason `described` was NOT elided. Order and names
  // are the contract; no elision/delivery decision reads the result.
  function elisionCause(described, activeNow, pendingNow) {
    if (described.signature === null) return described.nullCause;
    if (described.signature === deliveredSignature && (activeNow || pendingNow)) return 'in-flight';
    if (deliveredSignature === null || deliveredParts === null) return 'no-baseline';
    const parts = described.parts;
    if (parts.count !== deliveredParts.count) return 'count';
    if (parts.extra !== deliveredParts.extra) return 'extra';
    let memoDiffers = false;
    let bypassDiffers = false;
    for (let i = 0; i < parts.rows.length; i += 1) {
      const row = parts.rows[i];
      const prior = deliveredParts.rows[i];
      // An id that differs at the same position is counted as a non-bypass (memo) row: reordering
      // the list is not a bypass-row change. `count` is equal here, so the arrays line up 1:1.
      if (row.id !== prior.id) { memoDiffers = true; continue; }
      if (row.part === prior.part) continue;
      if (row.bypass && prior.bypass) bypassDiffers = true;
      else memoDiffers = true;
    }
    if (memoDiffers && bypassDiffers) return 'rows-both';
    if (bypassDiffers) return 'rows-bypass';
    if (memoDiffers) return 'rows-memo';
    return 'none';
  }

  // The phone-only flush decides "did anything change?" with the SAME `describeSignature`
  // logic a browser flush uses, but against its own baseline and with NO side effects at all — no
  // serialization, no send, no pool work, and no mutation of the browser's
  // `deliveredSignature`/`listBase`/`listSeq`/`generation`/retained jobs/stats or any socket cursor.
  // A following browser frame is therefore diffed against exactly the base it would have been diffed
  // against had the notification never happened. Semantics match `broadcast` exactly: a null
  // signature (fresh, elision off, or an unusable memo-bypass row) can never elide and clears the
  // baseline; a non-null signature elides only against the previous notification's own signature.
  // Synchronous: a caller that needs a promise wraps the receipt itself.
  function notifyChanged(options = {}) {
    const signature = describeSignature(options).signature;
    if (signature === null) {
      notifiedSignature = null;
      return { disposition: 'delivered' };
    }
    if (signature === notifiedSignature) return { disposition: 'elided' };
    notifiedSignature = signature;
    return { disposition: 'delivered' };
  }

  // The delta is for a socket that declared the capability AND whose cursor names exactly the
  // base this frame was diffed against. Everything else — no capability, a stale cursor, or a cursor
  // cleared by an admission drop — gets the full list. A delta counts as delivered exactly like a
  // full list (the caller's counters below do not distinguish them).
  function _frameForClient(client, record, payload) {
    if (!payload.delta || !record.base) return payload.full;
    const caps = client.ctmCaps;
    if (!caps || typeof caps.has !== 'function' || !caps.has(SESSIONS_DELTA_CAP)) return payload.full;
    if (client._sessionsListSeq !== record.base.listSeq) return payload.full;
    // The lean form only to a socket whose ORDER at the base is this serializer's own frame; a
    // cursor set by a solicited reply (handleList) holds that reply's order, so it gets `order`.
    return payload.leanDelta && client._sessionsListOrderSeq === record.base.listSeq ? payload.leanDelta : payload.delta;
  }

  function makeRecord(envelope, clients, signature, parts, options = {}) {
    const snapshot = isSnapshotCurrent
      ? Object.freeze((Array.isArray(envelope.sessions) ? envelope.sessions : [])
        .map(session => session && Object.freeze({ id: session.id })))
      : null;
    const record = {
      envelope, clients, signature, parts, snapshot, epoch, generation: ++generation, resolve: null,
      lean: options.lean === true,
      // The peer stream's per-socket latest-wins deferral, and its one-line-per-full-frame
      // report. Browser streams set neither, so their dispatch is byte-for-byte what it was.
      deferFullBulk: options.deferFullBulk === true,
      onPeerCatalogFull: typeof options.onPeerCatalogFull === 'function' ? options.onPeerCatalogFull : null,
    };
    record.promise = new Promise(resolve => { record.resolve = resolve; });
    return record;
  }

  function receipt(disposition, record, extra = {}) {
    const result = { disposition, generation: record.generation, ...extra };
    // Every receipt for a frame that was not elided carries why it was not; an elided frame
    // (or a frame that never went through `broadcast`, e.g. `retryRetained`) has no `elision` field.
    if (record.elision !== undefined) result.elision = record.elision;
    return result;
  }

  function reportError(error) {
    try { if (onSendError) onSendError(error); }
    catch { /* expected: diagnostics must never leave a broadcast caller pending */ }
  }

  function settle(record, result) {
    if (active !== record) { record.resolve(result); return; }
    active = null;
    if (pending) {
      const next = pending;
      pending = null;
      start(next);
    } else if (record.epoch === epoch && result.disposition !== 'delivered' && result.disposition !== 'obsolete') {
      // Reuse the one latest-pending slot; do not immediately retry refusals in a hot loop.
      pending = record;
    }
    record.resolve(result);
  }

  function snapshotCurrent(record) {
    if (!isSnapshotCurrent) return true;
    const current = isSnapshotCurrent(record.snapshot);
    if (typeof current !== 'boolean') {
      // Unsupported async guards fail synchronously, but their eventual rejection is diagnostic.
      if (current && typeof current.then === 'function') Promise.resolve(current).catch(reportError);
      throw new TypeError('isSnapshotCurrent must return a synchronous Boolean');
    }
    return current;
  }

  function obsolete(record) {
    deliveredSignature = null;
    deliveredParts = null;
    stats.skipped += 1;
    try {
      const refreshed = onObsolete?.();
      if (refreshed && typeof refreshed.then === 'function') {
        Promise.resolve(refreshed).catch(error => { failures += 1; reportError(error); });
      }
    }
    catch (error) { failures += 1; reportError(error); }
    return receipt('obsolete', record);
  }

  function start(record) {
    active = record;
    let payloadPromise;
    try {
      if (!snapshotCurrent(record)) {
        settle(record, obsolete(record));
        return;
      }
      // The sequence is assigned here, once per serialization — an elided frame never consumes
      // one, so a client cursor always names a frame that really went out.
      record.listSeq = ++listSeq;
      record.base = listBase;
      record.envelope = { ...record.envelope, listSeq: record.listSeq };
      // The frame's clock, taken HERE — the same place the sequence is assigned — so the delta
      // a client applies and the `asOf` it re-projects onto can never be a frame apart.
      payloadPromise = serialize(record.envelope, now());
    }
    catch (error) { payloadPromise = Promise.reject(error); }
    Promise.resolve(payloadPromise).then((payload) => {
      if (record.epoch !== epoch || active !== record) return receipt('superseded', record);
      if (payload === null) return receipt('skipped', record);
      // The row hashes this frame becomes the base for; `null` (the on-main fallback, or a frame
      // diffed against nothing) resets the chain, so the next frame is full. The base also
      // carries this frame's FULL payload string, because that is the previous form of every row the
      // next delta may patch — the worker diffs a changed row against the row it parsed out of here.
      listBase = payload.rowHashes ? { listSeq: record.listSeq, rowHashes: payload.rowHashes, full: payload.full } : null;
      // (browser stream only — `lean` is set by the browser fan-out, never by the peer stream).
      if (record.lean && payload.delta && record.base && _sameOrder(record.base.rowHashes, payload.rowHashes)) {
        payload.leanDelta = leanOrderDelta(payload.delta, payload.rowHashes);
      }
      let recipients = 0;
      let accepted = 0;
      // Did this frame dispatch the FULL form (not just a delta), and how many
      // already-pending full frames did it replace (latest wins) — the one report line's fields.
      let fullDispatched = false;
      let deferredReplaced = 0;
      for (const client of record.clients) {
        if (record.epoch !== epoch) return receipt('superseded', record);
        recipients += 1;
        if (client.readyState === 1) {
          if (!snapshotCurrent(record)) return obsolete(record);
          const frame = _frameForClient(client, record, payload);
          const isFull = frame === payload.full;
          const result = wsSend(client, frame);
          const delivered = result === ADMISSION_RESULTS.SENT;
          // The cursor tracks exactly what this socket was handed — SENT advances it to this
          // frame's seq, any other result (admission drop) clears it so the next frame is full.
          client._sessionsListSeq = delivered ? record.listSeq : null;
          client._sessionsListOrderSeq = delivered ? record.listSeq : null; // the order lineage
          if (delivered) {
            // A frame the socket really received supersedes any older full frame still waiting for it.
            if (isFull) _dropPendingFull(client);
            accepted += 1;
          } else if (isFull && result === ADMISSION_RESULTS.DEFERRED_BULK && record.deferFullBulk) {
            // The peer catalog's full frame was deferred, not dropped. Keep ONE pending
            // full frame per socket; a newer full frame replaces the older pending one (latest wins).
            if (_pendingFull.has(client)) { deferredReplaced += 1; _clearDrainTimer(client); }
            _pendingFull.set(client, { frame, listSeq: record.listSeq });
            _armDrainFlush(client);
          }
          if (isFull) fullDispatched = true;
        }
      }
      // One line per full peer catalog send (never per delta — `fullDispatched` gates it).
      if (record.deferFullBulk && fullDispatched && record.onPeerCatalogFull) {
        try {
          record.onPeerCatalogFull({
            bytes: Buffer.byteLength(payload.full, 'utf8'),
            rows: Array.isArray(record.envelope.sessions) ? record.envelope.sessions.length : 0,
            deferred: deferredReplaced,
          });
        } catch {
          /* expected: the report line is diagnostics; a throwing sink must never break the fan-out */
        }
      }
      if (record.epoch !== epoch || active !== record) return receipt('superseded', record);
      if (!recipients || accepted !== recipients) {
        stats.skipped += 1;
        return receipt('undelivered', record);
      }
      stats.sent += 1;
      // "Delivered" means every recipient accepted the typed websocket handoff, not UI ACK.
      if (record.generation > deliveredGeneration) {
        deliveredGeneration = record.generation;
        deliveredSignature = record.signature;
        deliveredParts = record.parts;
      }
      return receipt('delivered', record);
    }).then((result) => {
      settle(record, result);
    }, (error) => {
      failures += 1;
      reportError(error);
      settle(record, receipt('failed', record));
    });
  }

  function broadcast(envelope, clients, options = {}) {
    if (envelope?.type !== 'sessions') {
      const error = new Error('broadcast serializer only supports sessions envelopes');
      reportError(error);
      return Promise.resolve({ disposition: 'rejected', generation: null });
    }
    const described = describeSignature(options);
    const signature = described.signature;
    if (signature === null) { deliveredSignature = null; deliveredParts = null; }
    const record = makeRecord(envelope, clients, signature, described.parts, {
      lean: options.browserStream === true && parityEnabled(),
      // Only the PEER catalog stream opts into latest-wins deferral (the browser stream
      // keeps today's dispatch exactly — its cursor is cleared on a deferred frame, so its next frame
      // is full). `onPeerCatalogFull` is the line sink (one call per full frame).
      deferFullBulk: options.deferFullBulk === true,
      onPeerCatalogFull: options.onPeerCatalogFull,
    });
    // An older active inventory may change the projection before this reversion lands.
    if (!active && !pending && signature !== null && signature === deliveredSignature) {
      record.resolve(receipt('elided', record));
      return record.promise;
    }
    // (measurement only): record why this frame was NOT elided, so every receipt can report it.
    record.elision = elisionCause(described, active, pending);
    if (!active) {
      if (pending) {
        pending.resolve(receipt('superseded', pending, { supersededBy: record.generation }));
        pending = null;
        coalesced += 1;
      }
      start(record);
    } else if (!pending) {
      pending = record;
    } else {
      const superseded = pending;
      pending = record;
      coalesced += 1;
      superseded.resolve(receipt('superseded', superseded, { supersededBy: record.generation }));
    }
    return record.promise;
  }
  function retryRetained(clients) {
    if (active || !pending) return Promise.resolve({ disposition: 'idle', generation: null });
    // With every browser socket hidden (left out of the partition) there is no
    // recipient to retry for; keep the retained frame for the next heartbeat instead of re-serializing
    // it to nobody every tick. A shown socket's wake asks for a fresh frame of its own anyway.
    if (Array.isArray(clients) && clients.length === 0 && parityEnabled()) return Promise.resolve({ disposition: 'idle', generation: null });
    const retained = pending;
    pending = null;
    const record = makeRecord(retained.envelope, clients || retained.clients, retained.signature, retained.parts, {
      lean: retained.lean, deferFullBulk: retained.deferFullBulk, onPeerCatalogFull: retained.onPeerCatalogFull,
    });
    start(record);
    return record.promise;
  }
  function reset() {
    epoch += 1;
    deliveredSignature = null;
    deliveredParts = null;
    // An epoch reset is a fresh start for the phone-only baseline too — the next
    // notification after a reset is always delivered, exactly like the next browser frame.
    notifiedSignature = null;
    if (pending) {
      pending.resolve(receipt('superseded', pending));
      pending = null;
    }
  }
  function getStatus() {
    return {
      active: active ? 1 : 0,
      pending: pending ? 1 : 0,
      activeGeneration: active?.generation ?? null,
      pendingGeneration: pending?.generation ?? null,
      coalesced,
      failures,
    };
  }
  const getStats = () => ({ ...stats });
  // The solicited `list` reply (server/parts/42-active-session.js handleList) has to name
  // the sequence its rows belong to, so the client cursor it sets matches the next delta's baseSeq.
  // Reading the serializer's own counter is the only way to name a seq the client can then match.
  const getListSeq = () => listSeq;
  return {
    serialize, broadcast, retryRetained, reset, getStatus, getStats, getListSeq, notifyChanged,
    // The peer catalog's own drain flush (`flushPendingPeerCatalog`) — 'sent' | 'still-deferred'
    // | 'none'. The serializer drives it itself from the socket's 'drain' / the poll; it is exposed so a
    // test (or a caller that already knows the socket drained) can flush without waiting for a tick.
    flushPendingFull,
  };
}

// Memo-bypassed rows (type==='memda') never get a `_lightPayloadMemo`, so one on the list used
// to null the whole elision signature and NOTHING ever elided once it was present. This builds
// that row's signature from the payload AS BUILT
// — the caller hands in the same `built` array the envelope carries — so an unchanged frame elides
// again. A row that cannot be stringified has no comparable signature; `null` then disables elision
// for that frame (it is still sent, never silently skipped). Memda rows' only clock-derived field is
// `idleMin` (minute granularity), so unchanged frames inside a minute elide.
function bypassRowSignatureFromBuilt(built) {
  const byId = new Map();
  for (const row of Array.isArray(built) ? built : []) if (row && row.id) byId.set(row.id, row);
  return (session) => {
    const row = byId.get(session && session.id);
    if (!row) return null;
    try {
      return 'w:' + crypto.createHash('sha1').update(JSON.stringify(row)).digest('base64');
    } catch {
      /* expected: an unserializable row cannot be compared; null disables elision for that frame */
    }
    return null;
  };
}

// ---------------------------------------------------------------------------------------------
// The DELTA.
//
// One broadcast pass stringifies every row ONCE and returns both wire forms of the same frame — the
// full list the legacy box always sent (now carrying `listSeq`) and, when a previous frame is
// known, the delta a socket that declared `sessions-delta` gets instead. `patch` (the
// changed PATHS of a row that existed at `baseSeq`) + `upsert` (rows that are new since `baseSeq`, as
// FULL rows) + `remove` (ids present at `baseSeq` and gone now) + `order` (the COMPLETE id order) is a
// complete description of the new list, because rows are keyed by id.
//
// The producer lives here, next to `serializeSessionListEnvelope`, because the full payload is built
// BY that function (specifically, by splicing the row JSONs over a `[<sentinel>]` placeholder in the
// envelope skeleton it produces) — the delta can never drift from the envelope's key order, and
// there is no cycle between this module and the consumer layer (lib/session-list-delta.js re-exports
// these names). `buildListPayloads` runs on the read-pool WORKER thread; `decodeResult` on main.
const _DELTA_SENTINEL = '\u0000CTM_SESSION_LIST_DELTA_SENTINEL\u0000';
const _DELTA_SENTINEL_QUOTED = JSON.stringify(_DELTA_SENTINEL);
const _DELTA_PLACEHOLDER = `[${_DELTA_SENTINEL_QUOTED}]`;

function _jsonId(id) {
  const text = JSON.stringify(id);
  return text === undefined ? 'null' : text;
}

// sha1(rowJson) base64url, first 16 chars — the row's cheap change token. The delta needs only
// "did this row's facts move", and the raw JSON is what the wire carries, so hashing it (rather than
// the row object) covers every field without a schema.
function _rowHash(rowJson) {
  return crypto.createHash('sha1').update(rowJson, 'utf8').digest('base64url').slice(0, 16);
}

// The change token of the row AS-OF ITS OWN CLOCK — build-time projections (`liveStatusAt`,
// `phaseAt`, `verdictAt`, `runtimeWork.updatedAt`, `runtime_work.updatedAt`, each `evidenceAges.*`)
// are rewritten relative to the row's build clock before hashing, so a frame that only advanced the
// clock hashes identically to the previous one and sends no row body at all. The wire bytes
// (`rowJsons`) are never canonicalised — only this comparison is.
//
// A row with no finite clock has no projection to hide, and `canonicalRowForHash` hands it back
// untouched: its token is then exactly the wire bytes already computed for it, so no property of such
// a row is evaluated a second time (tests/broadcast-serialize.test.js pins that read count).
function _rowHashOf(row, rowJson) {
  const canonicalRow = canonicalRowForHash(row);
  if (canonicalRow === row) return _rowHash(rowJson);
  const canonical = JSON.stringify(canonicalRow);
  return _rowHash(canonical === undefined ? 'null' : canonical);
}

// The clock a delta's rows are projected to. The serializer stamps it on the envelope beside
// `listSeq` (one place, so a frame and its `asOf` can never disagree); an envelope that already
// carries one wins, and `opts.now` is the test/replay seam. Nothing else reads it — the full payload
// and each upserted row stay the raw rows.
function _asOfFor(envelope, opts) {
  if (envelope && typeof envelope.asOf === 'number' && Number.isFinite(envelope.asOf)) return envelope.asOf;
  if (opts && opts.now !== undefined) {
    const candidate = typeof opts.now === 'function' ? opts.now() : opts.now;
    // A delta whose `asOf` is not a real instant would be rejected by every consumer (no finite
    // `asOf`, no re-projection), so fall back to the wall clock rather than emit a null clock.
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate;
  }
  return Date.now();
}

function _assembleFull(envelope, rowJsons) {
  const skeleton = serializeSessionListEnvelope({ ...envelope, sessions: [_DELTA_SENTINEL] });
  const at = skeleton.indexOf(_DELTA_PLACEHOLDER);
  if (at === -1) {
    throw new Error('broadcast-serialize: delta sentinel not found in envelope skeleton');
  }
  return skeleton.slice(0, at) + `[${rowJsons.join(',')}]` + skeleton.slice(at + _DELTA_PLACEHOLDER.length);
}

function _deltaJson(envelope, baseSeq, asOf, patch, upsert, remove, order) {
  // Key order is the registered wire shape and is pinned by tests/session-list-delta.test.js.
  const fields = ['"type":"sessions-delta"'];
  if (envelope && envelope.restoring !== undefined) fields.push('"restoring":' + JSON.stringify(envelope.restoring));
  fields.push('"listSeq":' + JSON.stringify(envelope ? envelope.listSeq : undefined));
  fields.push('"baseSeq":' + JSON.stringify(baseSeq));
  // The clock the delta's carried rows were built at; the consumer re-projects every row it
  // still holds from an older frame onto exactly this instant.
  fields.push('"asOf":' + JSON.stringify(asOf));
  // The changed paths of the rows that existed at `baseSeq`. Emitted only when there is at
  // least one entry, so a delta from a frame that patched nothing is byte-identical to the earlier
  // delta (and an older consumer simply ignores the key it never reads).
  if (patch.length) fields.push('"patch":[' + patch.join(',') + ']');
  fields.push('"upsert":[' + upsert.join(',') + ']');
  fields.push('"remove":[' + remove.join(',') + ']');
  fields.push('"order":[' + order.join(',') + ']');
  if (envelope && envelope.machinesPending !== undefined) {
    fields.push('"machinesPending":' + JSON.stringify(envelope.machinesPending));
  }
  // The peer catalog identity rides every delta too, LAST so a browser delta
  // (which carries neither field) keeps its registered byte shape.
  if (envelope && envelope.catalogOwnerInstanceId !== undefined) {
    fields.push('"catalogOwnerInstanceId":' + JSON.stringify(envelope.catalogOwnerInstanceId));
  }
  if (envelope && envelope.catalogEpoch !== undefined) {
    fields.push('"catalogEpoch":' + JSON.stringify(envelope.catalogEpoch));
  }
  if (envelope && envelope.complete !== undefined) {
    fields.push('"complete":' + JSON.stringify(envelope.complete));
  }
  return '{' + fields.join(',') + '}';
}

// `{ id, set: [[path, value],...], unset: [path,...] }` — one row's changed paths. The values
// are the raw next row's own values (see `diffRowPaths`), so `JSON.stringify` does the escaping of
// every leaf; `set`/`unset` are always present, so a consumer never has to test for them.
function _jsonPatch(id, diff) {
  const json = (value) => {
    const text = JSON.stringify(value);
    return text === undefined ? 'null' : text;
  };
  return `{"id":${_jsonId(id)},"set":${json(diff.set)},"unset":${json(diff.unset)}}`;
}

// `base.full` is the full payload the base's row hashes were taken from, so its rows ARE the
// previous form of every id a patch can name. Parsed once per frame, on demand (see `_buildDelta`);
// `null` means "no usable base rows", and every changed row then travels whole, exactly as before.
function _indexBaseRows(full) {
  if (typeof full !== 'string' || !full) return null;
  try {
    const parsed = JSON.parse(full);
    if (!parsed || !Array.isArray(parsed.sessions)) return null;
    const byId = new Map();
    for (const row of parsed.sessions) byId.set(rowIdKey(row && row.id), row);
    return byId;
  } catch {
    /* expected: an unreadable base payload is not an error — every changed row falls back to a whole upsert */
  }
  return null;
}

function _buildDelta(envelope, rows, rowJsons, rowHashes, base, asOf) {
  if (!base || base.listSeq === undefined || base.listSeq === null) return null;
  if (!envelope || envelope.listSeq === undefined) return null;
  if (!Array.isArray(base.rowHashes)) return null;
  const prior = new Map();
  for (const entry of base.rowHashes) {
    if (Array.isArray(entry) && entry.length === 2) prior.set(entry[0], entry[1]);
  }
  const upsert = [];
  const patch = [];
  const order = [];
  const present = new Set();
  // Lazily parsed, once, only if some row that existed at `baseSeq` really changed: a frame that
  // patched nothing (the clock-only frames made cheap) never pays to parse the base payload.
  let baseRows;
  for (let i = 0; i < rowHashes.length; i += 1) {
    const id = rowHashes[i][0];
    order.push(_jsonId(id));
    present.add(id);
    if (prior.get(id) === rowHashes[i][1]) continue;
    // A row that is new since `baseSeq` has no previous form to diff against — it stays whole.
    if (!prior.has(id)) { upsert.push(rowJsons[i]); continue; }
    if (baseRows === undefined) baseRows = _indexBaseRows(base.full);
    const prevRow = baseRows === null ? undefined : baseRows.get(id);
    // No readable previous row (an older base without `full`, or a payload we could not parse): the
    // row travels whole, exactly as it did before.
    if (prevRow === undefined) { upsert.push(rowJsons[i]); continue; }
    // The diff runs against the next row RE-PROJECTED onto this frame's clock. `diffRowPaths`
    // decides WHICH paths changed from the canonical forms, which are invariant under re-projection
    // — so the patched path set is exactly what it was — but the VALUES it carries then belong
    // to the clock the consumer's row is on. Emitting the raw build-clock number instead left a
    // consumer row (re-projected onto `asOf` by `applyDelta`) holding a stamp that was
    // neither `'@rowAt'` for its own clock nor an event time, and `'@rowAt' == '@rowAt'` on every
    // later frame meant nothing ever repaired it (`runtimeWork.updatedAt`, a second
    // clock read, and every `evidenceAges` entry had this shape).
    const diff = diffRowPaths(prevRow, asOf !== null && asOf !== undefined ? reprojectRow(rows[i], asOf) : rows[i]);
    // An entry whose diff is empty is not emitted. The row's hash moved but its facts did not
    // (only the key ORDER of two identical objects differs, say), and the consumer's re-projected copy
    // already equals the row the server built.
    if (diff.set.length || diff.unset.length) patch.push(_jsonPatch(id, diff));
  }
  const remove = [];
  for (const id of prior.keys()) if (!present.has(id)) remove.push(_jsonId(id));
  return _deltaJson(envelope, base.listSeq, asOf, patch, upsert, remove, order);
}

/**
 * One pass over the rows, both payloads.
 *
 * @param {{type:'sessions', restoring:boolean, sessions:Array, machinesPending?:number, listSeq:number, asOf?:number}} envelope
 *   `asOf` is the clock: the instant the carried rows were built at. It is read only for
 *   the delta hash and the delta's `asOf` field — never for the full payload or for a row's bytes.
 * @param {{listSeq:number, rowHashes:Array<[string,string]>, full?:string}|null} base
 *   `full` is the previous frame's full payload string: the rows a changed row is diffed
 *   against, path by path. A base without it (or with one that does not parse) still produces a legal
 *   delta — every changed row simply travels whole, as it did before.
 * @param {{now?: number|(() => number)}} [opts] test/replay seam for the clock (see `_asOfFor`)
 * @returns {{full:string, delta:string|null, rowHashes:Array<[string,string]>}}
 */
function buildListPayloads(envelope, base, opts) {
  const rows = envelope && Array.isArray(envelope.sessions) ? envelope.sessions : [];
  const asOf = _asOfFor(envelope, opts);
  const rowJsons = new Array(rows.length);
  const rowHashes = new Array(rows.length);
  for (let i = 0; i < rows.length; i += 1) {
    const text = JSON.stringify(rows[i]);
    const rowJson = text === undefined ? 'null' : text;
    rowJsons[i] = rowJson;
    // The base the NEXT delta is diffed against is the row's as-of projection, so a rebuilt
    // row whose facts are unchanged keeps its hash (and is described by `order` alone).
    rowHashes[i] = [rowIdKey(rows[i] && rows[i].id), _rowHashOf(rows[i], rowJson)];
  }
  return {
    full: _assembleFull(envelope, rowJsons),
    delta: _buildDelta(envelope, rows, rowJsons, rowHashes, base, asOf),
    rowHashes,
  };
}

/**
 * The read-pool result frame — `[u32 fullLen][full][u32 deltaLen][delta][rowHashes JSON]`.
 * The row-hash tail carries no length of its own; it is everything after the two payloads.
 */
function encodeResult(result) {
  const full = Buffer.from(String((result && result.full) || ''), 'utf8');
  const delta = result && typeof result.delta === 'string' ? Buffer.from(result.delta, 'utf8') : Buffer.alloc(0);
  const head = Buffer.allocUnsafe(8);
  head.writeUInt32BE(full.length, 0);
  head.writeUInt32BE(delta.length, 4);
  const tail = Buffer.from(JSON.stringify((result && result.rowHashes) || []), 'utf8');
  return Buffer.concat([head, full, delta, tail]);
}

function decodeResult(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) {
    throw Object.assign(new TypeError('broadcast-serialize: delta result frame is not a >=8 byte Buffer'), { code: 'CTM_BROADCAST_INVALID_RESULT' });
  }
  const fullLen = buf.readUInt32BE(0);
  const deltaLen = buf.readUInt32BE(4);
  if (8 + fullLen + deltaLen > buf.length) {
    throw Object.assign(new TypeError('broadcast-serialize: delta result frame lengths exceed the buffer'), { code: 'CTM_BROADCAST_INVALID_RESULT' });
  }
  const full = buf.toString('utf8', 8, 8 + fullLen);
  const delta = deltaLen > 0 ? buf.toString('utf8', 8 + fullLen, 8 + fullLen + deltaLen) : null;
  // The row-hash tail carries no length of its own, so a frame truncated after the two payloads
  // passes the bounds check above and can only fail here. A corrupt frame is an INVALID RESULT
  // (`CTM_BROADCAST_INVALID_RESULT`), never a bare SyntaxError escaping from inside the decode.
  let rowHashes;
  try {
    rowHashes = JSON.parse(buf.toString('utf8', 8 + fullLen + deltaLen) || '[]');
  } catch (error) {
    throw Object.assign(new TypeError(`broadcast-serialize: delta result frame rowHashes is not JSON: ${error?.message || error}`),
      { code: 'CTM_BROADCAST_INVALID_RESULT' });
  }
  if (!Array.isArray(rowHashes)) {
    throw Object.assign(new TypeError('broadcast-serialize: delta result frame rowHashes is not an array'), { code: 'CTM_BROADCAST_INVALID_RESULT' });
  }
  return { full, delta, rowHashes };
}

module.exports = {
  serializeSessionListSliced, serializeSessionListEnvelope, createBroadcastPayloadSerializer,
  bypassRowSignatureFromBuilt,
  buildListPayloads, encodeResult, decodeResult,
  // hub-desktop-parity
  parityEnabled, LIST_DELTA_MIN_INTERVAL_MS, noteSessionListFlush, debouncedListFlushDelayMs, noteSessionListView, onSessionListViewWake, leanOrderDelta, stampSessionListEnv,
};

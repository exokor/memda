'use strict';

//
// Every stage after `pty-written` EXCEPT `echo-bytes`/`echo-cell`
// is stamped on the session's whole pending id set by the FIRST output/feed/frame after the key
// -- "first X after the key", which is approximate, not causal (the pty-output leg lands
// 0-3 ms after pty-written in 14 of 18 retained slow rows, which no agent CLI can do).
// `echo-bytes`/`echo-cell` are the only per-key matches today, and they are shadow-only
// instrumentation for a later decision -- nothing reads them as truth yet.
const STAGES = Object.freeze([
  'browser-keydown',
  'server-received',
  // The frame was handed to
  // the session host (posted), but the syscall has not yet returned. A trace that expires here
  // never got an 'input-ack' -- lastCompletedBoundary reports 'host-posted', meaning the write
  // itself never completed (as opposed to 'pty-written', where the write completed but nothing
  // echoed). Required (not in OPTIONAL_STAGES below), same as 'pty-written'.
  'host-posted',
  'pty-written',
  // The host's OWN receipt
  // of the PTY batch -- the instant its first byte entered the mirror-feed coalescer, carried on
  // the 'feed' op as `hostReceivedAt`. `pty-output` below is the MAIN-thread arrival, which is a
  // different clock hop; neither is causal for the other (every post-`pty-written` stage is
  // "first X after the key"). Optional, like its neighbours.
  'host-pty-data',
  'pty-output',
  // The two shadow, per-key echo matchers -- VS Code typeahead's byte rule and
  // mosh's cell rule (see lib/typing-worker-stages.js, which runs them in the mirror). Both are
  // OPTIONAL (OPTIONAL_STAGES below), so neither can move lastCompletedBoundary.
  'echo-bytes',
  'echo-cell',
  //
  // Four stages stamped INSIDE the worker/pool-host, between `pty-output` and `mirror-revision`
  // -- the 16.1 s gap the census found with zero instrumentation coverage. All four are
  // OPTIONAL (see OPTIONAL_STAGES below): most interactions are emitted immediately and never
  // see `emit-refused`, and worker-side stamping lands incrementally, so their absence must
  // never break `lastCompletedBoundary`/`missingBoundary` for a row that never gets them --
  // that is the same reason `pty-output` (already optional, above) is not sequence-blocking.
  'worker-received',
  'mirror-written',
  'emit-offered',
  'emit-refused',
  // Stamped by the worker
  // (lib/typing-worker-stages.js's noteFramePostedForEchoed, called from emitSettled) for exactly
  // the pending ids the frame that just SHIPPED already covers (their own inputSeq <= that
  // frame's echoedThroughSeq, carried as `offeredEchoSeq`). Optional, like its neighbours above:
  // a key whose frame is refused, or that is delivered without ever being pending, never gets it.
  'frame-posted',
  // The FIRST main-thread
  // touch of the frame that carries this key's echo (`session-host-manager.js`'s
  // `_stampMainArrival`), split out from `mirror-revision` (where main stamped the interaction)
  // to price the receiver-loop leg alone. Carries `mainSpans` -- the top recent main-thread
  // spans overlapping [frame-posted.at, frame-arrived.at]. Optional, same reason as
  // `frame-posted`: a key whose frame was refused, or that never had a pending row, never gets it.
  'frame-arrived',
  'mirror-revision',
  'frame-sent',
  'socket-received',
  'apply-started',
  'applied',
  'ack-received',
  'painted',
  // A terminal marker
  // not a step in the normal sequence -- appended LAST so a row that reached `painted` still
  // reports `lastCompletedBoundary: 'painted'` when this stage is absent (the common case).
  // record carries `{ at, reason }` (see note's frame-dropped branch below).
  'frame-dropped',
]);

// The closed set
// of `gate` names an `emit-refused` record may carry. A gate outside this enum is a bug, not a
// new gate -- Gate 1 pins it.
// The suppression/no-audience/
// client-fault gates were deleted from the emitter along with their latches -- the emitter now
// only refuses on a full unacked window or the rate floor. `hidden`/`nudge`/`sync-hold`/`settle`
// are stamped by headless-term-service.js itself, not by the emitter's onRefused.
// The one-slot gates are replaced by `window-full`; the OLD names are kept at the end so rows
// written before the rename still parse.
const GATES = Object.freeze([
  'window-full', 'in-flight-keyframe', 'in-flight-delta', 'rate', 'hidden', 'nudge', 'sync-hold', 'settle',
]);
const GATE_SET = new Set(GATES);

const STAGE_INDEX = new Map(STAGES.map((stage, index) => [stage, index]));
// Stages that may be absent from an otherwise-complete row without that absence meaning
// "the interaction stalled here" -- the sequential boundary walk in note() skips these rather
// than treating a miss as the end of the row's progress (see the walk below).
// 'echo-bytes'/'echo-cell' join them -- they are shadow stamps most keys never get.
const OPTIONAL_STAGES = new Set([
  'pty-output', 'worker-received', 'mirror-written', 'emit-offered', 'emit-refused',
  // 'frame-posted' joins them -- its absence must never move
  // lastCompletedBoundary/missingBoundary for a row that shipped its frame before anything was
  // pending (the common case).
  'frame-posted',
  // 'frame-arrived' and 'host-pty-data' join for the same reason -- both
  // are first-touch stamps on paths most interactions never take (a refused frame; a host whose
  // coalescer delivered before any keystroke was pending), so neither may end the boundary walk.
  'frame-arrived', 'host-pty-data',
  'echo-bytes', 'echo-cell',
  // 'inflight-acked' is a REPORT-ONLY stamp on the interaction a matched ack unblocked --
  // it is not a step in any interaction's sequence (it is not in STAGES at all), so it must never
  // move `lastCompletedBoundary`/`missingBoundary`. Its record carries the acked frame's seq and
  // both measured legs (see note()'s branch below); the interaction itself gains `heldBehind`.
  'inflight-acked',
]);
const WORKLOAD_FIELDS = Object.freeze([
  'rawBatchClass', 'synchronizedFrameCount', 'mirrorChangedRows', 'frameKind',
  'frameBytes', 'queuedBytes', 'queueDepth', 'codexRepairActions',
  'statusRenderSource', 'visibility', 'focused', 'activeLoafMs', 'gridRevision',
  'frameSeq',
  // The socket's bufferedAmount at the instant the frame carrying this key's echo was handed to it.
  // Read on the `frame-sent` note (server.js's 'frame' fan-out); 0 at a slow frame is what rules
  // socket backlog out and leaves browser task-queue time.
  'socketBufferedBytes',
]);

function finite(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function boundedText(value, max = 80) {
  return String(value || '').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, max);
}

// The floor -- mainSpans are computed only for a frame-posted ->
// frame-arrived window at or above this, so the fast path allocates nothing.
const MAIN_SPANS_MIN_WINDOW_MS = 15;

// The `frame-arrived` record's mainSpans shape: a malformed entry is DROPPED rather than repaired
// into a plausible-looking 0 -- a reader may only ever see entries the sender actually produced.
// Name is bounded to 120 chars and overlapMs floored to a non-negative integer, and the record is
// the TOP 3 by overlapMs whatever order the sender used: the ranking is part of this record's
// contract, not of the sender's good manners.
function sanitizeMainSpans(rawSpans) {
  const mainSpans = [];
  for (const entry of Array.isArray(rawSpans) ? rawSpans : []) {
    if (!entry || typeof entry !== 'object') continue;
    const name = String(entry.name == null ? '' : entry.name).slice(0, 120);
    if (!name) continue;
    mainSpans.push({ name, overlapMs: Math.max(0, Math.floor(finite(entry.overlapMs))) });
  }
  mainSpans.sort((a, b) => b.overlapMs - a.overlapMs);
  return mainSpans.slice(0, 3);
}

function percentile(values, pct) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * pct) - 1)];
}

// Which wall clock a stage's `at` came from.
// The browser's stamp is accepted only when it is within a minute of the server's receive time
// (server/parts/32-resume-lifecycle.js), and the client's own paint receipt carries `clientAt` --
// so a stage may be stamped on EITHER clock. A subtraction across the two domains is meaningless
// (a client's clock can run far behind `Date.now`, so every cross-domain ktp read as 0). Default is
// the server clock; a stage noted with `clientReported: true` (the receipt path) defaults to the
// client clock. `'server'` is the default and is NOT materialized on the record -- an absent
// `clock` reads as `'server'`, so every bare `{ at }` stamp keeps its existing shape.
function stageClock(event = {}) {
  if (event.clock === 'client') return 'client';
  if (event.clock === 'server') return 'server';
  return event.clientReported === true ? 'client' : 'server';
}

function stageRecord(at, event) {
  return stageClock(event) === 'client' ? { at, clock: 'client' } : { at };
}

// One leg of an in-flight frame's round trip. A leg is a non-negative millisecond
// count, or the explicit "no evidence" sentinel -1 -- never a silent 0, which would read as an
// instant round trip and quietly flatter the very measurement this module exists to make honest.
function rttMs(value, fallback = -1) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return fallback;
  return Math.floor(number);
}

function sanitizePublicContext(context = {}, fallback = {}) {
  const source = { ...fallback, ...context };
  return {
    eventLoopMaxMs: Math.max(0, finite(source.eventLoopMaxMs)),
    hostPressure: Math.max(0, Math.min(1, finite(source.hostPressure))),
    shedding: source.shedding === true,
    analysisPhase: boundedText(source.analysisPhase || 'idle', 32),
    checkpointPhase: boundedText(source.checkpointPhase || 'idle', 32),
  };
}

function stageDelta(row, end, start) {
  const endAt = finite(row.stages[end]?.at, NaN);
  const startAt = finite(row.stages[start]?.at, NaN);
  if (!Number.isFinite(endAt) || !Number.isFinite(startAt)) return null;
  return Math.max(0, endAt - startAt);
}

// Every *Ms field in a `typing-interaction-slow` row is this same delta against
// `browser-keydown` -- one function, not ten inline copies that could drift.
function stageMsFromKeydown(row, stage) {
  return stageDelta(row, stage, 'browser-keydown');
}

// An expired row must not report an OPTIONAL stage as "where it got to" -- the
// reverse scan it used to do picked `pty-output` over `pty-written` for a key that stalled
// after a stray output chunk. `lastObservedStage` is therefore the last observed
// REQUIRED stage (fallback `browser-keydown`), and the last observed OPTIONAL stage is reported
// separately as `lastOptionalStage` ('' when there is none) so the shadow echo stamps stay
// readable without ever being mistaken for progress.
function observedStageSplit(row) {
  let lastObservedStage = 'browser-keydown';
  let lastOptionalStage = '';
  for (const stage of STAGES) {
    if (!row.stages[stage]) continue;
    if (OPTIONAL_STAGES.has(stage)) lastOptionalStage = stage;
    else lastObservedStage = stage;
  }
  return { lastObservedStage, lastOptionalStage };
}

// Builds the flat, ≤24-key `typing-interaction-slow` payload from the SAME stage
// vector `note()`/`begin()` already maintain -- no second clock, no parallel bookkeeping.
// `lastStage` is passed explicitly by the two callers below rather than read from
// `row.lastCompletedBoundary`: captureClosedInteraction fires from inside note() BEFORE that
// field is recomputed for the just-noted `painted` stage, so reading it here would report the
// PREVIOUS boundary instead of `painted`.
function buildSlowInteractionRow(row, ktpMs, lastStage) {
  const dropped = row.stages['frame-dropped'];
  // The slow row gains `gate`/`gateTop` + the in-flight fields straight from the
  // (at most one) `emit-refused` record this interaction carries -- no second bookkeeping path.
  const refused = row.stages['emit-refused'];
  return {
    interactionId: row.interactionId,
    sessionId: row.sessionId,
    clientId: row.clientId,
    provider: row.agentType,
    printable: row.printable === true,
    ktpMs: Math.max(0, finite(ktpMs, 0)),
    lastStage: lastStage || row.lastCompletedBoundary || 'browser-keydown',
    // The last OPTIONAL stage observed for this row ('' when none) -- carried on
    // every slow/worst vector so `lastStage` can stay required-only without losing the shadow
    // echo stamps.
    lastOptionalStage: observedStageSplit(row).lastOptionalStage,
    dropReason: dropped ? boundedText(dropped.reason, 64) : '',
    gate: refused ? refused.gate : '',
    gateTop: refused ? refused.gate : '',
    inFlightSeq: refused ? refused.inFlightSeq : 0,
    inFlightKind: refused ? refused.inFlightKind : '',
    inFlightApplyStarted: refused ? refused.inFlightApplyStarted : 0,
    inFlightAgeMs: refused ? refused.inFlightAgeMs : 0,
    rejectedSurfaceEpoch: refused ? refused.rejectedSurfaceEpoch : 0,
    sweepSkipReason: refused ? refused.sweepSkipReason : '',
    // The in-flight frame this keystroke was held behind, with both
    // measured round-trip legs and the relay remainder -- null for a keystroke that was never
    // refused, or whose held frame's ack never landed.
    heldBehind: row.heldBehind || null,
    browserKeydownMs: stageMsFromKeydown(row, 'browser-keydown'),
    serverReceivedMs: stageMsFromKeydown(row, 'server-received'),
    ptyWrittenMs: stageMsFromKeydown(row, 'pty-written'),
    ptyOutputMs: stageMsFromKeydown(row, 'pty-output'),
    // The shadow per-key matchers' legs, same keydown rule as ptyOutputMs above.
    echoBytesMs: stageMsFromKeydown(row, 'echo-bytes'),
    echoCellMs: stageMsFromKeydown(row, 'echo-cell'),
    mirrorRevisionMs: stageMsFromKeydown(row, 'mirror-revision'),
    // The shipped-frame leg, same keydown rule as mirrorRevisionMs above.
    framePostedMs: stageMsFromKeydown(row, 'frame-posted'),
    frameSentMs: stageMsFromKeydown(row, 'frame-sent'),
    socketReceivedMs: stageMsFromKeydown(row, 'socket-received'),
    applyStartedMs: stageMsFromKeydown(row, 'apply-started'),
    appliedMs: stageMsFromKeydown(row, 'applied'),
    ackReceivedMs: stageMsFromKeydown(row, 'ack-received'),
    paintedMs: stageMsFromKeydown(row, 'painted'),
  };
}

// Rollup buckets
// are keyed by `${sessionId} ${agentType||'unknown'}` -- one bucket pair (closed/expired)
// per group, capped at ROLLUP_BUCKET_CAP samples each (oldest dropped first) so a runaway
// session can't grow these unboundedly between flushes.
const ROLLUP_BUCKET_CAP = 5000;

// Rollup field -> the
// per-interaction keydown-offset sample it is the p95 of. The hub-only stamps of
// (hubReceivedP95Ms/hubForwardedP95Ms/hubFrameReceivedP95Ms/hubFrameSentP95Ms) and clientSentP95Ms
// are absent on purpose: nothing on the hub or in the browser stamps them into a trace yet (see
// the hub-stamp path).
const LEG_ROLLUP_FIELDS = Object.freeze([
  ['serverReceivedP95Ms', 'serverReceivedMs'],
  ['socketReceivedP95Ms', 'socketReceivedMs'],
  ['appliedP95Ms', 'appliedMs'],
]);

function rollupGroupKey(sessionId, agentType) {
  return `${sessionId} ${agentType || 'unknown'}`;
}

function pushBounded(bucket, key, entry) {
  const list = bucket.get(key) || [];
  list.push(entry);
  while (list.length > ROLLUP_BUCKET_CAP) list.shift();
  bucket.set(key, list);
}

// The golden-
// signals SLO owner reads a plain time-windowed summary of CLOSED (painted) and EXPIRED
// (never-painted) interactions -- kept as two small, time-ordered arrays (oldest first, since
// `at` is monotonic non-decreasing per store instance under the real `now` clock) alongside the
// existing per-minute rollup bookkeeping above, not derived from it (flushRollups' pending
// buckets are cleared on every flush and keyed by session/provider, neither of which fits a
// single rolling wall-clock window read on demand).
const WINDOW_HISTORY_RETENTION_MS = 30 * 60 * 1000; // far past the 5-minute SLO window
const WINDOW_HISTORY_CAP = 20_000;

function createTypingInteractionTraceStore(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const limit = Math.max(1, Math.floor(finite(options.limit, 256)));
  const publicLimit = Math.max(1, Math.min(limit, Math.floor(finite(options.publicLimit, 128))));
  const ttlMs = Math.max(100, finite(options.ttlMs, 60_000));
  const onRollup = typeof options.onRollup === 'function' ? options.onRollup : null;
  const onSlow = typeof options.onSlow === 'function' ? options.onSlow : null;
  // An optional point-in-time sampler the caller can wire to the
  // worker's `worker-loop-lag` messages and lib/perf-tracker.js's latest pressure sample. Absent
  // by default -- report-only, no behaviour depends on it -- so every existing caller keeps
  // emitting workerLoopMaxMs: 0 / host: {0,0,0} exactly as before.
  const getRollupExtras = typeof options.getRollupExtras === 'function' ? options.getRollupExtras : null;
  const rollupIntervalMs = Math.max(1000, finite(options.rollupIntervalMs, 60_000));
  // `(startMs, endMs) => [{ name, overlapMs }]`, a pure read of the caller's
  // main-thread span ring (server.js `_mainSpansForWindow`). Absent -> no spans are computed.
  const mainSpansForWindow = typeof options.mainSpansForWindow === 'function' ? options.mainSpansForWindow : null;
  const rows = new Map();
  const publicRows = new Map();
  const pendingClosed = new Map();
  const pendingExpired = new Map();
  let lastFlushAt = now();
  // Flat history for getWindowSummary(), independent of the per-(session,provider) rollup
  // buckets above (those are cleared every flushRollups(); this is a rolling window read on
  // demand and must survive across flushes).
  const windowClosedHistory = []; // { at, ktpMs, gate }
  const windowExpiredHistory = []; // { at }
  // At most 1 `onSlow` row per second per sessionId -- beyond that a row is DROPPED,
  // never queued (a burst of slow keystrokes on one session must not become a burst of writes).
  // Bounded like the other per-key maps in this module so an unbounded number of distinct
  // sessionIds can't grow this forever.
  const SLOW_EMIT_INTERVAL_MS = 1000;
  const SLOW_EMIT_TRACKING_CAP = 4096;
  const lastSlowEmitAtBySession = new Map();
  //
  // The per-keystroke `typing-interaction-slow` rows are NOT protected by db.js's retention
  // reserve, and the 1/s throttle drops the rest silently -- so during a freeze minute the
  // slowest keystroke's stage vector could vanish with nothing left to name the slow hop. The
  // protected `typing-latency-rollup` row (db.js:8377) is the one carrier that survives, so the
  // worst keystroke of the minute and the throttle's emitted/dropped counts ride inside it:
  //   - `slowEmittedBySession` / `slowThrottledBySession`: per-sessionId counts of the slow rows
  //     this store actually handed to `onSlow` vs. dropped by the 1/s throttle.
  //   - `worstByGroup` / `worstUnpaintedByGroup`: per-`rollupGroupKey` (sessionId + agentType,
  //     the SAME key flushRollups groups by) copy of the slowest painted keystroke's full
  //     buildSlowInteractionRow vector, and of the oldest never-painted interaction's vector
  //     plus its age. All four are cleared on every flushRollups(), like pendingClosed.
  // `typing-interaction-slow` stays UNPROTECTED on purpose: at up to 60 rows/min during a freeze
  // it would evict other protected evidence (the rollups included) from the shared 150-row
  // reserve -- one rollup per minute per group cannot. Bounded like the other per-key maps here.
  const slowEmittedBySession = new Map();
  const slowThrottledBySession = new Map();
  const worstByGroup = new Map();
  const worstUnpaintedByGroup = new Map();
  // The frame WINDOW size in force when the minute's acks landed (1 today, the gate's
  // size after the widening) -- keyed like the two maps above, last non-zero value wins, cleared per flush.
  const windowFramesByGroup = new Map();

  // Both new per-key maps are bounded/evicted exactly like lastSlowEmitAtBySession above: re-set
  // an existing key at the tail, then drop the oldest keys past the shared cap.
  function bumpSessionCount(map, key) {
    const next = (map.get(key) || 0) + 1;
    map.delete(key);
    map.set(key, next);
    while (map.size > SLOW_EMIT_TRACKING_CAP) map.delete(map.keys().next().value);
  }

  function setBoundedByKey(map, key, value) {
    map.delete(key);
    map.set(key, value);
    while (map.size > SLOW_EMIT_TRACKING_CAP) map.delete(map.keys().next().value);
  }

  function maybeEmitSlow(row, ktpMs, at, lastStage) {
    if (!onSlow) return;
    const nowAt = finite(at, now());
    const last = lastSlowEmitAtBySession.get(row.sessionId);
    if (last !== undefined && nowAt - last < SLOW_EMIT_INTERVAL_MS) {
      // This row is dropped silently today -- count it so the protected minute rollup
      // can report how many slow keystrokes produced no row at all.
      bumpSessionCount(slowThrottledBySession, row.sessionId);
      return;
    }
    lastSlowEmitAtBySession.delete(row.sessionId);
    lastSlowEmitAtBySession.set(row.sessionId, nowAt);
    while (lastSlowEmitAtBySession.size > SLOW_EMIT_TRACKING_CAP) {
      lastSlowEmitAtBySession.delete(lastSlowEmitAtBySession.keys().next().value);
    }
    bumpSessionCount(slowEmittedBySession, row.sessionId);
    onSlow(buildSlowInteractionRow(row, ktpMs, lastStage));
  }

  function captureClosedInteraction(row) {
    const keydown = row.stages['browser-keydown'];
    const painted = row.stages.painted;
    const keydownAt = finite(keydown?.at, NaN);
    const paintedAt = finite(painted?.at, NaN);
    if (!Number.isFinite(keydownAt) || !Number.isFinite(paintedAt)) return;
    // A keystroke-to-paint delta is a measurement only when BOTH stamps live on the SAME
    // clock domain (the keydown may be the browser's accepted wall clock; the painted stamp is the
    // client's `clientAt`). A cross-domain pair, or a same-domain pair whose paint precedes its key
    // (the client clock stepped backwards), is NOT a sample: it is counted and kept out of every
    // percentile, rather than silently producing a wrong number.
    const keydownClock = keydown.clock === 'client' ? 'client' : 'server';
    const paintedClock = painted.clock === 'client' ? 'client' : 'server';
    const rawKtpMs = paintedAt - keydownAt;
    const ktpSample = keydownClock === paintedClock && rawKtpMs >= 0;
    const ktpMs = ktpSample ? rawKtpMs : 0;
    // Capture the three new worker-stage timings and the (at most one)
    // emit-refused gate for this interaction into the rollup bucket entry -- flushRollups turns
    // these into the p95 fields and gateHoldMs/gateTop below.
    const refused = row.stages['emit-refused'];
    const gate = refused ? refused.gate : '';
    const frameSentMs = stageDelta(row, 'frame-sent', 'browser-keydown');
    // gateHoldMs is now the ACTUAL span this interaction sat behind
    // `gate` -- frame-sent.at minus emit-refused.at, both absolute timestamps on the same row
    // -- rather than the earlier proxy (the whole keydown-to-frame-sent span). 0 when either
    // endpoint is missing (refused-but-never-sent, or never refused).
    const refusedAt = refused ? finite(refused.at, NaN) : NaN;
    const frameSentAt = finite(row.stages['frame-sent']?.at, NaN);
    const gateHoldMs = gate && Number.isFinite(refusedAt) && Number.isFinite(frameSentAt)
      ? Math.max(0, frameSentAt - refusedAt)
      : 0;
    pushBounded(pendingClosed, rollupGroupKey(row.sessionId, row.agentType), {
      ktpMs,
      // The three companionship flags flushRollups turns into ktpSamples/ktpClockMixed/
      // ktpNegative -- `ktpSample` is the ONLY gate on whether `ktpMs` may enter a percentile.
      ktpSample,
      ktpClockMixed: keydownClock !== paintedClock,
      ktpNegative: keydownClock === paintedClock && rawKtpMs < 0,
      ptyWrittenMs: stageDelta(row, 'pty-written', 'browser-keydown'),
      frameSentMs,
      // The inbound leg's
      // two sub-legs and the return leg's apply stamp -- the SAME keydown offsets the slow row
      // already carries as serverReceivedMs/socketReceivedMs/appliedMs, read through the same
      // helper as every other leg here (stageDelta: null when either stamp is missing, never a
      // silent 0). flushRollups turns them into serverReceivedP95Ms/socketReceivedP95Ms/
      // appliedP95Ms, omitted when no closed interaction of the minute carried the stamp.
      serverReceivedMs: stageDelta(row, 'server-received', 'browser-keydown'),
      socketReceivedMs: stageDelta(row, 'socket-received', 'browser-keydown'),
      appliedMs: stageDelta(row, 'applied', 'browser-keydown'),
      ackMs: stageDelta(row, 'ack-received', 'browser-keydown'),
      workerReceivedMs: stageDelta(row, 'worker-received', 'browser-keydown'),
      mirrorWrittenMs: stageDelta(row, 'mirror-written', 'browser-keydown'),
      emitOfferedMs: stageDelta(row, 'emit-offered', 'browser-keydown'),
      // The shipped-frame leg for the closed interaction, read the same way.
      framePostedMs: stageMsFromKeydown(row, 'frame-posted'),
      gate,
      gateHoldMs,
      clientId: row.clientId,
      // This interaction's held-frame evidence (null when it was never refused, or the
      // ack for its held seq never landed) -- flushRollups turns it into the three held*P95Ms fields.
      heldBehind: row.heldBehind || null,
    });
    windowClosedHistory.push({ at: paintedAt, ktpMs, gate, ktpSample });
    if (windowClosedHistory.length > WINDOW_HISTORY_CAP) windowClosedHistory.shift();
    // Keep the minute's slowest PAINTED keystroke (ktp > 300ms) for this group so
    // flushRollups can carry its full stage vector in the protected rollup row.
    if (ktpSample && ktpMs > 300) {
      const groupKey = rollupGroupKey(row.sessionId, row.agentType);
      const currentWorst = worstByGroup.get(groupKey);
      if (!currentWorst || ktpMs > currentWorst.ktpMs) {
        setBoundedByKey(worstByGroup, groupKey, buildSlowInteractionRow(row, ktpMs, 'painted'));
      }
      // A slow-but-painted keystroke (ktp > 300ms) is persisted too, not folded into the
      // rollup percentiles alone -- the percentile survives 60s; this row survives past that.
      maybeEmitSlow(row, ktpMs, paintedAt, 'painted');
    }
  }

  function captureExpiredInteraction(row, at) {
    if (row.stages.painted) return;
    // Required-only `lastObservedStage` + a separate `lastOptionalStage`.
    const { lastObservedStage, lastOptionalStage } = observedStageSplit(row);
    const ageMs = Math.max(0, at - row.startedAt);
    pushBounded(pendingExpired, rollupGroupKey(row.sessionId, row.agentType), {
      ageMs,
      clientId: row.clientId,
      lastObservedStage,
      lastOptionalStage,
    });
    windowExpiredHistory.push({ at });
    if (windowExpiredHistory.length > WINDOW_HISTORY_CAP) windowExpiredHistory.shift();
    // An interaction that expired WITHOUT painting is always persisted (no threshold --
    // never reaching `painted` is itself the signal).
    const keydownAt = finite(row.stages['browser-keydown']?.at, NaN);
    const ktpMs = Number.isFinite(keydownAt) ? Math.max(0, at - keydownAt) : 0;
    // Keep the OLDEST never-painted interaction for this group (by age), with the same
    // stage vector, so the protected rollup can name the stage it stalled at.
    const groupKey = rollupGroupKey(row.sessionId, row.agentType);
    const currentWorst = worstUnpaintedByGroup.get(groupKey);
    if (!currentWorst || ageMs > currentWorst.ageMs) {
      setBoundedByKey(worstUnpaintedByGroup, groupKey, {
        ...buildSlowInteractionRow(row, ktpMs, lastObservedStage),
        ageMs,
      });
    }
    maybeEmitSlow(row, ktpMs, at, lastObservedStage);
  }

  function retainPublicRow(row) {
    publicRows.delete(row.interactionId);
    publicRows.set(row.interactionId, materialize(row));
    while (publicRows.size > publicLimit) publicRows.delete(publicRows.keys().next().value);
  }

  function prune(at = now()) {
    for (const [id, row] of rows) {
      if (at - row.startedAt > ttlMs) {
        captureExpiredInteraction(row, at);
        rows.delete(id);
      }
    }
    while (rows.size > limit) rows.delete(rows.keys().next().value);
  }

  function begin(event = {}) {
    const sessionId = boundedText(event.sessionId, 120);
    const inputSeq = Math.max(0, Math.floor(finite(event.inputSeq)));
    const clientId = boundedText(event.clientId, 120);
    const socketGeneration = Math.max(0, Math.floor(finite(event.socketGeneration)));
    const interactionId = boundedText(
      event.interactionId || `${sessionId}:${inputSeq}:${clientId}:${socketGeneration}`,
      240,
    );
    const startedAt = finite(event.at, now());
    rows.delete(interactionId);
    rows.set(interactionId, {
      interactionId,
      sessionId,
      inputSeq,
      clientId,
      socketGeneration,
      agentType: boundedText(event.agentType || 'unknown', 24),
      inputBytes: Math.max(0, Math.min(64 * 1024, Math.floor(finite(event.inputBytes)))),
      printable: event.printable === true,
      sampled: event.sampled === true,
      context: sanitizePublicContext(event.context),
      startedAt,
      updatedAt: startedAt,
      lastCompletedBoundary: 'browser-keydown',
      stages: Object.assign(Object.create(null), { 'browser-keydown': stageRecord(startedAt, event) }),
      workload: Object.create(null),
      // Set by note()'s 'inflight-acked' branch when this interaction's own refusal
      // named the seq that ack retired (see buildSlowInteractionRow / pendingClosed).
      heldBehind: null,
    });
    prune(startedAt);
    return interactionId;
  }

  function note(event = {}) {
    const interactionId = boundedText(event.interactionId, 240);
    const row = rows.get(interactionId);
    const stage = String(event.stage || '');
    if (!row || (!STAGE_INDEX.has(stage) && !OPTIONAL_STAGES.has(stage))) return null;
    if (event.clientReported === true) {
      if (boundedText(event.sessionId, 120) !== row.sessionId
          || boundedText(event.clientId, 120) !== row.clientId
          || Math.max(0, Math.floor(finite(event.socketGeneration))) !== row.socketGeneration) {
        return null;
      }
    }
    const at = finite(event.at, now());
    const previous = row.stages[stage];
    if (!previous || at < previous.at) {
      // `frame-dropped` is the one stage whose record carries a `reason` alongside
      // `at` -- every other stage is a bare timestamp.
      // `emit-
      // refused` is stamped ONCE per interaction (this `!previous` guard) and carries `gate`
      // (validated against GATE_SET -- an unrecognized name is dropped to '', never silently
      // widening the enum) plus the in-flight fields for the in-flight-* gates.
      if (stage === 'frame-dropped') {
        row.stages[stage] = { at, reason: boundedText(event.reason, 64) };
      } else if (stage === 'emit-refused') {
        const gate = boundedText(event.gate, 32);
        row.stages[stage] = {
          at,
          gate: GATE_SET.has(gate) ? gate : '',
          inFlightSeq: Math.max(0, finite(event.inFlightSeq)),
          inFlightKind: boundedText(event.inFlightKind, 16),
          inFlightApplyStarted: Math.max(0, finite(event.inFlightApplyStarted)),
          inFlightAgeMs: Math.max(0, finite(event.inFlightAgeMs)),
          rejectedSurfaceEpoch: Math.max(0, finite(event.rejectedSurfaceEpoch)),
          sweepSkipReason: boundedText(event.sweepSkipReason, 24),
        };
      } else if (stage === 'emit-offered' || stage === 'frame-posted') {
        // These two stages carry the OFFERED/SHIPPED frame's echoedThroughSeq, so a
        // reader can compare it against this row's own `inputSeq` (set once by begin(), above) --
        // that comparison is what separates "the offered frame did not yet contain this key's
        // echo" from "worker->main delivery / main-thread queueing". A sender that carries no seq
        // records `{ at }` alone: an absent seq must never read as a real 0.
        // First-wins like every other stage: the `!previous || at < previous.at` guard above owns
        // idempotency, so a later note never rewrites this record.
        const offeredEchoSeq = event.offeredEchoSeq;
        row.stages[stage] = offeredEchoSeq == null
          ? { at }
          : { at, offeredEchoSeq: Math.max(0, Math.floor(finite(offeredEchoSeq))) };
      } else if (stage === 'frame-arrived') {
        // The arrival stamp may carry `mainSpans` -- the top ≤3 main-thread
        // spans overlapping [frame-posted.at, frame-arrived.at], each `{ name, overlapMs }`.
        // Same shape rule as `offeredEchoSeq` above: no array offered means `{ at }` alone (the
        // store may still attach computed spans below, once both stamps are present).
        row.stages[stage] = Array.isArray(event.mainSpans)
          ? { at, mainSpans: sanitizeMainSpans(event.mainSpans) }
          : { at };
      } else if (stage === 'inflight-acked') {
        // The acked frame's seq plus both measured legs (host = the emitter's own
        // send->ack span; main = the server ledger's sentAt delta; windowFrames = the gate's window
        // size when the ack landed). Report-only -- see OPTIONAL_STAGES above.
        row.stages[stage] = {
          at,
          inFlightSeq: Math.max(0, Math.floor(finite(event.inFlightSeq))),
          hostRttMs: rttMs(event.hostRttMs, 0),
          mainRttMs: rttMs(event.mainRttMs, -1),
          windowFrames: Math.max(0, Math.floor(finite(event.windowFrames))),
        };
      } else {
        row.stages[stage] = { at };
      }
      // Record the clock domain alongside the stamp, so a later reader can tell whether
      // two stages may be subtracted (see captureClosedInteraction). Only a client-domain stamp
      // carries the field -- an absent `clock` reads as `'server'` (stageClock above).
      if (stageClock(event) === 'client') row.stages[stage].clock = 'client';
    }
    // If THIS interaction was refused behind the very seq this ack retired,
    // remember the held frame's two round-trip legs on the interaction itself. FIRST match wins --
    // a later ack, or one for another seq, never overwrites the evidence for the frame that
    // actually held this keystroke, and a never-refused interaction keeps `heldBehind: null`.
    if (stage === 'inflight-acked') {
      const windowFrames = Math.max(0, Math.floor(finite(event.windowFrames)));
      if (windowFrames > 0) {
        setBoundedByKey(windowFramesByGroup, rollupGroupKey(row.sessionId, row.agentType), windowFrames);
      }
      if (!row.heldBehind) {
        const refused = row.stages['emit-refused'];
        const retiredSeq = Math.max(0, Math.floor(finite(event.inFlightSeq)));
        if (refused && retiredSeq > 0 && Math.max(0, Math.floor(finite(refused.inFlightSeq))) === retiredSeq) {
          const hostRttMs = rttMs(event.hostRttMs, 0);
          const mainRttMs = rttMs(event.mainRttMs, -1);
          row.heldBehind = {
            seq: retiredSeq,
            hostRttMs,
            mainRttMs,
            // The relay leg is the part of the host leg main's own measurement cannot see.
            relayMs: mainRttMs >= 0 ? Math.max(0, hostRttMs - mainRttMs) : -1,
          };
        }
      }
    }
    // Order-independent: the worker posts `frame-posted` as its own 'typing-stage' message
    // AFTER the frame shipped (headless-term-service.js emitSettled -> noteFramePostedForEchoed),
    // so main usually stamps `frame-arrived` BEFORE it knows `frame-posted`. Compute the spans when
    // the SECOND of the two lands, once per row; the window is in the past either way, and the
    // span ring (lib/perf-tracker.js, 3 s+) still holds it.
    if (mainSpansForWindow && (stage === 'frame-posted' || stage === 'frame-arrived')) {
      const arrival = row.stages['frame-arrived'];
      const postedAt = row.stages['frame-posted']?.at;
      if (arrival && !arrival.mainSpans && Number.isFinite(postedAt)
          && arrival.at - postedAt >= MAIN_SPANS_MIN_WINDOW_MS) {
        arrival.mainSpans = sanitizeMainSpans(mainSpansForWindow(postedAt, arrival.at));
      }
    }
    if (stage === 'painted' && !previous) captureClosedInteraction(row);
    row.updatedAt = Math.max(row.updatedAt, at);
    row.lastCompletedBoundary = '';
    for (const boundary of STAGES) {
      if (!row.stages[boundary]) {
        // An OPTIONAL stage (pty-output, or one of the four worker-stamped stages) is
        // allowed to be missing without ending the walk -- only a REQUIRED stage's absence means
        // "the interaction hasn't progressed past here yet".
        if (OPTIONAL_STAGES.has(boundary)) continue;
        break;
      }
      row.lastCompletedBoundary = boundary;
    }
    for (const field of WORKLOAD_FIELDS) {
      if (!Object.hasOwn(event, field)) continue;
      if (field === 'codexRepairActions') {
        row.workload[field] = Array.from(new Set(
          (Array.isArray(event[field]) ? event[field] : []).map(value => boundedText(value, 48)).filter(Boolean),
        )).slice(0, 12);
      } else if (['rawBatchClass', 'frameKind', 'statusRenderSource', 'visibility'].includes(field)) {
        row.workload[field] = boundedText(event[field], 80);
      } else if (field === 'focused') {
        row.workload[field] = event[field] === true;
      } else {
        row.workload[field] = Math.max(0, finite(event[field]));
      }
    }
    const completedAt = row.stages.painted?.at;
    if (row.agentType === 'codex' && row.printable === true && Number.isFinite(completedAt)
        && (row.sampled === true || completedAt - row.startedAt > 150)) {
      retainPublicRow(row);
    }
    return { ...row };
  }

  function materialize(row) {
    return {
      ...row,
      stages: { ...row.stages },
      workload: { ...row.workload },
      durationMs: Math.max(0, row.updatedAt - row.startedAt),
    };
  }

  function snapshot() {
    prune();
    const interactions = Array.from(rows.values(), materialize);
    const providerDurations = Object.create(null);
    for (const row of interactions) {
      const provider = row.agentType || 'unknown';
      if (!providerDurations[provider]) providerDurations[provider] = Object.create(null);
      for (const stage of STAGES) {
        const boundary = row.stages[stage];
        if (!boundary) continue;
        const bucket = providerDurations[provider][stage] || [];
        bucket.push(Math.max(0, boundary.at - row.startedAt));
        providerDurations[provider][stage] = bucket;
      }
    }
    const providers = Object.create(null);
    for (const [provider, stageRows] of Object.entries(providerDurations)) {
      providers[provider] = Object.create(null);
      for (const [stage, values] of Object.entries(stageRows)) {
        providers[provider][stage] = {
          count: values.length,
          p50Ms: percentile(values, 0.50),
          p95Ms: percentile(values, 0.95),
          p99Ms: percentile(values, 0.99),
          maxMs: Math.max(...values),
        };
      }
    }
    return { interactions, providers };
  }

  function publicSnapshot(options = {}) {
    const at = now();
    const slowThresholdMs = Math.max(1, finite(options.slowThresholdMs, 150));
    prune(at);
    const eligible = new Map(publicRows);
    for (const row of rows.values()) {
      if (row.agentType !== 'codex' || row.printable !== true) continue;
      const paintedAt = finite(row.stages.painted?.at, NaN);
      const totalMs = Math.max(0, (Number.isFinite(paintedAt) ? paintedAt : at) - row.startedAt);
      if (row.sampled !== true && totalMs <= slowThresholdMs) continue;
      eligible.delete(row.interactionId);
      eligible.set(row.interactionId, materialize(row));
      while (eligible.size > publicLimit) eligible.delete(eligible.keys().next().value);
    }
    const interactions = [];
    for (const row of eligible.values()) {
      const paintedAt = finite(row.stages.painted?.at, NaN);
      const totalMs = Math.max(0, (Number.isFinite(paintedAt) ? paintedAt : at) - row.startedAt);
      const endedAt = Number.isFinite(paintedAt) ? paintedAt : at;
      const correlatedContext = typeof options.contextFor === 'function'
        ? options.contextFor({
          interactionId: row.interactionId,
          startedAt: row.startedAt,
          endedAt,
          completed: Number.isFinite(paintedAt),
        }) || {}
        : {};
      interactions.push({
        interactionId: row.interactionId,
        provider: 'codex',
        inputBytes: row.inputBytes,
        stagesMs: {
          browserToServer: stageDelta(row, 'server-received', 'browser-keydown'),
          serverToPty: stageDelta(row, 'pty-written', 'server-received'),
          ptyRoundTrip: stageDelta(row, 'pty-output', 'pty-written'),
          outputToTerminal: stageDelta(row, 'applied', 'pty-output'),
          terminalToPaint: stageDelta(row, 'painted', 'applied'),
          renderToPaint: stageDelta(row, 'painted', 'pty-output'),
          total: totalMs,
        },
        context: sanitizePublicContext({ ...row.context, ...correlatedContext }, options),
      });
      if (interactions.length > publicLimit) interactions.shift();
    }
    const totals = interactions.map(row => row.stagesMs.total);
    return {
      interactions,
      providers: {
        codex: {
          count: interactions.length,
          p50Ms: percentile(totals, 0.50),
          p95Ms: percentile(totals, 0.95),
          p99Ms: percentile(totals, 0.99),
          maxMs: totals.length ? Math.max(...totals) : 0,
        },
      },
    };
  }

  function violations(options = {}) {
    const at = now();
    const thresholdMs = Math.max(1, finite(options.thresholdMs, 500));
    prune(at);
    const result = [];
    for (const row of rows.values()) {
      if (row.stages.applied || at - row.startedAt < thresholdMs) continue;
      const lastIndex = STAGE_INDEX.get(row.lastCompletedBoundary);
      result.push({
        ...materialize(row),
        ageMs: Math.max(0, at - row.startedAt),
        missingBoundary: lastIndex === undefined
          ? STAGES[0]
          : STAGES[Math.min(STAGES.length - 1, lastIndex + 1)],
      });
    }
    return result;
  }

  function forReporter(interactionIds, reporter = {}) {
    const sessionId = boundedText(reporter.sessionId, 120);
    const clientId = boundedText(reporter.clientId, 120);
    const socketGeneration = Math.max(0, Math.floor(finite(reporter.socketGeneration)));
    return (Array.isArray(interactionIds) ? interactionIds : []).slice(0, 16).filter((value) => {
      const id = boundedText(value, 240);
      const row = rows.get(id);
      return !!row && row.sessionId === sessionId && row.clientId === clientId
        && row.socketGeneration === socketGeneration;
    });
  }

  function clear() {
    rows.clear();
    publicRows.clear();
  }

  // The keydown-offset samples of one stage across the minute's closed interactions.
  // A stage the trace never stamped contributes nothing -- it is not a 0 ms sample.
  function stageSamples(closedList, stage) {
    const values = [];
    for (const entry of closedList) {
      const value = entry[stage];
      if (value != null) values.push(value);
    }
    return values;
  }

  function stagePercentileMs(closedList, stage) {
    const values = stageSamples(closedList, stage);
    return values.length ? percentile(values, 0.95) : 0;
  }

  // The same nearest-rank p95 as stagePercentileMs, but the caller OMITS the
  // field entirely when the minute produced no sample: an unstamped leg is unknown, and 0 ms would
  // read as an instant one -- the flattery this module refuses elsewhere (see rttMs). Samples
  // missing the stamp are left out of the percentile, never counted as 0.
  function stagePercentileMsIfAny(closedList, stage) {
    const values = stageSamples(closedList, stage);
    return values.length ? percentile(values, 0.95) : undefined;
  }

  // Nearest-rank p95 over the CLOSED interactions of the minute that
  // carried held-frame evidence, for one leg (`hostRttMs` | `mainRttMs` | `relayMs`). The -1
  // "no evidence" sentinel is not a sample: an all-unknown minute reports 0, not -1.
  function heldPercentileMs(closedList, field) {
    const values = [];
    for (const entry of closedList) {
      const held = entry.heldBehind;
      if (!held) continue;
      const value = Number(held[field]);
      if (Number.isFinite(value) && value >= 0) values.push(value);
    }
    return values.length ? percentile(values, 0.95) : 0;
  }

  // Groups every interaction that CLOSED (reached `painted`) or EXPIRED (pruned by TTL
  // without `painted`) since the previous flush, by (sessionId, agentType||'unknown'), and
  // emits one flat rollup object per group via `onRollup`. Returns the number emitted.
  function flushRollups(at = now()) {
    prune(at); // captures any interaction that just expired via TTL without a `painted` stage
    const minuteStartedAt = lastFlushAt;
    const keys = new Set([...pendingClosed.keys(), ...pendingExpired.keys()]);
    let emitted = 0;
    for (const key of keys) {
      const closedList = pendingClosed.get(key) || [];
      const expiredList = pendingExpired.get(key) || [];
      const count = closedList.length + expiredList.length;
      if (count === 0) continue;
      const spaceIndex = key.indexOf(' ');
      const sessionId = key.slice(0, spaceIndex);
      const provider = key.slice(spaceIndex + 1);
      // Only the interactions whose keydown and painted stamps share a clock domain are
      // real keystroke-to-paint samples; the cross-domain and negative-span rows are counted
      // separately and kept out of every percentile below.
      const ktpValues = closedList.filter(entry => entry.ktpSample).map(entry => entry.ktpMs);
      const ktpSamples = ktpValues.length;
      const ktpClockMixed = closedList.filter(entry => entry.ktpClockMixed).length;
      const ktpNegative = closedList.filter(entry => entry.ktpNegative).length;
      const lastEntry = closedList[closedList.length - 1] || expiredList[expiredList.length - 1];
      const unpaintedByLastStage = {};
      for (const entry of expiredList) {
        const stage = STAGE_INDEX.has(entry.lastObservedStage) ? entry.lastObservedStage : 'browser-keydown';
        unpaintedByLastStage[stage] = (unpaintedByLastStage[stage] || 0) + 1;
      }
      // gateHoldMs is the per-gate sum of each closed interaction's gateHoldMs
      // contribution (0 for interactions never refused); gateTop is the gate with the largest
      // total -- '' when nothing in this group was ever refused.
      const gateHoldMs = {};
      for (const entry of closedList) {
        if (!entry.gate) continue;
        gateHoldMs[entry.gate] = (gateHoldMs[entry.gate] || 0) + entry.gateHoldMs;
      }
      let gateTop = '';
      let gateTopMs = -1;
      for (const [gateName, ms] of Object.entries(gateHoldMs)) {
        if (ms > gateTopMs) { gateTopMs = ms; gateTop = gateName; }
      }
      const extras = typeof getRollupExtras === 'function' ? (getRollupExtras() || {}) : {};
      const rollup = {
        sessionId,
        clientId: lastEntry?.clientId || '',
        provider,
        minuteStartedAt,
        count,
        paintedCount: closedList.length,
        // How many of this group's painted interactions produced a real (same-clock,
        // non-negative) keystroke-to-paint sample, and how many were held out (`ktpClockMixed` =
        // the two stamps were on different clocks; `ktpNegative` = same clock but the paint
        // precedes its key). The percentiles below are over `ktpSamples` rows only.
        ktpSamples,
        ktpClockMixed,
        ktpNegative,
        p50Ms: percentile(ktpValues, 0.50),
        p95Ms: percentile(ktpValues, 0.95),
        p99Ms: percentile(ktpValues, 0.99),
        maxMs: ktpValues.length ? Math.max(...ktpValues) : 0,
        unpainted: expiredList.length,
        unpaintedByLastStage,
        unpaintedMaxMs: expiredList.length ? Math.max(...expiredList.map(entry => entry.ageMs)) : 0,
        ptyWrittenP95Ms: stagePercentileMs(closedList, 'ptyWrittenMs'),
        frameSentP95Ms: stagePercentileMs(closedList, 'frameSentMs'),
        ackP95Ms: stagePercentileMs(closedList, 'ackMs'),
        // Worker-stage additions:
        workerReceivedP95Ms: stagePercentileMs(closedList, 'workerReceivedMs'),
        mirrorWrittenP95Ms: stagePercentileMs(closedList, 'mirrorWrittenMs'),
        emitOfferedP95Ms: stagePercentileMs(closedList, 'emitOfferedMs'),
        // The inbound leg's server-received / socket-received stamps and the
        // return leg's applied stamp, as p95 keydown offsets -- filled in just below, and OMITTED
        // (never reported as 0) when no closed interaction of this minute carried the stamp, so a
        // leg with no evidence stays distinguishable from an instant one.
        gateHoldMs,
        gateTop,
 //
        // This rollup row is protected by db.js's retention reserve; the per-keystroke
        // `typing-interaction-slow` rows are NOT (they would flood the shared 150-row reserve at
        // up to 60/min in a freeze), so the minute's worst keystroke vectors and the 1/s
        // throttle's emitted/dropped counts ride here instead. All four reset after each flush.
        worst: worstByGroup.get(key) || null,
        worstUnpainted: worstUnpaintedByGroup.get(key) || null,
        slowEmitted: slowEmittedBySession.get(sessionId) || 0,
        slowThrottled: slowThrottledBySession.get(sessionId) || 0,
        // The frame WINDOW size in force this minute (1 today -- the gate
        // is still one frame in flight; a later change widens it) and the round trip of every keystroke this
        // minute held behind an in-flight frame, split into its two measured legs plus the relay
        // remainder (host - main). 0 = nothing held / no evidence in this minute.
        windowFrames: windowFramesByGroup.get(key) || 1,
        heldHostRttP95Ms: heldPercentileMs(closedList, 'hostRttMs'),
        heldMainRttP95Ms: heldPercentileMs(closedList, 'mainRttMs'),
        heldRelayP95Ms: heldPercentileMs(closedList, 'relayMs'),
        workerLoopMaxMs: Math.max(0, finite(extras.workerLoopMaxMs, 0)),
        host: {
          loadPerCore: Math.max(0, finite(extras.host?.loadPerCore, 0)),
          elu: Math.max(0, finite(extras.host?.elu, 0)),
          ctxSwitchRate: Math.max(0, finite(extras.host?.ctxSwitchRate, 0)),
        },
      };
      // The three leg stamps whose absence must stay visible. Unlike the
      // longstanding offsets above (which report 0 for "no evidence"), these are written only when
      // the minute actually carried a sample -- see stagePercentileMsIfAny.
      for (const [field, stage] of LEG_ROLLUP_FIELDS) {
        const value = stagePercentileMsIfAny(closedList, stage);
        if (value !== undefined) rollup[field] = value;
      }
      if (onRollup) onRollup(rollup);
      emitted += 1;
    }
    pendingClosed.clear();
    pendingExpired.clear();
    // The four worst-keystroke/throttle maps are per-flush-window state, cleared
    // exactly like the two pending buckets above (an empty window emits nothing, so a later
    // minute starts from 0 rather than re-reporting the previous minute's worst).
    worstByGroup.clear();
    worstUnpaintedByGroup.clear();
    // The minute's observed window size is per-flush-window state, cleared with the
    // buckets it describes -- a later minute starts from "no evidence" (reported as 1) again.
    windowFramesByGroup.clear();
    slowEmittedBySession.clear();
    slowThrottledBySession.clear();
    lastFlushAt = at;
    return emitted;
  }

  // {count, p95Ms, unpainted, gateTop} over CLOSED (painted) interactions whose paint
  // landed within the last `windowMs`. `count`/`p95Ms` are computed only from painted samples
  // (a latency percentile over interactions that never painted is meaningless); `unpainted` is
  // the separate count of TTL-expired interactions in the same window -- mirrors flushRollups'
  // own paintedCount/unpainted split, just over a rolling window instead of a per-minute flush.
  function getWindowSummary(windowMs) {
    const at = now();
    const win = Math.max(0, finite(windowMs, 0));
    const retainCutoff = at - WINDOW_HISTORY_RETENTION_MS;
    while (windowClosedHistory.length && windowClosedHistory[0].at < retainCutoff) windowClosedHistory.shift();
    while (windowExpiredHistory.length && windowExpiredHistory[0].at < retainCutoff) windowExpiredHistory.shift();
    const cutoff = at - win;
    const closedInWindow = windowClosedHistory.filter(entry => entry.at >= cutoff);
    const expiredInWindow = windowExpiredHistory.filter(entry => entry.at >= cutoff);
    // `count`/`unpainted` keep their meaning (painted/expired rows in the window); only
    // the percentile is restricted to real same-clock samples.
    const values = closedInWindow.filter(entry => entry.ktpSample).map(entry => entry.ktpMs);
    const gateCounts = Object.create(null);
    for (const entry of closedInWindow) {
      if (!entry.gate) continue;
      gateCounts[entry.gate] = (gateCounts[entry.gate] || 0) + 1;
    }
    let gateTop = '';
    let gateTopCount = -1;
    for (const [gate, count] of Object.entries(gateCounts)) {
      if (count > gateTopCount) { gateTopCount = count; gateTop = gate; }
    }
    return {
      count: closedInWindow.length,
      p95Ms: percentile(values, 0.95),
      unpainted: expiredInWindow.length,
      gateTop,
    };
  }

  return {
    begin, note, snapshot, publicSnapshot, violations, forReporter, clear, flushRollups,
    getWindowSummary, rollupIntervalMs,
  };
}

// The worker->main 'typing-stage' message fans out to `store.note()` for every interactionId it
// carries -- lives here, not inline in server.js's headlessWorker message handler, so both the
// legacy worker-thread transport and the pool-host transport (which converge on the SAME
// handler via HeadlessTerminalRouter's 'message' event, see lib/session-host-manager.js) reuse
// one call site. Returns true iff it handled the message (the caller's `if (...) return;` guard).
function noteWorkerStageMessage(store, msg = {}) {
  if (!store || msg.type !== 'typing-stage') return false;
  const ids = Array.isArray(msg.interactionIds) ? msg.interactionIds : [];
  for (const interactionId of ids) {
    store.note({
      interactionId,
      sessionId: msg.sessionId,
      stage: msg.stage,
      at: msg.at,
      // The offered/shipped frame's echoedThroughSeq rides the same worker message as
      // the stage stamp, so emit-offered/frame-posted rows can be read against their inputSeq.
      offeredEchoSeq: msg.offeredEchoSeq,
      gate: msg.gate,
      inFlightSeq: msg.inFlightSeq,
      inFlightKind: msg.inFlightKind,
      inFlightApplyStarted: msg.inFlightApplyStarted,
      inFlightAgeMs: msg.inFlightAgeMs,
      rejectedSurfaceEpoch: msg.rejectedSurfaceEpoch,
      sweepSkipReason: msg.sweepSkipReason,
      // The matched ack's two measured round-trip legs and the gate's window size ride
      // the same 'typing-stage' message as the `inflight-acked` stage stamp (the store bounds and
      // validates each one itself -- see note()'s branch).
      hostRttMs: msg.hostRttMs,
      mainRttMs: msg.mainRttMs,
      windowFrames: msg.windowFrames,
    });
  }
  return true;
}

// The ≤24 interactionIds main knows are still open for a session at the instant it
// posts a 'feed' op to the headless worker/pool host -- read off the SAME
// `session._typingInteractionByInputSeq` map `_writeInputWithEchoTracking` already maintains
// (server.js), never a second bookkeeping structure. Handles both the object records that map
// writes today and the legacy bare-string shape `_recordInputEchoFromFrame` already tolerates.
function pendingInteractionIdsFor(byInputSeqMap, limit = 24) {
  if (!(byInputSeqMap instanceof Map)) return [];
  const ids = [];
  for (const record of byInputSeqMap.values()) {
    const id = typeof record === 'string' ? record : record?.interactionId;
    if (id) ids.push(id);
  }
  return ids.slice(-limit);
}

module.exports = {
  createTypingInteractionTraceStore, STAGES, GATES, noteWorkerStageMessage, pendingInteractionIdsFor,
  MAIN_SPANS_MIN_WINDOW_MS,
};

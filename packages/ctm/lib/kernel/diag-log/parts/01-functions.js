'use strict';
const S = require('../state');
const DEFAULT_WINDOW_MS = 600_000;
const KV_MAX_LEN = 400;
const STORM_EVENT = 'client-reconnect-overlay-episode';
const STORM_WINDOW_MS = 60_000;
const STORM_THRESHOLD = 3;
const DEFAULT_COALESCE_WINDOW_MS = 1000;



// Log-injection guard: several details fields originate in CLIENT messages (NACK reasons, asset
// epochs, LoAF script attribution) — a value containing a newline or other control bytes could
// otherwise forge additional log lines or corrupt the one-line-per-event contract.
function scrubLogText(text) {
  return String(text).replace(/[\u0000-\u001f\u007f]+/g, ' ');
}

// Scalar-only key=value pairs from `details`, values stringified, and the WHOLE kv tail (not each
// pair) truncated to KV_MAX_LEN chars — a hostile/huge details object can't blow out the line, it
// just gets clipped.
function boundedKv(details, maxLen = KV_MAX_LEN) {
  if (!details || typeof details !== 'object') return '';
  const parts = [];
  for (const [key, value] of Object.entries(details)) {
    if (value === null || value === undefined) continue;
    const t = typeof value;
    if (t === 'object' || t === 'function') continue; // scalars only
    parts.push(`${scrubLogText(key)}=${scrubLogText(value)}`);
  }
  const kv = parts.join(' ');
  return kv.length > maxLen ? kv.slice(0, maxLen) : kv;
}

// A named channel: `[name] …` lines, deduped per composite key on a rolling window, gated by one
// default-ON env flag. `summary(parts, count, windowMs)` renders the rollover/exit summary from the
// key's parts (the channel never interprets the parts itself — that is the caller's vocabulary).
function createDiagLogChannel({
  name,
  flag,
  events,
  logFn = console.log,
  boolFlagFn = S.envFlags.boolFlag,
  windowMs = DEFAULT_WINDOW_MS,
  maxKeys = 1000,
  now = () => Date.now(),
  summary,
} = {}) {
  if (!name) throw new Error('createDiagLogChannel: name required');
  const allow = events instanceof Set ? events : new Set(events || []);
  const dedupe = S.makeDedupeLogger({
    logFn,
    windowMs,
    maxKeys,
    now,
    formatSummary: (key, count) => `[${name}] ${summary(key.split('\u0000'), count, windowMs)}`,
  });
  return {
    name,
    events: allow,
    // Flag default ON in source (!== '0') per repo convention — never via plist/.env.
    enabled: () => (flag ? boolFlagFn(flag, true) : true),
    admits: (event) => allow.has(event),
    write: (keyParts, body) => dedupe.log(keyParts.join('\u0000'), `[${name}] ${body}`),
    raw: (body) => logFn(`[${name}] ${body}`),
    flush: dedupe.flush,
  };
}

// createReconnectDiagLogger({ logFn, boolFlagFn, windowMs, now }) — DI shape so tests can
// inject a clock and capture output without touching process.env or console.log.
function createReconnectDiagLogger({
  logFn = console.log,
  boolFlagFn = S.envFlags.boolFlag,
  windowMs = DEFAULT_WINDOW_MS,
  maxKeys = 1000,
  now = () => Date.now(),
  stormWindowMs = STORM_WINDOW_MS,
  stormThreshold = STORM_THRESHOLD,
} = {}) {
  const channel = createDiagLogChannel({
    name: 'reconnect-diag',
    flag: 'CTM_RECONNECT_DIAG_LOG',
    events: S.RECONNECT_DIAG_LOG_EVENTS,
    logFn,
    boolFlagFn,
    windowMs,
    maxKeys,
    now,
    summary: ([sessionId, event], count, wms) => `summary session=${scrubLogText(sessionId).slice(0, 8)} `
      + `event=${event} count=${count} windowMs=${wms}`,
  });

  // Sibling window keyed only by sessionId (one flap storm per session, not per
  // (session,event) like the channel's dedupe above), rolling on stormWindowMs and capped by
  // maxKeys the same way the dedupe map is -- a cardinality storm across many sessions evicts the
  // oldest tracked session rather than growing unbounded.
  const stormState = new Map(); // sessionId -> { windowStart, count, logged }

  function maybeLogFlapStorm(sessionId) {
    const ts = now();
    let entry = stormState.get(sessionId);
    if (!entry || ts - entry.windowStart >= stormWindowMs) {
      if (!stormState.has(sessionId) && stormState.size >= maxKeys) {
        const oldestKey = stormState.keys().next().value;
        if (oldestKey !== undefined) stormState.delete(oldestKey);
      }
      entry = { windowStart: ts, count: 0, logged: false };
      stormState.set(sessionId, entry);
    }
    entry.count += 1;
    // Rate-limited to once per window: only the hit that FIRST crosses the threshold logs.
    if (entry.count >= stormThreshold && !entry.logged) {
      entry.logged = true;
      channel.raw(`event=overlay-flap-storm session=${scrubLogText(sessionId).slice(0, 8)} `
        + `count=${entry.count} windowMs=${stormWindowMs}`);
    }
  }

  function maybeLog(sessionId, event, details) {
    if (!channel.enabled()) return;
    if (event === STORM_EVENT) maybeLogFlapStorm(sessionId);
    if (!channel.admits(event)) return;
    // terminal-authority-divergence only logs its wedged:true OR
    // lockedWithoutDivergence:true rows — plain healthy rows (both false) stay telemetry-only.
    // The dedupe/summary throttle above (windowMs, maxKeys) still caps volume for whichever
    // flavor is actionable, so unfiltering lockedWithoutDivergence cannot reopen the firehose.
    if (event === 'terminal-authority-divergence'
        && details?.wedged !== true && details?.lockedWithoutDivergence !== true) return;

    channel.write([sessionId, event],
      `event=${event} session=${scrubLogText(sessionId).slice(0, 8)} ${boundedKv(details)}`);
  }

  return { maybeLog, flush: channel.flush };
}

// createMainloopDiagLogger({ logFn, boolFlagFn, windowMs, now }) — DI shape so tests can
// inject a clock and capture output without touching process.env or console.log.
function createMainloopDiagLogger({
  logFn = console.log,
  boolFlagFn = S.envFlags.boolFlag,
  windowMs = DEFAULT_WINDOW_MS,
  maxKeys = 1000,
  now = () => Date.now(),
} = {}) {
  const channel = createDiagLogChannel({
    name: 'mainloop-diag',
    flag: 'CTM_MAINLOOP_DIAG_LOG',
    events: S.MAINLOOP_DIAG_LOG_EVENTS,
    logFn,
    boolFlagFn,
    windowMs,
    maxKeys,
    now,
    summary: ([event, op], count, wms) => `summary event=${event} op=${op} count=${count} windowMs=${wms}`,
  });

  function maybeLog(event, details) {
    if (!channel.enabled()) return;
    if (!channel.admits(event)) return;

    const op = details && details.op !== undefined && details.op !== null ? scrubLogText(details.op) : '(unknown)';
    channel.write([event, op], `event=${event} op=${op} ${boundedKv(details)}`);
  }

  return { maybeLog, flush: channel.flush };
}

// The two client
// routing decisions (loaf-burst -> client-loaf-burst, 200ms+ keyboard incident ->
// client-input-stall) are pure, injectable functions — same reason lib/perf-tracker.js's
// buildEventLoopBlockEvidence is pure: a fake `{ maybeLog }` logger can prove
// the routing without spawning a server.

// Bounded/typed sanitize for the LoAF burst beacon's `entries` array — scalars only, same
// spirit as the apply-span/switch-episode-summary sanitizers in server.js's handleClientDiag.
// Extends the
// entry with the LoAF fields that split page-in from CPU (pauseMs/blockingMs/renderStartMs), the
// dominant script's invoker/invokerType/charPos, and the visibility/sinceVisibleMs wake context.
function nonNegSafeInt(value, fallback) {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function negativeAllowedSafeInt(value, fallback) {
  return Number.isSafeInteger(value) ? value : fallback;
}

// One script sub-entry, same field rules/caps as the enclosing entry.
function sanitizeLoafScript(script) {
  const s = script && typeof script === 'object' ? script : {};
  return {
    fn: typeof s.fn === 'string' ? s.fn.slice(0, 80) : '',
    src: typeof s.src === 'string' ? s.src.slice(0, 160) : '',
    dur: nonNegSafeInt(s.dur, 0),
    forcedLayoutMs: nonNegSafeInt(s.forcedLayoutMs, 0),
    invoker: typeof s.invoker === 'string' ? s.invoker.slice(0, 80) : '',
    invokerType: typeof s.invokerType === 'string' ? s.invokerType.slice(0, 24) : '',
    charPos: negativeAllowedSafeInt(s.charPos, -1),
  };
}

function sanitizeLoafBurstEntries(rawEntries) {
  const list = Array.isArray(rawEntries) ? rawEntries : [];
  return list.slice(0, 10).map((entry) => {
    const e = entry && typeof entry === 'object' ? entry : {};
    const sanitized = {
      fn: typeof e.fn === 'string' ? e.fn.slice(0, 80) : '',
      src: typeof e.src === 'string' ? e.src.slice(0, 160) : '',
      dur: nonNegSafeInt(e.dur, 0),
      forcedLayoutMs: nonNegSafeInt(e.forcedLayoutMs, 0),
    };
    // The fields join only when the beacon carries them, so a legacy entry keeps its exact
    // row shape (tests/kernel-diag-log-characterization.test.js pins it byte-for-byte).
    // The same join adds the script-time triple the same way,
    // and the true-over-ALL-raw-scripts quad the same way.
    for (const [k, fb] of [['pauseMs', 0], ['blockingMs', 0], ['frameDurMs', 0], ['renderStartMs', 0],
      ['scriptMs', 0], ['scriptCount', 0], ['scriptsTotalMs', 0], ['scriptsAllCount', 0], ['scriptsAllSumMs', 0],
      ['dominantRepeat', 0], ['styleLayoutStartMs', 0]]) {
      if (k in e) sanitized[k] = nonNegSafeInt(e[k], fb);
    }
    if ('invoker' in e) sanitized.invoker = typeof e.invoker === 'string' ? e.invoker.slice(0, 80) : '';
    if ('invokerType' in e) sanitized.invokerType = typeof e.invokerType === 'string' ? e.invokerType.slice(0, 24) : '';
    if ('charPos' in e) sanitized.charPos = negativeAllowedSafeInt(e.charPos, -1);
    if ('visibility' in e) sanitized.visibility = typeof e.visibility === 'string' ? e.visibility.slice(0, 16) : '';
    if ('wsTypes' in e) sanitized.wsTypes = typeof e.wsTypes === 'string' ? e.wsTypes.slice(0, 120) : '';
    // Frame-stall probe: the frame timeline, the main-thread heartbeat readout
    // and the visibility-during-the-frame pair join under the same additive-only rule — a beacon
    // that never carried them leaves the row above byte-identical.
    for (const [k, fb] of [['startMs', 0], ['heartbeatTicks', 0], ['wallStartAt', 0], ['visibilityChangedInFrame', 0]]) {
      if (k in e) sanitized[k] = nonNegSafeInt(e[k], fb);
    }
    for (const k of ['renderDelayMs', 'firstUIEventMs', 'heartbeatMaxGapMs']) {
      if (k in e) sanitized[k] = negativeAllowedSafeInt(e[k], -1);
    }
    if ('visibilityAtStart' in e) {
      sanitized.visibilityAtStart = typeof e.visibilityAtStart === 'string' ? e.visibilityAtStart.slice(0, 16) : '';
    }
    if ('sinceVisibleMs' in e) sanitized.sinceVisibleMs = negativeAllowedSafeInt(e.sinceVisibleMs, -1);
    // Only the wake-first-tick entry carries scripts; the key stays absent on loaf-burst rows.
    if (Array.isArray(e.scripts)) sanitized.scripts = e.scripts.slice(0, 10).map(sanitizeLoafScript);
    return sanitized;
  });
}

// Returns { entries, top } (top = the worst entry by dur) when there was anything to route,
// or null when the payload was empty/malformed — callers use null to skip the diagnostic row
// entirely, matching every other malformed-beacon-is-dropped branch in handleClientDiag.
function routeLoafBurstToMainloopDiag(mainloopDiagLogger, rawEntries) {
  const entries = sanitizeLoafBurstEntries(rawEntries);
  if (!entries.length) return null;
  let top = entries[0];
  for (const entry of entries) {
    if (entry.dur > top.dur) top = entry;
  }
  mainloopDiagLogger.maybeLog('client-loaf-burst', {
    op: top.fn || '(unknown)',
    ms: top.dur,
    count: entries.length,
  });
  return { entries, top };
}

// Returns true when it routed (kind === 'interaction_stall' AND ms >= floorMs), false
// otherwise — callers use the return value only for their own logging/branching, never to
// gate the pre-existing recordSessionDiagnostic row (which fires unconditionally on 'detected').
function routeKeyboardIncidentToMainloopDiag(mainloopDiagLogger, { kind, ms, floorMs = 200 } = {}) {
  const duration = Math.max(0, Number(ms) || 0);
  if (kind !== 'interaction_stall' || duration < floorMs) return false;
  mainloopDiagLogger.maybeLog('client-input-stall', { op: kind, ms: Math.round(duration) });
  return true;
}

// ---------------------------------------------------------------------------------------------
// Per-session in-memory ring (what GET /api/diagnostics/session-diagnostics serves live)
// ---------------------------------------------------------------------------------------------

function createSessionDiagnostics({ limit = 80, clock = () => Date.now() } = {}) {
  const rings = new Map();
  const cap = Math.max(1, Math.min(Number(limit) || 80, 500));

  function record(sessionId, event, details = {}) {
    const id = String(sessionId || '').trim();
    if (!id) return null;
    const entry = {
      ts: clock(),
      event: String(event || 'event'),
      ...sanitizeDetails(details),
    };
    const ring = rings.get(id) || [];
    ring.push(entry);
    while (ring.length > cap) ring.shift();
    rings.set(id, ring);
    return entry;
  }

  function get(sessionId) {
    const id = String(sessionId || '').trim();
    return [...(rings.get(id) || [])];
  }

  function clear(sessionId) {
    rings.delete(String(sessionId || '').trim());
  }

  // Ledger gauge accessor -- exposes cardinality only, never the Map itself.
  function size() {
    return rings.size;
  }

  return {
    record, get, clear, size,
  };
}

function sanitizeDetails(details) {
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
      out[key] = sanitizeDetails(value);
    }
  }
  return out;
}

/**
 * @param {Object} options
 * @param {number} [options.windowMs] - coalescing window (default 1s).
 * @param {Iterable<string>} [options.events] - event names this coalescer absorbs; anything else
 *   passed to `record()` is reported as NOT absorbed (`false`) so the caller records it normally.
 * @param {(sessionId: string, event: string, details: Object, occurrences: number) => void} options.emit
 *   - called once per window close with the LAST details payload observed in that window and the
 *   total occurrence count. Required.
 * @param {() => number} [options.now]
 * @param {(cb: Function, ms: number) => *} [options.setTimer]
 * @param {(handle: *) => void} [options.clearTimer]
 */
function createSessionDiagnosticCoalescer({
  windowMs = DEFAULT_COALESCE_WINDOW_MS,
  events = S.DEFAULT_COALESCE_EVENTS,
  emit,
  now = () => Date.now(),
  setTimer = (cb, ms) => setTimeout(cb, ms),
  clearTimer = (handle) => clearTimeout(handle),
} = {}) {
  if (typeof emit !== 'function') throw new Error('createSessionDiagnosticCoalescer requires an emit(sessionId, event, details, occurrences) callback');
  const eventSet = events instanceof Set ? events : new Set(events);
  const windows = new Map(); // `${sessionId}:${event}` -> { sessionId, event, startedAt, occurrences, lastDetails, timer }

  function flush(key) {
    const w = windows.get(key);
    if (!w) return;
    windows.delete(key);
    try {
      clearTimer(w.timer);
    } catch {
      /* expected: an injected clearTimer may throw on a fired/already-cleared handle — the
         window is already detached above, so the emit below must still happen (best-effort) */
    }
    emit(w.sessionId, w.event, w.lastDetails, w.occurrences);
  }

  /**
   * @returns {boolean} true when `event` is a coalesce target and this call was absorbed into an
   *   (existing or newly-opened) window — the caller must NOT record it itself. false when
   *   `event` is not one of the coalesced names — the caller records it exactly as before.
   */
  function record(sessionId, event, details) {
    if (!eventSet.has(event)) return false;
    const key = `${sessionId}:${event}`;
    const t = now();
    const existing = windows.get(key);
    if (existing && (t - existing.startedAt) < windowMs) {
      existing.occurrences += 1;
      existing.lastDetails = details;
      return true;
    }
    // A stale window whose timer hasn't fired yet (clock/timer skew, or a synchronous flushAll
    // race) — flush it now rather than silently dropping its accumulated count.
    if (existing) flush(key);
    const timer = setTimer(() => flush(key), windowMs);
    windows.set(key, { sessionId, event, startedAt: t, occurrences: 1, lastDetails: details, timer });
    return true;
  }

  // Drain every open window immediately (process exit / test teardown) — never silently drop an
  // accumulated count.
  function flushAll() {
    for (const key of [...windows.keys()]) flush(key);
  }

  function pendingCount() {
    return windows.size;
  }

  return { record, flushAll, pendingCount };
}

// ---------------------------------------------------------------------------------------------
// Durable-write pipeline stage 2: batcher
// ---------------------------------------------------------------------------------------------

// Coalesces durable session-diagnostic writes into batched flushes so the per-event
// approval/terminal write storm can't saturate CTM's single-writer SQLite (which starved the WAL
// checkpoint and froze the event loop). Pure and dependency-injected so it is unit-testable
// without booting the server:
//   - flush(batch)         persist a coalesced array in ONE transaction
//   - isDegraded()         true while the db-owner worker is saturated → keep buffering in memory
//                          (the live ring buffer still serves the UI) instead of piling onto the
//                          writer
//   - writeSync(s,e,d)     synchronous per-event write for the kill-switch
//   - setTimer/clearTimer  injectable timers (real ones unref in server.js)
//   - timestamp()          enqueue-time UTC string so batching preserves the real per-event
//                          created_at
//
//   - isEvidence(event) true for the evidence events (lib/session-diagnostic-evidence.js):
//                          those rows take the protected `evidencePending` ring instead of `pending`
//   - flushEvidence(batch)   the evidence-lane write, on the urgent db-owner lane. May return a
//                          promise; a REJECTION re-queues the batch (never swallowed)
//   - evidenceCap            evidence-ring capacity (default 64 — the urgent lane's own capacity)
//   - onEvidenceRetained(n,e) called when a failed evidence flush puts `n` rows back for retry
//   - onEvidenceDrop(n)      evidence-ring overflow (defaults to onDrop): how server.js tells an
//                            EVIDENCE overflow from an ordinary-buffer one
//   - laneStats report-only outcome counters (createEvidenceLaneStats); default is
//                            a zeroed stats object, so every existing caller is unchanged
//
// Returns { enqueue, flushNow, flushForExit, pendingCount, evidencePendingCount, stats }.
function createSessionDiagnosticBatcher(opts = {}) {
  const flush = typeof opts.flush === 'function' ? opts.flush : () => {};
  // Evidence rows get their OWN ring that `maxBuffer` overflow never trims, flushed
  // through `flushEvidence` FIRST and regardless of `isDegraded()` — the urgent lane is exempt from
  // the degraded best-effort refusal (db-owner-worker-client.js:793) — and re-queued, not
  // swallowed, when that flush rejects. All four options default to the earlier behaviour, so
  // every existing caller (and the characterization golden) is unchanged.
  const flushEvidence = typeof opts.flushEvidence === 'function' ? opts.flushEvidence : flush;
  const isEvidence = typeof opts.isEvidence === 'function' ? opts.isEvidence : () => false;
  const evidenceCap = opts.evidenceCap;
  const onEvidenceRetained = typeof opts.onEvidenceRetained === 'function' ? opts.onEvidenceRetained : () => {};
  // Report-only counters; the default is a no-op whose snapshot() is zeroed.
  const laneStats = opts.laneStats || S.EVIDENCE_LANE_NOOP_STATS;
  // Optional distinct exit path: the periodic `flush` may be async/off-thread (db-owner worker),
  // but at shutdown the worker may already be draining, so flushForExit prefers a synchronous
  // last-chance write. Defaults to `flush` when not provided.
  const flushExit = typeof opts.flushExit === 'function' ? opts.flushExit : flush;
  const isDegraded = typeof opts.isDegraded === 'function' ? opts.isDegraded : () => false;
  const writeSync = typeof opts.writeSync === 'function' ? opts.writeSync : null;
  const onDrop = typeof opts.onDrop === 'function' ? opts.onDrop : () => {};
  const onEvidenceDrop = typeof opts.onEvidenceDrop === 'function' ? opts.onEvidenceDrop : onDrop;
  const onError = typeof opts.onError === 'function' ? opts.onError : () => {};
  const setTimer = typeof opts.setTimer === 'function' ? opts.setTimer : ((cb, ms) => setTimeout(cb, ms));
  const clearTimer = typeof opts.clearTimer === 'function' ? opts.clearTimer : ((h) => clearTimeout(h));
  const flushMs = Math.max(1, Number(opts.flushMs) || 1500);
  const batchMax = Math.max(1, Number(opts.batchMax) || 500);
  const maxBuffer = Math.max(batchMax, Number(opts.maxBuffer) || 2000);
  const sync = !!opts.sync;
  const timestamp = typeof opts.timestamp === 'function'
    ? opts.timestamp
    : () => new Date().toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');

  let pending = [];
  let timer = null;
  // Protected evidence ring (see createEvidenceRing's doc). Kept OUT of `pending` so
  // `maxBuffer` overflow (ordinary diagnostic churn) can never evict wake/freeze evidence.
  const evidence = S.createEvidenceRing({ cap: evidenceCap, onDrop: (n) => { laneStats.noteDropped(n); onEvidenceDrop(n); } });

  function arm() {
    if (timer) return;
    timer = setTimer(() => { timer = null; flushNow(); }, flushMs);
  }
  function disarm() {
    if (timer) { clearTimer(timer); timer = null; }
  }

  // A rejected evidence flush hands its rows back to the ring for the next window, so a degraded
  // recycling writer costs evidence LATENCY, never the evidence itself (a failure mode).
  function flushEvidencePending() {
    if (!evidence.size()) return;
    const batch = evidence.drain();
    const failed = (error) => {
      laneStats.noteFlushFailed(batch, error);
      laneStats.noteRequeued(batch.length);
      evidence.requeue(batch);
      onEvidenceRetained(batch.length, error);
      arm(); // retry on the next flush window
    };
    try {
      const result = flushEvidence(batch);
      if (result && typeof result.then === 'function') result.then((value) => laneStats.noteFlushed(batch, value), failed);
      else laneStats.noteFlushed(batch, result);
    } catch (error) { failed(error); }
  }

  function enqueue(sessionId, event, details) {
    if (sync) {
      if (writeSync) writeSync(sessionId, event, details);
      return;
    }
    const row = { sessionId, event, details, createdAt: timestamp() };
    if (isEvidence(event)) { laneStats.noteEnqueued(event); evidence.push(row); return; }
    pending.push(row);
    if (pending.length > maxBuffer) {
      // Bound memory during a long degradation: drop oldest durable rows. The
      // live ring buffer is unaffected; only deep durable history is trimmed.
      const overflow = pending.length - maxBuffer;
      pending.splice(0, overflow);
      onDrop(overflow);
    }
    if (pending.length >= batchMax) flushNow();
    else arm();
  }

  function flushNow() {
    disarm();
    flushEvidencePending(); // first, and whatever isDegraded() says — see the note above
    if (!pending.length) return;
    if (isDegraded()) { arm(); return; } // shed load while the writer is saturated
    const batch = pending;
    pending = [];
    try { flush(batch); } catch (e) { onError(e, batch.length); }
  }

  // Best-effort flush for graceful/fatal shutdown: persist while the DB is still
  // open, ignoring the degraded-gate (last chance before close).
  function flushForExit() {
    disarm();
    if (evidence.size()) { // no requeue/arm at exit: this is a last chance, not a retry
      const evidenceBatch = evidence.drain();
      try { flushEvidence(evidenceBatch); } catch (e) { onError(e, evidenceBatch.length); }
    }
    if (!pending.length) return;
    const batch = pending;
    pending = [];
    try { flushExit(batch); } catch (e) { onError(e, batch.length); }
  }

  return {
    enqueue,
    flushNow,
    flushForExit,
    pendingCount: () => pending.length + evidence.size(),
    evidencePendingCount: () => evidence.size(),
    stats: () => laneStats.snapshot(),
  };
}
exports.scrubLogText = scrubLogText;
exports.boundedKv = boundedKv;
exports.createDiagLogChannel = createDiagLogChannel;
exports.createReconnectDiagLogger = createReconnectDiagLogger;
exports.createMainloopDiagLogger = createMainloopDiagLogger;
exports.nonNegSafeInt = nonNegSafeInt;
exports.negativeAllowedSafeInt = negativeAllowedSafeInt;
exports.sanitizeLoafScript = sanitizeLoafScript;
exports.sanitizeLoafBurstEntries = sanitizeLoafBurstEntries;
exports.routeLoafBurstToMainloopDiag = routeLoafBurstToMainloopDiag;
exports.routeKeyboardIncidentToMainloopDiag = routeKeyboardIncidentToMainloopDiag;
exports.createSessionDiagnostics = createSessionDiagnostics;
exports.sanitizeDetails = sanitizeDetails;
exports.createSessionDiagnosticCoalescer = createSessionDiagnosticCoalescer;
exports.createSessionDiagnosticBatcher = createSessionDiagnosticBatcher;

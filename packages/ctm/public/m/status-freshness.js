'use strict';

// The Status list's freshness is a FACT, not a guess: a standup response that was FETCHED
// after the latest return and then APPLIED sets `listFreshAt`. The pill and the stale line read
// the verdict from here, so "Live"/"Verified" can never be shown over tiles that predate the
// return. The return refresh's deadline and its bounded retry ladder are pure functions
// here too, so app.js gets call sites only (the file sits at its size freeze) and the state table
// is unit-testable with injected timers.
//
// Classic script with no DOM access in the pure part: `window.CTMStatusFreshness`, and
// `module.exports` for the node tests (the same UMD shim public/m/session-row.js uses).
(function exposeStatusFreshness(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMStatusFreshness = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createStatusFreshnessModule() {
  // The stale line's own clock — the LOCAL time of `listFreshAt`, "1:20 PM".
  function defaultFormatClock(ms) {
    const d = new Date(Number(ms) || 0);
    return `${d.getHours() % 12 || 12}:${String(d.getMinutes()).padStart(2, '0')} ${d.getHours() < 12 ? 'AM' : 'PM'}`;
  }

  // The return refresh's return-sized read deadline. A healthy return GET finishes in under
  // 1 s and Safari opens a fresh connection after an idle keep-alive, so a 4-10 s bound is
  // safe; `rtoMs` null (no pong yet) is the floor.
  function returnReadTimeoutMs(rtoMs) {
    const rto = Number(rtoMs);
    if (!Number.isFinite(rto) || rto <= 0) return 4000;
    return Math.min(10000, Math.max(4000, Math.round(3 * rto + 1000)));
  }

  // The return retry ladder — the WS backoff, capped at 15 s, so a returned-but-stale page
  // retries within 15 s instead of waiting on the 30/120 s fallback loop. Never below the shared
  // floor (250 ms).
  function returnRetryDelayMs(attempt, random = Math.random) {
    const policy = (typeof window !== 'undefined' && window.CtmReconnectPolicy)
      || (typeof require === 'function' ? require('./reconnect-policy.js') : null);
    const base = policy && typeof policy.wsReconnectDelayMs === 'function'
      ? policy.wsReconnectDelayMs(attempt, 1000, 60000, random)
      : 250;
    return Math.min(base, 15000);
  }

  // The refresh single-flight decision. `inFlight` is null when nothing is running,
  // else `{ isReturn, epoch }`. A RETURN must never join a refresh that started BEFORE its epoch — that
  // pre-return GET carries a 30 s default deadline, so a dead relay path would hold the return for
  // its whole window. 'supersede' means
  // run the return NOW and abort the old reads; a return meeting a return for the SAME epoch still
  // joins, so the ladder cannot stack duplicate reads.
  function refreshJoinVerdict(inFlight, incoming = {}) {
    if (!inFlight) return 'run';
    const isReturn = incoming.returnEpoch !== undefined && incoming.returnEpoch !== null;
    if (isReturn && !(inFlight.isReturn && inFlight.epoch === incoming.returnEpoch)) return 'supersede';
    return incoming.forceFull ? 'run' : 'join';
  }

  function createStatusFreshness({ now = () => Date.now(), staleAfterMs = 45000 } = {}) {
    const clock = typeof now === 'function' ? now : () => Date.now();
    let epoch = 0;              // The return counter (0 = the page has never returned)
    let returnedAt = null;      // The client time of the latest return, before any gate
    let listFreshAt = null;     // The client time a post-return standup was APPLIED
    let inFlightEpoch = 0;      // the epoch whose return refresh is currently in flight
    let failedCode = '';        // the last return refresh's failure code ('' = none)
    let lastTrigger = '';
    let lastPersisted = false;

    // Starts the epoch BEFORE any gate — a gate may skip the fetch, never the epoch.
    function noteReturn(reason, { persisted = false } = {}) {
      epoch += 1;
      returnedAt = clock();
      // The list stops being current the instant the page returns. Freshness is re-earned by the
      // apply that follows THIS epoch — never by comparing timestamps, because a return and an apply
      // can land in the same millisecond and `listFreshAt >= returnedAt` would then call exactly the
      // pre-return tiles as "live".
      listFreshAt = null;
      inFlightEpoch = 0;
      failedCode = '';
      lastTrigger = String(reason || '');
      lastPersisted = !!persisted;
      return epoch;
    }

    function noteRefreshStart(startedEpoch) {
      if (Number(startedEpoch) !== epoch) return;
      inFlightEpoch = epoch;
    }

    // Only a standup fetched AFTER the latest return, and only for the CURRENT epoch, may
    // make the list fresh — an older epoch's late response leaves the verdict `updating`.
    function noteApplied(appliedEpoch) {
      if (Number(appliedEpoch) !== epoch) return;
      listFreshAt = clock();
      if (inFlightEpoch === epoch) inFlightEpoch = 0;
      failedCode = '';
    }

    function noteFailed(failedEpoch, code = '') {
      if (Number(failedEpoch) !== epoch) return;
      failedCode = String(code || 'refresh_failed');
      if (inFlightEpoch === epoch) inFlightEpoch = 0;
      // The failure is never painted — no "Couldn't refresh … · Retry" line, whose
      // "Retry" had no handler (a false affordance). The console is its only trace; the next refresh,
      // or the owner's pull-to-refresh, retries.
      const debug = typeof console !== 'undefined' && typeof console.debug === 'function' ? console.debug : null;
      if (debug) debug('[status-freshness] refresh failed', { epoch: epoch, code: failedCode });
    }

    // The verdict the pill and the stale line render.
    function verdict({ wsReady = false, online = true } = {}) {
      const base = { listFreshAt, returnedAt, epoch, trigger: lastTrigger, persisted: lastPersisted };
      if (online === false) return { kind: 'offline', ...base };
      const appliedSinceReturn = listFreshAt !== null;
      if (appliedSinceReturn) {
        if (wsReady || (clock() - listFreshAt) < staleAfterMs) return { kind: 'live', ...base };
        return { kind: 'stale', ...base };
      }
      if (failedCode) return { kind: 'stale', ...base };
      return { kind: 'updating', ...base };
    }

    // '' while live or stale, otherwise the ONE line under the tiles. A stale list is
    // SILENT now — the old "Couldn't refresh … · Retry" line is gone (its Retry had no handler); the
    // pill still says 'Stale', and a pull or the next refresh retries.
    function staleLine(v, { formatClock = defaultFormatClock } = {}) {
      const kind = v && v.kind;
      if (!kind || kind === 'live' || kind === 'stale') return '';
      const shown = (v.listFreshAt !== null && v.listFreshAt !== undefined)
        ? ` · showing ${formatClock(v.listFreshAt)}`
        : '';
      if (kind === 'offline') return `Offline${shown}`;
      return `Updating…${shown}`;
    }

    return { noteReturn, noteRefreshStart, noteApplied, noteFailed, verdict, staleLine, get epoch() { return epoch; } };
  }

  // --- The client-side return receipt ------------------------------------------------
  // POST /api/phone/return-receipt, body <= 8 KiB, one row per epoch, and the payload carries
  // NO session titles, NO email and NO account names — the allow-list below is the whole
  // shape, so an unknown caller key can never ride along.
  const RECEIPT_MAX_REQUESTS = 16;
  const RECEIPT_MAX_PILL = 8;
  const RECEIPT_MAX_BYTES = 8192;
  const RECEIPT_TRIGGERS = new Set(['visibilitychange', 'pageshow', 'focus', 'online']);
  const RECEIPT_GATES = new Set(['', 'not_ready', 'offline', 'not_foreground', 'edge_blocked']);
  const RECEIPT_PATH_MAX = 200;

  function boundedInt(value, max) {
    // `null`/`undefined`/`''` mean "not measured" and must stay null: `Number(null)` is 0, so a plain
    // coercion would turn "the list never became current" into "it was current at 0 ms".
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return null;
    return Math.min(Math.round(n), max);
  }

  function cleanPath(value) {
    // The path WITHOUT query — a session id in a query string must never reach the door.
    const raw = String(value == null ? '' : value);
    const cut = raw.split('?')[0].split('#')[0];
    return cut.slice(0, RECEIPT_PATH_MAX);
  }

  // The ONE allow-list. Every field is rebuilt here; nothing the caller sent survives
  // verbatim except the bounded scalars named below.
  function sanitizeReturnReceipt(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const epoch = boundedInt(raw.epoch, 1e9);
    if (epoch === null) return null;
    const requests = Array.isArray(raw.requests)
      ? raw.requests.slice(0, RECEIPT_MAX_REQUESTS).map((r) => {
        if (!r || typeof r !== 'object') return null;
        const startMs = boundedInt(r.startMs, 1e12);
        const endMs = boundedInt(r.endMs, 1e12);
        return {
          path: cleanPath(r.path),
          startMs: startMs === null ? 0 : startMs,
          endMs: endMs === null ? 0 : endMs,
          status: r.status === null || r.status === undefined || !Number.isFinite(Number(r.status)) ? null : Math.round(Number(r.status)),
          error: typeof r.error === 'string' ? r.error.slice(0, 120) : null,
        };
      }).filter(Boolean)
      : [];
    const pillTimeline = Array.isArray(raw.pillTimeline)
      ? raw.pillTimeline.slice(0, RECEIPT_MAX_PILL).map((p) => {
        if (!p || typeof p !== 'object') return null;
        const t = boundedInt(p.t, 1e12);
        return { t: t === null ? 0 : t, text: String(p.text == null ? '' : p.text).slice(0, 40) };
      }).filter(Boolean)
      : [];
    const gatedBy = RECEIPT_GATES.has(raw.gatedBy) ? raw.gatedBy : '';
    const appliedMs = boundedInt(raw.appliedMs, 1e12);
    const timeToCurrentMs = boundedInt(raw.timeToCurrentMs, 1e12);
    return {
      v: 1,
      epoch,
      trigger: RECEIPT_TRIGGERS.has(raw.trigger) ? raw.trigger : 'focus',
      persisted: raw.persisted === true,
      hiddenMs: boundedInt(raw.hiddenMs, 1e12) || 0,
      gatedBy,
      requests,
      appliedMs,
      timeToCurrentMs,
      pillTimeline,
      sessionsCount: boundedInt(raw.sessionsCount, 1e6) || 0,
    };
  }

  // A human-readable byte cap, used by the client before it posts (the door enforces it too).
  function receiptByteLength(receipt) {
    try { return Buffer.byteLength(JSON.stringify(receipt), 'utf8'); } catch { return 0; }
  }

  // The client sender (sent with a plain fetch after apply or after 30 s, once per epoch).
  // All I/O is injected, so the once-per-epoch rule and the timing are unit-testable.
  function createReturnReceipt({ post, now = () => Date.now(), sendAfterMs = 30000, setTimeout: setTimer = globalThis.setTimeout, clearTimeout: clearTimer = globalThis.clearTimeout } = {}) {
    const clock = typeof now === 'function' ? now : () => Date.now();
    const timers = new Set();
    let sentEpoch = 0;
    let current = null;

    function clearTimers() {
      for (const t of timers) { try { clearTimer(t); } catch { /* expected: a fired timer is already gone */ } }
      timers.clear();
    }

    function begin(epoch, trigger, { persisted = false, hiddenMs = 0 } = {}) {
      clearTimers();
      current = { v: 1, epoch, trigger, persisted: !!persisted, hiddenMs: Math.max(0, Number(hiddenMs) || 0), gatedBy: '', startedAt: clock(), requests: [], pillTimeline: [], appliedMs: null, timeToCurrentMs: null, sessionsCount: 0 };
      const timer = setTimer(() => { flush(); }, Math.max(0, Number(sendAfterMs) || 0));
      timers.add(timer);
      return current;
    }

    function noteGate(gatedBy) {
      if (current) current.gatedBy = gatedBy;
    }

    function noteRequest(entry = {}) {
      if (!current) return;
      if (current.requests.length >= RECEIPT_MAX_REQUESTS) current.requests.shift();
      current.requests.push(entry);
    }

    function notePill(text) {
      if (!current) return;
      if (current.pillTimeline.length >= RECEIPT_MAX_PILL) current.pillTimeline.shift();
      current.pillTimeline.push({ t: clock() - current.startedAt, text: String(text == null ? '' : text).slice(0, 40) });
    }

    function noteApplied(sessionsCount = 0) {
      if (!current) return;
      current.appliedMs = clock() - current.startedAt;
      current.timeToCurrentMs = current.appliedMs;
      current.sessionsCount = Math.max(0, Number(sessionsCount) || 0);
      flush();
    }

    // Once per epoch, and only for a receipt that was actually begun (never for the boot render).
    function flush() {
      if (!current || current.epoch === sentEpoch) return null;
      const payload = sanitizeReturnReceipt(current);
      sentEpoch = current.epoch;
      clearTimers();
      if (!payload || typeof post !== 'function') return null;
      try { return post(payload); } catch { return null; /* expected: the receipt is best-effort telemetry */ }
    }

    // A phone that is not being looked at issues ZERO requests. The pending epoch is
    // DROPPED, not deferred — the next visible transition begins a fresh epoch with its own
    // receipt — so the 30 s sender can never post /api/phone/return-receipt (and its identity
    // verify-before) inside a hidden window.
    function cancel() { clearTimers(); current = null; }

    return { begin, noteGate, noteRequest, notePill, noteApplied, flush, cancel, get sentEpoch() { return sentEpoch; } };
  }

  return {
    createStatusFreshness,
    refreshJoinVerdict,
    returnReadTimeoutMs,
    returnRetryDelayMs,
    sanitizeReturnReceipt,
    receiptByteLength,
    createReturnReceipt,
    RECEIPT_MAX_BYTES,
    RECEIPT_MAX_REQUESTS,
    RECEIPT_MAX_PILL,
  };
});

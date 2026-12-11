'use strict';

const os = require('node:os');
// The pending-request registry the
// route opens and this handler resolves. Defaulted to the process singleton so the two halves meet
// without a wiring change to the server init that builds this handler (a caller may still inject
// its own instance via deps.screenProbeRequests).
const screenProbeRequestsDefault = require('./screen-probe-requests').singleton;

// The throttle below used to dedupe purely by `event`, regardless of
// which client sent it — two viewers on the same session probing within 1s
// of each other would see one silently dropped. For terminal-authority this
// is a wedge-remediation hazard: if the dropped probe was the wedged
// client's and the survivor was healthy, the duration ladder only ever
// sees healthy reports, and a healthy report ends the remediation run (see
// lib/wedge-consecutive-tracker.js true-recovery rule). The wedged viewer
// could be starved indefinitely by a healthy sibling.
//
// Fix: key the throttle by `${event} ${clientId}` so each client gets its
// own 1000ms window per event — the original per-client chattiness guard is
// unchanged, but siblings no longer swallow each other's probes.
//
// Anonymous sockets (no ws.clientId) do NOT collapse into one shared key —
// each such socket gets a stable per-connection id (`anon-N`) for the
// lifetime of the process, tracked in a WeakMap keyed by the ws object, so
// concurrent anonymous viewers are still isolated from each other.
const _anonClientIds = new WeakMap();
let _anonClientCounter = 0;
function resolveDiagClientId(ws) {
  if (ws && typeof ws.clientId === 'string' && ws.clientId) return ws.clientId;
  if (ws && typeof ws === 'object') {
    let id = _anonClientIds.get(ws);
    if (!id) {
      id = `anon-${++_anonClientCounter}`;
      _anonClientIds.set(ws, id);
    }
    return id;
  }
  // No socket object at all (e.g. test harness calling with a falsy ws) —
  // shared bucket; documented rather than silently mixed with real clients.
  return 'anon-shared';
}

// The map is per-session and keyed per (event, client) now, so its natural
// size is bounded by (distinct event names in the last 1s window) x
// (distinct concurrent clients probing that session) rather than just event
// count. 512 comfortably covers the ~64 distinct client-diag event names x
// up to ~8 concurrent viewers per session that this server actually expects,
// while still capping memory if a client rotates clientId to evade this.
const MAX_DIAG_THROTTLE_KEYS = 512;

// A box-owned
// "mirror" session has no entry in the hub's local `sessions` Map, so `getSession(id)` is null for
// it and every client-diag frame from a hub viewer on that session was dropped before recording —
// even though the hub is the observer that owns the browser and telemetry.db. Mirror ids now get a
// per-id holder object (throttle state only — nothing but the terminal-authority branch reads local
// session fields, and mirrors skip that branch) from this bounded map. FIFO eviction keeps a long-
// lived hub process from pinning one holder per mirror it has ever seen.
const MAX_MIRROR_DIAG_HOLDERS = 256;

// Cap on the generic (unlisted-event) detail passthrough below. 32 rather than 24 because the
// history-seam-crossing beacon carries up to 27 non-null keys (joinDup/joinBlk included), and a
// 24-key cut silently dropped its trailing distPx/exitBy/provider fields.
const MAX_GENERIC_DETAIL_KEYS = 32;

// The screen-truth rows (`screen-probe` reply, `typed-not-visible`) carry the probe plus the
// drawn/pixel comparison fields (~40 keys), so their passthrough keeps its own, higher cap.
const SCREEN_TRUTH_DETAIL_KEYS = 48;

// The detail-key cap for one client-diag event: the two screen-truth events keep every field, the rest 32.
function detailKeyCapFor(event) {
  return (event === 'screen-probe' || event === 'typed-not-visible')
    ? SCREEN_TRUTH_DETAIL_KEYS
    : MAX_GENERIC_DETAIL_KEYS;
}

// The host context AT RECEIPT of a client stall row, so a client-side frame width can be
// read against what the machine was doing at that moment (a 35s frame during a load-40 host is not
// the same evidence as the same frame on an idle one) without correlating a second log line. The
// row's own client clock cannot be trusted, so `receivedAt` is the server's. Best effort: a platform
// that refuses any of these calls records `host: null` rather than dropping the diagnostic.
function clientDiagHostSnapshot() {
  try {
    const cpus = os.cpus();
    return {
      loadPerCore: Math.round((Number(os.loadavg()[0]) / (cpus.length || 1)) * 100) / 100,
      freeMemPct: Math.round((os.freemem() / os.totalmem()) * 1000) / 10,
      serverRssMB: Math.round(process.memoryUsage().rss / 1048576),
      receivedAt: Date.now(),
    };
  } catch { /* expected: host sampling is advisory; its failure must not drop the client row */ return null; }
}

// The bounded sanitizer for the `ws-dispatch-rollup` beacon (lifted out of
// handleClientDiag so that function keeps its size budget; behaviour unchanged).
  // The per-wire-type rollup
  // (public/js/client-ws-dispatch-rollup.js) existed only to say WHICH message type spent the
  // 100-112 ms onmessage frames, and the generic sanitizer below kept only the four scalars --
  // `top` (array of objects) and `perFrame` were dropped on the floor at the hub (84 rows,
  // Unanswerable). Dedicated, bounded (no new dep), modelled on the loaf-burst
  // branch: numbers are kept only when finite and >= 0 (anything else, strings included, -> 0),
  // at most 24 `top` rows (a row must name a string `type`, cut to 40 chars), and `perFrame` in
  // whichever shape the client module emits (array of <= 16 numbers, or <= 16 numeric keys <= 16
  // chars). Malformed input is bounded, never thrown.
function sanitizeWsDispatchRollup(details) {
  const d = details && typeof details === 'object' && !Array.isArray(details) ? details : {};
  const nonNegNum = (value) => (Number.isFinite(value) && value >= 0 ? value : 0);
  const top = [];
  if (Array.isArray(d.top)) {
    for (const row of d.top) {
      if (top.length >= 24) break;
      if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.type !== 'string') continue;
      top.push({
        type: row.type.slice(0, 40),
        n: nonNegNum(row.n),
        ms: nonNegNum(row.ms),
        max: nonNegNum(row.max),
        over16: nonNegNum(row.over16),
        bytes: nonNegNum(row.bytes),
        // The `order` share of a sessions-delta row's bytes (absent elsewhere).
        ...(row.orderBytes !== undefined ? { orderBytes: nonNegNum(row.orderBytes) } : {}),
      });
    }
  }
  let perFrame = {};
  if (Array.isArray(d.perFrame)) {
    perFrame = d.perFrame.slice(0, 16).map((value) => nonNegNum(value));
  } else if (d.perFrame && typeof d.perFrame === 'object') {
    for (const [rawKey, value] of Object.entries(d.perFrame)) {
      if (Object.keys(perFrame).length >= 16) break;
      perFrame[String(rawKey).slice(0, 16)] = nonNegNum(value);
    }
  }
  return {
    windowMs: nonNegNum(d.windowMs),
    msgs: nonNegNum(d.msgs),
    totalMs: nonNegNum(d.totalMs),
    maxPerFrame: nonNegNum(d.maxPerFrame),
    perFrame,
    top,
  };
}


// The per-session diagnostic
// throttle key carries `details.reason` when it is a bounded token, so two DIFFERENT reasons inside
// one second are two rows while the same reason is still throttled. Without this a second baseline
// reset in the same second (a snapshot-restore, hidden behind the
// socket-generation row) is invisible. The token is a fixed vocabulary, so the key space
// stays bounded; an absent or malformed reason returns '' and the key is exactly today's
// (event + client + session id). General on purpose: every event's reason is treated the same way.
function _diagThrottleReasonToken(details) {
  const reason = details && typeof details === 'object' ? details.reason : undefined;
  return typeof reason === 'string' && /^[a-z0-9:-]{1,48}$/.test(reason) ? reason : '';
}

// The generic (unlisted-event) detail passthrough: flat scalars only, at most `maxKeys` keys (the
// screen-truth events pass a higher cap — see SCREEN_TRUTH_DETAIL_KEYS), strings cut. Lifted out of
// handleClientDiag so the `screen-probe` branch can hand the route the SAME sanitized row
// it records — behaviour is otherwise unchanged.
function sanitizeGenericDetails(details, maxKeys = MAX_GENERIC_DETAIL_KEYS) {
  const out = {};
  if (!details || typeof details !== 'object' || Array.isArray(details)) return out;
  for (const [rawKey, value] of Object.entries(details)) {
    if (Object.keys(out).length >= maxKeys) break;
    const key = String(rawKey).slice(0, 32);
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
    else if (typeof value === 'boolean') out[key] = value;
    else if (typeof value === 'string') out[key] = value.slice(0, 120);
    else if (Array.isArray(value)) {
      const values = value.slice(0, 4);
      if (values.every((item) => typeof item === 'string')) {
        out[key] = values.map((item) => item.slice(0, 40)).join(',');
      }
    }
  }
  return out;
}

function createClientDiagHandler(deps = {}) {
  const getSession = deps.getSession || (() => null);
  const screenProbeRequests = deps.screenProbeRequests || screenProbeRequestsDefault;
  // (id) => truthy for a box-owned mirror session id, else null. Default keeps every
  // existing caller byte-identical (a mirror id stays dropped).
  const getMirrorSession = typeof deps.getMirrorSession === 'function' ? deps.getMirrorSession : () => null;
  const isSubscribed = typeof deps.isSubscribed === 'function' ? deps.isSubscribed : () => false;
  const recordDiagnostic = deps.recordDiagnostic || (() => {});
  const recordAuthority = deps.recordAuthority || (() => {});
  const routeLoafBurst = deps.routeLoafBurst || (() => null);
  // The wake-first-tick row reuses the same route → record shape as
  // loaf-burst — the injected router bounds/sanitizes and returns null to drop a malformed row.
  const routeWakeFirstTick = deps.routeWakeFirstTick || (() => null);
  const now = deps.now || (() => Date.now());
  // Page-scoped events (a socket close, and the `net-path` telemetry beacon — sent under id 'global' when no tab is
  // active) may use the bounded global pseudo-session. Terminal/render recovery events must name a
  // real session.
  const GLOBAL_DIAG_EVENTS = new Set(['client-ws-close-observed', 'net-path']);
  let globalDiagSession = null;
  // A create-ready frame names a PENDING CREATE id, which is not
  // necessarily a session this machine knows — outcome 'failed'/'expired' never became one, and
  // on the hub a successfully created session is owned by the box, so getSession(msg.id) is
  // empty here. It is therefore answered BEFORE the session gate (the client-ws-close-observed
  // escape is the same idea) and needs its own bounded 1 s window, since the per-session
  // throttle map below is unreachable for a session-less id.
  const createReadyAtByKey = new Map();
  // Same idea for
  // the screenshot capture → overlay path. The frame names a capture, not a session (the capture id
  // is an image id, and on the hub the session it was taken in belongs to a box), so it is answered
  // before the session gate with its own bounded 1 s window per (client, id).
  const screenshotRouteAtByKey = new Map();
  // Per-mirror-id throttle holders, newest-last (Map insertion order), FIFO-evicted at
  // MAX_MIRROR_DIAG_HOLDERS. Scoped per handler instance so one hub process's churn cannot affect
  // another's (and so a test harness gets a fresh map).
  const mirrorDiagHolders = new Map();

  function handleClientDiag(ws, msg) {
    if (!msg || !msg.id) return;
    const event = String(msg.event || '');
    if (event === 'create-ready') {
      const at = now();
      const throttleKey = `${event} ${resolveDiagClientId(ws)} ${msg.id}`;
      const lastEventAt = Number(createReadyAtByKey.get(throttleKey)) || 0;
      if (lastEventAt && at - lastEventAt < 1000) return;
      createReadyAtByKey.delete(throttleKey);
      createReadyAtByKey.set(throttleKey, at);
      while (createReadyAtByKey.size > MAX_DIAG_THROTTLE_KEYS) {
        createReadyAtByKey.delete(createReadyAtByKey.keys().next().value);
      }
      // Display only: the numbers come from the client's own clock, so they are coerced
      // (non-finite → -1) and the strings cut before they reach the log.
      const d = msg.details && typeof msg.details === 'object' ? msg.details : {};
      const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : -1);
      const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
      // A create that FOLLOWED a
      // worktree job also carries the three worktree numbers (PendingCreate.noteWorktree -> begin).
      // Same coercion as the two above: display only, -1 when the create followed no job.
      console.log(
        `[create-client] id=${text(msg.id, 160)} machine=${text(d.machine, 160)} outcome=${text(d.outcome, 40)} ` +
        `clickToAcceptedMs=${num(d.clickToAcceptedMs)} clickToSettledMs=${num(d.clickToSettledMs)} ` +
        `worktreeMs=${num(d.worktreeMs)} worktreeJobMs=${num(d.worktreeJobMs)} worktreeToSendMs=${num(d.worktreeToSendMs)}`
      );
      return;
    }
    if (event === 'screenshot-route') {
      const at = now();
      const throttleKey = `${event} ${resolveDiagClientId(ws)} ${msg.id}`;
      const lastEventAt = Number(screenshotRouteAtByKey.get(throttleKey)) || 0;
      if (lastEventAt && at - lastEventAt < 1000) return;
      screenshotRouteAtByKey.delete(throttleKey);
      screenshotRouteAtByKey.set(throttleKey, at);
      while (screenshotRouteAtByKey.size > MAX_DIAG_THROTTLE_KEYS) {
        screenshotRouteAtByKey.delete(screenshotRouteAtByKey.keys().next().value);
      }
      // Display only, like create-ready: the numbers come from the client's own clock, so they are
      // coerced (non-finite → -1) and the strings cut before they reach the log.
      const d = msg.details && typeof msg.details === 'object' ? msg.details : {};
      const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : -1);
      const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
      console.log(
        `[screenshot-client] outcome=${text(d.outcome,24)} ms=${num(d.ms)} focused=${d.focused===true?1:0} ` +
        `visibility=${text(d.visibility,12)} key=${text(d.key,16)}`
      );
      return;
    }
    // A `screen-probe` reply resolves the live request the route opened. Resolved
    // BEFORE the session gate because the probed session may be a box-owned MIRROR here (getSession
    // is null for it) — and with the same sanitized details the generic path below will record, so
    // the route's reply and the recorded `client-screen-probe` row never diverge.
    if (event === 'screen-probe') {
      screenProbeRequests.resolveReply(ws, msg, sanitizeGenericDetails(msg.details, detailKeyCapFor(event)));
    }
    let session = getSession(msg.id);
    // A mirror session skips only terminal-authority (recordAuthority reads LOCAL session
    // fields and drives local wedge remediation); every other branch records as normal.
    let isMirror = false;
    if (!session) {
      if (msg.id === 'global' && GLOBAL_DIAG_EVENTS.has(event)) {
        session = globalDiagSession || (globalDiagSession = {});
      } else if (getMirrorSession(msg.id)) {
        isMirror = true;
        session = mirrorDiagHolders.get(msg.id);
        if (!session) {
          session = {};
          mirrorDiagHolders.set(msg.id, session);
          while (mirrorDiagHolders.size > MAX_MIRROR_DIAG_HOLDERS) {
            mirrorDiagHolders.delete(mirrorDiagHolders.keys().next().value);
          }
        }
      } else {
        return;
      }
    }
    if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(event)) return;
    const at = now();
    if (!(session._clientDiagAtByEvent instanceof Map)) session._clientDiagAtByEvent = new Map();
    // MERGE of two independent throttle-key fixes, both of which are needed:
    //   * main's per-CLIENT key stops one client's rapid rows from throttling another client's.
    //   * the per-SESSION key keeps the bounded global socket-close bucket distinct from real
    //     session diagnostics.
    // Keying on all three dimensions satisfies both; the bound stays main's MAX_DIAG_THROTTLE_KEYS.
    const clientId = resolveDiagClientId(ws);
    const reasonTok = _diagThrottleReasonToken(msg.details);
    const throttleKey = `${event} ${clientId} ${msg.id}${reasonTok ? ' ' + reasonTok : ''}`;
    const lastEventAt = Number(session._clientDiagAtByEvent.get(throttleKey)) || 0;
    if (lastEventAt && at - lastEventAt < 1000) return;
    session._clientDiagAtByEvent.delete(throttleKey);
    session._clientDiagAtByEvent.set(throttleKey, at);
    while (session._clientDiagAtByEvent.size > MAX_DIAG_THROTTLE_KEYS) {
      session._clientDiagAtByEvent.delete(session._clientDiagAtByEvent.keys().next().value);
    }
    if (event === 'terminal-authority') {
      if (isMirror) return;
      if (msg.details && typeof msg.details === 'object') {
        recordAuthority(ws, session, msg.id, msg.details);
      }
      return;
    }
    if (event === 'apply-span') {
      const rawSource = msg.details && typeof msg.details.source === 'string' ? msg.details.source : '';
      const source = rawSource.slice(0, 40);
      const rawMs = msg.details ? msg.details.ms : undefined;
      const rawBytes = msg.details ? msg.details.bytes : undefined;
      if (!source || !Number.isSafeInteger(rawMs) || rawMs < 0
          || !Number.isSafeInteger(rawBytes) || rawBytes < 0) return;
      recordDiagnostic(msg.id, `client-${event}`, {
        source, ms: Math.min(600000, rawMs), bytes: rawBytes,
      });
      return;
    }
    if (event === 'fit-baseline-adopted') {
      // Persisted bare (not `client-${event}`) -- db.js's protected retention lane
      // already names this event without the prefix, so it must be recorded that way to
      // actually be protected.
      const d = msg.details && typeof msg.details === 'object' ? msg.details : {};
      const nonNegInt = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);
      recordDiagnostic(msg.id, event, {
        fromCols: nonNegInt(d.fromCols),
        toCols: nonNegInt(d.toCols),
        widthPx: nonNegInt(d.widthPx),
        reason: typeof d.reason === 'string' ? d.reason.slice(0, 40) : '',
        // The two
        // layout facts that make an adoption explainable -- browser viewport width and whether
        // split view was on. Whitelisted here or the beacon's producer fields would be dropped.
        viewportWidthPx: nonNegInt(d.viewportWidthPx),
        split: d.split === true,
      });
      return;
    }
    if (event === 'loaf-burst') {
      const rawEntries = msg.details && msg.details.entries;
      const routed = routeLoafBurst(rawEntries);
      if (!routed) return;
      recordDiagnostic(msg.id, `client-${event}`, {
        entries: routed.entries,
        count: routed.entries.length,
        maxDurMs: routed.top.dur,
        host: clientDiagHostSnapshot(),
      });
      return;
    }
    if (event === 'ws-dispatch-rollup') { // per-type table kept (sanitizeWsDispatchRollup)
      recordDiagnostic(msg.id, `client-${event}`, sanitizeWsDispatchRollup(msg.details));
      return;
    }
    if (event === 'wake-first-tick') {
      // The server's own arrival stamp for the wake beacon, so the row carries a
      // server clock beside the client's timeline (the client clock cannot be trusted).
      const routed = routeWakeFirstTick(msg.details, { receivedAt: Date.now() });
      if (!routed) return;
      recordDiagnostic(msg.id, 'client-wake-first-tick', routed);
      return;
    }
    if (event === 'switch-episode-summary') {
      const d = msg.details && typeof msg.details === 'object' ? msg.details : {};
      const switchId = typeof d.switchId === 'string' ? d.switchId.slice(0, 40) : '';
      if (!switchId) return;
      const nonNegInt = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);
      const plans = Array.isArray(d.plans) ? d.plans.slice(0, 16).map((plan) => ({
        mode: typeof plan?.mode === 'string' ? plan.mode.slice(0, 40) : 'unknown',
        reason: typeof plan?.reason === 'string' ? plan.reason.slice(0, 80) : '',
      })) : [];
      const repaints = {};
      if (d.repaints && typeof d.repaints === 'object' && !Array.isArray(d.repaints)) {
        for (const [key, value] of Object.entries(d.repaints)) {
          if (Object.keys(repaints).length >= 16) break;
          repaints[String(key).slice(0, 80)] = nonNegInt(value);
        }
      }
      recordDiagnostic(msg.id, `client-${event}`, {
        switchId,
        epochs: nonNegInt(d.epochs),
        plans,
        seedBytes: nonNegInt(d.seedBytes),
        keyframeBytes: nonNegInt(d.keyframeBytes),
        discardedBytes: nonNegInt(d.discardedBytes),
        repaints,
        ttpMs: Number.isFinite(d.ttpMs) && d.ttpMs >= 0 ? d.ttpMs : null,
        hotPath: d.hotPath === true,
        // Hidden time inside the ttp window; why the evicted rehydrate did or did not paint.
        ...(nonNegInt(d.hiddenMs) > 0 ? { hiddenMs: d.hiddenMs } : {}), ...(typeof d.l0Why === 'string' && d.l0Why ? { l0Why: d.l0Why.slice(0, 40) } : {}),
      });
      return;
    }
    recordDiagnostic(msg.id, `client-${event}`, sanitizeGenericDetails(msg.details, detailKeyCapFor(event)));
  }

  // Test-only probe for the mirror holder bound. Production callers never read it.
  handleClientDiag._mirrorHolderCount = () => mirrorDiagHolders.size;
  // Test-only probe for the screenshot-route throttle bound (same rationale).
  handleClientDiag._screenshotThrottleCount = () => screenshotRouteAtByKey.size;
  return handleClientDiag;
}

module.exports = { createClientDiagHandler };

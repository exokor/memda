// The confirm loop for a
// sent Conv prompt. A sent prompt is confirmed from the OWNING machine's durable submission
// row, never from a relay ack frame: after a
// browser-side CTM restart the relay's in-memory reply route is gone, so the frame
// never arrives and the row sat in `unconfirmed` forever.
//
// This module drives the prompt outbox ONLY through its public API (list/retry/dismiss/
// append/onChange) — it never edits prompt-outbox.js. Its per-row state lives in its own
// localStorage key (ctm.promptConfirm.<sessionId>), so it survives a page reload and a CTM
// restart, and a NEW controller on the same storage can never grant a second automatic
// resend.
//
// Classic script (like public/js/prompt-outbox.js):
//   node:    module.exports = factory()
//   browser: window.CTMPromptOutboxConfirmFactory = factory()
(function(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CTMPromptOutboxConfirmFactory = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function() {
  'use strict';

  // The four "reached the session" statuses. Kept in parity with the server's own list
  // by tests/prompt-outbox-confirm.test.js — if the server adds a status the test
  // fails rather than the card sticking.
  var DELIVERED_STATUSES = ['accepted_by_terminal', 'durable_user_message_seen', 'response_started', 'queued_by_agent'];
  // The four PUBLIC push signals the server projects for those statuses
  // (lib/prompt-submission-contract.js:14-17). A NON-Memda (terminal/ptty) session settles on any of
  // them; a Memda session settles only on `durable_row`. Kept in parity with the
  // server's own map by tests/prompt-outbox-confirm.test.js — a new server signal fails the test
  // instead of sticking the card.
  var SETTLE_SIGNALS = ['durable_row', 'marker', 'agent_queue', 'busy_status'];
  // Every confirm read has a deadline, above the server's own forward ceiling (30 000 ms —
  // lib/remote-machine-proxy.js FORWARD_BUDGET.ceilingMs), so the read never aborts a forward the
  // server would still answer and a hung fetch can never wedge the loop.
  var CONFIRM_FETCH_TIMEOUT_MS = 35000;
  var OWNER_FAILED_STATUSES = ['blocked', 'failed'];
  // The only `unconfirmed` reasons this loop owns. A `private_continuity_changed` row is a
  // read-time projection and is never touched.
  var CONFIRMABLE_REASONS = ['ack_deadline', 'retry_window_expired', 'delivery_unconfirmed'];
  var DEFAULTS = {
    baseMs: 2000, capMs: 30000, jitter: 0.3, absentGraceMs: 15000, maxAutoResends: 1,
    needsAttentionFinalMs: 600000, sinceSlackMs: 120000, leaseMs: 4000,
    keyPrefix: 'ctm.promptConfirm.',
  };
  var NEEDS_ATTENTION_FINAL_MS = 600000;
  var LEASE_PREFIX = 'ctm.promptConfirmLease.';
  var LOCK_PREFIX = 'ctm-prompt-confirm:';
  var pageId = Math.random().toString(36).slice(2) + Date.now().toString(36);

  function win() {
    return typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null);
  }

  function numberOr(value, fallback) {
    var num = Number(value);
    return Number.isFinite(num) ? num : fallback;
  }

  function clamp01(value) {
    return Math.max(0, Math.min(1, value));
  }

  function defaultLocks() {
    var w = win();
    var locks = w && w.navigator && w.navigator.locks;
    return locks && typeof locks.request === 'function' ? locks : null;
  }

  // One confirm read with a deadline. The timers are injectable so the loop's own clock drives
  // them (a test never waits 35 s of wall time). On abort the read resolves the same cannot_check shape
  // the loop already handles ({ status:0, payload:null, error:'timeout' }) instead of rejecting.
  function defaultFetchJson(url, options) {
    options = options || {};
    var timeoutMs = Math.max(0, numberOr(options.timeoutMs, CONFIRM_FETCH_TIMEOUT_MS));
    var w = win();
    var fetchFn = typeof options.fetch === 'function' ? options.fetch
      : (w && typeof w.fetch === 'function' ? w.fetch : null);
    if (!fetchFn) return Promise.reject(new Error('fetch_unavailable'));
    var setT = typeof options.setTimer === 'function' ? options.setTimer : setTimeout;
    var clearT = typeof options.clearTimer === 'function' ? options.clearTimer : clearTimeout;
    var Ac = typeof options.AbortController === 'function' ? options.AbortController
      : (w && typeof w.AbortController === 'function' ? w.AbortController : null);
    var controller = Ac ? new Ac() : null;
    var timer = null;
    var timedOut = false;
    var readResponse = function(response) {
      return response.json().then(
        function(payload) { return { status: response.status, payload: payload }; },
        function() { return { status: response.status, payload: null }; }
      );
    };
    var request = fetchFn(url, Object.assign({ credentials: 'same-origin' }, controller ? { signal: controller.signal } : {}));
    var deadline = new Promise(function(resolve) {
      timer = setT(function() {
        timedOut = true;
        if (controller) { try { controller.abort(); } catch (_) { /* expected: abort on a settled fetch */ } }
        resolve({ status: 0, payload: null, error: 'timeout' });
      }, timeoutMs);
    });
    var branch = Promise.resolve(request).then(
      function(response) { if (timer !== null) clearT(timer); return readResponse(response); },
      function(error) {
        if (timer !== null) clearT(timer);
        return { status: 0, payload: null, error: String((error && error.message) || error || 'network') };
      }
    );
    return Promise.race([branch, deadline]).then(function(answer) {
      // A timeout wins the race; the request branch, if it later settles, resolves to nothing (its
      // result is already accounted for) and never rejects, so there is no unhandled rejection.
      return timedOut ? { status: 0, payload: null, error: 'timeout' } : answer;
    });
  }

  function defaultDrain(sessionId) {
    var w = win();
    var drainModule = w && w.CTMPromptOutboxDrain;
    if (drainModule && typeof drainModule.drainSession === 'function') return drainModule.drainSession(sessionId);
    return undefined;
  }

  function defaultCreateId() {
    try {
      if (typeof crypto !== 'undefined' && crypto.randomUUID) return 'umsg-' + crypto.randomUUID();
    } catch (_) { /* expected: no crypto.randomUUID — fall through to the time-based id */ }
    return 'umsg-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
  }

  function defaultStorage() {
    var w = win();
    // expected: a host without localStorage simply keeps no confirm state (the check still runs).
    try { return w && w.localStorage ? w.localStorage : null; } catch (_) { return null; }
  }

  // Pure. row = outbox row; answer = { status:number, payload:object|null, error?:string }.
  // Returns { kind, code, machineName }. thresholds (optional) overrides needsAttentionFinalMs.
  function classifyAnswer(row, answer, nowMs, thresholds) {
    answer = answer || {};
    var payload = answer.payload || null;
    var machineName = payload && payload.machineName ? String(payload.machineName) : '';
    var status = Number(answer.status);
    if (answer.error || status !== 200 || !payload || payload.ok !== true) {
      return {
        kind: 'cannot_check',
        code: payload && payload.code ? String(payload.code) : 'network',
        machineName: machineName,
      };
    }
    var submissions = Array.isArray(payload.submissions) ? payload.submissions : [];
    var clientMessageId = String((row && row.clientMessageId) || '');
    var found = null;
    for (var i = 0; i < submissions.length; i += 1) {
      if (String((submissions[i] || {}).message_id || '') === clientMessageId) { found = submissions[i]; break; }
    }
    if (!found) return { kind: 'absent', code: 'absent', machineName: machineName };
    var rowStatus = String(found.status || '');
    if (DELIVERED_STATUSES.indexOf(rowStatus) >= 0) return { kind: 'delivered', code: rowStatus, machineName: machineName };
    if (OWNER_FAILED_STATUSES.indexOf(rowStatus) >= 0) return { kind: 'owner_failed', code: rowStatus, machineName: machineName };
    if (rowStatus === 'needs_attention') {
      var finalMs = numberOr(thresholds && thresholds.needsAttentionFinalMs, NEEDS_ATTENTION_FINAL_MS);
      var createdAt = Number((row && row.createdAt) || 0);
      if (Number(nowMs) - createdAt >= finalMs) return { kind: 'owner_failed', code: rowStatus, machineName: machineName };
      return { kind: 'delivering', code: rowStatus, machineName: machineName };
    }
    return { kind: 'delivering', code: rowStatus || 'unknown', machineName: machineName };
  }

  // Pure. True iff the owner has reported this prompt reached the session: either a public push frame
  // (`status:'sent'` with one of the four signals) or a raw remote-submission-status value (one of
  // DELIVERED_STATUSES). Exported so index.html's status handler and the WS frame adapter share ONE
  // classifier; a new signal or status fails the parity test rather than sticking the card.
  function isDeliveredEvidence(evidence) {
    evidence = evidence || {};
    var status = String(evidence.status || '');
    if (status === 'sent' && SETTLE_SIGNALS.indexOf(String(evidence.signal || '')) >= 0) return true;
    return DELIVERED_STATUSES.indexOf(status) >= 0;
  }

  // A Memda session keeps its stricter rule (settles only on durable_row); the settle on the weaker
  // signals is for a terminal session, where no durable client-id row ever appears. The same
  // classifier public/js/prompt-outbox-drain.js `isMemdaSession` consults; injectable for tests
  // through `options.isMemdaSession`.
  function defaultIsMemdaSession(sessionId) {
    var w = win();
    var classifyType = w && w._promptSubmissionSessionType;
    if (typeof classifyType === 'function') {
      // expected: a session the classifier cannot read is settled generically (the Memda leg is opt-in)
      try { return classifyType(sessionId) === 'memda'; } catch (_) { return false; }
    }
    return false;
  }

  function freshState() {
    return { status: '', code: '', machineName: '', checks: 0, absentStreak: 0, autoResends: 0, lastCheckAt: 0, nextCheckAt: 0 };
  }

  function isConfirmable(row) {
    return !!row && row.state === 'unconfirmed' && CONFIRMABLE_REASONS.indexOf(String(row.stateReason || '')) >= 0;
  }

  function createPromptOutboxConfirm(options) {
    options = options || {};
    var outbox = options.outbox;
    if (!outbox || typeof outbox.list !== 'function' || typeof outbox.retry !== 'function'
      || typeof outbox.dismiss !== 'function' || typeof outbox.append !== 'function') {
      throw new TypeError('createPromptOutboxConfirm: an outbox with list/retry/dismiss/append is required');
    }
    var storage = options.storage || defaultStorage();
    var now = typeof options.now === 'function' ? options.now : Date.now;
    var random = typeof options.random === 'function' ? options.random : Math.random;
    var setTimer = options.setTimer || setTimeout;
    var clearTimer = options.clearTimer || clearTimeout;
    var baseMs = Math.max(1, numberOr(options.baseMs, DEFAULTS.baseMs));
    var capMs = Math.max(baseMs, numberOr(options.capMs, DEFAULTS.capMs));
    var jitter = clamp01(numberOr(options.jitter == null ? DEFAULTS.jitter : options.jitter, DEFAULTS.jitter));
    var absentGraceMs = Math.max(0, numberOr(options.absentGraceMs, DEFAULTS.absentGraceMs));
    var maxAutoResends = Math.max(0, numberOr(options.maxAutoResends, DEFAULTS.maxAutoResends));
    var needsAttentionFinalMs = numberOr(options.needsAttentionFinalMs, DEFAULTS.needsAttentionFinalMs);
    var sinceSlackMs = numberOr(options.sinceSlackMs, DEFAULTS.sinceSlackMs);
    var leaseMs = Math.max(0, numberOr(options.leaseMs, DEFAULTS.leaseMs));
    var keyPrefix = String(options.keyPrefix || DEFAULTS.keyPrefix);
    var fetchJson = typeof options.fetchJson === 'function' ? options.fetchJson : defaultFetchJson;
    var isMemdaSession = typeof options.isMemdaSession === 'function' ? options.isMemdaSession : defaultIsMemdaSession;
    var drain = typeof options.drain === 'function' ? options.drain : defaultDrain;
    var createId = typeof options.createId === 'function' ? options.createId : defaultCreateId;
    var locks = Object.prototype.hasOwnProperty.call(options, 'locks') ? options.locks : defaultLocks();
    var onChangeOption = typeof options.onChange === 'function' ? options.onChange : null;

    var listeners = [];
    var inflight = {};
    var watched = {};
    var signalsInstalled = false;
    var offOutbox = null;
    var disposed = false;

    function current() { return !disposed; }

    function key(sessionId) { return keyPrefix + String(sessionId || ''); }

    function readStates(sessionId) {
      if (!storage) return {};
      try {
        var raw = storage.getItem(key(sessionId));
        var parsed = raw ? JSON.parse(raw) : null;
        return parsed && typeof parsed === 'object' ? parsed : {};
      } catch (_) {
        // expected: an unreadable/corrupt store contributes no prior confirm state
        return {};
      }
    }

    function writeStates(sessionId, states) {
      if (!storage) return false;
      try { storage.setItem(key(sessionId), JSON.stringify(states)); return true; } catch (_) { return false; }
    }

    function emit(sessionId) {
      if (!current()) return;
      var snapshot = listStates(sessionId);
      var currentListeners = listeners.slice();
      for (var i = 0; i < currentListeners.length; i += 1) currentListeners[i](String(sessionId || ''), snapshot);
      if (onChangeOption) onChangeOption(String(sessionId || ''), snapshot);
    }

    function listStates(sessionId) { return readStates(String(sessionId || '')); }

    function stateFor(sessionId, clientMessageId) {
      return readStates(String(sessionId || ''))[String(clientMessageId || '')] || null;
    }

    function listRows(sessionId) {
      try { return outbox.list(sessionId) || []; } catch (_) { return []; }
    }

    function selectedRows(sessionId) {
      return listRows(sessionId).filter(isConfirmable);
    }

    // A short cross-tab lease record, taken atomically under a Web Lock when the host has
    // one (the same shape as prompt-outbox-drain.js). A row the page cannot claim is left to
    // the tab that holds the lease; the owner's same-id dedupe is the safety net either way.
    function leaseStorage() { return storage; }

    function claimLease(sessionId) {
      var store = leaseStorage();
      if (!store) return true;
      var leaseKey = LEASE_PREFIX + sessionId;
      var at = Number(now());
      // expected: a store that refuses the claim never blocks the check — worst case is a duplicate
      // read of the owner's row, never a duplicate send (the resend reuses the id).
      try {
        var raw = store.getItem(leaseKey);
        if (raw) {
          var held = JSON.parse(raw);
          if (held && held.owner && held.owner !== pageId && at - Number(held.at || 0) < leaseMs) return false;
        }
        store.setItem(leaseKey, JSON.stringify({ owner: pageId, at: at }));
        return true;
      } catch (_) { return true; }
    }

    function releaseLease(sessionId) {
      var store = leaseStorage();
      if (!store) return;
      var leaseKey = LEASE_PREFIX + sessionId;
      // expected: a store that cannot be read back keeps its stale lease until the TTL expires
      try {
        var raw = store.getItem(leaseKey);
        var held = raw ? JSON.parse(raw) : null;
        if (held && held.owner === pageId) store.removeItem(leaseKey);
      } catch (_) { /* expected: the lease simply ages out */ }
    }

    function withLease(sessionId, fn) {
      if (!locks || typeof locks.request !== 'function') {
        if (!claimLease(sessionId)) return Promise.resolve([]);
        return Promise.resolve().then(fn).then(function(value) {
          if (!selectedRows(sessionId).length) releaseLease(sessionId);
          return value;
        });
      }
      var requested;
      try {
        requested = locks.request(LOCK_PREFIX + sessionId, { mode: 'exclusive' }, function() {
          if (!claimLease(sessionId)) return [];
          return Promise.resolve().then(fn).then(function(value) {
            if (!selectedRows(sessionId).length) releaseLease(sessionId);
            return value;
          });
        });
      } catch (_) {
        // expected: a host that refuses the lock still gets the (non-atomic) store claim
        return withLeaseFallback(sessionId, fn);
      }
      return Promise.resolve(requested);
    }

    function withLeaseFallback(sessionId, fn) {
      if (!claimLease(sessionId)) return Promise.resolve([]);
      return Promise.resolve().then(fn);
    }

    function buildRequestUrl(sessionId, rows) {
      var oldest = Infinity;
      for (var i = 0; i < rows.length; i += 1) {
        oldest = Math.min(oldest, Number((rows[i] || {}).createdAt || 0));
      }
      if (!Number.isFinite(oldest)) oldest = 0;
      var sinceMs = Math.max(0, oldest - sinceSlackMs);
      return '/api/remote/submissions?session_id=' + encodeURIComponent(sessionId) + '&since_ms=' + sinceMs + '&limit=200';
    }

    // One check of every selected row for a session. Never throws.
    function runCheck(sessionId) {
      var rows = selectedRows(sessionId);
      if (!rows.length) return Promise.resolve([]);
      var url = buildRequestUrl(sessionId, rows);
      return Promise.resolve()
        .then(function() { return fetchJson(url); })
        .catch(function(error) {
          return { status: 0, payload: null, error: String((error && error.message) || error) };
        })
        .then(function(answer) {
          if (!current()) return [];
          var states = readStates(sessionId);
          var results = [];
          for (var i = 0; i < rows.length; i += 1) {
            var row = rows[i];
            var clientMessageId = String(row.clientMessageId || '');
            var state = Object.assign(freshState(), states[clientMessageId] || {});
            var result = classifyAnswer(row, answer, now(), { needsAttentionFinalMs: needsAttentionFinalMs });
            state.checks = Number(state.checks || 0) + 1;
            state.lastCheckAt = Number(now());
            state.code = result.code;
            state.machineName = result.machineName || '';
            applyVerdict(sessionId, row, state, result, states);
            results.push({ clientMessageId: clientMessageId, kind: result.kind });
          }
          writeStates(sessionId, states);
          emit(sessionId);
          return results;
        });
    }

    // Transition one row from its classification. `state` is the persisted confirm
    // state for this row; `states` is the whole per-session map (kept for the delivered case).
    function applyVerdict(sessionId, row, state, result, states) {
      var clientMessageId = String(row.clientMessageId || '');
      if (result.kind === 'delivered') {
        // One settle path. settleDelivered writes the delivered state and dismisses; a Memda session
        // is not its to settle (it keeps the durable_row ack rule), so the poll keeps the pre-existing
        // dismiss for that leg.
        state.absentStreak = 0;
        state.status = 'delivered';
        state.code = result.code;
        states[clientMessageId] = state;
        if (!settleDelivered(sessionId, clientMessageId, { status: result.code }, { states: states })) {
          outbox.dismiss(sessionId, clientMessageId);
        }
        return;
      }
      if (result.kind === 'owner_failed') {
        state.absentStreak = 0;
        state.status = 'owner_failed';
        states[clientMessageId] = state;
        return;
      }
      if (result.kind === 'cannot_check') {
        state.absentStreak = 0;
        state.status = 'cannot_check';
        states[clientMessageId] = state;
        return;
      }
      if (result.kind !== 'absent') {
        state.absentStreak = 0;
        state.status = 'delivering';
        states[clientMessageId] = state;
        return;
      }
      state.absentStreak = Number(state.absentStreak || 0) + 1;
      var createdAt = Number(row.createdAt || 0);
      var past = Number(now()) - createdAt >= absentGraceMs;
      if (state.absentStreak >= 2 && past) {
        if (Number(state.autoResends || 0) < maxAutoResends) {
          var retried = outbox.retry(sessionId, clientMessageId);
          if (retried) state.autoResends = Number(state.autoResends || 0) + 1;
          state.status = retried ? 'resent' : 'delivering';
          if (retried) Promise.resolve(drainFn(sessionId)).catch(function() { /* expected: the outbox's own drain timer still picks the row up */ });
        } else {
          state.status = 'absent_final';
        }
      } else {
        state.status = 'delivering';
      }
      states[clientMessageId] = state;
    }

    // One check in flight per session; the dedup promise is returned to every caller.
    function checkSession(sessionId) {
      var cleanId = String(sessionId || '');
      if (!cleanId) return Promise.resolve([]);
      if (Object.prototype.hasOwnProperty.call(inflight, cleanId)) return inflight[cleanId];
      var pending = withLease(cleanId, function() { return runCheck(cleanId); })
        .then(function(value) {
          if (inflight[cleanId] === pending) delete inflight[cleanId];
          return value;
        }, function(error) {
          if (inflight[cleanId] === pending) delete inflight[cleanId];
          throw error;
        });
      inflight[cleanId] = pending;
      return pending;
    }

    // The card text. '' for a row this module does not own.
    function lineFor(row) {
      if (!row) return { text: '', action: null };
      var state = stateFor(row.sessionId, row.clientMessageId);
      if (!isConfirmable(row) && !state) return { text: '', action: null };
      var status = state && state.status;
      var machine = (state && state.machineName) || "the session's machine";
      if (status === 'absent_final') return { text: "Not delivered — the session doesn't have it.", action: 'send_again' };
      if (status === 'owner_failed') return { text: "Not delivered — the session's machine reported it failed.", action: 'send_again' };
      if (status === 'resent') return { text: "Didn't reach the session — sending it again.", action: null };
      if (status === 'cannot_check') {
        if (state.code === 'machine_restarting') {
          return { text: 'Sent — ' + machine + " is restarting; will confirm when it's back.", action: null };
        }
        return { text: "Sent — can't reach " + machine + ' to confirm yet. Checking again.', action: null };
      }
      return { text: 'Sent — confirming it reached the session.', action: null };
    }

    // The ONE settle path shared by the push handler, the WS frame adapter and the poll. A non-Memda
    // row whose id matches is dismissed on any delivered evidence (a `{status:'sent', signal}` frame
    // or a raw DELIVERED_STATUSES value). Returns false — and does nothing — for a Memda session,
    // non-delivered evidence, no matching outbox row, or a row the owner already marked `failed` (left
    // to the owner). Idempotent: a repeat settle for the same id rewrites the same state and
    // re-dismisses (dismiss of a missing row is a no-op).
    // `opts.states` lets the poll hand in the per-session map it is about to persist, so its later
    // write cannot clobber the delivered state this call just wrote.
    function settleDelivered(sessionId, clientMessageId, evidence, opts) {
      opts = opts || {};
      var cleanId = String(sessionId || '');
      var cmid = String(clientMessageId || '');
      if (!cleanId || !cmid) return false;
      var isMemda = typeof opts.isMemda === 'function' ? opts.isMemda : isMemdaSession;
      if (isMemda(cleanId)) return false;
      if (!isDeliveredEvidence(evidence)) return false;
      var row = listRows(cleanId).find(function(entry) { return String(entry.clientMessageId) === cmid; });
      if (!row) return false;
      if (row.state === 'failed') return false;
      var states = opts.states || readStates(cleanId);
      var prior = states[cmid] || {};
      var code = String((evidence.signal || evidence.status || '') || '');
      states[cmid] = Object.assign(freshState(), prior, {
        status: 'delivered',
        code: code,
        absentStreak: 0,
        lastCheckAt: Number(now()),
      });
      writeStates(cleanId, states);
      outbox.dismiss(cleanId, cmid);
      emit(cleanId);
      return true;
    }

    // The desktop WS frame adapter. The hub fans `remote-submission-status` out to every viewer
    // (lib/remote-command-runtime.js broadcastSubmissionStatus) and the phone page already settles on
    // it; this gives the desktop page the same path, so a delivered row clears from the frame even
    // when the routed reply never arrives.
    function handleRemoteSubmissionStatus(msg) {
      if (!msg) return false;
      if (msg.sessionId == null || msg.messageId == null) return false;
      return settleDelivered(String(msg.sessionId), String(msg.messageId), { status: msg.status });
    }

    // Same id for `absent_final`, a new id for `owner_failed`. Refuses every other row.
    function sendAgain(sessionId, clientMessageId) {
      var cleanId = String(sessionId || '');
      var cmid = String(clientMessageId || '');
      var states = readStates(cleanId);
      var state = states[cmid];
      if (!state) return Promise.resolve(false);
      var row = listRows(cleanId).find(function(entry) { return String(entry.clientMessageId) === cmid; });
      if (!row) return Promise.resolve(false);
      if (state.status === 'owner_failed') return resendWithNewId(cleanId, cmid, row, states);
      if (state.status === 'absent_final') return resendWithSameId(cleanId, cmid, state, states);
      return Promise.resolve(false);
    }

    // The old id would only replay the stored failed verdict, so mint a new one.
    function resendWithNewId(sessionId, clientMessageId, row, states) {
      var newId = String(createId());
      if (!outbox.dismiss(sessionId, clientMessageId)) return Promise.resolve(false);
      var appended = outbox.append(sessionId, row.text, row.attachments || [], { clientMessageId: newId });
      if (!appended) return Promise.resolve(false);
      delete states[clientMessageId];
      states[newId] = freshState();
      writeStates(sessionId, states);
      emit(sessionId);
      return Promise.resolve(drainFn(sessionId)).then(function() { return true; }, function() { return true; });
    }

    // The same id; the owner machine dedupes a genuine repeat.
    function resendWithSameId(sessionId, clientMessageId, state, states) {
      if (!outbox.retry(sessionId, clientMessageId)) return Promise.resolve(false);
      state.status = 'resent';
      state.lastCheckAt = Number(now());
      states[clientMessageId] = state;
      writeStates(sessionId, states);
      emit(sessionId);
      return Promise.resolve(drainFn(sessionId)).then(function() { return true; }, function() { return true; });
    }

    function drainFn(sessionId) {
      if (typeof drain !== 'function') return undefined;
      try { return drain(sessionId); } catch (_) { return undefined; }
    }

    // Base 2 s, x2 to a 30 s cap, +/- jitter.
    function nextDelay(attempt) {
      var n = Math.max(1, Number(attempt) || 1);
      var raw = Math.min(capMs, baseMs * Math.pow(2, n - 1));
      var spread = raw * jitter;
      return Math.max(0, Math.round(raw - spread + random() * spread * 2));
    }

    function scheduleCheck(sessionId, immediate) {
      var watchState = watched[sessionId];
      if (!watchState || !current()) return;
      if (watchState.timer !== null) { clearTimer(watchState.timer); watchState.timer = null; }
      var rows = selectedRows(sessionId);
      if (!rows.length) { watchState.n = 0; return; }
      var delay = immediate ? 0 : nextDelay(watchState.n + 1);
      var timer = setTimer(function() {
        watchState.timer = null;
        watchState.n += 1;
        return checkSession(sessionId).then(function() {
          if (watched[sessionId]) scheduleCheck(sessionId);
        });
      }, delay);
      watchState.timer = timer;
      var states = readStates(sessionId);
      var nextCheckAt = Number(now()) + delay;
      for (var i = 0; i < rows.length; i += 1) {
        var cmid = String(rows[i].clientMessageId || '');
        states[cmid] = Object.assign(freshState(), states[cmid] || {}, { nextCheckAt: nextCheckAt });
      }
      writeStates(sessionId, states);
    }

    function kickWatched() {
      Object.keys(watched).forEach(function(sessionId) { scheduleCheck(sessionId, true); });
    }

    function installSignals() {
      if (signalsInstalled) return;
      signalsInstalled = true;
      offOutbox = outbox.onChange(function(sessionId, snapshot) {
        if (!(snapshot || []).some(isConfirmable)) return;
        // A row that enters `unconfirmed` arms its session even when it was not watched at
        // boot — the live-tab half (the page was open when the ack frame was
        // lost). watch() installs the signals once; an already-watched session just re-arms now.
        if (!Object.prototype.hasOwnProperty.call(watched, sessionId)) watch(sessionId, true);
        else scheduleCheck(sessionId, true);
      });
      var w = win();
      if (w && typeof w.addEventListener === 'function') {
        w.addEventListener('online', function() { kickWatched(); });
      }
      // expected: a document-less host simply gets no visibility signal
      try {
        var doc = w && w.document;
        if (doc && typeof doc.addEventListener === 'function') {
          doc.addEventListener('visibilitychange', function() {
            if (doc.visibilityState === 'visible') kickWatched();
          });
        }
      } catch (_) { /* expected: no visibility trigger on this host */ }
    }

    // Arm the per-session confirm schedule. Idempotent per session. `immediate` skips the
    // base delay (a row that just entered `unconfirmed` from the outbox change stream).
    function watch(sessionId, immediate) {
      var cleanId = String(sessionId || '');
      if (!cleanId || !current()) return;
      if (!Object.prototype.hasOwnProperty.call(watched, cleanId)) watched[cleanId] = { n: 0, timer: null };
      installSignals();
      scheduleCheck(cleanId, Boolean(immediate));
    }

    // Subscribe to the outbox change stream without arming a check yet. install()
    // calls this at boot so a row that enters `unconfirmed` after boot is still armed by the
    // handler above (the session may have no rows — and so no watch() — at page load).
    function start() {
      if (!current()) return;
      // expected: an outbox with no change stream still gets the boot watch; only rows that enter
      // `unconfirmed` later miss arming on this host
      try { installSignals(); } catch (_) { /* expected: outbox without a usable onChange */ }
    }

    function onChange(listener) {
      if (typeof listener !== 'function') return function() {};
      listeners.push(listener);
      return function() { listeners = listeners.filter(function(item) { return item !== listener; }); };
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      Object.keys(watched).forEach(function(sessionId) {
        if (watched[sessionId].timer !== null) clearTimer(watched[sessionId].timer);
      });
      watched = {};
      inflight = {};
      listeners = [];
      if (typeof offOutbox === 'function') { offOutbox(); offOutbox = null; }
    }

    return {
      checkSession: checkSession,
      watch: watch,
      start: start,
      lineFor: lineFor,
      settleDelivered: settleDelivered,
      handleRemoteSubmissionStatus: handleRemoteSubmissionStatus,
      sendAgain: sendAgain,
      stateFor: stateFor,
      onChange: onChange,
      dispose: dispose,
    };
  }

  // Boot wiring for root-private-state-runtime.js. Builds the confirm
  // controller for this page's outbox (when the module is loaded) and immediately watches every
  // session that already holds an `unconfirmed` row — a page reload after the incident.
  // `start()` subscribes to the outbox change stream first, so a row that enters `unconfirmed`
  // later in this page is armed too. Returns the controller, or null when the outbox or
  // the module is absent. `options` carries extra createPromptOutboxConfirm overrides (tests).
  function install(win, outbox, storage, options) {
    var factory = win && win.CTMPromptOutboxConfirmFactory;
    if (!factory || typeof factory.createPromptOutboxConfirm !== 'function' || !outbox) return null;
    var controller = factory.createPromptOutboxConfirm(Object.assign({ outbox: outbox, storage: storage }, options || {}));
    if (typeof controller.start === 'function') controller.start();
    var ids = [];
    try { ids = outbox.sessionsWithRows() || []; } catch (_) { ids = []; }
    for (var i = 0; i < ids.length; i += 1) {
      var rows = [];
      try { rows = outbox.list(ids[i]) || []; } catch (_) { rows = []; }
      for (var j = 0; j < rows.length; j += 1) {
        if (rows[j] && rows[j].state === 'unconfirmed') { controller.watch(String(ids[i])); break; }
      }
    }
    return controller;
  }

  return {
    createPromptOutboxConfirm: createPromptOutboxConfirm,
    install: install,
    classifyAnswer: classifyAnswer,
    isDeliveredEvidence: isDeliveredEvidence,
    defaultFetchJson: defaultFetchJson,
    SETTLE_SIGNALS: SETTLE_SIGNALS,
    CONFIRM_FETCH_TIMEOUT_MS: CONFIRM_FETCH_TIMEOUT_MS,
    DELIVERED_STATUSES: DELIVERED_STATUSES,
    OWNER_FAILED_STATUSES: OWNER_FAILED_STATUSES,
    CONFIRMABLE_REASONS: CONFIRMABLE_REASONS,
    DEFAULTS: DEFAULTS,
  };
});

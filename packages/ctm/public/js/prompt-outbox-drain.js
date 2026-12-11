// The GENERIC prompt-outbox
// drain — the desktop twin of the phone's `remoteOutbox` replay loop (public/m/app.js
// `drainRemoteOutbox`/`scheduleNextRemoteOutboxDrain`). Every session with rows is drained, not just
// the Memda ones: a non-Memda row sends through `window.submitPrompt` with the row's own
// `clientMessageId` (same id; the server dedupes), and a `waiting` row keeps one self-rescheduling
// backoff timer (1 s .. 60 s) until it is delivered or cancelled.
//
// This lives in its own module for one reason: `public/js/memda-session.js` is at its file-size
// freeze ceiling (lint/file-size-freeze.json) and is the wrong home for a session-type-agnostic loop.
// The Memda leg keeps its own send controls (`promptOutboxDrainControls`, sendMemda) — this module
// NEVER re-transports a Memda session, and never touches the existing `queued` state.
//
// Two-tab rule: `drainAll` claims a short cross-tab lease per session (see LEASE_MS below), so two
// desktop tabs sharing one localStorage outbox do not both re-transport the same row.
//
// Classic script (like public/js/prompt-outbox.js): reads `window.CTMPromptOutbox`, `window.submitPrompt`
// and `window.CTMConvComposer.classifySubmitOutcome` at CALL time, so load order does not matter.
(function(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CTMPromptOutboxDrain = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function() {
  'use strict';

  // One timer, base 1 s, ×2 to a 60 s cap, ±25 % jitter — the phone's own bounds.
  var BASE_DELAY_MS = 1000;
  var MAX_DELAY_MS = 60000;
  var FACTOR = 2;
  var JITTER = 0.25;

  var redrainTimer = null;
  var redrainAttempt = 0;
  var installed = false;

  // Two-tab risk (MEASURED: with no lease BOTH tabs re-drove the same
  // `waiting` row — same clientMessageId, so the server deduped and the session got one prompt, at worst
  // a duplicate status). The outbox's attempt-epoch guard is per page, so it cannot see a peer tab. This
  // short lease on a plain (non-namespaced) localStorage key makes ONE tab the drafter per session; the
  // other tab's backoff retries after the lease expires.
  var LEASE_MS = 4000;
  var LEASE_PREFIX = 'ctm.promptOutboxLease.';
  var LOCK_PREFIX = 'ctm.promptOutboxDrain.';
  var pageId = Math.random().toString(36).slice(2) + Date.now().toString(36);

  /** The Web Locks API, when the host has it: the only ATOMIC cross-tab claim available to a page. */
  function webLocks() {
    var w = win();
    var locks = w && w.navigator && w.navigator.locks;
    return locks && typeof locks.request === 'function' ? locks : null;
  }

  function rawStorage() {
    var w = win();
    // expected: a host without localStorage has no cross-tab peer to coordinate with.
    try { return w && w.localStorage ? w.localStorage : null; } catch (_) { return null; }
  }

  /** True when this page may drain `sessionId` — it owns the lease or just took it. */
  function claimLease(sessionId) {
    var storage = rawStorage();
    if (!storage) return true;
    var key = LEASE_PREFIX + sessionId;
    var at = Date.now();
    // expected: a store that refuses the claim never blocks a send — the server dedupes the race.
    try {
      var raw = storage.getItem(key);
      if (raw) {
        var held = JSON.parse(raw);
        if (held && held.owner && held.owner !== pageId && at - Number(held.at || 0) < LEASE_MS) return false;
      }
      storage.setItem(key, JSON.stringify({ owner: pageId, at: at }));
      return true;
    } catch (_) { return true; }
  }

  /** Drop this page's lease once the session has nothing left to re-drive, so a peer tab may take over. */
  function releaseLease(sessionId) {
    var storage = rawStorage();
    if (!storage) return;
    var key = LEASE_PREFIX + sessionId;
    // expected: a store that cannot be read back keeps its stale lease until the TTL expires.
    try {
      var raw = storage.getItem(key);
      var held = raw ? JSON.parse(raw) : null;
      if (held && held.owner === pageId) storage.removeItem(key);
    } catch (_) { /* expected: the lease simply ages out */ }
  }

  function hasWaitingRow(sessionId) {
    var store = outbox();
    if (!store) return false;
    // expected: an unreadable session holds nothing this page must keep drafting.
    try {
      return store.list(sessionId).some(function(row) { return row && row.state === 'waiting'; });
    } catch (_) { return false; }
  }

  /**
   * Claim the cross-tab lease ATOMICALLY when the host has Web Locks (the read-then-write on
   * localStorage alone is not atomic: two perfectly simultaneous tabs can both win it). The lock is
   * held only for the claim — the lease record is what persists, so the peer tab stays out for
   * LEASE_MS and then takes over. Without Web Locks the store claim is best-effort; same-id dedupe on
   * the server is the safety net either way.
   */
  function claimLeaseAtomic(sessionId) {
    var locks = webLocks();
    if (!locks) return Promise.resolve(claimLease(sessionId));
    // expected: a host that refuses the lock still gets the (non-atomic) store claim, never a stall.
    try {
      return Promise.resolve(locks.request(LOCK_PREFIX + sessionId, function() {
        return claimLease(sessionId);
      })).catch(function() { return claimLease(sessionId); });
    } catch (_) { return Promise.resolve(claimLease(sessionId)); }
  }

  /** Run `fn` (the drain of one session) only when no peer tab is already drafting it. */
  function withLease(sessionId, fn) {
    return claimLeaseAtomic(sessionId).then(function(owned) {
      if (!owned) return null;
      return Promise.resolve(fn()).then(function(value) {
        if (!hasWaitingRow(sessionId)) releaseLease(sessionId);
        return value;
      });
    });
  }

  function win() {
    return typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null);
  }

  function pageState() {
    var w = win();
    return (w && (w._ctmState || w.state)) || null;
  }

  function outbox() {
    var w = win();
    var candidate = w && w.CTMPromptOutbox;
    return candidate && typeof candidate.drain === 'function' && typeof candidate.list === 'function'
      ? candidate : null;
  }

  /** The composer's ONE classifier; a load-order fallback never reads a refusal as accepted. */
  function classify(record) {
    var w = win();
    var composer = w && w.CTMConvComposer;
    if (composer && typeof composer.classifySubmitOutcome === 'function') return composer.classifySubmitOutcome(record);
    // expected: conv-composer.js has not loaded yet (or is absent on a surface that never mounts it).
    // Anything that is not a durable `sent` keeps waiting — never dropped, never falsely acked.
    return record && String(record.status || '') === 'sent'
      ? { kind: 'ack', reason: '' }
      : { kind: 'waiting', reason: 'waiting' };
  }

  // ---------------------------------------------------------------------------------------------
  // The acceptance hook. When
  // a drain ACCEPTS a row that carries attachments, the composer records the image manifest exactly
  // once — for the first send and for a later drain (Send now / reconnect) alike. The listener is a
  // plain callback (not a DOM event) so a page whose `window` is not an EventTarget still works and
  // the conv-composer listener can be driven in a `node:vm` sandbox.
  // ---------------------------------------------------------------------------------------------
  var acceptedListeners = [];

  function onAccepted(listener) {
    if (typeof listener !== 'function') return function() {};
    acceptedListeners.push(listener);
    return function() {
      acceptedListeners = acceptedListeners.filter(function(candidate) { return candidate !== listener; });
    };
  }

  function emitAccepted(detail) {
    var current = acceptedListeners.slice();
    for (var i = 0; i < current.length; i += 1) {
      // expected: a listener throw must never turn a delivered prompt into a failed row.
      try { current[i](detail); } catch (_) { /* expected: the manifest write failing is never the send's verdict */ }
    }
  }

  /** Is `sessionId` owned by a machine other than the one serving this page? */
  function ownedElsewhere(sessionId) {
    var w = win();
    if (typeof w._ctmSessionOwnedElsewhere !== 'function') return false;
    var state = pageState();
    var session = state && state.sessions && typeof state.sessions.get === 'function' ? state.sessions.get(sessionId) : null;
    // expected: an ownership predicate that throws leaves the row local; the copy is skipped, never a stall.
    try { return w._ctmSessionOwnedElsewhere(session) === true; } catch (_) { return false; }
  }

  /** The attachments as they leave the drain: the returned owner images, with `origin` dropped. */
  function withoutOrigin(images) {
    return (Array.isArray(images) ? images : []).map(function(image) {
      var ref = {};
      Object.keys(image || {}).forEach(function(field) { if (field !== 'origin') ref[field] = image[field]; });
      return ref;
    });
  }

  /**
   * Copy a row's viewing-machine images to the session's owning machine before submit.
   * Resolves to `{ attachments }` (possibly identical to the input for a local session) or
   * `{ failed: <controls verdict> }`. A missing module and a thrown call are retryable transport
   * failures; a non-retryable copy verdict (`image_source_unavailable`, ...) fails the row.
   */
  function copyToOwner(sessionId, attachments) {
    var list = Array.isArray(attachments) ? attachments : [];
    var needsCopy = list.length > 0
      && list.some(function(att) { return att && att.origin === 'viewer'; })
      && ownedElsewhere(sessionId);
    if (!needsCopy) return Promise.resolve({ attachments: list });
    var w = win();
    var materialize = w && w.SessionImageMaterialize;
    if (!materialize || typeof materialize.materializeImages !== 'function') {
      return Promise.resolve({ failed: { ok: false, waiting: true, retryable: true, reason: 'transport_unavailable' } });
    }
    var state = pageState();
    var session = state && state.sessions && typeof state.sessions.get === 'function' ? state.sessions.get(sessionId) : null;
    var input = {
      sessionId: sessionId,
      images: list,
      token: String((state && state.token) || ''),
      budgetMs: typeof materialize.copyBudgetMs === 'function' ? materialize.copyBudgetMs(session) : 0,
    };
    var call;
    try { call = materialize.materializeImages(input); }
    catch (_) { return Promise.resolve({ failed: { ok: false, waiting: true, retryable: true, reason: 'transport_unavailable' } }); }
    return Promise.resolve(call).then(function(result) {
      if (result && result.ok === true) return { attachments: withoutOrigin(result.images), copied: true };
      var code = String((result && result.code) || 'image_copy_failed');
      var retryable = (result && result.retryable === true) || code === 'machine_unreachable' || code === 'image_copy_timeout';
      if (retryable) return { failed: { ok: false, waiting: true, retryable: true, reason: code } };
      return { failed: { ok: false, waiting: false, retryable: false, reason: code, error: (result && result.message) || code } };
    }, function() {
      // A rejected copy call is "not copied yet", never a terminal verdict.
      return { failed: { ok: false, waiting: true, retryable: true, reason: 'transport_unavailable' } };
    });
  }

  /**
   * The send controls for one NON-Memda session. `send(row)` resolves to:
   *   { ok: true }                          — accepted (the row stays inflight until its durable echo)
   *   { ok: false, waiting: true, reason }  — kept; the outbox parks the row as `waiting`
   *   { ok: false, retryable: false, ... }  — the one impossible send; the outbox fails the row
   */
  function controlsFor(sessionId) {
    var id = String(sessionId || '');
    return {
      send: function(entry) {
        var w = win();
        var submit = w && typeof w.submitPrompt === 'function' ? w.submitPrompt : null;
        if (!submit) return { ok: false, waiting: true, reason: 'transport_unavailable', retryable: true };
        var row = entry || {};
        var clientMessageId = row.clientMessageId;
        var text = String(row.text || '');
        return copyToOwner(id, row.attachments).then(function(plan) {
          if (plan.failed) return plan.failed;
          var attachments = plan.attachments;
          // Persist the owner paths BEFORE submit, so a redrain of the same row never copies twice.
          var store = outbox();
          if (plan.copied && store && typeof store.updateAttachments === 'function') {
            store.updateAttachments(id, clientMessageId, attachments);
          }
          var pending;
          try {
            pending = submit(id, text, { source: 'web', attachments: attachments, clientMessageId: clientMessageId });
          } catch (_) {
            return { ok: false, waiting: true, reason: 'transport_unavailable', retryable: true };
          }
          return Promise.resolve(pending).then(function(record) {
            var outcome = classify(record);
            // `sent` is the composer's own "accepted" signal. The image manifest is posted once
            // here, on whichever drain accepted the row.
            if (outcome.kind === 'ack') {
              if (attachments.length) emitAccepted({ sessionId: id, clientMessageId: clientMessageId, text: text, attachments: attachments });
              return { ok: true, sent: true };
            }
            if (outcome.kind === 'waiting') return { ok: false, waiting: true, reason: outcome.reason, retryable: true };
            return { ok: false, waiting: false, retryable: false, reason: outcome.reason, error: outcome.reason };
          }, function() {
            // A transport throw is "not sent yet", never a terminal verdict.
            return { ok: false, waiting: true, reason: 'transport_unavailable', retryable: true };
          });
        });
      },
    };
  }

  function isMemdaSession(sessionId) {
    var w = win();
    var classifyType = w && w._promptSubmissionSessionType;
    if (typeof classifyType === 'function') {
      // expected: a session the classifier cannot read is drained generically; the Memda leg is opt-in.
      try { return classifyType(sessionId) === 'memda'; } catch (_) { return false; }
    }
    var state = pageState();
    var session = state && state.sessions && typeof state.sessions.get === 'function'
      ? state.sessions.get(sessionId) : null;
    return !!(session && session.meta && session.meta.type === 'memda');
  }

  /** Every session this page holds, unioned with whatever the outbox store can name. */
  function sessionIds() {
    var ids = [];
    function add(value) {
      var id = String(value == null ? '' : value);
      if (id && ids.indexOf(id) < 0) ids.push(id);
    }
    var state = pageState();
    var sessions = state && state.sessions;
    if (sessions && typeof sessions.forEach === 'function') sessions.forEach(function(_row, id) { add(id); });
    var store = outbox();
    if (store && typeof store.sessionsWithRows === 'function') {
      // expected: a store that cannot enumerate contributes nothing; the live session map still does.
      try { (store.sessionsWithRows() || []).forEach(add); } catch (_) { /* expected: no names from the store */ }
    }
    return ids;
  }

  /** The (non-Memda) session ids still holding a row that has to be re-driven. */
  function waitingSessionIds() {
    var store = outbox();
    if (!store) return [];
    return sessionIds().filter(function(id) {
      if (isMemdaSession(id)) return false;
      // expected: an unreadable session contributes no waiting rows to the timer.
      try {
        return store.list(id).some(function(row) { return row && row.state === 'waiting'; });
      } catch (_) { return false; }
    });
  }

  function backoff(attempts) {
    var raw = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * Math.pow(FACTOR, Math.max(0, Number(attempts || 0))));
    var spread = raw * JITTER;
    return Math.max(BASE_DELAY_MS, Math.round(raw - spread + (Math.random() * spread * 2)));
  }

  /** Drain one session now (the row stays durable if the transport is not up). */
  function drainSession(sessionId) {
    var store = outbox();
    if (!store) return Promise.resolve([]);
    if (typeof store.expireAckDeadlines === 'function') store.expireAckDeadlines(sessionId);
    return Promise.resolve(store.drain(sessionId, controlsFor(sessionId))).catch(function() { return []; });
  }

  /** Drain every non-Memda session with rows. Never throws; never re-transports a Memda row. */
  function drainAll(opts) {
    if (!outbox()) return;
    if (opts && opts.reset === true) resetRedrain();
    sessionIds().forEach(function(id) {
      if (isMemdaSession(id)) return;
      void withLease(id, function() { return drainSession(id); });
    });
    scheduleRedrain();
  }

  /** Forget the growing backoff — a fresh signal restarts the 1 s base. */
  function resetRedrain() {
    if (redrainTimer !== null) {
      clearTimeout(redrainTimer);
      redrainTimer = null;
    }
    redrainAttempt = 0;
  }

  /**
   * ONE timer while any row is `waiting`. `opts.reset` (a fresh signal: WS open, online, a relay
   * up-edge) restarts the 1 s base; the timer's own fire keeps the growing backoff.
   */
  function scheduleRedrain(opts) {
    if (opts && opts.reset === true) resetRedrain();
    if (redrainTimer !== null) return;
    if (!waitingSessionIds().length) { redrainAttempt = 0; return; }
    var delay = backoff(redrainAttempt);
    redrainTimer = setTimeout(function() {
      redrainTimer = null;
      redrainAttempt += 1;
      drainAll();
    }, delay);
    if (redrainTimer && typeof redrainTimer.unref === 'function') redrainTimer.unref();
  }

  /**
   * Install the page-level replay signals: online, visibilitychange -> visible, pageshow,
   * page load (WS open and status frames are already wired in public/index.html). Idempotent.
   */
  /** Drop the backoff timer without draining (page teardown, tests). Idempotent. */
  function dispose() {
    resetRedrain();
  }

  function install() {
    if (installed) return;
    var w = win();
    if (!w || typeof w.addEventListener !== 'function') return;
    installed = true;
    function onSignal() { drainAll({ reset: true }); }
    w.addEventListener('online', onSignal);
    w.addEventListener('pageshow', onSignal);
    w.addEventListener('load', onSignal);
    // expected: a document-less or restricted host simply gets no visibility signal.
    try {
      var doc = w.document;
      if (doc && typeof doc.addEventListener === 'function') {
        doc.addEventListener('visibilitychange', function() {
          if (doc.visibilityState === 'visible') onSignal();
        });
      }
    } catch (_) { /* expected: no visibility trigger on this host */ }
    // Boot: re-drain whatever a previous page left waiting.
    onSignal();
  }

  return Object.freeze({
    // Export names
    drainAll: drainAll,
    drainPromptOutboxes: drainAll,
    controlsFor: controlsFor,
    convOutboxDrainControls: controlsFor,
    // The acceptance hook the Conv composer uses to post the image manifest once.
    onAccepted: onAccepted,
    scheduleRedrain: scheduleRedrain,
    scheduleOutboxRedrain: scheduleRedrain,
    install: install,
    dispose: dispose,
    resetRedrain: resetRedrain,
    // read-only seams (tests)
    waitingSessionIds: waitingSessionIds,
  });
});

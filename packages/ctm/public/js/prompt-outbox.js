(function(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CTMPromptOutboxFactory = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function() {
  'use strict';

  var DEFAULTS = {
    keyPrefix: 'ctm.promptOutbox.',
    maxEntriesPerSession: 20,
    autoRetryWindowMs: 600000,
    backoffBaseMs: 400,
    backoffFactor: 2,
    backoffCapMs: 10000,
    jitter: 0.3,
    failedTtlMs: 7 * 24 * 60 * 60 * 1000,
  };

  // Every state the outbox can write, and the
  // ONE total state->presentation map every surface (badge, tray) reads from — no surface
  // may hand-roll its own switch over these states again.
  //
  // 'waiting' is the ONE
  // new state — "kept, will send when the session can take it". It is a storage-agnostic
  // state: any session's drain re-selects it and autoRetryWindowMs never expires it. The
  // existing 'queued' state keeps its Memda meaning (posted to the server queue) and is
  // NEVER re-transported by a drain.
  var STATES = ['pending', 'inflight', 'waiting', 'queued', 'acked-pending-echo', 'unconfirmed', 'failed'];
  var OUTBOX_PRESENTATION = {
    'pending': { badge: 'Pending', tray: false },
    'inflight': { badge: 'Sending', tray: false },
    'waiting': { badge: 'Queued', tray: false },
    'queued': { badge: 'Queued', tray: false },
    'acked-pending-echo': { badge: null, tray: false },
    'unconfirmed': { badge: 'Unconfirmed — checking history', tray: false },
    'failed': { badge: 'Not sent', tray: 'verifiedOnly' },
  };
  // A 'waiting' row that outlives the failed TTL is retired to 'failed' with its text
  // restorable; it is never silently dropped.
  var WAITING_EXPIRED_REASON = 'waiting_expired';
  // A transported send arms this deadline instead of racing its own retry
  // (scheduleRetry/drainOnce below never re-select an 'inflight' row); expireAckDeadlines
  // is the only path that moves a stalled inflight row forward.
  var ACK_DEADLINE_MS = 8000;

  function isDurableEvidence(evidence) {
    evidence = evidence || {};
    return String(evidence.status || '') === 'sent'
      && String(evidence.signal || '') === 'durable_row';
  }

  function fallbackId() {
    return 'umsg-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
  }

  function clone(value) {
    try { return JSON.parse(JSON.stringify(value)); } catch (_) { return value; }
  }

  function attachmentRefs(attachments) {
    return (Array.isArray(attachments) ? attachments : []).map(function(attachment) {
      if (!attachment || typeof attachment !== 'object') return attachment;
      var ref = {};
      Object.keys(attachment).forEach(function(field) {
        if (field !== 'data') ref[field] = attachment[field];
      });
      return ref;
    });
  }

  function createPromptOutbox(options) {
    options = options || {};
    var storage = options.storage || null;
    var truthEnabled = typeof options.truthEnabled === 'function' ? options.truthEnabled : function() { return true; };
    var now = options.now || Date.now;
    var createId = options.createId || function() {
      try {
        if (typeof crypto !== 'undefined' && crypto.randomUUID) return 'umsg-' + crypto.randomUUID();
      } catch (error) {
        diagnostic('client_message_id_fallback', { error: String(error && error.message || error) });
      }
      return fallbackId();
    };
    // 'inflight' is a promise of THIS process; a different epoch means
    // the sender died mid-send (crash/reload) and the row is replayed once, not raced.
    var processEpoch = String(options.processEpoch || ('pe-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)));
    var random = options.random || Math.random;
    var sharedDelayFor = typeof options.delayFor === 'function' ? options.delayFor : null;
    var setTimer = options.setTimer || setTimeout;
    var clearTimer = options.clearTimer || clearTimeout;
    var keyPrefix = String(options.keyPrefix || DEFAULTS.keyPrefix);
    var continuityEnabled = Object.prototype.hasOwnProperty.call(options, 'privateContinuityKey');
    var privateContinuityKey = options.privateContinuityKey;
    var continuityKeyValid = typeof privateContinuityKey === 'string' && /^[a-f0-9]{64}$/.test(privateContinuityKey);
    var maxEntries = Math.max(1, Number(options.maxEntriesPerSession || DEFAULTS.maxEntriesPerSession));
    var retryWindow = Math.max(1000, Number(options.autoRetryWindowMs || DEFAULTS.autoRetryWindowMs));
    var baseMs = Math.max(1, Number(options.backoffBaseMs || DEFAULTS.backoffBaseMs));
    var factor = Math.max(1, Number(options.backoffFactor || DEFAULTS.backoffFactor));
    var capMs = Math.max(baseMs, Number(options.backoffCapMs || DEFAULTS.backoffCapMs));
    var jitter = Math.max(0, Math.min(1, Number(options.jitter == null ? DEFAULTS.jitter : options.jitter)));
    var failedTtlMs = Math.max(1, Number(options.failedTtlMs || DEFAULTS.failedTtlMs));
    var listeners = [];
    var timers = {};
    var draining = {};
    var parked = {};
    // The sessions this page has read or written. The scoped storage proxy exposes no
    // key()/length, so a session whose rows were written by THIS page is discovered by name;
    // sessionsWithRows() unions this with a storage enumeration when the backing store has one.
    var seenSessions = {};
    var storageFailureReported = false;
    var storageLookupFailed = false;
    var disposed = false;
    var isCurrent = typeof options.isCurrent === 'function' ? options.isCurrent : function() { return true; };

    function current() {
      if (disposed) return false;
      try { return isCurrent() === true && !disposed; } catch (_) { return false; }
    }

    function currentStorage() {
      if (!current()) return null;
      if (!storage && !storageLookupFailed) {
        try {
          var fallbackStorage = typeof globalThis !== 'undefined' ? globalThis.localStorage : null;
          if (!current()) return null;
          storage = fallbackStorage;
        } catch (_) {
          storageLookupFailed = true;
          return null;
        }
      }
      return current() ? storage : null;
    }

    function key(sessionId) { return keyPrefix + String(sessionId || ''); }
    function restoreKey(sessionId) { return key(sessionId) + '.restore'; }

    function continuityMatches(entry) {
      return !continuityEnabled || (continuityKeyValid && entry && entry.privateContinuityKey === privateContinuityKey);
    }

    function pausedContinuityEntry(entry) {
      if (continuityMatches(entry)) return entry;
      return Object.assign({}, entry, { state: 'unconfirmed', stateReason: 'private_continuity_changed' });
    }

    function diagnostic(reason, details) {
      if (current() && typeof options.onDiagnostic === 'function') options.onDiagnostic(Object.assign({ reason: reason }, details || {}));
    }

    function read(sessionId) {
      var cleanId = String(sessionId || '');
      if (cleanId) seenSessions[cleanId] = true;
      var targetStorage = currentStorage();
      if (!targetStorage) return [];
      try {
        var raw = targetStorage.getItem(key(sessionId));
        if (!current()) return [];
        var rows = raw ? JSON.parse(raw) : [];
        return current() && Array.isArray(rows) ? rows : [];
      } catch (error) {
        diagnostic('storage_read_failed', { sessionId: String(sessionId || ''), error: String(error && error.message || error) });
        return [];
      }
    }

    function write(sessionId, rows) {
      var targetStorage = currentStorage();
      if (!targetStorage) return false;
      try {
        if (rows.length) targetStorage.setItem(key(sessionId), JSON.stringify(rows));
        else targetStorage.removeItem(key(sessionId));
        return current();
      } catch (error) {
        if (!storageFailureReported) {
          storageFailureReported = true;
          diagnostic('storage_unavailable', { sessionId: String(sessionId || ''), error: String(error && error.message || error) });
        }
        return false;
      }
    }

    function setRestoreSlot(sessionId, entry) {
      var targetStorage = currentStorage();
      if (!targetStorage || !entry) return false;
      try {
        targetStorage.setItem(restoreKey(sessionId), JSON.stringify(entry));
        return current();
      } catch (error) {
        if (!storageFailureReported) {
          storageFailureReported = true;
          diagnostic('storage_unavailable', { sessionId: String(sessionId || ''), error: String(error && error.message || error) });
        }
        return false;
      }
    }

    function getRestoreSlot(sessionId) {
      var targetStorage = currentStorage();
      if (!targetStorage) return null;
      try {
        var raw = targetStorage.getItem(restoreKey(sessionId));
        if (!current()) return null;
        var value = raw ? JSON.parse(raw) : null;
        return current() ? value : null;
      } catch (_) { return null; }
    }

    function emit(sessionId) {
      if (!current()) return;
      var snapshot = list(sessionId);
      if (!current()) return;
      var currentListeners = listeners.slice();
      for (var i = 0; i < currentListeners.length; i += 1) {
        if (!current()) return;
        currentListeners[i](String(sessionId || ''), snapshot);
      }
      if (current() && typeof options.onChange === 'function') options.onChange(String(sessionId || ''), snapshot);
    }

    function list(sessionId) { return current() ? clone(read(sessionId)).map(pausedContinuityEntry) : []; }

    function listPending(sessionId) {
      return list(sessionId).filter(function(entry) {
        return entry.state !== 'acked' && entry.state !== 'acked-pending-echo';
      });
    }

    function append(sessionId, text, attachments, appendOptions) {
      if (!current()) return null;
      appendOptions = appendOptions || {};
      var cleanSessionId = String(sessionId || '');
      var clientMessageId = String(appendOptions.clientMessageId || createId());
      if (!cleanSessionId || !clientMessageId) return null;
      var rows = read(cleanSessionId);
      if (!current()) return null;
      var existingIndex = -1;
      for (var i = 0; i < rows.length; i += 1) {
        if (String(rows[i].clientMessageId) === clientMessageId) { existingIndex = i; break; }
      }
      if (existingIndex >= 0 && !continuityMatches(rows[existingIndex])) return null;
      if (continuityEnabled && !continuityKeyValid) return null;
      var createdAt = existingIndex >= 0 ? Number(rows[existingIndex].createdAt || now()) : Number(now());
      var entry = Object.assign({}, existingIndex >= 0 ? rows[existingIndex] : {}, {
        clientMessageId: clientMessageId,
        sessionId: cleanSessionId,
        text: String(text || ''),
        attachments: clone(attachmentRefs(attachments)),
        createdAt: createdAt,
        attempts: existingIndex >= 0 ? Number(rows[existingIndex].attempts || 0) : 0,
        lastAttemptAt: existingIndex >= 0 ? Number(rows[existingIndex].lastAttemptAt || 0) : 0,
        state: 'pending',
        stateReason: '',
        deliveryConfirmedAt: 0,
      });
      if (continuityEnabled) entry.privateContinuityKey = privateContinuityKey;
      if (existingIndex >= 0) rows[existingIndex] = entry;
      else rows.push(entry);
      while (rows.length > maxEntries) {
        var evictIndex = rows.findIndex(function(row) { return continuityMatches(row) && row.state === 'acked'; });
        if (evictIndex < 0) {
          evictIndex = rows.findIndex(continuityMatches);
          if (evictIndex < 0) return null;
          setRestoreSlot(cleanSessionId, rows[evictIndex]);
          diagnostic('unacked_capacity_evict', { sessionId: cleanSessionId, clientMessageId: rows[evictIndex].clientMessageId });
        }
        rows.splice(evictIndex, 1);
      }
      if (!write(cleanSessionId, rows)) return null;
      if (!current()) return null;
      emit(cleanSessionId);
      return current() ? clone(entry) : null;
    }

    function update(sessionId, clientMessageId, updater) {
      if (!current()) return false;
      var rows = read(sessionId);
      if (!current()) return false;
      var changed = false;
      for (var i = 0; i < rows.length; i += 1) {
        if (String(rows[i].clientMessageId) !== String(clientMessageId || '')) continue;
        if (!continuityMatches(rows[i])) return false;
        updater(rows[i], rows, i);
        changed = true;
        break;
      }
      if (!changed || !current() || !write(sessionId, rows) || !current()) return false;
      emit(sessionId);
      return current();
    }

    // The ack deadline used to be a value checked only when something
    // ELSE ran drainPromptOutboxes -- with no timer of its own, a send lost on a half-open
    // socket showed "Sending" forever (or until the next unrelated drain call), where
    // scheduleRetry used to retry it. One timer per session, armed to the LATEST deadline;
    // fires expireAckDeadlines(sessionId), which emits only when a row actually expired.
    var ackTimers = {};
    function armAckDeadlineTimer(sessionId, deadlineMs) {
      if (!current()) return false;
      var cleanSessionId = String(sessionId || '');
      if (!cleanSessionId) return false;
      if (Object.prototype.hasOwnProperty.call(ackTimers, cleanSessionId)) {
        clearTimer(ackTimers[cleanSessionId]);
        if (!current()) return false;
      }
      var timer = setTimer(function() {
        if (!current()) return;
        if (Object.prototype.hasOwnProperty.call(ackTimers, cleanSessionId) && ackTimers[cleanSessionId] === timer) delete ackTimers[cleanSessionId];
        expireAckDeadlines(cleanSessionId);
      }, Math.max(0, Number(deadlineMs) || 0) + 100);
      if (!current()) { clearTimer(timer); return false; }
      ackTimers[cleanSessionId] = timer;
      return true;
    }

    function markInflight(sessionId, clientMessageId, markOptions) {
      if (!current()) return false;
      markOptions = markOptions || {};
      var deadlineMs = Math.max(0, Number(markOptions.ackDeadlineMs == null ? ACK_DEADLINE_MS : markOptions.ackDeadlineMs));
      var changed = update(sessionId, clientMessageId, function(entry) {
        entry.state = 'inflight';
        entry.stateReason = '';
        entry.attempts = Number(entry.attempts || 0) + 1;
        entry.lastAttemptAt = Number(now());
        entry.ackDeadlineAt = Number(now()) + deadlineMs;
        entry.attemptEpoch = processEpoch;
      });
      if (changed && current()) armAckDeadlineTimer(sessionId, deadlineMs);
      return changed && current();
    }

    // (function-size ratchet): the waiting/TTL + retry-scheduling helpers, extracted into
    // ONE factory that closes over this outbox's storage, timers and process epoch. Same functions,
    // same behaviour — the nine names below are exactly the ones the returned API re-exports.
    var {
      isStaleInflight, touchAckDeadline, expireAckDeadlines, markWaiting,
      backoff, schedule, scheduleRetry, parkUntilSignal, releasePark,
    } = createWaitingTtl();

    function createWaitingTtl() {
      // A row with no attemptEpoch (written by a pre-epoch client) counts as stale too.
      function isStaleInflight(entry) {
        return entry.state === 'inflight' && entry.attemptEpoch !== processEpoch;
      }

      // Extends every inflight row of this session's ackDeadlineAt — called when a WS
      // frame proves the transport for this session is alive, so a slow-but-live turn doesn't
      // get its inflight prompt falsely bounced to 'unconfirmed'.
      function touchAckDeadline(sessionId, touchOptions) {
        if (!current()) return false;
        touchOptions = touchOptions || {};
        var deadlineMs = Math.max(0, Number(touchOptions.ackDeadlineMs == null ? ACK_DEADLINE_MS : touchOptions.ackDeadlineMs));
        var rows = read(sessionId);
        if (!current()) return false;
        var changed = false;
        for (var i = 0; i < rows.length; i += 1) {
          if (!continuityMatches(rows[i])) continue;
          if (rows[i].state !== 'inflight') continue;
          rows[i].ackDeadlineAt = Number(now()) + deadlineMs;
          changed = true;
        }
        if (!changed || !current() || !write(sessionId, rows) || !current()) return false;
        emit(sessionId);
        if (current()) armAckDeadlineTimer(sessionId, deadlineMs);
        return current();
      }

      // Moves every SAME-EPOCH inflight row of this session past its ackDeadlineAt to
      // 'unconfirmed' (stateReason 'ack_deadline'), reusing markUnconfirmed per row. Entries
      // persisted before this version carry no ackDeadlineAt -- treated as already expired the
      // first time this runs, rather than pending forever. A DIFFERENT-epoch inflight row is
      // never expired here -- it is stale (the process that sent it died), and
      // scheduleRetry/drainOnce replay it once instead.
      function expireAckDeadlines(sessionId, expireOptions) {
        if (!current()) return false;
        expireOptions = expireOptions || {};
        var currentNow = Number(expireOptions.now == null ? now() : expireOptions.now);
        var rows = read(sessionId);
        if (!current()) return false;
        var expiredIds = rows.filter(function(entry) {
          if (!continuityMatches(entry)) return false;
          if (entry.state !== 'inflight' || entry.attemptEpoch !== processEpoch) return false;
          var deadline = Number.isFinite(entry.ackDeadlineAt) ? entry.ackDeadlineAt : -Infinity;
          return currentNow >= deadline;
        }).map(function(entry) { return entry.clientMessageId; });
        var changed = false;
        expiredIds.forEach(function(clientMessageId) {
          if (!current()) return;
          if (markUnconfirmed(sessionId, clientMessageId, 'ack_deadline')) changed = true;
        });
        return current() && changed;
      }

      // "kept, will send when the session can take it". The reason code is kept on
      // the row (waitReason) so the Conv composer can show a one-line why; the state makes the
      // row re-selectable by every drain and exempt from autoRetryWindowMs.
      function markWaiting(sessionId, clientMessageId, reason) {
        if (!current()) return false;
        return update(sessionId, clientMessageId, function(entry) {
          entry.state = 'waiting';
          entry.stateReason = '';
          entry.waitReason = String(reason || 'waiting');
        });
      }

      function backoff(attempts) {
        if (sharedDelayFor) {
          return sharedDelayFor(Math.max(1, Number(attempts || 1)), null, baseMs, capMs);
        }
        var raw = Math.min(capMs, baseMs * Math.pow(factor, Math.max(0, Number(attempts || 1) - 1)));
        var spread = raw * jitter;
        return Math.max(0, Math.round(raw - spread + (random() * spread * 2)));
      }

      function schedule(sessionId, controls, attempts) {
        if (!current() || !controls || typeof controls.send !== 'function') return false;
        if (parked[sessionId]) return;
        if (Object.prototype.hasOwnProperty.call(timers, sessionId)) {
          clearTimer(timers[sessionId]);
          if (!current()) return false;
        }
        var delay = backoff(attempts);
        if (!current()) return false;
        var timer = setTimer(function() {
          if (!current()) return;
          if (Object.prototype.hasOwnProperty.call(timers, sessionId) && timers[sessionId] === timer) delete timers[sessionId];
          drain(sessionId, controls);
        }, delay);
        if (!current()) { clearTimer(timer); return false; }
        timers[sessionId] = timer;
        return true;
      }

      function scheduleRetry(sessionId, controls) {
        if (!current()) return false;
        if (parked[sessionId]) return false;
        // A SAME-epoch 'inflight' row already has an ackDeadlineAt racing it forward --
        // re-selecting it here was the successful-send-races-its-own-retry bug. A
        // DIFFERENT-epoch 'inflight' row is stale (its sender died) and is replayed like pending.
        var rows = read(sessionId);
        if (!current()) return false;
        var entry = rows.find(function(row) {
          return continuityMatches(row) && (row.state === 'pending' || isStaleInflight(row));
        });
        if (!entry) return false;
        schedule(sessionId, controls, Number(entry.attempts || 1));
        return current();
      }

      function parkUntilSignal(sessionId, controls) {
        if (!current()) return false;
        var cleanSessionId = String(sessionId || '');
        if (!cleanSessionId) return false;
        if (Object.prototype.hasOwnProperty.call(timers, cleanSessionId)) clearTimer(timers[cleanSessionId]);
        if (!current()) return false;
        delete timers[cleanSessionId];
        parked[cleanSessionId] = controls || parked[cleanSessionId] || null;
        return true;
      }

      function releasePark(sessionId, controls) {
        if (!current()) return false;
        var cleanSessionId = String(sessionId || '');
        if (!Object.prototype.hasOwnProperty.call(parked, cleanSessionId)) return false;
        var parkedControls = controls || parked[cleanSessionId];
        delete parked[cleanSessionId];
        return scheduleRetry(cleanSessionId, parkedControls);
      }

      return {
        isStaleInflight: isStaleInflight, touchAckDeadline: touchAckDeadline,
        expireAckDeadlines: expireAckDeadlines, markWaiting: markWaiting,
        backoff: backoff, schedule: schedule, scheduleRetry: scheduleRetry,
        parkUntilSignal: parkUntilSignal, releasePark: releasePark,
      };
    }

    // The server keeps no prompt text (payload-minimized envelopes), so once
    // ack'd, the ONLY durable copy of this prompt's text is the WS echo that lands in
    // the rendered history. Deleting the entry here — as this used to do — meant a
    // replace-mode history page that arrived before that echo (or dropped it, see
    // resetHistoryProjectionInPlace) erased the prompt unrecoverably. Keep the entry as
    // a normal-looking "sent" ghost (state 'acked-pending-echo') until
    // reconcileOutboxAgainstHistory proves the durable echo is present in the
    // currently rendered store, or the 7-day TTL below archives it.
    function ack(sessionId, clientMessageId, evidence) {
      if (!current()) return false;
      evidence = evidence || {};
      if (truthEnabled()) {
        if (!isDurableEvidence(evidence)) return false;
      } else if (String(evidence.status || '') !== 'sent'
        || String(evidence.reason || '') !== 'durable_user_message_appended') return false;
      return update(sessionId, clientMessageId, function(entry) {
        entry.state = 'acked-pending-echo';
        entry.stateReason = '';
        entry.ackedAt = Number(now());
        // The server's identity for the stored row (v2 hashes the client id away), so a ghost
        // re-created after a reload can still be paired with that row.
        if (evidence.turnId) entry.durableTurnId = String(evidence.turnId);
      });
    }

    function fail(sessionId, clientMessageId, reason, retryable) {
      if (!current()) return false;
      return update(sessionId, clientMessageId, function(entry) {
        entry.state = retryable ? 'pending' : 'failed';
        entry.stateReason = String(reason || 'submission_failed');
        if (!retryable) setRestoreSlot(sessionId, entry);
      });
    }

    // The drain copies a row's
    // viewing-machine images to the session's owning machine and rewrites the attachments to the
    // OWNER's paths, so a later redrain of the same row never copies twice. Same field set the
    // append path stores (attachmentRefs drops an in-memory blob, never a ref field).
    function updateAttachments(sessionId, clientMessageId, attachments) {
      if (!current()) return false;
      return update(sessionId, clientMessageId, function(entry) {
        entry.attachments = clone(attachmentRefs(attachments));
      });
    }

    function markQueued(sessionId, clientMessageId) {
      if (!current()) return false;
      return update(sessionId, clientMessageId, function(entry) {
        entry.state = 'queued';
        entry.stateReason = '';
      });
    }

    function markUnconfirmed(sessionId, clientMessageId, reason) {
      if (!current()) return false;
      return update(sessionId, clientMessageId, function(entry) {
        entry.state = 'unconfirmed';
        entry.stateReason = String(reason || 'delivery_unconfirmed');
      });
    }

    // Cancel removes a NOT-in-flight row and returns it, so the caller can put the
    // text back in the composer. An in-flight row is already on the wire and is never removed.
    function cancel(sessionId, clientMessageId) {
      if (!current()) return null;
      var rows = read(sessionId);
      if (!current()) return null;
      var index = -1;
      for (var i = 0; i < rows.length; i += 1) {
        if (String(rows[i].clientMessageId) === String(clientMessageId || '')) { index = i; break; }
      }
      if (index < 0) return null;
      if (!continuityMatches(rows[index])) return null;
      if (rows[index].state === 'inflight') return null;
      var removed = rows[index];
      var next = rows.slice(0, index).concat(rows.slice(index + 1));
      if (!write(sessionId, next) || !current()) return null;
      emit(sessionId);
      return current() ? clone(removed) : null;
    }

    // Every session that still holds a deliverable row, for the generic drain. The scoped
    // storage proxy has no key()/length, so a storage enumeration is used only when the backing
    // store exposes one; the in-page `seenSessions` set always participates.
    function sessionsWithRows() {
      if (!current()) return [];
      var ids = [];
      function add(id) { if (id && ids.indexOf(id) < 0) ids.push(id); }
      var targetStorage = currentStorage();
      try {
        if (targetStorage && typeof targetStorage.length === 'number' && typeof targetStorage.key === 'function') {
          for (var i = 0; i < targetStorage.length; i += 1) {
            var name = targetStorage.key(i);
            if (typeof name !== 'string' || name.indexOf(keyPrefix) !== 0) continue;
            var rest = name.slice(keyPrefix.length);
            if (rest.slice(-'.restore'.length) === '.restore') continue;
            add(rest);
          }
        }
      } catch (_) { /* expected: an unreadable store simply contributes no names */ }
      Object.keys(seenSessions).forEach(add);
      if (!current()) return [];
      return ids.filter(function(id) {
        return list(id).some(function(row) {
          return row.state !== 'acked' && row.state !== 'acked-pending-echo';
        });
      });
    }

    function reconcile(sessionId, durableUuids, reconcileOptions) {
      if (!current()) return { acked: [], archived: [] };
      reconcileOptions = reconcileOptions || {};
      durableUuids = durableUuids instanceof Set ? durableUuids : new Set(durableUuids || []);
      var currentNow = Number(reconcileOptions.now == null ? now() : reconcileOptions.now);
      var rows = read(sessionId);
      if (!current()) return { acked: [], archived: [] };
      var next = [];
      var acked = [];
      var archived = [];
      var changed = false;
      for (var i = 0; i < rows.length; i += 1) {
        var entry = rows[i];
        if (!continuityMatches(entry)) {
          next.push(entry);
          continue;
        }
        var entryId = String(entry.clientMessageId || '');
        if (entryId && (durableUuids.has(entryId)
          || (entry.durableTurnId && durableUuids.has(String(entry.durableTurnId))))) {
          acked.push(entryId);
          changed = true;
          continue;
        }
        var isGhostTtlCandidate = entry.state === 'acked-pending-echo';
        // A 'waiting' row that outlives the failed TTL is retired to 'failed' with
        // its text restorable — never silently dropped, and never left waiting forever. It is
        // kept as a visible 'failed' row for this pass; a later reconcile archives it.
        if (entry.state === 'waiting'
          && currentNow - Number(entry.createdAt || 0) > failedTtlMs) {
          entry.state = 'failed';
          entry.stateReason = WAITING_EXPIRED_REASON;
          if (setRestoreSlot(sessionId, entry)) changed = true;
          diagnostic('waiting_entry_expired', { sessionId: String(sessionId || ''), clientMessageId: entryId });
        }
        if ((entry.state === 'failed' || isGhostTtlCandidate)
          && currentNow - Number((isGhostTtlCandidate && entry.ackedAt) || entry.createdAt || 0) > failedTtlMs
          && entry.stateReason !== WAITING_EXPIRED_REASON) {
          setRestoreSlot(sessionId, entry);
          archived.push(entryId);
          changed = true;
          diagnostic(
            isGhostTtlCandidate ? 'acked_pending_echo_archived' : 'failed_entry_archived',
            { sessionId: String(sessionId || ''), clientMessageId: entryId }
          );
          continue;
        }
        if (entry.state === 'failed' && !entry.verifiedAbsentAt) {
          entry.verifiedAbsentAt = currentNow;
          changed = true;
        }
        next.push(entry);
      }
      if (changed && write(sessionId, next)) emit(sessionId);
      return current() ? { acked: acked, archived: archived } : { acked: [], archived: [] };
    }

    function retry(sessionId, clientMessageId) {
      if (!current()) return false;
      return update(sessionId, clientMessageId, function(entry) {
        entry.state = 'pending';
        entry.stateReason = '';
      });
    }

    function restore(sessionId, clientMessageId) {
      if (!current()) return null;
      var rows = read(sessionId);
      if (!current()) return null;
      for (var i = 0; i < rows.length; i += 1) {
        if (!current()) return null;
        if (String(rows[i].clientMessageId) !== String(clientMessageId || '')) continue;
        if (!continuityMatches(rows[i])) return null;
        if (!setRestoreSlot(sessionId, rows[i]) || !current()) return null;
        return current() ? clone(rows[i]) : null;
      }
      return null;
    }

    function dismiss(sessionId, clientMessageId) {
      if (!current()) return false;
      var rows = read(sessionId);
      if (!current()) return false;
      var next = rows.filter(function(entry) { return String(entry.clientMessageId) !== String(clientMessageId || ''); });
      if (next.length !== rows.length) {
        var target = rows.find(function(entry) { return String(entry.clientMessageId) === String(clientMessageId || ''); });
        if (target && !continuityMatches(target)) return false;
      }
      if (next.length === rows.length) return false;
      if (!write(sessionId, next)) return false;
      if (!current()) return false;
      emit(sessionId);
      return current();
    }

    async function drainOnce(sessionId, controls) {
      if (!current()) return [];
      controls = controls || {};
      if (typeof controls.send !== 'function') return [];
      // A 'pending' row transports normally. A SAME-epoch 'inflight' row is already
      // in flight in THIS process, awaiting its own ackDeadlineAt -- not a fresh send. A
      // DIFFERENT-epoch 'inflight' row is stale (its process died mid-send) and is replayed
      // exactly once, like pending.
      var storedRows = read(sessionId);
      if (!current()) return [];
      // A 'waiting' row is re-selected by every drain; it is exempt from the
      // automatic-retry window (that window is what silently retired a long-outage row before).
      var rows = storedRows.filter(function(entry) {
        return continuityMatches(entry)
          && (entry.state === 'pending' || entry.state === 'waiting' || isStaleInflight(entry));
      });
      if (!current()) return [];
      var results = [];
      for (var i = 0; i < rows.length; i += 1) {
        if (!current()) return [];
        var entry = rows[i];
        if (entry.state !== 'waiting' && Number(now()) - Number(entry.createdAt || 0) > retryWindow) {
          markUnconfirmed(sessionId, entry.clientMessageId, 'retry_window_expired');
          continue;
        }
        if (!markInflight(sessionId, entry.clientMessageId) || !current()) return [];
        var result;
        try { result = await controls.send(clone(entry)); }
        catch (error) { result = { ok: false, error: String(error && error.message || error) }; }
        if (!current()) return [];
        results.push(result);
        if (result === false || (result && result.ok === false)) {
          // A controls result marked `waiting` is "kept, will send when the
          // session can take it" — never a terminal failure. Everything else follows the
          // existing retryable/non-retryable rule.
          if (result && result.waiting === true) {
            markWaiting(sessionId, entry.clientMessageId, result.reason || 'waiting');
          } else {
            fail(
              sessionId,
              entry.clientMessageId,
              result && (result.error || result.reason) || 'transport_unavailable',
              !(result && result.retryable === false),
            );
          }
          if (result && (result.parkUntilSignal === true || result.reason === 'session_busy')) {
            if (!current()) return [];
            parkUntilSignal(sessionId, controls);
          }
        }
        if (!current()) return [];
        var latest = read(sessionId).find(function(row) {
          return String(row.clientMessageId) === String(entry.clientMessageId);
        });
        if (!current()) return [];
        // Only reschedule when fail() put the row back to 'pending' -- a successful
        // send leaves it 'inflight', owned by its ackDeadlineAt, not this retry loop.
        if (latest && latest.state === 'pending') {
          schedule(sessionId, controls, Number(latest.attempts || 1));
        }
        break;
      }
      return current() ? results : [];
    }

    async function drain(sessionId, controls) {
      if (!current()) return [];
      var cleanSessionId = String(sessionId || '');
      if (Object.prototype.hasOwnProperty.call(draining, cleanSessionId)) return current() ? draining[cleanSessionId] : [];
      var pending = drainOnce(cleanSessionId, controls);
      if (!current()) return [];
      draining[cleanSessionId] = pending;
      try {
        var result = await pending;
        return current() ? result : [];
      } finally {
        if (Object.prototype.hasOwnProperty.call(draining, cleanSessionId) && draining[cleanSessionId] === pending) delete draining[cleanSessionId];
      }
    }

    function onChange(listener) {
      if (!current() || typeof listener !== 'function') return function() {};
      listeners.push(listener);
      return function() { listeners = listeners.filter(function(item) { return item !== listener; }); };
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      Object.keys(timers).forEach(function(sessionId) { clearTimer(timers[sessionId]); });
      Object.keys(ackTimers).forEach(function(sessionId) { clearTimer(ackTimers[sessionId]); });
      timers = {};
      ackTimers = {};
      listeners = [];
      parked = {};
      draining = {};
    }

    return {
      append: append,
      list: list,
      listPending: listPending,
      markInflight: markInflight,
      touchAckDeadline: touchAckDeadline,
      expireAckDeadlines: expireAckDeadlines,
      ack: ack,
      fail: fail,
      markQueued: markQueued,
      updateAttachments: updateAttachments,
      markWaiting: markWaiting,
      cancel: cancel,
      sessionsWithRows: sessionsWithRows,
      markUnconfirmed: markUnconfirmed,
      reconcile: reconcile,
      retry: retry,
      restore: restore,
      dismiss: dismiss,
      drain: drain,
      scheduleRetry: scheduleRetry,
      parkUntilSignal: parkUntilSignal,
      releasePark: releasePark,
      onChange: onChange,
      dispose: dispose,
      isCurrent: current,
      getRestoreSlot: getRestoreSlot,
      backoff: backoff,
    };
  }

  return {
    createPromptOutbox: createPromptOutbox,
    isDurableEvidence: isDurableEvidence,
    DEFAULTS: DEFAULTS,
    STATES: STATES,
    OUTBOX_PRESENTATION: OUTBOX_PRESENTATION,
    ACK_DEADLINE_MS: ACK_DEADLINE_MS,
    WAITING_EXPIRED_REASON: WAITING_EXPIRED_REASON,
  };
});

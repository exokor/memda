(function(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PromptSubmissionClient = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function() {
  'use strict';

  var TERMINAL = new Set(['sent', 'needs_attention', 'blocked', 'failed']);
  // The closed vocabulary the server publishes next to a
  // terminal status. `retry` repeats the SAME admitted request, `resend` is an explicit
  // new attempt, `review` restores the preserved prompt and needs a confirmation, and
  // `none` means the user has nothing to do here.
  var RECOVERY_ACTIONS = new Set(['retry', 'resend', 'review', 'none']);
  var DEFAULT_INACTIVITY_MS = 20000;
  var LEGACY_DEADLINE_MS = 12000;
  var DEFAULT_ATTENTION_MS = 600000;
  // The bound on same-id
  // re-transmits of an unsettled, non-memda frame. A re-send replays the ORIGINAL
  // clientMessageId (plus `dup:true`), and the box receipt store already replays the first
  // verdict for that id, so a bounded re-send can never double-deliver.
  var MAX_RETRANSMITS = 3;
  // The statuses/reasons whose
  // prose the box-overload decoration may replace. Deliberately the delivery-CONFIRMATION path only —
  // a genuine transport failure keeps its own, more specific message ("Not sent. The connection is
  // unavailable.") instead of being re-worded as slow.
  var PARKED_OVERLOAD_REASONS = new Set(['no_signal', 'no_acceptance_signal', 'confirmation_window_expired']);

  // The page's overload lookup (public/js/core/box-load.js, loaded as the CtmBoxLoad global). Read at
  // CALL time, never captured at eval time, so load order cannot matter. Absent -> null: no decoration.
  function defaultDecorateOverload(record) {
    var hook = typeof globalThis !== 'undefined' ? globalThis.CtmBoxLoad : null;
    return hook && typeof hook.decorateSubmission === 'function' ? hook.decorateSubmission(record) : null;
  }

  function fallbackId() {
    return 'prompt-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
  }

  function classifySessionType(value) {
    var candidate = value && value.meta ? value.meta : (value || {});
    return String(candidate.type || candidate.agentType || candidate.sessionType || '').toLowerCase();
  }

  // Never invent an action from prose, and never let an unrecognized value grant a
  // resend. A frame the current server produced always carries one of the four; a frame
  // with no usable verdict is a legacy frame, so the historical `retryable: true`
  // verdict keeps its old same-ID meaning and anything else is conservative: review
  // restores the preserved prompt and requires an explicit confirmation before a
  // possible duplicate, and can never mint a fresh id on its own.
  function normalizeRecoveryAction(value, retryable) {
    var clean = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (RECOVERY_ACTIONS.has(clean)) return clean;
    return retryable === true ? 'retry' : 'review';
  }

  function createManager(options) {
    options = options || {};
    var records = new Map();
    var disposed = false;
    var setTimer = typeof options.setTimer === 'function' ? options.setTimer : setTimeout;
    var clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : clearTimeout;
    var timeoutMs = Math.max(100, Number(options.timeoutMs || DEFAULT_INACTIVITY_MS));
    var legacyTimeoutMs = Math.max(100, Number(options.legacyTimeoutMs || LEGACY_DEADLINE_MS));
    var attentionMs = Math.max(timeoutMs, Number(options.attentionMs || DEFAULT_ATTENTION_MS));
    // the same-id re-transmit budget, overridable by tests. An explicit non-integer or
    // negative value is refused rather than coerced — the default is the only other state.
    var maxRetransmits = Number.isInteger(options.maxRetransmits) && options.maxRetransmits >= 0
      ? options.maxRetransmits : MAX_RETRANSMITS;
    var createId = options.createId || function() {
      return typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : fallbackId();
    };
    // where the honest-slow-send wording comes from. Injected by tests; on the page it is
    // the CtmBoxLoad global. It may return a value or a promise, and may return nothing at all.
    var decorateOverload = typeof options.decorateOverload === 'function' ? options.decorateOverload : defaultDecorateOverload;
    // One replacement per original: the gesture is idempotent, so a double click (or a
    // second UI affordance reaching the same original) returns the successor it already
    // started instead of minting a second id. Never published: publicRecord must not
    // expose a live record object.
    var successors = new Map();
    // the reentrancy fence. The entry is acquired BEFORE any caller-supplied
    // callback can run (createId, publish/onChange, getSessionType, transport), so a callback
    // that re-enters resend() for the SAME original while the first call is still executing --
    // a synchronous double gesture, or a publish-driven UI re-render -- joins the operation
    // already in flight instead of minting a second identity. It is released on every exit
    // that did not register a successor.
    var operations = new Map();

    function isCurrent() {
      if (disposed) return false;
      if (typeof options.isCurrent !== 'function') return true;
      try {
        if (options.isCurrent() === true && !disposed) return true;
      } catch (_) {
        dispose();
        return false; // expected: predicate errors fail closed and revoke this manager's scope
      }
      dispose();
      return false;
    }

    function neutralResult() {
      return { ok: false, status: 'needs_attention', reason: 'private_scope_changed' };
    }

    function clearRecordTimers(record) {
      if (record.timer !== null && record.timer !== undefined) clearTimer(record.timer);
      if (record.attentionTimer !== null && record.attentionTimer !== undefined) clearTimer(record.attentionTimer);
      record.timer = null;
      record.attentionTimer = null;
    }

    function eraseRecord(record) {
      clearRecordTimers(record);
      records.delete(record.clientMessageId);
      successors.delete(record.clientMessageId);
      operations.delete(record.clientMessageId);
      // A retired record must not stay reachable through another record's supersession link:
      // the successor map is a live-object map, never a graveyard of erased records.
      successors.forEach(function(candidate, originalId) {
        if (candidate === record) successors.delete(originalId);
      });
      record.clientMessageId = '';
      record.sessionId = '';
      record.text = '';
      record.attachments = [];
      record.source = '';
      record.reason = '';
      record.message = '';
      record.signal = '';
      record.status = '';
      record.recoveryAction = 'none';
      record.supersedesClientMessageId = '';
      // a retired record must not stay reachable through the replay frame it kept.
      record.frame = null;
      record.retransmits = 0;
      record.alarmed = false;
      record.retryable = false;
      record.lateConfirmationReported = false;
      // a retired record must not keep, or stay reachable through, the box-overload flag.
      record.boxOverloaded = null;
      record.settled = true;
      record.resolve = null;
      record.promise = null;
    }

    function denyRecord(record) {
      if (!record) return neutralResult();
      var resolve = record.resolve;
      record.settled = true;
      eraseRecord(record);
      if (typeof resolve === 'function') resolve(neutralResult());
      return neutralResult();
    }

    function guardRecord(record) {
      if (!isCurrent() || !record || records.get(record.clientMessageId) !== record) {
        denyRecord(record);
        return false;
      }
      return true;
    }

    function guardedCallback(callback, thisArg, args, record) {
      if (!isCurrent()) { if (record) denyRecord(record); return { current: false }; }
      var value;
      try {
        value = callback.apply(thisArg, args);
      } catch (error) {
        var currentAfterThrow = isCurrent();
        if (!currentAfterThrow && record) denyRecord(record);
        throw error;
      }
      if (!isCurrent()) { if (record) denyRecord(record); return { current: false, value: value }; }
      return { current: true, value: value };
    }

    function publicRecord(record) {
      var copy = Object.assign({}, record);
      delete copy.promise;
      delete copy.resolve;
      delete copy.timer;
      delete copy.attentionTimer;
      delete copy.settled;
      return copy;
    }

    function publish(record) {
      if (!guardRecord(record)) return false;
      if (typeof options.onChange === 'function') {
        var result = guardedCallback(options.onChange, null, [publicRecord(record)], record);
        if (!result.current) return false;
      }
      return guardRecord(record);
    }

    // WORDS ONLY. A submission for a session on an overloaded box swaps its
    // message for the honest sentence and carries the flag the queue chip reads (record.boxOverloaded).
    // Status, timers, retransmits and the pending-on-timeout rule are untouched, the lookup is
    // fire-and-forget, and a missing/throwing/never-resolving lookup leaves today's wording in place.
    function decorateParkedOverload(record) {
      if (!record || typeof decorateOverload !== 'function') return;
      try {
        var result = decorateOverload(publicRecord(record));
        if (!result || typeof result.then !== 'function') { applyOverloadWords(record, result); return; }
        result.then(function(decorated) {
          try { applyOverloadWords(record, decorated); }
          catch (_) { return; /* expected: advisory wording; a failing repaint must not surface */ }
        }, function() {
          return null; // expected: an unreadable box keeps the record's own message
        });
      } catch (_) {
        // expected: overload wording is advisory — the send path must never fail on it
      }
    }

    function applyOverloadWords(record, decorated) {
      if (!decorated || !decorated.message) return false;
      if (!guardRecord(record)) return false;
      if (record.status !== 'unconfirmed' && !PARKED_OVERLOAD_REASONS.has(String(record.reason || ''))) return false;
      record.message = String(decorated.message);
      record.boxOverloaded = decorated.boxOverloaded || null;
      return publish(record);
    }

    function finish(record, patch) {
      if (!record || record.settled) return record;
      Object.assign(record, patch || {});
      if (record.status !== 'sent') record.alarmed = true;
      // A record that settles into a terminal failure owns its recovery policy, even when
      // the settling path (a transport failure or an inactivity deadline) has no server
      // frame to copy it from.
      if (record.status === 'sent') record.recoveryAction = 'none';
      else if (TERMINAL.has(record.status)) {
        record.recoveryAction = usableRecoveryAction(patch && patch.recoveryAction, record.retryable === true);
      }
      record.settled = true;
      clearRecordTimers(record);
      if (!publish(record)) return record;
      record.resolve(publicRecord(record));
      // the settled-uncertain delivery gets the same honest-words pass as the unconfirmed
      // park, restricted to the confirmation path so a real transport failure keeps its own message.
      if (record.status === 'needs_attention') decorateParkedOverload(record);
      return record;
    }

    function usableRecoveryAction(value, retryable) {
      var clean = typeof value === 'string' ? value.trim().toLowerCase() : '';
      return RECOVERY_ACTIONS.has(clean) ? clean : normalizeRecoveryAction('', retryable);
    }

    function ackTruthEnabled() {
      if (typeof options.isAckTruthEnabled !== 'function') return true;
      var result = guardedCallback(options.isAckTruthEnabled, null, [], null);
      return result.current && result.value !== false;
    }

    function armSubmissionDeadline(record) {
      if (!record || record.settled || !guardRecord(record)) return;
      if (record.timer !== null && record.timer !== undefined) clearTimer(record.timer);
      if (!guardRecord(record)) return;
      var delay = ackTruthEnabled() ? timeoutMs : legacyTimeoutMs;
      if (!guardRecord(record)) return;
      var timer = setTimer(function() {
        if (!guardRecord(record) || record.settled) return;
        record.timer = null;
        if (!ackTruthEnabled()) {
          if (!guardRecord(record)) return;
          finish(record, {
            status: 'needs_attention',
            reason: 'no_acceptance_signal',
            message: 'CTM could not verify that the prompt was accepted. Your text is preserved.',
          });
          return;
        }
        // (iii): while the same-id budget lasts, a silent 20 s is answered with a re-send of
        // the identical frame, not with "Still confirming...". Only once the budget is spent does
        // the record fall through to today's `unconfirmed` path.
        if (retransmit(record, 'silence')) return;
        Object.assign(record, {
          status: 'unconfirmed',
          reason: 'no_signal',
          message: 'Still confirming...',
        });
        if (!publish(record)) return;
        // the honest send. The record keeps its status and its attention cap; only the
        // words change, once the box's own latest sample says the box is overloaded.
        decorateParkedOverload(record);
        if (record.attentionTimer === null || record.attentionTimer === undefined) {
          var attentionTimer = setTimer(function() {
            if (!guardRecord(record) || record.settled) return;
            finish(record, {
              status: 'needs_attention',
              reason: 'confirmation_window_expired',
              retryable: true,
              message: 'Delivery could not be confirmed. The prompt is preserved and safe to retry.',
            });
          }, Math.max(0, attentionMs - timeoutMs));
          if (!guardRecord(record)) { clearTimer(attentionTimer); return; }
          record.attentionTimer = attentionTimer;
          if (attentionTimer && typeof attentionTimer.unref === 'function') {
            attentionTimer.unref();
          }
        }
      }, delay);
      if (!guardRecord(record) || record.settled) { clearTimer(timer); return; }
      record.timer = timer;
      // Same policy as the attention cap: with same-id re-transmits this deadline re-arms up
      // to MAX_RETRANSMITS times, and a pending submission's timers must never pin a Node process.
      if (timer && typeof timer.unref === 'function') timer.unref();
    }

    function retransmit(record, why) {
      // only a live, unsettled, non-memda record with budget left is re-sent, and only
      // through the SAME transport option the first send used. The frame is replayed verbatim,
      // with the original clientMessageId, so the box's receipt store dedupes it.
      if (!guardRecord(record)) return false;
      if (record.settled || !record.frame) return false;
      if (typeof options.transport !== 'function') return false;
      var used = Number(record.retransmits || 0);
      if (used >= maxRetransmits) return false;
      record.retransmits = used + 1;
      var result = guardedCallback(options.transport, null, [Object.assign({}, record.frame, {
        dup: true,
        retransmitReason: String(why).slice(0, 40),
      })], record);
      if (!result.current) return false;
      var sent = result.value;
      // A synchronous refusal is not a delivery: the record stays unsettled for the next trigger,
      // and the spent budget is the only thing this call changed.
      if (sent === false || (sent && sent.ok === false)) return false;
      // Re-arm ONLY the inactivity deadline; the 600 s attention cap is never re-armed.
      armSubmissionDeadline(record);
      return true;
    }

    // The attention cap is
    // absolute from submit. Non-terminal frames re-arm only the 20 s inactivity deadline, never this.
    function armAttentionCap(record) {
      if (!record || record.settled || !guardRecord(record)) return;
      if (record.attentionTimer !== null && record.attentionTimer !== undefined) return;
      var timer = setTimer(function() {
        if (!guardRecord(record) || record.settled) return;
        finish(record, {
          status: 'needs_attention',
          reason: 'confirmation_window_expired',
          retryable: true,
          message: 'Delivery could not be confirmed. The prompt is preserved and safe to retry.',
        });
      }, attentionMs);
      if (!guardRecord(record) || record.settled) { clearTimer(timer); return; }
      record.attentionTimer = timer;
      if (timer && typeof timer.unref === 'function') timer.unref();
    }

    function reconcileTerminal(record, patch) {
      if (!record || !guardRecord(record)) return record;
      if (!record.settled) return finish(record, patch);
      if (record.status === 'sent' && patch && patch.status !== 'sent') return record;
      var lateConfirmation = record.alarmed && patch && patch.status === 'sent' && !record.lateConfirmationReported;
      Object.assign(record, patch || {});
      if (lateConfirmation) {
        record.lateConfirmationReported = true;
        if (typeof options.onLateConfirmation === 'function') {
          var late = guardedCallback(options.onLateConfirmation, null, [publicRecord(record)], record);
          if (!late.current) return record;
        }
      }
      publish(record);
      return record;
    }

    function submit(sessionId, text, submitOptions) {
      submitOptions = submitOptions || {};
      if (!isCurrent()) return Promise.resolve(neutralResult());
      var cleanText = String(text || '');
      var clientMessageId = submitOptions.clientMessageId;
      if (!clientMessageId) {
        var idResult = guardedCallback(createId, null, [], null);
        if (!idResult.current) return Promise.resolve(neutralResult());
        clientMessageId = idResult.value;
      }
      clientMessageId = String(clientMessageId);
      if (!isCurrent()) return Promise.resolve(neutralResult());
      var record = {
        clientMessageId: clientMessageId,
        sessionId: String(sessionId || ''),
        text: cleanText,
        attachments: Array.isArray(submitOptions.attachments) ? submitOptions.attachments.slice() : [],
        source: String(submitOptions.source || 'unknown'),
        status: 'pending',
        reason: '',
        message: 'Sending...',
        signal: '',
        recoveryAction: 'none',
      };
      // Local supersession link: what this new attempt replaces. It is a client
      // bookkeeping field for the queue/UI lanes, never part of the transport frame.
      if (submitOptions.supersedesClientMessageId) {
        record.supersedesClientMessageId = String(submitOptions.supersedesClientMessageId);
      }
      record.promise = new Promise(function(resolve) { record.resolve = resolve; });
      var submissionPromise = record.promise;
      records.set(clientMessageId, record);
      if (!publish(record)) return submissionPromise;

      var type = '';
      if (typeof options.getSessionType === 'function') {
        var typeResult = guardedCallback(options.getSessionType, null, [record.sessionId], record);
        if (!typeResult.current) return submissionPromise;
        type = typeResult.value;
      }
      if (!guardRecord(record)) return submissionPromise;

      function transportFailed(result) {
        if (!guardRecord(record)) return true;
        if (result !== false && (!result || result.ok !== false)) return false;
        finish(record, {
          status: 'needs_attention',
          reason: (result && result.error) || 'transport_unavailable',
          message: (result && result.message) || 'Not sent. The connection is unavailable.',
        });
        return true;
      }

      function transportRejected(error) {
        if (!guardRecord(record)) return true;
        return transportFailed({
          ok: false,
          error: String(error && (error.code || error.message) || 'transport_unavailable'),
          message: 'Not sent. The connection is unavailable.',
        });
      }

      function attachTransportResult(result) {
        if (!result || typeof result.then !== 'function') return false;
        Promise.resolve(result).then(transportFailed, transportRejected);
        return true;
      }

      var sent;
      var asyncSent = false;
      if (type === 'memda') {
        if (typeof options.sendMemda === 'function') {
          var memdaResult = guardedCallback(options.sendMemda, null, [record.sessionId, cleanText, {
            attachments: record.attachments,
            clientMessageId: clientMessageId,
            source: record.source,
          }], record);
          sent = memdaResult.value;
          asyncSent = attachTransportResult(sent);
          if (!memdaResult.current) return submissionPromise;
        } else sent = false;
      } else {
        if (typeof options.transport === 'function') {
          // keep the EXACT frame object this send hands to transport so a later same-id
          // re-transmit can replay it verbatim. Memda records never reach this branch, so they
          // carry neither `frame` nor `retransmits`.
          record.frame = {
            type: 'submit-prompt',
            id: record.sessionId,
            clientMessageId: clientMessageId,
            data: cleanText,
            attachments: record.attachments,
            source: record.source,
          };
          record.retransmits = 0;
          var transportResult = guardedCallback(options.transport, null, [record.frame], record);
          sent = transportResult.value;
          asyncSent = attachTransportResult(sent);
          if (!transportResult.current) return submissionPromise;
        } else sent = false;
      }
      if (!guardRecord(record)) return submissionPromise;
      if (!asyncSent && transportFailed(sent)) return submissionPromise;
      armSubmissionDeadline(record);
      // the cap is absolute from submit, so it is armed here and never re-armed by
      // non-terminal status frames (handleStatus only re-arms the inactivity deadline).
      armAttentionCap(record);
      return submissionPromise;
    }

    function handleStatus(message) {
      if (!isCurrent()) return false;
      var record = records.get(String(message && message.clientMessageId || ''));
      if (!record || !guardRecord(record)) return false;
      var status = String(message.status || 'accepted');
      if (record.settled && !TERMINAL.has(status)) return true;
      if (!record.settled && ackTruthEnabled()) armSubmissionDeadline(record);
      if (!guardRecord(record)) return false;
      var has = function(name) { return Boolean(message) && Object.prototype.hasOwnProperty.call(message, name); };
      var incomingReason = String((message && (message.reason || message.code)) || '');
      var incomingMessage = String((message && message.message) || '');
      var failure = TERMINAL.has(status) && status !== 'sent';
      // A later duplicate frame for the SAME terminal failure often carries only the
      // status (the direct reply and the broadcast race). It must not erase the rich
      // message/reason/recovery verdict the first frame already published.
      var sameFailure = failure && record.settled === true && String(record.status || '') === status;
      var retryable = has('retryable') ? message.retryable === true : (sameFailure && record.retryable === true);
      var recoveryAction = !failure ? 'none'
        : has('recoveryAction') ? normalizeRecoveryAction(message.recoveryAction, retryable)
          : sameFailure ? normalizeRecoveryAction(record.recoveryAction, retryable)
            : normalizeRecoveryAction('', retryable);
      var patch = {
        status: status === 'accepted' ? 'pending' : status,
        reason: sameFailure && !incomingReason ? String(record.reason || '') : incomingReason,
        // Server verdict on whether re-sending the SAME prompt can succeed once
        // the condition clears. Callers use it instead of matching code strings.
        retryable: retryable,
        // A terminal reply without prose must not look in flight or claim a known no-effect
        // outcome when its typed recovery policy requires uncertainty review.
        message: sameFailure && !incomingMessage ? String(record.message || '')
          : incomingMessage || (status === 'sent' ? 'Sent'
          : TERMINAL.has(status) ? (recoveryAction === 'review' ? 'Delivery unconfirmed: ' : 'Prompt not sent: ') + String(message.reason || message.code || status).replace(/_/g, ' ')
            : 'Sending...'),
        signal: String(message.signal || ''),
        // the typed recovery verdict. Exact enum; an unrecognized
        // value never grants a fresh resend.
        recoveryAction: recoveryAction,
      };
      // (ii): a hub relay that reports a terminal failure with `recoveryAction:'retry'` and
      // `signal:'relay'` is the middle hop admitting it did not deliver. While the same-id budget
      // lasts, the answer is a re-send, NOT a terminal verdict: the record stays pending and the
      // caller's promise stays unresolved. Once the budget is spent (or the re-send was refused
      // synchronously) the frame is handled exactly as before, so it becomes terminal.
      var relayRetry = failure && patch.signal === 'relay' && recoveryAction === 'retry';
      if (relayRetry && retransmit(record, 'relay:' + incomingReason)) {
        Object.assign(record, patch, {
          status: 'pending',
          message: 'Sending again...',
          recoveryAction: 'none',
        });
        publish(record);
        return true;
      }
      if (TERMINAL.has(status)) reconcileTerminal(record, patch);
      else {
        Object.assign(record, patch);
        publish(record);
      }
      return true;
    }

    function handleMemdaUser(message) {
      if (!isCurrent()) return false;
      var id = String(message && (message.clientMessageId || message.messageUuid || message.uuid
        || (!ackTruthEnabled() && message.id)) || '');
      var record = records.get(id);
      if (!record || !guardRecord(record)) return false;
      reconcileTerminal(record, { status: 'sent', signal: 'durable_row', message: 'Sent' });
      return true;
    }

    function handleInputDropped(message) {
      if (!isCurrent()) return false;
      var record = records.get(String(message && message.clientMessageId || ''));
      if (!record || !guardRecord(record)) return false;
      reconcileTerminal(record, {
        status: 'needs_attention',
        reason: String(message.reason || 'input_dropped'),
        message: 'The prompt was not delivered. Your text is preserved.',
      });
      return true;
    }

    // a same-ID retry is only ever correct for the server's `retry` verdict --
    // the admitted request is still executable. Every other policy (resend/review/none)
    // must go through resend(), which mints exactly one fresh id on an explicit gesture.
    function retry(clientMessageId) {
      if (!isCurrent()) return Promise.resolve(neutralResult());
      var record = records.get(String(clientMessageId || ''));
      if (!record || !guardRecord(record)) return Promise.resolve(!isCurrent() ? neutralResult() : { ok: false, status: 'failed', reason: 'submission_not_found' });
      if (!TERMINAL.has(record.status) || record.status === 'sent') {
        return Promise.resolve({ ok: false, status: record.status, reason: 'submission_in_flight' });
      }
      var action = normalizeRecoveryAction(record.recoveryAction, record.retryable === true);
      if (action !== 'retry') {
        return Promise.resolve({
          ok: false, status: record.status, reason: 'recovery_action_not_retry', recoveryAction: action,
        });
      }
      return submit(record.sessionId, record.text, {
        attachments: record.attachments,
        source: record.source,
        clientMessageId: record.clientMessageId,
      });
    }

    // the ONE explicit fresh-attempt path. Only a user gesture may call it
    // (nothing here is scheduled, drained or timer-driven), it requires a settled UNSENT
    // original whose server verdict permits a new attempt, and a `review` verdict also
    // requires the caller's explicit confirmation. The id is minted once; text,
    // attachments, source and session are carried over unchanged.
    function resend(clientMessageId, resendOptions) {
      resendOptions = resendOptions || {};
      var confirmUncertain = resendOptions.confirmUncertain === true;
      if (!isCurrent()) return Promise.resolve(neutralResult());
      var originalId = String(clientMessageId || '');
      var record = records.get(originalId);
      if (!record || !guardRecord(record)) {
        return Promise.resolve(!isCurrent() ? neutralResult() : { ok: false, status: 'failed', reason: 'submission_not_found' });
      }
      var started = successors.get(originalId);
      if (started && records.get(started.clientMessageId) === started) return started.promise;
      var inFlight = operations.get(originalId);
      if (inFlight) return inFlight.promise;
      if (!record.settled || record.status === 'sent') {
        return Promise.resolve({ ok: false, status: record.status, reason: 'submission_in_flight' });
      }
      var action = normalizeRecoveryAction(record.recoveryAction, record.retryable === true);
      if (action !== 'resend' && !(action === 'review' && confirmUncertain)) {
        return Promise.resolve({
          ok: false, status: record.status, reason: 'recovery_not_permitted', recoveryAction: action,
        });
      }
      var operation = { released: false, promise: null, resolve: null };
      operation.promise = new Promise(function(resolve) { operation.resolve = resolve; });
      operations.set(originalId, operation);
      function release(result) {
        if (!operation.released) {
          operation.released = true;
          if (operations.get(originalId) === operation) operations.delete(originalId);
          operation.resolve(result);
        }
        return result;
      }
      try {
        var idResult = guardedCallback(createId, null, [], record);
        if (!idResult.current || !idResult.value) return release(neutralResult());
        if (!guardRecord(record)) return release(neutralResult());
        var candidateId = String(idResult.value);
        // The successor must be a NEW identity: the original's own id, or any id already
        // tracked, would overwrite a live record (and silently re-drive a different prompt).
        if (candidateId === originalId || records.has(candidateId)) {
          return release({ ok: false, status: record.status, reason: 'duplicate_client_message_id' });
        }
        var successorPromise = submit(record.sessionId, record.text, {
          attachments: record.attachments,
          source: record.source,
          clientMessageId: candidateId,
          supersedesClientMessageId: originalId,
        });
        // submit() registers and publishes the successor before it returns, so the link is
        // only recorded once the replacement really exists; a denied preflight leaves the
        // original (text, attachments, ids) exactly as it was and frees the fence.
        if (!guardRecord(record)) return release(successorPromise);
        var successor = records.get(candidateId);
        if (!successor || String(successor.supersedesClientMessageId || '') !== originalId) {
          return release(successorPromise);
        }
        successors.set(originalId, successor);
        // One replacement, one promise: the re-entrant gesture and this call resolve to the
        // same successor, and a later gesture gets that successor's own promise back.
        release(successorPromise);
        return successor.promise;
      } catch (error) {
        release({ ok: false, status: 'failed', reason: 'resend_failed' });
        throw error;
      }
    }

    // (i): the reconnect flush. A new socket generation may be the only chance a frame dropped
    // in the middle hop gets another one, so every unsettled non-memda record is re-sent ONCE.
    // Memda records carry no `frame` and are never touched; a settled record has nothing
    // left to deliver. Returns how many frames were actually handed to transport.
    function retransmitUnsettled(why) {
      if (!isCurrent()) return 0;
      var reason = why === undefined || why === null || why === '' ? 'reconnect' : why;
      var sent = 0;
      Array.from(records.values()).forEach(function(record) {
        if (!record || record.settled || !record.frame) return;
        if (retransmit(record, reason)) sent += 1;
      });
      return sent;
    }

    // the ids of the records this page still owns in flight, so the reload normalizer never
    // resets a send the live manager is still tracking.
    function liveClientMessageIds() {
      if (!isCurrent()) return [];
      var ids = [];
      records.forEach(function(record) {
        if (record && !record.settled) ids.push(String(record.clientMessageId || ''));
      });
      return ids;
    }

    function dismiss(clientMessageId) {
      if (!isCurrent()) return false;
      var record = records.get(String(clientMessageId || ''));
      if (!record || !guardRecord(record)) return false;
      clearRecordTimers(record);
      if (!record.settled) {
        record.settled = true;
        record.status = 'dismissed';
        record.reason = 'user_dismissed';
        record.resolve(publicRecord(record));
      }
      if (typeof options.onDismiss === 'function') {
        var dismissed = guardedCallback(options.onDismiss, null, [publicRecord(record)], record);
        if (!dismissed.current) return false;
      }
      records.delete(record.clientMessageId);
      successors.delete(record.clientMessageId);
      clearRecordTimers(record);
      record.clientMessageId = '';
      record.sessionId = '';
      record.text = '';
      record.attachments = [];
      record.source = '';
      record.resolve = null;
      record.promise = null;
      return true;
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      records.forEach(function(record) { denyRecord(record); });
      records.clear();
      operations.forEach(function(operation) {
        if (operation.released) return;
        operation.released = true;
        operation.resolve(neutralResult());
      });
      operations.clear();
      successors.clear();
    }

    var manager = { submit: submit, handleStatus: handleStatus, handleMemdaUser: handleMemdaUser,
      handleInputDropped: handleInputDropped, retry: retry, resend: resend, dismiss: dismiss,
      retransmitUnsettled: retransmitUnsettled, liveClientMessageIds: liveClientMessageIds, dispose: dispose };
    Object.defineProperty(manager, 'records', { enumerable: true, get: function() {
      if (!isCurrent()) records.forEach(function(record) { denyRecord(record); });
      return records;
    } });
    return manager;
  }

  return {
    classifySessionType: classifySessionType,
    createManager: createManager,
    normalizeRecoveryAction: normalizeRecoveryAction,
    RECOVERY_ACTIONS: Array.from(RECOVERY_ACTIONS),
    DEFAULT_INACTIVITY_MS: DEFAULT_INACTIVITY_MS,
    LEGACY_DEADLINE_MS: LEGACY_DEADLINE_MS,
    DEFAULT_ATTENTION_MS: DEFAULT_ATTENTION_MS,
  };
});

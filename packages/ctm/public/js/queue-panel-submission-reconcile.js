(function(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.QueuePanelSubmissionReconcile = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function() {
  'use strict';

  // The same closed recovery vocabulary the server publishes. Send
  // Next reads `lastAttempt.recoveryAction` directly, so this module normalizes
  // independently of the manager: an unrecognized value never grants a fresh id, and a
  // frame with no usable verdict is conservative (review -- restore + explicit confirm).
  var RECOVERY_ACTIONS = new Set(['retry', 'resend', 'review', 'none']);

  function normalizeRecoveryAction(value, retryable) {
    var clean = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (RECOVERY_ACTIONS.has(clean)) return clean;
    return retryable === true ? 'retry' : 'review';
  }

  // The recovery policy a queue item's last failure published, so "Send Next" can
  // never silently repeat an identity the server already refused.
  //   retry / none -> keep the admitted identity (a fresh id would be a second submission)
  //   resend       -> certified no-effect recovery: drop the dead identity, one new attempt
  //   review       -> uncertain: never dispatched, the user confirms first
  // An item with no recorded attempt is an ordinary unsent draft and keeps the historical
  // same-identity behavior.
  function itemRecoveryPolicy(item) {
    var lastAttempt = item && item.lastAttempt;
    if (!lastAttempt) return 'retry';
    return normalizeRecoveryAction(lastAttempt.recoveryAction, lastAttempt.retryable === true);
  }

  function positiveTimestamp(value, fallback) {
    var timestamp = Number(value);
    if (Number.isFinite(timestamp) && timestamp > 0) return timestamp;
    return Number(fallback) > 0 ? Number(fallback) : Date.now();
  }

  function submissionId(value) {
    return String(value && (value.clientMessageId || value.message_id || value.messageId) || '');
  }

  function findSubmissionItem(items, identity) {
    if (!Array.isArray(items)) return null;
    var expectedItemId = String(identity && identity.itemId || '');
    var expectedSubmissionId = submissionId(identity);
    if (!expectedSubmissionId) return null;
    return items.find(function(item) {
      if (!item || String(item._submissionClientMessageId || '') !== expectedSubmissionId) return false;
      return !expectedItemId || String(item.id || '') === expectedItemId;
    }) || null;
  }

  // A failed/blocked/needs_attention send is NEVER a terminal state (user
  // ruling: a failed send must not put the message into a failed state) --
  // it always lands back on 'pending' so "Send Next" scans it again, with
  // `lastAttempt` carrying what happened for display only. Only 'sent' is
  // truly terminal.
  function terminalState(message) {
    var status = String(message && message.status || '').toLowerCase();
    if (status === 'sent') return { status: 'sent', message: '' };
    if (status === 'blocked' || status === 'failed' || status === 'needs_attention') {
      var retryable = !!(message && message.retryable === true);
      var reason = String((message && (message.reason || message.code)) || '');
      return {
        status: 'pending',
        lastAttempt: {
          at: Number(message && message.observedAt) || Date.now(),
          outcome: message && message.status,
          message: String((message && message.message) || ''),
          retryable: retryable,
          // Additive for the recovery lanes: which action the server granted this
          // failure (`recoveryAction`) and why (`reason`). Always derived, never
          // invented from prose, so Send Next has a policy even for a legacy frame.
          recoveryAction: normalizeRecoveryAction(message && message.recoveryAction, retryable),
          ...(reason ? { reason: reason } : {}),
        },
      };
    }
    return null;
  }

  function applyTerminalState(item, next, observedAt) {
    if (!item || !next) return { changed: false, item: item || null };
    if (String(item.status || '').toLowerCase() === 'sent' && next.status !== 'sent') {
      return { changed: false, item: item };
    }

    var changed = String(item.status || 'pending').toLowerCase() !== next.status;
    if (next.status === 'sent') {
      if (Object.prototype.hasOwnProperty.call(item, 'lastAttempt')) changed = true;
      if (Object.prototype.hasOwnProperty.call(item, '_forceResend')) changed = true;
    } else if (JSON.stringify(item.lastAttempt || null) !== JSON.stringify(next.lastAttempt || null)) {
      changed = true;
    }
    if (!changed) return { changed: false, item: item };

    item.status = next.status;
    item.statusUpdatedAt = Math.max(
      positiveTimestamp(observedAt, Date.now()),
      Number(item.statusUpdatedAt || 0) + 1,
    );
    if (next.status === 'sent') {
      delete item.lastAttempt;
      delete item._forceResend;
    } else if (next.lastAttempt) {
      item.lastAttempt = next.lastAttempt;
    } else {
      delete item.lastAttempt;
    }
    return { changed: true, item: item };
  }

  function reconcileSubmissionStatus(items, details) {
    var item = findSubmissionItem(items, details || {});
    if (!item) return { changed: false, item: null };
    return applyTerminalState(item, terminalState(details || {}), details && (
      details.observedAt || details.updated_at || details.updatedAt
    ));
  }

  function markItemSentById(items, itemId, observedAt) {
    if (!Array.isArray(items)) return { changed: false, item: null };
    var expectedId = String(itemId || '');
    if (!expectedId) return { changed: false, item: null };
    var item = items.find(function(candidate) {
      return candidate && String(candidate.id || '') === expectedId;
    }) || null;
    return applyTerminalState(item, { status: 'sent', message: '' }, observedAt);
  }

  function reconcileSubmissionRows(items, rows) {
    if (!Array.isArray(items) || !Array.isArray(rows)) {
      return { changed: false, changedCount: 0 };
    }
    var rowsById = new Map();
    rows.forEach(function(row) {
      var id = submissionId(row);
      if (id) rowsById.set(id, row);
    });
    var changedCount = 0;
    items.forEach(function(item) {
      var status = String(item && item.status || '').toLowerCase();
      if (status !== 'confirming' && status !== 'queued') return;
      var id = String(item._submissionClientMessageId || '');
      var row = id && rowsById.get(id);
      if (!row) return;
      var result = reconcileSubmissionStatus(items, Object.assign({}, row, {
        itemId: item.id,
        clientMessageId: id,
      }));
      if (result.changed) changedCount += 1;
    });
    return { changed: changedCount > 0, changedCount: changedCount };
  }

  function buildSubmissionLookupQuery(sessionId, items) {
    var params = new URLSearchParams();
    params.set('sessionId', String(sessionId || ''));
    var seen = new Set();
    (Array.isArray(items) ? items : []).some(function(item) {
      var id = String(item && item._submissionClientMessageId || '').trim();
      if (!id || seen.has(id)) return false;
      seen.add(id);
      params.append('messageId', id);
      return seen.size >= 200;
    });
    return params.toString();
  }

  // ---------------------------------------------------------------------------
  // The queue panel's persisted-submission cross-check asked only the HUB's own
  // diagnostics endpoint. For a session another machine owns that is the wrong
  // authority: the row lives on the box that ran the send,
  // so the hub-local read can never match it. The two helpers below are the client
  // half of the owner-forwarded read: one builds the lookup, one applies the box's
  // raw status to the item the queue still shows as unresolved.
  // ---------------------------------------------------------------------------

  // The server's own status vocabulary (lib/prompt-submission-contract.js
  // TERMINAL_STATUS_MAP), transcribed literally so the client applies EXACTLY the
  // projection the hub-local endpoint applies server-side before the client ever
  // sees a row (lib/api/session-runtime-diagnostics.js). A re-derivation here would
  // drift; a parity test compares the two over this whole vocabulary.
  var TERMINAL_STATUS_MAP = {
    received: { status: 'accepted' },
    typed_to_pty: { status: 'accepted' },
    observing: { status: 'accepted' },
    launched_with_prompt: { status: 'accepted', signal: 'launch_argv' },
    durable_user_message_seen: { status: 'sent', signal: 'durable_row' },
    response_started: { status: 'sent', signal: 'busy_status' },
    accepted_by_terminal: { status: 'sent', signal: 'marker' },
    queued_by_agent: { status: 'sent', signal: 'agent_queue' },
    needs_attention: { status: 'needs_attention' },
    blocked: { status: 'blocked' },
    failed: { status: 'failed' },
  };

  // The statuses the projection itself EMITS. The box stores 'sent' for a delivery
  // its own transcript confirmation proved (lib/root-delivery-selection.js
  // SENT_PARENT_STATUSES and lib/root-prompt-flow.js TERMINAL_STATUSES both treat it
  // as terminal), but 'sent' is not a key of TERMINAL_STATUS_MAP -- a blind copy
  // would report a DELIVERED prompt as needs_attention/unknown_status and the queue
  // would offer to send it again. An already-public status is therefore reported as
  // itself; every raw status is still mapped exactly as the server maps it.
  var PUBLIC_STATUSES = new Set(['accepted', 'sent']);

  // Verbatim transcription of prompt-submission-contract's normalizeRecoveryAction
  // -- NOT this module's client-conservative one above, whose unknown default is
  // 'review'. The server's unknown default is 'none', and the parity test holds this
  // to it.
  function publicRecoveryAction(value, retryable) {
    var clean = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (RECOVERY_ACTIONS.has(clean)) return clean;
    return retryable === true ? 'retry' : 'none';
  }

  // The row projection for the owner-forwarded read. Same shape (and, for every
  // status in the server's vocabulary, same values) as
  // promptSubmissionContract.publicSubmissionStatus(row.status, row.result || {}).
  function publicRowStatus(row) {
    var result = row && row.result && typeof row.result === 'object' ? row.result : {};
    var raw = String((row && row.status) || '');
    var known = Object.prototype.hasOwnProperty.call(TERMINAL_STATUS_MAP, raw);
    var publicStatus = !known && PUBLIC_STATUSES.has(raw);
    var mapped = known ? TERMINAL_STATUS_MAP[raw] : { status: publicStatus ? raw : 'needs_attention' };
    return {
      status: mapped.status,
      signal: mapped.signal || '',
      reason: String(result.reason || (known || publicStatus ? '' : 'unknown_status')),
      message: String(result.message || ''),
      source: String(result.source || ''),
      // Whether retrying the SAME admitted request can succeed once the condition
      // clears, and the additive recovery verdict -- carried exactly as the server
      // carries them, so Send Next's policy cannot disagree with the hub's.
      retryable: result.retryable === true,
      recoveryAction: publicRecoveryAction(result.recoveryAction, result.retryable === true),
    };
  }

  // The owner-forwarded submission lookup for a session another machine owns.
  // Bounded by the OLDEST attempt the panel still has (a minute of clock skew of
  // slack, floored at 0 so a clock jump can never produce a nonsense negative
  // `since_ms`). Nothing but ids and a timestamp -- never prompt text.
  var OWNER_LOOKUP_LOOKBACK_MS = 60000;

  function buildOwnerSubmissionLookup(sessionId, items, now) {
    var fallback = positiveTimestamp(now, Date.now());
    var oldest = null;
    (Array.isArray(items) ? items : []).forEach(function(item) {
      if (!item) return;
      var at = Number((item.lastAttempt && item.lastAttempt.at) || item.updatedAt || item.createdAt || fallback);
      if (!Number.isFinite(at)) at = fallback;
      if (oldest === null || at < oldest) oldest = at;
    });
    if (oldest === null) oldest = fallback;
    var params = new URLSearchParams();
    params.set('session_id', String(sessionId || ''));
    params.set('since_ms', String(Math.max(0, oldest - OWNER_LOOKUP_LOOKBACK_MS)));
    params.set('limit', '200');
    return { path: '/api/remote/submissions', query: params.toString() };
  }

  // The reload cross-check (index.html
  // qpReconcilePersistedSubmissionItems) already asked the server what happened to
  // every item it COULD ask about. Anything still 'confirming' after that cross-check
  // has no server record either way -- the send call that owned the transient state
  // is gone (this is a fresh page load), so it can never resolve on its own. Fall
  // back to 'pending' so Send Next scans it again, same as any other unresolved send,
  // with a lastAttempt explaining why (never a silent strand, never a
  // duplicate-risking resend without SOME visible history).
  //
  // 'sending' is NEVER normalized here. Only the server-queue
  // mirror (syncQpItemsFromQueueState, reflecting the server's OWN queue-item status)
  // ever writes 'sending' -- the manual send branch uses 'confirming' for its own
  // local in-flight state. 'sending' therefore means the server itself is still
  // actively delivering this item right now; resetting it to 'pending' on a client
  // reload would make Send Next re-POST a duplicate of something that is not
  // actually stuck.
  //
  // This loader also runs IN-PAGE on five triggers (panel open, session-list
  // refresh, the 2 s revalidate timer, session change, ws reconnect). On those the
  // send that owns a 'confirming' item is still running in THIS page, so its id is
  // in `liveIds` and the item is left exactly as it is: resetting it would show a
  // failure the page knows is false. `setStatus` is the caller's own status writer
  // (index.html passes qpSetItemStatus), so the statusUpdatedAt bookkeeping a real
  // caller needs still happens.
  function normalizeUnresolvedAfterReload(items, liveIds, now, setStatus) {
    if (!Array.isArray(items)) return false;
    var live = liveIds instanceof Set ? liveIds : new Set((Array.isArray(liveIds) ? liveIds : []).map(String));
    var at = positiveTimestamp(now, Date.now());
    var changed = false;
    for (var index = 0; index < items.length; index += 1) {
      var item = items[index];
      if (!item) continue;
      if (String(item.status || 'pending').toLowerCase() !== 'confirming') continue;
      var id = String(item._submissionClientMessageId || '');
      if (id && live.has(id)) continue;
      item.lastAttempt = {
        at: at,
        outcome: 'unknown_after_reload',
        message: 'CTM could not confirm this send before the reload.',
        retryable: true,
      };
      if (typeof setStatus === 'function') {
        if (setStatus(item, 'pending')) changed = true;
      } else {
        // No writer: the plain write IS the whole change.
        item.status = 'pending';
        changed = true;
      }
    }
    return changed;
  }

  // The ONE route from a tray recovery gesture into the queue. It never mints an
  // identity itself: when the panel still owns the exact submission, the owner-fenced resendItem
  // (passed in as `resendItem`) is the only thing allowed to drop the old ID; otherwise the record
  // stays with the manager, whose own rules decide whether a replacement is permitted at all.
  function routeTrayRecovery(action, record, options, deps) {
    deps = deps || {};
    // Captured once, up front: the gesture is fenced by the manager that owned the record when the
    // gesture started, and its own scope guard applies on completion. Never re-read mid-flight.
    var manager = typeof deps.getManager === 'function' ? deps.getManager() : null;
    var clientMessageId = String(record && record.clientMessageId || '');
    if (action !== 'resend' || !manager || !clientMessageId) return Promise.resolve(false);
    // The failure's own verdict decides whether a fresh attempt is permitted at all.
    // `review` is uncertainty -- only this call being the explicit confirmation may proceed --
    // `resend` is the certified no-effect recovery, and retry/none/unknown can never start a
    // fresh send from here (a legacy frame with no verdict normalizes to `review`).
    var policy = normalizeRecoveryAction(record.recoveryAction, record.retryable === true);
    var confirmed = !!(options && options.confirmUncertain === true);
    if (policy === 'review' ? !confirmed : policy !== 'resend') return Promise.resolve(false);
    var sessionId = String(record && record.sessionId || '');
    // Exact session AND exact item only: a tab switch between the gesture and this call must never
    // touch another session's item, and an item that already moved to a newer identity is not this
    // record's item any more.
    var items = sessionId && typeof deps.getSessionId === 'function' && sessionId === deps.getSessionId()
      && typeof deps.getItems === 'function' && Array.isArray(deps.getItems())
      ? deps.getItems() : [];
    var index = items.findIndex(function(item) {
      return item && String(item._submissionClientMessageId || '') === clientMessageId;
    });
    if (index < 0) {
      // A record the queue panel produced belongs to the panel: with no exact current item there is
      // nothing this route may send, and it must NEVER fall back to a manager resend -- that would
      // mint a fresh identity for a prompt the panel still owns (or send it into another session).
      if (String(record.source || '') === 'queue-panel') return Promise.resolve(false);
      var pending = manager.resend(clientMessageId, {
        confirmUncertain: confirmed,
      });
      // resend() refuses outright, or registers its successor synchronously before returning. The
      // original only disappears once that controlled successor really exists, so a refused
      // preflight leaves the preserved text exactly where it was.
      var superseded = Array.from(manager.records.values()).some(function(candidate) {
        return candidate && String(candidate.supersedesClientMessageId || '') === clientMessageId;
      });
      if (!superseded) return pending;
      manager.dismiss(clientMessageId);
      return Promise.resolve(true);
    }
    return Promise.resolve(deps.resendItem(index)).then(function(dispatched) {
      // The stale manager row retires only after the controlled successor has started.
      if (dispatched) manager.dismiss(clientMessageId);
      return dispatched === true;
    });
  }

  // ---------------------------------------------------------------------------
  // The review surface for a queue item whose last attempt is uncertain.
  // "Send Next" used to open the edit box for such an item, which was a dead end: saving unchanged
  // text does not clear lastAttempt/the dead id, so the next Send Next reopened it forever. The
  // queue-owned review below is the explicit confirmation path instead, and it works for a
  // preserved item after a reload -- the manager may hold no record for it at all.
  // ---------------------------------------------------------------------------

  var REVIEW_WARNING = 'CTM could not confirm what happened to this prompt.';

  // The first pending item whose failure verdict is `review`, i.e. the first item Send Next must
  // NOT dispatch. Scanned from the pending set so an auto/multi-item queue POST cannot bypass it.
  function pendingReviewItem(items) {
    if (!Array.isArray(items)) return null;
    for (var index = 0; index < items.length; index += 1) {
      var item = items[index];
      if (!item || item._forceResend === true) continue;
      if (!String(item._submissionClientMessageId || '')) continue;
      if (String(item.status || 'pending').toLowerCase() === 'sent') continue;
      if (itemRecoveryPolicy(item) !== 'review') continue;
      return { index: index, item: item };
    }
    return null;
  }

  // A READ-ONLY snapshot of the exact live item: the prompt the user typed, its attachments and the
  // server's own warning. Nothing is written back onto the item (no review-authority flag survives a
  // reload) and nothing is dispatched from here.
  function buildReviewRecord(item, deps) {
    var lastAttempt = item && item.lastAttempt ? item.lastAttempt : null;
    return {
      clientMessageId: String(item && item._submissionClientMessageId || ''),
      sessionId: deps && typeof deps.getSessionId === 'function' ? String(deps.getSessionId() || '') : '',
      source: 'queue-panel',
      status: 'needs_attention',
      reason: String((lastAttempt && lastAttempt.reason) || 'review_required'),
      message: String((lastAttempt && lastAttempt.message) || REVIEW_WARNING),
      text: String(item && item.text || ''),
      images: item && Array.isArray(item.images) ? item.images.slice() : [],
      recoveryAction: 'review',
      retryable: false,
      reviewOnly: true,
    };
  }

  // The surface's lifetime: the manager identity, the selected session, the exact items array and
  // the exact original item all have to still be the ones the review was opened for. Captured here,
  // never re-read from live state at click time -- and the id is never authority on its own.
  function createReviewGuard(record, item, deps) {
    var manager = typeof deps.getManager === 'function' ? deps.getManager() : null;
    var items = typeof deps.getItems === 'function' ? deps.getItems() : null;
    var sessionId = typeof deps.getSessionId === 'function' ? String(deps.getSessionId() || '') : '';
    var originalId = String((record && record.clientMessageId) || '');
    return function isCurrent(candidate) {
      if (typeof deps.getManager === 'function' && deps.getManager() !== manager) return false;
      if (typeof deps.getSessionId === 'function' && String(deps.getSessionId() || '') !== sessionId) return false;
      if (typeof deps.getItems === 'function' && deps.getItems() !== items) return false;
      if (String((candidate && candidate.clientMessageId) || '') !== originalId) return false;
      if (!Array.isArray(items) || items.indexOf(item) < 0) return false;
      return String(item._submissionClientMessageId || '') === originalId;
    };
  }

  // Opens the explicit review surface for the first review-blocked pending item. `deps.renderReview`
  // is the renderer (the tray module owns the DOM) and receives the read-only record plus the
  // lifetime predicate above; its confirmation travels back through routeTrayRecovery, so the only
  // thing that can drop the dead identity is the existing owner-fenced resendItem.
  function openItemReview(items, deps) {
    deps = deps || {};
    var candidate = pendingReviewItem(items);
    if (!candidate) return false;
    var record = buildReviewRecord(candidate.item, deps);
    var isCurrent = createReviewGuard(record, candidate.item, deps);
    if (!isCurrent(record)) return false;
    if (typeof deps.notify === 'function') {
      deps.notify(String((candidate.item.lastAttempt && candidate.item.lastAttempt.message) || ''));
    }
    if (typeof deps.renderReview === 'function') deps.renderReview(record, isCurrent);
    return true;
  }

  return {
    buildOwnerSubmissionLookup: buildOwnerSubmissionLookup,
    buildSubmissionLookupQuery: buildSubmissionLookupQuery,
    buildReviewRecord: buildReviewRecord,
    createReviewGuard: createReviewGuard,
    itemRecoveryPolicy: itemRecoveryPolicy,
    markItemSentById: markItemSentById,
    normalizeRecoveryAction: normalizeRecoveryAction,
    normalizeUnresolvedAfterReload: normalizeUnresolvedAfterReload,
    openItemReview: openItemReview,
    pendingReviewItem: pendingReviewItem,
    publicRowStatus: publicRowStatus,
    reconcileSubmissionRows: reconcileSubmissionRows,
    reconcileSubmissionStatus: reconcileSubmissionStatus,
    routeTrayRecovery: routeTrayRecovery,
  };
});

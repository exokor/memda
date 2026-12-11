(function(root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MemdaSessionRuntimeHelpers = api;
  if (root && root.window && root.window !== root) {
    root.window.MemdaSessionRuntimeHelpers = api;
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function() {
  'use strict';

  // Preserve a pending render's reader intent instead of sampling its unfinished replacement DOM.
  function selectRenderScroll(ws, current) {
    if (!ws) return current;
    return ws._historyGenerationScrollRender
      || (ws.renderingMessages && ws._renderScroll)
      || current;
  }

  function currentDurableInterjectSessionId(id, ws) {
    var goal = ws && ws.workState && ws.workState.goal;
    var turnId = ws && ws.workState && ws.workState.runtimeTurnId;
    if (!goal || typeof goal !== 'object' || Array.isArray(goal)
        || typeof goal.goalId !== 'string' || !goal.goalId.trim()
        || typeof turnId !== 'string' || !turnId.trim()
        || turnId !== ws._activeRuntimeTurnId
        || goal.status !== 'active' || goal.sessionId !== id
        || goal.activationTurnId !== turnId) return undefined;
    return id;
  }

  function liveActivitySemanticFingerprint(node) {
    if (!node) return '';
    var clone = node.cloneNode(true);
    clone.removeAttribute('id');
    var details = clone.querySelectorAll('details');
    for (var i = 0; i < details.length; i++) details[i].removeAttribute('open');
    var durations = clone.querySelectorAll('[data-duration-ms]');
    for (var d = 0; d < durations.length; d++) durations[d].removeAttribute('data-duration-ms');
    // `.agent-tool-total` is the tool group's own duration: like the other
    // timing readouts it ticks while a call runs, so it must be volatile here
    // (and re-synced below) or every render would look different and the
    // panel would be rebuilt instead of patched in place.
    var selectors = '.agent-group-time, .agent-step-time, .agent-step-meta, .agent-step-tool-meta > span:last-child, .agent-tool-total';
    var volatileNodes = clone.querySelectorAll(selectors);
    for (var v = 0; v < volatileNodes.length; v++) {
      volatileNodes[v].textContent = '';
      volatileNodes[v].removeAttribute('title');
    }
    return clone.className + '|' + clone.innerHTML;
  }

  function syncLiveActivityTiming(target, source) {
    if (!target || !source) return;
    // `.agent-tool-total` is the tool group's own duration: like the other
    // timing readouts it ticks while a call runs, so it must be volatile here
    // (and re-synced below) or every render would look different and the
    // panel would be rebuilt instead of patched in place.
    var selectors = '.agent-group-time, .agent-step-time, .agent-step-meta, .agent-step-tool-meta > span:last-child, .agent-tool-total';
    var targetNodes = target.querySelectorAll(selectors);
    var sourceNodes = source.querySelectorAll(selectors);
    for (var i = 0; i < targetNodes.length && i < sourceNodes.length; i++) {
      targetNodes[i].innerHTML = sourceNodes[i].innerHTML;
      if (sourceNodes[i].hasAttribute('title')) {
        targetNodes[i].setAttribute('title', sourceNodes[i].getAttribute('title'));
      } else targetNodes[i].removeAttribute('title');
    }
    var targetDurations = target.querySelectorAll('[data-duration-ms]');
    var sourceDurations = source.querySelectorAll('[data-duration-ms]');
    for (var d = 0; d < targetDurations.length && d < sourceDurations.length; d++) {
      targetDurations[d].setAttribute('data-duration-ms', sourceDurations[d].getAttribute('data-duration-ms') || '');
    }
  }

  function liveActivityOpenState(node) {
    if (!node) return [];
    var details = node.querySelectorAll('details');
    var open = [];
    for (var i = 0; i < details.length; i++) open.push(!!details[i].open);
    return open;
  }

  function restoreLiveActivityOpenState(node, open) {
    if (!node || !Array.isArray(open)) return;
    var details = node.querySelectorAll('details');
    for (var i = 0; i < details.length && i < open.length; i++) details[i].open = open[i];
  }

  // Retry history strip: the turn's provider attempts as a self-contained
  // `details` (chevron + label + count + one line per error class), which the
  // activity panel mounts directly under its header so retries read as a
  // property of the run instead of a caption for whatever step preceded it.
  // It lives here, not in memda-session.js, because that file is at its size
  // ceiling; the class/summary/label helpers it needs stay there and are passed
  // in, the way buildThinkingFragment takes `reasoningStateCopy`.
  function buildRetryHistory(providerAttempts, providerAttemptClasses, providerAttemptSummary, providerAttemptClassLabel) {
    var attempts = Array.isArray(providerAttempts) ? providerAttempts : [];
    if (!attempts.length) return null;
    var attemptClasses = providerAttemptClasses(attempts);
    var details = document.createElement('details');
    details.className = 'memda-provider-attempts';
    var summary = document.createElement('summary');
    var chevron = document.createElement('span');
    chevron.className = 'memda-provider-attempts-chevron';
    chevron.setAttribute('aria-hidden', 'true');
    chevron.textContent = '▶';
    summary.appendChild(chevron);
    var label = document.createElement('span');
    label.className = 'memda-provider-attempts-label';
    label.textContent = 'Retry history';
    summary.appendChild(label);
    var count = document.createElement('span');
    count.className = 'memda-provider-attempts-count';
    count.textContent = providerAttemptSummary(attempts.length, attemptClasses);
    summary.appendChild(count);
    details.appendChild(summary);
    for (var attemptIndex = 0; attemptIndex < attemptClasses.length; attemptIndex++) {
      var attemptLine = document.createElement('div');
      attemptLine.className = 'memda-provider-attempt';
      attemptLine.textContent = providerAttemptClassLabel(attemptClasses[attemptIndex] || {});
      details.appendChild(attemptLine);
    }
    return details;
  }

  function activityOwnerId(item) {
    var metadata = item && item.metadata || {};
    return String(item && item.liveActivity && (
      metadata.ownerMessageUuid || metadata.owner_message_uuid
      || metadata.promptUuid || metadata.prompt_uuid
      || metadata.turnOwnerUuid || metadata.turnId
    ) || '');
  }

  function latestUserMessageUuid(ws) {
    var messages = ws && Array.isArray(ws.messages) ? ws.messages : [];
    for (var index = messages.length - 1; index >= 0; index--) {
      var message = messages[index];
      if (message && message.role === 'user') return String(message.uuid || message.id || '');
    }
    return String(ws && ws._openTurnPromptUuid || '');
  }

  function collectHistoryReplacePreservation(history, incomingItems, options) {
    if (!history || !history.canonical) return [];
    options = options || {};
    var identityOf = options.identityOf;
    var incomingIds = Object.create(null);
    var maxIncomingTimestamp = 0;
    (Array.isArray(incomingItems) ? incomingItems : []).forEach(function(item) {
      var itemId = identityOf(item);
      if (itemId) incomingIds[itemId] = true;
      maxIncomingTimestamp = Math.max(maxIncomingTimestamp, Number(item && item.timestamp) || 0);
    });
    var preserved = [];
    // A prompt we sent is known by its client id here and by its stored id in the incoming rows.
    var storedIdOf = Object.create(null);
    (history.canonical.orderedIds || []).forEach(function(itemId) {
      var prompt = history.canonical.itemsById[itemId];
      if (prompt && prompt.durableTurnId && prompt.uuid) storedIdOf[String(prompt.uuid)] = String(prompt.durableTurnId);
    });
    (history.canonical.orderedIds || []).forEach(function(itemId) {
      if (incomingIds[itemId]) return;
      var item = history.canonical.itemsById[itemId];
      if (!item) return;
      var owner = activityOwnerId(item);
      var retainedSidecar = owner && options.isCompleted(item)
        && (incomingIds[owner] === true || incomingIds[storedIdOf[owner]] === true);
      if ((Number(item.timestamp) || 0) > maxIncomingTimestamp || retainedSidecar) preserved.push(item);
    });
    return preserved;
  }

  function upsertMessageByIdentity(messages, message, options) {
    if (!Array.isArray(messages) || !message) return { message: message, added: false };
    options = options || {};
    var identity = options.identityOf(message);
    if (!identity) {
      messages.push(message);
      return { message: message, added: true };
    }
    var matchIndex = -1;
    for (var index = 0; index < messages.length; index++) {
      if (options.identityOf(messages[index]) === identity) { matchIndex = index; break; }
    }
    if (matchIndex === -1 && options.equivalentIndex) {
      matchIndex = options.equivalentIndex(messages, message);
    }
    if (matchIndex !== -1) {
      var existing = messages[matchIndex];
      var useIncoming = options.shouldUseIncoming(existing, message);
      var selected = useIncoming ? message : existing;
      options.reconcile(selected, useIncoming ? existing : message);
      messages[matchIndex] = selected;
      return { message: selected, added: false };
    }
    messages.push(message);
    return { message: message, added: true };
  }

  function promptTimestampMs(value) {
    return Number(value) || Date.parse(String(value || ''));
  }

  // The id the client minted for its own optimistic row (`umsg-<uuid>`, prompt-outbox.js
  // `newClientMessageId`). No server row carries it AS ITS OWN uuid (a legacy store row echoes it
  // under `messageUuid`/`message_uuid` instead), so it is the one id that stays on that row through
  // store-side restamping -- the fingerprint that says "this is the client's own row".
  function isClientMintedRow(row) {
    var id = String((row && (row.uuid || row.clientMessageId)) || '');
    return id.indexOf('umsg-') === 0;
  }

  // Recognising the store's own row for a pending submission -- matched id-first and one
  // store row per pending row (see the comments inside createPromptCoverage) -- plus the
  // live-activity re-draw. Kept in one named factory so this module's own
  // top-level body stays inside its function-size budget.
  function createPromptCoverage() {
    // Recognising the store's own row for a client-side pending submission, so the
    // pending row is not drawn a second time. The store never guarantees the client's id: a v2-lane row
    // is stamped with the OPAQUE turn id (lib/submission-ack.js `memdaStoredTurnIdForPrompt` ->
    // conversation-provider-adapters `_opaqueTurnId`) and hashes away the raw source uuid, so no id on
    // that row names the client's optimistic row. So TWO exact submission identities are consulted
    // FIRST, before any text comparison:
    //   - the client-minted `umsg-<uuid>` id -- its own row's uuid, or the id a LEGACY store row echoes
    //     back under `messageUuid`/`message_uuid` (lib/session-messages-page/part-01.js
    //     `_extractRowMessageUuid`), or the same id the pre-restamp page row still carries as its uuid;
    //   - the server's opaque turn id (`turnId`/`uuid` on the store row, which the client learns from
    //     the submit `sent` ack and keeps as `durableTurnId` on its row and outbox entry).
    // Either id names at most one row on either side, so a match is proof of one submission, never a
    // coincidence. The id pass runs over the WHOLE pending group before any text comparison, so a
    // later send's id wins its own row even where an earlier same-text send could text-match it. Only
    // when no id settles a pending row does the text-and-time rule run for it -- and then ONE store row
    // covers at most ONE pending row (oldest send first), so two DISTINCT sends of the SAME text
    // inside the slack window keep their own pending rows instead of both answering to the first store
    // row that arrives.
    var OPEN_TURN_COVER_SLACK_MS = 2000;

    // A full re-render rebuilds the session's web surface -- `renderSession` drops
    // every stale child of the session container (memda-session.js, the stale-child loop) before it
    // re-renders the message list -- so the live activity panel the previous render drew is gone.
    // `renderSession` draws a panel only for a message that itself carries `liveActivity`
    // (`renderMessage`), and the open turn's activity row is filtered OUT of `ws.messages` while a
    // live turn is being captured (`handleHistory`: `messages.filter(!isOpenTurnActivityMessage)`),
    // so a session that is still generating can be left with no card at all after such a rebuild --
    // observed by stack-tracing the DOM removals of `.memda-live-activity`. The
    // session's own live assistant (`ws._currentAssistant`, held while `ws.isGenerating`) is the one
    // source of truth for that panel, so the caller re-draws from it after every render. The guard
    // asks for REAL activity: re-drawing from an assistant with neither tool calls nor segments would
    // render nothing and take away a panel a `liveActivity` message had legitimately drawn.
    function liveActivityRedrawAfterRender(ws) {
      if (!ws || ws.isGenerating !== true) return false;
      var assistant = ws._currentAssistant || null;
      if (!assistant) return false;
      if (Array.isArray(assistant.toolCalls) && assistant.toolCalls.length) return true;
      return Array.isArray(assistant.segments) && assistant.segments.length > 0;
    }

    // The shape public/js/core/message-origin.js#isOwnerPrompt reads: the row's own fields, and
    // the text under `content` (the client chat-row field) or `text` (the contract field).
    function ownerPromptRowRecord(row) {
      return {
        role: row.role,
        kind: row.kind,
        type: row.type,
        provenance: row.provenance,
        text: String(row.content != null ? row.content : (row.text != null ? row.text : ''))
      };
    }

    function isOwnerPromptRow(row) {
      var isOwnerPrompt = typeof globalThis !== 'undefined' && typeof globalThis.isOwnerPrompt === 'function'
        ? globalThis.isOwnerPrompt
        : null;
      return !!isOwnerPrompt && isOwnerPrompt(ownerPromptRowRecord(row)) === true;
    }

    function rowDurableOrderKey(row) {
      var value = row && (row.orderKey != null && row.orderKey !== '' ? row.orderKey : row.order_key);
      return value != null && value !== '' ? String(value) : '';
    }

    // True when the store already holds THIS row: some row carries the same store-issued transport
    // identity (historyRowUuid, or the orderKey/order_key the store assigned). Two store rows with
    // different transport identities are two different rows, so this never merges distinct sends.
    function sameStoreRowPresent(list, row) {
      var historyRowUuid = row && row.historyRowUuid ? String(row.historyRowUuid) : '';
      var orderKey = rowDurableOrderKey(row);
      if (!historyRowUuid && !orderKey) return false;
      for (var i = 0; i < list.length; i++) {
        var candidate = list[i];
        if (!candidate || candidate === row || candidate.clientOutboxGhost) continue;
        if (historyRowUuid && String(candidate.historyRowUuid || '') === historyRowUuid) return true;
        if (orderKey && rowDurableOrderKey(candidate) === orderKey) return true;
      }
      return false;
    }

    // Every stable submission identity a row carries: its own uuid/clientMessageId, the id a legacy
    // store row echoes as `messageUuid`/`message_uuid`, and the opaque turn id (`durableTurnId` on a
    // client row; `turnId`/`uuid` on a store row). Duplicates and empties dropped.
    function submissionIds(row) {
      if (!row) return [];
      var values = [row.uuid, row.clientMessageId, row.messageUuid, row.message_uuid,
        row.durableTurnId, row.turnId, row.metadata && row.metadata.turnId];
      var out = [];
      for (var i = 0; i < values.length; i++) {
        var id = String(values[i] == null ? '' : values[i]).trim();
        if (id && out.indexOf(id) < 0) out.push(id);
      }
      return out;
    }

    // The rows that can speak for the store: a durable transcript row that is a real owner
    // prompt -- never a client ghost the store never held, and never the client's OWN row. A
    // client-minted row (`umsg-…`) is this client's own submission: it can only be COVERED by the
    // store's row, it is never store evidence itself. Left in the list, a settled send's own row
    // claimed ITSELF by id in the identity pass, which kept that send's store row unclaimed; the
    // text fallback then handed that row to a LATER same-text send inside the 2 s slack, hiding it
    // until its own row arrived (probe: A minted-durable + A store row + pending B, same
    // text, 900 ms later -> B covered). Excluded here, the earlier send consumes its store row by
    // text (oldest first) and B keeps its pending row.
    function durableOwnerPromptRows(rows) {
      var list = [];
      (Array.isArray(rows) ? rows : []).forEach(function(row) {
        if (!row || row.clientOutboxGhost || isClientMintedRow(row)
            || !isDurableTranscriptRow(row) || !isOwnerPromptRow(row)) return;
        list.push(row);
      });
      return list;
    }

    // Claim one store row for one pending row by an EXACT submission identity; returns its index, or
    // -1. An id on either side names at most one submission, so a match is proof, never a coincidence.
    function claimStoreRowByIdentity(store, claimed, pendingRow) {
      var pendingIds = submissionIds(pendingRow);
      if (!pendingIds.length) return -1;
      for (var i = store.length - 1; i >= 0; i--) {
        if (claimed[i]) continue;
        var storeIds = submissionIds(store[i]);
        for (var k = 0; k < storeIds.length; k++) {
          if (pendingIds.indexOf(storeIds[k]) >= 0) { claimed[i] = true; return i; }
        }
      }
      return -1;
    }

    // Claim one store row for one ID-less pending row by text-and-time: the newest UNCLAIMED same-text
    // durable row that is not older than the send beyond the slack. One pending row per store row, so a
    // second same-text send is not swallowed by the first send's row.
    function claimStoreRowByText(store, claimed, pendingRow) {
      var pendingText = ownerPromptRowRecord(pendingRow).text;
      var pendingMs = promptTimestampMs(pendingRow.timestamp);
      if (!Number.isFinite(pendingMs)) return -1;
      for (var j = store.length - 1; j >= 0; j--) {
        if (claimed[j]) continue;
        var storeRow = store[j];
        if (ownerPromptRowRecord(storeRow).text !== pendingText) return -1; // the newest durable prompt is a DIFFERENT send
        var storeMs = promptTimestampMs(storeRow.timestamp);
        if (!Number.isFinite(storeMs)) return -1;
        if (storeMs < pendingMs - OPEN_TURN_COVER_SLACK_MS) return -1;
        claimed[j] = true;
        return j;
      }
      return -1;
    }

    function pendingRowId(row) {
      return String((row && (row.uuid || row.clientMessageId || row.id)) || '');
    }

    // The pending-row ids the store already holds, oldest send first, one store row per pending row.
    function coveredPendingIds(rows, pendingRows) {
      var ordered = (Array.isArray(pendingRows) ? pendingRows : []).filter(Boolean)
        .map(function(row, index) { return { row: row, index: index }; })
        .sort(function(a, b) {
          var am = promptTimestampMs(a.row.timestamp);
          var bm = promptTimestampMs(b.row.timestamp);
          return ((Number.isFinite(am) ? am : Infinity) - (Number.isFinite(bm) ? bm : Infinity)) || (a.index - b.index);
        });
      var store = durableOwnerPromptRows(rows);
      var claimed = [];
      var covered = new Set();
      var minted = [];
      ordered.forEach(function(item) {
        // A row with store identity that is NOT client-minted IS a store row: it is covered only by
        // its own exact store identity, never by text.
        if (!isClientMintedRow(item.row)) {
          if (sameStoreRowPresent(rows, item.row)) covered.add(pendingRowId(item.row));
          return;
        }
        if (isOwnerPromptRow(item.row)) minted.push(item);
      });
      // Exact-identity pass FIRST, over the whole group: an id on either side is proof of one
      // submission, so a later send carrying the store row's id must win its own row even where an
      // earlier same-text send could also text-match it (oldest send first, else).
      var identityCovered = new Set();
      minted.forEach(function(item) {
        if (claimStoreRowByIdentity(store, claimed, item.row) >= 0) identityCovered.add(item.index);
      });
      // Then the text-and-time fallback, for the sends identity did not settle.
      minted.forEach(function(item) {
        if (identityCovered.has(item.index) || claimStoreRowByText(store, claimed, item.row) >= 0) {
          covered.add(pendingRowId(item.row));
        }
      });
      return covered;
    }

    // Single-row form. `pendingRows` (optional) is the WHOLE pending group -- the other sends this
    // one must not be swallowed by -- so the one-to-one rule sees them.
    function pendingPromptCoveredByStore(rows, pendingRow, pendingRows) {
      if (!pendingRow) return false;
      var group = Array.isArray(pendingRows) ? pendingRows.slice() : [];
      if (group.indexOf(pendingRow) < 0) group.push(pendingRow);
      return coveredPendingIds(rows, group).has(pendingRowId(pendingRow));
    }

    // The same question asked of one prompt-outbox entry (`prompt-outbox.js`): is the submission this
    // entry is still holding a client-side row for already in the store? The entry is the client side
    // of the same send, so its `text`/`createdAt`/`durableTurnId` stand in for the row's content.
    function outboxEntryCoveredByStore(rows, entry) {
      if (!entry || !entry.clientMessageId) return false;
      return coveredOutboxClientIds(rows, [entry]).has(String(entry.clientMessageId));
    }

    // The set form, for the outbox reconcile and the hydrate skip: the client message ids whose
    // submission the store already holds. `reconcileOutboxAgainstHistory` retires the ghost rows
    // hydrated for them, and `hydratePromptOutboxEntries` skips re-adding a row the store already
    // holds for the entry (id-matched, one store row per entry). Both uses are render-side only --
    // the caller must NOT seed the durability set `outbox.reconcile` acks from with these ids.
    function coveredOutboxClientIds(rows, entries) {
      var pending = (Array.isArray(entries) ? entries : []).filter(function(entry) {
        return entry && entry.clientMessageId;
      }).map(function(entry) {
        return {
          uuid: String(entry.clientMessageId),
          role: 'user',
          content: entry.text != null ? entry.text : '',
          timestamp: entry.createdAt,
          durableTurnId: entry.durableTurnId,
        };
      });
      return coveredPendingIds(rows, pending);
    }

    // Seed the reconcile's durable-uuid set with the STORED-row id the
    // server itself handed this send. `entry.durableTurnId` is set only from a `sent`
    // submit-prompt-status frame (`prompt-outbox.js` `ack()`, gated on `isDurableEvidence`:
    // status 'sent' + signal 'durable_row'), so it is server proof, not the client's own echo --
    // the circularity this guards against. When a non-ghost user row in the current store carries
    // that uuid, the server's stored row for this send IS present, and the entry/ghost may be
    // retired even though that row carries no `historyRowUuid` (a live `memda-user` echo row, or a
    // degraded history page) and even though the served uuid is the hashed turn id, which the v2
    // `order_key` never carries -- so the client id cannot be recovered from the row itself.
    // Never matches on text: the only input is the server-issued durableTurnId. The row test asks
    // the ONE origin predicate (public/js/core/message-origin.js) by name, so no new
    // role-literal site is introduced; when the page does not carry it (older bundle), the plain
    // non-ghost-row test stands, which is exactly the intended behaviour.
    function seedDurableTurnIds(ws, entries) {
      var durableUuids = new Set();
      if (!ws || !Array.isArray(ws.messages)) return durableUuids;
      var ownerPrompt = typeof globalThis !== 'undefined' && typeof globalThis.isOwnerPrompt === 'function'
        ? globalThis.isOwnerPrompt
        : null;
      (Array.isArray(entries) ? entries : []).forEach(function(entry) {
        if (!entry || !entry.durableTurnId) return;
        var turnId = String(entry.durableTurnId);
        var present = ws.messages.some(function(message) {
          if (!message || message.clientOutboxGhost === true) return false;
          if (String(message.uuid || '') !== turnId) return false;
          return ownerPrompt
            ? ownerPrompt({ role: message.role, text: String(message.content || message.text || '') }) === true
            : true;
        });
        if (present) durableUuids.add(turnId);
      });
      return durableUuids;
    }

    return {
      pendingPromptCoveredByStore: pendingPromptCoveredByStore,
      liveActivityRedrawAfterRender: liveActivityRedrawAfterRender,
      outboxEntryCoveredByStore: outboxEntryCoveredByStore,
      coveredOutboxClientIds: coveredOutboxClientIds,
      seedDurableTurnIds: seedDurableTurnIds,
    };
  }

  var promptCoverage = createPromptCoverage();

  function promptTwinMatch(messages, existing, message) {
    if (!existing || !message || existing.role !== 'user' || message.role !== 'user') return false;
    var incomingProviderId = String(message.uuid || '');
    var existingProviderId = String(existing.uuid || '');
    var transportOnlyTwin = incomingProviderId
      ? (!existingProviderId && !!existing.historyRowUuid)
      : (!!existingProviderId && !!message.historyRowUuid);
    // The same submission can be served twice under TWO provider identities — the
    // client's own minted row first (`uuid === historyRowUuid === the umsg-… id the compose lane put
    // on the wire`, no store key yet), then the store's durable row (hashed uuid + orderKey). Neither
    // side is id-less, so the transport-only shape above declines and the canonical store keeps both
    // items, drawing two `.memda-turn-prompt` rows for one prompt. The evidence that the pair is one
    // submission: exactly ONE side is the client-minted row, both carry the same prompt text, and the
    // prompt times agree (below — exact, owned-response, or within the transport slack). Text alone is
    // never enough, and two minted rows are two submissions.
    var clientMintedTwin = !!incomingProviderId && !!existingProviderId
      && isClientMintedRow(existing) !== isClientMintedRow(message);
    if (!transportOnlyTwin && !clientMintedTwin) return false;
    if (String(existing.content || '') !== String(message.content || '')) return false;
    var providerId = incomingProviderId || existingProviderId;
    var ownedResponse = messages.some(function(candidate) {
      var metadata = candidate && candidate.metadata || {};
      return activityOwnerId(candidate) === providerId || String(metadata.turnId || '') === providerId;
    });
    var exactTimestamp = String(existing.timestamp || '') === String(message.timestamp || '');
    var existingTime = promptTimestampMs(existing.timestamp);
    var incomingTime = promptTimestampMs(message.timestamp);
    var timesAgree = Number.isFinite(existingTime) && Number.isFinite(incomingTime)
      && Math.abs(existingTime - incomingTime) <= 1500;
    if (ownedResponse || timesAgree) return true;
    // Two EMPTY timestamps compare equal as strings, so `exactTimestamp` alone must
    // never unify two clock-less rows on shared text (a missing clock proves nothing). It only adds
    // the transport-only twin's identical-string case; the client-minted twin shape always needs a
    // real clock agreement (or a response owned by the id).
    return exactTimestamp && !clientMintedTwin;
  }

  function promptTwinIndex(messages, message) {
    if (!Array.isArray(messages) || !message) return -1;
    for (var index = 0; index < messages.length; index++) {
      var existing = messages[index];
      if (promptTwinMatch(messages, existing, message)) return index;
    }
    return -1;
  }

  function resolveCanonicalItemIdentity(canonical, item, identityOf) {
    var incomingId = identityOf(item);
    if (!canonical || !incomingId || !item || item.role !== 'user') return incomingId;
    var orderedIds = canonical.orderedIds || [];
    var canonicalItems = orderedIds.map(function(id) { return canonical.itemsById[id]; }).filter(Boolean);
    for (var index = 0; index < orderedIds.length; index++) {
      var existingId = orderedIds[index];
      var existing = canonical.itemsById[existingId];
      if (!promptTwinMatch(canonicalItems, existing, item)) continue;
      var existingProviderId = String(existing.uuid || '');
      var incomingProviderId = String(item.uuid || '');
      var existingMinted = isClientMintedRow(existing);
      var incomingMinted = isClientMintedRow(item);
      // A pair of equally-identified rows is only the client-minted twin shape (promptTwinMatch
      // above): the store's durable identity survives and the client's minted id is retired onto it.
      // Two minted rows carry no store identity, so nothing is unified.
      if (!!existingProviderId === !!incomingProviderId && existingMinted === incomingMinted) continue;
      var preferIncoming = !!incomingProviderId === !!existingProviderId
        ? !incomingMinted
        : !!incomingProviderId;
      var preferredId = preferIncoming ? incomingId : existingId;
      var retiredId = preferIncoming ? existingId : incomingId;
      if (preferredId !== existingId) {
        if (canonical.itemsById[preferredId]) {
          canonical.orderedIds = orderedIds.filter(function(id) { return id !== existingId; });
        } else {
          canonical.itemsById[preferredId] = existing;
          if (canonical.itemMetaById) canonical.itemMetaById[preferredId] = canonical.itemMetaById[existingId];
          orderedIds[index] = preferredId;
        }
        delete canonical.itemsById[existingId];
        if (canonical.itemMetaById) delete canonical.itemMetaById[existingId];
      } else if (canonical.itemsById[retiredId]) {
        delete canonical.itemsById[retiredId];
        if (canonical.itemMetaById) delete canonical.itemMetaById[retiredId];
        canonical.orderedIds = orderedIds.filter(function(id) { return id !== retiredId; });
      }
      return preferredId;
    }
    return incomingId;
  }

  function createCopyFeedbackController(options) {
    options = options || {};
    var feedbackDurationMs = 5000;
    var now = options.now || Date.now;
    var setTimer = options.setTimeout || setTimeout;
    var clearTimer = options.clearTimeout || clearTimeout;
    function key(value) {
      var text = String(value || '');
      return String(text.length) + ':' + options.hash(text);
    }
    function set(btn, label, context) {
      context = context || {};
      var sessionId = String(context.sessionId || '');
      var feedbackKey = String(context.key || '');
      var expiresAt = context.expiresAt ? Math.max(now(), Number(context.expiresAt)) : now() + feedbackDurationMs;
      var ws = sessionId && feedbackKey ? options.getState(sessionId) : null;
      if (ws) ws._copyFeedback = { key: feedbackKey, label: label, expiresAt: expiresAt };
      btn.textContent = label;
      btn.disabled = true;
      clearTimer(btn._memdaCopyResetTimer);
      btn._memdaCopyResetTimer = setTimer(function() {
        var current = ws && ws._copyFeedback;
        if (current && current.key === feedbackKey && Number(current.expiresAt || 0) <= now()) delete ws._copyFeedback;
        btn.textContent = 'Copy';
        btn.disabled = false;
      }, Math.max(0, expiresAt - now()));
    }
    function restore(btn, sessionId, feedbackKey) {
      var ws = sessionId && feedbackKey ? options.getState(sessionId) : null;
      var feedback = ws && ws._copyFeedback;
      if (!feedback || feedback.key !== feedbackKey || Number(feedback.expiresAt || 0) <= now()) return;
      set(btn, feedback.label || 'Copied', {
        sessionId: sessionId, key: feedbackKey, expiresAt: Number(feedback.expiresAt),
      });
    }
    return { key: key, set: set, restore: restore };
  }

  function boundedText(value, limit) {
    return String(value == null ? '' : value).slice(0, limit);
  }

  function boundedOption(option) {
    if (typeof option === 'string') return boundedText(option, 64);
    if (!option || typeof option !== 'object' || Array.isArray(option)) return '';
    return {
      action: boundedText(option.action, 64),
      label: boundedText(option.label, 128),
      kind: boundedText(option.kind, 32),
    };
  }

  function permissionSource(source, permId) {
    source = source || {};
    var options = Array.isArray(source.approvalOptions)
      ? source.approvalOptions.slice(0, 8).map(boundedOption).filter(Boolean) : [];
    var intentOptions = source.intent && Array.isArray(source.intent.approvalOptions)
      ? source.intent.approvalOptions.slice(0, 8).map(boundedOption).filter(Boolean) : [];
    var projected = {
      permId: boundedText(permId, 256),
      schemaVersion: Number(source.schemaVersion || source.schema_version || 1),
      tool: boundedText(source.tool || 'run_shell', 128),
      command: boundedText(source.command, 4096),
      args: Array.isArray(source.args) ? source.args.slice(0, 32).map(function(arg) {
        return boundedText(arg, 512);
      }) : [],
      reason: boundedText(source.reason || source.reasonText || 'Requires approval', 1024),
      risk: boundedText(source.risk || 'Memda policy', 256),
      approvalOptions: options,
      sandboxDenial: source.sandboxDenial === true,
      degraded: source.degraded === true,
      degradedReason: boundedText(source.degradedReason || source.degraded_reason, 512),
    };
    if (intentOptions.length) projected.intent = { approvalOptions: intentOptions };
    return projected;
  }

  function createPermissionOutcomeOverlay(callbacks) {
    callbacks = callbacks || {};
    var now = typeof callbacks.now === 'function' ? callbacks.now : Date.now;
    var limit = 24;
    function forget(ws, permId) {
      if (!ws || !Array.isArray(ws._terminalPermissionOutcomes) || !permId) return;
      ws._terminalPermissionOutcomes = ws._terminalPermissionOutcomes.filter(function(outcome) {
        return !outcome || outcome.permId !== String(permId);
      });
    }
    function remember(ws, entry, permId, status, reason, extra) {
      if (!ws || !permId) return null;
      var outcomes = Array.isArray(ws._terminalPermissionOutcomes)
        ? ws._terminalPermissionOutcomes : (ws._terminalPermissionOutcomes = []);
      for (var i = outcomes.length - 1; i >= 0; i--) {
        if (outcomes[i] && outcomes[i].permId === permId) outcomes.splice(i, 1);
      }
      var outcome = {
        permId: permId,
        status: status,
        reason: boundedText(reason, 128),
        decision: boundedText(extra && extra.decision, 64),
        label: boundedText(extra && extra.label, 512),
        source: permissionSource(entry && entry.source, permId),
        observedAt: now(),
      };
      outcomes.push(outcome);
      if (outcomes.length > limit) outcomes.splice(0, outcomes.length - limit);
      return outcome;
    }
    function durablePresent(ws, permId) {
      return !!(ws && Array.isArray(ws.messages) && ws.messages.some(function(message) {
        var permission = message && message.metadata && message.metadata.permission;
        var status = String(permission && permission.status || '').toLowerCase();
        return permission && String(permission.permId || '') === permId
          && (status === 'resolved' || status === 'expired' || status === 'denied');
      }));
    }
    function apply(card, outcome) {
      if (!card || !outcome) return;
      if (typeof card.noteAckReceived === 'function') card.noteAckReceived();
      card.classList.remove('perm-pending');
      card.removeAttribute('data-pending');
      if (outcome.status === 'resolved' || outcome.status === 'denied') {
        callbacks.markResolved(card, outcome.decision || (outcome.status === 'denied' ? 'deny' : 'allow'), outcome.label || '');
      } else callbacks.markExpired(card, outcome.label || callbacks.terminalCopy(outcome.status, outcome.reason));
    }
    function restore(sessionId, ws, messagesArea) {
      if (!ws || !messagesArea || !Array.isArray(ws._terminalPermissionOutcomes)) return;
      ws._terminalPermissionOutcomes.slice().forEach(function(outcome) {
        if (!outcome || !outcome.permId) return;
        if (durablePresent(ws, outcome.permId)) return forget(ws, outcome.permId);
        var card = messagesArea.querySelector('#memda-perm-' + outcome.permId);
        if (!card) {
          card = callbacks.renderCard(sessionId, Object.assign({}, outcome.source, {
            permId: outcome.permId,
            status: outcome.status === 'resolved' || outcome.status === 'denied' ? 'resolved' : 'expired',
            decision: outcome.status === 'denied' ? 'deny' : outcome.decision,
          }));
          callbacks.permissionStateById.delete(outcome.permId);
          card.dataset.terminalPermissionOverlay = 'true';
          (callbacks.currentResponseHost(sessionId) || messagesArea).appendChild(card);
        }
        apply(card, outcome);
      });
    }
    return { remember: remember, forget: forget, durablePresent: durablePresent, restore: restore };
  }

  function exactPromptEchoIndex(merged, historyMessageIdentity, message, requireAnonymous) {
    for (var i = 0; i < merged.length; i++) {
      var candidate = merged[i].message;
      var candidateIdentity = historyMessageIdentity(candidate);
      if (requireAnonymous ? candidateIdentity : !candidateIdentity) continue;
      if (candidate.role === message.role
        && String(candidate.content != null ? candidate.content : '') === String(message.content != null ? message.content : '')
        && String(candidate.timestamp != null ? candidate.timestamp : '') === String(message.timestamp != null ? message.timestamp : '')) return i;
    }
    return -1;
  }

  // Stamp each outbox entry's optimistic row with the stored row's id and, when that stored row is already
  // here, keep ONE row: the stored row (authoritative) in its place, carrying the client id so the turn's
  // live rows, which name their parent by that id, stay attached.
  function pairOptimisticPromptsWithStored(ws, entries) {
    var changed = false;
    entries.forEach(function(entry) {
      if (!entry || !entry.durableTurnId) return;
      var turnId = String(entry.durableTurnId);
      var optimistic = ws.messages.find(function(message) {
        return message && message.role === 'user' && !message.clientOutboxGhost
          && String(message.uuid || '') === String(entry.clientMessageId);
      });
      if (!optimistic) return;
      optimistic.durableTurnId = turnId;
      var stored = ws.messages.find(function(message) {
        return message && message !== optimistic && message.role === 'user' && String(message.uuid || '') === turnId;
      });
      if (!stored) return;
      stored.uuid = optimistic.uuid;
      stored.durableTurnId = turnId;
      ws.messages.splice(ws.messages.indexOf(optimistic), 1);
      changed = true;
    });
    // The same stored row can also arrive twice (same historyRowUuid, client id on one and turn id on the
    // other) when the outbox entry is already gone: keep the client-id one, record the turn id on it.
    var storedRows = Object.create(null);
    ws.messages.forEach(function(message) {
      if (!message || message.role !== 'user' || message.clientOutboxGhost || !message.historyRowUuid) return;
      (storedRows[message.historyRowUuid] = storedRows[message.historyRowUuid] || []).push(message);
    });
    Object.keys(storedRows).forEach(function(key) {
      var rows = storedRows[key];
      if (rows.length < 2) return;
      var keep = rows.find(function(row) { return String(row.uuid).indexOf('umsg-') === 0; }) || rows[0];
      rows.forEach(function(row) {
        if (row === keep) return;
        keep.durableTurnId = String(row.uuid);
        ws.messages.splice(ws.messages.indexOf(row), 1);
        changed = true;
      });
    });
    if (changed) ws.messageCount = ws.messages.length;
    return changed;
  }

  function mergeHistoryRowsByIdentity(existing, incoming, options) {
    var merged = [];
    var byIdentity = Object.create(null);
    var identityOf = options.historyMessageIdentity;
    function findAnonymousDuplicateIndex(message) {
      for (var i = 0; i < merged.length; i++) {
        var candidate = merged[i].message;
        if (identityOf(candidate)) continue;
        if (candidate.role === message.role
          && String(candidate.content != null ? candidate.content : '') === String(message.content != null ? message.content : '')
          && String(candidate.timestamp != null ? candidate.timestamp : '') === String(message.timestamp != null ? message.timestamp : '')) return i;
      }
      return -1;
    }
    // A stored prompt row replacing the optimistic row that named it (durableTurnId) keeps the client id
    // as its uuid, so the turn's live rows, which name their parent by that id, stay attached.
    function adoptClientIdentity(prior, message) {
      if (!prior || !prior.durableTurnId || prior.uuid === message.uuid) return message;
      return Object.assign({}, message, { uuid: prior.uuid, durableTurnId: prior.durableTurnId });
    }
    function overlay(list, authoritative) {
      (Array.isArray(list) ? list : []).forEach(function(message) {
        var identity = identityOf(message);
        if (identity && Object.prototype.hasOwnProperty.call(byIdentity, identity)) {
          if (authoritative) {
            var slot = merged[byIdentity[identity]];
            slot.message = adoptClientIdentity(slot.message, message);
          }
          return;
        }
        if (options.tailTruth) {
          var duplicate = identity
            ? exactPromptEchoIndex(merged, identityOf, message, true)
            : findAnonymousDuplicateIndex(message);
          if (duplicate !== -1) {
            if (identity || authoritative) merged[duplicate].message = message;
            if (identity) byIdentity[identity] = duplicate;
            return;
          }
          if (!identity && exactPromptEchoIndex(merged, identityOf, message, false) !== -1) return;
        }
        if (identity) byIdentity[identity] = merged.length;
        merged.push({ message: message, ordinal: merged.length });
      });
    }
    overlay(existing, false);
    overlay(incoming, true);
    merged.sort(function(a, b) {
      var left = options.historyMessageOrderValue(a.message, a.ordinal);
      var right = options.historyMessageOrderValue(b.message, b.ordinal);
      // Rank by kind BEFORE falling back to insertion ordinal — a lower (more
      // authoritative) kind always outranks a higher kind regardless of arrival order.
      if (left.kind !== right.kind) return left.kind - right.kind;
      if (left.value < right.value) return -1;
      if (left.value > right.value) return 1;
      return a.ordinal - b.ordinal;
    });
    return merged.map(function(entry) { return entry.message; });
  }

  // A row is durable for transcript ordering if
  // it carries a '0:'-bucket orderKey/order_key, a finite historyIndex, OR a non-empty
  // historyRowUuid — the weakest of the three, but still real server-assigned evidence, never
  // a tie against a live-stamped row.
  function isDurableTranscriptRow(msg) {
    if (!msg) return false;
    var key = msg.orderKey != null && msg.orderKey !== '' ? msg.orderKey : msg.order_key;
    if (typeof key === 'string' && key.charAt(0) === '0') return true;
    if (Number.isFinite(Number(msg.historyIndex))) return true;
    return typeof msg.historyRowUuid === 'string' && msg.historyRowUuid !== '';
  }

  // The server read boundary now serves
  // metadata.terminal directly on every v2-lane row (lib/memda-v2-row-presentation.js) --
  // this is a straight passthrough, the client-side `[Memda <status>] <message>` regex
  // parse it used to do is retired.
  function v2TurnTerminalNotice(msg) {
    return (msg && msg.metadata && msg.metadata.terminal) || null;
  }

  // The terminal record a turn presents. A row elsewhere in the transcript whose
  // metadata.turnId matches the prompt's uuid outranks the legacy scan (turn.responses, then
  // the prompt's own metadata.terminal) — scanned turn.responses first, then the full list.
  function turnTerminalOf(turn, messages) {
    var promptMessage = turn && turn.prompt && turn.prompt.message;
    var promptUuid = promptMessage && promptMessage.uuid;
    var responses = (turn && turn.responses) || [];
    if (promptUuid) {
      var byTurnId = responses.map(function(r) { return r && r.message; })
        .concat(Array.isArray(messages) ? messages : []);
      for (var i = 0; i < byTurnId.length; i++) {
        var candidate = byTurnId[i];
        var meta = candidate && candidate.metadata;
        if (!meta || meta.turnId !== promptUuid) continue;
        if (meta.terminal) return meta.terminal;
        var v2Notice = v2TurnTerminalNotice(candidate);
        if (v2Notice) return v2Notice;
      }
    }
    for (var j = responses.length - 1; j >= 0; j--) {
      var rt = responses[j] && responses[j].message && responses[j].message.metadata && responses[j].message.metadata.terminal;
      if (rt) return rt;
    }
    var promptTerminal = promptMessage && promptMessage.metadata && promptMessage.metadata.terminal;
    return promptTerminal || null;
  }

  // Kind-tagged presentation for an empty turn — 'terminal' (turnTerminalOf found a
  // record), 'waiting' (the latest prompt while still generating), or 'no-response'.
  // `precomputedTerminal` lets a caller that already ran turnTerminalOf pass it straight
  // through instead of scanning twice.
  function emptyTurnPresentation(turn, ws, precomputedTerminal) {
    var terminal = precomputedTerminal !== undefined ? precomputedTerminal : turnTerminalOf(turn, ws && ws.messages);
    if (terminal) return { kind: 'terminal', status: terminal.status };
    if (turn && turn.isLatestPrompt && ws && ws.isGenerating) return { kind: 'waiting' };
    return { kind: 'no-response' };
  }

  // A live response arrives without a server-stamped metadata.turnId — attach it to the
  // session's tracked open-prompt uuid instead of leaving it identity-less.
  function stampOpenTurnFallback(row, openTurnPromptUuid) {
    if (!row || !openTurnPromptUuid) return false;
    if (row.metadata && row.metadata.turnId) return false;
    row.displayParentUuid = openTurnPromptUuid;
    return true;
  }

  // Split a reasoning
  // segment's leading '**Header**' line from its body. If the first
  // non-empty line is wrapped in **...**, that is the header and the rest
  // (verbatim, including blank lines) is the body; otherwise header is ''
  // and the whole text is the body (caller falls back to its first line).
  function splitReasoningHeader(text) {
    var raw = String(text == null ? '' : text);
    var lines = raw.split('\n');
    var firstIndex = -1;
    for (var i = 0; i < lines.length; i++) {
      if (String(lines[i] || '').trim() !== '') { firstIndex = i; break; }
    }
    if (firstIndex === -1) return { header: '', body: raw };
    var match = /^\*\*(.+)\*\*$/.exec(String(lines[firstIndex]).trim());
    if (!match) return { header: '', body: raw };
    return { header: match[1], body: lines.slice(firstIndex + 1).join('\n') };
  }

  // One visible '.memda-reasoning-block' <details> per reasoning
  // segment, in order, header via splitReasoningHeader, body through the
  // caller's markdown path (`options.renderBody`) — never a second one.
  // Perf: a segment whose text is unchanged since the last
  // call is NOT re-rendered — `options.cache` (keyed by segment
  // sectionId/id/index) is caller-owned and kept on the live turn's render
  // state, so a live delta that only appends to the LAST segment's text
  // re-renders just that one block instead of re-parsing every prior one.
  function renderThinkingBlocks(segments, options) {
    options = options || {};
    if (typeof document === 'undefined') return null;
    var cache = options.cache || {};
    var fragment = document.createDocumentFragment();
    var list = Array.isArray(segments) ? segments : [];
    for (var i = 0; i < list.length; i++) {
      var segment = list[i] || {};
      var text = String(segment.text || '');
      if (!text.trim()) continue;
      var key = String(segment.sectionId || segment.id || i);
      var cached = cache[key];
      var node = cached && cached.text === text ? cached.node : null;
      if (!node) {
        var split = splitReasoningHeader(text);
        var bodyNode = typeof options.renderBody === 'function'
          ? options.renderBody(split.body, key)
          : document.createTextNode(split.body);
        // Inside a turn's ONE Thinking disclosure the outer summary already
        // labels the block, so a header-less segment (the common case) would
        // otherwise show the same first line twice (outer label + inner
        // <summary>). `flat` skips the inner details/summary for that case only —
        // an explicit '**Header**' segment still gets its own summary.
        var isFlatBody = !!(options.flat && !split.header);
        if (isFlatBody) {
          // Reuse the caller's own body element (it already carries whatever
          // markdown-body classes the caller's renderBody applied, e.g.
          // 'memda-msg-body') rather than discarding it into a fresh wrapper —
          // that would drop those classes and any markdown styling with them.
          // Only synthesize a wrapper for the plain-text-node fallback.
          if (bodyNode && bodyNode.nodeType === 1) {
            node = bodyNode;
            if (node.classList && typeof node.classList.add === 'function') node.classList.add('memda-reasoning-block-body');
          } else {
            node = document.createElement('div');
            node.className = 'memda-reasoning-block-body';
            node.appendChild(bodyNode);
          }
        } else {
          var firstLine = String(split.body || '').split('\n').filter(function(l) { return l.trim(); })[0] || '';
          node = document.createElement('details');
          node.className = 'memda-reasoning-block';
          var head = document.createElement('summary');
          head.className = 'memda-reasoning-block-header';
          head.textContent = split.header || firstLine;
          node.appendChild(head);
          if (bodyNode && bodyNode.classList) bodyNode.classList.add('memda-reasoning-block-body');
          node.appendChild(bodyNode);
        }
        cache[key] = { text: text, node: node, isFlatBody: isFlatBody };
      }
      if (!cache[key].isFlatBody) node.open = !!options.expanded;
      fragment.appendChild(node);
    }
    return fragment.childNodes.length ? fragment : null;
  }

  // The full "Thinking" fragment for a turn — visible reasoning
  // blocks when any reasoning text exists, else ONE state line (via
  // `options.reasoningStateCopy`, the same fn the activity panel already
  // uses) when the model's reasoning is off/unavailable/redacted, else
  // nothing. Single entry point so callers never duplicate this ordering.
  function buildThinkingFragment(segments, options) {
    options = options || {};
    if (typeof document === 'undefined') return null;
    var list = Array.isArray(segments) ? segments : [];
    var reasoningSegments = list.filter(function(s) {
      return s && s.kind === 'reasoning' && String(s.text || '').trim();
    });
    if (reasoningSegments.length) return renderThinkingBlocks(reasoningSegments, options);
    var stateCopyOf = options.reasoningStateCopy;
    if (typeof stateCopyOf !== 'function') return null;
    var stateSegment = null;
    for (var i = 0; i < list.length; i++) {
      var s = list[i];
      if (s && (s.kind === 'reasoning_state' || s.kind === 'reasoning') && stateCopyOf(s)) { stateSegment = s; break; }
    }
    if (!stateSegment) return null;
    var line = document.createElement('div');
    line.className = 'memda-reasoning-state';
    line.textContent = stateCopyOf(stateSegment);
    return line;
  }

  // The one table that decides which
  // renderer slot a v2-lane row's `kind` maps to inside a turn's answer container.
  // `''` (kind-less/unknown) keeps the caller's pre-existing text-shape fallback.
  var MEMDA_V2_KIND_RENDERERS = {
    user_prompt: 'prompt', context_note: 'prompt',
    assistant_final: 'answer',
    assistant_progress: 'narration', assistant_context_summary: 'narration',
    assistant_reasoning: 'turn-reasoning', reasoning_hidden: 'turn-reasoning',
    assistant_progress_summary: 'turn-terminal',
  };
  function v2KindRenderer(msg) {
    return (msg && MEMDA_V2_KIND_RENDERERS[msg.kind]) || '';
  }

  function defaultTextOf(m) {
    return String(m && (m.text != null ? m.text : m.content) || '');
  }

  // Split a turn's raw `responses` ({message, messageIndex} items, in position
  // order) into the pieces the turn-level renderer needs -- the reasoning rows that feed
  // ONE disclosure, the turn's terminal record (first 'turn-terminal' row wins), the LAST
  // 'assistant_final' row (also left in `rest` so it still renders), and everything else.
  function partitionTurnResponses(responses, textOf) {
    textOf = typeof textOf === 'function' ? textOf : defaultTextOf;
    var list = Array.isArray(responses) ? responses : [];
    var reasoning = [];
    var final = null;
    var terminal = null;
    var terminalItem = null;
    var rest = [];
    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      var msg = item && item.message;
      if (!msg) continue;
      var renderer = v2KindRenderer(msg);
      if (renderer === 'turn-reasoning') {
        var text = textOf(msg);
        var redacted = !text.trim() || !!(msg.metadata && msg.metadata.reasoning && msg.metadata.reasoning.redacted);
        reasoning.push({ text: text, redacted: redacted, timestamp: msg.timestamp, key: String(msg.uuid || msg.id || i), item: item });
        continue;
      }
      if (renderer === 'turn-terminal') {
        if (!terminal) { terminal = (msg.metadata && msg.metadata.terminal) || null; terminalItem = item; }
        continue;
      }
      if (renderer === 'answer') final = item;
      rest.push(item);
    }
    return { reasoning: reasoning, final: final, terminal: terminal, terminalItem: terminalItem, rest: rest };
  }

  function parseTimestampMs(value) {
    if (value == null || value === '') return NaN;
    if (typeof value === 'number') return value;
    var parsed = Date.parse(String(value));
    if (Number.isFinite(parsed)) return parsed;
    var n = Number(value);
    return Number.isFinite(n) ? n : NaN;
  }

  // A summary label derived from real timestamps, never invented. "Thinking" when
  // either end is missing/unparseable or the rounded duration is under a second.
  function thinkingSummaryLabel(opts) {
    opts = opts || {};
    var firstTs = parseTimestampMs(opts.firstTs);
    var finalTs = parseTimestampMs(opts.finalTs);
    var sections = Number(opts.sections) || 0;
    var label = 'Thinking';
    if (Number.isFinite(firstTs) && Number.isFinite(finalTs)) {
      var n = Math.round((finalTs - firstTs) / 1000);
      if (n >= 1) {
        label = n < 60 ? ('Thought for ' + n + 's') : ('Thought for ' + Math.floor(n / 60) + 'm ' + String(n % 60).padStart(2, '0') + 's');
      }
    }
    if (sections >= 2) label += ' · ' + sections + ' sections';
    return label;
  }

  // No readable reasoning -> no disclosure at all (caller shows "thinking hidden" instead).
  function turnThinkingHiddenMeta(partition) {
    var reasoning = (partition && partition.reasoning) || [];
    return reasoning.length > 0 && reasoning.every(function(r) { return r.redacted; });
  }

  // ONE <details class="memda-turn-thinking"> per turn, hosting the readable
  // reasoning rows (via renderThinkingBlocks, reused verbatim) in position order, plus one
  // coalesced ".memda-turn-thinking-redacted" line when any rows were redacted. Returns null
  // when there is nothing to show (no reasoning rows, or all of them are redacted).
  function buildTurnThinkingDisclosure(partition, opts) {
    opts = opts || {};
    if (typeof document === 'undefined') return null;
    var reasoning = (partition && partition.reasoning) || [];
    if (!reasoning.length) return null;
    var readable = reasoning.filter(function(r) { return !r.redacted; });
    var redactedCount = reasoning.length - readable.length;
    if (!readable.length) return null;
    var label = thinkingSummaryLabel({ firstTs: reasoning[0] && reasoning[0].timestamp, finalTs: opts.finalTimestamp, sections: readable.length });
    var details = document.createElement('details');
    details.className = 'memda-turn-thinking';
    details.open = !!opts.expanded;
    var summary = document.createElement('summary');
    summary.className = 'memda-turn-thinking-summary';
    var labelSpan = document.createElement('span');
    labelSpan.className = 'memda-turn-thinking-label';
    labelSpan.textContent = label;
    summary.appendChild(labelSpan);
    details.appendChild(summary);
    var body = document.createElement('div');
    body.className = 'memda-turn-thinking-body';
    var segments = readable.map(function(r) { return { kind: 'reasoning', text: r.text, sectionId: r.key }; });
    var frag = renderThinkingBlocks(segments, { expanded: true, flat: true, cache: opts.cache, renderBody: opts.renderBody });
    if (frag) body.appendChild(frag);
    if (redactedCount > 0) {
      var redactedLine = document.createElement('div');
      redactedLine.className = 'memda-turn-thinking-redacted';
      redactedLine.textContent = redactedCount + (redactedCount === 1 ? ' section' : ' sections') + ' withheld by the provider';
      body.appendChild(redactedLine);
    }
    details.appendChild(body);
    if (typeof opts.stamp === 'function' && reasoning[0] && reasoning[0].item && reasoning[0].item.message) opts.stamp(details, reasoning[0].item.message);
    return details;
  }

  // Fallback: a row whose kind is known but not a card/narration slot (e.g. a v2
  // 'prompt' row surfacing inside a turn's answer container) never becomes a Final-answer
  // card -- it's a dim one-line note instead.
  function renderKindFallbackNote(container, msg, textOf, opts) {
    opts = opts || {};
    if (typeof document === 'undefined' || !container) return null;
    textOf = typeof textOf === 'function' ? textOf : defaultTextOf;
    var note = document.createElement('div');
    note.className = 'memda-kind-note';
    note.textContent = textOf(msg);
    if (typeof opts.stamp === 'function') opts.stamp(note, msg);
    container.appendChild(note);
    return note;
  }

  // Live path: patch the '#memda-reasoning-blocks-<id>' host in place
  // (replaceWith) instead of remove+recreate, so refreshLiveActivity's
  // per-delta rebuild never tears down blocks that renderThinkingBlocks's
  // cache already decided not to re-render. `frag` null removes the host.
  // The host is now the SAME `details.memda-turn-thinking` shell the
  // turn card mounts, open while streaming, labeled "Thinking" (it doesn't
  // know a duration yet); the terminal arriving swaps this host for the real
  // per-turn disclosure via buildTurnThinkingDisclosure.
  function applyLiveThinkingHost(host, id, frag, beforeSelector) {
    if (!host) return null;
    var existing = host.querySelector('#memda-reasoning-blocks-' + id);
    if (!frag) { if (existing) existing.remove(); return null; }
    var wrap = document.createElement('details');
    wrap.className = 'memda-turn-thinking';
    wrap.id = 'memda-reasoning-blocks-' + id;
    wrap.open = true;
    var summary = document.createElement('summary');
    summary.className = 'memda-turn-thinking-summary';
    var labelSpan = document.createElement('span');
    labelSpan.className = 'memda-turn-thinking-label';
    labelSpan.textContent = 'Thinking';
    summary.appendChild(labelSpan);
    wrap.appendChild(summary);
    var body = document.createElement('div');
    body.className = 'memda-turn-thinking-body';
    body.appendChild(frag);
    wrap.appendChild(body);
    if (existing) existing.replaceWith(wrap);
    else host.insertBefore(wrap, (beforeSelector && host.querySelector(beforeSelector)) || null);
    return wrap;
  }

  // The inline bubble badge reads its text from
  // PromptOutbox.OUTBOX_PRESENTATION[entry.state].badge — the one state->presentation map
  // — refined only for a 'pending' row whose stateReason names a known transport
  // hiccup ("Reconnecting"). The verified-failure "Not sent: <reason>" text stays with its
  // caller (source-pinned in memda-session.js alongside the verifiedFailed check itself).
  var OUTBOX_RECONNECTING_REASONS = ['socket_closed', 'transport_unavailable', 'queue_post_timeout', 'queue_post_failed'];
  function outboxRowBadge(entry, presentation) {
    if (entry.state === 'pending' && OUTBOX_RECONNECTING_REASONS.indexOf(entry.stateReason) >= 0) {
      return 'Reconnecting - queued';
    }
    var stateInfo = presentation && presentation[entry.state];
    return stateInfo ? stateInfo.badge : null;
  }

  function createHistoryTestInjector(deps) {
    return function injectHistoryForTest(msg) {
      msg = Object.assign({}, msg || {});
      var id = String(msg.id || '');
      var ws = deps.getState(id);
      if (!ws) throw new Error('Memda test history requires a mounted session');
      var operation = deps.registerHistoryTransportOperation(id, ws, {
        mode: String(msg.mode || msg.historyMode || 'replace'),
        newHistoryCycle: true,
        reason: 'test-history-injection',
      }, 'test');
      if (Array.isArray(msg.messages)) {
        var syntheticPromptId = '';
        msg.messages = msg.messages.map(function(message, index) {
          var copy = Object.assign({}, message || {});
          var existingId = copy.uuid || copy.id || copy.stableKey || '';
          if (!existingId) {
            existingId = 'test-history:' + operation.requestId + ':' + index;
            copy.id = existingId;
            copy.uuid = existingId;
          }
          if (copy.role === 'user') syntheticPromptId = String(copy.uuid || copy.id || existingId);
          else if (copy.role === 'assistant' && syntheticPromptId && copy.parentUuid == null) copy.parentUuid = syntheticPromptId;
          return copy;
        });
      }
      deps.handleHistory(Object.assign({}, msg, {
        historyRequestId: operation.requestId,
        historyContractVersion: operation.contractVersion,
        historyCycleId: operation.cycleId,
        historyMode: operation.mode,
        requestedCursor: operation.cursor,
        requestedGeneration: operation.requestedGeneration,
        requestedOrderingGeneration: operation.requestedOrderingGeneration,
      }));
    };
  }

  function createRuntimeApi() {
    return {
      selectRenderScroll: selectRenderScroll,
      currentDurableInterjectSessionId: currentDurableInterjectSessionId,
      liveActivitySemanticFingerprint: liveActivitySemanticFingerprint,
      syncLiveActivityTiming: syncLiveActivityTiming,
      liveActivityOpenState: liveActivityOpenState,
      restoreLiveActivityOpenState: restoreLiveActivityOpenState,
      buildRetryHistory: buildRetryHistory,
      activityOwnerId: activityOwnerId,
      latestUserMessageUuid: latestUserMessageUuid,
      collectHistoryReplacePreservation: collectHistoryReplacePreservation,
      upsertMessageByIdentity: upsertMessageByIdentity,
      promptTwinIndex: promptTwinIndex,
      resolveCanonicalItemIdentity: resolveCanonicalItemIdentity,
      createCopyFeedbackController: createCopyFeedbackController,
      createPermissionOutcomeOverlay: createPermissionOutcomeOverlay,
      exactPromptEchoIndex: exactPromptEchoIndex,
      mergeHistoryRowsByIdentity: mergeHistoryRowsByIdentity,
      pairOptimisticPromptsWithStored: pairOptimisticPromptsWithStored,
      pendingPromptCoveredByStore: promptCoverage.pendingPromptCoveredByStore,
      liveActivityRedrawAfterRender: promptCoverage.liveActivityRedrawAfterRender,
      outboxEntryCoveredByStore: promptCoverage.outboxEntryCoveredByStore,
      coveredOutboxClientIds: promptCoverage.coveredOutboxClientIds,
      seedDurableTurnIds: promptCoverage.seedDurableTurnIds,
      isDurableTranscriptRow: isDurableTranscriptRow,
      turnTerminalOf: turnTerminalOf,
      v2TurnTerminalNotice: v2TurnTerminalNotice,
      emptyTurnPresentation: emptyTurnPresentation,
      stampOpenTurnFallback: stampOpenTurnFallback,
      splitReasoningHeader: splitReasoningHeader,
      renderThinkingBlocks: renderThinkingBlocks,
      buildThinkingFragment: buildThinkingFragment,
      applyLiveThinkingHost: applyLiveThinkingHost,
      outboxRowBadge: outboxRowBadge,
      createHistoryTestInjector: createHistoryTestInjector,
      v2KindRenderer: v2KindRenderer,
      partitionTurnResponses: partitionTurnResponses,
      thinkingSummaryLabel: thinkingSummaryLabel,
      buildTurnThinkingDisclosure: buildTurnThinkingDisclosure,
      turnThinkingHiddenMeta: turnThinkingHiddenMeta,
      renderKindFallbackNote: renderKindFallbackNote,
    };
  }

  return createRuntimeApi();
}));

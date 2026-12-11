'use strict';
const S = require('../state');
const pconfigure = require('./01-configure');
// The agentKind read at isMemdaCodingTurn drives its accepted set from the brand
// table's own `sessionAgentKinds` instead of spelling a two-spelling alternation. `BRAND` is the one
// installer file this runtime closure carries (lib/brand-window.js:44,60 requires it the same way);
// the emitter below still writes this build's own literal, and only the comparison moved.
const { tolerantSpellings } = require('@memda/shared/brand-family');
const BRAND = require('create-memda/lib/brand');
const { memdaTurnChromeDoor } = require('../../../chrome-door/memda-turn-door');

// The coding turn's
// `chrome_door` body field, or `undefined`. A chat-mode turn sends nothing, and a mint failure is
// REPORTED and the turn proceeds without the door — never a failed turn over an optional capability.
// Defined at module scope (not inside the lease-held handler) so the handler body gains exactly one
// line and its file-size ratchet stays satisfied.
async function resolveTurnChromeDoorField(session, isMemdaCodingTurn) {
  if (!isMemdaCodingTurn) return undefined;
  try {
    return (await memdaTurnChromeDoor(session && session.id)) || undefined;
  } catch (error) {
    // REPORT: an unmintable door token is a degraded capability, never a reason to fail the turn.
    console.warn(`[memda-turn] chrome door token unavailable session=${session && session.id}: ${error && error.message ? error.message : error}`);
    return undefined;
  }
}



// The accepted set the agentKind read matches — the brand table's own coding
// session-agent kinds, each expanded through the shared family reader. Closed, `tolerantSpellings(x)`
// is `[x]`, so it is exactly the pair the regex at the former call site matched (`memda-coding`,
// `memda-coding`); open, it also carries the other family's spellings. It MUST stay a function
// called per invocation: the window is read per call, so opening it needs no restart — a
// module-load constant would freeze the flag at first require. The caller keeps the regex's SUBSTRING
// semantics: `test()` had no anchors, so any value CONTAINING a spelling matched.
function codingAgentKinds() {
  return BRAND.CURRENT.sessionAgentKinds
    .filter((kind) => kind.endsWith('-coding'))
    .flatMap((kind) => tolerantSpellings(kind));
}

// Byte-identical to the pre-move body, modulo the destructure below (which names
// the former closure surface explicitly) and the four lines called out in the
// header.
async function handleMemdaMessageWithTranscriptLease(ws, msg, internal = {}) {
  const {
    _acceptMemdaSubmissionEnvelope, _appendMemdaPart, _appendMemdaTransportNotice,
    _appendMemdaTurnTerminal, _appendMemdaUserRowAtSubmit, _broadcastRuntimeWorkState,
    _broadcastMemdaSubmissionStatus, _cacheMemdaSessionConversation, _clearMemdaSessionWaiting,
    _confirmMemdaSubmissionDelivery, _createMemdaCancelledError, _detachOwnerMutation,
    _friendlyMemdaReadyFailure, _handleMemdaSmartRoutingManagerTurn,
    _hydrateMemdaSessionModelPreference, _isMemdaTransportFailure, _isMemdaTurnCancelled,
    _loadMemdaTurnContextOffThread, _markMeaningfulActivity, _markServerSessionTurnClosed,
    _markServerSessionTurnOpen, _normalizeMemdaClientContextMessages,
    _persistMemdaSessionOffThread, _recordRuntimeInputResultForSession,
    _recordMemdaTranscriptAppend, _recordMemdaUsageSnapshotRuntimeTruth,
    _refreshRuntimeGoalProjectionForSession, _rejectMemdaSubmission,
    _resolveMemdaTurnAttachments, resolveMemdaDefaultModelSelectionFromOwner, _runtimeInputBaseForSession, _sendMemdaSubmissionStatus,
    _setMemdaSessionWaiting, _shortMemdaReadyError, _smartRoutingIntentForMessage,
    _syncMemdaDurableRowsAfterTurn, _wakeMemdaQueueSoon, _memdaLiveFrameOrderStamp,
    _memdaModelPayload, _memdaProgressTranscriptPart, _wsSend, broadcastSessionList,
    errorSink, normalizeMemdaClientModelSelection, recordSessionDiagnostic, setupQueueForSession,
    CTM_HISTORY_DEFERRED_QUEUE, CTM_SUBMIT_ACK_TRUTH, MEMDA_ACTIVITY_RECENCY_ENABLED,
    MEMDA_CHAT_READY_RETRY_DELAYS_MS, MEMDA_TRANSPORT_LOST_SUMMARY, _clearMemdaParkedPermissions,
    _memdaClearOnCloseEnabled, _memdaPermissionExpiryPushEnabled, runtimeWorkRegistry,
    dbModule, queueEngine, getSession, _observeMemdaWorkspaceActivity,
  } = pconfigure._requireConfigured();
  const session = getSession(msg.id);
  if (!session || session.type !== 'memda') return;
  const clientMessageId = String(msg.clientMessageId || msg.client_message_id || '').trim();
  const permissionContinuation = internal && internal.permissionContinuation
    ? internal.permissionContinuation
    : null;

  session.lastActivity = Date.now();
  // A memda chat message arriving is real user activity even if this turn later
  // short-circuits (busy rejection, envelope-persist failure) before reaching the deeper
  // 'memda-input' stamp further down this function. An earlier change closed the queue and
  // input paths but left this raw, ungated `lastActivity` write with no matching
  // _markMeaningfulActivity call — stamp it here too (monotonic, so the later calls in this
  // function are harmless no-ops on top of it).
  if (MEMDA_ACTIVITY_RECENCY_ENABLED) {
    _markMeaningfulActivity(session, 'memda-chat', Date.now());
  }
  const broadcastToSession = (data) => S.broadcastWsFrameToSession(session, data, _wsSend);
  if (session.abortController) {
    console.warn('[memda-session] ignored message while busy:', session.id);
    if (msg.source === 'queue') {
      console.log(`[queue-diag] handleMemdaMessage DEFERRED (busy) session=${session.id} source=queue → queue will retry`);
      await Promise.resolve(_recordRuntimeInputResultForSession(
        session.id,
        session,
        internal.submissionEnvelope?.runtimeInput || {
          inputId: msg.runtimeInputId || msg.runtime_input_id || (clientMessageId ? `memda:${clientMessageId}` : ''),
          source: 'queue',
          mode: 'mailbox',
          text: msg.text || '',
        },
        'deferred',
        'session_busy',
      ));
      throw new Error('Memda is still thinking');
    }
    if (msg.rejectOnBusy) throw new Error('Memda is still thinking');
    await _rejectMemdaSubmission(internal.submissionEnvelope, ws, session, clientMessageId, 'blocked', 'session_busy', {
      reason: 'session_busy',
      message: 'Memda is still working. Your prompt was not submitted.',
      retryable: true,
      source: msg.source || 'composer',
    });
    return;
  }
  session._memdaCancelRequested = false;
  const managerIntent = !permissionContinuation ? _smartRoutingIntentForMessage(msg, session) : null;
  if (managerIntent?.enabled && managerIntent.mode === S.smartRoutingManager.AUTO_ROUTING_MODES.MANAGER) {
    const managerRuntimeInput = _runtimeInputBaseForSession(session.id, session, {
      inputId: clientMessageId ? `memda:${clientMessageId}` : '',
      mode: msg.source === 'queue' ? 'mailbox' : 'inline',
      source: msg.source === 'queue'
        ? 'queue'
        : (msg.source === 'remote-api' || msg.source === 'mobile' ? 'mobile' : 'composer'),
      text: msg.text || '',
      attachments: Array.isArray(msg.attachments) ? msg.attachments : [],
      action: 'memda-message',
      metadata: {
        source: msg.source || 'composer', clientMessageId,
        ...(CTM_SUBMIT_ACK_TRUTH && clientMessageId
          ? { text_hash: S.remoteRelayStore.submissionTextHash(msg.text || '') }
          : {}),
      },
    });
    if (!await _acceptMemdaSubmissionEnvelope(ws, session, msg, internal, managerRuntimeInput)) return;
    const handled = await _handleMemdaSmartRoutingManagerTurn(ws, msg, session, {
      selectedModel: '', selectedProvider: '', broadcastToSession,
    });
    if (!handled) return;
    const deliveryRecorded = await _confirmMemdaSubmissionDelivery(
      ws, session, msg, managerRuntimeInput,
    );
    if (deliveryRecorded) {
      _sendMemdaSubmissionStatus(ws, session.id, clientMessageId, 'sent', {
        reason: 'durable_user_message_appended', message: 'Sent', signal: 'durable_row', source: msg.source || 'composer',
      });
      _broadcastMemdaSubmissionStatus(session, ws, clientMessageId, 'sent', {
        reason: 'durable_user_message_appended', message: 'Sent', signal: 'durable_row', source: msg.source || 'composer',
      });
    }
    return;
  }
  if (!session.model_id) {
    _hydrateMemdaSessionModelPreference(session, { broadcast: true });
  }
  if (!session.model_id) {
    const defaults = await resolveMemdaDefaultModelSelectionFromOwner();
    if (defaults.model_id) {
      session.model_id = defaults.model_id;
      session.model_provider = defaults.model_provider || session.model_provider || null;
      session.model_pinned = false;
      try {
        await dbModule.addStartupTask(session.id, session.title || session.label, '', [], session.cwd, session.model_id, 'memda', session.chatSessionId);
      } catch (e) {
        console.error('[ctm] addStartupTask (memda default model) error:', e.message);
      }
      broadcastToSession(_memdaModelPayload(session, { model_source: 'global-default' }));
      broadcastSessionList(true, { reason: 'memda-default-model' });
    }
  }
  const selection = normalizeMemdaClientModelSelection({
    model: msg.model,
    provider: msg.provider,
    session,
  });
  const selectedModel = selection.model;
  const selectedProvider = selection.provider;
  const reasoningControl = S.resolveReasoningControl({ providerType: selectedProvider, modelId: selectedModel });
  const requestedReasoningEffort = msg.reasoningEffort ?? msg.reasoning_effort ?? session.reasoning_effort ?? null;
  const legacyExplicitModel = !!(msg.model && selectedModel !== session.model_id);
  const sessionPinnedModel = !!session.model_pinned && !!session.model_id && selectedModel === session.model_id;
  const modelPinned = msg.modelPinned === true || msg.modelExplicit === true || legacyExplicitModel || sessionPinnedModel;
  if (selection.note.normalized) {
    recordSessionDiagnostic(session.id, 'memda-model-selection-normalized', selection.note);
    console.warn('[memda-session] normalized client model selection:', selection.note);
  }
  const allowProviderFallback = modelPinned
    ? false
    : (msg.allowProviderFallback === undefined ? true : msg.allowProviderFallback === true);
  const agentMode = msg.agentMode || msg.agent_mode || session.agentMode || 'coding';
  const agentKind = msg.agentKind || msg.agent_kind || session.agentKind || (agentMode === 'coding' ? 'memda-coding' : 'memda-chat');
  const taskType = msg.taskType || msg.task_type || session.taskType || (agentMode === 'coding' ? 'coding' : 'chat');
  const agentSessionId = session.agentSessionId || session.chatSessionId || S.memdaTranscript.resolveSessionTranscriptId(session.id, '', { roots: [S.MEMDA_SESSIONS_DIR] });
  const isMemdaCodingTurn = String(agentMode || '').toLowerCase() === 'coding'
    || String(taskType || '').toLowerCase() === 'coding'
    || codingAgentKinds().some((spelling) => String(agentKind || '').toLowerCase().includes(spelling));
  const selectedReasoningEffort = isMemdaCodingTurn
    ? S.resolveCodingReasoningEffort(reasoningControl, requestedReasoningEffort)
    : S.validateReasoningEffort(reasoningControl, requestedReasoningEffort);
  const isBranchEditResend = msg.branchEdit === true || msg.branch_edit === true;
  const retryOfMessageId = String(msg.retryOfMessageId || msg.retry_of_message_id || '').trim();
  const isRetryResend = !!retryOfMessageId;
  // The "Resume run" button sends resumeOfTurnId of the interrupted turn
  // alongside the normal "continue" text. resumeOfTurnId is client-supplied — validate
  // it against this session's own stashed terminal state (never trust it blindly) —
  // see resolveMemdaResumeContext for the match/mismatch/absent-stash decision.
  const resumeOfTurnId = String(msg.resumeOfTurnId || msg.resume_of_turn_id || '').trim();
  const branchEditParentUuid = msg.parentUuid != null ? msg.parentUuid
    : (msg.parent_uuid != null ? msg.parent_uuid : null);
  const clientContextHistory = _normalizeMemdaClientContextMessages(msg.contextMessages || msg.context_messages || []);
  const needsPersistedTurnContext = !clientContextHistory.length || isMemdaCodingTurn || !!resumeOfTurnId;
  const persistedContextParentUuid = isRetryResend
    ? retryOfMessageId
    : (isBranchEditResend ? branchEditParentUuid : null);
  const _ctxT0 = Date.now(); const persistedTurnContext = needsPersistedTurnContext
    ? await _loadMemdaTurnContextOffThread(session.jsonlPath, { parentUuid: persistedContextParentUuid })
    : null;
  const contextMs = needsPersistedTurnContext ? Date.now() - _ctxT0 : 0;
  if (needsPersistedTurnContext && persistedTurnContext === null) {
    if (CTM_HISTORY_DEFERRED_QUEUE) {
      if (msg.source === 'queue') {
        if (internal.submissionEnvelope?.runtimeInput) {
          await Promise.resolve(_recordRuntimeInputResultForSession(
            session.id, session, internal.submissionEnvelope.runtimeInput, 'deferred', 'history_deferred',
          ));
        }
        _sendMemdaSubmissionStatus(ws, session.id, clientMessageId, 'accepted', {
          reason: 'history_deferred',
          message: 'Queued until Memda history is available.',
          queued: true,
          retryable: true,
          source: 'queue',
        });
        throw S.deferQueueSend({
          code: 'history_deferred',
          message: 'Memda history is temporarily unavailable.',
        });
      }
      setupQueueForSession(session.id);
      queueEngine.appendItems(session.id, {
        mode: 'auto', autoStart: true, idleTimeoutMs: 10000,
        items: [{
          id: clientMessageId || crypto.randomUUID(),
          type: 'inline',
          title: String(msg.text || '').replace(/\s+/g, ' ').slice(0, 88) || 'Deferred prompt',
          text: msg.text || '',
          images: Array.isArray(msg.attachments) ? msg.attachments : [],
          metadata: { clientMessageId, origin: 'history_deferred' },
        }],
      });
      if (internal.submissionEnvelope?.runtimeInput) {
        await Promise.resolve(_recordRuntimeInputResultForSession(
          session.id, session, internal.submissionEnvelope.runtimeInput, 'accepted', 'history_deferred_queued',
        ));
      }
      _sendMemdaSubmissionStatus(ws, session.id, clientMessageId, 'accepted', {
        reason: 'history_deferred',
        message: 'Accepted and queued until Memda history is available.',
        queued: true,
        retryable: true,
        source: msg.source || 'composer',
      });
    } else {
      await _rejectMemdaSubmission(internal.submissionEnvelope, ws, session, clientMessageId, 'blocked', 'history_deferred', {
        message: 'Memda history is temporarily unavailable. Your prompt was not submitted.',
        retryable: true,
        source: msg.source || 'composer',
      });
    }
    return;
  }
  if (!session._memdaLastTurnTerminal && persistedTurnContext?.lastTurnTerminal) {
    session._memdaLastTurnTerminal = persistedTurnContext.lastTurnTerminal;
    session._memdaTurnTerminalWrittenFor = persistedTurnContext.lastTurnTerminal.turnId || '';
  }
  const memdaResumeContext = S.resolveMemdaResumeContext({
    resumeOfTurnId,
    lastTerminalTurnId: session._memdaTurnTerminalWrittenFor || '',
    lastTerminalPart: session._memdaLastTurnTerminal || null,
  });
  if (memdaResumeContext.downgraded) {
    recordSessionDiagnostic(session.id, 'memda-resume-context-downgraded', {
      reason: memdaResumeContext.reason || 'unknown',
    });
    broadcastToSession({
      type: 'memda-resume-context-downgraded',
      id: session.id,
      message: 'Resumed without interruption context.',
    });
  }
  const persistedBranchHistory = (isBranchEditResend || isRetryResend) && !clientContextHistory.length
    ? S.projectMemdaBranchMessages(persistedTurnContext?.history || [], {
      parentUuid: isRetryResend ? retryOfMessageId : branchEditParentUuid,
    })
    : persistedTurnContext?.history;
  const persistedContextHistory = isRetryResend && Array.isArray(persistedBranchHistory)
    ? persistedBranchHistory.slice(0, -1)
    : persistedBranchHistory;
  const preTurnHistory = clientContextHistory.length
    ? _normalizeMemdaClientContextMessages(clientContextHistory, { dropLastUser: true })
    : (persistedContextHistory || []);
  const turnAttachments = await _resolveMemdaTurnAttachments(msg.attachments, msg.text, preTurnHistory);
  const pendingExternalActions = S.extractLatestPendingExternalActions(preTurnHistory);
  let externalActionApprovals = S.buildExternalActionApprovalsForMessage({
    history: preTurnHistory,
    userText: msg.text,
    ctmSessionId: session.id,
    chatSessionId: session.chatSessionId,
    pendingActions: pendingExternalActions,
  });
  if (externalActionApprovals.length === 0) {
    externalActionApprovals = S.buildCurrentTurnExternalActionApprovalsForMessage({
      userText: msg.text,
      ctmSessionId: session.id,
      chatSessionId: session.chatSessionId,
    });
  }
  const contextPolicy = String(msg.contextPolicy || msg.context_policy || (
    isBranchEditResend
      ? ((msg.parentUuid ?? msg.parent_uuid) ? 'inherit_parent_context' : 'inherit_session_checkpoint')
      : 'inherit_parent_context'
  ));
  const branchId = String(msg.branchId || msg.branch_id || '');
  const forkedFromMessageId = String(msg.forkedFromMessageId || msg.forked_from_message_id || '');

  // Coding turns seed the agent from its OWN prior conversation + tool trail
  // (Tier-2) so a bare "go ahead." has the proposed plan to refer to and the
  // agent does not re-investigate what it already explored. Built from the
  // CTM-owned jsonl BEFORE this turn's prompt is appended (below), so it is pure
  // prior history; Memda's buildInitialCodingMessages appends the current
  // prompt, validates tool pairing, and bounds to the context window. Precedence:
  // rich jsonl projection → client-supplied text context → undefined (the
  // orchestrator then falls back to a prompt-only seed). Never throws.
  let codingContextMessages = null;
  if (isMemdaCodingTurn) {
    const richContext = isBranchEditResend && !clientContextHistory.length
      ? _normalizeMemdaClientContextMessages(persistedContextHistory || [])
      : persistedTurnContext?.llmContext;
    if (isRetryResend && !clientContextHistory.length) {
      codingContextMessages = _normalizeMemdaClientContextMessages(persistedContextHistory || []);
    }
    if (isBranchEditResend && clientContextHistory.length) codingContextMessages = clientContextHistory;
    if (!codingContextMessages && Array.isArray(richContext) && richContext.length) codingContextMessages = richContext;
    if (!codingContextMessages && clientContextHistory.length) {
      codingContextMessages = clientContextHistory;
    }
  }
  // Branch-edit resend (ChatGPT/Claude style): the edited prompt is a SIBLING of
  // the prompt it replaces, so it parents to the edited node's parent (supplied by
  // the client) rather than the linear last-uuid. _recordMemdaTranscriptAppend then
  // advances _memdaLastTranscriptUuid to this new node, so the assistant reply
  // parents to the edited prompt and the branch subtree stays intact in the jsonl.
  const retryPromptFromClient = isRetryResend ? clientContextHistory.find((message) => (
    String(message?.uuid || message?.id || '') === retryOfMessageId
  )) : null;
  const userParentUuid = isRetryResend
    ? (retryPromptFromClient?.parentUuid ?? persistedBranchHistory?.findLast((message) => (
      String(message?.uuid || message?.id || '') === retryOfMessageId
    ))?.parentUuid ?? null)
    : isBranchEditResend
    ? branchEditParentUuid
    : (session._memdaLastTranscriptUuid || null);
  // Honor a client-generated message id as the durable jsonl uuid so the optimistic
  // bubble and the stored record share one identity (the client reconciles by it).
  let continuationPrompt = null;
  let continuationFallbackPrompt = null;
  if (permissionContinuation) {
    const requestedTurnId = String(permissionContinuation.turnId || '').trim();
    for (let i = preTurnHistory.length - 1; i >= 0; i -= 1) {
      if (preTurnHistory[i] && preTurnHistory[i].role === 'user') {
        if (!continuationFallbackPrompt) continuationFallbackPrompt = preTurnHistory[i];
        if (requestedTurnId && String(preTurnHistory[i].uuid || '') === requestedTurnId) {
          continuationPrompt = preTurnHistory[i];
          break;
        }
      }
    }
    if (!continuationPrompt) continuationPrompt = continuationFallbackPrompt;
  }
  const continuationTurnId = permissionContinuation
    ? String(continuationPrompt?.uuid || permissionContinuation.turnId || '').trim()
    : '';
  const runtimeInput = _runtimeInputBaseForSession(session.id, session, {
    inputId: msg.runtimeInputId || msg.runtime_input_id || (msg.queueItemId || msg.queue_item_id
      ? `memda:${msg.queueItemId || msg.queue_item_id}`
      : (clientMessageId ? `memda:${clientMessageId}` : '')),
    messageId: msg.messageId || msg.message_id || '',
    mode: msg.source === 'queue' ? 'mailbox' : 'inline',
    source: msg.source === 'queue'
      ? 'queue'
      : (msg.source === 'remote-api' || msg.source === 'mobile' ? 'mobile' : (msg.source === 'permission-resume' ? 'runtime' : 'composer')),
    text: msg.text || '',
    attachments: turnAttachments,
    action: 'memda-message',
    metadata: {
      agentMode,
      agentKind,
      taskType,
      source: msg.source || 'composer',
      clientMessageId,
      ...(CTM_SUBMIT_ACK_TRUTH && clientMessageId
        ? { text_hash: S.remoteRelayStore.submissionTextHash(msg.text || '') }
        : {}),
      queueItemId: msg.queueItemId || msg.queue_item_id || '',
    },
  });
  const _acceptT0 = Date.now(); if (!await _acceptMemdaSubmissionEnvelope(ws, session, msg, internal, runtimeInput)) return;
  const acceptMs = Date.now() - _acceptT0;
  if (MEMDA_ACTIVITY_RECENCY_ENABLED) {
    _markMeaningfulActivity(session, 'memda-input', Date.now());
  }
  let turnAnchor = null;
  if (permissionContinuation) {
    // handleMemdaPermissionResponse has already durably closed the orphaned
    // permission before entering this runner. Reuse the requesting prompt's
    // identity, but do not append either a second resolution or a synthetic user
    // message: both would split one logical turn during history replay.
    turnAnchor = { uuid: continuationTurnId || crypto.randomUUID() };
  } else if (isRetryResend) {
    const retryPrompt = (clientContextHistory.length ? clientContextHistory : persistedBranchHistory || [])
      .findLast((message) => String(message?.uuid || '') === retryOfMessageId);
    if (persistedBranchHistory && persistedBranchHistory.length && !retryPrompt) {
      if (CTM_SUBMIT_ACK_TRUTH) {
        await Promise.resolve(_recordRuntimeInputResultForSession(
          session.id, session, runtimeInput, 'rejected', 'retry_prompt_not_found',
        ));
      }
      _sendMemdaSubmissionStatus(ws, session.id, clientMessageId, 'blocked', {
        reason: 'retry_prompt_not_found',
        message: 'The prompt selected for retry is not on this conversation path.',
        source: msg.source || 'composer',
      });
      return;
    }
    turnAnchor = { uuid: retryOfMessageId };
    session._memdaLastTranscriptUuid = retryOfMessageId;
  } else {
    turnAnchor = S.memdaTranscript.appendUserMessage(session.jsonlPath, {
      sessionId: session.id,
      chatSessionId: session.chatSessionId,
      uuid: clientMessageId || undefined,
      parentUuid: userParentUuid,
      cwd: session.cwd,
      text: msg.text,
      modelId: selectedModel,
      modelProvider: selectedProvider || session.model_provider || '',
      attachments: turnAttachments,
      branchEdit: isBranchEditResend,
      forkedFromMessageId,
      branchId,
    });
    _recordMemdaTranscriptAppend(session, turnAnchor);
    _appendMemdaUserRowAtSubmit(session, turnAnchor);
    if (isBranchEditResend) {
      const conversationSessionId = String(session.chatSessionId || session.agentSessionId || '');
      S.enqueueConversationEditBridge({
        conversationSessionId,
        prompt: msg.text,
        sourceMessageId: turnAnchor.uuid,
        editOfSourceMessageId: forkedFromMessageId,
        attachments: turnAttachments,
        requestJson: (requestPath, options) => S.memdaClient.requestJson(requestPath, options),
        materializePriorHistory: async () => S.materializeConversationSource({
          source: { ...session, abortController: null },
          conversationSessionId,
          loadHistory: async () => persistedTurnContext?.history || [],
          statTranscript: async () => ({ size: 0, mtimeMs: 0 }),
          requestJson: (requestPath, options) => S.memdaClient.requestJson(requestPath, options),
          checkCoverage: false,
          withLease: false,
        }),
        onError: (error) => {
          console.warn('[memda-ledger] deferred edit append failed:', error.code || error.message);
        },
      });
    }
  }
  const _appendedAt = Date.now(); // Never await the cache import
  void _cacheMemdaSessionConversation(session).catch((e) => errorSink.report('memda-submit:cache', e, { sessionId: session.id }));
  const continuationAccepted = permissionContinuation || isRetryResend, _confirmT0 = Date.now();
  const deliveryRecorded = continuationAccepted
    ? true
    : await _confirmMemdaSubmissionDelivery(ws, session, msg, runtimeInput);
  const confirmMs = Date.now() - _confirmT0;
  if (deliveryRecorded) {
    const sentDetails = {
      reason: continuationAccepted ? 'continuation_accepted' : 'durable_user_message_appended',
      message: continuationAccepted ? 'Continuation accepted' : 'Sent',
      signal: continuationAccepted ? 'continuation_accepted' : 'durable_row',
      source: msg.source || 'composer',
      // The id the history read will serve this prompt's row under; the client pairs its optimistic row with it.
      turnId: continuationAccepted ? '' : S.memdaStoredTurnIdForPrompt(session.id, turnAnchor && turnAnchor.uuid, msg.text),
    };
    _sendMemdaSubmissionStatus(ws, session.id, clientMessageId, 'sent', sentDetails);
    _broadcastMemdaSubmissionStatus(session, ws, clientMessageId, 'sent', sentDetails);
  }
  if (!permissionContinuation && msg.echoUser) {
    console.log(`[queue-diag] echo memda-user session=${session.id} source=${msg.source || ''} clients=${Array.isArray(session.clients) ? session.clients.length : 0} contentLen=${String(msg.displayText || msg.text || '').length}`);
    broadcastToSession({
      type: 'memda-user',
      id: session.id,
      content: msg.displayText || msg.text || '',
      timestamp: Date.now(),
      attachments: turnAttachments,
      // Stable identity so the client renders one bubble per logical message: the
      // durable jsonl uuid (upsert-by-id dedups a duplicate echo) and the queue item
      // id (reconciles the pending bubble with the echoed bubble).
      messageUuid: (turnAnchor && turnAnchor.uuid) || '',
      clientMessageId: (turnAnchor && turnAnchor.uuid) || '',
      queueItemId: msg.queueItemId || msg.queue_item_id || '',
      ..._memdaLiveFrameOrderStamp(session, turnAnchor && turnAnchor.uuid),
    });
  } else if (msg.source === 'queue') {
    console.log(`[queue-diag] queue dispatch had NO echoUser session=${session.id} (user message will NOT be shown)`);
  }

  session.abortController = new AbortController();
  session._memdaTurnStartedAt = Date.now();
  session._memdaLastPartAt = 0;
  session._memdaInfraAbort = null;
  // A fresh turn starts
  // with no open permission requests of its own; a stray unresolved id from a
  // prior turn (e.g. its permission_resolved event was lost to a dropped
  // connection) must not permanently exempt this session's future turns from
  // the watchdog.
  if (session._memdaOpenPermissionIds) session._memdaOpenPermissionIds.clear();
  if (msg.source === 'queue') console.log(`[queue-trace] turn OCCUPIES session=${session.id} source=queue text="${String(msg.text || '').slice(0, 40)}" — session now BUSY (abortController set)`);
  _markServerSessionTurnOpen(session, Date.now(), 'memda-turn-started');
  const memdaTurnOpenLatencyMs = Date.now() - _appendedAt, memdaTurnOpenWaits = { contextMs, acceptMs, confirmMs };
  recordSessionDiagnostic(session.id, 'memda-turn-open-latency', { ms: memdaTurnOpenLatencyMs, waits: memdaTurnOpenWaits });
  if (memdaTurnOpenLatencyMs > 5000) console.error('[memda-submit] turn-open latency', { sessionId: session.id, ms: memdaTurnOpenLatencyMs, waits: memdaTurnOpenWaits });
  const turnToolCalls = [];
  const runtimeTurnId = S.resolveMemdaRuntimeTurnId({
    permissionContinuation: Boolean(permissionContinuation),
    continuationTurnId,
    clientMessageId,
    turnAnchorId: turnAnchor.uuid,
    retryResend: isRetryResend,
  });
  session._memdaRuntimeTurnId = runtimeTurnId;
  session._memdaStoppedEarlyInfo = null;
  let memdaTerminalWritten = false;
  let canonicalAssistantAppend = null, canonicalMessageProjected = false, canonicalNoAnswer = false;
  const completeRuntimeTurn = async (status, summary) => {
    let goalProjection = runtimeWorkRegistry.snapshot(session.id, { hydrate: false }).goal || null;
    try {
      goalProjection = await _refreshRuntimeGoalProjectionForSession(session.id) || goalProjection;
    } catch (error) {
      recordSessionDiagnostic(session.id, 'runtime-goal-projection-turn-close-failed', {
        turnId: runtimeTurnId,
        error: error?.message || String(error || ''),
      });
    }
    runtimeWorkRegistry.completeTurn({
      sessionId: session.id,
      turnId: runtimeTurnId,
      status,
      summary,
    });
    S.completeRuntimeTurnRecord(dbModule, {
      ctmSessionId: session.id,
      agentSessionId,
      turnId: runtimeTurnId,
      status,
      summary,
      goalProjection,
      metadata: goalProjection ? {
        goalTurnProjection: S.runtimeTurnProjectionForGoal(goalProjection),
      } : {},
      logger: console,
    });
    return goalProjection;
  };
  let runtimeRoute = null;
  try {
    runtimeRoute = await S.runtimeRegistry.recordRuntimeRouteResolved(dbModule, {
      ctmSessionId: session.id,
      agentSessionId,
      turnId: runtimeTurnId,
      adapter: 'memda',
      requestedModel: msg.model || session.model_id || 'auto',
      resolvedModel: selectedModel || session.model_id || '',
      provider: selectedProvider || session.model_provider || '',
      providerId: msg.provider_id || msg.model_provider_id || session.model_provider_id || '',
      registryId: msg.model_registry_id || msg.modelRegistryId || session.model_registry_id || '',
      routeSource: modelPinned ? 'session_override' : 'default',
      supportsImages: S.runtimeRegistry.modelSupportsImages({
        provider: selectedProvider || session.model_provider || '',
        resolvedModel: selectedModel || session.model_id || '',
      }),
      supportsTools: true,
      supportsMcp: true,
      metadata: {
        source: msg.source || 'composer',
        agentMode,
        agentKind,
        taskType,
        attachmentCount: turnAttachments.length,
      },
      createdAtMs: Date.now(),
    });
    if (runtimeRoute?.descriptor && typeof dbModule.upsertRuntimeTurn === 'function') {
      void _detachOwnerMutation('runtime-route-turn', () => dbModule.upsertRuntimeTurn({
        ctmSessionId: session.id,
        agentSessionId,
        turnId: runtimeTurnId,
        status: 'open',
        openedAtMs: Date.now(),
        modelRoute: runtimeRoute.descriptor,
      }));
    }
  } catch (err) {
    recordSessionDiagnostic(session.id, 'runtime-route-record-failed', {
      error: err && err.message ? err.message : String(err || ''),
      model_id: selectedModel || session.model_id || '',
      model_provider: selectedProvider || session.model_provider || '',
    });
  }
  runtimeWorkRegistry.startTurn({
    sessionId: session.id,
    agentSessionId,
    turnId: runtimeTurnId,
    prompt: msg.text || '',
    provider: selectedProvider || session.model_provider || '',
    model: selectedModel || session.model_id || '',
    cwd: session.cwd || '',
    workerScope: 'memda-daemon',
  });
  _broadcastRuntimeWorkState(session.id, 'turn-started');
  const readyWaitToolId = `memda-ready-${turnAnchor.uuid || crypto.randomUUID()}`;
  let readyWaitToolStarted = false;
  let readyWaitToolFinished = false;
  let readyRetryCount = 0;

  const emitMemdaProgress = (event) => {
    if (!event || typeof event !== 'object') return;
    // fix: one flat translation feeds WORK-bar/registry/broadcast alike (transcript part below keeps the RAW event).
    const liveEvent = event.type === 'cli_fallback_tool' ? S.cliFallbackToolToFlatEvent(event) : event;
    if (liveEvent.type === 'tool_call' || liveEvent.type === 'tool_result' || liveEvent.type === 'tool_done'
      || liveEvent.type === 'permission_request' || liveEvent.type === 'permission_resolved'
      || liveEvent.type === 'skill_loaded' || liveEvent.type === 'skill_load_failed') {
      S.applyMemdaToolEvent(turnToolCalls, liveEvent);
    }
    // _memdaProgressTranscriptPart has no
    // permission_request/permission_resolved branch BY DESIGN: Memda already
    // durably persists those parts itself, and synthesizing a twin here would
    // double-write conversation rows. That means _appendMemdaPart's choke point
    // (the ONLY other place `_memdaLastPartAt` is bumped — see its own comment)
    // never runs for a park, so the watchdog's quiet clock kept ticking under a
    // healthy, parked turn. Bump the SAME clock explicitly here, beside that
    // choke point: one variable, two writers, both commented. Also track the
    // in-memory open-permission id set the watchdog tick reads as
    // pendingEscalationRowsExist — cheap (a Set, no DB/fs) and exact
    // for the live process, unlike the off-thread projection this backs up.
    if (S.serverConfig.CTM_MEMDA_PARK_LIVENESS !== '0'
      && S.memdaLivenessBumpForProgressEvent(event.type)) {
      session._memdaLastPartAt = Date.now();
      const permId = String(event.permId || event.perm_id || '');
      if (permId) {
        if (event.type === 'permission_request') {
          if (!session._memdaOpenPermissionIds) session._memdaOpenPermissionIds = new Set();
          session._memdaOpenPermissionIds.add(permId);
        } else if (session._memdaOpenPermissionIds) {
          session._memdaOpenPermissionIds.delete(permId);
        }
      }
    }
    // Durably persist the live usage snapshot so the header chip (_sessionTokenSummary)
    // reads the real contextTokens/cost instead of the stale per-conversation DB estimate — see
    // _recordMemdaUsageSnapshotRuntimeTruth above.
    if (event.type === 'usage' && event.usage && typeof event.usage === 'object') {
      _recordMemdaUsageSnapshotRuntimeTruth(session, event.usage, {
        agentSessionId,
        provider: selectedProvider || session.model_provider || '',
        model: selectedModel || session.model_id || '',
      });
    }
    runtimeWorkRegistry.applyMemdaProgress({
      sessionId: session.id,
      agentSessionId,
      turnId: runtimeTurnId,
      event: liveEvent,
      provider: selectedProvider || session.model_provider || '',
      model: selectedModel || session.model_id || '',
      workerScope: 'memda-daemon',
    });
    if (event.type === 'cancelled' || event.type === 'turn_terminal') Object.assign(event, _memdaLiveFrameOrderStamp(session, runtimeTurnId));
    broadcastToSession({ type: 'memda-progress', id: session.id, event: liveEvent });
    _broadcastRuntimeWorkState(session.id, 'runtime-progress');
    const part = _memdaProgressTranscriptPart(event);
    if (part) {
      _appendMemdaPart(session, part.partType, part.data);
      _persistMemdaSessionOffThread(session.id, session);
    }
  };

  const startReadyWaitTool = (retryInfo) => {
    readyRetryCount += 1;
    if (readyWaitToolStarted) return;
    readyWaitToolStarted = true;
    emitMemdaProgress({
      type: 'tool_call',
      id: readyWaitToolId,
      tool: 'memda_service',
      summary: 'Waiting for Memda to become ready',
      input: {
        service: 'memda',
        next_attempt: retryInfo.nextAttempt,
        max_attempts: retryInfo.maxAttempts,
        retry_in_ms: retryInfo.delayMs,
        reason: _shortMemdaReadyError(retryInfo.error),
      },
    });
  };

  const finishReadyWaitTool = (err = null) => {
    if (!readyWaitToolStarted || readyWaitToolFinished) return;
    readyWaitToolFinished = true;
    const unavailable = err && (err.memdaReadyRetryExhausted || S.isRetriableMemdaReadyError(err));
    emitMemdaProgress({
      type: 'tool_result',
      id: readyWaitToolId,
      tool: 'memda_service',
      summary: unavailable
        ? 'Memda unavailable after retry window'
        : `Memda ready after ${readyRetryCount} ${readyRetryCount === 1 ? 'retry' : 'retries'}`,
      result: JSON.stringify({
        status: unavailable ? 'unavailable' : 'ready',
        retries: readyRetryCount,
        elapsed_ms: err?.memdaReadyElapsedMs || null,
      }),
      error: unavailable ? _friendlyMemdaReadyFailure(err) : null,
    });
  };

  emitMemdaProgress(S.createWaitingForModelEvent({
    reasoningEffort: selectedReasoningEffort,
  }));

  try {
    let result = null;
    S.beginMemdaTurnObservation(session);
    const contextSession = msg.contextSessionId ? getSession(msg.contextSessionId) : null;
    const chatContext = S.resolveMemdaChatContext({
      session,
      contextSession,
      requestedCwd: msg.cwd,
    });
    const effectiveCwd = chatContext.cwd || session.cwd;
    if (chatContext.ignoredContextCwd || chatContext.ignoredRequestedCwd) {
      recordSessionDiagnostic(session.id, 'memda-chat-cwd-override-ignored', {
        effectiveCwd,
        cwdSource: chatContext.source,
        contextSessionId: chatContext.contextSessionId || '',
        contextSessionLabel: chatContext.contextSessionLabel || '',
        ignoredContextCwd: chatContext.ignoredContextCwd || '',
        ignoredRequestedCwd: chatContext.ignoredRequestedCwd || '',
      });
    }
    const locationHeaders = {};
    const clientIp = ws?._ctmRequest?.socket?.remoteAddress || '';
    if (clientIp) locationHeaders['x-forwarded-for'] = clientIp;
    const userAgent = ws?._ctmRequest?.headers?.['user-agent'] || '';
    if (userAgent) locationHeaders['user-agent'] = userAgent;
    // Prompt-side prelude only — the durable jsonl user turn
    // (appended above via memdaTranscript.appendUserMessage) keeps the literal
    // "continue" text the user sees; only the text sent to the model this turn
    // gains the interruption marker. No orchestrator/engine changes.
    const memdaOutboundMessage = memdaResumeContext.inject
      ? `${memdaResumeContext.context}\n\n${msg.text}`
      : msg.text;
    const upstream = await S.retryMemdaReadyRequest(async () => {
      let sawStreamEvent = false;
      try {
        const endpoint = isMemdaCodingTurn
          ? '/api/memda/coding/turn?stream=1'
          : '/api/memda/chat?stream=1';
        const response = await S.memdaClient.requestSse(endpoint, {
          method: 'POST',
          signal: session.abortController.signal,
          headers: locationHeaders,
          body: {
            message: memdaOutboundMessage,
            // One replay-stable identity per user turn. Keep chatSessionId and
            // agentSessionId stable; Memda uses this id only for the live run,
            // steering, and its exactly-once terminal journal.
            codingRunId: runtimeTurnId,
            session_id: session.chatSessionId,
            channel: 'ctm-session',
            agentMode,
            agentKind,
            taskType,
            ctmSessionId: session.id,
            agentSessionId,
            chatSessionId: session.chatSessionId,
            jsonlPath: session.jsonlPath,
            includeSessionFile: true,
            transcriptMessageOwner: isMemdaCodingTurn ? 'ctm' : undefined,
            externalTranscriptMessages: isMemdaCodingTurn ? true : undefined,
            chrome_door: await resolveTurnChromeDoorField(session, isMemdaCodingTurn),
            // Seed the coding agent's compaction trigger with the real context
            // occupancy on resume/turn-0, when Memda has no live provider usage
            // yet (lastTurnRawUsage === null) and would otherwise fall back to an
            // image-blind chars/4 estimate that under-fires. `_lastRuntimeContextTruth`
            // is the SAME durable snapshot _recordMemdaUsageSnapshotRuntimeTruth
            // persists, primed off-thread by the heartbeat batch — read from cache
            // here (never a synchronous latestContextTruth on the event loop). Memda
            // only consults this when it has no live usage, so sending it every turn
            // is harmless.
            resumeContextTokens: isMemdaCodingTurn
              ? (Number(session._lastRuntimeContextTruth?.ctx) || undefined)
              : undefined,
            model: selectedModel || undefined,
            provider: selectedProvider || undefined,
            // The session's chip pin, honored as an exact row by Memda's
            // resolveModelSelection — undefined (never '') when unset. Same
            // msg-over-session precedence as the telemetry fields above.
            model_registry_id: msg.model_registry_id || msg.modelRegistryId || session.model_registry_id || undefined,
            model_provider_id: msg.provider_id || msg.model_provider_id || session.model_provider_id || undefined,
            reasoningEffort: selectedReasoningEffort || undefined,
            modelPinned,
            allowProviderFallback,
            cwd: effectiveCwd,
            attachments: turnAttachments.length ? turnAttachments : undefined,
            contextMessages: codingContextMessages
              || (clientContextHistory.length ? clientContextHistory : undefined),
            parentUuid: userParentUuid,
            currentMessageId: clientMessageId || undefined,
            branchEdit: isBranchEditResend,
            retryOfMessageId: retryOfMessageId || undefined,
            projectionRequested: isBranchEditResend,
            contextPolicy,
            branchId,
            forkedFromMessageId,
            externalActionApprovals: externalActionApprovals.length ? externalActionApprovals : undefined,
            context: {
              cwd: effectiveCwd,
              projectPath: effectiveCwd,
              ctmSessionId: session.id,
              agentSessionId,
              chatSessionId: session.chatSessionId,
              codingRunId: runtimeTurnId,
              jsonlPath: session.jsonlPath,
              agentMode,
              agentKind,
              taskType,
              contextPolicy,
              branchId,
              forkedFromMessageId,
              contextSessionId: chatContext.contextSessionId,
              contextSessionLabel: chatContext.contextSessionLabel,
              cwdSource: chatContext.source,
              modelSelectionSource: modelPinned ? 'manual' : 'session-default',
            },
          },
          onEvent: (event) => {
            if (!event || typeof event !== 'object') return;
            if (event.type === 'turn_event') {
              const projected = S.projectCanonicalTurnEvent({
                frame: event,
                session,
                runtimeTurnId,
                memdaTranscript: S.memdaTranscript,
                recordTranscriptAppend: _recordMemdaTranscriptAppend,
                appendPart: _appendMemdaPart,
                appendTerminal: _appendMemdaTurnTerminal,
              });
              canonicalAssistantAppend = projected.assistantAppend || canonicalAssistantAppend;
              canonicalMessageProjected = canonicalMessageProjected || !!projected.assistantAppend || projected.noAnswer;
              canonicalNoAnswer = projected.terminalWritten ? projected.noAnswer : !canonicalAssistantAppend && (canonicalNoAnswer || projected.noAnswer);
              memdaTerminalWritten = memdaTerminalWritten || projected.terminalWritten;
            }
            S.observeMemdaSessionTurnEvent(session, event);
            _observeMemdaWorkspaceActivity(session, runtimeTurnId, event);
            sawStreamEvent = true;
            if (event.type === 'done') {
              result = event.data || event;
              return;
            }
            if (event.type === 'error') {
              const err = new Error(event.message || event.error || 'Memda chat failed');
              if (event.providerError) {
                err.code = event.code || 'AI_PROVIDER_ERROR';
                err.providerError = event.providerError;
              }
              throw err;
            }
            // A pending approval flips the session to "Needs You"; resuming clears it.
            if (event.type === 'lane_event') {
              const laneName = event.data?.name || event.name || '';
              if (laneName === 'session.waiting') {
                _setMemdaSessionWaiting(session, event.data?.reason || 'Waiting for your approval');
              } else if (laneName === 'session.running') {
                _clearMemdaSessionWaiting(session);
              }
            } else if (event.type === 'permission_resolved') {
              _clearMemdaSessionWaiting(session);
            } else if (event.phase === 'needs_you') {
              // The orchestrator's `run.stopped_early` / needs_you progress
              // event (coding-orchestrator.js emitProgress) carries the ONE piece of
              // evidence deriveCodingOutcome() drops: why the run stopped early. Capture
              // it now so the turn-completion mapping below can give it its own
              // stopped_early terminal status instead of collapsing into whatever the
              // generic completion bucket says, and flip the sidebar to Needs You
              // immediately rather than waiting for the turn to fully unwind.
              session._memdaStoppedEarlyInfo = {
                reason: String(event.detail?.reason || ''),
                message: String(event.message || event.detail?.message || 'Stopped early — needs you'),
                // The orchestrator's stoppedEvent.unfinishedTodos was
                // dropped here, so the UI could never tell "3 items left"
                // from "none" (buildStoppedEarlyNotice's false "Remaining:"
                // claim in the production case had the same root
                // cause). classifyMemdaTurnOutcome/normalizeTurnTerminalData
                // cap this at 5 x 200 chars on the way into the terminal record.
                unfinishedTodos: Array.isArray(event.detail?.unfinishedTodos) ? event.detail.unfinishedTodos : [],
              };
              _setMemdaSessionWaiting(session, session._memdaStoppedEarlyInfo.message);
            }
            emitMemdaProgress(event);
          },
        });
        if ([502, 503, 504].includes(Number(response.status))) {
          let parsed = null;
          try { parsed = JSON.parse(response.body || '{}'); } catch { /* expected: a 502/503/504 from the gateway is often a non-JSON proxy error page; `parsed` stays null and the !parsed?.providerError branch below raises the unavailable error. */ }
          if (!parsed?.providerError) {
            throw S.createMemdaUnavailableError(parsed?.message || parsed?.error || `Memda unavailable (${response.status})`, {
              status: response.status,
              body: response.body,
            });
          }
        }
        return response;
      } catch (err) {
        if (sawStreamEvent) err.memdaStreamStarted = true;
        throw err;
      }
    }, {
      signal: session.abortController.signal,
      delaysMs: MEMDA_CHAT_READY_RETRY_DELAYS_MS,
      onRetry: startReadyWaitTool,
    });
    finishReadyWaitTool(null);
    if (upstream.status >= 400) {
      let parsed = null;
      try { parsed = JSON.parse(upstream.body || '{}'); } catch { /* expected: a >=400 chat response body is not guaranteed to be JSON; `parsed` stays null and the Error below falls back to the raw status text. */ }
      const err = new Error(parsed?.message || parsed?.error || `Memda chat failed (${upstream.status})`);
      if (parsed?.providerError) {
        err.code = parsed.code || 'AI_PROVIDER_ERROR';
        err.providerError = parsed.providerError;
      }
      throw err;
    }
    if (!result && isMemdaCodingTurn) {
      result = await S.resolveMemdaTurnResult({
        observation: session._memdaTurnObservation,
        codingRunId: runtimeTurnId,
        ledgerSessionId: session.id,
        ledgerTurnId: clientMessageId || runtimeTurnId,
        requestJson: (requestPath, options) => S.memdaClient.requestJson(requestPath, options),
        signal: session.abortController.signal,
        completionMetadata: {
          codingRunId: runtimeTurnId,
          sessionId: session.chatSessionId,
          model: selectedModel || session.model_id || '',
          provider: selectedProvider || session.model_provider || '',
        },
      });
    }
    if (!result) throw new Error('Memda turn ended without a final response');
    if (session._memdaCancelRequested) throw _createMemdaCancelledError();
    const externalActionAudit = S.auditExternalActionReply({
      reply: result.reply,
      toolCalls: turnToolCalls,
      pendingActions: pendingExternalActions,
      externalActionApprovals,
    });
    if (externalActionAudit.reply !== result.reply) {
      result = {
        ...result,
        reply: externalActionAudit.reply,
      };
    }
    if (externalActionAudit.note || externalActionAudit.legacyReplacementRequired) {
      emitMemdaProgress({
        type: 'tool_result',
        id: `external-action-honesty-${turnAnchor.uuid || Date.now()}`,
        tool: 'external_action_controller',
        summary: externalActionAudit.note
          ? 'Recorded external-action audit'
          : 'Blocked unverified external-action completion claim',
        result: JSON.stringify({
          status: externalActionAudit.note ? 'audited' : 'not_executed',
          reason: externalActionAudit.note
            ? 'per_action_external_action_provenance'
            : 'pending_external_action_without_verified_execution',
          actions: externalActionAudit.ledger.actions,
        }),
      });
    }

    const assistantTimestamp = canonicalAssistantAppend?.record?.timestamp || canonicalAssistantAppend?.timestamp || new Date().toISOString();
    const assistantAppend = canonicalMessageProjected ? canonicalAssistantAppend : S.memdaTranscript.appendAssistantMessage(session.jsonlPath, {
      sessionId: session.id,
      chatSessionId: session.chatSessionId,
      uuid: result.messageId || result.message_id || undefined,
      parentUuid: session._memdaLastTranscriptUuid || null,
      cwd: session.cwd,
      text: result.reply,
      model: result.model,
      provider: result.provider,
      modelProvider: result.provider || session.model_provider || '',
      latencyMs: result.latencyMs,
      tokens: result.tokens || {},
      cost: result.cost,
      toolCalls: S.cloneToolCalls(turnToolCalls),
      timestamp: assistantTimestamp,
    });
    if (!canonicalMessageProjected) _recordMemdaTranscriptAppend(session, assistantAppend);
    const externalActionAuditAppend = externalActionAudit.note
      ? _appendMemdaPart(session, 'external_action_audit', {
          text: externalActionAudit.note,
          source: 'external-action-audit',
          ledger: externalActionAudit.ledger,
        })
      : null;
    const completion = result.completion || result.outcome || {};
    const completionStatus = String(completion.status || '').toLowerCase();
    const runtimeCompletionStatus = completionStatus === 'blocked'
      ? 'blocked'
      : (completionStatus === 'failed'
        ? 'failed'
        : (completionStatus === 'read_only_answer'
          ? 'read_only'
          : (completionStatus === 'completed_no_changes' ? 'no_change' : 'completed')));
    const runtimeCompletionSummary = completion.reason
      ? `${completion.status || runtimeCompletionStatus}: ${completion.reason}`
      : 'Completed';
    const goalProjectionAtAttemptEnd = await completeRuntimeTurn(runtimeCompletionStatus, runtimeCompletionSummary);
    _broadcastRuntimeWorkState(session.id, runtimeCompletionStatus === 'completed' ? 'turn-completed' : `turn-${runtimeCompletionStatus}`);
    if (!memdaTerminalWritten) {
      _appendMemdaTurnTerminal(session, runtimeTurnId, {
        ...S.buildMemdaSuccessTerminalData(result, {
          stoppedEarly: session._memdaStoppedEarlyInfo,
          goalProjection: goalProjectionAtAttemptEnd,
        }),
      });
      memdaTerminalWritten = true;
    }
    if (!canonicalNoAnswer) broadcastToSession({
      type: 'memda-response', id: session.id,
      content: result.reply, model: result.model,
      latencyMs: result.latencyMs, tokens: result.tokens, cost: result.cost,
      toolCalls: S.cloneToolCalls(turnToolCalls),
      latencyBreakdown: result.latencyBreakdown,
      timestamp: assistantTimestamp,
      messageUuid: (assistantAppend && assistantAppend.uuid) || '',
      actionAudit: externalActionAuditAppend ? {
        content: externalActionAudit.note,
        timestamp: externalActionAuditAppend.record?.timestamp || assistantTimestamp,
        messageUuid: externalActionAuditAppend.uuid || '',
        ledger: externalActionAudit.ledger,
        ..._memdaLiveFrameOrderStamp(session, turnAnchor.uuid),
      } : null,
      ..._memdaLiveFrameOrderStamp(session, turnAnchor.uuid),
    });
    _recordRuntimeInputResultForSession(session.id, session, runtimeInput, 'delivered', 'memda_turn_completed');
  } catch (err) {
    if (_isMemdaTurnCancelled(session, err)) {
      const cancelEvent = { type: 'cancelled' };
      emitMemdaProgress(cancelEvent);
      await completeRuntimeTurn('cancelled', 'Cancelled');
      _broadcastRuntimeWorkState(session.id, 'turn-cancelled');
      // Additive: the legacy 'cancelled' part above is unchanged for
      // compat; this is the new richer, single truthful terminal record.
      _appendMemdaTurnTerminal(session, runtimeTurnId, S.classifyMemdaTurnOutcome({ path: 'cancelled' }));
      memdaTerminalWritten = true;
      _recordRuntimeInputResultForSession(session.id, session, runtimeInput, 'cancelled', 'memda_turn_cancelled');
    } else {
      finishReadyWaitTool(err);
      const infraAbort = session._memdaInfraAbort;
      const effectiveError = infraAbort
        ? Object.assign(new Error(infraAbort.message || 'Memda stopped responding'), {
            code: infraAbort.code || 'MEMDA_INFRA_ABORT',
          })
        : err;
      const errorMessage = _friendlyMemdaReadyFailure(effectiveError);
      // An infra-abort already has its own distinct
      // handling above (effectiveError), so only classify the ORIGINAL error as
      // transport; a transport-origin connection drop is CTM losing sight of the
      // turn, not the turn failing, so it must not get the turn's terminal verdict.
      const isTransportFailure = !infraAbort && _isMemdaTransportFailure(err);
      // The durable side of this already refuses to call a lost connection a failed
      // turn (_appendMemdaTransportNotice below), but the LIVE work state used to say
      // 'failed' regardless — so the work bar contradicted the transcript notice
      // sitting right under it, and once called a turn dead that went on to
      // produce 22 more rows. 'stopped' is the vocabulary the boot sweep already uses
      // for "this registry lost the turn" (retireTurnWithoutHydration) and the only
      // one both halves already render; the summary carries what CTM actually knows.
      // The DB turn row follows suit: runtimeTurnDbStatusForCompletion maps anything
      // that isn't failed/cancelled to 'closed', so no 'failed' verdict is persisted.
      const runtimeCompletion = isTransportFailure
        ? { status: 'stopped', summary: MEMDA_TRANSPORT_LOST_SUMMARY, reason: 'turn-disconnected' }
        : { status: 'failed', summary: errorMessage || 'Failed', reason: 'turn-failed' };
      await completeRuntimeTurn(runtimeCompletion.status, runtimeCompletion.summary);
      _broadcastRuntimeWorkState(session.id, runtimeCompletion.reason);
      broadcastToSession({
        type: 'memda-error',
        id: session.id,
        error: errorMessage,
        code: effectiveError.code,
        providerError: effectiveError.providerError || null,
        // Additive: lets a live client tell "we lost the connection" apart from
        // "the turn failed" without re-deriving the closed code set client-side.
        transportNotice: isTransportFailure || undefined,
        ..._memdaLiveFrameOrderStamp(session, turnAnchor.uuid),
      });
      if (isTransportFailure) {
        // `_memdaLastPartAt` is zeroed at turn start and bumped by every appended
        // part, so a non-zero value here is hard evidence this turn's prompt
        // reached Memda and Memda was producing — read it BEFORE the notice
        // append below, which bumps it itself. Without this the input is recorded
        // 'rejected', and submission-ack.js turns that into a "failed" acknowledgement
        // for a prompt that was in fact delivered (ECONNREFUSED, where nothing ever
        // landed, is the one transport code that really is a rejection).
        const promptReachedMemda = Number(session._memdaLastPartAt || 0) > 0;
        // Do NOT call _appendMemdaTurnTerminal here — no metadata.terminal write
        // for a transport failure. Record a visible notice on the turn
        // instead, anchored to the turn's own originating message.
        _appendMemdaTransportNotice(session, userParentUuid, errorMessage, effectiveError);
        _recordRuntimeInputResultForSession(
          session.id,
          session,
          runtimeInput,
          promptReachedMemda ? 'delivered' : 'rejected',
          effectiveError.code || errorMessage || 'memda_transport_failed',
        );
      } else {
        const terminalOutcome = S.classifyMemdaTurnOutcome({
          path: 'error',
          err: {
            code: effectiveError.code,
            message: errorMessage,
            providerError: effectiveError.providerError || null,
          },
        });
        S.memdaHistoryRepairMetrics.recordTurnFailure({
          turnId: runtimeTurnId,
          sessionId: session.id,
          source: terminalOutcome.source,
          error: effectiveError,
          logger: console,
        });
        // Additive: keep writing the legacy 'error' part unchanged for compat.
        _appendMemdaPart(session, 'error', {
          message: errorMessage || 'Memda chat failed',
          code: effectiveError.code,
          providerError: effectiveError.providerError || null,
        });
        _appendMemdaTurnTerminal(session, runtimeTurnId, terminalOutcome);
        memdaTerminalWritten = true;
        _recordRuntimeInputResultForSession(
          session.id,
          session,
          runtimeInput,
          'rejected',
          effectiveError.code || errorMessage || 'memda_turn_failed',
        );
      }
    }
  } finally {
    // The reason for the browser push must distinguish a watchdog kill
    // from a plain cancel from a plain run-end ('run_closed' |
    // 'watchdog_quiet' | 'orphan_reconciled' | 'turn_cancelled'). The
    // watchdog trip path (`_tripMemdaTurnWatchdog`) only sets
    // `_memdaInfraAbort` and aborts — it never runs its own DB/broadcast
    // pass, so this finally block IS the watchdog's terminalization site too;
    // the flag it stamps is how this block tells the two apart.
    const wasWatchdogTripped = !!session._memdaWatchdogTripped;
    const ackReason = wasWatchdogTripped ? 'watchdog_quiet'
      : (session._memdaCancelRequested ? 'turn_cancelled' : 'run_closed');
    const dbTerminalReason = wasWatchdogTripped ? 'watchdog_quiet'
      : (session._memdaCancelRequested ? 'turn_cancelled' : 'turn_closed');
    try {
      const pendingPermissions = await Promise.resolve(dbModule.getPendingEscalations(session.id));
      const turnPermissions = (pendingPermissions || []).filter((row) => {
        const rowRuntimeTurnId = String(row.runtime_turn_id || row.turn_id || '');
        return !rowRuntimeTurnId || rowRuntimeTurnId === String(runtimeTurnId);
      });
      for (const row of turnPermissions) {
        const closed = await S.closeMemdaPermissionsForClosedRun({
          db: dbModule,
          sessionId: session.id,
          requestId: row.memda_request_id,
          terminalReason: dbTerminalReason,
          ackReason,
          pushEnabled: _memdaPermissionExpiryPushEnabled(),
          clearEnabled: _memdaClearOnCloseEnabled(),
          broadcast: (frame) => broadcastToSession(session.id, session, frame),
          clearParked: _clearMemdaParkedPermissions,
          report: (phase, error) => console.warn(`[memda-permission-expiry] ${phase} failed session=${session.id}:`, error?.message || error),
        });
        if (!closed?.rows?.length) continue;
        await S.resolveMemdaApprovalLifecycle({
          db: dbModule,
          runtimeApprovals: S.runtimeApprovals,
          permId: row.memda_request_id,
          sessionId: session.id,
          decision: 'expired',
        });
      }
    } catch (error) {
      recordSessionDiagnostic(session.id, 'memda-permission-terminal-reconcile-error', {
        turnId: runtimeTurnId,
        error: error?.message || String(error),
      });
    }
    session.abortController = null;
    session._memdaCancelRequested = false;
    session._memdaWatchdogTripped = false;
    session._memdaInfraAbort = null;
    session._memdaTurnStartedAt = 0;
    session._memdaRuntimeTurnId = '';
    session._memdaStoppedEarlyInfo = null;
    // This Set is maintained across the life of a turn (cleared at turn
    // start, populated per permission_request/permission_resolved progress
    // events); a turn that just closed can't have anything meaningfully
    // "open" anymore, so clear it here too rather than leaving it to the
    // NEXT turn's start-of-turn clear.
    if (session._memdaOpenPermissionIds) session._memdaOpenPermissionIds.clear();
    S.clearMemdaTurnObservation(session);
    if (msg.source === 'queue') console.log(`[queue-trace] turn ENDED session=${session.id} source=queue text="${String(msg.text || '').slice(0, 40)}" — session now FREE, firing memda-turn-finished wake`);
    // A turn never ends still "waiting" on a MID-TURN approval flag. Every exit path
    // above now writes exactly one turn_terminal, which itself owns the post-turn
    // waiting state (needs-you family statuses stay waiting; completed clears it —
    // see _appendMemdaTurnTerminal). Only fall back to the old unconditional clear if
    // nothing above actually wrote a terminal record (defensive — should be
    // unreachable, but a stuck "Waiting for your approval" badge is worse than a
    // redundant clear).
    if (!memdaTerminalWritten) _clearMemdaSessionWaiting(session);
    _markServerSessionTurnClosed(session, Date.now(), 'memda-turn-finished');
    if (MEMDA_ACTIVITY_RECENCY_ENABLED) {
      _markMeaningfulActivity(session, 'memda-turn-complete', Date.now());
    }
    // Resync the durable row store + notify subscribed clients on EVERY turn close
    // (success, failure, or cancel) — see _syncMemdaDurableRowsAfterTurn for why the
    // success-only fire-and-forget persist above was not enough.
    _syncMemdaDurableRowsAfterTurn(session, 'memda-turn-finished');
    _wakeMemdaQueueSoon(session.id, 'memda-turn-finished');
  }
}
exports.handleMemdaMessageWithTranscriptLease = handleMemdaMessageWithTranscriptLease;

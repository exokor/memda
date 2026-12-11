const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const psmartRouting = require('./18-smart-routing');
const markServer = require('./19-mark-server');
const broadcastAnalysis = require('./25-broadcast-analysis');
const terminalTail = require('./28-terminal-tail');
const waitState = require('./30-wait-state');
const resolveMemda = require('./31-resolve-memda');
const pactiveSession = require('./42-active-session');
const heartbeatToken = require('./46-heartbeat-token');
const crypto = require('crypto');



function normalizeMemdaClientModelSelection({ model, provider, session }) {
  const originalModel = String(model || '');
  let selectedModel = originalModel || session?.model_id || '';
  let selectedProvider = String(provider || '');
  const note = {
    normalized: false,
    reason: '',
    originalModel,
    originalProvider: selectedProvider,
  };

  if (originalModel && originalModel.includes(':')) {
    const firstColon = originalModel.indexOf(':');
    const prefix = originalModel.slice(0, firstColon).toLowerCase();
    const suffix = originalModel.slice(firstColon + 1);
    const knownProvider = /^(anthropic|openai|google|deepseek|moonshot|zai|ollama|mlx)(?:-|$)/.exec(prefix);
    if (suffix && (knownProvider || /-default$/.test(prefix))) {
      selectedModel = suffix;
      if (!selectedProvider && knownProvider) selectedProvider = knownProvider[1];
      note.normalized = true;
      note.reason = 'provider-prefixed-model';
    }
  }

  const canonicalModel = S.canonicalMemdaSessionModelId(selectedModel, selectedProvider);
  if (canonicalModel && canonicalModel !== selectedModel) {
    selectedModel = canonicalModel;
    note.normalized = true;
    note.reason = note.reason ? `${note.reason}+model-alias` : 'model-alias';
  }

  const sessionModel = session?.model_id
    ? S.canonicalMemdaSessionModelId(session.model_id, selectedProvider || session?.model_provider || '')
    : '';
  if (!selectedProvider && (!originalModel || selectedModel === session?.model_id || selectedModel === sessionModel)) {
    selectedProvider = session?.model_provider || '';
  }
  if (!selectedProvider) {
    const inferred = S.resolveModelToRegistry(selectedModel);
    selectedProvider = inferred?.model_provider || '';
  }
  return { model: selectedModel, provider: selectedProvider, note };
}

function _applyMemdaSessionSmartRoutingPreference(session, pref) {
  if (!session || !pref) return false;
  const mode = S.smartRoutingManager.normalizeAutoRoutingMode(pref.smart_routing_mode || pref.smartRoutingMode || '');
  const agentFilter = S.smartRoutingManager.normalizeAgentFilter(pref.smart_routing_agent_filter || pref.smartRoutingAgentFilter || '');
  if (session.type === 'memda') {
    session.smart_routing_mode = mode;
    session.smart_routing_agent_filter = agentFilter;
  } else {
    session.memda_smart_routing_mode = mode;
    session.memda_smart_routing_agent_filter = agentFilter;
  }
  return true;
}

function _memdaSmartRoutingPreferenceForSession(session) {
  const mode = S.smartRoutingManager.normalizeAutoRoutingMode(
    session?.smart_routing_mode
    || session?.smartRoutingMode
    || session?.memda_smart_routing_mode
    || 'models'
  );
  const agentType = S.smartRoutingManager.normalizeAgentFilter(
    session?.smart_routing_agent_filter
    || session?.smartRoutingAgentFilter
    || session?.memda_smart_routing_agent_filter
    || ''
  );
  return { enabled: true, mode, agentType };
}

function _applyMemdaSessionModelPreference(session, pref) {
  if (!session || !pref) return false;
  delete session._memdaModelPayloadCache;
  _applyMemdaSessionSmartRoutingPreference(session, pref);
  if (!pref.model_id) return true;
  if (session.type === 'memda') {
    session.model_id = pref.model_id;
    session.model_provider = pref.provider_type || session.model_provider || null;
    session.model_registry_id = pref.registry_id || '';
    session.model_provider_id = pref.provider_id || '';
    session.model_pinned = pref.pinned !== false;
    session.reasoning_effort = pref.reasoning_effort || null;
    return true;
  }
  session.memda_model_id = pref.model_id;
  session.memda_model_provider = pref.provider_type || '';
  session.memda_model_registry_id = pref.registry_id || '';
  session.memda_model_provider_id = pref.provider_id || '';
  session.memda_model_pinned = pref.pinned !== false;
  session.memda_reasoning_effort = pref.reasoning_effort || null;
  return true;
}

function _isMemdaModelConfigurableSession(session) {
  if (!session) return false;
  if (session.type === 'memda') return true;
  if (S.isMemdaOwnedSession(session)) return true;
  try {
    const identity = session.id ? S.dbModule.getSessionIdentity?.(session.id) : null;
    if (identity?.ctm?.provider === 'memda') return true;
    if (identity?.primaryAgent?.provider === 'memda') return true;
  } catch {}
  return false;
}

function _memdaModelPayload(session, extra = {}) {
  const selection = pactiveSession._memdaModelSelectionForActiveSession(session);
  const smartRouting = _memdaSmartRoutingPreferenceForSession(session);
  return {
    type: 'memda-model',
    id: session.id,
    model_id: selection.model_id || null,
    model_provider: selection.model_provider || null,
    model_registry_id: selection.model_registry_id || '',
    model_provider_id: selection.model_provider_id || '',
    model_pinned: !!selection.model_pinned,
    reasoning_effort: session.type === 'memda'
      ? (session.reasoning_effort || null)
      : (session.memda_reasoning_effort || null),
    smartRouting,
    smart_routing_mode: smartRouting.mode,
    smart_routing_agent_filter: smartRouting.agentType,
    ...extra,
  };
}

function _broadcastMemdaModel(session, extra = {}) {
  if (!session || !session.clients) return;
  const payload = JSON.stringify(_memdaModelPayload(session, extra));
  for (const client of session.clients) {
    if (client.readyState === 1) wsOutbound._wsSend(client, payload);
  }
}

function _hydrateMemdaSessionModelPreference(session, { broadcast = false } = {}) {
  if (!_isMemdaModelConfigurableSession(session)) return null;
  let pref = null;
  try {
    pref = S.dbModule.getSessionModelPreference?.(session.id) || null;
  } catch (e) {
    console.error('[memda-session] model preference read error:', e.message);
    return null;
  }
  if (!_applyMemdaSessionModelPreference(session, pref)) return null;
  if (broadcast) _broadcastMemdaModel(session, { model_source: 'session-preference' });
  return pref;
}

async function _persistMemdaSessionModelPreference(session, msg = {}) {
  if (session) delete session._memdaModelPayloadCache;
  if (!_isMemdaModelConfigurableSession(session)) return null;
  const nativeMemdaSession = session.type === 'memda';
  const rawModel = msg.model_id || msg.model || '';
  const rawProvider = msg.model_provider || msg.provider || '';
  const hasSmartRouting = msg.smartRouting && typeof msg.smartRouting === 'object';
  if (hasSmartRouting) {
    try {
      const routingPref = await S.dbModule.upsertSessionSmartRoutingPreference?.({
        ctmSessionId: session.id,
        agentType: 'memda',
        smartRouting: msg.smartRouting,
      }) || null;
      if (routingPref) _applyMemdaSessionSmartRoutingPreference(session, routingPref);
    } catch (e) {
      console.error('[memda-session] smart routing preference persist error:', e.message);
      wsOutbound.recordSessionDiagnostic(session.id, 'memda-smart-routing-preference-persist-failed', {
        error: e.message,
        smartRouting: msg.smartRouting,
      });
      throw e;
    }
  }
  if (!rawModel) {
    try { await S.dbModule.clearSessionModelPreference?.(session.id); } catch (e) { console.error('[memda-session] model preference clear error:', e.message); }
    if (nativeMemdaSession) {
      session.model_id = null;
      session.model_provider = null;
      session.model_registry_id = '';
      session.model_provider_id = '';
      session.model_pinned = false;
      session.reasoning_effort = null;
      try { await S.dbModule.addStartupTask(session.id, session.title || session.label, '', [], session.cwd, null, 'memda', session.chatSessionId); } catch (e) { console.error('[ctm] addStartupTask (memda model clear) error:', e.message); }
    } else {
      session.memda_model_id = null;
      session.memda_model_provider = null;
      session.memda_model_registry_id = '';
      session.memda_model_provider_id = '';
      session.memda_model_pinned = false;
      session.memda_reasoning_effort = null;
    }
    _broadcastMemdaModel(session, {
      model_id: null,
      model_provider: null,
      model_registry_id: '',
      model_provider_id: '',
      model_pinned: false,
      reasoning_effort: null,
      model_source: 'session-preference-cleared',
    });
    heartbeatToken.broadcastSessionList(true, { reason: 'session-preference-cleared' });
    return null;
  }

  const selection = normalizeMemdaClientModelSelection({
    model: rawModel,
    provider: rawProvider,
    session,
  });
  if (selection.note.normalized) {
    wsOutbound.recordSessionDiagnostic(session.id, 'memda-model-preference-normalized', selection.note);
    console.warn('[memda-session] normalized session model preference:', selection.note);
  }

  const modelId = selection.model;
  const providerType = selection.provider || rawProvider || '';
  const reasoningControl = S.resolveReasoningControl({ providerType, modelId });
  const reasoningEffort = S.validateReasoningEffort(
    reasoningControl,
    msg.reasoning_effort ?? msg.reasoningEffort ?? null,
  );
  if (!providerType) {
    wsOutbound.recordSessionDiagnostic(session.id, 'memda-model-preference-provider-missing', {
      model_id: modelId,
      registry_id: msg.model_registry_id || msg.modelRegistryId || '',
      source: msg.source || 'model-change',
    });
  }

  let pref = null;
  try {
    pref = await S.dbModule.upsertSessionModelPreference?.({
      ctmSessionId: session.id,
      agentType: 'memda',
      providerType,
      providerId: msg.provider_id || msg.model_provider_id || '',
      modelId,
      registryId: msg.model_registry_id || msg.modelRegistryId || '',
      scope: msg.scope || 'session',
      source: msg.source || 'user',
      pinned: msg.pinned !== false,
      reasoningEffort,
    }) || null;
    if (!hasSmartRouting && pref) _applyMemdaSessionSmartRoutingPreference(session, pref);
  } catch (e) {
    console.error('[memda-session] model preference persist error:', e.message);
    wsOutbound.recordSessionDiagnostic(session.id, 'memda-model-preference-persist-failed', {
      error: e.message,
      model_id: modelId,
      provider_type: providerType,
    });
    throw e;
  }

  _applyMemdaSessionModelPreference(session, pref);
  if (nativeMemdaSession) {
    try {
      await S.dbModule.addStartupTask(session.id, session.title || session.label, '', [], session.cwd, session.model_id, 'memda', session.chatSessionId);
    } catch (e) {
      console.error('[ctm] addStartupTask (memda model preference) error:', e.message);
    }
    try {
      await S.dbModule.upsertSession(session.id, {
        agentSessionId: session.chatSessionId,
        provider: 'memda',
        cwd: session.cwd || '',
        projectPath: session.cwd || '',
        title: session.title || session.label || '',
        userRenamed: !!session.userRenamed,
        // Forward the stored SOURCE (falling back to the legacy flag), never a re-derived word.
        titleSource: session.titleSource || (session.userRenamed ? 'user' : ''),
        titleStatus: session.userRenamed ? 'user_renamed' : '',
        jsonlPath: session.jsonlPath || '',
        model: session.model_id || '',
        hostname: S.HOSTNAME,
      });
    } catch (e) {
      console.error('[memda-session] model preference index update error:', e.message);
    }
  }
  try {
    S.telemetry.track('memda_session_model_changed', {
      session_id: String(session.id || '').slice(0, 8),
      provider_type: nativeMemdaSession ? (session.model_provider || '') : (session.memda_model_provider || ''),
      model_id: nativeMemdaSession ? (session.model_id || '') : (session.memda_model_id || ''),
      source: msg.source || 'user',
    });
  } catch {}
  _broadcastMemdaModel(session, { model_source: 'session-preference' });
  heartbeatToken.broadcastSessionList(true, { reason: 'session-preference' });
  return pref;
}

function _smartRoutingIntentForMessage(msg = {}, session = null) {
  const payload = msg.smartRouting || msg.smart_routing || null;
  if (payload && typeof payload === 'object') {
    return S.smartRoutingManager.normalizeSmartRoutingIntent(payload);
  }
  if (session) {
    _hydrateMemdaSessionModelPreference(session, { broadcast: false });
    return S.smartRoutingManager.normalizeSmartRoutingIntent(_memdaSmartRoutingPreferenceForSession(session));
  }
  return S.smartRoutingManager.normalizeSmartRoutingIntent({});
}

// Discovered this as a
// pre-existing dangling call unrelated to any recent merge (it dates from the
// original smart-routing-manager feature) -- `oneLine` (lib/smart-routing-manager
// -skills.js) does the identical one-line-truncate-for-a-reply job but isn't exported, so
// this mirrors its logic locally rather than widening that module's export surface.
function _smartRoutingReplyField(value, maxLen = 120) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > maxLen ? `${text.slice(0, Math.max(0, maxLen - 3))}...` : text;
}

function _smartRoutingCandidateLines(candidates = [], { numbered = false, limit = 5 } = {}) {
  const rows = Array.isArray(candidates) ? candidates.slice(0, limit) : [];
  if (!rows.length) return [];
  const lines = [];
  for (const [idx, row] of rows.entries()) {
    const prefix = numbered ? `${idx + 1}. ` : '- ';
    const title = _smartRoutingReplyField(row.title || row.id || 'session', 80);
    const status = S.smartRoutingManagerSkills.smartRoutingStatusText(row);
    const summary = _smartRoutingReplyField(row.summary || row.latestPrompt || row.unavailableReason || '', 120);
    const score = row.score != null ? ` score ${row.score}` : '';
    const link = row.link ? ` ${row.link}` : '';
    lines.push(`${prefix}${title} (${row.agentType || 'agent'}, ${status}${score})${summary ? ` - ${summary}` : ''}${link}`);
  }
  return lines;
}

function _smartRoutingReplyText(decision, dispatchResult) {
  if (!decision || !decision.routed) {
    if (decision?.code === 'route_needs_confirmation') {
      return [
        decision.reason || 'Routing confidence is low.',
        '',
        ..._smartRoutingCandidateLines(decision.candidates, { numbered: true, limit: 3 }),
        '',
        'Reply with 1, 2, or 3 to route the original prompt, or rephrase with a specific agent/session.',
      ].join('\n').trim();
    }
    return [
      decision?.reason || 'No available session can accept this prompt.',
      '',
      ..._smartRoutingCandidateLines(decision?.candidates, { numbered: false, limit: 5 }),
      decision?.candidates?.length ? '' : '',
      'Open or activate a matching coding-agent session, broaden the agent filter, or switch auto routing out of manager mode.',
    ].join('\n').trim();
  }
  const target = decision.targetSession || {};
  if (!dispatchResult || !dispatchResult.ok) {
    return [
      `Smart routing selected ${target.title || target.id || 'a session'}, but CTM could not deliver the prompt.`,
      '',
      dispatchResult?.message || dispatchResult?.error || 'Delivery failed before the target session accepted input.',
    ].join('\n');
  }
  const label = target.title || target.id || 'target session';
  const agent = target.agentType ? `${target.agentType} ` : '';
  const link = target.link ? `\nSession: ${target.link}` : '';
  const delivery = dispatchResult.queued
    ? `Queued delivery: ${dispatchResult.queueStatus || 'accepted'}${dispatchResult.queueItemId ? ` (${dispatchResult.queueItemId})` : ''}`
    : 'Delivered to target session.';
  return [
    `Routed to ${agent}session: ${label}`,
    `Confidence: ${decision.confidence || 'low'} (${decision.reason || 'selected by routing context'})`,
    delivery,
    link,
  ].filter(Boolean).join('\n');
}

function _smartRoutingManagerSkillInvocation(text) {
  return S.smartRoutingManagerSkills.resolveManagerSkillInvocation(text, {
    supportedCapabilities: Object.keys(S._SMART_ROUTING_MANAGER_SKILL_HANDLERS),
  });
}

function _handleSmartRoutingQuerySkill({ rows, intent, skillInvocation, queryOptions }) {
  const filteredRows = queryOptions.agentType
    ? rows.filter(row => row.agentType === queryOptions.agentType)
    : rows;
  const reply = S.smartRoutingManagerSkills.smartRoutingSessionListMarkdown(filteredRows, intent, queryOptions);
  return {
    decision: {
      ok: true,
      routed: false,
      code: 'session_query',
      reason: 'Returned the current smart-routing session summary.',
      counts: {
        total: filteredRows.length,
        available: filteredRows.filter(row => row.dispatchable).length,
      },
      skill: {
        name: skillInvocation.name,
        capability: 'smart-routing.query',
        args: skillInvocation.args || '',
      },
      query: queryOptions,
    },
    reply,
  };
}

async function _dispatchSmartRoutingManagerPrompt(ws, originalMsg, targetSessionRow, intent) {
  const targetId = String(targetSessionRow?.id || '').trim();
  const target = targetId ? S.sessions.get(targetId) : null;
  if (!target) return { ok: false, error: 'target_session_not_found', message: 'Target session no longer exists.' };
  const text = String(originalMsg.text || '').trim();
  if (!text) return { ok: false, error: 'message_required', message: 'Prompt text is required.' };
  terminalTail.setupQueueForSession(targetId);
  const itemId = `smart-routing:${crypto.randomUUID()}`;
  const state = S.queueEngine.appendItems(targetId, {
    mode: 'auto',
    autoStart: true,
    idleTimeoutMs: 10000,
    items: [{
      id: itemId,
      type: 'inline',
      title: `Smart route from ${String(originalMsg.id || '').slice(0, 8) || 'manager'}`,
      text,
      images: [],
      metadata: {
        origin: 'smart-routing-manager',
        managerSessionId: originalMsg.id || '',
        targetSessionId: targetId,
        targetAgentType: targetSessionRow.agentType || '',
        smartRouting: intent || {},
        decision: {
          targetSessionId: targetId,
          confidence: targetSessionRow.confidence || '',
          score: targetSessionRow.score || 0,
        },
      },
    }],
  });
  return {
    ok: true,
    delivered: false,
    queued: true,
    queueItemId: itemId,
    queueStatus: state?.status || '',
    targetType: target.type === 'memda' || targetSessionRow.agentType === 'memda' ? 'memda' : 'terminal',
  };
}

function _smartRoutingPendingRouteChoice(text, pendingRoute) {
  if (!pendingRoute || !Array.isArray(pendingRoute.candidates) || !pendingRoute.candidates.length) return 0;
  const value = String(text || '').trim().toLowerCase();
  const match = value.match(/^(?:\/route\s+)?([1-9][0-9]?)$/);
  if (!match) return 0;
  const idx = Number(match[1]) || 0;
  return idx >= 1 && idx <= pendingRoute.candidates.length ? idx : 0;
}

function _rememberSmartRoutingTarget(managerSession, targetSession, decision) {
  if (!managerSession || !targetSession) return;
  managerSession._smartRoutingLastRoutedTarget = {
    sessionId: targetSession.id || targetSession.sessionId || '',
    at: Date.now(),
    title: targetSession.title || '',
    agentType: targetSession.agentType || '',
    confidence: decision?.confidence || '',
  };
}

async function _handleMemdaSmartRoutingManagerTurn(ws, msg, session, context = {}) {
  const intent = _smartRoutingIntentForMessage(msg, session);
  if (!intent.enabled || intent.mode !== S.smartRoutingManager.AUTO_ROUTING_MODES.MANAGER) return false;

  const broadcastToSession = context.broadcastToSession || (() => {});
  const selectedModel = context.selectedModel || '';
  const selectedProvider = context.selectedProvider || '';
  const clientMessageId = (typeof msg.clientMessageId === 'string' && msg.clientMessageId)
    || (typeof msg.client_message_id === 'string' && msg.client_message_id)
    || crypto.randomUUID();
  const text = String(msg.text || '').trim();

  const userAppend = S.memdaTranscript.appendUserMessage(session.jsonlPath, {
    sessionId: session.id,
    chatSessionId: session.chatSessionId,
    uuid: clientMessageId,
    parentUuid: session._memdaLastTranscriptUuid || null,
    cwd: session.cwd,
    text,
    modelId: selectedModel || 'smart-routing-manager',
    modelProvider: selectedProvider || 'ctm',
    attachments: [],
  });
  waitState._recordMemdaTranscriptAppend(session, userAppend);
  if (S.MEMDA_ACTIVITY_RECENCY_ENABLED) {
    broadcastAnalysis._markMeaningfulActivity(session, 'memda-input', S.memdaActivityRecency.timestampMs(userAppend.record?.timestamp));
  }
  await resolveMemda._cacheMemdaSessionConversation(session);
  await resolveMemda._refreshMemdaSessionIndex(session);

  session.abortController = new AbortController();
  session._memdaTurnStartedAt = Date.now();
  session._memdaLastPartAt = 0;
  session._memdaInfraAbort = null;
  // See the matching reset at the coding-turn start site below.
  if (session._memdaOpenPermissionIds) session._memdaOpenPermissionIds.clear();
  markServer._markServerSessionTurnOpen(session, Date.now(), 'smart-routing-manager-started', { kind: S.STATUS_EVIDENCE.AGENT_TURN_START, meta: { source: 'smart-routing' } });
  broadcastToSession({ type: 'memda-progress', id: session.id, event: S.createRoutingTurnStateEvent() });

  let decision = null;
  let dispatchResult = null;
  let reply = '';
  try {
    const attachments = Array.isArray(msg.attachments) ? msg.attachments.filter(Boolean) : [];
    if (attachments.length > 0) {
      decision = {
        ok: false,
        routed: false,
        code: 'attachments_not_supported',
        reason: 'Manager routing currently supports text-only prompts.',
      };
    } else {
      const skillInvocation = _smartRoutingManagerSkillInvocation(text);
      let queryOptions = null;
      if (S.smartRoutingManagerSkills.hasCapability(skillInvocation, 'smart-routing.query')) {
        queryOptions = S.smartRoutingManagerSkills.parseSmartRoutingQueryArgs(skillInvocation.args || '');
      }
      const rows = psmartRouting._buildSmartRoutingSessionRows({
        managerSessionId: session.id,
        agentType: queryOptions?.agentType || intent.agentType,
        includeUnavailable: true,
      });
      const skillCapability = (skillInvocation?.capabilities || [])
        .find(capability => S._SMART_ROUTING_MANAGER_SKILL_HANDLERS[capability]);
      const skillHandler = skillCapability ? S._SMART_ROUTING_MANAGER_SKILL_HANDLERS[skillCapability] : null;
      if (skillHandler) {
        const result = skillHandler({
          rows,
          intent: { ...intent, agentType: queryOptions?.agentType || intent.agentType },
          skillInvocation,
          queryOptions: queryOptions || {},
        });
        decision = result.decision;
        reply = result.reply;
      } else {
        const pendingChoice = _smartRoutingPendingRouteChoice(text, session._smartRoutingPendingRoute);
        if (pendingChoice) {
          const pending = session._smartRoutingPendingRoute;
          const target = pending.candidates[pendingChoice - 1];
          decision = {
            ok: true,
            routed: true,
            code: 'route_confirmed',
            mode: pending.intent?.mode || intent.mode,
            agentType: pending.intent?.agentType || intent.agentType,
            targetSession: target,
            score: target.score || pending.score || 0,
            confidence: 'confirmed',
            reason: `User selected candidate ${pendingChoice} for the pending route.`,
            candidates: pending.candidates,
          };
          session._smartRoutingPendingRoute = null;
          dispatchResult = await _dispatchSmartRoutingManagerPrompt(ws, { ...msg, text: pending.prompt }, {
            ...target,
            confidence: decision.confidence,
            score: decision.score,
          }, pending.intent || intent);
          if (dispatchResult?.ok) _rememberSmartRoutingTarget(session, target, decision);
        } else {
          decision = S.smartRoutingManager.selectSmartRoutingSession({
            prompt: text,
            sessions: rows,
            intent,
            currentSessionId: session.id,
            nowMs: Date.now(),
            lastRoutedTarget: session._smartRoutingLastRoutedTarget || null,
          });
          if (decision.code === 'route_needs_confirmation') {
            session._smartRoutingPendingRoute = {
              prompt: text,
              intent,
              candidates: (decision.candidates || []).slice(0, 3),
              score: decision.score || 0,
              createdAt: Date.now(),
            };
          }
          if (decision.routed) {
            dispatchResult = await _dispatchSmartRoutingManagerPrompt(ws, msg, {
              ...(decision.targetSession || {}),
              confidence: decision.confidence,
              score: decision.score,
            }, intent);
            if (dispatchResult?.ok) {
              session._smartRoutingPendingRoute = null;
              _rememberSmartRoutingTarget(session, decision.targetSession, decision);
            }
          }
        }
      }
    }
    if (!reply) reply = _smartRoutingReplyText(decision, dispatchResult);
  } catch (err) {
    decision = {
      ok: false,
      routed: false,
      code: 'manager_route_failed',
      reason: err && err.message ? err.message : String(err || 'Smart routing failed.'),
    };
    reply = _smartRoutingReplyText(decision, null);
    wsOutbound.recordSessionDiagnostic(session.id, 'smart-routing-manager-failed', { error: decision.reason });
  }

  const assistantTimestamp = new Date().toISOString();
  const assistantAppend = S.memdaTranscript.appendAssistantMessage(session.jsonlPath, {
    sessionId: session.id,
    chatSessionId: session.chatSessionId,
    parentUuid: session._memdaLastTranscriptUuid || null,
    cwd: session.cwd,
    text: reply,
    model: 'smart-routing-manager',
    provider: 'ctm',
    modelProvider: 'ctm',
    timestamp: assistantTimestamp,
  });
  waitState._recordMemdaTranscriptAppend(session, assistantAppend);
  resolveMemda._loadMemdaHistoryOffThread(session.jsonlPath)
    .then(async (persistedHistory) => {
      if (persistedHistory === null) return;
      await resolveMemda._cacheMemdaSessionConversation(session, persistedHistory);
      await resolveMemda._refreshMemdaSessionIndex(session, persistedHistory, {
        model: 'smart-routing-manager',
        firstMessageFallback: text,
      });
    })
    .catch((e) => console.error('[smart-routing] post-turn persist error:', e && e.message));

  broadcastToSession({
    type: 'memda-response',
    id: session.id,
    content: reply,
    model: 'smart-routing-manager',
    provider: 'ctm',
    timestamp: assistantTimestamp,
    messageUuid: (assistantAppend && assistantAppend.uuid) || '',
    smartRouting: {
      intent,
      decision,
      dispatch: dispatchResult || null,
    },
    // The manager reply is a memda-response frame like the main turn path —
    // stamp with the prompt's own uuid (userAppend) so client pairing matches.
    ...waitState._memdaLiveFrameOrderStamp(session, userAppend && userAppend.uuid),
  });

  session.abortController = null;
  session._memdaCancelRequested = false;
  session._memdaInfraAbort = null;
  session._memdaTurnStartedAt = 0;
  session._memdaRuntimeTurnId = '';
  markServer._markServerSessionTurnClosed(session, Date.now(), 'smart-routing-manager-finished', { kind: S.STATUS_EVIDENCE.AGENT_TURN_END, meta: { source: 'smart-routing' } });
  if (S.MEMDA_ACTIVITY_RECENCY_ENABLED) {
    broadcastAnalysis._markMeaningfulActivity(session, 'memda-turn-complete', S.memdaActivityRecency.timestampMs(assistantTimestamp));
  }
  terminalTail._wakeMemdaQueueSoon(session.id, 'smart-routing-manager-finished');
  return true;
}
exports.normalizeMemdaClientModelSelection = normalizeMemdaClientModelSelection;
exports._applyMemdaSessionSmartRoutingPreference = _applyMemdaSessionSmartRoutingPreference;
exports._memdaSmartRoutingPreferenceForSession = _memdaSmartRoutingPreferenceForSession;
exports._applyMemdaSessionModelPreference = _applyMemdaSessionModelPreference;
exports._isMemdaModelConfigurableSession = _isMemdaModelConfigurableSession;
exports._memdaModelPayload = _memdaModelPayload;
exports._broadcastMemdaModel = _broadcastMemdaModel;
exports._hydrateMemdaSessionModelPreference = _hydrateMemdaSessionModelPreference;
exports._persistMemdaSessionModelPreference = _persistMemdaSessionModelPreference;
exports._smartRoutingIntentForMessage = _smartRoutingIntentForMessage;
exports._smartRoutingReplyField = _smartRoutingReplyField;
exports._smartRoutingCandidateLines = _smartRoutingCandidateLines;
exports._smartRoutingReplyText = _smartRoutingReplyText;
exports._smartRoutingManagerSkillInvocation = _smartRoutingManagerSkillInvocation;
exports._handleSmartRoutingQuerySkill = _handleSmartRoutingQuerySkill;
exports._dispatchSmartRoutingManagerPrompt = _dispatchSmartRoutingManagerPrompt;
exports._smartRoutingPendingRouteChoice = _smartRoutingPendingRouteChoice;
exports._rememberSmartRoutingTarget = _rememberSmartRoutingTarget;
exports._handleMemdaSmartRoutingManagerTurn = _handleMemdaSmartRoutingManagerTurn;

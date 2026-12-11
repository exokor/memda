const S = require('../state');
const getMemda = require('./02-get-memda');
const handleMemda = require('./04-handle-memda');
const runCtm = require('./06-run-ctm');
const authorizeWs = require('./11-authorize-ws');
const golivePreflight = require('./12-golive-preflight');
const scheduleRecent = require('./17-schedule-recent');
const stateSync = require('./27-state-sync');
const sessionPayload = require('./44-session-payload');
const path = require('path');



function _remoteHostedPairingReady(status) {
  return !!(
    status
    && status.ok
    && status.configured
    && status.relay
    && status.relay.connected
    && status.capabilities
    && status.capabilities.hosted_pairing
  );
}

async function _remoteRelayStatusPayload(req) {
  const db = S.dbModule.getDb();
  const status = await S.remoteRelayStore.buildRemoteStatus(db);
  const devices = (await runCtm._readMobileAuthStore('listDeviceTokenDetails', {
    connectedDeviceIds: stateSync.connectedDeviceIdsSnapshot(),
  })).map(S._publicRemoteDevice);
  const authorizedDevices = devices.filter((device) => device.authorization_status === 'authorized');
  const connectedDevices = devices.filter((device) => device.connection_status === 'connected');
  const revokedDevices = devices.filter((device) => device.authorization_status === 'revoked');
  const origin = req ? S.requestOrigin(req) : '';
  const canonicalOrigin = golivePreflight._canonicalOriginStatus(req, { currentOrigin: origin });
  return {
    ...status,
    current_origin: origin,
    canonical_origin: canonicalOrigin.origin,
    canonicalOrigin,
    origin_stability: {
      stable: canonicalOrigin.stable,
      source: canonicalOrigin.source,
      warnings: canonicalOrigin.warnings,
    },
    devices,
    authorized_device_count: authorizedDevices.length,
    connected_device_count: connectedDevices.length,
    revoked_device_count: revokedDevices.length,
    // Backward compatibility: this field historically meant "not revoked",
    // not "currently connected".
    active_device_count: authorizedDevices.length,
    registry: S.remoteRelayProtocol.publicRegistry(),
  };
}

async function _phoneAccessHealthPayload(req) {
  return S._phoneAccessHealthRuntime(req);
}

function _maxTimestamp(rows, key) {
  return (Array.isArray(rows) ? rows : []).reduce((max, row) => Math.max(max, Number(row?.[key] || 0) || 0), 0) || null;
}

async function _phoneAccessAdminHealthPayload(req) {
  const db = S.dbModule.getDb(); // ctm_push_subs is base-resident (stays in the base file)

  const now = Date.now();
  const connectedIds = stateSync.connectedDeviceIdsSnapshot();
  const devices = (await runCtm._readMobileAuthStore('listDeviceTokenDetails', {
    connectedDeviceIds: connectedIds,
    nowMs: now,
  })).map(S._publicRemoteDevice);
  let subscriptions = [];
  try {
    S.mobilePushStore.ensureMobilePushSchema(db);
    subscriptions = db.prepare('SELECT * FROM ctm_push_subs ORDER BY created_at DESC').all().map(S.mobilePushStore.publicSubscription);
  } catch {}
  const authorized = devices.filter((device) => device.authorization_status === 'authorized');
  const connected = devices.filter((device) => device.connection_status === 'connected');
  const revoked = devices.filter((device) => device.authorization_status === 'revoked');
  const expired = devices.filter((device) => device.authorization_status === 'expired');
  const repairSoon = devices.filter((device) => device.repair_soon || device.repairSoon);
  const activeSubs = subscriptions.filter((sub) => !sub.disabled_at);
  const disabledSubs = subscriptions.filter((sub) => sub.disabled_at);
  const failingSubs = activeSubs.filter((sub) => Number(sub.failure_count || 0) > 0);
  const lastFailure = failingSubs
    .slice()
    .sort((a, b) => Number(b.last_failure || 0) - Number(a.last_failure || 0))[0] || null;
  const recentAuthDenials = (await runCtm._readMobileAuthStore('listAuthAudit', {
    limit: 25,
    sinceMs: now - 24 * 60 * 60 * 1000,
  }))
    .filter((row) => String(row.decision || '').toLowerCase() === 'deny')
    .slice(0, 10)
    .map((row) => ({
      action: row.action || '',
      code: row.code || '',
      device_token_id: row.device_token_id || null,
      created_at: row.created_at || 0,
    }));
  const current = await _phoneAccessHealthPayload(req);
  return {
    ok: true,
    updated_at: now,
    current,
    devices: {
      total: devices.length,
      authorized: authorized.length,
      connected: connected.length,
      revoked: revoked.length,
      expired: expired.length,
      repair_soon: repairSoon.length,
      rows: devices,
    },
    push: {
      subscription_count: subscriptions.length,
      active_subscription_count: activeSubs.length,
      disabled_subscription_count: disabledSubs.length,
      failing_subscription_count: failingSubs.length,
      last_delivery: _maxTimestamp(subscriptions, 'last_delivery'),
      last_failure: _maxTimestamp(subscriptions, 'last_failure'),
      last_failure_reason: lastFailure ? String(lastFailure.last_failure_reason || '') : '',
    },
    websocket: {
      client_count: S.wss.clients?.size || 0,
      remote_client_count: connectedIds.length,
      connected_device_ids: connectedIds,
    },
    remote: await _remoteRelayStatusPayload(req),
    recent_auth_denials: recentAuthDenials,
  };
}

function _remoteSessionSummary(session) {
  if (!session) return null;
  const payload = sessionPayload._sessionPayload(session);
  return {
    id: payload.id,
    title: payload.label || payload.title || payload.id,
    label: payload.label || '',
    type: payload.type || '',
    agent: payload.agentType || payload.type || '',
    provider: payload.provider || payload.agentType || payload.type || '',
    status: payload.status || '',
    lane: session._waitingForInput ? 'needs_user' : (payload.status || ''),
    cwd: payload.cwd || '',
    project: payload.cwd || '',
    branch: payload.branch || '',
    lastActivity: payload.lastActivity || payload.updatedAt || payload.createdAt || '',
    waitingForInput: !!session._waitingForInput,
    resume: payload.resume || null,
    capabilities: payload.agentCapabilities || {},
  };
}


function _runtimeDevFixtureGuard(req) {
  const instanceTag = String(S.serverConfig.CTM_INSTANCE_TAG || '').trim();
  const dataDir = String(S.serverConfig.CTM_DATA_DIR || '').trim();
  const dataDirBase = dataDir ? path.basename(path.resolve(dataDir)) : '';
  if (!authorizeWs.isLocalhost(req)) {
    return { ok: false, status: 403, error: 'loopback_only' };
  }
  if (!/^dev-\d+$/.test(instanceTag) || !/^memda-dev-\d+$/.test(dataDirBase)) {
    return { ok: false, status: 404, error: 'dev_fixture_disabled' };
  }
  return { ok: true };
}

function _runtimeDevFixtureMetadata(body) {
  const metadata = body && typeof body.metadata === 'object' && !Array.isArray(body.metadata)
    ? { ...body.metadata }
    : {};
  if (body.request_id || body.requestId) metadata.requestId = body.request_id || body.requestId;
  if (body.fingerprint) metadata.fingerprint = body.fingerprint;
  if (body.risk_level || body.riskLevel) metadata.riskLevel = body.risk_level || body.riskLevel;
  if (body.group_key || body.groupKey) metadata.groupKey = body.group_key || body.groupKey;
  if (body.warning) metadata.warning = body.warning;
  if (Object.prototype.hasOwnProperty.call(body, 'live_confirmed')) metadata.liveConfirmed = !!body.live_confirmed;
  if (Object.prototype.hasOwnProperty.call(body, 'liveConfirmed')) metadata.liveConfirmed = !!body.liveConfirmed;
  if (metadata.liveConfirmed == null) metadata.liveConfirmed = true;
  if (Object.prototype.hasOwnProperty.call(body, 'hook_governed')) metadata.hookGoverned = !!body.hook_governed;
  if (Object.prototype.hasOwnProperty.call(body, 'hookGoverned')) metadata.hookGoverned = !!body.hookGoverned;
  metadata.source = metadata.source || 'dev-fixture';
  return metadata;
}

function _runtimeDevEventResult(type, result) {
  if (!result) return null;
  if (type === 'model_route_resolved' || type === 'route_resolved') {
    return { route: S.runtimeRegistry.publicRuntimeRoute(result.snapshot || result.descriptor || null) };
  }
  if (type === 'runtime_registry_status') {
    return { event: result };
  }
  if (type === 'context_token_usage' || type === 'token_usage') {
    return { summary: result.payload || null, event: result.event || null };
  }
  if (type === 'context_compacted' || type === 'compact_boundary') {
    return { compact_boundary: result.payload || null, event: result.event || null };
  }
  if (type === 'thread_lineage') {
    return { lineage: S.runtimeLineage.publicLineageRecord(result.record || null), event: result.event || null };
  }
  return { result };
}

async function handleRuntimeApprovalsApi(req, res, url) {
  try {
    if (url.pathname === '/api/runtime/dev/events' && req.method === 'POST') {
      const guard = _runtimeDevFixtureGuard(req);
      if (!guard.ok) return handleMemda.sendJsonResponse(res, guard.status, { ok: false, error: guard.error });
      const body = await handleMemda.readJsonRequestBody(req, { limitBytes: 256 * 1024 });
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'object_body_required' });
      }
      const type = String(body.type || body.event_type || '').trim();
      const sessionId = String(body.ctm_session_id || body.session_id || body.ctmSessionId || '').trim();
      if (!sessionId) return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'session_id_required' });
      let result = null;
      const payload = { ...body, ctmSessionId: sessionId, metadata: _runtimeDevFixtureMetadata(body) };
      if (type === 'model_route_resolved' || type === 'route_resolved') {
        result = await S.runtimeRegistry.recordRuntimeRouteResolved(S.dbModule, payload);
      } else if (type === 'runtime_registry_status') {
        result = await S.runtimeRegistry.recordRuntimeRegistryStatus(S.dbModule, payload);
      } else if (type === 'context_token_usage' || type === 'token_usage') {
        result = S.runtimeContextTruth.recordRuntimeTokenUsage(S.dbModule, payload);
      } else if (type === 'context_compacted' || type === 'compact_boundary') {
        result = S.runtimeContextTruth.recordRuntimeCompactBoundary(S.dbModule, payload);
      } else if (type === 'thread_lineage') {
        result = await S.runtimeLineage.recordRuntimeLineage(S.dbModule, payload);
      } else {
        return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'unsupported_runtime_event_type' });
      }
      if (!result) return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'runtime_event_not_recorded' });
      return handleMemda.sendJsonResponse(res, 201, { ok: true, type, ..._runtimeDevEventResult(type, result) });
    }

    if (url.pathname === '/api/runtime/registry' && req.method === 'GET') {
      const sessionId = String(url.searchParams.get('session_id') || url.searchParams.get('ctm_session_id') || '').trim();
      if (!sessionId) return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'session_id_required' });
      const turnId = String(url.searchParams.get('turn_id') || '').trim();
      const registry = await runCtm._readRuntimeProjectionOffThread('registry', sessionId, { turnId });
      if (!registry) return handleMemda.sendJsonResponse(res, 503, { ok: false, error: 'runtime_projection_unavailable' });
      return handleMemda.sendJsonResponse(res, 200, {
        ok: true,
        registry,
      });
    }

    if (url.pathname === '/api/runtime/context' && req.method === 'GET') {
      const sessionId = String(url.searchParams.get('session_id') || url.searchParams.get('ctm_session_id') || '').trim();
      if (!sessionId) return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'session_id_required' });
      const turnId = String(url.searchParams.get('turn_id') || '').trim();
      const summary = await runCtm._readRuntimeProjectionOffThread('context', sessionId, { turnId });
      return handleMemda.sendJsonResponse(res, 200, {
        ok: true,
        summary,
      });
    }

    if (url.pathname === '/api/runtime/lineage' && req.method === 'GET') {
      const sessionId = String(url.searchParams.get('session_id') || url.searchParams.get('ctm_session_id') || '').trim();
      if (!sessionId) return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'session_id_required' });
      const lineage = await runCtm._readRuntimeProjectionOffThread('lineage', sessionId);
      if (!lineage) return handleMemda.sendJsonResponse(res, 503, { ok: false, error: 'runtime_projection_unavailable' });
      return handleMemda.sendJsonResponse(res, 200, {
        ok: true,
        lineage,
      });
    }

    if (url.pathname === '/api/runtime/dev/approvals' && req.method === 'POST') {
      const guard = _runtimeDevFixtureGuard(req);
      if (!guard.ok) return handleMemda.sendJsonResponse(res, guard.status, { ok: false, error: guard.error });
      const body = await handleMemda.readJsonRequestBody(req, { limitBytes: 128 * 1024 });
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'object_body_required' });
      }
      const sessionId = String(body.ctm_session_id || body.session_id || '').trim();
      if (!sessionId) return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'session_id_required' });
      const result = await S.runtimeApprovals.recordRuntimeApprovalRequested(S.dbModule, {
        approvalId: body.approval_id || body.approvalId || '',
        ctmSessionId: sessionId,
        agentSessionId: body.agent_session_id || body.agentSessionId || '',
        turnId: body.turn_id || body.turnId || '',
        adapter: body.adapter || body.provider || 'dev-fixture',
        source: body.source || 'dev-fixture',
        requestId: body.request_id || body.requestId || '',
        fingerprint: body.fingerprint || '',
        riskLevel: body.risk_level || body.riskLevel || '',
        prompt: body.prompt || body.command || '',
        toolName: body.tool_name || body.toolName || body.tool || '',
        warning: body.warning || '',
        metadata: _runtimeDevFixtureMetadata(body),
      });
      if (!result || !result.record) return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'approval_not_recorded' });
      return handleMemda.sendJsonResponse(res, 201, { ok: true, approval: S._publicRuntimeApproval(result.record) });
    }

    if (url.pathname === '/api/runtime/approvals' && req.method === 'GET') {
      const sessionId = String(url.searchParams.get('session_id') || url.searchParams.get('ctm_session_id') || '').trim();
      if (!sessionId) return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'session_id_required' });
      const status = String(url.searchParams.get('status') || 'pending').trim();
      const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || 20) || 20, 100));
      const projection = await runCtm._readRuntimeProjectionOffThread('approvals', sessionId, { status, limit });
      if (!Array.isArray(projection)) return handleMemda.sendJsonResponse(res, 503, { ok: false, error: 'runtime_projection_unavailable' });
      const approvals = projection.map(S._publicRuntimeApproval).filter(Boolean);
      return handleMemda.sendJsonResponse(res, 200, { ok: true, approvals });
    }

    const resolveMatch = url.pathname.match(/^\/api\/runtime\/approvals\/([^/]+)\/resolve$/);
    if (resolveMatch && req.method === 'POST') {
      const approvalId = decodeURIComponent(resolveMatch[1] || '').trim();
      const body = await handleMemda.readJsonRequestBody(req, { limitBytes: 64 * 1024 });
      const validBody = body && typeof body === 'object' && !Array.isArray(body);
      const sessionId = validBody ? String(body.ctm_session_id || body.session_id || '').trim() : '';
      if (!approvalId || !sessionId || String(body.approval_id || body.approvalId || approvalId).trim() !== approvalId) {
        const invalid = { ok: false, state: 'invalid', error: 'approval_not_pending' };
        return handleMemda.sendJsonResponse(
          res,
          S.statusForApprovalResolveResult(invalid),
          S.publicApprovalResolveBody(invalid, approvalId, S._approvalAttentionFrame(sessionId).seq),
        );
      }
      // A MIRROR
      // session's approval is decided on the machine that owns it, over the owner-ask route (the
      // hub's own executor would answer a false session_not_live for an id it does not hold). The
      // bridge returns null for a LOCAL (or unclaimed) session, so everything below is byte-identical
      // to before — and with CTM_OWNER_ASKS=0 there is no decider and the same null comes back.
      const bridged = S.ownerAskDecider
        ? await S.ownerAskDecider.mirrorApproval({ req, sessionId, approvalId, decision: body.decision })
        : null;
      if (bridged) return handleMemda.sendJsonResponse(res, bridged.status, bridged.payload);
      const result = await S._runtimeApprovalExecutor.execute({
        sessionId,
        approvalId,
        decision: body.decision,
        source: body.decided_by || 'runtime-approval-api',
      });
      let attention = S._approvalAttentionFrame(sessionId);
      if (S.approvalResolveResultIsTerminal(result)) attention = S._clearApprovalAttentionForRequest(
        sessionId, approvalId, `http-resolve:${result.state}`,
      );
      return handleMemda.sendJsonResponse(
        res,
        S.statusForApprovalResolveResult(result),
        S.publicApprovalResolveBody(result, approvalId, attention.seq),
      );
    }

  } catch (err) {
    const busy = getMemda._writeLockBusyApiError(err);
    if (busy) return handleMemda.sendJsonResponse(res, busy.status, { ok: false, ...busy.body });
    return handleMemda.sendJsonResponse(res, err && err.message === 'request_body_too_large' ? 413 : 500, {
      ok: false,
      error: err && err.message ? err.message : String(err || 'runtime_approval_error'),
    });
  }
  return false;
}

// The delivery_blocked
// chip's three actions. Same auth/parse pattern as handleRuntimeApprovalsApi's
// /resolve route above (readJsonRequestBody + sendJsonResponse), scoped to
// the exact live delivery_blocked frame (approvalId + sessionId must match —
// a stale/expired chip's action is a 409, never a silent no-op).
// Shared by the retry and resume_auto actions below: ask the headless mirror
// for a fresh look at the prompt right now. Best-effort by design — if the
// worker channel is down, the next natural recheck tick still covers it.
function redispatchApprovalRecheck(sessionId) {
  try {
    S.headlessWorker.postMessage({ type: 'recheck', sessionId, requestId: `approval-action-${Date.now()}` });
  } catch (e) { /* best-effort re-dispatch; the next natural recheck tick still covers it */ }
}

async function handleApprovalDeliveryActionApi(req, res, url) {
  const match = url.pathname.match(/^\/api\/approvals\/([^/]+)\/action$/);
  if (!match || req.method !== 'POST') return false;
  try {
    // A malformed percent-escape in the path segment
    // ("/api/approvals/%E0%A4%A/action") threw URIError out of the whole
    // handler and answered 500. A bad URL is a client error — 400.
    let approvalId;
    try {
      approvalId = decodeURIComponent(match[1] || '').trim();
    } catch {
      return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'invalid_approval_id' });
    }
    const body = await handleMemda.readJsonRequestBody(req, { limitBytes: 8 * 1024 });
    const validBody = body && typeof body === 'object' && !Array.isArray(body);
    const action = validBody ? String(body.action || '').trim() : '';
    const sessionId = validBody ? String(body.session_id || body.sessionId || '').trim() : '';
    if (!approvalId || !['approve_now', 'retry', 'pause_auto', 'resume_auto', 'reevaluate'].includes(action)) {
      return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'invalid_action' });
    }
    // The delivery_blocked chip's `approve_now` on a MIRROR session is
    // the same decision as the resolve route's — it belongs to the machine that owns the session, and
    // this hub holds neither the attention frame nor the prompt. `null` = a local session: the path
    // below is byte-identical (and with CTM_OWNER_ASKS=0 there is no decider at all).
    const bridgedAction = S.ownerAskDecider
      ? await S.ownerAskDecider.mirrorApprovalAction({ req, sessionId, approvalId, action })
      : null;
    if (bridgedAction) return handleMemda.sendJsonResponse(res, bridgedAction.status, bridgedAction.payload);
    const attention = S._approvalAttentionFrame(sessionId);
    const attentionKind = attention.state?.kind;
    if (!sessionId || !['delivery_blocked', 'pending_review'].includes(attentionKind) || attention.state.requestId !== approvalId) {
      return handleMemda.sendJsonResponse(res, 409, {
        ok: false, ...(action === 'reevaluate' ? { state: 'stale' } : {}),
        error: 'approval_not_pending', seq: attention.seq,
      });
    }
    const session = S.sessions.get(sessionId);
    if (!session) return handleMemda.sendJsonResponse(res, 404, {
      ok: false, ...(action === 'reevaluate' ? { state: 'stale' } : {}), error: 'session_not_found',
    });
    // groupKey carries the prompt's fingerprint (published alongside
    // requestId — see server/approvals.js's not-handled branch), which is
    // exactly the promptId the breaker and executeApprovedProviderInteraction
    // key on.
    const promptId = String(attention.state.groupKey || '');

    if (action === 'reevaluate') {
      if (attentionKind !== 'pending_review' || !attention.state.actions?.includes('reevaluate')) {
        return handleMemda.sendJsonResponse(res, 409, { ok: false, state: 'stale', error: 'approval_not_reviewable', seq: attention.seq });
      }
      const snapshot = await S.approvalAgent._requestHeadlessSnapshot(S.headlessWorker, sessionId);
      if (!snapshot || snapshot.state !== 'present' || !snapshot.text) {
        return handleMemda.sendJsonResponse(res, 409, { ok: false, state: 'unverified', error: 'prompt_not_visible', seq: attention.seq });
      }
      const result = S._approvals.requestManualReviewReevaluation({
        sessionId, approvalId, snapshotText: snapshot.text,
      });
      return handleMemda.sendJsonResponse(res, result.ok ? 202 : 409, { ...result, action, seq: attention.seq });
    }
    if (attentionKind !== 'delivery_blocked') {
      return handleMemda.sendJsonResponse(res, 409, { ok: false, error: 'approval_not_deliverable', seq: attention.seq });
    }

    if (action === 'pause_auto') {
      await S.approvalAgent.setApprovalAutoPaused(sessionId, true);
      const cleared = S._clearDeliveryBlockedAttention(sessionId, 'paused-by-human');
      return handleMemda.sendJsonResponse(res, 200, { ok: true, action, seq: cleared.seq });
    }

    // The way back out of pause_auto. Without this the
    // pause was a one-way door with no UI or API that could ever clear it.
    if (action === 'resume_auto') {
      await S.approvalAgent.setApprovalAutoPaused(sessionId, false);
      S.approvalAgent.resetApprovalBreaker(sessionId, promptId, 'human');
      const cleared = S._clearDeliveryBlockedAttention(sessionId, 'resumed-by-human');
      redispatchApprovalRecheck(sessionId);
      return handleMemda.sendJsonResponse(res, 200, { ok: true, action, seq: cleared.seq });
    }

    if (action === 'retry') {
      // "Retry" on a chip raised while auto-approve is paused would
      // otherwise re-run handleApprovalCheck straight back into auto_paused.
      // A human asking to retry is asking for auto-approve to work again.
      await S.approvalAgent.setApprovalAutoPaused(sessionId, false);
      S.approvalAgent.resetApprovalBreaker(sessionId, promptId, 'human');
      const cleared = S._clearDeliveryBlockedAttention(sessionId, 'retry-by-human');
      redispatchApprovalRecheck(sessionId);
      return handleMemda.sendJsonResponse(res, 200, { ok: true, action, seq: cleared.seq });
    }

    // approve_now: sample the CURRENT viewport (never trust the stale text
    // that raised the chip — the prompt on screen right now is the only
    // thing safe to answer) and send exactly one keystroke through the
    // human_pending lane (bypasses the breaker).
    const approved = await S._deliveryBlockedApprover.approveDeliveryBlockedNow(sessionId, approvalId);
    if (approved.ok) {
      return handleMemda.sendJsonResponse(res, 200, { ok: true, action, result: { status: approved.status, sent: true }, seq: approved.seq });
    }
    if (approved.error === 'prompt_not_visible') return handleMemda.sendJsonResponse(res, 409, { ok: false, error: 'prompt_not_visible', action });
    return handleMemda.sendJsonResponse(res, 409, {
      ok: false, action, error: approved.error,
      result: { status: approved.status, sent: false },
    });
  } catch (err) {
    const busy = getMemda._writeLockBusyApiError(err);
    if (busy) return handleMemda.sendJsonResponse(res, busy.status, { ok: false, ...busy.body });
    return handleMemda.sendJsonResponse(res, err && err.message === 'request_body_too_large' ? 413 : 500, {
      ok: false,
      error: err && err.message ? err.message : String(err || 'approval_action_error'),
    });
  }
}

// --- API Handlers ---
async function handleApi(req, res, url) {
  if (await S.externalConnectorHostApi.handle(req, res, url)) return;
  if (await S.browserHostApi.handle(req, res, url)) return;
  if (await S.runtimeGoalApi.handle(req, res, url)) return;
  if (await S.apiRouter.dispatchApi(req, res, url)) return;
  // --- Setup API ---
  // (moved to lib/api/setup-network.js: GET /api/setup/network,
  // /api/setup/connection-health, /api/setup/network/tailscale-auto,
  // /api/setup/network/tailscale-certificate*, /api/setup/network/
  // cloudflare-auto, /api/setup/network/microsoft-dev-tunnel/*,
  // /api/setup/golive[/step|/skip|/reset] — registered via the
  // ROUTE_DECLINED seam, dispatched by lib/api-router.js)
  // (moved to lib/api/runtime-approvals.js: /api/runtime/approvals,
  // /api/runtime/registry, /api/runtime/context, /api/runtime/lineage,
  // /api/runtime/dev/approvals, /api/runtime/dev/events,
  // /api/runtime/approvals/:id/resolve — registered via the ROUTE_DECLINED
  // seam, dispatched by lib/api-router.js)

  // (moved to lib/api/setup.js: POST/GET /api/setup/list-models, DELETE
  // /api/setup/provider/:type, GET /api/setup/models/:type — see
  // apiRouter.dispatchApi at the top of handleApi)
  // Codex CLI detection — used by the OpenAI provider's Codex auth panel.
  // Probes `codex login status` (no API call, free) and parses email/plan
  // from the OAuth id_token JWT.

  
  // ── Gemini CLI auto-detection ─────────────────────────────────────
  

  // ── Claude Code CLI auto-detection ───────────────────────────────
  // Probes whether `claude` is installed + runnable. Used by the Memda
  // setup page's "Claude Code subscription" auth method to:
  //   1. Show ✓ <version> in the segment panel when selected.
  //   2. Optionally surface a green "Use your subscription instead" banner
  //      above the provider picker for first-run users with no API key yet.
  // The probe ALSO reports login state, from the CLI's own `claude auth status`
  // answer (lib/coding-agent-auth.js) — the credential file is not consulted,
  // since on macOS the credential lives in the Keychain.
  

  // ── OAuth proxy lifecycle (local OAuth proxy backend) ─────────────────────
  // The proxy is a child node process that listens on 127.0.0.1:3459 and
  // forwards Anthropic API calls using the user's claude.ai OAuth token
  // (read from the macOS Keychain entry that `claude auth login` writes).
  // Memda points at it by setting baseURL=http://localhost:3459 in its
  // anthropic provider config.
  
  
  

  

  // --- Multi-provider API routes ---

  // 1A. GET /api/setup/providers — List all configured providers with health
  

  // 1B. POST /api/setup/save-provider — Save one provider
  

  // 1C. POST /api/setup/test-provider — Test a specific provider
  

  // 1D. POST /api/setup/set-default — Switch default provider
  

  // 1E/1F. DELETE /api/setup/provider/:type, GET /api/setup/models/:type —
  // (moved to lib/api/setup.js, see comment above)

  
  // --- Embedding provider management ---
  

  

  

  

  

  // (moved to lib/api/misc-ops.js: GET /api/projects, /api/path-suggest,
  // /api/rules, /api/rules/list, /api/debug/clients, PUT /api/rules, POST
  // /api/path-status — see apiRouter.dispatchApi at the top of handleApi)
  // Compatibility ingest for tabs loaded before the worker-sentinel rollout. Legacy timer,
  // heap, and exception fields are retained only as raw counts; they are not causal signals.
  

  

  

  

  // Read API for the memory time-series -- the
  // session_diagnostics rows lifecycle sampling (server-memory sampler, lifecycle
  // diagnostics) already writes, but that no route previously exposed for an arbitrary
  // session/event/hours window without a main-thread scan. Goes through the read pool
  // (listSessionDiagnostics, lib/read-pool-op-registry.js), never a synchronous db.js call.
  

  

  

  

  // (moved to lib/api/session-stream.js: GET/POST/DELETE
  // /api/diagnostics/test/session-stream-progress, GET /api/stream/status,
  // and GET /api/sessions/:id/{diagnostics,stream,summary})

  

  

  
  
  
  
  
  // (moved to lib/api/misc-ops.js: POST /api/conversation/debt/redrive — see
  // apiRouter.dispatchApi at the top of handleApi)

  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  
  if (S.handleCtmSessionContextApi(req, res, url, { db: S.dbModule.getDb(), dbModule: S.dbModule, runHeavy: scheduleRecent._runCtmSessionMemoryOffThread, runMutation: (action, args) => runCtm._runCtmDbWorkerOp('runDbMutation', { action, args }, { priority: 'low' }) })) { // change-feed ACK crosses to the DB owner
    return;
  }
  // GET /api/health moved to lib/api/health.js.
  // --- Service control endpoints ---
  // (moved to lib/api/services.js: GET /api/services/status — see
  // apiRouter.dispatchApi at the top of handleApi)
  // (moved to lib/api/codex-store.js: GET /api/codex/session-store, POST
  // /api/codex/session-store/prune — see apiRouter.dispatchApi at the top of
  // handleApi)
  // (moved to lib/api/services.js: GET /api/instance/manifest,
  // /api/instance/sync-status, /api/instance/source-ledger,
  // /api/instance/hosted-readiness, /api/instance/workspace-bindings,
  // /api/instance/local-edge/status, /api/instance/security-status,
  // /api/instance/deployment-plan, /api/terminal/remote-ux,
  // /api/instance/update-gate, /api/instance/migrate/export,
  // /api/instance/sessions/:id/export-pack, POST /api/instance/migrate/import,
  // /api/instance/sessions/import-pack, GET /api/sync/outbox,
  // /api/sync/manifest, POST /api/sync/outbox/ack, /api/sync/apply,
  // /api/sync/purge, /api/sync/resync, /api/sync/handoff/:id/:action — see
  // apiRouter.dispatchApi at the top of handleApi)
  // (moved to lib/api/providers.js: GET /api/providers/login-state, POST
  // /api/providers/:id/login — see apiRouter.dispatchApi at the top of
  // handleApi)
  // --- macOS capability (Full Disk Access) endpoints ---
  // (moved to lib/api/services.js: GET /api/capabilities,
  // POST /api/capabilities/open-fda — see apiRouter.dispatchApi at the top
  // of handleApi)
  // (moved to lib/api/approver.js: GET /api/approver/debug/:id,
  // /api/approver/status — see apiRouter.dispatchApi at the top of handleApi)
  // (moved to lib/api/services.js: GET /api/app/version — see
  // apiRouter.dispatchApi at the top of handleApi)
  // --- Update check endpoints ---
  // (moved to lib/api/worktrees.js: GET /api/updates/check, POST /api/updates/apply,
  // POST /api/updates/telemetry — see apiRouter.dispatchApi at the top of handleApi)

  // (moved to lib/api/misc-ops.js: POST /api/restart/ctm — see
  // apiRouter.dispatchApi at the top of handleApi)
  // (moved to lib/api/worktrees.js: POST /api/restart/memda)
  // (moved to lib/api/services.js: POST /api/stop/memda, /api/start/memda —
  // see apiRouter.dispatchApi at the top of handleApi)

  // --- Memda self-healing repair API ---
  // (moved to lib/api/memda-repair.js: GET /api/memda/repair/status, POST
  // /api/memda/repair/start, /api/memda/repair/dismiss — see
  // apiRouter.dispatchApi at the top of handleApi)

  // --- Hooks API ---
  // (moved to lib/api/misc-ops.js: DELETE /api/hooks/:id — see
  // apiRouter.dispatchApi at the top of handleApi)

  // --- Agent hook install API (UI calls these from the first-spawn prompt) ---
  
  
  
  

  // --- Workspace Management API (session grouping) ---
  // (moved to lib/api/misc-ops.js: PUT /api/workspaces/:id, POST/DELETE
  // /api/workspaces/:id/sessions, DELETE /api/workspaces/:id -- see
  // apiRouter.dispatchApi at the top of handleApi.)

  // --- Worktree Management API ---
  // (moved to lib/api/worktrees.js: GET /api/worktrees, POST /api/worktrees/create,
  // /api/worktrees/create-jobs/*, /api/worktrees/sync[-all], /api/worktrees/inventory,
  // /api/worktrees/branches/delete, /api/worktrees/cleanup, /api/worktrees/adopt,
  // DELETE /api/worktrees/* -- see apiRouter.dispatchApi at the top of handleApi.
  // POST /api/worktrees/merge, /finish, /prune, /create-pr, /recover-detached were
  // already there from an earlier slice.)

  // /api/models/* now lives in Memda and is proxied earlier in request dispatch.

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
}
exports._remoteHostedPairingReady = _remoteHostedPairingReady;
exports._remoteRelayStatusPayload = _remoteRelayStatusPayload;
exports._phoneAccessHealthPayload = _phoneAccessHealthPayload;
exports._maxTimestamp = _maxTimestamp;
exports._phoneAccessAdminHealthPayload = _phoneAccessAdminHealthPayload;
exports._remoteSessionSummary = _remoteSessionSummary;
exports._runtimeDevFixtureGuard = _runtimeDevFixtureGuard;
exports._runtimeDevFixtureMetadata = _runtimeDevFixtureMetadata;
exports._runtimeDevEventResult = _runtimeDevEventResult;
exports.handleRuntimeApprovalsApi = handleRuntimeApprovalsApi;
exports.redispatchApprovalRecheck = redispatchApprovalRecheck;
exports.handleApprovalDeliveryActionApi = handleApprovalDeliveryActionApi;
exports.handleApi = handleApi;

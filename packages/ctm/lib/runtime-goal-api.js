'use strict';

const crypto = require('node:crypto');
const { RUNTIME_GOAL_STORE_PRIMITIVES } = require('./runtime-goal-store');
const { externalInteractionActionRequestDigest } = RUNTIME_GOAL_STORE_PRIMITIVES;
const { projectExternalInteraction } = require('./memda-goal-projection');

const MAX_BODY_BYTES = 256 * 1024;
const MAX_BROWSER_INTERACTION_CONTENT_BYTES = 2 * 1024 * 1024;
// JSON can expand every UTF-8 byte to a six-byte `\\u00xx` escape. Keep a hard
// wire cap while accepting every valid two-MiB protected fallback.
const MAX_BROWSER_INTERACTION_BODY_BYTES = MAX_BROWSER_INTERACTION_CONTENT_BYTES * 6 + 64 * 1024;
const MAX_EVENT_LIMIT = 10_000;
// The env names the runtime goal API accepts as its bearer, in the FIXED precedence order
// resolveRuntimeGoalToken reads them (CTM_TOKEN wins, then MEMDA_CTM_TOKEN, then CTM_API_TOKEN).
// Exported so a worker's env strip (lib/agent-presets.js's WORKER_STRIPPED_TOKEN_KEYS)
// can be held to cover every name here -- an alias added to this list without the strip list
// fails tests/worker-launch-env.test.js.
const RUNTIME_GOAL_TOKEN_ENV_KEYS = Object.freeze(['CTM_TOKEN', 'MEMDA_CTM_TOKEN', 'CTM_API_TOKEN']);
function resolveRuntimeGoalToken(env = process.env, fallback = '') {
  let token = '';
  for (const key of RUNTIME_GOAL_TOKEN_ENV_KEYS) {
    token = env[key];
    if (token) break;
  }
  return String(token || fallback || '').trim();
}

async function sequenceRuntimeGoalStartup({ recoverStartup, reconcileTerminal } = {}) {
  if (typeof recoverStartup !== 'function' || typeof reconcileTerminal !== 'function') {
    throw new TypeError('startup recovery and terminal reconciliation are required');
  }
  let recoveryError = null;
  try { await recoverStartup(); }
  catch (error) { recoveryError = error; }
  const result = await reconcileTerminal();
  if (recoveryError) throw recoveryError;
  return result;
}

function equalToken(left, right) {
  if (!left || !right) return false;
  const a = crypto.createHash('sha256').update(String(left)).digest();
  const b = crypto.createHash('sha256').update(String(right)).digest();
  return crypto.timingSafeEqual(a, b);
}

function send(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
  return true;
}

async function readBody(req, maxBytes = MAX_BODY_BYTES) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error('request body too large'), { status: 413, code: 'GOAL_BODY_TOO_LARGE' });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('request body must be valid JSON'), { status: 400, code: 'GOAL_INVALID_JSON' }); }
}

function positiveInt(value, name, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw Object.assign(new Error(`${name} must be an integer between ${min} and ${max}`), { status: 400, code: 'GOAL_INVALID_ARGUMENT' });
  }
  return number;
}

function required(value, name) {
  const text = String(value || '').trim();
  if (!text || text.length > 512) throw Object.assign(new Error(`${name} is required and must be at most 512 characters`), { status: 400, code: 'GOAL_INVALID_ARGUMENT' });
  return text;
}

function safeConflictProjection(snapshot) {
  const goal = snapshot?.goal;
  if (!goal) return null;
  return { goal: {
    goalId: String(goal.goalId || ''),
    status: String(goal.status || ''),
    phase: String(goal.phase || ''),
    version: Number(goal.version),
    contractVersion: Number(goal.contractVersion),
  } };
}

function createRuntimeGoalApi({
  store,
  token = resolveRuntimeGoalToken(),
  now = Date.now,
  enqueueContinuation = async () => {},
  onGoalChanged = async () => {},
  onInteractionTerminal = async () => {},
  resolveInteractionAction = null,
  telemetry = null,
} = {}) {
  if (!store) throw new TypeError('store is required');
  const recoveryRuns = new Map();
  const emitTelemetry = (event) => {
    try { telemetry?.emit?.(event); } catch (telemetryError) { void telemetryError; }
  };
  const observeMetric = (name, value, labels) => {
    try { telemetry?.observe?.(name, value, labels); } catch (telemetryError) { void telemetryError; }
  };
  const incrementMetric = (name, value, labels) => {
    try { telemetry?.increment?.(name, value, labels); } catch (telemetryError) { void telemetryError; }
  };

  function browserMode(interaction) {
    const mode = String(interaction?.browser?.mode || '');
    if (mode === 'external' || mode === 'external_attachment') return 'external';
    return interaction?.browser ? 'managed' : 'none';
  }

  function resolutionTelemetry(interaction, fallbackSource = '') {
    const resolutionMode = String(interaction?.resolution?.source || fallbackSource || 'unknown');
    const latencyMs = Math.max(0, now() - Number(interaction?.createdAtMs || now()));
    emitTelemetry({ type: 'interaction.resolved', interactionId: interaction?.interactionId,
      resolutionMode, semanticDigest: crypto.createHash('sha256').update(JSON.stringify({
        interactionId: interaction?.interactionId, status: interaction?.status, version: interaction?.version,
      })).digest('hex'), latencyMs });
    const resolver = resolutionMode === 'browser_predicate' ? 'browser'
      : resolutionMode === 'connector' ? 'connector'
        : resolutionMode === 'cancelled' ? 'cancel' : 'manual';
    incrementMetric('interaction_resolution', 1, { browserMode: browserMode(interaction), resolver,
      result: interaction?.status === 'cancelled' ? 'cancelled' : interaction?.status === 'expired' ? 'expired' : 'resolved' });
  }

  function authenticate(req) {
    const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!equalToken(bearer, token)) throw Object.assign(new Error('authentication required'), { status: 401, code: 'GOAL_UNAUTHORIZED' });
    return required(req.headers['x-ctm-session-id'], 'X-CTM-Session-Id');
  }

  async function ownGoal(goalId, sessionId) {
    const goal = await store.getGoal(goalId);
    if (!goal) throw Object.assign(new Error('goal not found'), { status: 404, code: 'GOAL_NOT_FOUND' });
    if (goal.ctmSessionId !== sessionId) throw Object.assign(new Error('goal is owned by another CTM session'), { status: 403, code: 'GOAL_SESSION_FORBIDDEN' });
    return goal;
  }

  async function publishGoalChange(sessionId, goal, action) {
    if (!goal) return;
    try {
      await onGoalChanged({ sessionId, goalId: String(goal.goalId || ''), goal, action });
    } catch (projectionError) {
      // The store mutation is already committed. Projection delivery is best-effort and
      // attach/history hydration will recover it; never turn a committed mutation into a retry.
      void projectionError;
    }
  }

  async function enqueueResolvedInteraction(interaction, sessionId, reason = 'interaction_resolved') {
    if (interaction?.status !== 'resolved' || interaction.deliveryStatus === 'acked') return false;
    return enqueueContinuation(interaction.goalId, { reason, sessionId,
      interactionId: interaction.interactionId });
  }

  async function errorResponse(res, error, { goalId = '', interactionId = '', ownershipEstablished = false,
    browserSurface = false, sessionId = '' } = {}) {
    const code = error?.code || 'GOAL_API_ERROR';
    const conflict = code === 'GOAL_VERSION_CONFLICT' || code === 'GOAL_CONTRACT_VERSION_CONFLICT'
      || code === 'GOAL_IDEMPOTENCY_CONFLICT' || code === 'GOAL_INTERACTION_CONFLICT';
    const status = error?.status || (code === 'GOAL_INTERACTION_NOT_FOUND' ? 404
      : conflict ? 409 : code === 'GOAL_TERMINAL' || code === 'GOAL_LEASE_CONFLICT' ? 409
        : error instanceof TypeError ? 400 : 500);
    let current = null;
    if (browserSurface && status === 409 && ownershipEstablished && interactionId
      && typeof store.getExternalInteraction === 'function') {
      try {
        const interaction = projectExternalInteraction(await store.getExternalInteraction(interactionId, {
          ctmSessionId: sessionId,
        }));
        if (interaction) current = { interaction };
      } catch { current = null; }
    }
    if (conflict && ownershipEstablished && goalId && typeof store.getSnapshot === 'function') {
      try { current = safeConflictProjection(await store.getSnapshot(goalId)); } catch { current = null; }
    }
    const publicError = status === 409
      ? 'This request changed. Review the current state and try again.'
      : status === 413 ? 'The selected content is too large.'
        : status === 401 ? 'Authentication is required.'
          : status === 403 || status === 404 ? 'This interaction is unavailable.'
            : status >= 500 ? 'External browser action could not be completed.'
              : 'The external browser request is invalid.';
    return send(res, status, { ok: false, code, error: browserSurface ? publicError : (error?.message || code),
      ...(current ? { current } : {}) });
  }

  async function recoverStartup(sessionId = '') {
    const scope = String(sessionId || '*');
    if (recoveryRuns.has(scope)) return recoveryRuns.get(scope);
    const recoveryRun = (async () => {
      const goals = typeof store.listRecoverableGoals === 'function' ? await store.listRecoverableGoals(now()) : [];
      const enqueued = [];
      for (const goal of goals || []) {
        if (sessionId && goal.ctmSessionId !== sessionId) continue;
        if (!goal || goal.status !== 'active' || Number(goal.leaseExpiresAtMs) > now()) continue;
        const accepted = await enqueueContinuation(goal.goalId, { reason: 'startup_recovery', sessionId: goal.ctmSessionId });
        if (accepted !== false) enqueued.push(goal.goalId);
      }
      return { ok: true, enqueued };
    })();
    recoveryRuns.set(scope, recoveryRun);
    try { return await recoveryRun; } finally { recoveryRuns.delete(scope); }
  }

  async function handle(req, res, url) {
    const browserSurface = url.pathname.startsWith('/api/memda/coding/interactions/');
    if (!url.pathname.startsWith('/api/internal/runtime-goals')
      && !url.pathname.startsWith('/api/internal/runtime-interactions/')
      && !browserSurface) return false;
    const routePath = browserSurface
      ? url.pathname.replace('/api/memda/coding/interactions/', '/api/internal/runtime-interactions/')
      : url.pathname;
    let goalId = '';
    let interactionId = '';
    let sessionId = '';
    let ownershipEstablished = false;
    try {
      sessionId = authenticate(req);
      if (routePath === '/api/internal/runtime-goals/admit' && req.method === 'POST') {
        const body = await readBody(req, browserSurface ? MAX_BROWSER_INTERACTION_BODY_BYTES : MAX_BODY_BYTES);
        if (body.ctmSessionId && body.ctmSessionId !== sessionId) throw Object.assign(new Error('admission session mismatch'), { status: 403, code: 'GOAL_SESSION_FORBIDDEN' });
        const goal = await store.createOrResume({ ...body, ctmSessionId: sessionId });
        await publishGoalChange(sessionId, goal, 'admit');
        return send(res, 200, { ok: true, goal });
      }
      if (routePath === '/api/internal/runtime-goals/open' && req.method === 'GET') {
        return send(res, 200, { ok: true, goal: await store.getOpenGoalForSession(sessionId) });
      }
      if (routePath === '/api/internal/runtime-goals/recover' && req.method === 'POST') {
        return send(res, 200, await recoverStartup(sessionId));
      }
      const interactionMatch = routePath.match(/^\/api\/internal\/runtime-interactions\/([^/]+)(?:\/(action|resolve|cancel))?$/);
      if (interactionMatch) {
        interactionId = required(decodeURIComponent(interactionMatch[1]), 'interactionId');
        let interaction = await store.getExternalInteraction(interactionId, { ctmSessionId: sessionId });
        await ownGoal(interaction.goalId, sessionId);
        ownershipEstablished = true;
        const interactionResponse = (value) => browserSurface ? projectExternalInteraction(value) : value;
        if (req.method === 'GET' && !interactionMatch[2]) {
          const presented = interactionResponse(interaction);
          emitTelemetry({ type: 'interaction.presented', interactionId: interaction.interactionId,
            ctmSessionId: sessionId, allowedActions: presented?.allowedActions || interaction.allowedActions || [] });
          if (interaction.status === 'waiting_user_auth') observeMetric('pending_auth_age_ms',
            Math.max(0, now() - Number(interaction.createdAtMs || now())),
            { browserMode: browserMode(interaction), source: interaction.source || 'unknown' });
          return send(res, 200, { ok: true, interaction: presented });
        }
        if (req.method !== 'POST') return send(res, 405, { ok: false, code: 'GOAL_METHOD_NOT_ALLOWED' });
        const body = await readBody(req, browserSurface ? MAX_BROWSER_INTERACTION_BODY_BYTES : MAX_BODY_BYTES);
        if (interactionMatch[2] === 'action') {
          if (typeof resolveInteractionAction !== 'function') return send(res, 503, { ok: false, code: 'GOAL_INTERACTION_RESOLVER_UNAVAILABLE' });
          if (typeof store.getExternalInteractionActionReplay !== 'function'
            || typeof store.recordExternalInteractionAction !== 'function') {
            return send(res, 503, { ok: false, code: 'GOAL_INTERACTION_STATE_STORE_UNAVAILABLE' });
          }
          const action = required(body.action, 'action');
          if (browserSurface && ['paste', 'upload'].includes(action)
            && Buffer.byteLength(String(body.text || ''), 'utf8') > MAX_BROWSER_INTERACTION_CONTENT_BYTES) {
            throw Object.assign(new Error('protected content exceeds two MiB'), {
              status: 413, code: 'GOAL_BODY_TOO_LARGE',
            });
          }
          const actionIdempotencyKey = required(body.idempotencyKey, 'idempotencyKey');
          const actionDigest = externalInteractionActionRequestDigest(interactionId, {
            action, text: body.text || '', metadata: body.metadata || {},
          });
          const replay = await store.getExternalInteractionActionReplay(interactionId, {
            ctmSessionId: sessionId, action, text: body.text || '', metadata: body.metadata || {},
            idempotencyKey: actionIdempotencyKey,
          });
          let resumesTerminalization = false;
          if (replay) {
            const lastAction = replay.lifecycle?.lastAction;
            resumesTerminalization = !['resolved', 'cancelled', 'expired'].includes(replay.status)
              && lastAction?.action === action && lastAction?.idempotencyKey === actionIdempotencyKey
              && ['auth_candidate', 'agent_operating'].includes(replay.lifecycle?.actionState);
            if (!resumesTerminalization) {
              await enqueueResolvedInteraction(replay, sessionId, 'interaction_resolution_replay');
              return send(res, 200, { ok: true, interaction: interactionResponse(replay) });
            }
            interaction = replay;
          }
          if (browserSurface && !resumesTerminalization
            && positiveInt(body.expectedVersion, 'expectedVersion') !== Number(interaction.version)) {
            throw Object.assign(new Error('interaction version conflict'), {
              code: 'GOAL_INTERACTION_CONFLICT', status: 409,
            });
          }
          const durableOutcome = interaction.lifecycle?.actionOutcome;
          const routed = durableOutcome?.content
            ? { terminal: true, action, source: durableOutcome.source, text: durableOutcome.content,
              metadata: { revision: durableOutcome.revision, bypassOriginalOperation: true } }
            : await resolveInteractionAction({ ...body, interaction, ctmSessionId: sessionId,
              actionIdempotencyKey, actionDigest });
          if (routed?.terminal !== true) {
            interaction = await store.recordExternalInteractionAction(interactionId, {
              ctmSessionId: sessionId, expectedVersion: interaction.version,
              action, text: body.text || '', metadata: body.metadata || {}, state: required(routed?.state, 'state'),
              browser: routed?.browser || interaction.browser || {},
              pendingReason: String(routed?.pendingReason || ''),
              idempotencyKey: actionIdempotencyKey,
            });
            await publishGoalChange(sessionId, await store.getGoal(interaction.goalId), 'interaction-action');
            return send(res, 200, { ok: true, interaction: interactionResponse(interaction) });
          }
          if (routed.cancel === true) {
            interaction = await store.cancelExternalInteraction(interactionId, {
              ctmSessionId: sessionId, expectedVersion: interaction.version, reason: 'user_cancelled',
              idempotencyKey: actionIdempotencyKey,
            });
            await onInteractionTerminal(interaction, 'cancelled');
          }
          else {
            const fallbackPayload = ['manual', 'connector'].includes(routed?.source)
              && typeof routed?.text === 'string' && routed.text
              ? { content: routed.text, source: routed.source, revision: required(routed?.metadata?.revision, 'revision') }
              : null;
            interaction = await store.recordExternalInteractionAction(interactionId, {
              ctmSessionId: sessionId, expectedVersion: interaction.version,
              action, text: body.text || '', metadata: body.metadata || {},
              state: interaction.kind === 'pending_origin_consent' || routed?.source !== 'browser_predicate'
                ? 'agent_operating' : 'auth_candidate',
              browser: routed?.browser || interaction.browser || {}, pendingReason: '',
              ...(fallbackPayload ? { fallbackPayload } : {}),
              idempotencyKey: actionIdempotencyKey,
            });
            const resolutionText = fallbackPayload
              ? `Protected external content is available (${Buffer.byteLength(fallbackPayload.content)} bytes).`
              : (routed.text || '');
            interaction = await store.resolveExternalInteraction(interactionId, {
              ctmSessionId: sessionId, expectedVersion: interaction.version,
              action: routed.action || body.action, text: resolutionText, source: routed.source || body.source || 'user',
              metadata: routed.metadata || {}, ...(fallbackPayload ? { fallbackPayload } : {}),
              idempotencyKey: `resolve:${actionIdempotencyKey}`,
            });
          }
          await publishGoalChange(sessionId, await store.getGoal(interaction.goalId), 'interaction-action');
          await enqueueResolvedInteraction(interaction, sessionId);
          resolutionTelemetry(interaction, routed?.source || routed?.action || action);
          return send(res, 200, { ok: true, interaction: interactionResponse(interaction) });
        }
        if (interactionMatch[2] !== 'action'
          && (['external_auth', 'pending_origin_consent'].includes(interaction.kind)
            || (interaction.kind === 'approval' && interaction.completion?.retryOperationRef))) {
          return send(res, 409, { ok: false, code: 'GOAL_INTERACTION_HOST_ACTION_REQUIRED',
            error: 'this interaction must be resolved by the authoritative host action route' });
        }
        if (interactionMatch[2] === 'cancel') {
          interaction = await store.cancelExternalInteraction(interactionId, { ...body, ctmSessionId: sessionId });
          await onInteractionTerminal(interaction, 'cancelled');
        }
        else interaction = await store.resolveExternalInteraction(interactionId, { ...body, ctmSessionId: sessionId });
        resolutionTelemetry(interaction, body.source || body.action);
        return send(res, 200, { ok: true, interaction: interactionResponse(interaction) });
      }
      const match = routePath.match(/^\/api\/internal\/runtime-goals\/([^/]+)(?:\/(.+))?$/);
      if (!match) return send(res, 404, { ok: false, code: 'GOAL_ROUTE_NOT_FOUND' });
      goalId = required(decodeURIComponent(match[1]), 'goalId');
      await ownGoal(goalId, sessionId);
      ownershipEstablished = true;
      const action = match[2] || '';
      if (req.method === 'GET' && !action) return send(res, 200, { ok: true, goal: await store.getGoal(goalId) });
      if (req.method === 'GET' && action === 'snapshot') return send(res, 200, { ok: true,
        snapshot: await store.getSnapshot(goalId, {
          includeProtectedContinuation: url.searchParams.get('includeProtectedContinuation') === '1',
        }) });
      if (req.method === 'GET' && action === 'events') {
        const afterSeq = positiveInt(url.searchParams.get('afterSeq') || 0, 'afterSeq');
        const limit = positiveInt(url.searchParams.get('limit') || 1000, 'limit', { min: 1, max: MAX_EVENT_LIMIT });
        return send(res, 200, { ok: true, events: await store.listEvents(goalId, { afterSeq, limit }) });
      }
      if (req.method !== 'POST') return send(res, 405, { ok: false, code: 'GOAL_METHOD_NOT_ALLOWED' });
      const body = await readBody(req);
      const calls = {
        'objective-versions': ['addObjectiveVersion', body],
        'lease/acquire': ['acquireLease', body],
        'lease/renew': ['renewLease', body],
        'attempts/start': ['startAttempt', body],
        'attempts/finish': ['finishAttempt', body],
        evidence: ['appendEvidence', body],
        verification: ['recordVerification', body],
        evaluation: ['recordEvaluation', body],
        decision: ['applyControllerDecision', body],
        transition: ['transitionGoal', body],
        'wait/resolve': ['resolveWait', body],
        'interactions/create': ['createExternalInteraction', body],
        'interactions/delivery/claim': ['claimExternalInteractionDelivery', body],
        'interactions/continuation/complete': ['completeExternalInteractionContinuation', body],
        'interactions/delivery/ack': ['ackExternalInteractionDelivery', body],
        resume: ['resumeGoal', body],
        cancel: ['cancelGoal', body],
        recovery: ['recoverExpiredAttempt', body],
        pause: ['transitionGoal', { ...body, status: 'paused', phase: 'idle', statusReason: body.reason || 'user_stop', eventType: 'goal.paused', releaseLease: true }],
      };
      const call = calls[action];
      if (!call || typeof store[call[0]] !== 'function') return send(res, 404, { ok: false, code: 'GOAL_ROUTE_NOT_FOUND' });
      const goal = await store[call[0]](goalId, call[1]);
      await publishGoalChange(sessionId, goal?.goal || goal, action);
      return send(res, 200, { ok: true, goal });
    } catch (error) {
      return await errorResponse(res, error, { goalId, interactionId, ownershipEstablished,
        browserSurface, sessionId });
    }
  }

  return { handle, recoverStartup };
}

module.exports = { createRuntimeGoalApi, resolveRuntimeGoalToken, sequenceRuntimeGoalStartup,
  RUNTIME_GOAL_TOKEN_ENV_KEYS, MAX_BODY_BYTES, MAX_EVENT_LIMIT, equalToken };

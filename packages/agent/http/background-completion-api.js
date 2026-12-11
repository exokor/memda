'use strict';

// The one-shot background
// completion endpoint. This is the seam that lets CTM stop building its own
// Portkey-blind provider resolver (background-llm.js) and instead ride Memda's
// REAL routing authority: getDefaultClient() — same effective route, fallback
// chain, health/circuit breakers, recovery probes, task overrides, and Portkey
// resolution the AI Routing panel governs.
//
// Reuse-or-cite verdict on evaluation/router.js:190 routeRequest:
// NOT reused. Its "single model" path builds its OWN candidate list
// (buildCandidates() -> createClient(providerType, {apiKey, baseUrl})) which
// drops custom_headers/effectiveAuthMethod exactly like the bug this
// design fixes — it only funnels through getDefaultClient() when zero
// candidates are configured. Building this endpoint on top of it would keep a
// SECOND Portkey-blind resolver alive under a different name, defeating
// the "one routing authority" rule. This handler calls getDefaultClient() directly.

const { jsonResponse, readBody } = require('./api-utils');
const { VALID_TIERS } = require('../llm/background-model-pin');
const { withUsageContext } = require('../llm/usage-accounting');
const { createUsagePersistenceTracker, snapshotStatus } = require('../llm/usage-persistence');
const { resolveRoleModel, completeForRole, _detectFallbackFrom } = require('../llm/model-roles');

const MIN_TIMEOUT_MS = 2000;
const MAX_TIMEOUT_MS = 120000;
const DEFAULT_TIMEOUT_MS = 20000;
const DEFAULT_MAX_TOKENS = 512;
// Security-review fix: timeoutMs was clamped but maxTokens was
// not — a caller could pass an arbitrarily large value straight into the provider call
// (cost/latency amplification on a localhost-trusted route). Background chores are
// short-output by definition; 4096 matches the providers' own chat() default ceiling.
const MAX_MAX_TOKENS = 4096;

function _clampTimeoutMs(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, n));
}

// Thin name for the shared resolver (owned by llm/model-roles.js); kept for the
// _internals test seam.
function _resolveModelPin(brain, { model, taskType, tier }) {
  return resolveRoleModel(brain, { task: taskType, model, tier });
}

async function handleBackgroundCompletionApiUnaccounted(req, res, url, { brain } = {}) {
  const p = url.pathname;
  const m = req.method;
  if (p !== '/api/memda/background/completion' || m !== 'POST') return false;

  let body;
  try {
    body = await readBody(req);
  } catch (err) {
    jsonResponse(res, { ok: false, error: err.message || 'Invalid request body' }, 400);
    return true;
  }
  if (!body || typeof body !== 'object') body = {};

  const feature = typeof body.feature === 'string' ? body.feature.trim() : '';
  const messages = Array.isArray(body.messages) ? body.messages : null;
  if (!feature) {
    jsonResponse(res, { ok: false, error: 'feature is required' }, 400);
    return true;
  }
  if (!messages || messages.length === 0) {
    jsonResponse(res, { ok: false, error: 'messages is required' }, 400);
    return true;
  }

  const source = typeof body.source === 'string' && body.source.trim() ? body.source.trim() : 'ctm';
  const taskType = typeof body.taskType === 'string' && body.taskType.trim() ? body.taskType.trim() : feature;
  const tier = VALID_TIERS.has(body.tier) ? body.tier : 'fast';
  const maxTokensNum = Number(body.maxTokens);
  const maxTokens = Number.isFinite(maxTokensNum) && maxTokensNum > 0
    ? Math.min(MAX_MAX_TOKENS, Math.floor(maxTokensNum))
    : DEFAULT_MAX_TOKENS;
  const temperature = body.temperature !== undefined && body.temperature !== null ? Number(body.temperature) : undefined;
  const timeoutMs = _clampTimeoutMs(body.timeoutMs);
  const requestId = typeof body.requestId === 'string' && body.requestId.trim() ? body.requestId.trim() : undefined;
  const explicitModel = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : null;

  const usagePersistenceTracker = createUsagePersistenceTracker();
  let result;
  try {
    result = await completeForRole({
      brain, task: taskType, feature, tier, messages,
      system: typeof body.system === 'string' ? body.system : undefined,
      model: explicitModel, maxTokens, temperature, timeoutMs,
      sessionId: body.sessionId, originPromptId: body.originPromptId || body.clientMessageId,
      executionId: body.executionId, requestId, source,
      usagePersistenceTracker, awaitLedger: false,
    });
  } catch (err) {
    // An unresolved colon-form registry pin is a 404; an unresolved
    // bare model name falls through to the default chain inside completeForRole.
    if (err?.code === 'model_not_found') {
      jsonResponse(res, { ok: false, error: 'model_not_found', model: err.model || explicitModel }, 404);
      return true;
    }
    // The chain (primary + every configured fallback + CLI tail) already tried
    // and failed. An explicit pin has no chain to exhaust: it either
    // serves or fails outright.
    jsonResponse(res, {
      ok: false,
      error: err?.message || 'Background completion failed',
      ...(err?.explicitRegistryPin ? {} : { providerChainExhausted: true }),
    }, 502);
    return true;
  }

  jsonResponse(res, {
    ok: true,
    text: result.content,
    model: result.model,
    provider: result.providerType,
    usage: result.usage,
    latencyMs: result.latencyMs,
    fallbackFrom: result.fallbackFrom,
    usagePersistence: snapshotStatus(usagePersistenceTracker.snapshot()),
    legacyUsageProjection: 'queued',
    ...(result.routedVia ? { routedVia: result.routedVia } : {}),
  }, 200);
  return true;
}

async function handleBackgroundCompletionApi(req, res, url, dependencies = {}) {
  // Parse attribution once, before dispatch; background system chores remain
  // unattributed when callers did not provide a durable prompt identity.
  const body = req?.body && typeof req.body === 'object' ? req.body : null;
  return withUsageContext({ session_id: body?.sessionId, origin_prompt_id: body?.originPromptId || body?.clientMessageId,
    execution_id: body?.executionId, feature: body?.feature || 'background', channel: 'background' },
  () => handleBackgroundCompletionApiUnaccounted(req, res, url, dependencies));
}

module.exports = {
  handleBackgroundCompletionApi,
  // Exported for tests only (mirrors llm/client.js's _internals convention).
  _internals: { _clampTimeoutMs, _resolveModelPin, _detectFallbackFrom },
};

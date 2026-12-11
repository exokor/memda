'use strict';

// TypeSafe AI (jev System One models). decide() only: there is deliberately no
// chat/chatStream, so no chat, coding or fallback route can be built on it.
const { randomUUID } = require('node:crypto');
const { guardProviderFactory } = require('./message-guard');
const { supportedModelsForProvider } = require('./supported-models');
const { isPortkeyProviderConfig, parseCustomHeaders, normalizePortkeyBaseUrl } = require('./portkey');
const { ENDPOINT_KINDS, routeForKind } = require('./decisions-route');
const { decorateProviderError, redactSecrets } = require('./provider-error');

const DEFAULT_BASE_URL = 'https://api.typesafe.ai';
const DEFAULT_MODEL = 'jev-latest';
const DEFAULT_TIMEOUT_MS = 5000;
const FEATURE_DEFAULT = 'usage_task_judge';
const USD_PER_MILLION_INPUT_TOKENS = 0.042;
const BODY_SNIPPET_CHARS = 300;
const ANSWER_FIELDS = ['type', 'choice', 'noul', 'score', 'probabilities', 'confidence'];

function upstreamError(status, bodyText, route) {
  const snippet = redactSecrets(bodyText).replace(/\s+/g, ' ').trim().slice(0, BODY_SNIPPET_CHARS);
  const err = new Error(`TypeSafe ${route} request failed with status ${status}${snippet ? `: ${snippet}` : ''}`);
  err.status = status;
  const decorated = decorateProviderError(err, { provider: 'typesafe' });
  decorated.upstreamStatus = status;
  decorated.upstreamBody = snippet;
  return decorated;
}

function misconfigured(message) {
  return Object.assign(new Error(message), { code: 'decisions_route_misconfigured' });
}

// Questions use TypeSafe's `criteria` field; `options` is accepted as the caller-side
// alias. The wire contract is a RECORD `{ option: description|null }` — an array is
// rejected 400 by the OpenRouter decisions validator — and `options` is never sent.
function wireQuestions(questions) {
  const out = {};
  for (const [id, q] of Object.entries(questions || {})) {
    const { options, ...rest } = q || {};
    const criteria = rest.criteria ?? options;
    if (criteria === undefined) { out[id] = rest; continue; }
    out[id] = Array.isArray(criteria)
      ? { ...rest, criteria: Object.fromEntries(criteria.map((k) => [String(k), null])) }
      : { ...rest, criteria };
  }
  return out;
}

// Accepts `answers` (documented) or `results`, and a bare scalar per question.
function normalizeAnswers(body, questions) {
  const raw = (body && (body.answers || body.results)) || {};
  const out = {};
  for (const [id, value] of Object.entries(raw)) {
    const qType = questions?.[id]?.type;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const answer = {};
      for (const key of ANSWER_FIELDS) if (value[key] !== undefined) answer[key] = value[key];
      if (!answer.type && qType) answer.type = qType;
      out[id] = answer;
    } else if (qType === 'choice' || qType === 'noul' || qType === 'score') {
      out[id] = { type: qType, [qType]: value };
    }
  }
  return out;
}

function createTypesafeProvider(config = {}) {
  const fetchImpl = config.fetch || ((...args) => fetch(...args));
  const portkey = isPortkeyProviderConfig(config);
  const apiKey = typeof config.apiKey === 'string' ? config.apiKey.replace(/\s/g, '') : '';
  // Explicit endpoint kind wins; absent one, today's derivation decides.
  const endpointKind = config.endpointKind ?? (portkey ? 'portkey_typesafe' : 'typesafe_direct');
  const route = routeForKind(endpointKind);
  const providerHeaders = parseCustomHeaders(config.customHeaders);

  function endpoint() {
    switch (endpointKind) {
      case 'typesafe_direct':
        return `${String(config.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')}${ENDPOINT_KINDS.typesafe_direct}`;
      case 'portkey_typesafe':
        return `${normalizePortkeyBaseUrl(config.baseUrl)}${ENDPOINT_KINDS.portkey_typesafe}`;
      case 'portkey_openrouter_alpha':
        return `${normalizePortkeyBaseUrl(config.baseUrl)}${ENDPOINT_KINDS.portkey_openrouter_alpha}`;
      case 'openrouter_direct': {
        const raw = String(config.baseUrl || '').trim();
        if (!/^https:\/\//i.test(raw)) throw misconfigured(`OpenRouter direct base URL must be https: ${raw || '(empty)'}`);
        return `${new URL(raw).origin}${ENDPOINT_KINDS.openrouter_direct}`;
      }
      default:
        throw misconfigured(`Unknown decisions endpoint kind: ${endpointKind}`);
    }
  }

  function headers() {
    const base = { 'content-type': 'application/json' };
    switch (endpointKind) {
      case 'portkey_typesafe':
      case 'portkey_openrouter_alpha': {
        const provider = providerHeaders['x-portkey-provider'];
        // An OpenRouter integration must carry its own scoped `@slug`: there is no
        // bare `openrouter` fallback on the gateway, so a missing header is a
        // misconfiguration rather than a default.
        if (!provider && endpointKind === 'portkey_openrouter_alpha') {
          throw misconfigured('Portkey OpenRouter integration is missing its x-portkey-provider header');
        }
        return { ...base, ...providerHeaders, 'x-portkey-provider': provider || 'typesafe' };
      }
      case 'openrouter_direct':
        if (!apiKey) throw misconfigured('OpenRouter API key is not configured');
        return { ...base, authorization: `Bearer ${apiKey}` };
      case 'typesafe_direct':
        if (!apiKey) throw Object.assign(new Error('TypeSafe API key is not configured'), { code: 'typesafe_unconfigured' });
        return { ...base, authorization: `Bearer ${apiKey}` };
      default:
        throw misconfigured(`Unknown decisions endpoint kind: ${endpointKind}`);
    }
  }

  async function recordLedger(row) {
    try {
      const record = config.recordModelUsage
        || ((r) => require('../lib/brain-service').writeBrain('recordModelUsage', [r]));
      await record(row);
    } catch (err) {
      console.warn('[typesafe] Failed to record model usage ledger:', err.message);
    }
  }

  return {
    type: 'typesafe',
    route,
    baseUrl: config.baseUrl || DEFAULT_BASE_URL,
    capabilities: { decide: true },

    async decide({ model = DEFAULT_MODEL, state, questions, timeoutMs = DEFAULT_TIMEOUT_MS, feature } = {}) {
      // Resolve the target and credentials first: a misconfigured route throws here,
      // before any fetch, timer or ledger write.
      const url = endpoint();
      const requestHeaders = headers();
      const t0 = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let response; let text;
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          headers: requestHeaders,
          body: JSON.stringify({ model, state, questions: wireQuestions(questions) }),
          redirect: 'manual',
          signal: controller.signal,
        });
        text = await response.text();
      } catch (err) {
        throw decorateProviderError(err, { provider: 'typesafe', model });
      } finally {
        clearTimeout(timer);
      }
      if (!response.ok) throw upstreamError(response.status, text, route);
      let body;
      try { body = JSON.parse(text); } catch { throw upstreamError(502, 'non-JSON response', route); }

      const answers = normalizeAnswers(body, questions);
      const inputTokens = Number(body?.usage?.input_tokens ?? body?.usage?.prompt_tokens) || 0;
      const outputTokens = Number(body?.usage?.output_tokens) || 0;
      const servedModel = body?.model || model;
      const result = { model: servedModel, answers, usage: { input_tokens: inputTokens, output_tokens: outputTokens }, provider: 'typesafe', route, endpoint_kind: endpointKind };
      const probabilities = {};
      for (const [id, a] of Object.entries(answers)) if (a.probabilities) probabilities[id] = a.probabilities;
      const reportedCost = body?.usage?.cost;
      const hasReportedCost = Number.isFinite(reportedCost);
      await recordLedger({
        source: 'memda.decisions',
        feature: feature || FEATURE_DEFAULT,
        providerType: config.providerType || 'typesafe',
        providerId: config.providerId || null,
        modelRegistryId: config.registryId || null,
        gatewayType: route === 'direct' ? null : 'portkey',
        modelId: servedModel,
        requestedModelId: model,
        requestId: body?.id || randomUUID(),
        usage: result.usage,
        inputTokens,
        outputTokens,
        latencyMs: Date.now() - t0,
        costUsd: hasReportedCost ? reportedCost : inputTokens * USD_PER_MILLION_INPUT_TOKENS / 1e6,
        costSource: hasReportedCost ? 'provider_reported' : 'typesafe_flat_rate',
        metadata: { question_ids: Object.keys(answers), probabilities, route, endpoint_kind: endpointKind },
      });
      return result;
    },

    async listModels() {
      return supportedModelsForProvider('typesafe');
    },
  };
}

module.exports = {
  createTypesafeProvider: guardProviderFactory(createTypesafeProvider),
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  FEATURE_DEFAULT,
  USD_PER_MILLION_INPUT_TOKENS,
};

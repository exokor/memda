'use strict';

const { runIsolatedHttpHandler } = require('../lib/isolated-http-handler');

const REMOTE_POST_PATHS = new Set(['/api/models/test-connection', '/api/models/facts/sync']);

function isRemoteModelAdminRequest(method, pathname) {
  return String(method || '').toUpperCase() === 'POST' && REMOTE_POST_PATHS.has(String(pathname || ''));
}

function forbiddenRequest() {
  const error = new Error('Model admin remote operation is not allowed');
  error.code = 'MEMDA_MODEL_ADMIN_REMOTE_FORBIDDEN';
  return error;
}

async function recordFactsOutcome(ok, error) {
  const { brainWrite } = require('../loops/brain-write');
  if (ok) {
    await brainWrite('setKv', 'model_facts_sync:last_success_at', new Date().toISOString());
    await brainWrite('setKv', 'model_facts_sync:last_error', '');
  } else {
    await brainWrite('setKv', 'model_facts_sync:last_error', String(error?.message || error || 'unknown error'));
  }
}

const KEY_REENTRY_HINT = 'This uses the stored key. To test it against a different endpoint, enter the key again.';

/** Normalize an endpoint for comparison: absent/blank and a trailing `/` all mean the same place. */
function normalizeEndpoint(value) {
  return (typeof value === 'string' ? value.trim() : '').replace(/\/+$/, '');
}

/** A header map as case-insensitive [name, value] pairs, so only real differences count. */
function headerPairs(value) {
  const headers = value && typeof value === 'object' ? value : {};
  return Object.keys(headers).map((name) => [name.toLowerCase(), String(headers[name])]).sort((a, b) => a[0].localeCompare(b[0]));
}

/**
 * A stored key goes only to the endpoint it is stored on. With `instance_id` and no key, the record
 * supplies the credential — so a caller-supplied base URL, CA, custom headers or type naming any
 * OTHER destination is refused rather than pairing this machine's key with a host the caller chose
 * (a caller-supplied apiKey never takes this path). To test a different endpoint, re-enter the key.
 */
function storedKeyEndpointMismatch({ body, stored, callerHeaders, storedHeaders }) {
  const callerBase = normalizeEndpoint(body.baseUrl);
  if (callerBase && callerBase !== normalizeEndpoint(stored.base_url)) return true;
  const callerCa = typeof body.caCert === 'string' ? body.caCert.trim() : '';
  if (callerCa && callerCa !== String(stored.ca_cert_pem || '').trim()) return true;
  const callerType = typeof body.type === 'string' ? body.type.trim() : '';
  if (callerType && callerType !== String(stored.type || '')) return true;
  // No caller headers at all means "use the row's" — only a non-empty set that differs is refused.
  if (!callerHeaders || Object.keys(callerHeaders).length === 0) return false;
  return JSON.stringify(headerPairs(callerHeaders)) !== JSON.stringify(headerPairs(storedHeaders));
}

async function handleRemoteModelAdmin(req, res, url) {
  const p = url.pathname;
  if (!isRemoteModelAdminRequest(req.method, p)) throw forbiddenRequest();
  const brainApi = require('../brain');
  if (!brainApi.isDbOpen()) brainApi.ensureDb({ readonly: true });
  const { jsonResponse, readSmallJsonBody, parseCustomHeaders } = require('./model-admin-shared');

  if (p === '/api/models/facts/sync') {
    try {
      const { syncModelFacts } = require('../lib/model-facts');
      const result = await syncModelFacts();
      await recordFactsOutcome(true);
      return jsonResponse(res, 200, result);
    } catch (error) {
      try { await recordFactsOutcome(false, error); } catch (accountingError) {
        require('../lib/error-sink').report('model-admin-remote', 'facts-sync-outcome', accountingError);
      }
      return jsonResponse(res, 500, { error: error.message });
    }
  }

  try {
    const body = await readSmallJsonBody(req);
    let { apiKey, baseUrl, customHeaders, type: providerType } = body;
    let stored = null;
    if (body.instance_id && !apiKey) {
      stored = brainApi.getModelProviderWithKey(body.instance_id);
      if (stored) {
        const storedHeaders = require('../llm/portkey').portkeyRequestHeaders(stored);
        if (storedKeyEndpointMismatch({ body, stored, callerHeaders: parseCustomHeaders(customHeaders), storedHeaders })) {
          return jsonResponse(res, 400, { error: 'key_reentry_required', hint: KEY_REENTRY_HINT });
        }
        // Everything about the destination now comes from the row the key is stored on.
        apiKey = stored.api_key_encrypted;
        baseUrl = stored.base_url;
        providerType = stored.type;
        customHeaders = storedHeaders;
      }
    }
    const { resolveTestConnectionCa, connectionErrorBody, probeTlsFields } = require('./model-provider-ca');
    const caCertPem = resolveTestConnectionCa({ body, storedRow: stored });
    if (providerType === 'google' && apiKey && apiKey.startsWith('ya29.') && process.env.GOOGLE_AUTH_MODE !== 'oauth') {
      return jsonResponse(res, 400, { error: 'Stored key is a stale Gemini CLI OAuth token (ya29.*). Replace it with an API key from aistudio.google.com/apikey' });
    }
    const { testConnectionCredentialGap } = require('./model-test-credential');
    const gap = testConnectionCredentialGap({ brainApi, providerType, apiKey, customHeaders, authMethod: body.authMethod || stored?.auth_method });
    if (gap) return jsonResponse(res, 400, gap);
    const client = require('../llm/client').createClient(providerType, {
      apiKey, baseUrl, customHeaders: parseCustomHeaders(customHeaders), caCertPem,
    });
    if (typeof client.probeConnection === 'function') {
      const probe = await client.probeConnection({ model: body.model || body.modelId || body.model_id, timeoutMs: Number(body.timeoutMs || body.timeout_ms || 25000) });
      try {
        await require('../loops/brain-write').brainWrite('recordProviderHealthStatus', {
          provider: providerType, model: probe.model || body.model || '', ok: probe.ok === true,
          source: 'model-admin-test', error_type: probe.error_type || '', error: probe.error || '',
          latency_ms: probe.latency_ms, diagnostics: probe.diagnostics || null,
        });
      } catch (error) { console.warn('[model-admin-remote] provider health observation failed:', error.message); }
      if (!probe.ok) return jsonResponse(res, 400, { error: probe.error || 'Provider not available', ...probeTlsFields(probe), probe });
      const models = Array.isArray(probe.models) ? probe.models.map((id) => ({ id, name: id })) : await client.listModels().catch(() => []);
      return jsonResponse(res, 200, { ok: true, models, probe });
    }
    if (client.isAvailable && !(await client.isAvailable())) return jsonResponse(res, 400, { error: 'Provider not available' });
    return jsonResponse(res, 200, { ok: true, models: await client.listModels() });
  } catch (error) {
    return jsonResponse(res, 400, require('./model-provider-ca').connectionErrorBody(error));
  }
}

async function runModelAdminRemoteRequest(payload) {
  if (!isRemoteModelAdminRequest(payload?.method, new URL(payload?.path || '/', 'http://localhost').pathname)) throw forbiddenRequest();
  return runIsolatedHttpHandler(handleRemoteModelAdmin, payload);
}

module.exports = { handleRemoteModelAdmin, isRemoteModelAdminRequest, runModelAdminRemoteRequest };

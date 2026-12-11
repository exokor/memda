'use strict';

class CtmBrowserError extends Error {
  constructor(message, { code = 'BROWSER_CLIENT_ERROR', status = 0, details = null } = {}) {
    super(message);
    this.name = 'CtmBrowserError';
    this.code = code;
    this.status = status;
    this.details = details;
    this.origin = String(details?.origin || '');
    this.browser = details?.ref ? { ...details.ref, mode: 'managed', requiredCapability: 'origin_read',
      pendingRequestDigest: String(details?.requiredGrant?.requestDigest || '') } : {};
    this.source = 'browser';
    this.completion = { operationName: 'browser.navigate', mode: 'browser_predicate_or_connector' };
  }
}

function required(value, name) {
  const text = String(value || '').trim();
  if (!text) throw new TypeError(`${name} is required`);
  return text;
}

function resolveBaseUrl(env = process.env) {
  return String(env.CTM_BROWSER_API_BASE_URL || env.CTM_API_BASE_URL || env.CTM_BASE_URL
    || `http://127.0.0.1:${env.CTM_PORT || env.DEV_CTM_PORT || '3456'}`).replace(/\/+$/, '');
}

class CtmBrowserClient {
  constructor({ baseUrl, token, sessionId, providerTurnId, toolCallId, timeoutMs = 30_000,
    fetchImpl = globalThis.fetch, env = process.env } = {}) {
    this.baseUrl = required(baseUrl || resolveBaseUrl(env), 'baseUrl');
    this.token = required(token || env.CTM_TOKEN || env.MEMDA_CTM_TOKEN || env.CTM_API_TOKEN, 'token');
    this.sessionId = required(sessionId, 'sessionId');
    this.providerTurnId = required(providerTurnId, 'providerTurnId');
    this.toolCallId = required(toolCallId, 'toolCallId');
    this.timeoutMs = Math.max(1, Number(timeoutMs) || 30_000);
    if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl is required');
    this.fetch = fetchImpl;
  }

  async _post(path, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetch(`${this.baseUrl}${path}`, {
        method: 'POST', signal: controller.signal,
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${this.token}`,
          'X-CTM-Session-Id': this.sessionId, 'X-CTM-Provider-Turn-Id': this.providerTurnId,
          'X-CTM-Tool-Call-Id': this.toolCallId },
        body: JSON.stringify(body || {}),
      });
      let payload;
      try { payload = JSON.parse(await response.text()); }
      catch { throw new CtmBrowserError('CTM browser API returned invalid JSON', { code: 'BROWSER_INVALID_RESPONSE', status: response.status }); }
      if (!response.ok) throw new CtmBrowserError(payload.error || payload.code, { code: payload.code, status: response.status, details: payload.details || null });
      return payload.result;
    } catch (error) {
      if (error instanceof CtmBrowserError) throw error;
      throw new CtmBrowserError(error?.name === 'AbortError' ? 'CTM browser request timed out' : 'CTM browser request failed', {
        code: error?.name === 'AbortError' ? 'BROWSER_CLIENT_TIMEOUT' : 'BROWSER_CLIENT_TRANSPORT',
      });
    } finally { clearTimeout(timer); }
  }

  createContext(input) { return this._post('/api/internal/browser/contexts', input); }
  grantOrigin(contextId, input) { return this._post(`/api/internal/browser/contexts/${encodeURIComponent(required(contextId, 'contextId'))}/grant-origin`, input); }
  requestCapability(contextId, input) { return this._post(`/api/internal/browser/contexts/${encodeURIComponent(required(contextId, 'contextId'))}/request-capability`, input); }
  navigate(contextId, input) { return this._post(`/api/internal/browser/contexts/${encodeURIComponent(required(contextId, 'contextId'))}/navigate`, input); }
  observe(contextId, input) { return this._post(`/api/internal/browser/contexts/${encodeURIComponent(required(contextId, 'contextId'))}/observe`, input); }
  action(contextId, input) { return this._post(`/api/internal/browser/contexts/${encodeURIComponent(required(contextId, 'contextId'))}/action`, input); }
  detectAuth(contextId, input) { return this._post(`/api/internal/browser/contexts/${encodeURIComponent(required(contextId, 'contextId'))}/detect-auth`, input); }
  takeControl(contextId, input) { return this._post(`/api/internal/browser/contexts/${encodeURIComponent(required(contextId, 'contextId'))}/take-control`, input); }
  handBack(contextId, input) { return this._post(`/api/internal/browser/contexts/${encodeURIComponent(required(contextId, 'contextId'))}/hand-back`, input); }
  attachExternal(input) { return this._post('/api/internal/browser/external/attach', input); }
  revokeExternal(contextId, input) { return this._post(`/api/internal/browser/contexts/${encodeURIComponent(required(contextId, 'contextId'))}/revoke`, input); }
}

module.exports = { CtmBrowserClient, CtmBrowserError, resolveBaseUrl };

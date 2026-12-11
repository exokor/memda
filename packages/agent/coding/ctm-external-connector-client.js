'use strict';

class CtmExternalConnectorError extends Error {
  constructor(code, status = 0) { super(code || 'CTM connector read failed'); this.name = 'CtmExternalConnectorError'; this.code = code; this.status = status; }
}

function required(value, name) { const text = String(value || '').trim(); if (!text) throw new TypeError(`${name} is required`); return text; }
function baseUrl(env) { return String(env.CTM_CONNECTOR_API_BASE_URL || env.CTM_API_BASE_URL || env.CTM_BASE_URL
  || `http://127.0.0.1:${env.CTM_PORT || env.DEV_CTM_PORT || '3456'}`).replace(/\/+$/, ''); }

class CtmExternalConnectorClient {
  constructor({ baseUrl: explicitBase, token, sessionId, fetchImpl = globalThis.fetch, timeoutMs = 15_000, env = process.env } = {}) {
    this.baseUrl = required(explicitBase || baseUrl(env), 'baseUrl');
    this.token = required(token || env.CTM_TOKEN || env.MEMDA_CTM_TOKEN || env.CTM_API_TOKEN, 'token');
    this.sessionId = required(sessionId, 'sessionId');
    this.fetch = fetchImpl; this.timeoutMs = Math.max(1, Number(timeoutMs) || 15_000);
    if (typeof this.fetch !== 'function') throw new TypeError('fetchImpl is required');
  }
  async readArtifact(input = {}) {
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetch(`${this.baseUrl}/api/internal/external-connectors/read`, { method: 'POST', signal: controller.signal,
        headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${this.token}`,
          'x-ctm-session-id': this.sessionId }, body: JSON.stringify({ ref: input.ref, class: input.class, maxBytes: input.maxBytes }) });
      let payload = {};
      try { payload = JSON.parse(await response.text()); } catch { throw new CtmExternalConnectorError('CONNECTOR_INVALID_RESPONSE', response.status); }
      if (!response.ok) throw new CtmExternalConnectorError(payload.code || 'CONNECTOR_REQUEST_FAILED', response.status);
      return payload.result;
    } catch (error) {
      if (error instanceof CtmExternalConnectorError) throw error;
      throw new CtmExternalConnectorError(error?.name === 'AbortError' ? 'CONNECTOR_TIMEOUT' : 'CONNECTOR_TRANSPORT');
    } finally { clearTimeout(timer); }
  }
}

module.exports = { CtmExternalConnectorClient, CtmExternalConnectorError };

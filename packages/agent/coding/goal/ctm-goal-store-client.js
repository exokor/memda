'use strict';

const DEFAULT_TIMEOUT_MS = 5_000;

class CtmGoalStoreError extends Error {
  constructor(message, { code = 'CTM_GOAL_API_ERROR', status = 0, current = null, retryable = false, details = null } = {}) {
    super(message);
    this.name = 'CtmGoalStoreError';
    this.code = code;
    this.status = status;
    this.current = current;
    this.retryable = retryable;
    this.details = details;
  }
}

function cleanRequired(value, name) {
  const text = String(value || '').trim();
  if (!text) throw new TypeError(`${name} is required`);
  return text;
}

function resolveBaseUrl(env = process.env) {
  const explicit = env.CTM_GOAL_API_BASE_URL || env.CTM_API_BASE_URL || env.CTM_BASE_URL;
  if (explicit) return String(explicit).replace(/\/+$/, '');
  return `http://127.0.0.1:${env.CTM_PORT || env.DEV_CTM_PORT || '3456'}`;
}

class CtmGoalStoreClient {
  constructor({ baseUrl, token, sessionId, timeoutMs = DEFAULT_TIMEOUT_MS, maxReadRetries = 1, fetchImpl = globalThis.fetch, env = process.env } = {}) {
    this.baseUrl = cleanRequired(baseUrl || resolveBaseUrl(env), 'baseUrl');
    this.token = cleanRequired(token || env.CTM_TOKEN || env.MEMDA_CTM_TOKEN || env.CTM_API_TOKEN, 'token');
    this.sessionId = cleanRequired(sessionId, 'sessionId');
    this.timeoutMs = Math.max(1, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
    this.maxReadRetries = Math.max(0, Math.min(3, Number(maxReadRetries) || 0));
    if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl is required');
    this.fetch = fetchImpl;
  }

  async _request(method, path, body, options = {}) {
    const idempotent = method === 'GET' || Boolean(body?.idempotencyKey || options.idempotent);
    const attempts = 1 + (idempotent ? this.maxReadRetries : 0);
    let lastError;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), options.timeoutMs || this.timeoutMs);
      try {
        const headers = {
          Accept: 'application/json',
          Authorization: `Bearer ${this.token}`,
          'X-CTM-Session-Id': this.sessionId,
        };
        const init = { method, headers, signal: controller.signal };
        if (body !== undefined) {
          headers['Content-Type'] = 'application/json';
          init.body = JSON.stringify(body);
        }
        const response = await this.fetch(`${this.baseUrl}${path}`, init);
        const text = await response.text();
        let payload = {};
        if (text) {
          try { payload = JSON.parse(text); }
          catch { throw new CtmGoalStoreError('CTM goal API returned invalid JSON', { code: 'CTM_GOAL_INVALID_RESPONSE', status: response.status }); }
        }
        if (response.ok) return payload;
        const error = new CtmGoalStoreError(payload.message || payload.error || payload.code || `CTM goal API HTTP ${response.status}`, {
          code: payload.code || `CTM_GOAL_HTTP_${response.status}`,
          status: response.status,
          current: payload.current || null,
          retryable: response.status === 408 || response.status === 429 || response.status >= 500,
          details: payload,
        });
        if (!error.retryable || attempt + 1 >= attempts) throw error;
        lastError = error;
      } catch (error) {
        const normalized = error instanceof CtmGoalStoreError ? error : new CtmGoalStoreError(
          error?.name === 'AbortError' ? 'CTM goal API request timed out' : (error?.message || 'CTM goal API request failed'),
          { code: error?.name === 'AbortError' ? 'CTM_GOAL_TIMEOUT' : 'CTM_GOAL_TRANSPORT', retryable: true },
        );
        if (!normalized.retryable || attempt + 1 >= attempts) throw normalized;
        lastError = normalized;
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError;
  }

  _goal(id, suffix = '') { return `/api/internal/runtime-goals/${encodeURIComponent(cleanRequired(id, 'goalId'))}${suffix}`; }
  async _goalMutation(path, body) { return (await this._request('POST', path, body)).goal; }
  createOrResume(input) { return this._goalMutation('/api/internal/runtime-goals/admit', input); }
  async getGoal(goalId) { return (await this._request('GET', this._goal(goalId))).goal; }
  async getSnapshot(goalId, { includeProtectedContinuation = false } = {}) {
    const suffix = includeProtectedContinuation ? '/snapshot?includeProtectedContinuation=1' : '/snapshot';
    return (await this._request('GET', this._goal(goalId, suffix))).snapshot;
  }
  async getOpenGoalForSession() { return (await this._request('GET', '/api/internal/runtime-goals/open')).goal; }
  addObjectiveVersion(goalId, input) { return this._goalMutation(this._goal(goalId, '/objective-versions'), input); }
  acquireLease(goalId, input) { return this._goalMutation(this._goal(goalId, '/lease/acquire'), input); }
  renewLease(goalId, input) { return this._goalMutation(this._goal(goalId, '/lease/renew'), input); }
  startAttempt(goalId, input) { return this._goalMutation(this._goal(goalId, '/attempts/start'), input); }
  finishAttempt(goalId, input) { return this._goalMutation(this._goal(goalId, '/attempts/finish'), input); }
  appendEvidence(goalId, input) { return this._goalMutation(this._goal(goalId, '/evidence'), input); }
  recordVerification(goalId, input) { return this._goalMutation(this._goal(goalId, '/verification'), input); }
  recordEvaluation(goalId, input) { return this._goalMutation(this._goal(goalId, '/evaluation'), input); }
  applyControllerDecision(goalId, input) { return this._goalMutation(this._goal(goalId, '/decision'), input); }
  transitionGoal(goalId, input) { return this._goalMutation(this._goal(goalId, '/transition'), input); }
  resolveWait(goalId, input) { return this._goalMutation(this._goal(goalId, '/wait/resolve'), input); }
  createExternalInteraction(goalId, input) { return this._goalMutation(this._goal(goalId, '/interactions/create'), input); }
  _interaction(id, suffix = '') { return `/api/internal/runtime-interactions/${encodeURIComponent(cleanRequired(id, 'interactionId'))}${suffix}`; }
  async getExternalInteraction(interactionId) { return (await this._request('GET', this._interaction(interactionId))).interaction; }
  async resolveExternalInteraction(interactionId, input) {
    return (await this._request('POST', this._interaction(interactionId, '/resolve'), input)).interaction;
  }
  async cancelExternalInteraction(interactionId, input) {
    return (await this._request('POST', this._interaction(interactionId, '/cancel'), input)).interaction;
  }
  async resolveExternalInteractionAction(interactionId, input) {
    return (await this._request('POST', this._interaction(interactionId, '/action'), input)).interaction;
  }
  claimExternalInteractionDelivery(goalId, input) { return this._goalMutation(this._goal(goalId, '/interactions/delivery/claim'), input); }
  completeExternalInteractionContinuation(goalId, input) { return this._goalMutation(this._goal(goalId, '/interactions/continuation/complete'), input); }
  ackExternalInteractionDelivery(goalId, input) { return this._goalMutation(this._goal(goalId, '/interactions/delivery/ack'), input); }
  pauseGoal(goalId, input) { return this._goalMutation(this._goal(goalId, '/pause'), input); }
  resumeGoal(goalId, input) { return this._goalMutation(this._goal(goalId, '/resume'), input); }
  cancelGoal(goalId, input) { return this._goalMutation(this._goal(goalId, '/cancel'), input); }
  recoverExpiredAttempt(goalId, input) { return this._goalMutation(this._goal(goalId, '/recovery'), input); }
  async listEvents(goalId, { afterSeq = 0, limit = 1000 } = {}) { return (await this._request('GET', this._goal(goalId, `/events?afterSeq=${afterSeq}&limit=${limit}`))).events; }
  recoverStartup(input = {}) { return this._request('POST', '/api/internal/runtime-goals/recover', input, { idempotent: true }); }
}

module.exports = { CtmGoalStoreClient, CtmGoalStoreError, resolveBaseUrl };

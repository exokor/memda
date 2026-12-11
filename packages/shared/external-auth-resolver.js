'use strict';

function resolverError(code, message) { return Object.assign(new Error(message), { code }); }

function sanitizeConnectorError(error) {
  if (error?.code === 'CONNECTOR_AUTH_PENDING') return error;
  if (error?.code === 'EXTERNAL_AUTH_RESULT_INVALID') return error;
  return resolverError('EXTERNAL_AUTH_CONNECTOR_FAILED', 'authoritative external connector failed');
}

function validateResult(result, source) {
  if (!result || result.authoritative !== true || !['connector', 'browser'].includes(result.source)
    || typeof result.content !== 'string' || result.content.length > 2 * 1024 * 1024
    || typeof result.revision !== 'string' || !result.revision) {
    throw resolverError('EXTERNAL_AUTH_RESULT_INVALID', `${source} returned an invalid authoritative result`);
  }
  return result;
}

function createAtlassianEquivalentResolver({ read } = {}) {
  if (typeof read !== 'function') throw new TypeError('connector read is required');
  return { source: 'atlassian_equivalent', authoritative: true, resolve: (request) => read(request) };
}

class ExternalAuthResolver {
  constructor({ connectors = [], browserResolver = null, uploadReader = null, maxAttempts = 3,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), telemetry = null } = {}) {
    this.connectors = new Map(connectors.map((connector) => [connector.source, connector]));
    this.browserResolver = browserResolver;
    this.uploadReader = uploadReader;
    this.maxAttempts = Math.min(5, Math.max(1, Number(maxAttempts) || 3));
    this.sleep = sleep;
    this.telemetry = telemetry?.emit ? telemetry : null;
  }

  _retryEvent(request, attemptNo, resultClass) {
    try { this.telemetry?.emit({ type: 'source.retry', interactionId: request.interactionId,
      operationRef: request.resource, attemptNo, resultClass }); }
    catch (telemetryError) { void telemetryError; }
  }

  _retryMetric(request) {
    try { this.telemetry?.increment?.('auth_retry_count', 1,
      { browserMode: 'none', source: request.source }); }
    catch (telemetryError) { void telemetryError; }
  }

  fallbackActions() { return ['retry', 'paste', 'upload', 'cancel']; }

  async resolveFallback(input = {}) {
    const action = String(input.action || '');
    if (input.expired === true) throw resolverError('EXTERNAL_AUTH_EXPIRED', 'external authentication interaction expired');
    if (action === 'cancel') throw resolverError('EXTERNAL_AUTH_CANCELLED', 'external authentication was cancelled');
    if (action === 'retry') return this.resolve(input.request);
    if (action === 'paste') {
      const content = String(input.text || '');
      const revision = String(input.revision || '');
      if (!content || Buffer.byteLength(content) > 2 * 1024 * 1024 || !revision) {
        throw resolverError('EXTERNAL_AUTH_FALLBACK_LIMIT', 'manual external content exceeds its bound');
      }
      return { authoritative: true, source: 'manual', content, revision };
    }
    if (action === 'upload') {
      const inlineContent = typeof input.text === 'string' ? input.text : '';
      const inlineRevision = String(input.revision || '');
      if (inlineContent || inlineRevision) {
        if (!inlineContent || Buffer.byteLength(inlineContent) > 2 * 1024 * 1024 || !inlineRevision) {
          throw resolverError('EXTERNAL_AUTH_FALLBACK_INVALID', 'manual upload is invalid');
        }
        return { authoritative: true, source: 'manual', content: inlineContent, revision: inlineRevision };
      }
      const uploadId = String(input.uploadId || '');
      if (!uploadId || uploadId.length > 512 || typeof this.uploadReader !== 'function') {
        throw resolverError('EXTERNAL_AUTH_FALLBACK_INVALID', 'manual upload is unavailable');
      }
      const result = await this.uploadReader(uploadId);
      if (!result || typeof result.content !== 'string' || Buffer.byteLength(result.content) > 2 * 1024 * 1024
        || typeof result.revision !== 'string' || !result.revision) {
        throw resolverError('EXTERNAL_AUTH_FALLBACK_INVALID', 'manual upload is invalid');
      }
      return { authoritative: true, source: 'manual', content: result.content, revision: result.revision };
    }
    throw resolverError('EXTERNAL_AUTH_FALLBACK_INVALID', 'external authentication fallback is invalid');
  }

  async resolve(request = {}) {
    if (request.claimedResult != null || !/^[a-z0-9._-]{1,128}$/i.test(String(request.source || ''))
      || !['read'].includes(request.operation) || typeof request.resource !== 'string' || !request.resource) {
      throw resolverError('EXTERNAL_AUTH_INPUT_INVALID', 'external auth resolver input is invalid');
    }
    const connector = this.connectors.get(request.source);
    if (connector?.authoritative === true) {
      for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
        try {
          const result = validateResult(await connector.resolve({ ...request, attempt }), request.source);
          this._retryEvent(request, attempt, 'resolved');
          return result;
        }
        catch (error) {
          const sanitized = sanitizeConnectorError(error);
          const pending = sanitized?.code === 'CONNECTOR_AUTH_PENDING';
          this._retryEvent(request, attempt, pending ? 'pending' : 'failed');
          if (!pending) throw sanitized;
          if (attempt < this.maxAttempts) {
            this._retryMetric(request);
            await this.sleep(Math.min(2_000, 100 * (2 ** (attempt - 1))));
          }
        }
      }
    }
    if (typeof this.browserResolver === 'function') {
      try {
        const result = validateResult(await this.browserResolver(request), 'browser');
        this._retryEvent(request, this.maxAttempts + 1, 'resolved');
        return result;
      } catch (error) {
        this._retryEvent(request, this.maxAttempts + 1, 'failed');
        throw error;
      }
    }
    throw resolverError('EXTERNAL_AUTH_PENDING', 'external authentication is still pending');
  }
}

module.exports = { ExternalAuthResolver, createAtlassianEquivalentResolver };

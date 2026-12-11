'use strict';

const https = require('node:https');

const MAX_CONNECTOR_BYTES = 2 * 1024 * 1024;

function connectorError(code, message) { return Object.assign(new Error(message), { code }); }

function normalizeHttpsOrigin(value, label) {
  let parsed;
  try { parsed = new URL(String(value || '')); }
  catch { throw connectorError('CONNECTOR_CONFIG_INVALID', `${label} is invalid`); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw connectorError('CONNECTOR_CONFIG_INVALID', `${label} must use credential-free HTTPS`);
  }
  return parsed;
}

function defaultTransport({ url, headers, body, timeoutMs = 10_000 }) {
  return new Promise((resolve, reject) => {
    const request = https.request(url, { method: 'POST', headers, timeout: timeoutMs }, (response) => {
      const declared = Number(response.headers['content-length']);
      if (Number.isFinite(declared) && declared > MAX_CONNECTOR_BYTES) {
        response.destroy(); reject(connectorError('CONNECTOR_RESULT_LIMIT', 'connector result exceeds its bound')); return;
      }
      const chunks = []; let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_CONNECTOR_BYTES) {
          response.destroy(connectorError('CONNECTOR_RESULT_LIMIT', 'connector result exceeds its bound')); return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => resolve({ statusCode: response.statusCode, body: Buffer.concat(chunks) }));
      response.on('error', reject);
    });
    request.on('timeout', () => request.destroy(connectorError('CONNECTOR_TIMEOUT', 'connector request timed out')));
    request.on('error', reject);
    request.end(body);
  });
}

function createAuthoritativeHttpsConnector({ source, endpoint, token, resourceOrigins = [], refPrefixes = [], transport = defaultTransport } = {}) {
  const cleanSource = String(source || '');
  if (!/^[a-z0-9._-]{1,128}$/i.test(cleanSource)) throw connectorError('CONNECTOR_CONFIG_INVALID', 'connector source is invalid');
  const endpointUrl = normalizeHttpsOrigin(endpoint, 'connector endpoint');
  if (endpointUrl.hash) throw connectorError('CONNECTOR_CONFIG_INVALID', 'connector endpoint hash is forbidden');
  const bearer = String(token || '');
  if (!bearer || bearer.length > 16 * 1024) throw connectorError('CONNECTOR_CONFIG_INVALID', 'connector credential is unavailable');
  const origins = new Set(resourceOrigins.map((origin) => normalizeHttpsOrigin(origin, 'connector resource origin').origin));
  const prefixes = new Set(refPrefixes.map((prefix) => String(prefix || '')));
  if ([...prefixes].some((prefix) => !/^[a-z][a-z0-9+.-]{0,31}:[a-z0-9._/-]*$/i.test(prefix))
    || prefixes.size > 32 || (!origins.size && !prefixes.size) || origins.size > 32) {
    throw connectorError('CONNECTOR_CONFIG_INVALID', 'connector resource selectors are invalid');
  }
  if (typeof transport !== 'function') throw connectorError('CONNECTOR_CONFIG_INVALID', 'connector transport is unavailable');
  const canRead = (value) => {
    const resource = String(value || '');
    if ([...prefixes].some((prefix) => resource.startsWith(prefix))) return true;
    try { return origins.has(normalizeHttpsOrigin(resource, 'connector resource').origin); }
    catch { return false; }
  };
  return {
    source: cleanSource,
    authoritative: true,
    canRead,
    async resolve(request = {}) {
      const resource = String(request.resource || '');
      if (!canRead(resource)) throw connectorError('CONNECTOR_RESOURCE_ORIGIN_FORBIDDEN', 'connector resource is forbidden');
      const maxBytes = Math.min(MAX_CONNECTOR_BYTES, Math.max(1, Number(request.maxBytes) || MAX_CONNECTOR_BYTES));
      const body = Buffer.from(JSON.stringify({ operation: 'read', resource,
        interactionId: String(request.interactionId || ''), attempt: Number(request.attempt) || 1 }));
      let response;
      try {
        response = await transport({ url: endpointUrl, headers: {
          accept: 'application/json', 'content-type': 'application/json', 'content-length': String(body.length),
          authorization: `Bearer ${bearer}`, 'x-ctm-connector-source': cleanSource,
        }, body, timeoutMs: 10_000 });
      } catch (error) {
        if (error?.code === 'CONNECTOR_RESULT_LIMIT' || error?.code === 'CONNECTOR_TIMEOUT') throw error;
        throw connectorError('CONNECTOR_REQUEST_FAILED', 'authoritative connector request failed');
      }
      if (Number(response?.statusCode) === 401 || Number(response?.statusCode) === 403) {
        throw connectorError('CONNECTOR_AUTH_PENDING', 'connector authentication is required');
      }
      if (Number(response?.statusCode) < 200 || Number(response?.statusCode) >= 300
        || !Buffer.isBuffer(response?.body) || response.body.length > MAX_CONNECTOR_BYTES) {
        throw connectorError('CONNECTOR_REQUEST_FAILED', 'authoritative connector request failed');
      }
      let decoded;
      try { decoded = JSON.parse(response.body.toString('utf8')); }
      catch { throw connectorError('EXTERNAL_AUTH_RESULT_INVALID', 'connector result is invalid'); }
      if (decoded.ref !== resource) throw connectorError('CONNECTOR_REF_MISMATCH', 'connector result reference does not match request');
      if (typeof decoded.content !== 'string' || Buffer.byteLength(decoded.content) > maxBytes
        || typeof decoded.revision !== 'string' || !decoded.revision || decoded.revision.length > 512) {
        throw connectorError('EXTERNAL_AUTH_RESULT_INVALID', 'connector result is invalid');
      }
      return { authoritative: true, source: 'connector', connectorSource: cleanSource, ref: resource,
        content: decoded.content, revision: decoded.revision,
        authorizationProvenance: `ctm_connector:${cleanSource}:configured_credential` };
    },
  };
}

module.exports = { createAuthoritativeHttpsConnector, defaultTransport, MAX_CONNECTOR_BYTES };

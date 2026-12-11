'use strict';

const crypto = require('node:crypto');
const MAX_BODY_BYTES = 64 * 1024;
const MAX_READ_BYTES = 2 * 1024 * 1024;

function equalToken(left, right) {
  if (!left || !right) return false;
  const a = crypto.createHash('sha256').update(String(left)).digest();
  const b = crypto.createHash('sha256').update(String(right)).digest();
  return crypto.timingSafeEqual(a, b);
}

function send(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value)); return true;
}

async function readBody(req) {
  let size = 0; const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('request too large'), { code: 'CONNECTOR_INPUT_INVALID', status: 413 });
    chunks.push(chunk);
  }
  try { return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; }
  catch { throw Object.assign(new Error('invalid JSON'), { code: 'CONNECTOR_INPUT_INVALID', status: 400 }); }
}

function createExternalConnectorHostApi({ connectors = [], token } = {}) {
  if (!token) throw new TypeError('connector API token is required');
  if (!Array.isArray(connectors) || connectors.some((connector) => connector?.authoritative !== true
    || typeof connector.canRead !== 'function' || typeof connector.resolve !== 'function')) {
    throw new TypeError('authoritative connectors are required');
  }
  async function handle(req, res, url) {
    if (url.pathname !== '/api/internal/external-connectors/read') return false;
    try {
      if (req.method !== 'POST') return send(res, 405, { ok: false, code: 'CONNECTOR_METHOD_NOT_ALLOWED' });
      const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!equalToken(bearer, token)) return send(res, 401, { ok: false, code: 'CONNECTOR_UNAUTHORIZED' });
      const sessionId = String(req.headers['x-ctm-session-id'] || '').trim();
      if (!sessionId || sessionId.length > 512) return send(res, 400, { ok: false, code: 'CONNECTOR_SESSION_REQUIRED' });
      const body = await readBody(req);
      if (!body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).some((key) => !['ref', 'class', 'maxBytes'].includes(key))) {
        return send(res, 400, { ok: false, code: 'CONNECTOR_INPUT_INVALID' });
      }
      const ref = String(body.ref || '');
      const artifactClass = String(body.class || '');
      const maxBytes = Number(body.maxBytes);
      if (!ref || ref.length > 4_096 || !['remote_document', 'external_read'].includes(artifactClass)
        || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_READ_BYTES) {
        return send(res, 400, { ok: false, code: 'CONNECTOR_INPUT_INVALID' });
      }
      const matches = connectors.filter((connector) => connector.canRead(ref));
      if (matches.length !== 1) return send(res, matches.length ? 409 : 404,
        { ok: false, code: matches.length ? 'CONNECTOR_SOURCE_AMBIGUOUS' : 'CONNECTOR_SOURCE_UNAVAILABLE' });
      const result = await matches[0].resolve({ operation: 'read', resource: ref, maxBytes });
      if (result?.authoritative !== true || result.ref !== ref || result.connectorSource !== matches[0].source
        || typeof result.content !== 'string' || Buffer.byteLength(result.content) > maxBytes
        || typeof result.revision !== 'string' || !result.revision) {
        return send(res, 502, { ok: false, code: result?.ref !== ref ? 'CONNECTOR_REF_MISMATCH' : 'CONNECTOR_RESULT_INVALID' });
      }
      const sessionBinding = crypto.createHash('sha256').update(`${sessionId}\0${matches[0].source}`).digest('hex').slice(0, 24);
      return send(res, 200, { ok: true, result: { ref, content: result.content, revision: result.revision,
        source: matches[0].source, authorizationProvenance: `ctm_connector:${matches[0].source}:${sessionBinding}` } });
    } catch (error) {
      const code = ['CONNECTOR_AUTH_PENDING', 'CONNECTOR_REF_MISMATCH', 'CONNECTOR_RESULT_LIMIT',
        'EXTERNAL_AUTH_RESULT_INVALID'].includes(error?.code) ? error.code : 'CONNECTOR_REQUEST_FAILED';
      const status = code === 'CONNECTOR_AUTH_PENDING' ? 409 : 502;
      return send(res, status, { ok: false, code });
    }
  }
  return { handle };
}

module.exports = { createExternalConnectorHostApi, MAX_READ_BYTES };

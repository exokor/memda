'use strict';

const crypto = require('node:crypto');
const { suffixEtag } = require('../http-response-compression');

// Dev Tunnel egress truth:
// the two identity reads a phone re-issues on every reconnect answer 304 when the caller already
// holds the exact bytes. The tag is a content hash, so the remembered 200 body IS the 304 body —
// lease reasoning after a 304 is byte-identical to reasoning after the 200 it came from.

function computeJsonEtag(text) {
  return `"${crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 16)}"`;
}

function ifNoneMatchHits(req, etag) {
  const raw = req?.headers?.['if-none-match'];
  if (raw == null) return false;
  const value = Array.isArray(raw) ? raw.join(',') : String(raw);
  // The listener-boundary compressor re-labels a 200's strong ETag `"x"` as
  // `"x-gzip"` (RFC 9110 section 8.8.3.3 — a content-coded representation needs its own validator), so a
  // client that stored the coded validator must still be answered with a 304 here. Both forms hit.
  const codedEtag = suffixEtag(etag, 'gzip');
  return value.split(',').some((entry) => {
    let candidate = entry.trim();
    if (!candidate) return false;
    if (candidate.slice(0, 2).toUpperCase() === 'W/') candidate = candidate.slice(2).trim();
    return candidate === '*' || candidate === etag || candidate === codedEtag;
  });
}

// `options.etagBody`: when present the tag is computed over THIS body instead of the
// response body, so a field that changes on every read without the caller ever reading it (the
// manifest's `ctm.uptime`) cannot churn the tag. The 200 still sends the full `body`.
function sendConditionalJson(req, res, statusCode, body, headers = {}, options = {}) {
  const text = JSON.stringify(body || {});
  const etag = computeJsonEtag(options.etagBody === undefined ? text : JSON.stringify(options.etagBody));
  const method = String(req?.method || 'GET').toUpperCase();
  const conditional = method === 'GET' || method === 'HEAD';
  if (conditional && ifNoneMatchHits(req, etag)) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-store', ...headers });
    res.end();
    return;
  }
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    ETag: etag,
    ...headers,
  });
  res.end(text);
}

module.exports = { sendConditionalJson, computeJsonEtag };

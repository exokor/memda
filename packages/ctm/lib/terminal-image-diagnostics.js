'use strict';

const ALLOWED_EVENTS = new Set([
  'image-draft-created',
  'image-delivery-begin',
  'image-delivery-write',
  'image-ack-confirmed',
  'image-ack-timeout',
  'image-retry',
  'image-discarded-on-send',
  'image-submit',
  'image-orphaned',
  'image-draft-pruned',
  'image-client-evidence',
  'image-server-error',
  'upload_failed',
  'attach_failed',
  'ack_unconfirmed',
]);
const PRIVATE_KEYS = /(?:path|url|filename|content|text|prompt|bytes|blob|buffer|body)/i;

function _isPrivateKey(key) {
  if (/^(?:baseline|current)BufferTokens$/i.test(String(key || ''))) return false;
  return PRIVATE_KEYS.test(String(key || ''));
}

function _sanitizeString(value) {
  return String(value)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/\b(?:https?|file):\/\/[^\s"'<>]+/gi, '[redacted-url]')
    .replace(/(^|[\s("'=])\/(?:[^\s/"'<>]+\/)+[^\s"'<>]*/g, '$1[redacted-path]')
    .replace(/\b[A-Za-z]:\\(?:[^\s\\"'<>]+\\)+[^\s"'<>]*/g, '[redacted-path]')
    .slice(0, 200);
}

function _sanitize(value, depth = 0) {
  if (depth > 4 || value == null) return undefined;
  if (typeof value === 'string') return _sanitizeString(value);
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'boolean') return value;
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) return undefined;
  if (Array.isArray(value)) return value.slice(0, 20).map(item => _sanitize(item, depth + 1)).filter(item => item !== undefined);
  if (typeof value !== 'object') return undefined;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (_isPrivateKey(key)) continue;
    const clean = _sanitize(item, depth + 1);
    if (clean !== undefined) out[key] = clean;
  }
  return out;
}

function sanitizeTerminalImageDiagnostic(input = {}) {
  const requestedEvent = String(input.event || '');
  return {
    event: ALLOWED_EVENTS.has(requestedEvent) ? requestedEvent : 'image-client-evidence',
    attachmentId: String(input.attachmentId || '').slice(0, 128),
    details: _sanitize(input.details || {}) || {},
    metrics: (_sanitize(Array.isArray(input.metrics) ? input.metrics.slice(-20) : []) || []),
  };
}

module.exports = { ALLOWED_EVENTS, sanitizeTerminalImageDiagnostic };

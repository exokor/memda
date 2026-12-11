'use strict';

function _payloadSizeHint(payload) {
  if (!payload || typeof payload !== 'object') return '';
  if (Array.isArray(payload.baseMessages)) return payload.baseMessages.length;
  if (Array.isArray(payload.messages)) return payload.messages.length;
  if (Array.isArray(payload.files)) return payload.files.length;
  return '';
}

// Bounded, shallow summary of a request payload for death-attribution logs (see
// worker 'exit'/'error' handlers below). Deliberately NOT a full payload dump —
// arrays collapse to their length and strings/nesting are truncated — so a crash
// log can name what op(s)/args were in flight without itself becoming a multi-MB
// log line (the payloads here can carry full transcript text/event content).
function _summarizePayloadArg(value, depth) {
  if (value == null) return value;
  const type = typeof value;
  if (type === 'string') return value.length > 60 ? `${value.slice(0, 60)}…(len=${value.length})` : value;
  if (type === 'number' || type === 'boolean') return value;
  if (Array.isArray(value)) return `array(${value.length})`;
  if (type === 'object') {
    if (depth <= 0) return '{…}';
    const out = {};
    for (const key of Object.keys(value).slice(0, 12)) {
      out[key] = _isSensitivePayloadKey(key) ? '[redacted]' : _summarizePayloadArg(value[key], depth - 1);
    }
    return out;
  }
  return type;
}

// Diagnostic summaries can contain credentials from any operation, not just the native-review
// cursor. Normalize case and separators, then redact credential-shaped names while preserving
// ordinary metrics such as maxOutputTokens and tokenCount.
function _isSensitivePayloadKey(key) {
  const normalized = String(key).replace(/[\s_-]/g, '').toLowerCase();
  return /secret|password|passwd|credential|authorization|cookie|apikey|privatekey/.test(normalized)
    || /token$/.test(normalized);
}
function _summarizePayload(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  return _summarizePayloadArg(payload, 1);
}

module.exports = { _payloadSizeHint, _summarizePayload };

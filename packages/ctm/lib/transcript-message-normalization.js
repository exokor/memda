'use strict';

const { resolveMaxInlineBytes, boundRecoverableMutation } = require('./inline-row-bounds');

const MAX_INLINE_ROW_BYTES = resolveMaxInlineBytes();

function normalizeVisibleText(text) {
  return String(text || '');
}

function boundParsedMessage(message, filePath, lineInfo) {
  const sourcePosition = {
    locator: filePath,
    byteStart: Number(lineInfo.byteStart || 0),
    byteEnd: Number(lineInfo.byteEnd || 0),
  };
  const bounded = boundRecoverableMutation({
    ...message,
    structuredMeta: message.metadata || {},
    sourcePosition,
  }, MAX_INLINE_ROW_BYTES).mutation;
  return {
    ...message,
    text: bounded.text,
    metadata: bounded.structuredMeta || message.metadata || {},
    ...sourcePosition,
  };
}

function normalizeTranscriptMessage(message) {
  if (!message || typeof message !== 'object') return null;
  const text = normalizeVisibleText(message.text);
  if (!text) return null;
  const normalized = {
    role: message.role || 'system',
    text,
    timestamp: message.timestamp || '',
    metadata: message.metadata && typeof message.metadata === 'object' ? message.metadata : {},
  };
  // Provenance is decided once, by the parser — it must survive normalization.
  if (message.provenance) normalized.provenance = String(message.provenance);
  if (message.parentUuid) normalized.parentUuid = String(message.parentUuid);
  if (typeof message.terminal === 'boolean') normalized.terminal = message.terminal;
  return normalized;
}

module.exports = { normalizeVisibleText, normalizeTranscriptMessage, boundParsedMessage };

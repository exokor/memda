'use strict';

const crypto = require('node:crypto');
const { normalizeToolCall: normalizeToolCallInput } = require('./text-tool-calls');

function newId(prefix = 'msg') {
  const suffix = crypto.randomUUID
    ? crypto.randomUUID()
    : crypto.randomBytes(16).toString('hex');
  return String(prefix) + '_' + suffix;
}

function textFromContent(content) {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (!part) return '';
      if (typeof part === 'string') return part;
      return part.text || part.content || '';
    }).filter(Boolean).join('\n');
  }
  if (typeof content === 'object') {
    if (content.text != null) return textFromContent(content.text);
    if (content.content != null) return textFromContent(content.content);
    try { return JSON.stringify(content); } catch { return String(content); }
  }
  return String(content);
}

function normalizeToolCall(call = {}, index = 0) {
  return normalizeToolCallInput({
    id: call.id || call.toolCallId || call.tool_use_id || newId('tool_' + index),
    name: call.name || call.tool || call.function?.name || '',
    input: call.input || call.arguments || call.function?.arguments || {},
  });
}

function normalizeProviderHistory(providerHistory) {
  if (!providerHistory
      || typeof providerHistory !== 'object'
      || typeof providerHistory.provider !== 'string'
      || !Array.isArray(providerHistory.content)) return null;
  const normalized = {
    provider: providerHistory.provider,
    content: typeof structuredClone === 'function'
      ? structuredClone(providerHistory.content)
      : JSON.parse(JSON.stringify(providerHistory.content)),
  };
  if (Number.isInteger(providerHistory.schemaVersion)) normalized.schemaVersion = providerHistory.schemaVersion;
  if (typeof providerHistory.codecVersion === 'string') normalized.codecVersion = providerHistory.codecVersion;
  if (Array.isArray(providerHistory.diagnostics)) {
    normalized.diagnostics = typeof structuredClone === 'function'
      ? structuredClone(providerHistory.diagnostics)
      : JSON.parse(JSON.stringify(providerHistory.diagnostics));
  }
  return normalized;
}

module.exports = {
  newId,
  textFromContent,
  normalizeToolCall,
  normalizeProviderHistory,
};

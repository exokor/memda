'use strict';

const crypto = require('node:crypto');

const MAX_PENDING_BYTES = 1024 * 1024;
const MAX_DISPLAY_BYTES = 64 * 1024;
const MAX_KEYS = 1024;

function cleanText(value) {
  return String(value == null ? '' : value)
    .replace(/\x1b\].*?(?:\x07|\x1b\\|$)/gs, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[P^_].*?(?:\x1b\\|$)/gs, '')
    .replace(/\x1b./gs, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, ' ');
}

function displayByteLength(value) {
  return Buffer.byteLength(value, 'utf8') + (String(value).match(/\n/g) || []).length;
}

function capText(value, maxBytes = MAX_DISPLAY_BYTES - 2) {
  const text = cleanText(value);
  const bytes = displayByteLength(text);
  if (bytes <= maxBytes) return text;
  if (maxBytes <= 0) return '';
  const marker = '… [message truncated]';
  const markerBytes = Buffer.byteLength(marker, 'utf8');
  if (maxBytes < markerBytes) {
    let short = '';
    let shortBytes = 0;
    for (const char of text) {
      const size = displayByteLength(char);
      if (shortBytes + size > maxBytes) break;
      short += char;
      shortBytes += size;
    }
    return short;
  }
  let out = '';
  let size = 0;
  for (const char of text) {
    const n = displayByteLength(char);
    if (size + n > maxBytes - markerBytes) break;
    out += char;
    size += n;
  }
  return `${out}${marker}`;
}

function oneLine(value, limit = 180) {
  const text = capText(value).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function capMessage(state, id, value) {
  const key = (id || '__anonymous__').slice(0, 200);
  const previous = state.messageDisplayBytes.get(key) || 0;
  const separatorBytes = previous > 0 ? 2 : 0;
  const text = capText(value, Math.max(0, MAX_DISPLAY_BYTES - 2 - previous - separatorBytes));
  boundedMapSet(state.messageDisplayBytes, key, previous + separatorBytes + displayByteLength(text));
  return text;
}

function tailText(value, maxBytes) {
  let out = '';
  let bytes = 0;
  for (const char of Array.from(String(value)).reverse()) {
    const size = Buffer.byteLength(char, 'utf8');
    if (bytes + size > maxBytes) break;
    out = char + out;
    bytes += size;
  }
  return out;
}

function object(value) { return value && typeof value === 'object' ? value : {}; }
function createState(session) {
  return {
    generation: session._workerTurnCounter,
    pending: '',
    pendingBytes: 0,
    dropping: false,
    emitted: new Set(),
    lastAssistantText: '',
    lastAssistantMessageId: '',
    messageDisplayBytes: new Map(),
    toolIds: new Map(),
  };
}

function remember(state, key) {
  if (!key) return true;
  if (state.emitted.has(key)) return false;
  state.emitted.add(key);
  if (state.emitted.size > MAX_KEYS) state.emitted.delete(state.emitted.values().next().value);
  return true;
}

function digest(value) { return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 24); }
function boundedMapSet(map, key, value) {
  map.set(key, value);
  if (map.size > MAX_KEYS) map.delete(map.keys().next().value);
}

module.exports = {
  MAX_PENDING_BYTES, MAX_DISPLAY_BYTES, MAX_KEYS,
  cleanText, displayByteLength, capText, oneLine, capMessage, tailText, object, remember, digest, boundedMapSet,
};

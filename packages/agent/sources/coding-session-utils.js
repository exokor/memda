'use strict';

const crypto = require('node:crypto');
const { INGEST_MODES, PRIVACY_CLASSES, RECORD_TYPES } = require('./record-types');
const { cleanedContent, toIso } = require('./jsonl-utils');
const {
  admitDurableText,
  stableKeyFor,
} = require('@memda/shared/conversation-admission');

const DEFAULT_TEXT_TRANSFORMS = Object.freeze([
  'newline_normalize',
  'strip_tool_chrome',
  'base64_payload_omit',
  'tool_result_summarize',
  'whitespace_trim',
]);

function sourceItem({ source, itemId, version, timestamp, ingestMode, privacyClass, metadata }) {
  return {
    type: RECORD_TYPES.SOURCE_ITEM,
    sourceId: source.sourceId,
    sourceFile: source.sourceFile,
    itemId,
    version,
    timestamp: toIso(timestamp),
    ingestMode: ingestMode || INGEST_MODES.WHOLE_RECORD,
    privacyClass: privacyClass || source.privacyClass || PRIVACY_CLASSES.PII_POTENTIAL,
    metadata: metadata || {},
  };
}

function memoryRecord({
  source,
  itemId,
  memoryType,
  role,
  contentRaw,
  transforms = DEFAULT_TEXT_TRANSFORMS,
  timestamp,
  privacyClass,
  metadata,
}) {
  return {
    type: RECORD_TYPES.MEMORY_RECORD,
    sourceId: source.sourceId,
    sourceFile: source.sourceFile,
    itemId,
    role,
    memoryType,
    contentRaw,
    content: cleanedContent(contentRaw, transforms),
    transforms,
    timestamp: toIso(timestamp),
    ingestMode: INGEST_MODES.WHOLE_RECORD,
    privacyClass: privacyClass || source.privacyClass || PRIVACY_CLASSES.PII_POTENTIAL,
    metadata: metadata || {},
  };
}

function messageToRecords({ source, message, version }) {
  const provider = ({
    'claude-code': 'claude',
    codex: 'openai',
    gemini: 'gemini',
    memda: 'memda',
    opencode: 'opencode',
  })[String(message.harness || '')] || '';
  const sessionId = String(source.sourceId || '').trim();
  const sourceEventKey = String(message.itemId || '').trim();
  const explicitSummary = ['assistant_progress_summary','assistant_context_summary'].includes(message.summaryKind)
    ? message.summaryKind : '';
  const kind = explicitSummary || (message.role === 'user' ? 'user_prompt'
    : (message.role === 'assistant' ? 'assistant_final' : ''));
  if (!provider || !sessionId || !sourceEventKey || !kind) return [];
  const turnId = crypto.createHash('sha256')
    .update('memda-conversation-turn-v2\0')
    .update(provider).update('\0').update(sessionId).update('\0').update(sourceEventKey)
    .digest('hex');
  const stableKey = stableKeyFor({ provider, sessionId, turnId, sourceEventKey, kind });
  const timestampMs = Date.parse(String(message.timestamp || ''));
  const createdAtMs = Number.isSafeInteger(timestampMs) && timestampMs >= 0 ? timestampMs : 0;
  const positionKey = `${String(createdAtMs).padStart(20, '0')}:${crypto.createHash('sha256').update(sourceEventKey).digest('hex').slice(0, 16)}`;
  const admitted = admitDurableText({
    stableKey,
    sessionId,
    turnId,
    kind,
    text: message.content,
    // Admission requires a provenance on the
    // user-role kinds. These records come from a coding session's own message
    // stream, where a `role:'user'` entry IS the human's prompt — Memda never
    // synthesises harness rows here — so `human` is the truth, not a default.
    // Every other kind must carry the empty provenance.
    provenance: kind === 'user_prompt' ? 'human' : '',
    provider,
    model: message.model || null,
    createdAtMs,
    positionKey,
  });
  if (admitted.action !== 'persist_text') return [];
  const metadata = {
    durableKind: admitted.item.kind,
    stableKey: admitted.item.stableKey,
    sessionId: admitted.item.sessionId,
    turnId: admitted.item.turnId,
    provider: admitted.item.provider,
    positionKey: admitted.item.positionKey,
  };
  const memory = memoryRecord({
    source,
    itemId: admitted.item.stableKey,
    memoryType: admitted.item.kind,
    role: message.role,
    contentRaw: admitted.item.text,
    transforms: ['newline_normalize', 'whitespace_trim'],
    timestamp: message.timestamp,
    metadata,
  });
  memory.durableItem = admitted.item;
  memory.sourceVersion = version;
  return [memory];
}

function buildExchangeRecords(source, messages) {
  void source;
  void messages;
  return [];
}

module.exports = {
  DEFAULT_TEXT_TRANSFORMS,
  buildExchangeRecords,
  memoryRecord,
  messageToRecords,
  sourceItem,
};

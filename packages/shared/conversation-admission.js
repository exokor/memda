'use strict';

const crypto = require('node:crypto');

const { PROVENANCE, userRowKind } = require('./conversation-provenance');
// The record-type spellings (current + the carried legacy one) — see packages/shared/transcript-record-type.js.
const { PART_RECORD_TYPES, PROVIDER_VALUES, MEMDA_PROVIDER } = require('./transcript-record-type');

const ADMISSION_SCHEMA_VERSION = 1;
const MAX_PROGRESS_SUMMARY_BYTES = 8 * 1024;
const MAX_REASONING_BYTES = 8 * 1024;
const MAX_DURABLE_TEXT_BYTES = 1024 * 1024;

const DURABLE_KINDS = Object.freeze(new Set([
  'user_prompt',
  'context_note',
  'assistant_final',
  'assistant_progress',
  'assistant_reasoning',
  'reasoning_hidden',
  'assistant_progress_summary',
  'assistant_context_summary',
]));

// The two kinds that carry a user-role provenance. Every other kind must carry
// the empty provenance — provenance answers "who authored this user row", and
// inventing one for an assistant row would let a renderer key off it.
const PROVENANCE_KINDS = Object.freeze(new Set(['user_prompt', 'context_note']));

// Kinds that once existed and must never be admitted again. `activity_summary`
// ("N tool calls: Read ×2") was purged by migration v27 — tool calls have no
// value in the conversation store.
const RETIRED_KINDS = Object.freeze(new Set(['activity_summary']));
const PROVENANCE_VALUES = Object.freeze(new Set(PROVENANCE));

// Reasoning is the one kind whose durable truth can be "the model produced
// reasoning we are not allowed to show" — an empty text IS the record.
const EMPTY_TEXT_KIND = 'reasoning_hidden';

const REASONING_TYPES = Object.freeze(new Set([
  'reasoning',
  'thinking',
  'reasoning_summary',
  'redacted_thinking',
]));

const DURABLE_ITEM_KEYS = Object.freeze(new Set([
  'stableKey',
  'sessionId',
  'turnId',
  'kind',
  'text',
  'provenance',
  'provider',
  'model',
  'createdAtMs',
  'positionKey',
]));

const PROVIDER_ALIASES = Object.freeze({
  anthropic: 'claude',
  claude: 'claude',
  'claude-desktop': 'claude',
  // The `dsh` provider writes its transcript as Claude-shaped rows.
  dsh: 'claude',
  openai: 'openai',
  codex: 'openai',
  gemini: 'gemini',
  google: 'gemini',
  opencode: 'opencode',
  cursor: 'cursor',
  aider: 'aider',
  // Both provider spellings (this build's, and the carried legacy one a migrated transcript keeps)
  // normalize to this build's own value, so the `provider === ...` gates below see one spelling.
  ...Object.fromEntries(PROVIDER_VALUES.map((value) => [value, MEMDA_PROVIDER])),
  'memda': MEMDA_PROVIDER,
  host: 'host',
});

// Reasoning types are deliberately ABSENT: reasoning is durable conversation text
// (assistant_reasoning) or an explicit "hidden by the model" marker
// (reasoning_hidden), never a training-only disposition. Tool types stay
// training_only — a tool call is never a conversation row in any form (the
// activity_summary line was retired
// and purged by migration v27; RETIRED_KINDS keeps it out for good).
const TRAINING_ONLY_TYPES = Object.freeze(new Set([
  'tool_use',
  'tool_result',
  'server_tool_use',
  'function_call',
  'function_call_output',
  'functioncall',
  'functionresponse',
  'mcp_call',
  'mcp_call_output',
  'computer_call',
  'computer_call_output',
  'command_execution',
  'file_change',
  'tool',
  'step-start',
  'step-finish',
  'patch',
  'command',
  ...PART_RECORD_TYPES,
  'tool_call',
  'runtime_event',
  'provider_replay_state',
]));

function isDurableKind(kind) {
  return typeof kind === 'string' && DURABLE_KINDS.has(kind);
}

function _wellFormed(value) {
  if (typeof value.toWellFormed === 'function') return value.toWellFormed();
  return value.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
}

function canonicalizeText(text) {
  return _wellFormed(String(text ?? ''))
    .replace(/\r\n?/g, '\n')
    .replace(/\u0000/g, '\uFFFD');
}

function contentHash(kind, text) {
  if (!isDurableKind(kind)) throw new TypeError(`Unsupported durable kind: ${kind}`);
  const canonicalText = canonicalizeText(text);
  return crypto.createHash('sha256')
    .update(String(ADMISSION_SCHEMA_VERSION))
    .update('\0')
    .update(kind)
    .update('\0')
    .update(canonicalText)
    .digest('hex');
}

function stableKeyFor(candidate = {}) {
  const provider = normalizeProvider(candidate.provider);
  const sessionId = String(candidate.sessionId || '');
  const turnId = String(candidate.turnId || '');
  const sourceEventKey = String(candidate.sourceEventKey || candidate.stableKey || '');
  const kind = String(candidate.kind || '');
  if (!provider || !sessionId || !turnId || !sourceEventKey || !isDurableKind(kind)) return '';
  return crypto.createHash('sha256')
    .update(String(ADMISSION_SCHEMA_VERSION))
    .update('\0')
    .update(provider)
    .update('\0')
    .update(sessionId)
    .update('\0')
    .update(turnId)
    .update('\0')
    .update(sourceEventKey)
    .update('\0')
    .update(kind)
    .digest('hex');
}

function normalizeProvider(provider) {
  return PROVIDER_ALIASES[String(provider || '').trim().toLowerCase()] || '';
}

function _disposition(action, reason) {
  return { action, reason };
}

function admitDurableText(candidate) {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return _disposition('drop', 'invalid_candidate');
  }
  const keys = Object.keys(candidate);
  if (keys.some((key) => !DURABLE_ITEM_KEYS.has(key))) {
    return _disposition('drop', 'unknown_durable_field');
  }
  if (!isDurableKind(candidate.kind)) return _disposition('drop', 'unsupported_durable_kind');
  const provider = normalizeProvider(candidate.provider);
  if (!provider) return _disposition('drop', 'unknown_provider');

  const stableKey = String(candidate.stableKey || '').trim();
  const sessionId = String(candidate.sessionId || '').trim();
  const turnId = String(candidate.turnId || '').trim();
  const positionKey = String(candidate.positionKey || '').trim();
  const createdAtMs = Number(candidate.createdAtMs);
  const text = canonicalizeText(candidate.text);
  if (!stableKey || !sessionId || !turnId || !positionKey || !Number.isSafeInteger(createdAtMs) || createdAtMs < 0) {
    return _disposition('drop', 'invalid_durable_identity');
  }

  const provenance = candidate.provenance == null ? '' : String(candidate.provenance);
  if (PROVENANCE_KINDS.has(candidate.kind)) {
    if (!PROVENANCE_VALUES.has(provenance)) return _disposition('drop', 'invalid_provenance');
    if (candidate.kind === 'user_prompt' && provenance !== 'human') {
      return _disposition('drop', 'invalid_provenance');
    }
    if (candidate.kind === 'context_note' && provenance === 'human') {
      return _disposition('drop', 'invalid_provenance');
    }
  } else if (provenance !== '') {
    return _disposition('drop', 'invalid_provenance');
  }

  if (!text.trim() && candidate.kind !== EMPTY_TEXT_KIND) return _disposition('drop', 'empty_text');

  const textBytes = Buffer.byteLength(text, 'utf8');
  const maxBytes = _maxBytesForKind(candidate.kind);
  if (textBytes > maxBytes) return _disposition('drop', 'text_too_large');

  const model = candidate.model == null ? null : String(candidate.model).trim() || null;
  return {
    action: 'persist_text',
    item: {
      stableKey,
      sessionId,
      turnId,
      kind: candidate.kind,
      text,
      provenance,
      provider,
      model,
      createdAtMs,
      positionKey,
    },
  };
}

function _maxBytesForKind(kind) {
  if (kind === 'assistant_progress_summary') return MAX_PROGRESS_SUMMARY_BYTES;
  if (kind === 'assistant_reasoning') return MAX_REASONING_BYTES;
  return MAX_DURABLE_TEXT_BYTES;
}

function _candidate(input, kind, text) {
  const sourceKey = String(input.stableKey || input.part?.id || input.part?.itemId || input.part?.eventId || '');
  const candidate = {
    stableKey: sourceKey || stableKeyFor({
      provider: input.provider,
      sessionId: input.sessionId,
      turnId: input.turnId,
      sourceEventKey: `${input.positionKey || ''}:${kind}`,
      kind,
    }),
    sessionId: String(input.sessionId || ''),
    turnId: String(input.turnId || ''),
    kind,
    text,
    provenance: PROVENANCE_KINDS.has(kind) ? String(input.provenance || '') : '',
    provider: normalizeProvider(input.provider),
    model: input.model == null ? null : String(input.model),
    createdAtMs: Number(input.createdAtMs),
    positionKey: String(input.positionKey || ''),
  };
  return admitDurableText(candidate);
}

// A user-role part's kind is decided by the provenance the PARSER
// already stamped (packages/shared/conversation-provenance.js is the only classifier).
// A part that reaches admission without one is a parser bug, not a prompt —
// fail closed rather than guess "human".
function _userCandidate(input, text) {
  const provenance = String(input.provenance || '');
  if (!PROVENANCE_VALUES.has(provenance)) return _disposition('drop', 'missing_provenance');
  return _candidate(input, userRowKind(provenance), text);
}

function classifyNativePart(input = {}) {
  const provider = normalizeProvider(input.provider);
  if (!provider) return _disposition('drop', 'unknown_provider');
  const part = input.part;
  if (!part || typeof part !== 'object' || Array.isArray(part)) return _disposition('drop', 'invalid_native_part');
  const type = String(part.type || '').trim();
  const normalizedType = type.toLowerCase();
  const role = String(input.role || '').trim().toLowerCase();

  if (TRAINING_ONLY_TYPES.has(normalizedType)) return _disposition('training_only', `native_${normalizedType}`);

  // Reasoning is durable. Checked BEFORE the role/provider switch so a
  // reasoning part is typed the same way for every provider. A part whose text
  // is empty, whose type is redacted_thinking, or that is explicitly flagged
  // encrypted records that reasoning HAPPENED and is unreadable — the honest
  // row is an empty reasoning_hidden, never a silent drop.
  if (REASONING_TYPES.has(normalizedType) && ['assistant', 'model'].includes(role)) {
    const reasoningText = canonicalizeText(part.text);
    if (normalizedType === 'redacted_thinking' || part.encrypted === true || !reasoningText.trim()) {
      return _candidate(input, 'reasoning_hidden', '');
    }
    return _candidate(input, 'assistant_reasoning', part.text);
  }

  // Retired kind: tool activity is not conversation text for any role.
  if (RETIRED_KINDS.has(normalizedType)) return _disposition('drop', 'retired_kind');

  if (part.thought === true || part.thinking === true || part.signature != null || part.thoughtSignature != null) {
    return _disposition('training_only', 'provider_reasoning_or_signature');
  }

  if (input.publicSummaryKind != null) {
    if (!['assistant_progress_summary', 'assistant_context_summary'].includes(input.publicSummaryKind)) {
      return _disposition('drop', 'invalid_public_summary_kind');
    }
    const allowedSummaryType = normalizedType === 'host_public_summary'
      || (provider === 'opencode' && normalizedType === 'compaction');
    if (!allowedSummaryType || !['assistant', 'model'].includes(role)) {
      return _disposition('drop', 'untrusted_public_summary');
    }
    return _candidate(input, input.publicSummaryKind, part.text);
  }

  if (['system', 'developer', 'tool', 'function'].includes(role)) {
    return _disposition('drop', 'non_conversation_role');
  }

  if (provider === 'claude') {
    if (normalizedType !== 'text') return _disposition('drop', 'unknown_claude_part');
    if (['user', 'human'].includes(role)) return _userCandidate(input, part.text);
    if (role === 'assistant') {
      return _candidate(input, input.terminal === true ? 'assistant_final' : 'assistant_progress', part.text);
    }
    return _disposition('ephemeral', 'nonterminal_or_unsupported_claude_text');
  }

  if (provider === 'openai') {
    if (normalizedType === 'input_text' && ['user', 'human'].includes(role)) {
      return _userCandidate(input, part.text);
    }
    if (normalizedType === 'output_text' && role === 'assistant') {
      return _candidate(input, input.terminal === true ? 'assistant_final' : 'assistant_progress', part.text);
    }
    return _disposition('drop', 'unknown_or_nonterminal_openai_part');
  }

  if (provider === 'gemini') {
    if (normalizedType !== 'text') return _disposition('drop', 'unknown_gemini_part');
    if (['user', 'human'].includes(role)) return _userCandidate(input, part.text);
    if (['model', 'assistant'].includes(role) && input.terminal === true) {
      return _candidate(input, 'assistant_final', part.text);
    }
    return _disposition('ephemeral', 'nonterminal_or_unsupported_gemini_text');
  }

  if (provider === 'opencode' || provider === 'cursor' || provider === 'aider') {
    if (normalizedType !== 'text') return _disposition('drop', `unknown_${provider}_part`);
    if (['user', 'human'].includes(role)) return _userCandidate(input, part.text);
    if (role === 'assistant' && input.terminal === true) return _candidate(input, 'assistant_final', part.text);
    return _disposition('ephemeral', `nonterminal_or_unsupported_${provider}_text`);
  }

  if (provider === 'memda') {
    if (normalizedType === 'memda_user' && ['user', 'human'].includes(role)) {
      return _userCandidate(input, part.text);
    }
    if (normalizedType === 'memda_assistant' && role === 'assistant' && input.terminal === true) {
      return _candidate(input, 'assistant_final', part.text);
    }
    return _disposition('drop', 'unknown_or_nonterminal_memda_part');
  }

  return _disposition('drop', 'unknown_provider');
}

module.exports = {
  ADMISSION_SCHEMA_VERSION,
  DURABLE_KINDS,
  DURABLE_ITEM_KEYS,
  PROVENANCE_KINDS,
  RETIRED_KINDS,
  MAX_DURABLE_TEXT_BYTES,
  MAX_PROGRESS_SUMMARY_BYTES,
  MAX_REASONING_BYTES,
  admitDurableText,
  canonicalizeText,
  classifyNativePart,
  contentHash,
  isDurableKind,
  normalizeProvider,
  stableKeyFor,
};

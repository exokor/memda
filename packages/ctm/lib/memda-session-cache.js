'use strict';

const {
  resolveMigrationDisposition,
  MIGRATION_DISPOSITIONS,
} = require('./memda-history-migration-result');

// Bump when the memda-ctm-history projection changes shape — cached rows with a
// lower version are re-imported on next serve (parser-version-stale). v5: orphaned
// permission requests expire when a newer turn proves their runtime is gone;
// durable permission resolutions remain authoritative. Without the bump,
// already-imported sessions keep serving the old rows and the fix never reaches
// them (the forgotten-bump trap — see session-rows-dedup-migration v2).
// v11: carry exact incremental removals through durable storage so canonical
// finals supersede EOF-materialized provisional assistants.
const MEMDA_SESSION_CACHE_PARSER_VERSION = 12; // Bounded retained-checkpoint schema; re-arms v11 stuck imports.

function extractText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .map((block) => {
        if (!block) return '';
        if (typeof block === 'string') return block;
        return block.text || block.content || '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (typeof value === 'object') return value.text || value.content || '';
  return String(value);
}

function messageText(message) {
  if (!message || typeof message !== 'object') return '';
  if (message.content !== undefined) return extractText(message.content);
  if (message.text !== undefined) return extractText(message.text);
  if (message.message?.content !== undefined) return extractText(message.message.content);
  return '';
}

function normalizeMessage(message) {
  const role = String(message?.role || message?.message?.role || '').trim();
  if (role !== 'user' && role !== 'assistant') return null;
  const content = messageText(message).trim();
  if (!content) return null;
  const out = {
    role,
    content,
    timestamp: message.timestamp || message.created_at || message.createdAt || '',
  };
  const model = message.model_id || message.model || message.message?.model || '';
  if (model) {
    out.model = model;
    out.model_id = model;
  }
  const latency = message.latency_ms ?? message.latencyMs;
  if (latency !== undefined && latency !== null) out.latency_ms = latency;
  if (Array.isArray(message.toolCalls)) out.toolCalls = JSON.parse(JSON.stringify(message.toolCalls));
  if (Array.isArray(message.tool_calls)) out.toolCalls = JSON.parse(JSON.stringify(message.tool_calls));
  if (message.metadata && typeof message.metadata === 'object') {
    out.metadata = JSON.parse(JSON.stringify(message.metadata));
  }
  if (message.attachments) {
    try {
      out.attachments = typeof message.attachments === 'string'
        ? JSON.parse(message.attachments)
        : JSON.parse(JSON.stringify(message.attachments));
    } catch {
      out.attachments = message.attachments;
    }
  }
  return out;
}

function normalizedComparableText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function messageTimestampMs(message) {
  const raw = message?.timestamp || message?.created_at || message?.createdAt || '';
  if (!raw) return 0;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function latestMessageForRole(messages, role) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const message = list[i];
    if (!message || message.role !== role) continue;
    const text = normalizedComparableText(message.content || message.text);
    if (!text) continue;
    return { text, timestampMs: messageTimestampMs(message) };
  }
  return null;
}

function hasOnlyConversationRoles(messages) {
  return Array.isArray(messages) && messages.every((message) => {
    const role = String(message?.role || '').trim();
    return role === 'user' || role === 'assistant';
  });
}

function directReadIsNewerThanCache(direct, cached) {
  const directUser = latestMessageForRole(direct, 'user');
  if (!directUser) return false;
  const cachedUser = latestMessageForRole(cached, 'user');
  if (!cachedUser) return true;
  if (directUser.timestampMs > cachedUser.timestampMs) return true;
  if (directUser.timestampMs < cachedUser.timestampMs) return false;
  return directUser.text !== cachedUser.text;
}

function statSize(fileStat) {
  return Number.isFinite(fileStat?.size) ? fileStat.size : 0;
}

function memdaConversationCacheIdsForSource(source) {
  const ids = [];
  const add = (value) => {
    const clean = String(value || '').trim();
    if (clean && !ids.includes(clean)) ids.push(clean);
  };

  // Prefer the active provider transcript identity. CTM-id cache rows are a
  // durable fallback, but they can outlive a Memda restart that moved the
  // active transcript from <ctm>.jsonl to memda-<ctm>.jsonl.
  add(source?.agentSessionId);
  add(source?.chatSessionId);
  add(source?.conversationSessionId);
  add(source?.ctmSessionId);
  add(source?.id);
  return ids;
}

function memdaConversationCacheFreshness(conversation, source, fileStat, options = {}) {
  if (!conversation || typeof conversation !== 'object') {
    return { fresh: false, reason: 'missing-cache', cachedSize: 0, expectedSize: 0 };
  }
  const minParserVersion = Number.isFinite(Number(options.minParserVersion))
    ? Number(options.minParserVersion)
    : MEMDA_SESSION_CACHE_PARSER_VERSION;
  const parserVersion = Number(conversation.import_parser_version || 0) || 0;
  if (minParserVersion > 0 && parserVersion < minParserVersion) {
    return {
      fresh: false,
      reason: 'parser-version-stale',
      parserVersion,
      expectedParserVersion: minParserVersion,
      cachedSize: Number(conversation.file_size || 0) || 0,
      expectedSize: statSize(fileStat),
      sourcePath: source?.jsonlPath || '',
    };
  }
  const expectedSize = statSize(fileStat);
  if (!expectedSize) {
    return {
      fresh: true,
      reason: 'no-active-file-stat',
      cachedSize: Number(conversation.file_size || 0) || 0,
      expectedSize: 0,
    };
  }
  const cachedSize = Number(conversation.file_size || 0) || 0;
  if (cachedSize !== expectedSize) {
    return {
      fresh: false,
      reason: 'active-jsonl-size-mismatch',
      cachedSize,
      expectedSize,
      sourcePath: source?.jsonlPath || '',
    };
  }
  return { fresh: true, reason: 'active-jsonl-size-match', cachedSize, expectedSize };
}

function selectFreshMemdaSessionConversationCache({
  source,
  fileStat,
  getConversation,
  parseMessages,
  minParserVersion,
} = {}) {
  if (!source || typeof getConversation !== 'function' || typeof parseMessages !== 'function') {
    return { messages: null, sourceId: '', stale: [], checkedIds: [] };
  }
  const ids = memdaConversationCacheIdsForSource(source);
  const stale = [];
  for (const id of ids) {
    let conversation = null;
    try {
      conversation = getConversation(id);
    } catch (e) {
      stale.push({ id, reason: 'cache-read-error', error: e.message });
      continue;
    }
    if (!conversation || !conversation.messages) continue;
    const freshness = memdaConversationCacheFreshness(conversation, source, fileStat, { minParserVersion });
    if (!freshness.fresh) {
      stale.push({ id, ...freshness });
      continue;
    }
    let messages = null;
    try {
      messages = parseMessages(conversation);
    } catch (e) {
      stale.push({ id, reason: 'cache-parse-error', error: e.message });
      continue;
    }
    if (!Array.isArray(messages)) {
      stale.push({ id, reason: 'cache-parse-pending' });
      continue;
    }
    if (!hasOnlyConversationRoles(messages)) {
      stale.push({ id, reason: 'invalid-cache-roles' });
      continue;
    }
    if (messages.length > 0) {
      return { messages, sourceId: id, stale, checkedIds: ids };
    }
  }
  return { messages: null, sourceId: '', stale, checkedIds: ids };
}

// Defense-in-depth for the noCache disk-read path in _sendMemdaSessionHistory: a
// fresh disk read can under-deliver (partial flush / concurrent write), and
// sending that short snapshot lets the client collapse a finished thread to
// "only the prompt". If an already-freshness-gated cached snapshot is STRICTLY
// longer, prefer it and signal the short read must not be persisted (no cache
// poisoning). Pure so it can be unit-tested without a socket.
function chooseAuthoritativeMemdaHistory(directHistory, priorCached) {
  const direct = Array.isArray(directHistory) ? directHistory : [];
  const cached = Array.isArray(priorCached) ? priorCached : [];
  if (cached.length > direct.length && !directReadIsNewerThanCache(direct, cached)) {
    return { history: cached, persist: false, regressed: true };
  }
  return { history: direct, persist: direct.length > 0, regressed: false };
}

// Pulled
// out of api-prompts.js's _importMemdaSessionFile to keep that file under its file-size-lint
// ceiling. A byte-complete noop step (the v2 migrator has nothing left to import) never went
// through the madeProgress db.projectSessionMetadata call, so `import_parser_version` never
// advanced to MEMDA_SESSION_CACHE_PARSER_VERSION and `staleParser` in
// api-prompts.js's _conversationImportCandidates never cleared -- the session re-qualified for
// discovery every generation forever, even though there was nothing left to import.
//
// Decides applicability itself (result.action === 'noop' and the migration is byte-complete) so
// the api-prompts.js call site is a single unconditional call, not an inline condition. Returns
// the db.projectSessionMetadata payload the caller should write to record ONLY what a noop step
// actually verified (the parser version and observed byte size), reusing the madeProgress call's
// shape with `existing` fallbacks for everything else so a steady-state noop never blanks
// title/first_message/counts. Returns null when not applicable, or once the stored row already
// agrees (the steady-state case — write nothing).
function noopMetadataUpdatePayload({ sessionId, existing, result, fileStat, parsed }) {
  if (String(result?.action || '') !== 'noop') return null;
  if (resolveMigrationDisposition(result) !== MIGRATION_DISPOSITIONS.complete) return null;
  const observedSize = Math.max(0, Number(result?.byteOffset || 0));
  const storedVersion = Number(existing?.import_parser_version || 0);
  const storedSize = Number(existing?.file_size || 0);
  if (storedVersion === MEMDA_SESSION_CACHE_PARSER_VERSION && storedSize === observedSize) return null;
  return {
    session_id: sessionId,
    project_path: existing?.project_path || '',
    title: existing?.title || '',
    first_message: existing?.first_message || '',
    last_user_content: existing?.last_user_content || '',
    first_assistant_text: existing?.first_assistant_text || '',
    user_msg_count: Math.max(0, Number(existing?.user_msg_count || 0)),
    file_size: observedSize,
    modified_at: fileStat?.mtime instanceof Date ? fileStat.mtime.toISOString() : '',
    model_provider: existing?.model_provider || '',
    model_id: existing?.model_id || '',
    import_parser_version: MEMDA_SESSION_CACHE_PARSER_VERSION,
    hostname: existing?.hostname || parsed?.hostname,
  };
}

module.exports = {
  selectFreshMemdaSessionConversationCache,
  MEMDA_SESSION_CACHE_PARSER_VERSION,
  memdaConversationCacheFreshness,
  memdaConversationCacheIdsForSource,
  normalizeMessage,
  chooseAuthoritativeMemdaHistory,
  noopMetadataUpdatePayload,
};

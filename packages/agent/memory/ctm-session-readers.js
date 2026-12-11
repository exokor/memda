'use strict';

const crypto = require('node:crypto');

// Session resolution and message normalization/dedupe readers for the CTM session
// store, extracted verbatim from ctm-session-context.js (file-size cap split). The two
// shared db primitives it calls (hasTable, compactObject) are injected by the caller,
// so this module owns no connection ladder and no second handle.
function createCtmSessionReaders({ hasTable, compactObject, candidateIds }) {
function resolveConversationOwner(db, conversationId) {
  const id = String(conversationId || '');
  const empty = { ctm_session_id: id, agent_session_id: '', provider: '', project_path: '', cwd: '', title: '' };
  if (!id) return empty;

  let agent = null;
  if (hasTable(db, 'agent_sessions')) {
    try {
      agent = db.prepare('SELECT * FROM agent_sessions WHERE agent_session_id = ?').get(id) || null;
    } catch { /* expected: agent_sessions lives in CTM's DB, whose schema this module does not own — a renamed/absent agent_session_id column throws SQLITE_ERROR past the hasTable() guard. `agent` stays null and the owner record below falls back to the ctm_sessions row (or the bare id), which is the same result as "no agent row matched" */ }
  }
  const ctmId = agent?.ctm_session_id || id;
  let ctm = null;
  if (hasTable(db, 'ctm_sessions')) {
    try {
      ctm = db.prepare('SELECT * FROM ctm_sessions WHERE id = ?').get(ctmId) || null;
    } catch { /* expected: ctm_sessions is CTM-owned schema this module only reads; a dropped/renamed column throws SQLITE_ERROR past the hasTable() guard. `ctm` stays null and the owner record falls back to the agent row's fields, the same as "no ctm row matched" */ }
  }
  if (!agent && hasTable(db, 'agent_sessions')) {
    try {
      agent = db.prepare('SELECT * FROM agent_sessions WHERE ctm_session_id = ? ORDER BY modified_at DESC, created_at DESC LIMIT 1').get(ctmId) || null;
    } catch { /* expected: this is the secondary lookup by ctm_session_id and it ORDER BYs modified_at/created_at — columns CTM owns and has renamed before, so SQLITE_ERROR is reachable past hasTable(). `agent` stays null and the returned owner carries only the ctm_sessions fields */ }
  }
  return {
    ctm_session_id: ctm?.id || agent?.ctm_session_id || ctmId,
    agent_session_id: agent?.agent_session_id || (agent?.ctm_session_id ? id : ''),
    provider: ctm?.provider || agent?.provider || '',
    project_path: ctm?.project_path || agent?.project_path || '',
    cwd: ctm?.cwd || ctm?.project_path || agent?.project_path || '',
    title: ctm?.title || agent?.first_message || '',
    first_message: agent?.first_message || '',
    git_branch: agent?.git_branch || '',
    model: agent?.model || '',
    modified_at: agent?.modified_at || '',
    updated_at: ctm?.updated_at || '',
  };
}

function resolveSessionBundle(db, rawId) {
  const candidates = candidateIds(rawId);
  for (const candidate of candidates) {
    const bundle = resolveSessionBundleExact(db, candidate, rawId);
    if (bundle) return bundle;
  }
  return null;
}

function resolveSessionBundleExact(db, id, requestedId = id) {
  const requested = String(requestedId || id || '').trim();
  const cleanId = String(id || '').trim();
  if (!cleanId) return null;

  let ctm = null;
  let agent = null;
  if (hasTable(db, 'ctm_sessions')) {
    try { ctm = db.prepare('SELECT * FROM ctm_sessions WHERE id = ?').get(cleanId) || null; } catch { /* expected: ctm_sessions is CTM-owned schema; a dropped/renamed column throws SQLITE_ERROR past the hasTable() guard. `ctm` stays null, and the bundle resolver treats that identically to "this id is not a ctm session" — it still tries the agent_sessions and conversation lookups below, and returns null only if all three miss */ }
  }
  if (hasTable(db, 'agent_sessions')) {
    try { agent = db.prepare('SELECT * FROM agent_sessions WHERE agent_session_id = ?').get(cleanId) || null; } catch { /* expected: agent_sessions is CTM-owned schema; SQLITE_ERROR is reachable past hasTable() on column drift. `agent` stays null and resolution continues via ctmId/conversation ids below, the same as "no agent row matched" */ }
  }

  const ctmId = ctm?.id || agent?.ctm_session_id || cleanId;
  if (!ctm && hasTable(db, 'ctm_sessions')) {
    try { ctm = db.prepare('SELECT * FROM ctm_sessions WHERE id = ?').get(ctmId) || null; } catch { /* expected: second attempt at ctm_sessions, now keyed by the agent row's ctm_session_id; same CTM-owned schema drift throws SQLITE_ERROR past hasTable(). `ctm` stays null and the bundle is built from the agent rows alone */ }
  }

  let agents = [];
  if (hasTable(db, 'agent_sessions')) {
    try {
      agents = db.prepare('SELECT * FROM agent_sessions WHERE ctm_session_id = ? ORDER BY modified_at DESC, created_at DESC').all(ctmId);
    } catch { /* expected: ORDER BY over CTM-owned modified_at/created_at columns throws SQLITE_ERROR on schema drift past hasTable(). `agents` stays the empty array declared above; the single `agent` row found by exact id is unshifted onto it below, so the bundle degrades to that one session instead of the full sibling list */ }
  }
  if (agent && !agents.some((row) => row.agent_session_id === agent.agent_session_id)) agents.unshift(agent);

  const conversationIds = new Set();
  for (const idCandidate of [cleanId, ctmId, ...agents.map((row) => row.agent_session_id)]) {
    if (idCandidate && hasConversation(db, idCandidate)) conversationIds.add(idCandidate);
  }

  if (!ctm && !agent && conversationIds.size === 0) return null;
  return {
    requested_id: requested,
    ctm_session_id: ctmId,
    agent_session_ids: agents.map((row) => row.agent_session_id).filter(Boolean),
    conversation_ids: [...conversationIds],
    provider: ctm?.provider || agent?.provider || '',
    project_path: ctm?.project_path || agent?.project_path || '',
    cwd: ctm?.cwd || ctm?.project_path || agent?.project_path || '',
    title: ctm?.title || agent?.first_message || '',
    starred: Boolean(ctm?.starred),
    user_renamed: Boolean(ctm?.user_renamed),
    created_at: ctm?.created_at || agent?.created_at || '',
    updated_at: ctm?.updated_at || agent?.updated_at || agent?.modified_at || '',
    agents,
  };
}

function hasConversation(db, sessionId) {
  if (!hasTable(db, 'conversation_text_items_v2')) return false;
  try {
    return Boolean(db.prepare('SELECT 1 FROM conversation_text_items_v2 WHERE session_id = ? LIMIT 1').get(sessionId));
  } catch {
    return false;
  }
}

function getConversationRows(db, bundle) {
  const rows = [];
  const base = {
    _conversation_id: bundle.ctm_session_id,
    ctm_session_id: bundle.ctm_session_id,
    project_path: bundle.project_path || bundle.cwd || '',
    title: bundle.title || '',
    session_created_at: bundle.created_at || '',
    imported_at: bundle.updated_at || '',
    model_provider: bundle.provider || '',
    model_id: bundle.agents?.find((a) => a.model)?.model || '',
    git_branch: bundle.agents?.find((a) => a.git_branch)?.git_branch || '',
  };
  if (bundle.ctm_session_id) rows.push(base);
  for (const agent of bundle.agents || []) {
    if (!agent?.agent_session_id || agent.agent_session_id === bundle.ctm_session_id) continue;
    rows.push({
      ...base,
      _conversation_id: agent.agent_session_id,
      ctm_session_id: bundle.ctm_session_id,
      agent_session_id: agent.agent_session_id,
      project_path: agent.project_path || base.project_path,
      title: bundle.title || agent.title || agent.first_message || '',
      imported_at: agent.modified_at || agent.updated_at || base.imported_at,
      model_provider: agent.model_provider || agent.provider || base.model_provider,
      model_id: agent.model || base.model_id,
      git_branch: agent.git_branch || base.git_branch,
      user_msg_count: agent.user_msg_count || 0,
    });
  }
  return rows;
}

function normalizeMessage(raw, { row, bundle, index }) {
  const role = normalizeRole(raw);
  const content = messageText(raw);
  const conversationId = row?._conversation_id || row?.ctm_session_id || row?.session_id || bundle.ctm_session_id;
  return {
    source: 'ctm-db',
    source_table: 'conversation_text_items_v2',
    session_id: bundle.ctm_session_id,
    ctm_session_id: bundle.ctm_session_id,
    agent_session_id: conversationId !== bundle.ctm_session_id ? conversationId : '',
    conversation_id: conversationId,
    message_index: Number.isInteger(raw?.message_index) ? raw.message_index : index,
    role,
    timestamp: raw?.timestamp || raw?.created_at || row?.session_created_at || row?.imported_at || '',
    content,
    content_hash: contentFingerprint(`${role}\n${content}`),
    metadata: compactObject({
      provider: bundle.provider || row?.model_provider || '',
      model: row?.model_id || '',
      title: bundle.title || row?.title || '',
      cwd: bundle.cwd || row?.project_path || '',
      branch: row?.git_branch || '',
    }),
  };
}

function normalizeRole(raw) {
  const role = raw?.role || raw?.speaker || raw?.type || '';
  if (role === 'human') return 'user';
  if (role === 'ai') return 'assistant';
  if (role === 'tool_result') return 'tool';
  return String(role || 'unknown').toLowerCase();
}

function messageText(raw) {
  if (!raw) return '';
  if (typeof raw.content === 'string') return raw.content.trim();
  if (Array.isArray(raw.content)) {
    return raw.content.map((part) => {
      if (!part) return '';
      if (typeof part === 'string') return part;
      if (typeof part.text === 'string') return part.text;
      if (typeof part.content === 'string') return part.content;
      if (typeof part.input === 'object') return JSON.stringify(part.input);
      return '';
    }).filter(Boolean).join('\n').trim();
  }
  if (typeof raw.text === 'string') return raw.text.trim();
  if (typeof raw.message === 'string') return raw.message.trim();
  if (raw.message && typeof raw.message.content === 'string') return raw.message.content.trim();
  return '';
}

function formatSessionSummary(bundle, conversations, messages, replicaOriginOf) {
  const firstConversation = conversations[0] || {};
  return {
    session_id: bundle.ctm_session_id,
    ctm_session_id: bundle.ctm_session_id,
    agent_session_ids: bundle.agent_session_ids || [],
    conversation_ids: conversations.map((row) => row._conversation_id || row.ctm_session_id || row.session_id).filter(Boolean),
    provider: bundle.provider || firstConversation.model_provider || '',
    cwd: bundle.cwd || firstConversation.project_path || '',
    branch: firstConversation.git_branch || bundle.agents?.find((a) => a.git_branch)?.git_branch || '',
    title: bundle.title || firstConversation.title || firstConversation.first_message || '',
    created_at: bundle.created_at || firstConversation.session_created_at || '',
    updated_at: bundle.updated_at || firstConversation.imported_at || '',
    message_count: messages.length,
    user_msg_count: firstConversation.user_msg_count || messages.filter((msg) => msg.role === 'user').length,
    assistant_msg_count: firstConversation.assistant_msg_count || messages.filter((msg) => msg.role === 'assistant').length,
    replica_origin: replicaOriginOf ? replicaOriginOf([bundle.ctm_session_id, ...(bundle.agent_session_ids || [])]) : '',
  };
}

function orderMessages(messages) {
  return [...messages].sort((a, b) => {
    const t = compareTimestamp(a.timestamp, b.timestamp);
    if (t !== 0) return t;
    return (a.message_index || 0) - (b.message_index || 0);
  });
}

function compareTimestamp(a, b) {
  const at = Date.parse(a || '');
  const bt = Date.parse(b || '');
  if (Number.isFinite(at) && Number.isFinite(bt) && at !== bt) return at - bt;
  if (Number.isFinite(at) && !Number.isFinite(bt)) return -1;
  if (!Number.isFinite(at) && Number.isFinite(bt)) return 1;
  return 0;
}

function dedupeMessages(messages) {
  return dedupeItems(messages, {
    contentFields: ['content'],
    keyPrefix: (item) => item.role || '',
    minContentLength: 12,
  });
}

function dedupeItems(items, {
  limit = 0,
  contentFields = ['content'],
  keyPrefix = () => '',
  minContentLength = 0,
} = {}) {
  const seen = new Map();
  for (const item of items || []) {
    const content = contentFields.map((field) => item?.[field]).find((value) => typeof value === 'string' && value.trim()) || '';
    const normalized = normalizeContent(content);
    const prefix = typeof keyPrefix === 'function' ? keyPrefix(item) : String(keyPrefix || '');
    const key = normalized.length >= minContentLength
      ? `${prefix}:${contentFingerprint(normalized)}`
      : `${prefix}:${item.session_id || ''}:${item.conversation_id || ''}:${item.message_index ?? item.id ?? normalized}`;

    if (!seen.has(key)) {
      seen.set(key, { ...item });
      continue;
    }
    const existing = seen.get(key);
    seen.set(key, mergeDuplicateItem(existing, item));
  }
  const deduped = [...seen.values()].sort((a, b) => (a.rank || 0) - (b.rank || 0));
  return limit ? deduped.slice(0, limit) : deduped;
}

function mergeDuplicateItem(existing, next) {
  const merged = { ...existing };
  const provenance = [
    ...(Array.isArray(existing.provenance) ? existing.provenance : [provenanceOf(existing)]),
    provenanceOf(next),
  ].filter(Boolean);
  merged.provenance = dedupeProvenance(provenance);
  if (!merged.agent_session_id && next.agent_session_id) merged.agent_session_id = next.agent_session_id;
  if (!merged.ctm_session_id && next.ctm_session_id) merged.ctm_session_id = next.ctm_session_id;
  if (!merged.conversation_id && next.conversation_id) merged.conversation_id = next.conversation_id;
  if (!merged.timestamp && next.timestamp) merged.timestamp = next.timestamp;
  if ((String(next.snippet || '').length > String(merged.snippet || '').length) && String(next.snippet || '').length <= 1200) {
    merged.snippet = next.snippet;
  }
  return merged;
}

function provenanceOf(item) {
  if (!item) return null;
  return compactObject({
    source: item.source,
    source_table: item.source_table,
    session_id: item.session_id,
    ctm_session_id: item.ctm_session_id,
    agent_session_id: item.agent_session_id,
    conversation_id: item.conversation_id,
    message_index: item.message_index,
    id: item.id,
  });
}

function dedupeProvenance(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = JSON.stringify(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function normalizeContent(value) {
  return String(value || '')
    .replace(/\r\n/g, '\n')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function contentFingerprint(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex').slice(0, 16);
}

  return {
    resolveConversationOwner,
    resolveSessionBundle,
    resolveSessionBundleExact,
    hasConversation,
    getConversationRows,
    normalizeMessage,
    normalizeRole,
    messageText,
    formatSessionSummary,
    orderMessages,
    compareTimestamp,
    dedupeMessages,
    dedupeItems,
    mergeDuplicateItem,
    provenanceOf,
    dedupeProvenance,
    normalizeContent,
    contentFingerprint,
  };
}

module.exports = createCtmSessionReaders;

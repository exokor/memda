'use strict';

// iMessage read-only MCP tools. These handlers read the brain ONLY --
// `brain.searchMemories`, `brain.getDb().prepare(...)` read-only SELECTs. They must never open the raw
// Messages database module or its native SQLite binding directly (asserted
// both by behavior, stubbing that reader module to throw, and by scanning
// this file's own source text for either module name -- so neither may appear
// literally anywhere in this file, not even in a comment).

const SOURCE = 'imessage';
const MESSAGE_TYPES = ['message_sent', 'message_received'];

// Single call site for the default brain import (each handler's opts.brain
// injection point is a call to this, not a separate require() literal) so
// there's exactly one packages/agent/lib -> packages/agent/brain.js dependency-lint edge here,
// matching the same lazy-require convention lib/slack-web.js and
// lib/scheduler-worker-jobs.js already carry.
function defaultBrain() {
  return require('../brain');
}

function imessageReadError(code, detail) {
  return { error: { code, detail } };
}

function clampLimit(n, def, max) {
  const v = Number(n);
  return Number.isFinite(v) && v > 0 ? Math.min(Math.floor(v), max) : def;
}

function safeParseJson(value) {
  if (value == null) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    // HANDLE: a stored metadata/participants column is expected to always be valid
    // JSON written by adapters/imessage.js, but a malformed row must never break a
    // read tool -- degrade to an empty object/array rather than throwing.
    return {};
  }
}

function safeParseParticipants(value) {
  const parsed = safeParseJson(value);
  return Array.isArray(parsed) ? parsed : [];
}

function toMessage(row) {
  const meta = safeParseJson(row.metadata);
  const participants = Array.isArray(meta.participants) ? meta.participants : safeParseParticipants(row.participants);
  const firstParticipant = participants.find((p) => p && p !== 'me') || null;
  return {
    guid: row.source_id,
    chat: row.source_channel,
    chat_guid: meta.chat_guid || null,
    sender: row.direction === 'outbound' ? 'me' : (meta.handle || firstParticipant || 'unknown'),
    is_from_me: row.direction === 'outbound',
    service: meta.service || null,
    timestamp: row.timestamp,
    text: row.content,
    reply_to_guid: meta.reply_to_guid || null,
    edited: !!meta.edited,
  };
}

function ingestedCount(brain) {
  return brain.getDb().prepare('SELECT COUNT(*) AS c FROM memories WHERE source = ? AND archived_at IS NULL').get(SOURCE).c;
}

function notIngested(brain) {
  if (ingestedCount(brain) > 0) return null;
  return imessageReadError(
    'not_ingested',
    'No iMessage history has been ingested yet. Check memda_live_capabilities → capabilities.imessage (Full Disk Access / adapter enabled).',
  );
}

function resolveChat(brain, chat) {
  if (!chat) return null;
  const db = brain.getDb();
  const exact = db.prepare(
    `SELECT DISTINCT source_channel AS label, json_extract(metadata, '$.chat_guid') AS chat_guid
     FROM memories
     WHERE source = ? AND archived_at IS NULL
       AND (source_channel = ? OR json_extract(metadata, '$.chat_guid') = ? OR json_extract(metadata, '$.chat_identifier') = ?)`
  ).all(SOURCE, chat, chat, chat);
  if (exact.length === 1) return { label: exact[0].label, chat_guid: exact[0].chat_guid || null };
  if (exact.length > 1) {
    return { ambiguous: exact.slice(0, 5).map((r) => r.label) };
  }

  const like = db.prepare(
    `SELECT DISTINCT source_channel AS label, json_extract(metadata, '$.chat_guid') AS chat_guid
     FROM memories
     WHERE source = ? AND archived_at IS NULL AND source_channel LIKE ? ESCAPE '\\' COLLATE NOCASE`
  ).all(SOURCE, `%${String(chat).replace(/[%_\\]/g, '\\$&')}%`);
  if (like.length === 1) return { label: like[0].label, chat_guid: like[0].chat_guid || null };
  if (like.length > 1) {
    return { ambiguous: like.slice(0, 5).map((r) => r.label) };
  }
  return null;
}

async function searchIMessages({ query, chat, participant, since, until, limit } = {}, opts = {}) {
  const brain = opts.brain || defaultBrain();
  if (!query || !String(query).trim()) {
    return imessageReadError('bad_argument', 'search requires a non-empty query.');
  }
  const notIngestedError = notIngested(brain);
  if (notIngestedError) return notIngestedError;

  const lim = clampLimit(limit, 20, 100);
  let resolvedLabel = null;
  if (chat) {
    const resolved = resolveChat(brain, chat);
    if (!resolved) return imessageReadError('bad_argument', `No iMessage chat matches "${chat}".`);
    if (resolved.ambiguous) {
      return imessageReadError('bad_argument', `Chat "${chat}" is ambiguous; matches: ${resolved.ambiguous.join(', ')}.`);
    }
    resolvedLabel = resolved.label;
  }

  let rows;
  try {
    rows = brain.searchMemories({ query, limit: Math.min(lim * 3, 200), source: SOURCE, since, until });
  } catch (err) {
    // HANDLE: any brain DB failure (corrupt FTS index, locked file, schema drift) is
    // surfaced to the caller as a normal tool error, never thrown from the handler.
    return imessageReadError('not_available', `iMessage search failed: ${err.message}`);
  }

  const filtered = rows
    .filter((row) => row.memory_type !== 'exchange')
    .filter((row) => !resolvedLabel || row.source_channel === resolvedLabel)
    .filter((row) => {
      if (!participant) return true;
      const meta = safeParseJson(row.metadata);
      if (meta.handle === participant) return true;
      if (Array.isArray(meta.participants) && meta.participants.includes(participant)) return true;
      const participants = safeParseParticipants(row.participants);
      return participants.includes(participant);
    })
    .sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)))
    .slice(0, lim);

  return { query, messages: filtered.map(toMessage) };
}

function encodeCursor(row) {
  return Buffer.from(JSON.stringify({ t: row.timestamp, id: row.source_id }), 'utf8').toString('base64url');
}

function decodeCursor(cursor) {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (parsed && typeof parsed.t === 'string' && typeof parsed.id === 'string') return parsed;
  } catch {
    // HANDLE: an invalid/tampered cursor must produce a bad_argument error, not a throw
    // -- the caller below returns imessageReadError when decodeCursor yields null.
    return null;
  }
  return null;
}

async function readIMessageChat({ chat, since, until, limit, cursor } = {}, opts = {}) {
  const brain = opts.brain || defaultBrain();
  if (!chat) return imessageReadError('bad_argument', 'read_chat requires a chat.');
  const notIngestedError = notIngested(brain);
  if (notIngestedError) return notIngestedError;

  const resolved = resolveChat(brain, chat);
  if (!resolved) return imessageReadError('bad_argument', `No iMessage chat matches "${chat}".`);
  if (resolved.ambiguous) {
    return imessageReadError('bad_argument', `Chat "${chat}" is ambiguous; matches: ${resolved.ambiguous.join(', ')}.`);
  }

  let cursorValue = null;
  if (cursor) {
    cursorValue = decodeCursor(cursor);
    if (!cursorValue) return imessageReadError('bad_argument', 'Invalid cursor.');
  }

  const lim = clampLimit(limit, 50, 200);
  const conditions = ['source = ?', 'archived_at IS NULL', 'source_channel = ?', `memory_type IN (${MESSAGE_TYPES.map(() => '?').join(',')})`];
  const params = [SOURCE, resolved.label, ...MESSAGE_TYPES];
  if (since) { conditions.push('timestamp >= ?'); params.push(since); }
  if (until) { conditions.push('timestamp <= ?'); params.push(until); }
  if (cursorValue) {
    conditions.push('(timestamp > ? OR (timestamp = ? AND source_id > ?))');
    params.push(cursorValue.t, cursorValue.t, cursorValue.id);
  }
  params.push(lim + 1);

  let rows;
  try {
    rows = brain.getDb().prepare(
      `SELECT * FROM memories WHERE ${conditions.join(' AND ')} ORDER BY timestamp ASC, source_id ASC LIMIT ?`
    ).all(...params);
  } catch (err) {
    // HANDLE: same rationale as searchIMessages above -- DB errors become tool errors.
    return imessageReadError('not_available', `iMessage read_chat failed: ${err.message}`);
  }

  const nextCursor = rows.length > lim ? encodeCursor(rows[lim - 1]) : null;
  return { chat: resolved.label, messages: rows.slice(0, lim).map(toMessage), next_cursor: nextCursor };
}

async function listIMessageChats({ query, limit } = {}, opts = {}) {
  const brain = opts.brain || defaultBrain();
  const notIngestedError = notIngested(brain);
  if (notIngestedError) return notIngestedError;

  const lim = clampLimit(limit, 50, 200);
  const conditions = ['source = ?', 'archived_at IS NULL', `memory_type IN (${MESSAGE_TYPES.map(() => '?').join(',')})`];
  const params = [SOURCE, ...MESSAGE_TYPES];
  if (query) {
    conditions.push("source_channel LIKE ? ESCAPE '\\' COLLATE NOCASE");
    params.push(`%${String(query).replace(/[%_\\]/g, '\\$&')}%`);
  }
  params.push(lim);

  let rows;
  try {
    rows = brain.getDb().prepare(
      `SELECT source_channel AS chat,
              json_extract(metadata, '$.chat_guid') AS chat_guid,
              MAX(json_extract(metadata, '$.is_group')) AS is_group,
              COUNT(*) AS messages,
              MAX(timestamp) AS last_at,
              MAX(json_extract(metadata, '$.participants')) AS participants_json
       FROM memories
       WHERE ${conditions.join(' AND ')}
       GROUP BY source_channel
       ORDER BY last_at DESC
       LIMIT ?`
    ).all(...params);
  } catch (err) {
    // HANDLE: same rationale as searchIMessages above -- DB errors become tool errors.
    return imessageReadError('not_available', `iMessage list_chats failed: ${err.message}`);
  }

  return {
    chats: rows.map((r) => ({
      chat: r.chat,
      chat_guid: r.chat_guid || null,
      is_group: !!r.is_group,
      participants: safeParseParticipants(r.participants_json),
      messages: r.messages,
      last_at: r.last_at,
    })),
  };
}

module.exports = {
  searchIMessages,
  readIMessageChat,
  listIMessageChats,
  imessageReadError,
  _internal: { toMessage, resolveChat, clampLimit },
};

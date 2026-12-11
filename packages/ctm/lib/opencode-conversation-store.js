'use strict';

// OpenCode conversation store reader. OpenCode (the open-source coding CLI) keeps EVERY session
// in a single SQLite DB at ~/.local/share/opencode/opencode.db — `session` / `message` / `part`
// tables — rather than the per-session JSONL file Claude Code/Codex use. This module reads that
// DB (readonly) and reconstructs a session's conversation as the normalized {role,text,timestamp,
// metadata} message array the provider snapshot adapter and message renderer expect, so
// an OpenCode session lands in canonical rows exactly like every other provider.
//
// Mirrors lib/cursor-conversation-store.js (the other external-SQLite provider). Reuses
// lib/structured-capture.js for reasoning/tool message shapes so tool cards + thinking pills
// render identically to Codex.

const fs = require('fs');
const path = require('path');
const os = require('os');
const Database = require('better-sqlite3');
const structuredCapture = require('./structured-capture');
const { classifyUserProvenance } = require('@memda/shared/conversation-provenance');

const CACHE = new Map();
const MAX_NATIVE_EVENTS = 500;

// Resolve the opencode.db path, honoring the same env overrides OpenCode itself reads.
function OPENCODE_DB_PATH(home, env = process.env) {
  // `home` is the importer's XDG data root, not the user's HOME directory.
  const dataDir = env.OPENCODE_DATA_DIR
    || (home ? path.join(home, 'opencode') : '')
    || (env.XDG_DATA_HOME ? path.join(env.XDG_DATA_HOME, 'opencode') : '')
    || path.join(env.HOME || os.homedir(), '.local', 'share', 'opencode');
  return path.join(dataDir, 'opencode.db');
}

// Cheap freshness gate over the whole DB file (size:mtime of db + wal + shm). The DB is shared by
// every session, so this only tells us "something changed" — per-session skip uses sessionSignature.
function _statSignature(dbPath) {
  const parts = [];
  for (const fp of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      const st = fs.statSync(fp);
      parts.push(`${st.size}:${Math.floor(st.mtimeMs)}`);
    } catch {
      parts.push('0:0');
    }
  }
  return parts.join('|');
}

function _openReadonly(dbPath) {
  // Readonly + never touch journal_mode: opencode.db is live WAL written by another process.
  return new Database(path.resolve(String(dbPath || '')), { readonly: true, fileMustExist: true });
}

function _parseJson(value) {
  if (value == null) return null;
  try { return JSON.parse(Buffer.isBuffer(value) ? value.toString('utf8') : String(value)); } catch { return null; }
}

function _isoFromMs(ms) {
  const n = Number(ms);
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : '';
}

function _nonNegativeNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function _usageMetadataFromMessageData(mData) {
  if (!mData || typeof mData !== 'object') return null;
  const tokens = mData.tokens && typeof mData.tokens === 'object' ? mData.tokens : null;
  if (!tokens) return null;
  const cache = tokens.cache && typeof tokens.cache === 'object' ? tokens.cache : {};
  const usage = {
    input_tokens: _nonNegativeNumber(tokens.input),
    output_tokens: _nonNegativeNumber(tokens.output),
    cache_read_input_tokens: _nonNegativeNumber(cache.read),
    cache_creation_input_tokens: _nonNegativeNumber(cache.write),
    reasoning_output_tokens: _nonNegativeNumber(tokens.reasoning),
  };
  if (!(usage.input_tokens || usage.output_tokens || usage.cache_read_input_tokens
    || usage.cache_creation_input_tokens || usage.reasoning_output_tokens)) {
    return null;
  }
  const out = { usage };
  const cost = Number(mData.cost);
  if (Number.isFinite(cost) && cost >= 0) out.costUsd = cost;
  return out;
}

// session.model is JSON {"id":"kimi-k2.7-code-highspeed","providerID":"moonshotai"}.
function _modelFields(session) {
  const model = _parseJson(session?.model) || {};
  return {
    model_id: String(model.id || '').trim(),
    model_provider: String(model.providerID || '').trim(),
  };
}

// A part → zero or more normalized renderable messages. role is the owning message's role.
function _messagesFromPart(part, role, timestamp, providerPartId = '') {
  const data = _parseJson(part?.data) || {};
  const type = String(data.type || '').trim();
  if (type === 'text') {
    const text = String(data.text || '').trim();
    if (!text) return [];
    return [{
      role,
      text,
      timestamp,
      // Conversation-view: classified once, here, at ingest.
      ...(role === 'user'
        ? { provenance: classifyUserProvenance({ provider: 'opencode', text }).provenance } : {}),
      providerMessageId: `${providerPartId}:text`,
      provider: 'opencode',
      metadata: { provider: 'opencode', source: 'opencode-local-store' },
    }];
  }
  if (type === 'reasoning') {
    const text = String(data.text || '').trim();
    if (!text) return [];
    return [{
      ...structuredCapture.reasoningMessage({ provider: 'opencode', text, timestamp }),
      providerMessageId: `${providerPartId}:reasoning`,
    }];
  }
  if (type === 'tool') {
    const state = data.state || {};
    const tool = String(data.tool || '').trim() || 'tool';
    const callId = String(data.callID || data.callId || '').trim();
    const out = [{
      ...structuredCapture.toolCallMessage({
        provider: 'opencode', tool, callId, args: state.input, timestamp,
      }),
      providerMessageId: `${providerPartId}:tool-call`,
    }];
    const status = String(state.status || '').trim();
    if (status === 'completed') {
      out.push({
        ...structuredCapture.toolResultMessage({
          provider: 'opencode', tool, callId, output: state.output, timestamp,
        }),
        providerMessageId: `${providerPartId}:tool-result`,
      });
    } else if (status === 'error') {
      out.push({
        ...structuredCapture.toolResultMessage({
          provider: 'opencode', tool, callId, output: state.error || '', isError: true, timestamp,
        }),
        providerMessageId: `${providerPartId}:tool-error`,
      });
    }
    return out;
  }
  // step-start / step-finish / unknown control parts carry no user-visible content.
  return [];
}

function _nativeEventFromPart(row, data, sessionId) {
  const partType = String(data?.type || '').trim().toLowerCase().replace(/-/g, '_');
  const type = partType === 'tool' ? 'tool_use'
    : partType === 'step_start' ? 'step_start'
      : partType === 'step_finish' ? 'step_finish' : '';
  if (!type) return null;
  const basePart = {
    id: String(data?.id || row.id || ''),
    messageID: String(data?.messageID || row.message_id || ''),
    sessionID: String(data?.sessionID || sessionId),
    type: String(data?.type || ''),
  };
  let part = basePart;
  if (type === 'tool_use') {
    const state = data?.state && typeof data.state === 'object' ? data.state : {};
    const inputJson = (() => { try { return JSON.stringify(state.input ?? {}); } catch { return '{}'; } })();
    part = {
      ...basePart,
      callID: String(data?.callID || data?.callId || ''),
      tool: String(data?.tool || ''),
      state: {
        status: String(state.status || ''),
        input: inputJson.length <= 2000 ? (state.input ?? {}) : { truncated: true, preview: inputJson.slice(0, 2000) },
        output: String(state.output || '').slice(0, 4000),
        error: String(state.error || '').slice(0, 2000),
      },
    };
  } else if (type === 'step_finish') {
    const tokensJson = (() => { try { return JSON.stringify(data?.tokens ?? {}); } catch { return '{}'; } })();
    part = {
      ...basePart,
      reason: String(data?.reason || '').slice(0, 160),
      cost: Number.isFinite(Number(data?.cost)) ? Number(data.cost) : 0,
      tokens: tokensJson.length <= 2000 ? (data?.tokens ?? {}) : { truncated: true, preview: tokensJson.slice(0, 2000) },
    };
  }
  return {
    id: String(row.id || ''),
    type,
    timestamp: Number(row.time_created) || 0,
    sessionID: sessionId,
    part,
  };
}

// Build the normalized message array for one session, ordered by (message time, part time).
function _normalizeMessages(db, sessionId, nativeEvents = []) {
  const msgRows = db.prepare(
    'SELECT id, data, time_created FROM message WHERE session_id = ? ORDER BY time_created ASC, id ASC'
  ).all(sessionId);
  const partStmt = db.prepare(
    'SELECT id, data, time_created FROM part WHERE message_id = ? ORDER BY time_created ASC, id ASC'
  );
  const messages = [];
  for (const m of msgRows) {
    const mData = _parseJson(m.data) || {};
    const role = mData.role === 'user' ? 'user' : 'assistant';
    const usageMetadata = role === 'assistant' ? _usageMetadataFromMessageData(mData) : null;
    let usageAttached = false;
    const decorateMessage = (msg) => {
      if (!usageMetadata || usageAttached || !msg || typeof msg !== 'object') return msg;
      msg.metadata = {
        ...((msg.metadata && typeof msg.metadata === 'object') ? msg.metadata : {}),
        usage: usageMetadata.usage,
        ...(usageMetadata.costUsd != null ? { costUsd: usageMetadata.costUsd } : {}),
      };
      usageAttached = true;
      return msg;
    };
    const partRows = partStmt.all(m.id);
    let textBuf = [];
    let textPartIds = [];
    let textSegment = 0;
    const flushText = (ts) => {
      const text = textBuf.join('\n\n').trim();
      textBuf = [];
      const segmentId = textPartIds.join(',') || String(textSegment);
      textPartIds = [];
      if (text) {
        messages.push(decorateMessage({
          role, text, timestamp: ts, provider: 'opencode',
          // Conversation-view: classified once, here, at ingest.
          ...(role === 'user'
            ? { provenance: classifyUserProvenance({ provider: 'opencode', text }).provenance } : {}),
          providerMessageId: `${m.id}:text:${segmentId}`,
          metadata: { provider: 'opencode', source: 'opencode-local-store' },
        }));
      }
      textSegment += 1;
    };
    for (const p of partRows) {
      const ts = _isoFromMs(p.time_created) || _isoFromMs(m.time_created);
      const data = _parseJson(p.data) || {};
      const nativeEvent = _nativeEventFromPart({ ...p, message_id: m.id }, data, sessionId);
      if (nativeEvent) nativeEvents.push(nativeEvent);
      if (String(data.type || '') === 'text') {
        // Coalesce consecutive text parts of one message into a single bubble.
        const t = String(data.text || '').trim();
        if (t) {
          textBuf.push(t);
          textPartIds.push(String(p.id || ''));
        }
        continue;
      }
      flushText(ts);
      for (const msg of _messagesFromPart(p, role, ts, `${m.id}:${p.id}`)) messages.push(decorateMessage(msg));
    }
    flushText(_isoFromMs(m.time_created));
  }
  return messages;
}

// Cheap per-session signature for the incremental-import skip gate: bump when the session is
// touched or any part is added, without reconstructing the whole conversation.
function sessionSignature(dbPath, sessionId) {
  let db;
  try {
    db = _openReadonly(dbPath);
    const read = db.transaction(() => {
      const s = db.prepare('SELECT time_updated FROM session WHERE id = ?').get(sessionId);
      if (!s) return '';
      const c = db.prepare('SELECT COUNT(*) AS n, COALESCE(MAX(time_created),0) AS mx FROM part WHERE session_id = ?').get(sessionId);
      return `${Number(s.time_updated) || 0}:${Number(c.n) || 0}:${Number(c.mx) || 0}`;
    });
    return read.deferred();
  } catch {
    return '';
  } finally {
    try { db && db.close(); } catch {}
  }
}

// Load + normalize one session by its opencode id (ses_…). size:mtime-cached.
function loadOpencodeSession(dbPath, sessionId) {
  const fp = path.resolve(String(dbPath || ''));
  const id = String(sessionId || '').trim();
  if (!id) return null;
  const signature = `${_statSignature(fp)}#${id}`;
  const cached = CACHE.get(signature);
  if (cached) return cached;

  let db;
  try {
    db = _openReadonly(fp);
    const read = db.transaction(() => {
      const session = db.prepare(
        'SELECT id, directory, slug, title, model, agent, time_created, time_updated FROM session WHERE id = ?'
      ).get(id);
      if (!session) return null;
      const nativeEvents = [];
      const messages = _normalizeMessages(db, id, nativeEvents);
      const { model_id, model_provider } = _modelFields(session);
      return {
        storeDbPath: fp,
        sessionId: id,
        directory: String(session.directory || ''),
        title: String(session.title || ''),
        model_id,
        model_provider,
        createdAtMs: Number(session.time_created) || 0,
        updatedAtMs: Number(session.time_updated) || 0,
        messages,
        nativeEvents: nativeEvents.slice(-MAX_NATIVE_EVENTS),
      };
    });
    const result = read.deferred();
    if (!result) return null;
    CACHE.set(signature, result);
    return result;
  } catch {
    return null;
  } finally {
    try { db && db.close(); } catch {}
  }
}

// Resolution: the OpenCode sessions whose working directory matches a CTM session's cwd, newest
// first. The caller disambiguates by time proximity (mirrors cursor's cwd+time fallback).
function listOpencodeSessionsForCwd(dbPath, cwd) {
  const dir = String(cwd || '').trim();
  if (!dir) return [];
  let db;
  try {
    db = _openReadonly(dbPath);
    return db.prepare(
      'SELECT id, directory, title, model, time_created, time_updated FROM session WHERE directory = ? ORDER BY time_created DESC'
    ).all(dir);
  } catch {
    return [];
  } finally {
    try { db && db.close(); } catch {}
  }
}

// Map a loaded session to the provider-owned metadata and row projection. Pure (no I/O).
function opencodeSessionToConversationFields(store) {
  const messages = Array.isArray(store?.messages) ? store.messages : [];
  let user_msg_count = 0;
  let assistant_msg_count = 0;
  let first_message = '';
  let first_assistant_text = '';
  let last_user_content = '';
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'user') {
      user_msg_count += 1;
      if (!first_message) first_message = String(m.text || '');
      if (m.text) last_user_content = String(m.text);
    } else if (m.role === 'assistant') {
      assistant_msg_count += 1;
      if (!first_assistant_text && m.text && !(m.metadata && m.metadata.kind)) {
        first_assistant_text = String(m.text || '');
      }
    }
  }
  return {
    messages,
    user_msg_count,
    assistant_msg_count,
    first_message,
    last_user_content,
    first_assistant_text,
    project_path: String(store?.directory || ''),
    model_provider: String(store?.model_provider || '') || 'opencode',
    model_id: String(store?.model_id || ''),
    session_created_at: store?.createdAtMs > 0 ? new Date(Number(store.createdAtMs)).toISOString() : '',
  };
}

module.exports = {
  OPENCODE_DB_PATH,
  loadOpencodeSession,
  listOpencodeSessionsForCwd,
  sessionSignature,
  opencodeSessionToConversationFields,
  statSignature: _statSignature,
};

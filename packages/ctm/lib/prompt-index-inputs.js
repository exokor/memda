'use strict';

// Single source of truth for the THREE inputs the Queue Builder prompt-index compute needs:
//   sourceIds            — the conversation source ids whose user rows to read
//   exclusionRows        — rows the user marked "exclude this message"
//   filterCodexSynthetic — whether this session is a Codex session (drop synthetic msgs)
//
// WHY THIS EXISTS: these three were resolved on the MAIN event loop right before the
// off-thread prompt-index compute was dispatched (server.js _computePromptMessagesFromFreshestSource).
// Each is a small DB read, but on a cold boot the first read per session pages in cold DB
// pages, and many sessions' first reads can stack on the single loop, stalling
// apiSessionPrompts. Moving the resolution INTO the
// read-pool worker (which already holds a read-only connection to the same DB) takes that work
// off main entirely. This module is the shared, db-injectable copy so the worker and any
// main-thread fallback run byte-identical logic (parity by construction, gated by a unit test).
//
// Every function takes an explicit `db` handle (the worker passes its read-only connection;
// db.js's getSessionConversationSourceIds/resolveSessionId are db-injectable for the same reason).
// The per-process TTL caches that wrap these reads on main are intentionally NOT duplicated here —
// caching is a main-thread concern; the worker resolves fresh each call (it only runs on a real
// compute, i.e. a cache MISS, so there is nothing to cache against).

const path = require('node:path');
const dbModule = require('../db');
const { codexRolloutIdFromPath } = require('./session-history');

// Mirror of server.js _isCodexRolloutFilePath.
function isCodexRolloutFilePath(filePath) {
  const fp = String(filePath || '');
  return !!(codexRolloutIdFromPath(fp) || fp.includes(`${path.sep}.codex${path.sep}sessions${path.sep}`));
}

// Mirror of server.js _resolveOwnerCtmSessionId (db-injectable).
function resolveOwnerCtmSessionId(db, sessionId) {
  if (!sessionId) return '';
  try {
    const resolved = dbModule.resolveSessionId(sessionId, db);
    if (resolved && resolved.ctm_session_id) return resolved.ctm_session_id;
  } catch {}
  return sessionId;
}

// Mirror of server.js _messageIndexPromptSourceIds (sans the main-only TTL cache).
function promptIndexSourceIds(db, sessionId) {
  const key = String(sessionId || '').trim();
  try {
    const raw = dbModule.getSessionConversationSourceIds(sessionId, { includeCtmFallback: true }, db) || [];
    const clean = raw.map((id) => String(id || '').trim()).filter(Boolean);
    return clean.length > 0 ? Array.from(new Set(clean)) : (key ? [key] : []);
  } catch {
    return key ? [key] : [];
  }
}

// Mirror of server.js _messageExclusionSourceIds (db-injectable).
function exclusionSourceIds(db, sessionId) {
  const ids = new Set();
  const add = (value) => { const clean = String(value || '').trim(); if (clean) ids.add(clean); };
  add(sessionId);
  const owner = resolveOwnerCtmSessionId(db, sessionId);
  add(owner);
  try {
    for (const sourceId of dbModule.getSessionConversationSourceIds(sessionId, { includeCtmFallback: true }, db) || []) add(sourceId);
  } catch {}
  if (owner && owner !== sessionId) {
    try {
      for (const sourceId of dbModule.getSessionConversationSourceIds(owner, { includeCtmFallback: true }, db) || []) add(sourceId);
    } catch {}
  }
  return [...ids];
}

// Mirror of server.js _loadSessionMessageExclusions (sans the main-only TTL cache; takes db).
function loadSessionMessageExclusions(db, sessionId) {
  const ids = exclusionSourceIds(db, sessionId);
  if (ids.length === 0) return [];
  try {
    const placeholders = ids.map(() => '?').join(',');
    return db.prepare(
      `SELECT ctm_session_id, role, text_hash, timestamp
         FROM session_message_exclusions
        WHERE ctm_session_id IN (${placeholders})`
    ).all(...ids);
  } catch {
    return [];
  }
}

// Mirror of server.js _getAgentSessionRowsForAnyId (db-injectable).
function agentSessionRowsForAnyId(db, sessionId) {
  if (!sessionId) return [];
  const owner = resolveOwnerCtmSessionId(db, sessionId);
  try {
    return db.prepare(
      `SELECT agent_session_id, ctm_session_id, jsonl_path, provider, file_size, created_at, modified_at
       FROM agent_sessions
       WHERE ctm_session_id = ? OR agent_session_id = ?
       ORDER BY created_at ASC, modified_at ASC`
    ).all(owner, sessionId);
  } catch {
    return [];
  }
}

// Mirror of server.js _sessionHasCodexMessageSource (sans the main-only TTL memo; takes db).
function sessionHasCodexMessageSource(db, sessionId) {
  if (!sessionId) return false;
  try {
    return agentSessionRowsForAnyId(db, sessionId).some((row) => {
      const provider = String(row && row.provider || '').trim().toLowerCase();
      return provider === 'codex' || isCodexRolloutFilePath(row && row.jsonl_path);
    });
  } catch {
    return false;
  }
}

// Resolve all three prompt-index inputs against the given db handle.
function resolvePromptIndexInputs(db, sessionId) {
  return {
    sourceIds: promptIndexSourceIds(db, sessionId),
    exclusionRows: loadSessionMessageExclusions(db, sessionId),
    filterCodexSynthetic: sessionHasCodexMessageSource(db, sessionId),
  };
}

module.exports = {
  resolvePromptIndexInputs,
  // exported for the parity test + reuse
  promptIndexSourceIds,
  loadSessionMessageExclusions,
  sessionHasCodexMessageSource,
  agentSessionRowsForAnyId,
  resolveOwnerCtmSessionId,
  isCodexRolloutFilePath,
};

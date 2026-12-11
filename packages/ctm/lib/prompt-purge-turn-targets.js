'use strict';

const crypto = require('node:crypto');

const DIGEST_BATCH_SIZE = 400;
const TURNS_PER_SESSION_CAP = 10000;
const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
const tableExists = (db, table) => !!db.prepare(
  "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
).get(table);

function ctmUsageTurnIdsBySession(db, sessionIds, sourceMessageIds) {
  if (!tableExists(db, 'conversation_text_items_v2')) return {};
  if (sourceMessageIds != null && !Array.isArray(sourceMessageIds)) throw Object.assign(
    new Error('Prompt purge source message identities are invalid'), { code: 'prompt_purge_source_identity_invalid' },
  );
  const ids = Array.from(new Set((sourceMessageIds || []).map((value) => {
    if (value == null) throw Object.assign(new Error('Prompt purge source message identity is invalid'), { code: 'prompt_purge_source_identity_invalid' });
    const id = String(value);
    if (!id.trim() || id.length > 2048 || /[\u0000-\u001f\u007f]/.test(id)) throw Object.assign(
      new Error('Prompt purge source message identity is invalid'), { code: 'prompt_purge_source_identity_invalid' },
    );
    return id;
  })));
  if (!ids.length) return Object.fromEntries(sessionIds.map((sessionId) => [sessionId, []]));

  const digests = new Set();
  for (const id of ids) for (const value of [id, `ctm-jsonl:provider:${id}`, `live-submit:provider:${id}`]) digests.add(sha256(value));
  const digestList = [...digests], slots = (count) => Array(count).fill('?').join(',');
  const result = {};
  for (const sessionId of sessionIds) {
    const turnIds = new Set();
    for (let offset = 0; offset < digestList.length; offset += DIGEST_BATCH_SIZE) {
      const batch = digestList.slice(offset, offset + DIGEST_BATCH_SIZE);
      let rows;
      try {
        rows = db.prepare(`SELECT DISTINCT turn_id FROM conversation_text_items_v2
          WHERE session_id=? AND kind='user_prompt' AND provenance='human'
            AND (provider_message_digest IN (${slots(batch.length)}) OR source_event_digest IN (${slots(batch.length)}))`)
          .all(sessionId, ...batch, ...batch);
      } catch (error) {
        if (/no such (table|column)/.test(String(error?.message || ''))) return {};
        throw error;
      }
      for (const { turn_id: turnId } of rows) {
        if (typeof turnId !== 'string' || !turnId.trim() || turnId.length > 2048 || /[\u0000-\u001f\u007f]/.test(turnId)) throw Object.assign(
          new Error('Prompt purge conversation turn identity is invalid'), { code: 'prompt_purge_turn_identity_invalid' },
        );
        turnIds.add(turnId);
        if (turnIds.size > TURNS_PER_SESSION_CAP) throw Object.assign(
          new Error('Prompt purge usage turn target exceeds the per-session limit'), { code: 'prompt_purge_usage_turn_limit_exceeded' },
        );
      }
    }
    result[sessionId] = [...turnIds].sort();
  }
  return result;
}

function purgeCtmUsageTurnClosure(db, closure, { resolveDb, defaultResolveDb } = {}) {
  const sessionIds = Array.from(new Set((closure.ctmSessionIds || []).map(String).filter(Boolean)));
  if (!sessionIds.length) return;
  const contentGenerations = Object.fromEntries(sessionIds.map((id) => [id, closure.ctmGenerations?.[id] ?? null]));
  require('@memda/shared/usage-purge').purgeResolvedPromptUsage(db, {
    resolveDb, defaultResolveDb, secureDelete: true, owner: 'ctm', sessionIds,
    promptIds: closure.sourceMessageIds || [], turnIdsBySession: closure.ctmUsageTurnIdsBySession || {}, contentGenerations,
  });
}

function countCtmUsageTurnClosure(db, closure, { resolveDb, defaultResolveDb } = {}) {
  const sessionIds = Array.from(new Set((closure.ctmSessionIds || []).map(String).filter(Boolean)));
  if (!sessionIds.length) return 0;
  return require('@memda/shared/usage-purge').countResolvedPromptUsage(db, {
    resolveDb, defaultResolveDb, owner: 'ctm', sessionIds,
    promptIds: closure.sourceMessageIds || [], turnIdsBySession: closure.ctmUsageTurnIdsBySession || {},
  });
}

module.exports = { ctmUsageTurnIdsBySession, purgeCtmUsageTurnClosure, countCtmUsageTurnClosure };

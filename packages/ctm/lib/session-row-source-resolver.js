'use strict';

const rowCursorRegistry = require('./row-cursor-registry');

function tableExists(db, tableName) {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(tableName);
  } catch {
    return false;
  }
}

function timestampRank(value) {
  const ms = Date.parse(String(value || ''));
  return Number.isFinite(ms) ? ms : 0;
}

function rowStats(db, sessionId) {
  if (!sessionId) return { rowCount: 0, rowMaxTimestamp: '' };
  try {
    if (tableExists(db, 'conversation_text_items_v2')
        && tableExists(db, 'conversation_item_placement_v2')) {
      const row = db.prepare(`
        SELECT COUNT(*) AS rowCount,COALESCE(MAX(i.created_at_ms),0) AS maxCreatedAtMs
          FROM conversation_text_items_v2 i
          JOIN conversation_item_placement_v2 p
            ON p.session_id=i.session_id AND p.stable_key=i.stable_key
         WHERE i.session_id=? AND p.visible=1
      `).get(sessionId);
      const maxCreatedAtMs = Math.max(0, Number(row?.maxCreatedAtMs || 0));
      return {
        rowCount: Number(row?.rowCount || 0),
        rowMaxTimestamp: maxCreatedAtMs > 0 ? new Date(maxCreatedAtMs).toISOString() : '',
      };
    }
    // v2 is the only readable history source now — v23
    // dropped the legacy row table and db.js refuses its DDL, so a session whose v2 store
    // is absent (or not yet migrated) simply has no rows to report.
    return { rowCount: 0, rowMaxTimestamp: '' };
  } catch {
    return { rowCount: 0, rowMaxTimestamp: '' };
  }
}

function resolveIdentity(db, requestedId) {
  const clean = String(requestedId || '').trim();
  let ctm = null;
  let requestedAgent = null;
  if (tableExists(db, 'ctm_sessions')) {
    try { ctm = db.prepare('SELECT * FROM ctm_sessions WHERE id = ?').get(clean) || null; } catch {}
  }
  if (tableExists(db, 'agent_sessions')) {
    try { requestedAgent = db.prepare('SELECT * FROM agent_sessions WHERE agent_session_id = ?').get(clean) || null; } catch {}
  }
  const canonicalSessionId = ctm?.id || requestedAgent?.ctm_session_id || clean;
  let agents = [];
  if (tableExists(db, 'agent_sessions') && canonicalSessionId) {
    try {
      agents = db.prepare(`
        SELECT *
          FROM agent_sessions
         WHERE ctm_session_id = ?
         ORDER BY COALESCE(NULLIF(modified_at,''), updated_at, created_at) DESC,
                  updated_at DESC,
                  created_at DESC
      `).all(canonicalSessionId);
    } catch {}
  }
  if (requestedAgent && !agents.some((row) => row.agent_session_id === requestedAgent.agent_session_id)) {
    agents.unshift(requestedAgent);
  }
  return {
    requestedId: clean,
    canonicalSessionId,
    requestedIsAgent: !!(requestedAgent && requestedAgent.agent_session_id === clean),
    agents,
  };
}

function resolveCanonicalRowSources(db, requestedId) {
  const published = rowCursorRegistry.resolveSources(requestedId);
  if (published) return published;
  const identity = resolveIdentity(db, requestedId);
  const ids = [];
  const seen = new Set();
  const add = (value, reason) => {
    const id = String(value || '').trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    ids.push({ id, reason });
  };

  add(identity.canonicalSessionId, 'canonical_ctm');
  add(identity.requestedId, identity.requestedIsAgent ? 'requested_agent' : 'requested');
  for (const agent of identity.agents || []) add(agent.agent_session_id, 'linked_agent');

  const sources = ids.map((candidate, idx) => {
    const stats = rowStats(db, candidate.id);
    const isCanonical = candidate.id === identity.canonicalSessionId;
    const hasRows = stats.rowCount > 0;
    const score = (isCanonical ? 1_000_000_000_000 : 0)
      + (hasRows ? 1_000_000_000 : 0)
      + timestampRank(stats.rowMaxTimestamp)
      + Math.min(stats.rowCount, 1_000_000)
      - idx;
    return {
      ...candidate,
      isCanonical,
      rowCount: stats.rowCount,
      rowMaxTimestamp: stats.rowMaxTimestamp,
      rank: 0,
      score,
    };
  }).sort((a, b) => b.score - a.score);

  sources.forEach((source, index) => { source.rank = index + 1; });
  return { ...identity, sources };
}

module.exports = {
  resolveCanonicalRowSources,
};

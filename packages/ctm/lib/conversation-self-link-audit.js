'use strict';

// Integrity-audit findings for self-linked v2 conversation partitions. A rollout imported before
// its thread -> session link was adopted leaves v2 rows under the thread id
// (lib/conversation-self-link-adoption.js). The boot sweep and the ingest adopt them; one that
// remains means the owner's Conversation tab is split, so it is an error finding.

const { hasSelfLinkedConversationPartition } = require('./conversation-self-link-adoption');

const SELF_LINK_PARTITIONS_LIMIT = 200;

function _hasAgentSessions(coreDb) {
  return !!coreDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_sessions'").get();
}

function _selfLinkPartitionFindings(db, coreDb, sessionId) {
  if (!db || !coreDb || !_hasAgentSessions(coreDb)) return [];
  let rows = [];
  try {
    rows = coreDb.prepare(`
      SELECT agent_session_id, ctm_session_id
        FROM agent_sessions
       WHERE ctm_session_id = ? AND agent_session_id != ctm_session_id
       LIMIT ?
    `).all(String(sessionId || ''), SELF_LINK_PARTITIONS_LIMIT);
  } catch (err) {
    // REPORT: an unreadable core table yields no finding rather than failing the audit read.
    console.error('[conversation-audit] self-link partition lookup failed:', err.message);
    return [];
  }
  return rows
    .filter((row) => hasSelfLinkedConversationPartition(db, row.agent_session_id))
    .map((row) => ({
      code: 'self_link_partition',
      ctm_session_id: row.ctm_session_id,
      agent_session_id: row.agent_session_id,
      severity: 'error',
    }));
}

function allSelfLinkPartitionFindings(db, coreDb) {
  if (!db || !coreDb || !_hasAgentSessions(coreDb)) return [];
  let owners = [];
  try {
    owners = coreDb.prepare(`
      SELECT DISTINCT ctm_session_id FROM agent_sessions
       WHERE ctm_session_id IS NOT NULL AND ctm_session_id != '' AND ctm_session_id != agent_session_id
       LIMIT ?
    `).all(SELF_LINK_PARTITIONS_LIMIT).map((r) => r.ctm_session_id);
  } catch (err) {
    // REPORT: as above.
    console.error('[conversation-audit] self-link owner lookup failed:', err.message);
    return [];
  }
  return owners.flatMap((id) => _selfLinkPartitionFindings(db, coreDb, id)).slice(0, SELF_LINK_PARTITIONS_LIMIT);
}

module.exports = { selfLinkPartitionFindings: _selfLinkPartitionFindings, allSelfLinkPartitionFindings };

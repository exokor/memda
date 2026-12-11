'use strict';

function hasCanonicalBacking(row, { sourceExists } = {}) {
  if (!row) return false;
  if (typeof sourceExists === 'function') {
    if (row.jsonl_path && sourceExists(row.jsonl_path) === true) return true;
  } else if (row?.canonical_backing_observed === true) return true;
  for (const agent of row?.agent_sessions || []) {
    if (!agent?.agent_session_id) continue;
    if (typeof sourceExists === 'function' && agent.jsonl_path && sourceExists(agent.jsonl_path) === true) return true;
    if (Number(agent.file_size || 0) > 2048 || Number(agent.user_msg_count || 0) > 0) return true;
    if (agent.project_path || agent.first_message) return true;
  }
  return false;
}

function observeRecentCatalogBacking(rows, { sourceExists } = {}) {
  if (typeof sourceExists !== 'function') throw new TypeError('sourceExists callback is required');
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row) row.canonical_backing_observed = hasCanonicalBacking(row, { sourceExists });
  }
  return rows;
}

function shouldIncludeRecentSession(row, session, { liveSessionIds = new Set(), sourceExists } = {}) {
  if (!row || !session) return false;
  const displayTitle = session.displayTitle || session.aiTitle || session.title || session.firstMessage || '';
  if (!displayTitle && !row.starred) return false;
  if (row.starred || row.user_renamed) return true;
  if (liveSessionIds.has(row.id)) return true;
  return hasCanonicalBacking(row, { sourceExists });
}

module.exports = { hasCanonicalBacking, observeRecentCatalogBacking, shouldIncludeRecentSession };

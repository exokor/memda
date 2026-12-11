'use strict';

// session_lead_effort (migration v40; picker R2-D3): the reasoning effort the user chose for a
// Claude/Codex lead, one row per session, re-applied by CTM on every launch because neither CLI
// keeps a chosen effort on a plain resume. Written only when a lead-switch request reaches `applied`.
// The injected getters select the core-domain handle and the table-exists probe.
function createSessionLeadEffortStore({ getCoreDb, tableExists, flushWal = () => {} }) {
  if (typeof getCoreDb !== 'function' || typeof tableExists !== 'function') throw new TypeError('getCoreDb and tableExists are required');
  function get(ctmSessionId) {
    const id = String(ctmSessionId || '').trim();
    if (!id || !tableExists('session_lead_effort')) return null;
    const row = getCoreDb().prepare('SELECT ctm_session_id, agent, effort, updated_at FROM session_lead_effort WHERE ctm_session_id = ?').get(id);
    return row ? { ctmSessionId: row.ctm_session_id, agent: row.agent, effort: row.effort, updatedAt: row.updated_at } : null;
  }
  function set(ctmSessionId, agent, effort) {
    const id = String(ctmSessionId || '').trim();
    const value = String(effort || '').trim();
    if (!id || !value) return 0;
    const changes = getCoreDb().prepare(
      `INSERT INTO session_lead_effort (ctm_session_id, agent, effort, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(ctm_session_id) DO UPDATE SET agent = excluded.agent, effort = excluded.effort, updated_at = excluded.updated_at`
    ).run(id, String(agent || ''), value, new Date().toISOString()).changes || 0;
    flushWal();
    return changes;
  }
  function remove(ctmSessionId) {
    const id = String(ctmSessionId || '').trim();
    if (!id || !tableExists('session_lead_effort')) return 0;
    const changes = getCoreDb().prepare('DELETE FROM session_lead_effort WHERE ctm_session_id = ?').run(id).changes || 0;
    if (changes) flushWal();
    return changes;
  }
  return { get, set, remove };
}

module.exports = { createSessionLeadEffortStore };

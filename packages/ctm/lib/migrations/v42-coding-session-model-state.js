'use strict';

const { CLAUDE_ALIASES } = require('../claude-model-selection-vocabulary');
const { validateModelState } = require('../coding-session-model-state');
const CLAUDE_ALIASES_WITH_DEFAULT = new Set([...CLAUDE_ALIASES, 'default']);
const CLAUDE_POLICIES = new Set(['opusplan']);
const modelBytes = (value) => Buffer.byteLength(value, 'utf8');
const claudeBareModel = (value) => value.replace(/\[1m\]$/i, '').trim();

function concrete(value, agentType) {
  const model = String(value || '').trim();
  if (!model || modelBytes(model) > 256 || model.includes('<synthetic>')) return '';
  const concreteModel = agentType === 'claude' ? claudeBareModel(model) : model;
  const classification = concreteModel.toLowerCase();
  if (agentType === 'claude' && (CLAUDE_ALIASES_WITH_DEFAULT.has(classification) || CLAUDE_POLICIES.has(classification))) return '';
  return concreteModel;
}

function fact(value, kind, agentType, observedAtMs = 0, providerId = null) {
  if (typeof value !== 'string' || !value.trim() || modelBytes(value) > 256 || value.includes('<synthetic>')) return null;
  const bare = agentType === 'claude' ? claudeBareModel(value).toLowerCase() : '';
  const selectionKind = kind !== 'selection' ? 'concrete' : agentType === 'claude' && CLAUDE_POLICIES.has(bare)
    ? 'policy' : agentType === 'claude' && CLAUDE_ALIASES_WITH_DEFAULT.has(bare) ? 'alias' : 'concrete';
  return {
    value, providerId, selectionKind,
    effort: null, source: 'db:restore', observedAtMs, sourceRevision: null,
  };
}

function migrateToV42({ getDb, setSchemaVersion } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  if (typeof setSchemaVersion !== 'function') throw new TypeError('setSchemaVersion is required');
  const db = getDb();
  const sourceTables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('agent_sessions','ctm_sessions')").all().map((row) => row.name));
  if (!sourceTables.has('ctm_sessions')) { setSchemaVersion(42); return; }
  db.exec(`
    CREATE TABLE IF NOT EXISTS coding_session_model_state (
      ctm_session_id TEXT PRIMARY KEY REFERENCES ctm_sessions(id) ON DELETE CASCADE,
      agent_type TEXT NOT NULL CHECK (agent_type IN ('claude','codex','gemini','opencode')),
      provider_session_id TEXT NOT NULL,
      process_generation INTEGER NOT NULL CHECK (process_generation >= 0),
      revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
      selection_json TEXT,
      resolved_json TEXT,
      completed_turn_json TEXT
    ) STRICT;
  `);
  const rows = sourceTables.has('agent_sessions') ? db.prepare(`
    SELECT a.ctm_session_id, a.agent_session_id, a.provider, a.model_provider, a.model,
      a.model_selected, a.model_last_turn, a.model_observed_at
    FROM agent_sessions a JOIN ctm_sessions c ON c.id = a.ctm_session_id
    WHERE a.ctm_session_id IN (
      SELECT ctm_session_id FROM agent_sessions GROUP BY ctm_session_id HAVING COUNT(*) = 1
    ) AND a.agent_session_id <> ''
      AND a.provider IN ('claude','codex','gemini_cli','opencode')
  `).all() : [];
  const insert = db.prepare(`
    INSERT OR IGNORE INTO coding_session_model_state
      (ctm_session_id, agent_type, provider_session_id, process_generation, revision,
       selection_json, resolved_json, completed_turn_json)
    VALUES (?, ?, ?, 0, 0, ?, ?, ?)
  `);
  const tx = db.transaction(() => {
    for (const row of rows) {
      const agentType = row.provider === 'gemini_cli' ? 'gemini' : row.provider;
      if (typeof row.ctm_session_id !== 'string' || typeof row.agent_session_id !== 'string' || !row.ctm_session_id.trim() || !row.agent_session_id.trim() || modelBytes(row.ctm_session_id) > 256 || modelBytes(row.agent_session_id) > 256 || row.ctm_session_id.includes('<synthetic>') || row.agent_session_id.includes('<synthetic>')) continue;
      const selectedRaw = String(row.model_selected || '').trim();
      const providerId = String(row.model_provider || '').trim() || null;
      const selected = agentType !== 'gemini' && selectedRaw ? fact(selectedRaw, 'selection', agentType, 0, providerId) : null;
      const resolvedModel = agentType === 'gemini' ? '' : concrete(row.model, agentType);
      const observedAtMs = Number(row.model_observed_at);
      const resolved = resolvedModel ? fact(resolvedModel, 'resolved', agentType, Number.isFinite(observedAtMs) && observedAtMs >= 0 ? observedAtMs : 0, providerId) : null;
      const turnModel = agentType === 'claude' ? concrete(row.model_last_turn, agentType) : '';
      const turn = turnModel ? fact(turnModel, 'completed-turn', agentType, 0, providerId) : null;
      const state = { ctmSessionId: row.ctm_session_id, agentType, providerSessionId: row.agent_session_id,
        processGeneration: 0, revision: 0, selection: selected, resolved, lastCompletedTurn: turn };
      if (!validateModelState(state)) continue;
      insert.run(row.ctm_session_id, agentType, row.agent_session_id, selected && JSON.stringify(selected), resolved && JSON.stringify(resolved), turn && JSON.stringify(turn));
    }
  });
  tx();
  setSchemaVersion(42);
}

module.exports = { migrateToV42 };

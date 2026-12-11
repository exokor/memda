'use strict';

const path = require('path');
const crypto = require('crypto');
const {
  cleanString,
  normalizeAdapter,
} = require('./runtime-contract');
const {
  callOwnerMutation,
  chainOwnerMutation,
} = require('./owner-mutation-disposition');

function _hash(value) {
  return crypto.createHash('sha1').update(String(value || '')).digest('hex').slice(0, 16);
}

function _strip(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function jsonlPathMatchesAgentSessionId(jsonlPath, agentSessionId) {
  const file = path.basename(String(jsonlPath || ''));
  const id = String(agentSessionId || '').trim();
  if (!file || !id) return null;
  return _strip(file).includes(_strip(id));
}

function normalizeLineageRecord(input = {}) {
  const ctmSessionId = cleanString(input.ctmSessionId || input.ctm_session_id || input.sessionId || input.session_id || '', 160);
  const agentSessionId = cleanString(input.agentSessionId || input.agent_session_id || '', 200);
  const parentCtmSessionId = cleanString(input.parentCtmSessionId || input.parent_ctm_session_id || '', 160);
  const parentAgentSessionId = cleanString(input.parentAgentSessionId || input.parent_agent_session_id || '', 200);
  const jsonlPath = cleanString(input.jsonlPath || input.jsonl_path || '', 1000);
  const createdAtMs = Number(input.createdAtMs || input.created_at_ms || 0) || Date.now();
  const lineageId = cleanString(input.lineageId || input.lineage_id || '', 220)
    || `lineage:${ctmSessionId || 'unknown'}:${agentSessionId || 'unknown'}:${_hash(`${parentCtmSessionId}:${parentAgentSessionId}:${jsonlPath}:${createdAtMs}`)}`;
  return {
    lineageId,
    ctmSessionId,
    agentSessionId,
    parentCtmSessionId,
    parentAgentSessionId,
    threadSource: cleanString(input.threadSource || input.thread_source || input.source || 'runtime', 120),
    adapter: normalizeAdapter(input.adapter || input.provider || ''),
    provider: cleanString(input.provider || input.adapter || '', 80),
    jsonlPath,
    cwd: cleanString(input.cwd || input.projectPath || input.project_path || '', 1000),
    branch: cleanString(input.branch || input.gitBranch || input.git_branch || '', 300),
    title: cleanString(input.title || input.label || '', 500),
    createdAtMs,
    metadata: input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata) ? { ...input.metadata } : {},
  };
}

function publicLineageRecord(record) {
  if (!record) return null;
  return {
    lineage_id: record.lineageId || record.lineage_id || '',
    ctm_session_id: record.ctmSessionId || record.ctm_session_id || '',
    agent_session_id: record.agentSessionId || record.agent_session_id || '',
    parent_ctm_session_id: record.parentCtmSessionId || record.parent_ctm_session_id || '',
    parent_agent_session_id: record.parentAgentSessionId || record.parent_agent_session_id || '',
    thread_source: record.threadSource || record.thread_source || '',
    adapter: record.adapter || '',
    provider: record.provider || '',
    jsonl_path: record.jsonlPath || record.jsonl_path || '',
    cwd: record.cwd || '',
    branch: record.branch || '',
    title: record.title || '',
    jsonl_file_matches_agent_session_id: jsonlPathMatchesAgentSessionId(record.jsonlPath || record.jsonl_path || '', record.agentSessionId || record.agent_session_id || ''),
    created_at_ms: Number(record.createdAtMs || record.created_at_ms || 0) || 0,
    metadata: record.metadata && typeof record.metadata === 'object' ? record.metadata : {},
  };
}

function recordRuntimeLineage(db, input = {}) {
  if (!db || typeof db.appendRuntimeEvent !== 'function') return null;
  const record = normalizeLineageRecord(input);
  if (!record.ctmSessionId || !record.agentSessionId) return null;
  const shouldPersistAgentSession = input.persistAgentSession !== false && input.persist_agent_session !== false;
  const appendEvent = () => callOwnerMutation(db, 'appendRuntimeEvent', [{
    eventId: input.eventId || input.event_id || `evt:${record.lineageId}`,
    idempotencyKey: input.idempotencyKey || input.idempotency_key || `runtime-lineage:${record.lineageId}`,
    ctmSessionId: record.ctmSessionId,
    agentSessionId: record.agentSessionId,
    turnId: input.turnId || input.turn_id || '',
    adapter: record.adapter,
    type: 'thread_lineage',
    payload: publicLineageRecord(record),
    createdAtMs: record.createdAtMs,
  }], 'runtime-lineage-event');
  if (!shouldPersistAgentSession || typeof db.upsertAgentSessionIdentity !== 'function') {
    const event = appendEvent();
    return chainOwnerMutation(event, (storedEvent) => ({ record, event: storedEvent }), 'runtime-lineage-result');
  }
  const identity = callOwnerMutation(db, 'upsertAgentSessionIdentity', [record.agentSessionId, {
      ctm_session_id: record.ctmSessionId,
      provider: record.provider || record.adapter,
      project_path: record.cwd,
      jsonl_path: record.jsonlPath,
      git_branch: record.branch,
      first_message: record.title,
      parent_agent_session_id: record.parentAgentSessionId,
      thread_source: record.threadSource,
  }], 'runtime-lineage-agent-identity');
  return chainOwnerMutation(identity, () => {
    const event = appendEvent();
    return chainOwnerMutation(event, (storedEvent) => ({ record, event: storedEvent }), 'runtime-lineage-result');
  }, 'runtime-lineage');
}

function _publicAgentRow(agent = {}) {
  const agentSessionId = cleanString(agent.agent_session_id || agent.agentSessionId || '', 200);
  const jsonlPath = cleanString(agent.jsonl_path || agent.jsonlPath || '', 1000);
  const match = jsonlPathMatchesAgentSessionId(jsonlPath, agentSessionId);
  return {
    agent_session_id: agentSessionId,
    ctm_session_id: cleanString(agent.ctm_session_id || agent.ctmSessionId || '', 160),
    provider: cleanString(agent.provider || '', 80),
    jsonl_path: jsonlPath,
    project_path: cleanString(agent.project_path || agent.projectPath || '', 1000),
    git_branch: cleanString(agent.git_branch || agent.gitBranch || '', 300),
    parent_agent_session_id: cleanString(agent.parent_agent_session_id || agent.parentAgentSessionId || '', 200),
    thread_source: cleanString(agent.thread_source || agent.threadSource || '', 120),
    created_at: agent.created_at || '',
    updated_at: agent.updated_at || '',
    jsonl_file_matches_agent_session_id: match,
  };
}

function buildLineageProjection({ ctmSessionId, agentSessions = [], runtimeEvents = [] } = {}) {
  const sessionId = cleanString(ctmSessionId, 160);
  const agents = (Array.isArray(agentSessions) ? agentSessions : []).map(_publicAgentRow).filter((row) => row.agent_session_id);
  const lineageEvents = (Array.isArray(runtimeEvents) ? runtimeEvents : [])
    .filter((event) => (event.type || event.event_type) === 'thread_lineage')
    .map((event) => ({
      event_id: event.eventId || event.event_id || '',
      created_at_ms: Number(event.createdAtMs || event.created_at_ms || 0) || 0,
      ...(event.payload && typeof event.payload === 'object' ? event.payload : {}),
    }));
  const ids = new Set(agents.map((agent) => agent.agent_session_id));
  const issues = [];
  for (const agent of agents) {
    if (agent.jsonl_file_matches_agent_session_id === false) {
      issues.push({
        type: 'jsonl_filename_agent_id_mismatch',
        agent_session_id: agent.agent_session_id,
        jsonl_path: agent.jsonl_path,
      });
    }
    if (agent.parent_agent_session_id && !ids.has(agent.parent_agent_session_id)) {
      issues.push({
        type: 'parent_agent_session_missing_from_ctm_mapping',
        agent_session_id: agent.agent_session_id,
        parent_agent_session_id: agent.parent_agent_session_id,
      });
    }
  }
  const children = agents
    .filter((agent) => agent.parent_agent_session_id)
    .map((agent) => ({
      agent_session_id: agent.agent_session_id,
      parent_agent_session_id: agent.parent_agent_session_id,
      thread_source: agent.thread_source,
    }));
  return {
    ctm_session_id: sessionId,
    mapping: {
      ctm_to_agent_cardinality: agents.length > 1 ? 'one_to_many' : (agents.length === 1 ? 'one_to_one' : 'none'),
      agent_session_count: agents.length,
      jsonl_filename_invariant_ok: issues.every((issue) => issue.type !== 'jsonl_filename_agent_id_mismatch'),
    },
    agent_sessions: agents,
    parent_child_edges: children,
    lineage_events: lineageEvents,
    issues,
  };
}

function lineageProjectionForSession(db, ctmSessionId, opts = {}) {
  const sessionId = cleanString(ctmSessionId, 160);
  if (!sessionId || !db) return null;
  const agentSessions = typeof db.getAgentSessions === 'function' ? db.getAgentSessions(sessionId) : [];
  const runtimeEvents = typeof db.listRuntimeEvents === 'function'
    ? db.listRuntimeEvents(sessionId, { limit: opts.limit || 1000 })
    : [];
  return buildLineageProjection({ ctmSessionId: sessionId, agentSessions, runtimeEvents });
}

module.exports = {
  jsonlPathMatchesAgentSessionId,
  normalizeLineageRecord,
  publicLineageRecord,
  recordRuntimeLineage,
  buildLineageProjection,
  lineageProjectionForSession,
};

'use strict';

// The runtime_tasks
// SELECT + row-parse that db.js's listRuntimeTasks/getRuntimeTask use, factored out so
// workers/read-pool-worker.js's 'readRuntimeTasks' op can run the identical query against its
// own readonly connection instead of duplicating the SQL/parse and risking drift. Pure/
// dependency-free: takes a `db` handle (better-sqlite3-shaped: .prepare(sql).all(...)/.get(...))
// as an argument rather than importing one.

function parseRuntimeTaskRow(row) {
  if (!row) return null;
  return {
    taskId: row.task_id,
    task_id: row.task_id,
    ctmSessionId: row.ctm_session_id,
    ctm_session_id: row.ctm_session_id,
    originInstanceId: row.origin_instance_id || '',
    origin_instance_id: row.origin_instance_id || '',
    agentSessionId: row.agent_session_id || '',
    agent_session_id: row.agent_session_id || '',
    turnId: row.turn_id || '',
    turn_id: row.turn_id || '',
    kind: row.kind || 'task',
    label: '',
    status: row.status || 'running',
    foregroundState: row.foreground_state || 'foreground',
    foreground_state: row.foreground_state || 'foreground',
    provider: row.provider || '',
    model: row.model || '',
    toolName: '',
    tool_name: '',
    summary: '',
    inputPreview: '',
    input_preview: '',
    outputRef: '',
    output_ref: '',
    controlCaps: [],
    control_caps: [],
    workerScope: row.worker_scope || '',
    worker_scope: row.worker_scope || '',
    startedAt: Number(row.started_at || 0),
    started_at: Number(row.started_at || 0),
    updatedAt: Number(row.updated_at || 0),
    updated_at: Number(row.updated_at || 0),
    completedAt: Number(row.completed_at || 0),
    completed_at: Number(row.completed_at || 0),
    metadata: {},
    metadata_json: '{}',
  };
}

const LIST_RUNTIME_TASKS_SQL_SINCE = `
  SELECT * FROM runtime_tasks
   WHERE ctm_session_id = ?
     AND (completed_at = 0 OR completed_at >= ?)
   ORDER BY CASE WHEN status IN ('running','queued','stopping') THEN 0 ELSE 1 END,
            updated_at DESC
   LIMIT ?
`;

const LIST_RUNTIME_TASKS_SQL_ALL = `
  SELECT * FROM runtime_tasks
   WHERE ctm_session_id = ?
   ORDER BY CASE WHEN status IN ('running','queued','stopping') THEN 0 ELSE 1 END,
            updated_at DESC
   LIMIT ?
`;

// Same clamp db.js's listRuntimeTasks applies.
function clampRuntimeTaskLimit(limit) {
  return Math.max(1, Math.min(Number(limit) || 80, 500));
}

function listRuntimeTasksFromDb(db, ctmSessionId, { includeCompletedSince = 0, limit = 80 } = {}) {
  const cleanSessionId = String(ctmSessionId || '').trim();
  if (!cleanSessionId || !db) return [];
  const cap = clampRuntimeTaskLimit(limit);
  const since = Math.max(0, Number(includeCompletedSince || 0) || 0);
  const rows = since
    ? db.prepare(LIST_RUNTIME_TASKS_SQL_SINCE).all(cleanSessionId, since, cap)
    : db.prepare(LIST_RUNTIME_TASKS_SQL_ALL).all(cleanSessionId, cap);
  return rows.map(parseRuntimeTaskRow).filter(Boolean);
}

module.exports = {
  parseRuntimeTaskRow,
  listRuntimeTasksFromDb,
  clampRuntimeTaskLimit,
  LIST_RUNTIME_TASKS_SQL_SINCE,
  LIST_RUNTIME_TASKS_SQL_ALL,
};

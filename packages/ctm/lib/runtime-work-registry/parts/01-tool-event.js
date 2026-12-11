'use strict';
const S = require('../state');
const MAX_SNAPSHOT_TASKS = 80;



function nowDefault() {
  return Date.now();
}

function cleanText(value, max = 240) {
  return String(value == null ? '' : value)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function stableJsonPreview(value, max = 500) {
  if (value == null || value === '') return '';
  if (typeof value === 'string') return cleanText(value, max);
  try {
    return cleanText(JSON.stringify(value), max);
  } catch {
    return cleanText(String(value), max);
  }
}

function toolEventName(event = {}) {
  return cleanText(S.TS.toolEventName(event) || event.skill || 'tool', 80) || 'tool';
}

function toolEventId(event = {}, name = '') {
  return cleanText(S.TS.toolEventId(event) || name || 'tool', 120);
}

function kindForTool(name) {
  const clean = String(name || '').toLowerCase();
  if (/shell|bash|command|terminal|exec/.test(clean)) return 'shell';
  if (/skill/.test(clean)) return 'skill';
  if (/agent|subagent|worker/.test(clean)) return 'agent';
  return 'tool';
}

function taskPublicShape(task) {
  return {
    taskId: task.taskId,
    ctmSessionId: task.ctmSessionId,
    agentSessionId: task.agentSessionId || '',
    originInstanceId: task.originInstanceId || task.origin_instance_id || '',
    origin_instance_id: task.originInstanceId || task.origin_instance_id || '',
    turnId: task.turnId || '',
    kind: task.kind || 'task',
    label: task.label || '',
    status: task.status || 'running',
    foregroundState: task.foregroundState || 'foreground',
    provider: task.provider || '',
    model: task.model || '',
    toolName: task.toolName || '',
    summary: task.summary || '',
    inputPreview: task.inputPreview || '',
    outputRef: task.outputRef || '',
    controlCaps: Array.isArray(task.controlCaps) ? task.controlCaps.slice(0, 8) : [],
    workerScope: task.workerScope || '',
    startedAt: Number(task.startedAt || 0),
    updatedAt: Number(task.updatedAt || 0),
    completedAt: Number(task.completedAt || 0),
    metadata: task.metadata && typeof task.metadata === 'object' ? task.metadata : {},
  };
}

function normalizeDbTask(row) {
  if (!row) return null;
  return {
    taskId: row.taskId || row.task_id,
    ctmSessionId: row.ctmSessionId || row.ctm_session_id,
    agentSessionId: row.agentSessionId || row.agent_session_id || '',
    originInstanceId: row.originInstanceId || row.origin_instance_id || '',
    origin_instance_id: row.originInstanceId || row.origin_instance_id || '',
    turnId: row.turnId || row.turn_id || '',
    kind: row.kind || 'task',
    label: row.label || '',
    status: row.status || 'running',
    foregroundState: row.foregroundState || row.foreground_state || 'foreground',
    provider: row.provider || '',
    model: row.model || '',
    toolName: row.toolName || row.tool_name || '',
    summary: row.summary || '',
    inputPreview: row.inputPreview || row.input_preview || '',
    outputRef: row.outputRef || row.output_ref || '',
    controlCaps: Array.isArray(row.controlCaps) ? row.controlCaps : (Array.isArray(row.control_caps) ? row.control_caps : []),
    workerScope: row.workerScope || row.worker_scope || '',
    startedAt: Number(row.startedAt || row.started_at || 0),
    updatedAt: Number(row.updatedAt || row.updated_at || 0),
    completedAt: Number(row.completedAt || row.completed_at || 0),
    metadata: row.metadata && typeof row.metadata === 'object' ? row.metadata : {},
  };
}

function publicTaskWithStaleActiveGuard(task, now = Date.now()) {
  if (!task || !S.ACTIVE_STATUSES.has(task.status)) return taskPublicShape(task);
  if (task.status === 'awaiting_permission') return taskPublicShape(task);
  const updatedAt = Number(task.updatedAt || task.startedAt || 0) || 0;
  const staleAfterMs = task.status === 'stopping' ? S.STOPPING_STALE_MS : S.ACTIVE_TASK_STALE_MS;
  if (!updatedAt || (now - updatedAt) <= staleAfterMs) return taskPublicShape(task);
  return taskPublicShape({
    ...task,
    status: 'stopped',
    foregroundState: 'background',
    completedAt: updatedAt,
    summary: task.summary || 'Stale running marker; terminal state is authoritative.',
    metadata: {
      ...(task.metadata || {}),
      staleActiveMarker: true,
      staleAfterMs,
    },
  });
}

function buildRuntimeWorkSnapshot(sessionId, taskRows, { queue = null, now = Date.now() } = {}) {
  const cleanSessionId = String(sessionId || '').trim();
  const tasks = (Array.isArray(taskRows) ? taskRows : [])
    .map(normalizeDbTask)
    .filter((task) => task && (S.ACTIVE_STATUSES.has(task.status) || !task.completedAt || now - task.completedAt <= S.RECENT_COMPLETED_MS))
    .sort((a, b) => {
      const awaitDelta = (b.status === 'awaiting_permission' ? 1 : 0) - (a.status === 'awaiting_permission' ? 1 : 0);
      if (awaitDelta) return awaitDelta;
      const activeDelta = (S.ACTIVE_STATUSES.has(b.status) ? 1 : 0) - (S.ACTIVE_STATUSES.has(a.status) ? 1 : 0);
      if (activeDelta) return activeDelta;
      return Number(b.updatedAt || 0) - Number(a.updatedAt || 0);
    })
    .slice(0, MAX_SNAPSHOT_TASKS)
    .map((task) => publicTaskWithStaleActiveGuard(task, now));
  const counts = tasks.reduce((acc, task) => {
    const running = S.ACTIVE_STATUSES.has(task.status) && task.status !== 'awaiting_permission';
    if (task.status === 'awaiting_permission') acc.awaitingPermission += 1;
    if (running) acc.running += 1;
    if (task.kind === 'shell' && running) acc.shells += 1;
    if (task.kind === 'agent' && running) acc.agents += 1;
    if (task.kind === 'tool' && running) acc.tools += 1;
    if (task.kind === 'skill' && running) acc.skills += 1;
    return acc;
  }, { running: 0, shells: 0, agents: 0, tools: 0, skills: 0, queued: 0, awaitingPermission: 0 });
  if (queue && Array.isArray(queue.items)) {
    counts.queued = queue.items.filter((item) => !/^(sent|skipped)$/i.test(String(item?.status || 'pending'))).length;
  }
  const activeTasks = tasks.filter((task) => S.ACTIVE_STATUSES.has(task.status));
  // The browser sends
  // the CTM session id as codingRunId, but Memda's CodingRunController keys
  // activeRuns/inputQueues by the per-turn runtimeTurnId (server.js resolves it
  // via resolveMemdaRuntimeTurnId and passes it as turnId into every
  // startTurn/applyMemdaProgress call above). Surface it here so the client can
  // steer() with the id Memda actually recognizes instead of missing every time.
  // Prefer the 'turn' task's turnId (present for the whole life of the turn);
  // fall back to any other active task's turnId in case the turn task itself
  // already rolled off (e.g. mid-tool-call snapshot races).
  const turnTask = activeTasks.find((task) => task.kind === 'turn' && task.turnId) || activeTasks.find((task) => task.turnId) || null;
  return {
    sessionId: cleanSessionId,
    updatedAt: now,
    runtimeTurnId: (turnTask && turnTask.turnId) || '',
    tasks,
    active: activeTasks,
    recent: tasks.filter((task) => !S.ACTIVE_STATUSES.has(task.status)),
    counts,
    isolation: {
      owner: 'ctm-runtime-work-registry',
      outputPolicy: 'metadata-only',
    },
  };
}

function createRuntimeWorkRegistry(options) {
  return new S.RuntimeWorkRegistry(options);
}
exports.nowDefault = nowDefault;
exports.cleanText = cleanText;
exports.stableJsonPreview = stableJsonPreview;
exports.toolEventName = toolEventName;
exports.toolEventId = toolEventId;
exports.kindForTool = kindForTool;
exports.taskPublicShape = taskPublicShape;
exports.normalizeDbTask = normalizeDbTask;
exports.publicTaskWithStaleActiveGuard = publicTaskWithStaleActiveGuard;
exports.buildRuntimeWorkSnapshot = buildRuntimeWorkSnapshot;
exports.createRuntimeWorkRegistry = createRuntimeWorkRegistry;

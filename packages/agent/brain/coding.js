'use strict';

const { randomUUID: uuidv4 } = require('node:crypto');

// Extracted from brain.js (slice 3).
// Coding-agent sessions/shadow-results/model-task-scores/training-runs/promotion
// domain. Byte-identical bodies to the original brain.js copy; getDb and
// getEvaluationDaysCutoff (from brain/models.js) are injected via
// createCodingModule(deps) -- no second db singleton.
function createCodingModule({ getDb, getEvaluationDaysCutoff, _conversationArtifactProvenance, registerPromptArtifactProvenance }) {
let turnLedgerDb = null;
let turnLedgerStore = null;
let agentRunShadowDb = null;
let agentRunShadowStore = null;

function getTurnLedgerStore() {
  const db = getDb();
  if (!turnLedgerStore || turnLedgerDb !== db) {
    turnLedgerDb = db;
    turnLedgerStore = require('../coding/turn-ledger/store').createTurnLedgerStore({
      db,
      idFactory: uuidv4,
    });
  }
  return turnLedgerStore;
}

function appendTurnLedgerEvent(event) {
  return getTurnLedgerStore().appendEvent(event);
}

function getTurnLedgerSnapshot(sessionId, turnId) {
  return getTurnLedgerStore().getSnapshot(sessionId, turnId);
}

function listTurnLedgerEvents(sessionId, turnId, options) {
  return getTurnLedgerStore().listEvents(sessionId, turnId, options);
}

function listTurnLedgerOutbox(options) {
  return getTurnLedgerStore().listPendingOutbox(options);
}

function markTurnLedgerOutboxDelivered(eventId, destination) {
  return getTurnLedgerStore().markOutboxDelivered(eventId, destination);
}

function recordTurnLedgerOutboxFailure(eventId, destination, error) {
  return getTurnLedgerStore().recordOutboxFailure(eventId, destination, error);
}

function acknowledgeTurnLedgerOutboxThrough(sessionId, turnId, seq, destination) {
  return getTurnLedgerStore().acknowledgeOutboxThrough(sessionId, turnId, seq, destination);
}

function auditTurnLedger(options) {
  return require('../coding/turn-ledger/audit').auditTurnLedger(getDb(), options);
}

function getAgentRunShadowStore() {
  const db = getDb();
  if (!agentRunShadowStore || agentRunShadowDb !== db) {
    agentRunShadowDb = db;
    agentRunShadowStore = require('../runtime/agent-run-shadow-evidence')
      .createAgentRunShadowEvidenceStore({ db });
  }
  return agentRunShadowStore;
}

function appendAgentRunShadowObservation(observation) {
  return getAgentRunShadowStore().append(observation);
}

function getAgentRunCutoverReadiness(authority, options) {
  return getAgentRunShadowStore().readiness(authority, options);
}

function pruneAgentRunShadowObservations(options) {
  return getAgentRunShadowStore().prune(options);
}
// -- Harvest State --

function getHarvestState(source) {
  return getDb().prepare('SELECT * FROM harvest_state WHERE source = ?').get(source) || null;
}

function updateHarvestState(source, data) {
  getDb().prepare(`
    INSERT INTO harvest_state (source, last_processed_at, last_session_id, total_harvested, updated_at)
    VALUES (?, ?, ?, ?, datetime('now'))
    ON CONFLICT(source) DO UPDATE SET
      last_processed_at = excluded.last_processed_at,
      last_session_id = excluded.last_session_id,
      total_harvested = harvest_state.total_harvested + excluded.total_harvested,
      updated_at = datetime('now')
  `).run(source, data.lastProcessedAt || null, data.lastSessionId || null, data.totalHarvested || 0);
}

// -- Coding Agent Sessions --

function insertCodingSession(session) {
  const id = session.id || uuidv4();
  const db = getDb();
  const provenance = _conversationArtifactProvenance(db, session.session_id, session.provenance, {
    artifactStore: 'coding_agent_sessions', artifactType: 'coding_session', artifactId: id,
  });
  const write = () => {
    db.prepare(`
      INSERT OR IGNORE INTO coding_agent_sessions
        (id, session_id, prompt, turns, git_committed, significance_score,
         benchmark_generated, classified_type, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      session.session_id || '',
      session.prompt || '',
      session.turns || 0,
      session.git_committed ? 1 : 0,
      session.significance_score || 0,
      session.benchmark_generated ? 1 : 0,
      session.classified_type || 'unknown',
      session.created_at || new Date().toISOString(),
    );
    if (provenance) registerPromptArtifactProvenance(provenance);
  };
  if (provenance && !db.inTransaction) db.transaction(write).immediate();
  else write();
  return id;
}

function getCodingSessions({ minSignificance, type, limit } = {}) {
  let sql = 'SELECT * FROM coding_agent_sessions WHERE 1=1';
  const params = [];
  if (minSignificance != null) {
    sql += ' AND significance_score >= ?';
    params.push(minSignificance);
  }
  if (type) {
    sql += ' AND classified_type = ?';
    params.push(type);
  }
  sql += ' ORDER BY significance_score DESC';
  if (limit) {
    sql += ' LIMIT ?';
    params.push(limit);
  }
  const rows = getDb().prepare(sql).all(...params);
  // Parse JSON fields
  return rows.map(r => ({
    ...r,
    tool_calls: [],
    files_modified: [],
    git_diff: null,
    git_committed: !!r.git_committed,
    benchmark_generated: !!r.benchmark_generated,
  }));
}

function markBenchmarkGenerated(id) {
  getDb().prepare('UPDATE coding_agent_sessions SET benchmark_generated = 1 WHERE id = ?').run(id);
}

// -- Shadow Results --

function insertShadowResult(result) {
  const id = result.id || uuidv4();
  const db = getDb();
  const provenance = _conversationArtifactProvenance(db, result.sessionId, result.provenance, {
    artifactStore: 'shadow_results', artifactType: 'shadow_result', artifactId: id,
  });
  const write = () => {
    db.prepare(`
      INSERT INTO shadow_results (id, session_id, task_type, prompt, primary_response, primary_model, primary_latency_ms,
        shadow_response, shadow_model, shadow_latency_ms, input_tokens, output_tokens, gen_tok_per_sec, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    `).run(id, result.sessionId || null, result.taskType, result.prompt,
      result.primaryResponse || null, result.primaryModel || null, result.primaryLatencyMs || null,
      result.shadowResponse || null, result.shadowModel || null, result.shadowLatencyMs || null,
      result.inputTokens || null, result.outputTokens || null, result.genTokPerSec || null);
    if (provenance) registerPromptArtifactProvenance(provenance);
  };
  if (provenance && !db.inTransaction) db.transaction(write).immediate();
  else write();
  return id;
}

function getShadowResults({ taskType, model, evaluated, limit, view } = {}) {
  const meta = view === 'meta';
  const columns = meta
    ? `id, session_id, task_type, primary_model, primary_latency_ms, shadow_model,
      shadow_latency_ms, primary_score, shadow_score, eval_method, judge_model,
      evaluated_at, input_tokens, output_tokens, gen_tok_per_sec, created_at`
    : '*';
  let sql = `SELECT ${columns} FROM shadow_results WHERE 1=1`;
  const params = [];
  if (taskType) { sql += ' AND task_type = ?'; params.push(taskType); }
  if (model) { sql += ' AND shadow_model = ?'; params.push(model); }
  if (evaluated === true) { sql += ' AND evaluated_at IS NOT NULL'; }
  if (evaluated === false) { sql += ' AND evaluated_at IS NULL'; }
  sql += ' ORDER BY created_at DESC';
  if (meta) {
    const boundedLimit = Math.min(Math.max(Number(limit) || 200, 1), 500);
    sql += ' LIMIT ?';
    params.push(boundedLimit + 1);
    const rows = getDb().prepare(sql).all(...params);
    if (rows.length <= boundedLimit) return rows;
    const data = rows.slice(0, boundedLimit);
    if (data[0]) data[0] = { ...data[0], truncated: true, collection_truncated: true };
    return data;
  }
  if (limit) { sql += ' LIMIT ?'; params.push(limit); }
  return getDb().prepare(sql).all(...params);
}

function updateShadowResultEval(id, { primaryScore, shadowScore, evalMethod, judgeModel }) {
  getDb().prepare(`
    UPDATE shadow_results SET
      primary_score = ?, shadow_score = ?, eval_method = ?,
      judge_model = ?, evaluated_at = datetime('now')
    WHERE id = ?
  `).run(primaryScore ?? null, shadowScore ?? null, evalMethod || null,
    judgeModel || null, id);
}

// -- Model Task Scores --

function getModelTaskScores(taskType) {
  let sql = 'SELECT * FROM model_task_scores';
  const params = [];
  if (taskType) { sql += ' WHERE task_type = ?'; params.push(taskType); }
  sql += ' ORDER BY avg_score DESC';
  return getDb().prepare(sql).all(...params);
}

function upsertModelTaskScore(model, taskType, stats) {
  const id = `${model}::${taskType}`;
  getDb().prepare(`
    INSERT INTO model_task_scores (id, model, provider, task_type, total_evals, avg_score,
      win_count, strong_win_count, avg_latency_ms, score_7d, score_30d, trend,
      rollout_pct, last_eval_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(model, task_type) DO UPDATE SET
      provider = excluded.provider,
      total_evals = excluded.total_evals,
      avg_score = excluded.avg_score,
      win_count = excluded.win_count,
      strong_win_count = excluded.strong_win_count,
      avg_latency_ms = excluded.avg_latency_ms,
      score_7d = excluded.score_7d,
      score_30d = excluded.score_30d,
      trend = excluded.trend,
      rollout_pct = COALESCE(excluded.rollout_pct, model_task_scores.rollout_pct),
      last_eval_at = excluded.last_eval_at,
      updated_at = datetime('now')
  `).run(id, model, stats.provider || 'unknown', taskType,
    stats.totalEvals || 0, stats.avgScore || 0,
    stats.winCount || 0, stats.strongWinCount || 0,
    stats.avgLatencyMs || 0, stats.score7d ?? null, stats.score30d ?? null,
    stats.trend || null, stats.rolloutPct ?? null, stats.lastEvalAt || null);
}

// -- Training Runs --

function insertTrainingRun(run) {
  const id = run.id || uuidv4();
  getDb().prepare(`
    INSERT INTO training_runs (id, model_name, base_model, data_path, sample_count, hyperparams,
      status, samples_by_source, samples_by_task, quality_distribution, started_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
  `).run(id, run.modelName, run.baseModel, run.dataPath || null,
    run.sampleCount || null,
    run.hyperparams ? JSON.stringify(run.hyperparams) : null,
    run.status || 'pending',
    run.samplesBySource ? JSON.stringify(run.samplesBySource) : null,
    run.samplesByTask ? JSON.stringify(run.samplesByTask) : null,
    run.qualityDistribution ? JSON.stringify(run.qualityDistribution) : null,
    run.startedAt || null);
  return id;
}

function updateTrainingRun(id, updates) {
  const fields = [];
  const params = [];
  if (updates.status !== undefined) { fields.push('status = ?'); params.push(updates.status); }
  if (updates.finalLoss !== undefined) { fields.push('final_loss = ?'); params.push(updates.finalLoss); }
  if (updates.durationMs !== undefined) { fields.push('duration_ms = ?'); params.push(updates.durationMs); }
  if (updates.deployedToOllama !== undefined) { fields.push('deployed_to_ollama = ?'); params.push(updates.deployedToOllama ? 1 : 0); }
  if (updates.deployedModelName !== undefined) { fields.push('deployed_model_name = ?'); params.push(updates.deployedModelName); }
  if (updates.completedAt !== undefined) { fields.push('completed_at = ?'); params.push(updates.completedAt); }
  if (fields.length === 0) return;
  getDb().prepare(`UPDATE training_runs SET ${fields.join(', ')} WHERE id = ?`).run(...params, id);
}

function getTrainingRuns({ status, limit } = {}) {
  let sql = 'SELECT * FROM training_runs';
  const params = [];
  if (status) { sql += ' WHERE status = ?'; params.push(status); }
  sql += ' ORDER BY created_at DESC';
  if (limit) { sql += ' LIMIT ?'; params.push(limit); }
  return getDb().prepare(sql).all(...params);
}

// -- Evaluation Timeline (for sparklines) --

function getModelEvaluationTimeline(modelRegistryId, days = 30) {
  const cutoff = getEvaluationDaysCutoff(days);
  let where = 'model_registry_id = ?';
  const params = [modelRegistryId];
  if (cutoff) {
    where += ' AND created_at >= ?';
    params.push(cutoff);
  }
  return getDb().prepare(`
    SELECT DATE(created_at) AS day, AVG(quality_score) AS avg_quality, COUNT(*) AS evals
    FROM model_evaluations
    WHERE ${where}
    GROUP BY DATE(created_at)
    ORDER BY day
  `).all(...params);
}

// -- Promotion Activity Log --

function getPromotionActivityLog(limit = 20) {
  return getDb().prepare(`
    SELECT * FROM (
      SELECT *,
        CASE
          WHEN avg_score >= 0.8 AND total_evals >= 50 THEN 'promote'
          WHEN avg_score < 0.5 AND total_evals >= 30 THEN 'demote'
          WHEN avg_score >= 0.5 AND avg_score < 0.65 AND total_evals >= 30 THEN 'warning'
          ELSE 'stable'
        END AS computed_status
      FROM model_task_scores
    ) WHERE computed_status != 'stable'
    ORDER BY updated_at DESC
    LIMIT ?
  `).all(limit);
}

// -- Shadow Results for Review --

function getShadowResultsForReview({ verdict, model, taskType, dateFrom, dateTo, page, pageSize } = {}) {
  const limit = pageSize || 20;
  const offset = ((page || 1) - 1) * limit;
  let where = 'WHERE evaluated_at IS NOT NULL';
  const params = [];
  if (verdict === 'accept') { where += ' AND shadow_score >= 0.7'; }
  else if (verdict === 'refine') { where += ' AND shadow_score < 0.7'; }
  if (model) { where += ' AND shadow_model = ?'; params.push(model); }
  if (taskType) { where += ' AND task_type = ?'; params.push(taskType); }
  if (dateFrom) { where += ' AND created_at >= ?'; params.push(dateFrom); }
  if (dateTo) { where += ' AND created_at <= ?'; params.push(dateTo); }

  // Get total count
  const countRow = getDb().prepare(`SELECT COUNT(*) AS total FROM shadow_results ${where}`).get(...params);

  const rows = getDb().prepare(`SELECT * FROM shadow_results ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);

  return { results: rows, total: countRow ? countRow.total : 0, page: page || 1, pageSize: limit };
}

// -- Promotion Candidates --

function getShadowResultById(id) {
  return getDb().prepare('SELECT * FROM shadow_results WHERE id = ?').get(id);
}

function getModelWinRates() {
  return getDb().prepare(`
    SELECT shadow_model, task_type,
      COUNT(*) as total,
      SUM(CASE WHEN shadow_score > primary_score THEN 1 ELSE 0 END) as wins,
      SUM(CASE WHEN shadow_score >= primary_score - 0.1 THEN 1 ELSE 0 END) as competitive
    FROM shadow_results
    WHERE evaluated_at IS NOT NULL AND primary_score IS NOT NULL AND shadow_score IS NOT NULL
    GROUP BY shadow_model, task_type
  `).all();
}

function getModelWinRatesForModel(model) {
  return getDb().prepare(`
    SELECT shadow_model, task_type,
      COUNT(*) as total,
      SUM(CASE WHEN shadow_score > primary_score THEN 1 ELSE 0 END) as wins,
      SUM(CASE WHEN shadow_score >= primary_score - 0.1 THEN 1 ELSE 0 END) as competitive,
      AVG(shadow_score) as avg_shadow_score,
      AVG(primary_score) as avg_primary_score
    FROM shadow_results
    WHERE evaluated_at IS NOT NULL AND primary_score IS NOT NULL AND shadow_score IS NOT NULL
      AND shadow_model = ?
    GROUP BY shadow_model, task_type
  `).all(model);
}

function getBestWorstExamples(model, taskType) {
  const best = getDb().prepare(`
    SELECT id, prompt, shadow_score, primary_score, created_at
    FROM shadow_results
    WHERE evaluated_at IS NOT NULL AND shadow_model = ? AND task_type = ?
      AND shadow_score IS NOT NULL
    ORDER BY shadow_score DESC LIMIT 1
  `).get(model, taskType);
  const worst = getDb().prepare(`
    SELECT id, prompt, shadow_score, primary_score, created_at
    FROM shadow_results
    WHERE evaluated_at IS NOT NULL AND shadow_model = ? AND task_type = ?
      AND shadow_score IS NOT NULL
    ORDER BY shadow_score ASC LIMIT 1
  `).get(model, taskType);
  return { best, worst };
}

function getPromotionCandidates() {
  return getDb().prepare(`
    SELECT * FROM model_task_scores
    WHERE total_evals >= 50
      AND avg_score >= 0.75
      AND CAST(win_count AS REAL) / CASE WHEN total_evals = 0 THEN 1 ELSE total_evals END >= 0.6
      AND (trend = 'improving' OR trend = 'stable')
      AND rollout_pct < 1.0
    ORDER BY avg_score DESC
  `).all();
}

  return {
    appendAgentRunShadowObservation,
    appendTurnLedgerEvent,
    acknowledgeTurnLedgerOutboxThrough,
    auditTurnLedger,
    getBestWorstExamples,
    getAgentRunCutoverReadiness,
    getCodingSessions,
    getHarvestState,
    getModelEvaluationTimeline,
    getModelTaskScores,
    getModelWinRates,
    getModelWinRatesForModel,
    getPromotionActivityLog,
    getPromotionCandidates,
    getShadowResultById,
    getShadowResults,
    getShadowResultsForReview,
    getTrainingRuns,
    getTurnLedgerSnapshot,
    insertCodingSession,
    insertShadowResult,
    insertTrainingRun,
    markBenchmarkGenerated,
    listTurnLedgerEvents,
    listTurnLedgerOutbox,
    markTurnLedgerOutboxDelivered,
    recordTurnLedgerOutboxFailure,
    pruneAgentRunShadowObservations,
    updateHarvestState,
    updateShadowResultEval,
    updateTrainingRun,
    upsertModelTaskScore,
  };
}

module.exports = createCodingModule;

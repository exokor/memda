const S = require('../state');
const syncOutbox = require('./01-sync-outbox');
const writeLock = require('./03-write-lock');
const migrateTo = require('./05-migrate-to');
const currentHosted = require('./06-current-hosted');
const recordSync = require('./14-record-sync');


function _queryActiveApprovalAiRefinementRules(pid) {
  return writeLock.getDomainDb('telemetry').prepare(`
    SELECT *
    FROM approval_ai_refinement_rules
    WHERE status = 'active'
      AND (provider_id = ? OR provider_id = '')
    ORDER BY CASE WHEN provider_id = ? THEN 0 ELSE 1 END, updated_at DESC
    LIMIT 50
  `).all(pid, pid);
}
function findActiveApprovalAiRefinementRules(providerId) {
  const pid = String(providerId || '');
  if (S._APPROVAL_RULES_CACHE_MS <= 0) return _queryActiveApprovalAiRefinementRules(pid);
  const e = S._activeApprovalRulesCache.get(pid);
  if (e && (Date.now() - e.at) < S._APPROVAL_RULES_CACHE_MS) return e.rows;
  const rows = _queryActiveApprovalAiRefinementRules(pid);
  S._activeApprovalRulesCache.set(pid, { at: Date.now(), rows });
  return rows;
}

function saveApprovalAiRefinementWarning(row = {}) {
  const fingerprint = String(row.fingerprint || '').trim();
  if (!fingerprint) throw new Error('approval AI refinement warning fingerprint is required');
  const d = writeLock.getDomainDb('telemetry');
  const existing = d.prepare(`
    SELECT * FROM approval_ai_refinement_warnings
    WHERE fingerprint = ? AND status = 'open'
    ORDER BY id DESC
    LIMIT 1
  `).get(fingerprint);
  const next = {
    session_id: row.sessionId ?? row.session_id ?? existing?.session_id ?? '',
    provider_id: row.providerId ?? row.provider_id ?? existing?.provider_id ?? '',
    severity: row.severity ?? existing?.severity ?? 'warning',
    status: row.status ?? existing?.status ?? 'open',
    title: row.title ?? existing?.title ?? 'AI approval refinement needs attention',
    message: row.message ?? existing?.message ?? '',
    evidence: row.evidence ?? existing?.evidence ?? '',
  };
  if (existing) {
    d.prepare(`
      UPDATE approval_ai_refinement_warnings
      SET session_id = ?,
          provider_id = ?,
          severity = ?,
          status = ?,
          title = ?,
          message = ?,
          evidence = ?,
          updated_at = datetime('now'),
          resolved_at = CASE WHEN ? != 'open' THEN datetime('now') ELSE resolved_at END
      WHERE id = ?
    `).run(
      next.session_id,
      next.provider_id,
      next.severity,
      next.status,
      next.title,
      String(next.message || '').slice(0, 2000),
      String(next.evidence || '').slice(-4000),
      next.status,
      existing.id,
    );
    return d.prepare('SELECT * FROM approval_ai_refinement_warnings WHERE id = ?').get(existing.id);
  }
  const result = d.prepare(`
    INSERT INTO approval_ai_refinement_warnings (
      fingerprint,
      session_id,
      provider_id,
      severity,
      status,
      title,
      message,
      evidence
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    fingerprint,
    next.session_id,
    next.provider_id,
    next.severity,
    next.status,
    next.title,
    String(next.message || '').slice(0, 2000),
    String(next.evidence || '').slice(-4000),
  );
  return d.prepare('SELECT * FROM approval_ai_refinement_warnings WHERE id = ?').get(result.lastInsertRowid);
}

function listApprovalAiRefinementWarnings({ limit = 50, status = 'open', sessionId } = {}) {
  let sql = 'SELECT * FROM approval_ai_refinement_warnings WHERE 1=1';
  const params = [];
  if (status) { sql += ' AND status = ?'; params.push(status); }
  if (sessionId) { sql += ' AND session_id = ?'; params.push(sessionId); }
  sql += ' ORDER BY updated_at DESC LIMIT ?';
  params.push(Math.max(1, Math.min(500, Number(limit) || 50)));
  return writeLock.getDomainDb('telemetry').prepare(sql).all(...params);
}

// --- Code Reviews CRUD ---
function createReview({ session_id, project_path, base_ref, review_type, artifact_path, artifact_hash }) {
  const result = writeLock.getDomainDb('telemetry').prepare(
    `INSERT INTO code_reviews (session_id, project_path, review_type, artifact_path, artifact_hash, base_ref)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(
    session_id || null,
    project_path,
    review_type || 'code',
    artifact_path || '',
    artifact_hash || '',
    base_ref || '',
  );
  return result.lastInsertRowid;
}

function getReview(id) {
  const d = writeLock.getDomainDb('telemetry');
  const review = d.prepare('SELECT * FROM code_reviews WHERE id = ?').get(id);
  if (!review) return null;
  review.comments = d.prepare('SELECT * FROM review_comments WHERE review_id = ? ORDER BY file_path, line_start').all(id);
  return review;
}

function listReviews({ project_path, session_id, review_type, artifact_path, limit = 50 } = {}) {
  let sql = 'SELECT * FROM code_reviews WHERE 1=1';
  const params = [];
  if (project_path) { sql += ' AND project_path = ?'; params.push(project_path); }
  if (session_id) { sql += ' AND session_id = ?'; params.push(session_id); }
  if (review_type) { sql += ' AND review_type = ?'; params.push(review_type); }
  if (artifact_path) { sql += ' AND artifact_path = ?'; params.push(artifact_path); }
  sql += ' ORDER BY created_at DESC LIMIT ?';
  params.push(limit);
  return writeLock.getDomainDb('telemetry').prepare(sql).all(...params);
}

function updateReview(id, { status, summary, file_count, base_ref, review_type, artifact_path, artifact_hash }) {
  const sets = ["updated_at = datetime('now')"];
  const params = [];
  if (status !== undefined) {
    sets.push('status = ?'); params.push(status);
    if (status === 'submitted') { sets.push("submitted_at = datetime('now')"); }
  }
  if (summary !== undefined) { sets.push('summary = ?'); params.push(summary); }
  if (file_count !== undefined) { sets.push('file_count = ?'); params.push(file_count); }
  if (base_ref !== undefined) { sets.push('base_ref = ?'); params.push(base_ref); }
  if (review_type !== undefined) { sets.push('review_type = ?'); params.push(review_type || 'code'); }
  if (artifact_path !== undefined) { sets.push('artifact_path = ?'); params.push(artifact_path || ''); }
  if (artifact_hash !== undefined) { sets.push('artifact_hash = ?'); params.push(artifact_hash || ''); }
  params.push(id);
  writeLock.getDomainDb('telemetry').prepare(`UPDATE code_reviews SET ${sets.join(', ')} WHERE id = ?`).run(...params);
}

function deleteReview(id) {
  writeLock.getDomainDb('telemetry').prepare('DELETE FROM code_reviews WHERE id = ?').run(id);
}

function normalizeReviewCommentSeverity(severity) {
  severity = String(severity || 'comment').trim().toLowerCase();
  return S.REVIEW_COMMENT_SEVERITIES.has(severity) ? severity : 'comment';
}

function normalizeReviewCommentStatus(status) {
  status = String(status || 'open').trim().toLowerCase();
  return S.REVIEW_COMMENT_STATUSES.has(status) ? status : 'open';
}

function normalizeReviewCommentSide(side) {
  side = String(side || 'new').trim().toLowerCase();
  return S.REVIEW_COMMENT_SIDES.has(side) ? side : 'new';
}

function normalizeReviewCommentAnchor(anchorKind) {
  anchorKind = String(anchorKind || 'line').trim().toLowerCase();
  return S.REVIEW_COMMENT_ANCHORS.has(anchorKind) ? anchorKind : 'line';
}

function addReviewComment({ review_id, file_path, line_start, line_end, side, anchor_kind, block_id, body, severity, ai_generated }) {
  const d = writeLock.getDomainDb('telemetry');
  const result = d.prepare(
    `INSERT INTO review_comments (review_id, file_path, line_start, line_end, side, anchor_kind, block_id, body, severity, ai_generated)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    review_id,
    file_path,
    line_start,
    line_end || line_start,
    normalizeReviewCommentSide(side),
    normalizeReviewCommentAnchor(anchor_kind),
    String(block_id || '').slice(0, 2048),
    body,
    normalizeReviewCommentSeverity(severity),
    ai_generated ? 1 : 0,
  );
  // Update comment count
  const count = d.prepare('SELECT COUNT(*) as n FROM review_comments WHERE review_id = ?').get(review_id);
  d.prepare('UPDATE code_reviews SET comment_count = ? WHERE id = ?').run(count.n, review_id);
  return result.lastInsertRowid;
}

function updateReviewComment(id, { body, severity, status, anchor_kind, block_id, line_start, line_end }) {
  const sets = [];
  const params = [];
  if (anchor_kind !== undefined) { sets.push('anchor_kind = ?', 'block_id = ?', 'line_start = ?', 'line_end = ?'); params.push(normalizeReviewCommentAnchor(anchor_kind), String(block_id || '').slice(0, 2048), line_start, line_end || line_start); }
  if (body !== undefined) { sets.push('body = ?'); params.push(body); }
  if (severity !== undefined) { sets.push('severity = ?'); params.push(normalizeReviewCommentSeverity(severity)); }
  if (status !== undefined) { sets.push('status = ?'); params.push(normalizeReviewCommentStatus(status)); }
  if (sets.length === 0) return;
  params.push(id);
  writeLock.getDomainDb('telemetry').prepare(`UPDATE review_comments SET ${sets.join(', ')} WHERE id = ?`).run(...params);
}

function deleteReviewComment(id) {
  const d = writeLock.getDomainDb('telemetry');
  const comment = d.prepare('SELECT review_id FROM review_comments WHERE id = ?').get(id);
  d.prepare('DELETE FROM review_comments WHERE id = ?').run(id);
  if (comment) {
    const count = d.prepare('SELECT COUNT(*) as n FROM review_comments WHERE review_id = ?').get(comment.review_id);
    d.prepare('UPDATE code_reviews SET comment_count = ? WHERE id = ?').run(count.n, comment.review_id);
  }
}

function getSessionAnalysis(sessionId) {
  return writeLock.getDomainDb('telemetry').prepare('SELECT * FROM session_analyses WHERE ctm_session_id = ?').get(sessionId);
}

function getAllSessionAnalyses() {
  return writeLock.getDomainDb('telemetry').prepare('SELECT * FROM session_analyses ORDER BY analyzed_at DESC').all();
}

function getSessionAnalysisCount() {
  return writeLock.getDomainDb('telemetry').prepare('SELECT COUNT(*) as count FROM session_analyses').get().count;
}

// --- Insight Groups ---
function replaceInsightGroups(groups) {
  const d = writeLock.getDomainDb('telemetry');
  d.prepare('DELETE FROM insight_groups').run();
  const ins = d.prepare(`
    INSERT INTO insight_groups (name, description, category, is_internal, session_ids, session_count, generated_at)
    VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
  `);
  for (const g of groups) {
    ins.run(g.name, g.description || '', g.category || '', g.is_internal ? 1 : 0,
      JSON.stringify(g.session_ids || []), g.count || g.session_count || 0);
  }
}

function listInsightGroups(includeInternal) {
  if (includeInternal) return writeLock.getDomainDb('telemetry').prepare('SELECT * FROM insight_groups ORDER BY session_count DESC').all();
  return writeLock.getDomainDb('telemetry').prepare('SELECT * FROM insight_groups WHERE is_internal = 0 ORDER BY session_count DESC').all();
}

// --- Insight Skills ---
function replaceInsightSkills(skills) {
  const d = writeLock.getDomainDb('telemetry');
  d.prepare('DELETE FROM insight_skills').run();
  const ins = d.prepare(`
    INSERT INTO insight_skills (name, title, description, trigger_pattern, category, is_internal, based_on, priority, example_sessions, generated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
  `);
  for (const s of skills) {
    ins.run(s.name, s.title || '', s.description || '', s.trigger || s.trigger_pattern || '',
      s.category || '', s.is_internal ? 1 : 0, JSON.stringify(s.based_on || []),
      s.priority || 'low', JSON.stringify(s.example_sessions || []));
  }
}

function listInsightSkills(includeInternal) {
  if (includeInternal) return writeLock.getDomainDb('telemetry').prepare('SELECT * FROM insight_skills ORDER BY priority DESC').all();
  return writeLock.getDomainDb('telemetry').prepare('SELECT * FROM insight_skills WHERE is_internal = 0 ORDER BY priority DESC').all();
}

// --- Insight Recommendations ---
function replaceInsightRecommendations(recs) {
  const d = writeLock.getDomainDb('telemetry');
  d.prepare('DELETE FROM insight_recommendations').run();
  const ins = d.prepare(`
    INSERT INTO insight_recommendations (type, category, title, description, evidence, impact, actionable, generated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
  `);
  for (const r of recs) {
    ins.run(r.type, r.category || '', r.title, r.description || '',
      JSON.stringify(r.evidence || {}), r.impact || 'medium', r.actionable || '');
  }
}

function listInsightRecommendations() {
  return writeLock.getDomainDb('telemetry').prepare('SELECT * FROM insight_recommendations ORDER BY impact DESC').all();
}

// --- Analysis Runs ---
function startAnalysisRun() {
  return writeLock.getDomainDb('telemetry').prepare(`INSERT INTO analysis_runs (status) VALUES ('running')`).run().lastInsertRowid;
}

function completeAnalysisRun(id, { sessions_analyzed, sessions_skipped, status }) {
  writeLock.getDomainDb('telemetry').prepare(`UPDATE analysis_runs SET completed_at = datetime('now'), sessions_analyzed = ?, sessions_skipped = ?, status = ? WHERE id = ?`)
    .run(sessions_analyzed || 0, sessions_skipped || 0, status || 'completed', id);
}

function getLastAnalysisRun() {
  return writeLock.getDomainDb('telemetry').prepare('SELECT * FROM analysis_runs ORDER BY id DESC LIMIT 1').get();
}

// --- Full Insights Data (for API) ---
function getInsightsData(includeInternal) {
  const groups = listInsightGroups(includeInternal).map(g => ({
    ...g, session_ids: JSON.parse(g.session_ids || '[]'),
    topics: undefined, is_internal: !!g.is_internal,
  }));
  const skills = listInsightSkills(includeInternal).map(s => ({
    ...s, based_on: JSON.parse(s.based_on || '[]'),
    example_sessions: JSON.parse(s.example_sessions || '[]'),
    is_internal: !!s.is_internal,
  }));
  const recommendations = listInsightRecommendations().map(r => ({
    ...r, evidence: JSON.parse(r.evidence || '{}'),
  }));
  const sessionCount = getSessionAnalysisCount();
  const lastRun = getLastAnalysisRun();

  // Compute summary stats
  const analyses = getAllSessionAnalyses();
  const totalMessages = analyses.reduce((sum, a) => sum + (a.message_count || 0), 0);
  const avgMessages = sessionCount > 0 ? (totalMessages / sessionCount).toFixed(1) : 0;
  const categories = {};
  for (const a of analyses) {
    categories[a.category] = (categories[a.category] || 0) + 1;
  }
  const topCategory = Object.entries(categories).sort((a, b) => b[1] - a[1])[0];

  return {
    sessionCount,
    stats: {
      avgMessages: parseFloat(avgMessages),
      totalMessages,
      topCategory: topCategory ? { name: topCategory[0], count: topCategory[1] } : null,
    },
    groups, skills, recommendations,
    updatedAt: lastRun?.completed_at || null,
    lastRunStatus: lastRun?.status || null,
  };
}

// --- Session Surface Preferences ---
function _normalizeSessionSurface(value) {
  const surface = String(value || '').trim().toLowerCase();
  if (surface === 'web' || surface === 'conv' || surface === 'cli') return surface;
  throw new Error('surface must be one of web, conv, cli');
}

function _sessionSurfacePreferenceRow(row) {
  if (!row) return null;
  return {
    ctm_session_id: row.ctm_session_id,
    ctmSessionId: row.ctm_session_id,
    agent_type: row.agent_type || '',
    agentType: row.agent_type || '',
    surface: row.surface || '',
    source: row.source || 'user',
    created_at: row.created_at || '',
    updated_at: row.updated_at || '',
  };
}

function getSessionSurfacePreference(ctmSessionId) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const id = String(ctmSessionId || '').trim();
  if (!id) return null;
  const row = writeLock.getDomainDb('core').prepare(
    'SELECT * FROM session_surface_preferences WHERE ctm_session_id = ?'
  ).get(id);
  const value = _sessionSurfacePreferenceRow(row);
  S._settingsShadow.recordRead('getSessionSurfacePreference', [ctmSessionId], value, { primaryStart });
  return value;
}

function upsertSessionSurfacePreference(input = {}) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const clean = (value, max) => String(value || '').trim().slice(0, max);
  const ctmSessionId = clean(input.ctmSessionId || input.ctm_session_id || input.sessionId || input.id, 160);
  if (!ctmSessionId) throw new Error('ctmSessionId is required');
  const surface = _normalizeSessionSurface(input.surface);
  const agentType = clean(input.agentType || input.agent_type, 60);
  const source = clean(input.source || 'user', 80) || 'user';
  const d = writeLock.getDomainDb('core');
  d.prepare(
    "INSERT OR IGNORE INTO ctm_sessions (id, provider, updated_at) VALUES (?, ?, datetime('now'))"
  ).run(ctmSessionId, agentType || 'shell');
  d.prepare(`
    INSERT INTO session_surface_preferences
      (ctm_session_id, agent_type, surface, source, updated_at)
    VALUES (?, ?, ?, ?, datetime('now'))
    ON CONFLICT(ctm_session_id) DO UPDATE SET
      agent_type = excluded.agent_type,
      surface = excluded.surface,
      source = excluded.source,
      updated_at = excluded.updated_at
  `).run(ctmSessionId, agentType, surface, source);
  recordSync.flushWal();
  const row = S.withDirectShadowSuppressed(() => getSessionSurfacePreference(ctmSessionId));
  S._settingsShadow.recordWrite('upsertSessionSurfacePreference', [input], { primaryStart });
  return row;
}

function clearSessionSurfacePreference(ctmSessionId) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const id = String(ctmSessionId || '').trim();
  if (!id) return 0;
  const d = writeLock.getDomainDb('core');
  const changes = d.prepare(
    'DELETE FROM session_surface_preferences WHERE ctm_session_id = ?'
  ).run(id).changes || 0;
  if (changes) {
    recordSync.flushWal();
    S._settingsShadow.recordWrite('clearSessionSurfacePreference', [ctmSessionId], { primaryStart });
  }
  return changes;
}

// --- Session Model Preferences ---
function _canonicalSessionModelPreferenceId(modelId) {
  return String(modelId || '').trim()
    .replace(/@(default|latest)$/i, '')
    .replace(/@20\d{6}$/i, '');
}

/**
 * Schema v9: Canonicalize Memda session model aliases.
 *
 * Session model ids are provider-native model ids. UI labels such as
 * `@default`/`@latest` are route aliases and must not persist as model ids,
 * because they can bypass provider route policy and point at a stale concrete
 * provider instance.
 */
function migrateToV9() {
  return S._migrateToV9Impl({
    getDb: syncOutbox.getDb, setSchemaVersion: migrateTo.setSchemaVersion,
    tableExists: writeLock._tableExists,
    canonicalSessionModelPreferenceId: _canonicalSessionModelPreferenceId,
  });
}

function _cleanSessionModelPreferenceInput(input = {}) {
  const clean = (value, max) => String(value || '').trim().slice(0, max);
  const rawModelId = clean(input.modelId || input.model_id || input.model, 256);
  const modelId = _canonicalSessionModelPreferenceId(rawModelId);
  const aliasNormalized = !!rawModelId && modelId !== rawModelId;
  return {
    ctmSessionId: clean(input.ctmSessionId || input.ctm_session_id || input.sessionId || input.id, 160),
    agentType: clean(input.agentType || input.agent_type || 'memda', 60) || 'memda',
    providerType: clean(input.providerType || input.provider_type || input.model_provider || input.provider, 120),
    providerId: aliasNormalized ? '' : clean(input.providerId || input.provider_id, 160),
    modelId,
    registryId: aliasNormalized ? '' : clean(input.registryId || input.registry_id || input.model_registry_id, 256),
    scope: clean(input.scope || 'session', 40) || 'session',
    source: clean(input.source || 'user', 80) || 'user',
    pinned: input.pinned === false || input.pinned === 0 ? 0 : 1,
    reasoningEffort: input.reasoningEffort == null && input.reasoning_effort == null
      ? null
      : clean(input.reasoningEffort ?? input.reasoning_effort, 40).toLowerCase() || null,
  };
}

function _normalizeSmartRoutingModeForDb(value) {
  const raw = String(value || '').trim().toLowerCase().replace(/_/g, '-');
  if (raw === 'manager' || raw === 'option-4' || raw === 'option4') return 'manager';
  if (raw === 'agents' || raw === 'agent' || raw === 'option-2' || raw === 'option2') return 'agents';
  if (raw === 'mixed' || raw === 'mix' || raw === 'option-3' || raw === 'option3') return 'mixed';
  if (raw === 'models' || raw === 'model' || raw === 'auto' || raw === 'option-1' || raw === 'option1') return 'models';
  return '';
}

function _normalizeSmartRoutingAgentForDb(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (raw === 'codex' || raw === 'claude' || raw === 'memda' || raw === 'memda' || raw === 'memda') {
    return raw === 'memda' || raw === 'memda' ? 'memda' : raw;
  }
  return '';
}

function getSessionModelPreference(ctmSessionId) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const id = String(ctmSessionId || '').trim();
  if (!id) return null;
  const row = writeLock.getDomainDb('core').prepare(
    'SELECT * FROM session_model_preferences WHERE ctm_session_id = ?'
  ).get(id);
  const value = row ? {
    ctm_session_id: row.ctm_session_id,
    ctmSessionId: row.ctm_session_id,
    agent_type: row.agent_type || 'memda',
    agentType: row.agent_type || 'memda',
    provider_type: row.provider_type || '',
    providerType: row.provider_type || '',
    provider_id: row.provider_id || '',
    providerId: row.provider_id || '',
    model_id: row.model_id || '',
    modelId: row.model_id || '',
    registry_id: row.registry_id || '',
    registryId: row.registry_id || '',
    scope: row.scope || 'session',
    source: row.source || 'user',
    pinned: row.pinned !== 0,
    reasoning_effort: row.reasoning_effort || null,
    reasoningEffort: row.reasoning_effort || null,
    smart_routing_mode: row.smart_routing_mode || '',
    smartRoutingMode: row.smart_routing_mode || '',
    smart_routing_agent_filter: row.smart_routing_agent_filter || '',
    smartRoutingAgentFilter: row.smart_routing_agent_filter || '',
    smart_routing_updated_at: row.smart_routing_updated_at || '',
    smartRoutingUpdatedAt: row.smart_routing_updated_at || '',
    created_at: row.created_at || '',
    updated_at: row.updated_at || '',
  } : null;
  S._settingsShadow.recordRead('getSessionModelPreference', [ctmSessionId], value, { primaryStart });
  return value;
}

function upsertSessionSmartRoutingPreference(input = {}) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const clean = (value, max) => String(value || '').trim().slice(0, max);
  const ctmSessionId = clean(input.ctmSessionId || input.ctm_session_id || input.sessionId || input.id, 160);
  if (!ctmSessionId) throw new Error('ctmSessionId is required');
  const mode = _normalizeSmartRoutingModeForDb(
    input.smartRoutingMode
    || input.smart_routing_mode
    || input.mode
    || (input.smartRouting && input.smartRouting.mode)
    || (input.smart_routing && input.smart_routing.mode)
    || ''
  );
  const agentFilter = _normalizeSmartRoutingAgentForDb(
    input.smartRoutingAgentFilter
    || input.smartRoutingAgentType
    || input.smart_routing_agent_filter
    || input.routingAgentType
    || input.routing_agent_type
    || input.agentFilter
    || input.agent_filter
    || input.agent
    || (input.smartRouting && (input.smartRouting.agentType || input.smartRouting.agentFilter))
    || (input.smart_routing && (input.smart_routing.agentType || input.smart_routing.agentFilter))
    || ''
  );
  const d = writeLock.getDomainDb('core');
  migrateTo._ensureSessionModelPreferenceRoutingColumns(d);
  d.prepare(
    "INSERT OR IGNORE INTO ctm_sessions (id, provider, updated_at) VALUES (?, ?, datetime('now'))"
  ).run(ctmSessionId, clean(input.agentType || input.agent_type || 'memda', 60) || 'memda');
  d.prepare(`
    INSERT INTO session_model_preferences (
      ctm_session_id, agent_type, smart_routing_mode, smart_routing_agent_filter,
      smart_routing_updated_at, updated_at
    )
    VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))
    ON CONFLICT(ctm_session_id) DO UPDATE SET
      agent_type = COALESCE(NULLIF(excluded.agent_type, ''), session_model_preferences.agent_type),
      smart_routing_mode = excluded.smart_routing_mode,
      smart_routing_agent_filter = excluded.smart_routing_agent_filter,
      smart_routing_updated_at = excluded.smart_routing_updated_at,
      updated_at = excluded.updated_at
  `).run(ctmSessionId, clean(input.agentType || input.agent_type || 'memda', 60) || 'memda', mode || 'models', agentFilter);
  recordSync.flushWal();
  const row = S.withDirectShadowSuppressed(() => getSessionModelPreference(ctmSessionId));
  S._settingsShadow.recordWrite('upsertSessionSmartRoutingPreference', [input], { primaryStart });
  return row;
}

function clearSessionModelPreference(ctmSessionId) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const id = String(ctmSessionId || '').trim();
  if (!id) return 0;
  const d = writeLock.getDomainDb('core');
  const hasRoutingColumns = writeLock._tableExists('session_model_preferences')
    && writeLock._tableHasColumn('session_model_preferences', 'smart_routing_mode')
    && writeLock._tableHasColumn('session_model_preferences', 'smart_routing_agent_filter');
  const row = hasRoutingColumns ? d.prepare(
    'SELECT smart_routing_mode, smart_routing_agent_filter FROM session_model_preferences WHERE ctm_session_id = ?'
  ).get(id) : null;
  if (row && (row.smart_routing_mode || row.smart_routing_agent_filter)) {
    const changes = d.prepare(`
      UPDATE session_model_preferences
      SET provider_type = '',
          provider_id = '',
          model_id = '',
          registry_id = '',
          pinned = 0,
          updated_at = datetime('now')
      WHERE ctm_session_id = ?
    `).run(id).changes || 0;
    if (changes) {
      recordSync.flushWal();
      S._settingsShadow.recordWrite('clearSessionModelPreference', [ctmSessionId], { primaryStart });
    }
    return changes;
  }
  const changes = d.prepare(
    'DELETE FROM session_model_preferences WHERE ctm_session_id = ?'
  ).run(id).changes || 0;
  if (changes) {
    recordSync.flushWal();
    S._settingsShadow.recordWrite('clearSessionModelPreference', [ctmSessionId], { primaryStart });
  }
  return changes;
}

function upsertSessionModelPreference(input = {}) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const item = _cleanSessionModelPreferenceInput(input);
  migrateTo._ensureSessionModelPreferenceRoutingColumns(writeLock.getDomainDb('core'));
  if (!item.ctmSessionId) throw new Error('ctmSessionId is required');
  if (!item.modelId) {
    clearSessionModelPreference(item.ctmSessionId);
    return null;
  }
  const d = writeLock.getDomainDb('core');
  d.prepare(
    "INSERT OR IGNORE INTO ctm_sessions (id, provider, updated_at) VALUES (?, ?, datetime('now'))"
  ).run(item.ctmSessionId, item.agentType || 'memda');
  d.prepare(`
    INSERT INTO session_model_preferences (
      ctm_session_id, agent_type, provider_type, provider_id, model_id,
      registry_id, scope, source, pinned, reasoning_effort, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(ctm_session_id) DO UPDATE SET
      agent_type = excluded.agent_type,
      provider_type = excluded.provider_type,
      provider_id = excluded.provider_id,
      model_id = excluded.model_id,
      registry_id = excluded.registry_id,
      scope = excluded.scope,
      source = excluded.source,
      pinned = excluded.pinned,
      reasoning_effort = excluded.reasoning_effort,
      updated_at = excluded.updated_at
  `).run(
    item.ctmSessionId, item.agentType, item.providerType, item.providerId,
    item.modelId, item.registryId, item.scope, item.source, item.pinned, item.reasoningEffort
  );
  recordSync.flushWal();
  const row = S.withDirectShadowSuppressed(() => getSessionModelPreference(item.ctmSessionId));
  S._settingsShadow.recordWrite('upsertSessionModelPreference', [input], { primaryStart });
  return row;
}

function _smartRoutingSummaryRow(row) {
  if (!row) return null;
  return {
    ctm_session_id: row.ctm_session_id || '',
    ctmSessionId: row.ctm_session_id || '',
    agent_type: row.agent_type || '',
    agentType: row.agent_type || '',
    summary: row.summary || '',
    latest_prompt: row.latest_prompt || '',
    latestPrompt: row.latest_prompt || '',
    latest_outcome: row.latest_outcome || '',
    latestOutcome: row.latest_outcome || '',
    routing_text: row.routing_text || '',
    routingText: row.routing_text || '',
    source: row.source || '',
    input_fingerprint: row.input_fingerprint || '',
    inputFingerprint: row.input_fingerprint || '',
    message_count: Number(row.message_count || 0) || 0,
    messageCount: Number(row.message_count || 0) || 0,
    last_message_at: row.last_message_at || '',
    lastMessageAt: row.last_message_at || '',
    updated_at: Number(row.updated_at || 0) || 0,
    updatedAt: Number(row.updated_at || 0) || 0,
    llm_refreshed_at: Number(row.llm_refreshed_at || 0) || 0,
    llmRefreshedAt: Number(row.llm_refreshed_at || 0) || 0,
    error: row.error || '',
  };
}

function getSmartRoutingSummary(ctmSessionId) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const id = String(ctmSessionId || '').trim();
  if (!id) return null;
  const d = writeLock.getDomainDb('telemetry');
  if (!writeLock._tableExists('smart_routing_summaries')) return null;
  const row = _smartRoutingSummaryRow(d.prepare(
    'SELECT * FROM smart_routing_summaries WHERE ctm_session_id = ?'
  ).get(id));
  S._settingsShadow.recordRead('getSmartRoutingSummary', [ctmSessionId], row, { primaryStart });
  return row;
}

function upsertSmartRoutingSummary(input = {}) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const clean = (value, max) => String(value || '').trim().slice(0, max);
  const ctmSessionId = clean(input.ctmSessionId || input.ctm_session_id || input.sessionId || input.id, 160);
  if (!ctmSessionId) throw new Error('ctmSessionId is required');
  // Cross-domain write: ctm_sessions is CORE, smart_routing_summaries is TELEMETRY — route each to
  // its own flip-aware handle (post-flip they live in different files; a single base handle throws
  // "no such table: ctm_sessions" once core flips). No cross-file FK exists between them.
  const coreDb = writeLock.getDomainDb('core');
  const telemetryDb = writeLock.getDomainDb('telemetry');
  migrateTo._ensureSmartRoutingSummaryTables(telemetryDb);
  coreDb.prepare(
    "INSERT OR IGNORE INTO ctm_sessions (id, provider, updated_at) VALUES (?, ?, datetime('now'))"
  ).run(ctmSessionId, clean(input.agentType || input.agent_type || 'memda', 60) || 'memda');
  telemetryDb.prepare(`
    INSERT INTO smart_routing_summaries (
      ctm_session_id, agent_type, summary, latest_prompt, latest_outcome,
      routing_text, source, input_fingerprint, message_count, last_message_at,
      updated_at, llm_refreshed_at, error
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(ctm_session_id) DO UPDATE SET
      agent_type = excluded.agent_type,
      summary = excluded.summary,
      latest_prompt = excluded.latest_prompt,
      latest_outcome = excluded.latest_outcome,
      routing_text = excluded.routing_text,
      source = excluded.source,
      input_fingerprint = excluded.input_fingerprint,
      message_count = excluded.message_count,
      last_message_at = excluded.last_message_at,
      updated_at = excluded.updated_at,
      llm_refreshed_at = CASE
        WHEN excluded.llm_refreshed_at > 0 THEN excluded.llm_refreshed_at
        ELSE smart_routing_summaries.llm_refreshed_at
      END,
      error = excluded.error
  `).run(
    ctmSessionId,
    clean(input.agentType || input.agent_type || '', 60),
    clean(input.summary, 240),
    clean(input.latestPrompt || input.latest_prompt, 500),
    clean(input.latestOutcome || input.latest_outcome, 500),
    clean(input.routingText || input.routing_text, 2000),
    clean(input.source || 'derived', 40),
    clean(input.inputFingerprint || input.input_fingerprint, 260),
    Number(input.messageCount || input.message_count || 0) || 0,
    clean(input.lastMessageAt || input.last_message_at, 80),
    Number(input.updatedAt || input.updated_at || Date.now()) || Date.now(),
    Number(input.llmRefreshedAt || input.llm_refreshed_at || 0) || 0,
    clean(input.error, 500)
  );
  recordSync.flushWal();
  const row = S.withDirectShadowSuppressed(() => getSmartRoutingSummary(ctmSessionId));
  S._settingsShadow.recordWrite('upsertSmartRoutingSummary', [input], { primaryStart });
  return row;
}

function _startupTaskRawOnHandle(d, sessionId) {
  const id = String(sessionId || '').trim();
  if (!id) return null;
  try {
    return d.prepare('SELECT * FROM startup_tasks WHERE ctm_session_id = ?').get(id) || null;
  } catch (error) {
    if (S.classifySqliteError(error) === 'sqlite_missing_relation') {
      syncOutbox._expectedSqlite('startup-task-read:missing');
      return null;
    }
    syncOutbox._reportDbError('startup-task-read', error, { sessionId: id });
    throw error;
  }
}

function _insertStartupTaskRow(d, {
  sessionId, label, cmd, args, cwd, model_id, type, chatSessionId,
}) {
  const cols = new Set(d.prepare('PRAGMA table_info(startup_tasks)').all().map(c => c.name));
  const names = ['ctm_session_id', 'label', 'cmd', 'args', 'cwd', 'model_id', 'type', 'chat_session_id'];
  const values = [sessionId, label || '', cmd || '', JSON.stringify(args || []), cwd || '', model_id || null, type || 'pty', chatSessionId || null];
  if (cols.has('ctm_instance_id')) { names.push('ctm_instance_id'); values.push(S.CTM_INSTANCE_ID); }
  if (cols.has('ctm_pid')) { names.push('ctm_pid'); values.push(process.pid); }
  if (cols.has('status')) { names.push('status'); values.push('running'); }
  if (cols.has('exited_at')) { names.push('exited_at'); values.push(''); }
  if (cols.has('last_heartbeat')) { names.push('last_heartbeat'); values.push(new Date().toISOString()); }
  if (cols.has('parked_at')) { names.push('parked_at'); values.push(''); }
  if (cols.has('park_reason')) { names.push('park_reason'); values.push(''); }
  const hostedInstanceId = (cols.has('origin_instance_id') || cols.has('current_owner_instance_id')) ? currentHosted._currentHostedInstanceId() : '';
  if (cols.has('origin_instance_id')) {
    // Origin_instance_id is
    // WRITE-ONCE. INSERT OR REPLACE deletes and reinserts the row, so a RE-CREATE of an existing
    // ctm_session_id (crash recovery, restore of an exited session) used to re-stamp origin with
    // whatever instance is running now — destroying the only record of where the session was
    // first created. Preserve the recorded origin
    // fill from this instance only when the column is blank/missing (the same fill-if-blank shape
    // the sync/ownership writers use, e.g. the COALESCE(NULLIF(origin_instance_id, ''), ?) seed).
    const priorOrigin = _startupTaskRawOnHandle(d, sessionId);
    names.push('origin_instance_id');
    values.push(syncOutbox._hostedToken(priorOrigin && priorOrigin.origin_instance_id, '') || hostedInstanceId);
  }
  if (cols.has('current_owner_instance_id')) { names.push('current_owner_instance_id'); values.push(hostedInstanceId); }
  const placeholders = names.map(() => '?').join(', ');
  d.prepare(`INSERT OR REPLACE INTO startup_tasks (${names.join(', ')}) VALUES (${placeholders})`).run(...values);
}

function markStartupTaskUserPromptInput(sessionId, timestamp = Date.now()) {
  const id = String(sessionId || '').trim();
  if (!id) return 0;
  const d = writeLock.getDomainDb('core');
  const cols = new Set(d.prepare('PRAGMA table_info(startup_tasks)').all().map(c => c.name));
  if (!cols.has('last_user_prompt_input_at')) return 0;
  let changes = 0;
  d.transaction(() => {
    changes = d.prepare('UPDATE startup_tasks SET last_user_prompt_input_at = ? WHERE ctm_session_id = ?')
      .run(Math.max(0, Number(timestamp || Date.now()) || 0), id).changes || 0;
  })();
  if (changes) recordSync.flushWal();
  return changes;
}
exports._queryActiveApprovalAiRefinementRules = _queryActiveApprovalAiRefinementRules;
exports.findActiveApprovalAiRefinementRules = findActiveApprovalAiRefinementRules;
exports.saveApprovalAiRefinementWarning = saveApprovalAiRefinementWarning;
exports.listApprovalAiRefinementWarnings = listApprovalAiRefinementWarnings;
exports.createReview = createReview;
exports.getReview = getReview;
exports.listReviews = listReviews;
exports.updateReview = updateReview;
exports.deleteReview = deleteReview;
exports.normalizeReviewCommentSeverity = normalizeReviewCommentSeverity;
exports.normalizeReviewCommentStatus = normalizeReviewCommentStatus;
exports.normalizeReviewCommentSide = normalizeReviewCommentSide;
exports.normalizeReviewCommentAnchor = normalizeReviewCommentAnchor;
exports.addReviewComment = addReviewComment;
exports.updateReviewComment = updateReviewComment;
exports.deleteReviewComment = deleteReviewComment;
exports.getSessionAnalysis = getSessionAnalysis;
exports.getAllSessionAnalyses = getAllSessionAnalyses;
exports.getSessionAnalysisCount = getSessionAnalysisCount;
exports.replaceInsightGroups = replaceInsightGroups;
exports.listInsightGroups = listInsightGroups;
exports.replaceInsightSkills = replaceInsightSkills;
exports.listInsightSkills = listInsightSkills;
exports.replaceInsightRecommendations = replaceInsightRecommendations;
exports.listInsightRecommendations = listInsightRecommendations;
exports.startAnalysisRun = startAnalysisRun;
exports.completeAnalysisRun = completeAnalysisRun;
exports.getLastAnalysisRun = getLastAnalysisRun;
exports.getInsightsData = getInsightsData;
exports._normalizeSessionSurface = _normalizeSessionSurface;
exports._sessionSurfacePreferenceRow = _sessionSurfacePreferenceRow;
exports.getSessionSurfacePreference = getSessionSurfacePreference;
exports.upsertSessionSurfacePreference = upsertSessionSurfacePreference;
exports.clearSessionSurfacePreference = clearSessionSurfacePreference;
exports._canonicalSessionModelPreferenceId = _canonicalSessionModelPreferenceId;
exports.migrateToV9 = migrateToV9;
exports._cleanSessionModelPreferenceInput = _cleanSessionModelPreferenceInput;
exports._normalizeSmartRoutingModeForDb = _normalizeSmartRoutingModeForDb;
exports._normalizeSmartRoutingAgentForDb = _normalizeSmartRoutingAgentForDb;
exports.getSessionModelPreference = getSessionModelPreference;
exports.upsertSessionSmartRoutingPreference = upsertSessionSmartRoutingPreference;
exports.clearSessionModelPreference = clearSessionModelPreference;
exports.upsertSessionModelPreference = upsertSessionModelPreference;
exports._smartRoutingSummaryRow = _smartRoutingSummaryRow;
exports.getSmartRoutingSummary = getSmartRoutingSummary;
exports.upsertSmartRoutingSummary = upsertSmartRoutingSummary;
exports._startupTaskRawOnHandle = _startupTaskRawOnHandle;
exports._insertStartupTaskRow = _insertStartupTaskRow;
exports.markStartupTaskUserPromptInput = markStartupTaskUserPromptInput;

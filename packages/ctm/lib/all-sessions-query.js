'use strict';

const { validateModelState } = require('./coding-session-model-state');

// Shared "all sessions" read query. Extracted from db.getAllSessionsData() so the
// SAME logic runs both on the main thread (db.js, via the live connection) AND on the
// read-pool worker (via a read-only connection) — keeping the recent-sessions rebuild
// off the main event loop (opportunity A follow-up). It is a pure read (two window-
// function queries + an in-memory join), so it is safe to run on a read-only WAL
// connection in a worker. Takes the database handle as a parameter — no module-level
// connection — so neither caller can accidentally diverge from the other.

// Cap the free-text content columns at the SQL layer. Every getAllSessionsData row used
// to ship FULL-length last_user_content / first_assistant_text / first_message (a giant paste
// becomes a multi-hundred-KB row) — but every consumer is a title/preview
// (resolveTitleView, prompt previews slice ≤500 chars), so 2000 chars is a safe superset.
const CONTENT_CAP = 2000;

// The ONE row builder
// both read paths share. `ids` is null to read EVERY ctm_sessions row (the unpaged
// queryAllSessionsData contract), or an array of ctm_sessions ids to restrict the main join, the
// per-agent query and the model-state query to a page's keyset window. Columns, joins, per-row
// shape and the model-state attach are IDENTICAL on both paths, so the paged union and the
// unpaged read can never drift.
//
// heap-OOM fix: an optional `{ byteBound }` streams both big queries with `.iterate()` and
// charges each row as it is read, so a caller (the read-pool worker) can throw the typed bound
// error while the result is still small instead of building the whole result with a native,
// uninterruptible `.all()` that can abort the process (FATAL: Reached heap limit) when it outgrows
// the worker heap. Output is byte-for-byte identical when no bound is passed.
function _buildAllSessionsRows(d, ids, { byteBound } = {}) {
  const charge = typeof byteBound?.charge === 'function' ? byteBound.charge.bind(byteBound) : null;
  const restrict = Array.isArray(ids);
  const idJson = restrict ? JSON.stringify(ids) : null;
  const mainFilter = restrict ? 'WHERE c.id IN (SELECT value FROM json_each(?))' : '';
  const agentFilter = restrict ? 'WHERE a.ctm_session_id IN (SELECT value FROM json_each(?))' : '';
  const modelFilter = restrict ? 'WHERE ctm_session_id IN (SELECT value FROM json_each(?))' : '';
  const startupDb = typeof d.__routeForTable === 'function'
    ? d.__routeForTable('startup_tasks')
    : d;
  let startupColumns = new Set();
  try {
    startupColumns = new Set(
      startupDb.prepare('PRAGMA table_info(startup_tasks)').all().map((column) => column.name)
    );
  } catch {
    startupColumns = new Set();
  }
  const hasStartupRecency = startupColumns.has('ctm_session_id')
    && startupColumns.has('created_at')
    && startupColumns.has('last_meaningful_activity_at');
  const startupSelect = hasStartupRecency
    ? ', st.created_at AS startup_created_at, st.last_meaningful_activity_at AS startup_activity_at'
    : ", '' AS startup_created_at, 0 AS startup_activity_at";
  const startupJoin = hasStartupRecency
    ? 'LEFT JOIN startup_tasks st ON st.ctm_session_id = c.id'
    : '';
  const mainSql = `
    SELECT c.*, a.agent_session_id, a.provider_resume_id, a.jsonl_path,
      substr(a.first_message, 1, ${CONTENT_CAP}) as first_message, a.file_size,
      a.modified_at, a.hostname, a.model, a.model_selected, a.model_source, a.model_observed_at, a.model_last_turn, a.git_branch,
      a.thread_source, a.parent_agent_session_id, a.agent_nickname, a.agent_role,
      COALESCE(agent_list.agent_session_ids, '') as agent_session_ids,
      COALESCE(agent_list.agent_session_count, 0) as agent_session_count,
      COALESCE(a.user_msg_count, 0) as user_msg_count,
      substr(COALESCE(a.last_user_content, ''), 1, ${CONTENT_CAP}) as last_user_content,
      substr(COALESCE(a.first_assistant_text, ''), 1, ${CONTENT_CAP}) as first_assistant_text,
      COALESCE(a.rename_name, '') as rename_name,
      CASE
        WHEN LOWER(COALESCE(a.provider, '')) = 'memda'
          THEN ''
        ELSE COALESCE(NULLIF(a.modified_at, ''),
          strftime('%Y-%m-%dT%H:%M:%SZ', a.updated_at),
          strftime('%Y-%m-%dT%H:%M:%SZ', a.created_at), '')
      END as last_message_at
      ${startupSelect}
    FROM ctm_sessions c
    LEFT JOIN (
      SELECT *, ROW_NUMBER() OVER (
        PARTITION BY ctm_session_id
        ORDER BY COALESCE(NULLIF(modified_at, ''), updated_at, created_at) DESC,
          updated_at DESC,
          created_at DESC
      ) as rn
      FROM agent_sessions
    ) a ON a.ctm_session_id = c.id AND a.rn = 1
    LEFT JOIN (
      SELECT ctm_session_id,
        group_concat(agent_session_id, ',') as agent_session_ids,
        COUNT(*) as agent_session_count
      FROM (
        SELECT ctm_session_id, agent_session_id
        FROM agent_sessions
        ORDER BY COALESCE(NULLIF(modified_at, ''), updated_at, created_at) DESC,
          updated_at DESC,
          created_at DESC
      ) ordered_agents
      GROUP BY ctm_session_id
    ) agent_list ON agent_list.ctm_session_id = c.id
    ${startupJoin}
    ${mainFilter}
  `;
  const rows = [];
  for (const row of (restrict ? d.prepare(mainSql).iterate(idJson) : d.prepare(mainSql).iterate())) {
    if (charge) charge(row);
    rows.push(row);
  }

  const agentSql = `
    SELECT
      a.agent_session_id, a.ctm_session_id, a.provider, a.provider_resume_id, a.project_path,
      a.jsonl_path,
      substr(COALESCE(a.first_message, ''), 1, ${CONTENT_CAP}) as first_message,
      a.file_size, a.modified_at, a.hostname,
      COALESCE(a.model, '') as model,
      COALESCE(NULLIF(a.model_provider, ''), a.provider) as model_provider,
      COALESCE(a.model_selected, '') as model_selected,
      COALESCE(a.model_source, '') as model_source,
      COALESCE(a.model_observed_at, 0) as model_observed_at,
      COALESCE(a.model_last_turn, '') as model_last_turn,
      COALESCE(a.git_branch, '') as git_branch,
      COALESCE(a.user_msg_count, 0) as user_msg_count,
      a.slug, a.thread_source, a.parent_agent_session_id, a.agent_nickname, a.agent_role,
      a.created_at, a.updated_at,
      substr(COALESCE(a.last_user_content, ''), 1, ${CONTENT_CAP}) as last_user_content,
      substr(COALESCE(a.first_assistant_text, ''), 1, ${CONTENT_CAP}) as first_assistant_text,
      COALESCE(a.rename_name, '') as rename_name,
      CASE
        WHEN LOWER(COALESCE(a.provider, '')) = 'memda'
          THEN ''
        ELSE COALESCE(NULLIF(a.modified_at, ''),
          strftime('%Y-%m-%dT%H:%M:%SZ', a.updated_at),
          strftime('%Y-%m-%dT%H:%M:%SZ', a.created_at), '')
      END as last_message_at
    FROM agent_sessions a
    ${agentFilter}
    ORDER BY
      a.ctm_session_id ASC,
      COALESCE(NULLIF(a.modified_at, ''), a.updated_at, a.created_at) DESC,
      a.created_at DESC
  `;
  const agentRows = [];
  for (const row of (restrict ? d.prepare(agentSql).iterate(idJson) : d.prepare(agentSql).iterate())) {
    if (charge) charge(row);
    agentRows.push(row);
  }

  const modelStateDb = typeof d.__routeForTable === 'function' ? d.__routeForTable('coding_session_model_state') : d;
  const hasModelState = !!modelStateDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?")
    .get('coding_session_model_state');
  const invalidModelState = () => Object.assign(new Error('invalid durable coding-session model state'), { code: 'INVALID_MODEL_STATE' });
  const modelStateSql = `
    SELECT ctm_session_id, agent_type, provider_session_id, process_generation, revision,
      selection_json, resolved_json, completed_turn_json
    FROM coding_session_model_state
    ${modelFilter}
  `;
  const modelStates = hasModelState ? (restrict
    ? modelStateDb.prepare(modelStateSql).all(idJson)
    : modelStateDb.prepare(modelStateSql).all()).map((row) => {
    let state;
    try { state = { ctmSessionId: row.ctm_session_id, agentType: row.agent_type, providerSessionId: row.provider_session_id,
      processGeneration: row.process_generation, revision: row.revision,
      selection: row.selection_json == null ? null : JSON.parse(row.selection_json),
      resolved: row.resolved_json == null ? null : JSON.parse(row.resolved_json),
      lastCompletedTurn: row.completed_turn_json == null ? null : JSON.parse(row.completed_turn_json) }; }
    catch { throw invalidModelState(); }
    if (!validateModelState(state)) throw invalidModelState();
    return state;
  }) : [];
  const modelStatesByCtmId = new Map(modelStates.map((state) => [state.ctmSessionId, state]));

  const byCtmId = new Map();
  for (const agent of agentRows) {
    if (!agent.ctm_session_id) continue;
    if (!byCtmId.has(agent.ctm_session_id)) byCtmId.set(agent.ctm_session_id, []);
    byCtmId.get(agent.ctm_session_id).push(agent);
  }

  for (const row of rows) {
    row.agent_sessions = byCtmId.get(row.id) || [];
    row.agent_session_count = row.agent_sessions.length;
    const state = modelStatesByCtmId.get(row.id);
    const expectedProvider = state?.agentType === 'gemini' ? 'gemini_cli' : state?.agentType;
    if (state && row.agent_sessions.some((agent) => agent.agent_session_id === state.providerSessionId
      && String(agent.provider || '').toLowerCase() === expectedProvider)) row.model_state = state;
  }
  return rows;
}

function queryAllSessionsData(d, { byteBound } = {}) {
  return _buildAllSessionsRows(d, null, { byteBound });
}

// A cheap, order-preserving estimate of one row's encoded weight — the sum of its
// string values' lengths (recursing into nested agent_sessions / model_state) plus 16 bytes per
// field. It never serializes, so it is safe to call on every row of a page.
function _estimateRowBytes(value) {
  if (value == null) return 16;
  if (typeof value === 'string') return value.length + 16;
  if (typeof value === 'number' || typeof value === 'boolean') return 16;
  if (Array.isArray(value)) {
    let total = 16;
    for (const item of value) total += _estimateRowBytes(item);
    return total;
  }
  if (typeof value === 'object') {
    let total = 0;
    for (const item of Object.values(value)) total += _estimateRowBytes(item);
    return total;
  }
  return 16;
}

// One keyset page of the session catalog. The cursor is ctm_sessions.rowid —
// free and stable, and the unpaged query has no ORDER BY for callers to depend on. Step 1 finds
// the page's ids (rowid > afterRowid ORDER BY rowid, one extra row to learn hasMore); step 2
// builds the SAME rows as queryAllSessionsData restricted to those ids, then trims the tail once
// the running byte estimate reaches pageBytes (always keeping at least one row).
//
// Returns { rows, nextAfterRowid, hasMore, pageBytes } where nextAfterRowid is the rowid of the
// last INCLUDED row and pageBytes is the measured estimate for the page.
function queryAllSessionsPage(d, { afterRowid = 0, pageRows = 1000, pageBytes = 16 * 1024 * 1024 } = {}) {
  const after = Number.isFinite(Number(afterRowid)) ? Math.max(0, Math.floor(Number(afterRowid))) : 0;
  const rowLimit = Math.max(1, Math.floor(Number(pageRows) || 0) || 1000);
  const byteBudget = Math.max(0, Math.floor(Number(pageBytes) || 0));
  const window = d.prepare(
    'SELECT rowid AS rowid, id AS id FROM ctm_sessions WHERE rowid > ? ORDER BY rowid ASC LIMIT ?'
  ).all(after, rowLimit + 1);
  if (window.length === 0) {
    return { rows: [], nextAfterRowid: after, hasMore: false, pageBytes: 0 };
  }
  const moreSessionsExist = window.length > rowLimit;
  const candidates = window.slice(0, rowLimit);
  const rowidById = new Map(candidates.map((row) => [row.id, row.rowid]));
  const built = _buildAllSessionsRows(d, candidates.map((row) => row.id));
  built.sort((a, b) => (rowidById.get(a.id) ?? 0) - (rowidById.get(b.id) ?? 0));
  const rows = [];
  let estimate = 0;
  for (const row of built) {
    if (rows.length > 0 && estimate >= byteBudget) break;
    rows.push(row);
    estimate += _estimateRowBytes(row);
  }
  const hasMore = moreSessionsExist || rows.length < candidates.length;
  const nextAfterRowid = rows.length > 0
    ? (rowidById.get(rows[rows.length - 1].id) ?? after)
    : after;
  return { rows, nextAfterRowid, hasMore, pageBytes: estimate };
}

function queryProviderChildAgentOwnerMappings(d) {
  const tableExists = (name) => Boolean(
    d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
  );
  if (!tableExists('agent_sessions') || !tableExists('ctm_sessions')) return [];
  const columns = new Set(d.prepare('PRAGMA table_info(agent_sessions)').all().map((row) => row.name));
  const required = [
    'agent_session_id',
    'ctm_session_id',
    'provider',
    'thread_source',
    'parent_agent_session_id',
  ];
  if (!required.every((name) => columns.has(name))) return [];
  return d.prepare(`
    SELECT
      child.agent_session_id AS agent_session_id,
      child.parent_agent_session_id AS parent_agent_session_id,
      COALESCE(parent.ctm_session_id, parent_ctm.id, '') AS owner_ctm_session_id
    FROM agent_sessions child
    LEFT JOIN agent_sessions parent
      ON parent.agent_session_id = child.parent_agent_session_id
     AND COALESCE(parent.ctm_session_id, '') != ''
    LEFT JOIN ctm_sessions parent_ctm
      ON parent_ctm.id = child.parent_agent_session_id
    WHERE lower(COALESCE(child.provider, '')) = 'codex'
      AND lower(COALESCE(child.thread_source, '')) = 'subagent'
      AND COALESCE(child.parent_agent_session_id, '') != ''
      AND COALESCE(parent.ctm_session_id, parent_ctm.id, '') != ''
  `).all();
}

// Child -> root walk over agent_sessions.parent_agent_session_id.
// This is the usage ingester's helper; queryProviderChildAgentOwnerMappings stays one-level on
// purpose (it feeds the v8 migration and Recent Sessions) and is not delegated to this walk.
// queryProviderChildAgentOwnerMappings above resolves exactly one level; a Codex subagent
// that spawns its own subagents needs the whole chain. The root is the nearest ancestor
// that a CTM session owns (agent_sessions.ctm_session_id, or an id that is itself a
// ctm_sessions row, the same two forms the one-level query accepts).
//
// Returns Map<agent_session_id, { root_agent_session_id, ctm_session_id, depth, path }>
// with a `diagnostics` property: { cycles, max_depth_exceeded, unresolved } (arrays of
// agent_session_ids / { agent_session_id, path }). A cycle or an over-deep chain is
// never mapped and never loops: the recursive CTE stops at maxDepth and the walk is
// cut at the first repeated ancestor.
function queryProviderChildRootMappings(d, { provider = 'codex', maxDepth = 8 } = {}) {
  const mappings = new Map();
  const diagnostics = { cycles: [], max_depth_exceeded: [], unresolved: [] };
  Object.defineProperty(mappings, 'diagnostics', { value: diagnostics, enumerable: false });
  const depthLimit = Number.isInteger(maxDepth) && maxDepth >= 1 ? maxDepth : 8;
  // The table name is a bound parameter, so a routed read handle cannot route this probe by SQL text: ask it for the
  // table's own handle (a flipped core table is absent from the base file, which would read as "no children").
  const tableExists = (name) => Boolean(
    (typeof d.__routeForTable === 'function' ? d.__routeForTable(name) : d)
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
  );
  if (!tableExists('agent_sessions')) return mappings;
  const columns = new Set(d.prepare('PRAGMA table_info(agent_sessions)').all().map((row) => row.name));
  if (!['agent_session_id', 'ctm_session_id', 'provider', 'parent_agent_session_id'].every((name) => columns.has(name))) return mappings;
  const hasCtmSessions = tableExists('ctm_sessions');
  const providerName = String(provider || '').toLowerCase();
  const rows = d.prepare(`
    WITH RECURSIVE chain(origin_id, ancestor_id, depth, path) AS (
      SELECT a.agent_session_id, a.parent_agent_session_id, 1, ',' || a.agent_session_id || ','
      FROM agent_sessions a
      WHERE lower(COALESCE(a.provider, '')) = ?
        AND COALESCE(a.parent_agent_session_id, '') != ''
      UNION ALL
      SELECT chain.origin_id, p.parent_agent_session_id, chain.depth + 1, chain.path || chain.ancestor_id || ','
      FROM chain
      JOIN agent_sessions p ON p.agent_session_id = chain.ancestor_id
      ${hasCtmSessions ? 'LEFT JOIN ctm_sessions pc ON pc.id = p.agent_session_id' : ''}
      WHERE chain.depth < ?
        AND lower(COALESCE(p.provider, '')) = ?
        AND COALESCE(p.parent_agent_session_id, '') != ''
        AND COALESCE(p.ctm_session_id, '') = ''
        ${hasCtmSessions ? 'AND pc.id IS NULL' : ''}
    )
    SELECT chain.origin_id AS origin_id, chain.ancestor_id AS ancestor_id, chain.depth AS depth, chain.path AS path,
      COALESCE(NULLIF(anc.ctm_session_id, ''), ${hasCtmSessions ? 'anc_ctm.id, ' : ''}'') AS ctm_session_id,
      COALESCE(anc.parent_agent_session_id, '') AS ancestor_parent_id
    FROM chain
    LEFT JOIN agent_sessions anc ON anc.agent_session_id = chain.ancestor_id
    ${hasCtmSessions ? 'LEFT JOIN ctm_sessions anc_ctm ON anc_ctm.id = chain.ancestor_id' : ''}
    ORDER BY chain.origin_id, chain.depth
  `).all(providerName, depthLimit, providerName);
  const byOrigin = new Map();
  for (const row of rows) {
    if (!byOrigin.has(row.origin_id)) byOrigin.set(row.origin_id, []);
    byOrigin.get(row.origin_id).push(row);
  }
  for (const [originId, chain] of byOrigin) {
    let resolved = false;
    for (const row of chain) {
      const walked = row.path.split(',').filter(Boolean);
      if (walked.includes(row.ancestor_id)) {
        diagnostics.cycles.push({ agent_session_id: originId, path: [...walked, row.ancestor_id] });
        resolved = true;
        break;
      }
      if (row.ctm_session_id) {
        mappings.set(originId, { root_agent_session_id: row.ancestor_id, ctm_session_id: row.ctm_session_id, depth: row.depth, path: [...walked, row.ancestor_id] });
        resolved = true;
        break;
      }
    }
    if (resolved) continue;
    const last = chain[chain.length - 1];
    if (last.depth >= depthLimit && last.ancestor_parent_id) diagnostics.max_depth_exceeded.push(originId);
    else diagnostics.unresolved.push(originId);
  }
  return mappings;
}

// heap-OOM fix: the read-pool entry point. better-sqlite3's native .all() cannot be
// preempted at a worker's heap limit, so an oversize catalog used to abort the WHOLE CTM process
// (FATAL: Reached heap limit). This charges each streamed row against
// min(declared output bound, working-set budget sized to THIS isolate's heap) — or the budget
// alone when no output bound is declared. A refusal keeps the caller's last-good result.
function queryAllSessionsDataWithinBudget(d, { op = 'getAllSessionsData', declaredBytes = 0, createBound } = {}) {
  const { createStreamingByteBound, workingSetBudgetBytes } = require('./read-pool-output-bound');
  const budget = workingSetBudgetBytes();
  const declared = Number(declaredBytes) || 0;
  const byteBound = (createBound || createStreamingByteBound)(op, declared > 0 ? Math.min(declared, budget) : budget);
  return queryAllSessionsData(d, { byteBound });
}

module.exports = {
  queryAllSessionsData,
  queryAllSessionsDataWithinBudget,
  queryAllSessionsPage,
  queryProviderChildAgentOwnerMappings,
  queryProviderChildRootMappings,
};

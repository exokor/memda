// @a4-section pg-backend/helpers-c -- moved verbatim from ../pg-backend.js (V lines 2257-3400) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let conversationAliasesFromMap, conversationIntFields, conversationTurnsWithVersionGroups,
  isPortkeyProviderConfig, os, runSingle;
srv.$mirrors({
  conversationAliasesFromMap: (v) => { conversationAliasesFromMap = v; },
  conversationIntFields: (v) => { conversationIntFields = v; },
  conversationTurnsWithVersionGroups: (v) => { conversationTurnsWithVersionGroups = v; },
  isPortkeyProviderConfig: (v) => { isPortkeyProviderConfig = v; }, os: (v) => { os = v; },
  runSingle: (v) => { runSingle = v; },
});
// @a4-prelude-end

async function conversationProjectionPg(pool, sessionId, includeDeleted = false) {
  const sessionRows = await runSingle(
    pool,
    `SELECT s.*,
            COALESCE((
              SELECT MAX(e.session_seq)
                FROM memda.conversation_events e
               WHERE e.session_id = s.id
            ), 0)::bigint AS __through_session_seq
       FROM memda.conversation_sessions s
      WHERE s.id = $1`,
    [sessionId],
  );
  const rawSession = sessionRows[0];
  if (!rawSession) return null;
  const { __through_session_seq: throughSessionSeq, ...session } = rawSession;
  const deletedClause = includeDeleted ? '' : ' AND deleted_at IS NULL';
  const turnResult = await pool.query(
    `SELECT * FROM memda.conversation_turns WHERE session_id = $1${deletedClause} ORDER BY turn_seq`,
    [sessionId]);
  const turnIds = turnResult.rows.map((turn) => String(turn.id));
  const attemptsResult = turnIds.length
    ? await pool.query(
      `SELECT *
         FROM memda.conversation_attempts
        WHERE turn_id = ANY($1::text[])${deletedClause}
        ORDER BY turn_id, attempt_no`,
      [turnIds])
    : { rows: [] };
  const aliasesResult = turnIds.length
    ? await pool.query(
      `SELECT item_type, item_id, source_message_id
         FROM memda.conversation_item_sources
        WHERE session_id = $1
          AND item_type IN ('turn', 'attempt')
        ORDER BY item_type, item_id, source_ordinal, source_message_id`,
      [sessionId])
    : { rows: [] };
  const attemptsByTurn = new Map();
  for (const rawAttempt of attemptsResult.rows) {
    const key = String(rawAttempt.turn_id);
    if (!attemptsByTurn.has(key)) attemptsByTurn.set(key, []);
    attemptsByTurn.get(key).push(conversationIntFields(rawAttempt));
  }
  const aliasesByItem = new Map();
  for (const row of aliasesResult.rows) {
    const key = `${row.item_type}:${row.item_id}`;
    if (!aliasesByItem.has(key)) aliasesByItem.set(key, []);
    aliasesByItem.get(key).push(String(row.source_message_id));
  }
  const turns = turnResult.rows.map((rawTurn) => {
    const turn = conversationIntFields(rawTurn);
    return {
      ...turn,
      attachments: [],
      source_message_ids: conversationAliasesFromMap(
        aliasesByItem, 'turn', turn.id, turn.source_message_id,
      ),
      deleted: !!turn.deleted_at,
      erased: !!turn.erased_at,
      attempts: (attemptsByTurn.get(String(turn.id)) || []).map((attempt) => ({
        ...attempt,
        error: null,
        source_message_ids: conversationAliasesFromMap(
          aliasesByItem, 'attempt', attempt.id, attempt.source_message_id,
        ),
        deleted: !!attempt.deleted_at,
        erased: !!attempt.erased_at,
      })),
    };
  });
  const lastSeq = Number(throughSessionSeq || 0);
  return {
    session: conversationIntFields(session),
    turns: conversationTurnsWithVersionGroups(turns),
    metadata: { projection_version: 1, through_session_seq: lastSeq, stream_last_seq: lastSeq },
  };
}
// memda.harvest_state — natural TEXT pk `source`; total_harvested is the only
// integer column (accumulated via ON CONFLICT). Column order matches the
// CREATE TABLE (source, last_processed_at, last_session_id, total_harvested, updated_at).
function harvestStateSelect(alias = 'h') {
  const h = alias;
  return [
    `${h}.source`,
    `${h}.last_processed_at`,
    `${h}.last_session_id`,
    `${h}.total_harvested::int AS total_harvested`,
    `${h}.updated_at`,
  ].join(', ');
}
function modelDefaultSelect(alias = 'md') {
  const a = alias;
  // Column order matches SQLite `SELECT *` on model_defaults (table order):
  // task_type, model_registry_id, strategy, quorum_size, updated_at. quorum_size
  // is INTEGER — cast ::int so node-pg returns a JS number matching SQLite.
  return [
    `${a}.task_type`,
    `${a}.model_registry_id`,
    `${a}.strategy`,
    `${a}.quorum_size::int AS quorum_size`,
    `${a}.updated_at`,
  ].join(', ');
}
function modelTaskScoreSelect(alias = 'm') {
  const m = alias;
  // Column order matches SQLite `SELECT *` (table definition order). INTEGER cols
  // are cast to int (schema-port maps INTEGER→BIGINT which node-pg would stringify);
  // REAL cols land as DOUBLE PRECISION → JS number like SQLite, so no cast needed.
  return [
    `${m}.id`,
    `${m}.model`,
    `${m}.provider`,
    `${m}.task_type`,
    `${m}.total_evals::int AS total_evals`,
    `${m}.avg_score`,
    `${m}.win_count::int AS win_count`,
    `${m}.strong_win_count::int AS strong_win_count`,
    `${m}.avg_latency_ms`,
    `${m}.score_7d`,
    `${m}.score_30d`,
    `${m}.trend`,
    `${m}.rollout_pct`,
    `${m}.last_eval_at`,
    `${m}.last_promotion_alert`,
    `${m}.updated_at`,
  ].join(', ');
}
// The promotion-status CASE, shared by getPromotionActivityLog's projection and
// its filter so both compute the identical bucket (matches brain.js exactly).
const PROMOTION_STATUS_CASE = `CASE
        WHEN m.avg_score >= 0.8 AND m.total_evals >= 50 THEN 'promote'
        WHEN m.avg_score < 0.5 AND m.total_evals >= 30 THEN 'demote'
        WHEN m.avg_score >= 0.5 AND m.avg_score < 0.65 AND m.total_evals >= 30 THEN 'warning'
        ELSE 'stable'
      END`;
// memda.training_runs — client-generated uuid TEXT pk (id-forwarded from the
// primary's insertTrainingRun uuid). Column order matches SQLite `SELECT *`
// (CREATE TABLE order, no ALTERs) so the order-sensitive set comparator hashes
// identical key orders. sample_count / duration_ms / deployed_to_ollama are
// SQLite INTEGER → PG BIGINT, cast ::int so node-pg returns JS numbers; id is
// TEXT (no cast) and final_loss is REAL → DOUBLE PRECISION (node-pg parses to a
// JS number already, matching SQLite).
function trainingRunSelect(alias = 't') {
  const t = alias;
  return [
    `${t}.id`,
    `${t}.model_name`,
    `${t}.base_model`,
    `${t}.data_path`,
    `${t}.sample_count::int AS sample_count`,
    `${t}.hyperparams`,
    `${t}.status`,
    `${t}.final_loss`,
    `${t}.duration_ms::int AS duration_ms`,
    `${t}.deployed_to_ollama::int AS deployed_to_ollama`,
    `${t}.deployed_model_name`,
    `${t}.samples_by_source`,
    `${t}.samples_by_task`,
    `${t}.quality_distribution`,
    `${t}.started_at`,
    `${t}.completed_at`,
    `${t}.created_at`,
  ].join(', ');
}
// Added just after skillSelect() in pg-backend.js (module-level, referenced by updateSkill):
// Mirror of brain.js SKILL_ALLOWED_FIELDS — the whitelist updateSkill validates
// its dynamic update keys against. Keys are validated against this list before
// they're spliced into the SET clause as identifiers (values stay parameterized).
const SKILL_ALLOWED_FIELDS = ['name', 'description', 'tool_definitions', 'trigger_type', 'trigger_config', 'prompt_template', 'execution', 'enabled', 'config_values', 'import_source_tool', 'import_source_path', 'import_content_hash', 'import_customized', 'import_update_available', 'import_updated_at', 'auto_disabled_at', 'auto_disabled_reason', 'auto_disabled_attempts', 'last_probe_at', 'auth_profile_id', 'archived_at', 'archive_reason', 'restore_enabled'];
// NOTE: reuse the pre-existing skillSelect('s') helper — do NOT redefine it.
// memda.sessions — fixed summaries/counters only. INTEGER columns cast
// ::int so node-pg returns numbers (BIGINT/int8 would stringify) matching SQLite.
function sessionSelect(alias = 's') {
  const s = alias;
  return [
    `${s}.id`,
    `${s}.channel`,
    `${s}.summary`,
    `${s}.turn_count::int AS turn_count`,
    `${s}.token_estimate::int AS token_estimate`,
    `${s}.default_model_id`,
    `${s}.model_switches::int AS model_switches`,
    `${s}.created_at`,
    `${s}.updated_at`,
  ].join(', ');
}
// ctm.ctm_sessions SELECT * column order (CREATE TABLE order; no ALTER-added cols).
// Integer flags (user_renamed, starred) cast ::int so node-pg returns numbers to
// match SQLite. created_at/updated_at are TEXT.
function ctmSessionSelect(alias = 'c') {
  const c = alias;
  return [
    `${c}.id`, `${c}.provider`, `${c}.project_path`, `${c}.cwd`, `${c}.title`,
    `${c}.title_source`, `${c}.title_status`, `${c}.title_status_reason`, `${c}.title_updated_at`,
    `${c}.user_renamed::int AS user_renamed`, `${c}.starred::int AS starred`,
    `${c}.created_at`, `${c}.updated_at`,
    `COALESCE(${c}.origin_instance_id, '') AS origin_instance_id`,
    `COALESCE(${c}.current_owner_instance_id, '') AS current_owner_instance_id`,
    `COALESCE(${c}.sync_status, 'local_only') AS sync_status`,
    `COALESCE(${c}.workspace_logical_id, '') AS workspace_logical_id`,
    `COALESCE(${c}.workspace_rel_path, '') AS workspace_rel_path`,
    `COALESCE(${c}.execution_host_instance_id, '') AS execution_host_instance_id`,
    `COALESCE(${c}.parked_at, '') AS parked_at`,
    `COALESCE(${c}.continued_from_session_id, '') AS continued_from_session_id`,
    `COALESCE(${c}.handoff_target_session_id, '') AS handoff_target_session_id`,
  ].join(', ');
}
// ctm.agent_sessions SELECT * column order: CREATE TABLE columns, then the three
// migrateToV3 ALTER-added columns (last_user_content, first_assistant_text,
// rename_name) LAST — verified against a fresh PRAGMA + the ported PG schema.
// Every INTEGER column is cast ::int so node-pg returns numbers (SQLite parity);
// nullable token counters stay null when unset.
function agentSessionSelect(alias = 'a') {
  const a = alias;
  return [
    `${a}.agent_session_id`, `${a}.ctm_session_id`, `${a}.provider`, `${a}.model_provider`,
    `COALESCE(${a}.origin_instance_id, '') AS origin_instance_id`,
    `${a}.provider_resume_id`, `${a}.project_path`, `${a}.jsonl_path`, `${a}.title`,
    `${a}.first_message`, `${a}.file_size::int AS file_size`, `${a}.modified_at`, `${a}.hostname`,
    `${a}.model`, `${a}.import_parser_version::int AS import_parser_version`,
    `${a}.compact_bak_size::int AS compact_bak_size`, `${a}.tokens_total::int AS tokens_total`,
    `${a}.tokens_ctx::int AS tokens_ctx`, `${a}.tokens_window::int AS tokens_window`,
    `${a}.tokens_exact::int AS tokens_exact`, `${a}.tokens_breakdown`, `${a}.tokens_updated_at`,
    `${a}.git_branch`, `${a}.user_msg_count::int AS user_msg_count`, `${a}.slug`,
    `${a}.thread_source`, `${a}.parent_agent_session_id`, `${a}.agent_nickname`, `${a}.agent_role`,
    `${a}.forked_from_desktop_uuid`, `${a}.created_at`, `${a}.updated_at`,
    `${a}.last_user_content`, `${a}.first_assistant_text`, `${a}.rename_name`,
  ].join(', ');
}
// Mirror of db.js deleteCtmSession's per-table column probe: prefer the given
// column, fall back to session_id, else skip the table (missing in this schema).
async function pgResolveCtmColumn(pool, table, preferredColumn) {
  const { rows } = await pool.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = 'ctm' AND table_name = $1",
    [table]);
  if (!rows.length) return null;
  const cols = new Set(rows.map((r) => r.column_name));
  if (cols.has(preferredColumn)) return preferredColumn;
  if (cols.has('session_id')) return 'session_id';
  return null;
}
// memda.entities — column order matches SQLite `SELECT *` (CREATE TABLE order:
// id, canonical_name, entity_type, aliases, properties, created_at, updated_at).
// All columns are TEXT (id is a server-generated uuid; aliases/properties are
// JSON stored as TEXT), so no int/float casts are needed.
function entitySelect(alias = 'e') {
  const e = alias;
  return [
    `${e}.id`,
    `${e}.canonical_name`,
    `${e}.entity_type`,
    `${e}.aliases`,
    `${e}.properties`,
    `${e}.created_at`,
    `${e}.updated_at`,
  ].join(', ');
}

// Levenshtein distance — a faithful port of brain.js _editDistance, used by the
// findEntityFuzzy handler's typo-tolerant fallback so the PG path picks the same
// candidate as SQLite.
function entityEditDistance(a, b) {
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  const matrix = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)),
  );
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      matrix[i][j] = Math.min(matrix[i - 1][j] + 1, matrix[i][j - 1] + 1, matrix[i - 1][j - 1] + cost);
    }
  }
  return matrix[a.length][b.length];
}
// Insight tables (ctm.db). Column order matches SQLite `SELECT *` (table
// definition order); int columns are cast so node-pg returns numbers. priority
// is TEXT in SQLite (not an int) so it is NOT cast. generated_at is a volatile
// timestamp projected out by the parity fixture.
function insightGroupSelect(alias = 'g') {
  const g = alias;
  return [`${g}.id::int AS id`, `${g}.name`, `${g}.description`, `${g}.category`,
    `${g}.is_internal::int AS is_internal`, `${g}.session_ids`,
    `${g}.session_count::int AS session_count`, `${g}.generated_at`].join(', ');
}
function insightSkillSelect(alias = 's') {
  const s = alias;
  return [`${s}.id::int AS id`, `${s}.name`, `${s}.title`, `${s}.description`,
    `${s}.trigger_pattern`, `${s}.category`, `${s}.is_internal::int AS is_internal`,
    `${s}.based_on`, `${s}.priority`, `${s}.example_sessions`, `${s}.generated_at`].join(', ');
}
function insightRecommendationSelect(alias = 'r') {
  const r = alias;
  return [`${r}.id::int AS id`, `${r}.type`, `${r}.category`, `${r}.title`,
    `${r}.description`, `${r}.evidence`, `${r}.impact`, `${r}.actionable`,
    `${r}.generated_at`].join(', ');
}
// Inserted at the ‹FANOUT_HELPERS› marker in packages/shared/storage/pg-backend.js (just above `const HANDLERS = {`):

// Full-row SELECT * order (table order: id..updated_at); api_key_encrypted included.
// enabled is INTEGER → BIGINT in PG, cast ::int so node-pg returns a number.
function modelProviderSelect(alias = 'p') {
  const p = alias;
  return [`${p}.id`, `${p}.name`, `${p}.type`, `${p}.base_url`, `${p}.api_key_encrypted`,
    `${p}.custom_headers`, `${p}.auth_method`, `${p}.enabled::int AS enabled`,
    `${p}.created_at`, `${p}.updated_at`].join(', ');
}
// listModelProviders explicit column list (NO api_key_encrypted).
function modelProviderListSelect(alias = 'p') {
  const p = alias;
  return [`${p}.id`, `${p}.name`, `${p}.type`, `${p}.base_url`, `${p}.custom_headers`,
    `${p}.auth_method`, `${p}.enabled::int AS enabled`, `${p}.created_at`, `${p}.updated_at`].join(', ');
}
// listEnabledProviders explicit column list (NO api_key_encrypted, NO custom_headers).
function modelProviderEnabledSelect(alias = 'p') {
  const p = alias;
  return [`${p}.id`, `${p}.name`, `${p}.type`, `${p}.base_url`, `${p}.auth_method`,
    `${p}.enabled::int AS enabled`, `${p}.created_at`, `${p}.updated_at`].join(', ');
}
// model_registry SELECT * order; INTEGER cols cast ::int, REAL cost cols map to
// DOUBLE PRECISION (numbers). capabilities stays TEXT — callers JSON.parse it in JS.
function modelRegistrySelect(alias = 'r') {
  const r = alias;
  return [`${r}.id`, `${r}.provider_id`, `${r}.model_id`, `${r}.display_name`, `${r}.capabilities`,
    `${r}.cost_per_1m_input`, `${r}.cost_per_1m_output`,
    `${r}.cost_per_1m_cache_read`, `${r}.cost_per_1m_cache_write`,
    `${r}.max_context_tokens::int AS max_context_tokens`, `${r}.max_output_tokens::int AS max_output_tokens`,
    `${r}.speed_tier::int AS speed_tier`, `${r}.enabled::int AS enabled`,
    `${r}.is_fine_tuned::int AS is_fine_tuned`, `${r}.source`, `${r}.verification_status`,
    `${r}.last_seen_at`, `${r}.gateway_type`].join(', ');
}
// Route-policy ranking for getPreferredModelProviderForType — mirrors brain.js
// sortModelProvidersByRoutePolicy / _modelProviderRouteRank. The classifier itself is the
// pure ../portkey-config leaf that packages/agent/llm/portkey.js also re-exports, so the storage
// layer no longer reaches across the project boundary.
const PG_VALID_ROUTE_POLICIES = new Set(['auto', 'direct', 'portkey']);
function pgModelProviderConnKind(row = {}) {
  if (row.auth_method && row.auth_method !== 'api_key') return row.auth_method;
  const isPk = isPortkeyProviderConfig({
    baseUrl: row.base_url || row.baseUrl,
    customHeaders: row.custom_headers || row.customHeaders,
  });
  return isPk ? 'portkey' : 'direct';
}
function pgModelProviderHasCredential(row = {}) {
  const type = row.type || row.provider_type;
  if (!row) return false;
  if (type === 'ollama' || type === 'mlx') return true;
  if (row.auth_method && row.auth_method !== 'api_key') return true;
  if (row.api_key_encrypted) return true;
  if (type === 'anthropic' && process.env.ANTHROPIC_API_KEY) return true;
  if (type === 'openai' && process.env.OPENAI_API_KEY) return true;
  if (type === 'google' && (process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY)) return true;
  if (type === 'deepseek' && process.env.DEEPSEEK_API_KEY) return true;
  if (type === 'moonshot' && process.env.MOONSHOT_API_KEY) return true;
  if (type === 'zai' && process.env.ZAI_API_KEY) return true;
  return false;
}
// The SAME policy-stage arithmetic as
// packages/agent/llm/route-rank.js's policyRankFor -- llm/model-catalog.js's
// routeRank and brain/models.js's _modelProviderRouteRank both call that
// module directly. packages/shared/storage must never require back into packages/agent/ (the
// dependency-lint fence forbids it), so this stays an inline copy of the tiny
// comparator rather than a require -- any future change to the policy stage's
// arithmetic must update both.
function pgPolicyRankFor(policy, opts) {
  const isGateway = !!(opts && opts.isGateway);
  if (policy === 'portkey') return isGateway ? 0 : 10;
  if (policy === 'direct') return isGateway ? 10 : 0;
  return isGateway ? 10 : 0;
}
function pgModelProviderRouteRank(row = {}, policy = 'auto') {
  const isPortkey = pgModelProviderConnKind(row) === 'portkey';
  const hasCredential = pgModelProviderHasCredential(row);
  const policyRank = pgPolicyRankFor(policy, { isGateway: isPortkey });
  const credentialRank = hasCredential ? 0 : 20;
  const defaultRank = /-(default|auto)$/.test(String(row.id || '')) ? 0 : 2;
  return policyRank + credentialRank + defaultRank;
}
function sortModelProvidersByRoutePolicyPg(rows = [], policy = 'auto') {
  const normalizedPolicy = PG_VALID_ROUTE_POLICIES.has(policy) ? policy : 'auto';
  return [...(rows || [])].sort((a, b) => {
    const ar = pgModelProviderRouteRank(a, normalizedPolicy);
    const br = pgModelProviderRouteRank(b, normalizedPolicy);
    if (ar !== br) return ar - br;
    const au = Date.parse(a.updated_at || '') || 0;
    const bu = Date.parse(b.updated_at || '') || 0;
    if (bu !== au) return bu - au;
    return String(a.name || a.id || '').localeCompare(String(b.name || b.id || ''));
  });
}
function pgValidAuthMethods() { const host = globalThis[Symbol.for('memda.plugin-host')]; return host ? host.getValidAuthMethods() : ['api_key', 'claude_cli', 'oauth_proxy', 'codex_cli', 'gemini_cli']; } // built-ins + plugin methods from the process's plugin host (packages/shared/plugin-host registers it; CTM server.js and packages/agent/brain.js load it at boot). No require: memda requires this file directly (its own vendored twin was removed)
// scrollback_identity: column order matches SQLite `SELECT *` (table order); all
// columns are TEXT so no int casts are needed. updated_at is a volatile clock
// (datetime('now') vs now()), projected out of parity reads.
function scrollbackIdentitySelect(alias = 's') {
  const s = alias;
  return [`${s}.ctm_session_id`, `${s}.agent_type`, `${s}.agent_session_id`,
    `${s}.provider_resume_id`, `${s}.cwd`, `${s}.cmd`, `${s}.args_hash`, `${s}.updated_at`].join(', ');
}
// Mirror of db.js _normalizeScrollbackIdentity — kept dependency-free (the vendored
// memda copy of this file must not require a CTM lib). normalizeAgentType() only
// lowercases + dash-normalizes the canonical agent types the seam forwards, so a
// plain lowercase mirror is equivalent for stored values; args_hash falls back to
// sha256(JSON.stringify(args)) exactly like _hashScrollbackArgs (which returns ''
// for a non-array arg).
function normScrollbackIdentity(identity = {}) {
  const rawAgentType = identity.agentType || identity.agent_type || identity.provider || '';
  const agentType = String(rawAgentType || '').toLowerCase().replace(/_/g, '-');
  let argsHash = identity.argsHash || identity.args_hash || '';
  if (!argsHash && Array.isArray(identity.args)) {
    argsHash = require('crypto').createHash('sha256').update(JSON.stringify(identity.args)).digest('hex');
  }
  return {
    agent_type: agentType || '',
    agent_session_id: String(identity.agentSessionId || identity.agent_session_id || '').trim(),
    provider_resume_id: String(identity.providerResumeId || identity.provider_resume_id || identity.resumeSessionId || '').trim(),
    cwd: String(identity.cwd || ''),
    cmd: String(identity.cmd || ''),
    args_hash: String(argsHash || ''),
  };
}
// session_analyses column order matches SQLite `SELECT *` (CREATE TABLE order) so
// the order-sensitive set comparator hashes identical key orders; the two INTEGER
// counters are cast ::int (schema-port maps INTEGER→BIGINT which node-pg would
// stringify). topics/skills_used/prompt_efficiency are JSON stored as TEXT and are
// returned verbatim (the SQLite fn does not JSON.parse on read).
function sessionAnalysisSelect(alias = 's') {
  const s = alias;
  return [`${s}.ctm_session_id`, `${s}.project`, `${s}.title`, `${s}.category`, `${s}.topics`,
    `${s}.skills_used`, `${s}.complexity`, `${s}.summary`, `${s}.pattern`, `${s}.first_message`,
    `${s}.session_modified_at`, `${s}.analyzed_at`, `${s}.token_count::int AS token_count`,
    `${s}.message_count::int AS message_count`, `${s}.prompt_efficiency`].join(', ');
}
// analysis_runs column order matches SQLite `SELECT *`; id + counters cast ::int.
function analysisRunSelect(alias = 'r') {
  const r = alias;
  return [`${r}.id::int AS id`, `${r}.started_at`, `${r}.completed_at`,
    `${r}.sessions_analyzed::int AS sessions_analyzed`, `${r}.sessions_skipped::int AS sessions_skipped`,
    `${r}.status`].join(', ');
}
// Dependency-free mirror of ctm/lib/agent-capabilities.normalizeAgentType, used only by
// batchRestoreIdentities' latest-codex filter. Inlined so the vendored memda copy of
// this file needs no CTM lib require (see the normScrollbackIdentity note above). Covers
// the same known agent types + the detectAgentType substring fallback; an unknown value
// normalizes to null, matching the source (whose codex filter treats a null-normalized
// provider as "not excluded").
const _PG_KNOWN_AGENT_TYPES = new Set(['claude', 'codex', 'gemini', 'opencode', 'memda', 'cursor', 'shell']);
function pgNormalizeAgentType(value) {
  if (!value) return null;
  const s = String(value).toLowerCase().replace(/_/g, '-');
  if (_PG_KNOWN_AGENT_TYPES.has(s)) return s;
  if (s === 'claude-code') return 'claude';
  if (s === 'gemini-cli') return 'gemini';
  if (s === 'opencode-cli' || s === 'open-code') return 'opencode';
  if (s === 'cursor-agent' || s === 'cursor-cli') return 'cursor';
  if (s.includes('claude')) return 'claude';
  if (s.includes('codex')) return 'codex';
  if (s.includes('gemini')) return 'gemini';
  if (s.includes('opencode') || s.includes('open-code')) return 'opencode';
  if (s.includes('cursor')) return 'cursor';
  if (s === 'memda' || s.includes('memda')) return 'memda';
  return null;
}
// Mirror of db.js _mergeCtmAgent — builds resolveSession()'s unified row as a fresh
// object literal with a fixed key order (identical in both engines, so no SELECT * key
// order to reproduce). ctm/agent are already-projected rows (ctmSessionSelect /
// agentSessionSelect: integer flags cast, so no ||-default type drift vs SQLite).
function pgMergeCtmAgent(ctm, agent, agents) {
  if (!ctm) return null;
  const agentSessionIds = (Array.isArray(agents) ? agents : (agent ? [agent] : []))
    .map((r) => r && r.agent_session_id).filter(Boolean);
  return {
    id: ctm.id,
    agent_session_id: agent ? agent.agent_session_id : '',
    agent_session_ids: agentSessionIds,
    agent_session_count: agentSessionIds.length,
    provider_resume_id: (agent && agent.provider_resume_id) || '',
    provider: ctm.provider || (agent && agent.provider) || 'claude',
    project_path: ctm.project_path || (agent && agent.project_path) || '',
    cwd: ctm.cwd || '',
    title: ctm.title || '',
    title_source: ctm.title_source || '',
    title_status: ctm.title_status || '',
    title_status_reason: ctm.title_status_reason || '',
    title_updated_at: ctm.title_updated_at || '',
    user_renamed: ctm.user_renamed || 0,
    starred: ctm.starred || 0,
    origin_instance_id: ctm.origin_instance_id || '',
    current_owner_instance_id: ctm.current_owner_instance_id || '',
    execution_host_instance_id: ctm.execution_host_instance_id || '',
    sync_status: ctm.sync_status || 'local_only',
    parked_at: ctm.parked_at || '',
    first_message: (agent && agent.first_message) || '',
    last_user_content: (agent && agent.last_user_content) || '',
    first_assistant_text: (agent && agent.first_assistant_text) || '',
    rename_name: (agent && agent.rename_name) || '',
    jsonl_path: (agent && agent.jsonl_path) || '',
    file_size: (agent && agent.file_size) || 0,
    modified_at: (agent && agent.modified_at) || '',
    hostname: (agent && agent.hostname) || '',
    model: (agent && agent.model) || '',
    git_branch: (agent && agent.git_branch) || '',
    user_msg_count: (agent && agent.user_msg_count) || 0,
    created_at: ctm.created_at,
    updated_at: ctm.updated_at,
  };
}
// Mirror of db.js _deleteRowsByCtmSessionId — prefer ctm_session_id, fall back to
// session_id, else skip; skip when the table is absent (schema-port drops FTS virtual
// tables + any never-ported table), so cleanup never throws on a missing table.
async function pgDeleteRowsByCtmSessionId(pool, table, ctmSessionId) {
  const { rows: t } = await pool.query(`SELECT to_regclass('ctm.${table}') AS t`);
  if (!t[0].t) return 0;
  const { rows: cols } = await pool.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = 'ctm' AND table_name = $1", [table]);
  const set = new Set(cols.map((c) => c.column_name));
  const col = set.has('ctm_session_id') ? 'ctm_session_id' : (set.has('session_id') ? 'session_id' : null);
  if (!col) return 0;
  const res = await pool.query(`DELETE FROM ctm.${table} WHERE ${col} = $1`, [ctmSessionId]);
  return res.rowCount || 0;
}
async function pgDeleteRowsBySessionIds(pool, table, ids) {
  if (!ids.length) return 0;
  const { rows: t } = await pool.query(`SELECT to_regclass('ctm.${table}') AS t`);
  if (!t[0].t) return 0;
  const { rows: cols } = await pool.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = 'ctm' AND table_name = $1", [table]);
  const set = new Set(cols.map((c) => c.column_name));
  const col = set.has('ctm_session_id') ? 'ctm_session_id' : (set.has('session_id') ? 'session_id' : null);
  if (!col) return 0;
  const res = await pool.query(`DELETE FROM ctm.${table} WHERE ${col} = ANY($1::text[])`, [ids]);
  return res.rowCount || 0;
}
// Mirror of db.js _cleanupDetachedProviderChildCtmSession. The session_messages_fts
// branch never runs on PG (schema-port skips the FTS5 virtual table, so to_regclass is
// null); parity holds when no session_messages rows exist for the sources (the steady
// state this maintenance op runs against).
async function pgCleanupDetachedProviderChildCtmSession(pool, ctmSessionId, sourceIds) {
  const uniq = [...new Set((sourceIds || []).map((v) => String(v || '').trim()).filter(Boolean))];
  let deleted = 0;
  deleted += await pgDeleteRowsByCtmSessionId(pool, 'startup_tasks', ctmSessionId);
  deleted += await pgDeleteRowsByCtmSessionId(pool, 'scrollback_log', ctmSessionId);
  deleted += await pgDeleteRowsByCtmSessionId(pool, 'prompt_queues', ctmSessionId);
  deleted += await pgDeleteRowsByCtmSessionId(pool, 'session_model_preferences', ctmSessionId);
  deleted += await pgDeleteRowsByCtmSessionId(pool, 'session_surface_preferences', ctmSessionId);
  if (uniq.length) {
    const smExists = (await pool.query("SELECT to_regclass('ctm.session_messages') AS t")).rows[0].t;
    const ftsExists = (await pool.query("SELECT to_regclass('ctm.session_messages_fts') AS t")).rows[0].t;
    if (smExists && ftsExists) {
      const res = await pool.query(
        'DELETE FROM ctm.session_messages_fts WHERE rowid IN (SELECT id FROM ctm.session_messages WHERE ctm_session_id = ANY($1::text[]))', [uniq]);
      deleted += res.rowCount || 0;
    }
    deleted += await pgDeleteRowsBySessionIds(pool, 'session_message_rows', uniq);
    deleted += await pgDeleteRowsBySessionIds(pool, 'session_messages', uniq);
    deleted += await pgDeleteRowsBySessionIds(pool, 'session_analyses', uniq);
  }
  return deleted;
}

function pgHostedToken(value, fallback = '') {
  const raw = String(value || '').trim();
  const token = raw.replace(/[^a-zA-Z0-9_.:-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
  return (token || fallback).slice(0, 160);
}

function pgDefaultHostedInstanceId(options = {}) {
  const host = pgHostedToken(options.hostname || process.env.HOSTNAME || os.hostname() || 'unknown-host', 'unknown-host');
  const port = pgHostedToken(String(options.port || process.env.CTM_PORT || '3456'), '3456');
  return pgHostedToken(
    options.fallbackInstanceId || process.env.CTM_INSTANCE_ID || process.env.CTM_INSTANCE_TAG || `ctm-${host}-${port}`,
    `ctm-${host}-${port}`,
  );
}

async function pgCurrentHostedInstanceId(pool) {
  const fallbackId = pgDefaultHostedInstanceId({
    fallbackInstanceId: process.env.CTM_INSTANCE_ID || '',
    hostname: process.env.HOSTNAME || os.hostname(),
    port: process.env.CTM_PORT || '',
  });
  try {
    const existing = await pool.query('SELECT instance_id FROM ctm.instance_identity ORDER BY created_at LIMIT 1');
    if (existing.rows[0]?.instance_id) return existing.rows[0].instance_id;
    await pool.query(
      `INSERT INTO ctm.instance_identity (instance_id, host_fingerprint, source)
       VALUES ($1, $2, 'generated')
       ON CONFLICT (instance_id) DO NOTHING`,
      [fallbackId, pgHostedToken(os.hostname() || '')],
    );
    return fallbackId;
  } catch {
    return fallbackId;
  }
}

function pgSyncPayloadText(payload) {
  try {
    return JSON.stringify(payload && typeof payload === 'object' ? payload : {});
  } catch {
    return '{}';
  }
}

function pgParseSyncPayload(payload) {
  if (!payload) return {};
  if (typeof payload === 'object') return payload;
  try {
    const parsed = JSON.parse(String(payload || '{}'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function pgSyncEntityId(value) {
  return value === null || value === undefined ? '' : String(value).trim();
}

function pgSyncPayloadRecord(payload, key) {
  const record = payload && typeof payload === 'object' && payload[key] && typeof payload[key] === 'object'
    ? payload[key]
    : payload;
  return record && typeof record === 'object' ? record : {};
}

function pgSyncInteger(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function pgSyncOptionalRowId(value) {
  const text = pgSyncEntityId(value);
  return !text || text === '0' ? '' : text;
}

function pgSyncJsonText(value, fallback = '[]') {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return fallback;
  }
}

async function pgRecordSyncIdMap(client, entityType, originInstanceId, originEntityId, localEntityId) {
  const type = pgHostedToken(entityType || '', '');
  const origin = pgHostedToken(originInstanceId || '', '');
  const originId = pgSyncEntityId(originEntityId);
  const localId = pgSyncEntityId(localEntityId);
  if (!type || !origin || !originId || !localId) return;
  await client.query(
    `INSERT INTO ctm.sync_id_map (
       entity_type, origin_instance_id, origin_entity_id, local_entity_id, created_at, updated_at
     )
     VALUES ($1, $2, $3, $4, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'), to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
     ON CONFLICT (entity_type, origin_instance_id, origin_entity_id) DO UPDATE SET
       local_entity_id = excluded.local_entity_id,
       updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`,
    [type, origin, originId, localId],
  );
}

async function pgGetSyncLocalEntityId(client, entityType, originInstanceId, originEntityId) {
  const type = pgHostedToken(entityType || '', '');
  const origin = pgHostedToken(originInstanceId || '', '');
  const originId = pgSyncEntityId(originEntityId);
  if (!type || !origin || !originId) return '';
  const { rows } = await client.query(
    `SELECT local_entity_id
       FROM ctm.sync_id_map
      WHERE entity_type = $1 AND origin_instance_id = $2 AND origin_entity_id = $3`,
    [type, origin, originId],
  );
  return pgSyncEntityId(rows[0]?.local_entity_id || '');
}

async function pgRecordSyncPeerConflict(client, conflict = {}) {
  const source = pgHostedToken(conflict.sourceInstanceId || conflict.source_instance_id || '', '');
  if (!source) throw new Error('source_instance_id required');
  const expected = Math.max(0, Number(conflict.expectedSeq || conflict.expected_seq || 0) || 0);
  const actual = Math.max(0, Number(conflict.actualSeq || conflict.actual_seq || 0) || 0);
  const reason = pgHostedToken(conflict.reason || 'sync_conflict', 'sync_conflict');
  const detail = String(conflict.detail || '').slice(0, 2000);
  const conflictKey = String(conflict.conflictKey || conflict.conflict_key || `${reason}:${expected}:${actual}`).slice(0, 512);
  await client.query(
    `INSERT INTO ctm.sync_peer_conflicts (
       source_instance_id, expected_seq, actual_seq, reason, detail, status, conflict_key, occurrences, last_seen_at
     )
     VALUES ($1, $2, $3, $4, $5, 'open', $6, 1, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
     ON CONFLICT (source_instance_id, reason, conflict_key) WHERE status = 'open' AND conflict_key != '' DO UPDATE SET
       actual_seq = excluded.actual_seq,
       detail = excluded.detail,
       occurrences = ctm.sync_peer_conflicts.occurrences + 1,
       last_seen_at = excluded.last_seen_at`,
    [source, expected, actual, reason, detail, conflictKey],
  );
}

async function pgRemapSyncForeignRowId(client, ctx = {}) {
  const originTargetId = pgSyncOptionalRowId(ctx.originTargetId ?? ctx.origin_target_id);
  if (!originTargetId) return null;
  const localTargetId = await pgGetSyncLocalEntityId(
    client,
    ctx.targetEntityType || ctx.target_entity_type,
    ctx.originInstanceId || ctx.origin_instance_id,
    originTargetId,
  );
  if (localTargetId) return pgSyncInteger(localTargetId, null);
  const entityType = pgHostedToken(ctx.entityType || ctx.entity_type || '', '');
  const entityId = pgSyncEntityId(ctx.entityId || ctx.entity_id);
  const targetEntityType = pgHostedToken(ctx.targetEntityType || ctx.target_entity_type || '', '');
  const field = pgHostedToken(ctx.field || '', '');
  await pgRecordSyncPeerConflict(client, {
    sourceInstanceId: ctx.sourceInstanceId || ctx.source_instance_id,
    reason: 'deferred_link',
    conflictKey: ['deferred_link', entityType, entityId, field, targetEntityType, originTargetId].join(':'),
    detail: JSON.stringify({
      entityType,
      entityId,
      field,
      targetEntityType,
      originTargetId,
    }),
  });
  return null;
}

async function pgApplySyncSetting(client, ctx = {}) {
  const key = pgSyncEntityId(ctx.payload?.key || ctx.entityId || '');
  if (!key) return { materialized: false, error: 'missing_setting_key' };
  if (ctx.op === 'delete') {
    const result = await client.query('DELETE FROM ctm.settings WHERE key = $1', [key]);
    await pgRecordSyncIdMap(client, 'setting', ctx.originInstanceId, ctx.entityId || key, key);
    const deleted = (result.rowCount || 0) > 0;
    return { materialized: deleted, localEntityId: key, deleted };
  }
  const valueText = JSON.stringify(ctx.payload?.value);
  const existing = await client.query('SELECT value FROM ctm.settings WHERE key = $1', [key]);
  if (existing.rows[0] && String(existing.rows[0].value || '') === valueText) {
    await pgRecordSyncIdMap(client, 'setting', ctx.originInstanceId, ctx.entityId || key, key);
    return { materialized: false, localEntityId: key, unchanged: true };
  }
  await client.query(
    `INSERT INTO ctm.settings (key, value, updated_at)
     VALUES ($1, $2, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [key, valueText],
  );
  await pgRecordSyncIdMap(client, 'setting', ctx.originInstanceId, ctx.entityId || key, key);
  return { materialized: true, localEntityId: key };
}

async function pgApplySyncFolder(client, ctx = {}) {
  const folder = pgSyncPayloadRecord(ctx.payload, 'folder');
  const originEntityId = pgSyncEntityId(ctx.entityId || folder.id || '');
  if (!originEntityId) return { materialized: false, error: 'missing_origin_entity_id' };
  const mappedId = pgSyncInteger(
    await pgGetSyncLocalEntityId(client, 'folder', ctx.originInstanceId, originEntityId),
    0,
  );
  if (ctx.op === 'delete') {
    if (!mappedId) return { materialized: false, unmappedDelete: true };
    const result = await client.query('DELETE FROM ctm.folders WHERE id = $1', [mappedId]);
    const deleted = (result.rowCount || 0) > 0;
    return { materialized: deleted, localEntityId: String(mappedId), deleted };
  }
  const existing = mappedId
    ? (await client.query('SELECT * FROM ctm.folders WHERE id = $1', [mappedId])).rows[0]
    : null;
  const parentId = await pgRemapSyncForeignRowId(client, {
    sourceInstanceId: ctx.sourceInstanceId,
    originInstanceId: ctx.originInstanceId,
    entityType: 'folder',
    entityId: originEntityId,
    field: 'parent_id',
    targetEntityType: 'folder',
    originTargetId: folder.parent_id,
  });
  const values = [
    folder.name ?? existing?.name ?? 'Untitled',
    parentId,
    folder.color ?? existing?.color ?? '#7aa2f7',
    pgSyncInteger(folder.sort_order, pgSyncInteger(existing?.sort_order, 0)),
    ctx.originInstanceId,
    ctx.currentOwnerInstanceId,
  ];
  let localId = mappedId;
  if (existing) {
    await client.query(
      `UPDATE ctm.folders
          SET name = $1, parent_id = $2, color = $3, sort_order = $4,
              origin_instance_id = $5, current_owner_instance_id = $6, sync_status = 'synced'
        WHERE id = $7`,
      [...values, localId],
    );
  } else {
    const { rows } = await client.query(
      `INSERT INTO ctm.folders (
         name, parent_id, color, sort_order, origin_instance_id, current_owner_instance_id, sync_status
       )
       VALUES ($1, $2, $3, $4, $5, $6, 'synced')
       RETURNING id`,
      values,
    );
    localId = pgSyncInteger(rows[0]?.id, 0);
  }
  if (localId) await pgRecordSyncIdMap(client, 'folder', ctx.originInstanceId, originEntityId, String(localId));
  return { materialized: !!localId, localEntityId: localId ? String(localId) : '' };
}

async function pgApplySyncPrompt(client, ctx = {}) {
  const prompt = pgSyncPayloadRecord(ctx.payload, 'prompt');
  const originEntityId = pgSyncEntityId(ctx.entityId || prompt.id || '');
  if (!originEntityId) return { materialized: false, error: 'missing_origin_entity_id' };
  const mappedId = pgSyncInteger(
    await pgGetSyncLocalEntityId(client, 'prompt', ctx.originInstanceId, originEntityId),
    0,
  );
  if (ctx.op === 'delete') {
    if (!mappedId) return { materialized: false, unmappedDelete: true };
    const result = await client.query('DELETE FROM ctm.prompts WHERE id = $1', [mappedId]);
    const deleted = (result.rowCount || 0) > 0;
    return { materialized: deleted, localEntityId: String(mappedId), deleted };
  }
  const existing = mappedId
    ? (await client.query('SELECT * FROM ctm.prompts WHERE id = $1', [mappedId])).rows[0]
    : null;
  const folderId = await pgRemapSyncForeignRowId(client, {
    sourceInstanceId: ctx.sourceInstanceId,
    originInstanceId: ctx.originInstanceId,
    entityType: 'prompt',
    entityId: originEntityId,
    field: 'folder_id',
    targetEntityType: 'folder',
    originTargetId: prompt.folder_id,
  });
  const parentId = await pgRemapSyncForeignRowId(client, {
    sourceInstanceId: ctx.sourceInstanceId,
    originInstanceId: ctx.originInstanceId,
    entityType: 'prompt',
    entityId: originEntityId,
    field: 'parent_id',
    targetEntityType: 'prompt',
    originTargetId: prompt.parent_id,
  });
  const values = [
    prompt.title ?? existing?.title ?? 'Untitled',
    prompt.content ?? existing?.content ?? '',
    prompt.content_html ?? existing?.content_html ?? '',
    folderId,
    prompt.context_type ?? existing?.context_type ?? 'general',
    pgSyncJsonText(prompt.tags, existing?.tags || '[]'),
    pgSyncInteger(prompt.is_template, pgSyncInteger(existing?.is_template, 0)),
    pgSyncJsonText(prompt.template_vars, existing?.template_vars || '[]'),
    pgSyncInteger(prompt.starred, pgSyncInteger(existing?.starred, 0)),
    pgSyncInteger(prompt.pinned, pgSyncInteger(existing?.pinned, 0)),
    pgSyncInteger(prompt.sort_order, pgSyncInteger(existing?.sort_order, 0)),
    parentId,
    prompt.lifecycle_status ?? existing?.lifecycle_status ?? 'draft',
    pgSyncJsonText(prompt.domain_tags, existing?.domain_tags || '[]'),
    prompt.created_at ?? existing?.created_at ?? new Date().toISOString().slice(0, 19).replace('T', ' '),
    prompt.updated_at ?? new Date().toISOString().slice(0, 19).replace('T', ' '),
    ctx.originInstanceId,
    ctx.currentOwnerInstanceId,
  ];
  let localId = mappedId;
  if (existing) {
    const updateValues = [
      ...values.slice(0, 14),
      values[15],
      values[16],
      values[17],
      localId,
    ];
    await client.query(
      `UPDATE ctm.prompts
          SET title = $1, content = $2, content_html = $3, folder_id = $4, context_type = $5,
              tags = $6, is_template = $7, template_vars = $8, starred = $9, pinned = $10,
              sort_order = $11, parent_id = $12, lifecycle_status = $13, domain_tags = $14,
              updated_at = $15, origin_instance_id = $16, current_owner_instance_id = $17,
              sync_status = 'synced'
        WHERE id = $18`,
      updateValues,
    );
  } else {
    const { rows } = await client.query(
      `INSERT INTO ctm.prompts (
         title, content, content_html, folder_id, context_type, tags, is_template, template_vars,
         starred, pinned, sort_order, parent_id, lifecycle_status, domain_tags, created_at, updated_at,
         origin_instance_id, current_owner_instance_id, sync_status
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, 'synced')
       RETURNING id`,
      values,
    );
    localId = pgSyncInteger(rows[0]?.id, 0);
  }
  if (localId) await pgRecordSyncIdMap(client, 'prompt', ctx.originInstanceId, originEntityId, String(localId));
  return { materialized: !!localId, localEntityId: localId ? String(localId) : '' };
}

async function pgApplySyncCtmSession(client, ctx = {}) {
  const sessionId = pgSyncEntityId(ctx.payload?.sessionId || ctx.payload?.session_id || ctx.entityId || '');
  if (!sessionId) return { materialized: false, error: 'missing_session_id' };
  if (ctx.op === 'delete') {
    const result = await client.query('DELETE FROM ctm.startup_tasks WHERE ctm_session_id = $1', [sessionId]);
    await pgRecordSyncIdMap(client, 'ctm_session', ctx.originInstanceId, ctx.entityId || sessionId, sessionId);
    const deleted = (result.rowCount || 0) > 0;
    return { materialized: deleted, localEntityId: sessionId, deleted };
  }
  if (ctx.op !== 'complete' && ctx.op !== 'upsert') return { materialized: false, unsupported: true };
  const task = ctx.payload?.task && typeof ctx.payload.task === 'object' ? ctx.payload.task : {};
  const existing = (await client.query('SELECT * FROM ctm.startup_tasks WHERE ctm_session_id = $1', [sessionId])).rows[0];
  const localInstanceId = await pgCurrentHostedInstanceId(client);
  const ownerInstanceId = pgHostedToken(
    ctx.currentOwnerInstanceId || task.current_owner_instance_id || task.currentOwnerInstanceId || ctx.originInstanceId,
    ctx.originInstanceId,
  );
  const originInstanceId = pgHostedToken(
    ctx.originInstanceId || task.origin_instance_id || task.originInstanceId || ctx.sourceInstanceId,
    ctx.sourceInstanceId,
  );
  const incomingOwnedLocally = !ownerInstanceId || ownerInstanceId === localInstanceId;
  const existingOwnedLocally = !existing
    || ((!existing.origin_instance_id || existing.origin_instance_id === localInstanceId)
      && (!existing.current_owner_instance_id || existing.current_owner_instance_id === localInstanceId));
  if (ctx.op === 'complete' && existing && existingOwnedLocally && !incomingOwnedLocally && ctx.sourceInstanceId !== localInstanceId) {
    await pgRecordSyncIdMap(client, 'ctm_session', originInstanceId, ctx.entityId || sessionId, sessionId);
    return { materialized: false, localEntityId: sessionId, skippedRemoteOwnerComplete: true };
  }
  const nowIso = new Date().toISOString();
  const requestedStatus = ctx.op === 'complete' ? 'exited' : (task.status ?? existing?.status ?? 'running');
  const values = [
    sessionId,
    task.label ?? existing?.label ?? '',
    task.cmd ?? existing?.cmd ?? '',
    Array.isArray(task.args) ? JSON.stringify(task.args) : (task.args ?? existing?.args ?? '[]'),
    task.cwd ?? existing?.cwd ?? '',
    task.model_id ?? existing?.model_id ?? null,
    task.type ?? existing?.type ?? 'pty',
    task.chat_session_id ?? existing?.chat_session_id ?? null,
    task.branch ?? existing?.branch ?? null,
    task.worktree_path ?? task.worktreePath ?? existing?.worktree_path ?? null,
    task.last_user_prompt_input_at ?? existing?.last_user_prompt_input_at ?? 0,
    task.attention_dismissed_at ?? existing?.attention_dismissed_at ?? 0,
    task.attention_dismissed_input_at ?? existing?.attention_dismissed_input_at ?? 0,
    incomingOwnedLocally ? requestedStatus : 'parked',
    ctx.op === 'complete' ? (task.exited_at || nowIso) : (task.exited_at ?? existing?.exited_at ?? ''),
    task.last_heartbeat || nowIso,
    originInstanceId,
    ownerInstanceId,
    task.parked_at ?? existing?.parked_at ?? '',
    incomingOwnedLocally ? (task.park_reason ?? existing?.park_reason ?? '') : (task.park_reason || existing?.park_reason || 'remote-mirror'),
    task.workspace_logical_id ?? existing?.workspace_logical_id ?? '',
    task.workspace_rel_path ?? existing?.workspace_rel_path ?? '',
  ];
  await client.query(
    `INSERT INTO ctm.startup_tasks (
       ctm_session_id, label, cmd, args, cwd, model_id, type, chat_session_id, branch, worktree_path,
       last_user_prompt_input_at, attention_dismissed_at, attention_dismissed_input_at, status, exited_at,
       last_heartbeat, origin_instance_id, current_owner_instance_id, parked_at, park_reason,
       workspace_logical_id, workspace_rel_path
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)
     ON CONFLICT (ctm_session_id) DO UPDATE SET
       label = excluded.label, cmd = excluded.cmd, args = excluded.args, cwd = excluded.cwd,
       model_id = excluded.model_id, type = excluded.type, chat_session_id = excluded.chat_session_id,
       branch = excluded.branch, worktree_path = excluded.worktree_path,
       last_user_prompt_input_at = excluded.last_user_prompt_input_at,
       attention_dismissed_at = excluded.attention_dismissed_at,
       attention_dismissed_input_at = excluded.attention_dismissed_input_at,
       status = excluded.status, exited_at = excluded.exited_at, last_heartbeat = excluded.last_heartbeat,
       origin_instance_id = excluded.origin_instance_id,
       current_owner_instance_id = excluded.current_owner_instance_id,
       parked_at = excluded.parked_at, park_reason = excluded.park_reason,
       workspace_logical_id = excluded.workspace_logical_id,
       workspace_rel_path = excluded.workspace_rel_path`,
    values,
  );
  await pgRecordSyncIdMap(client, 'ctm_session', originInstanceId, ctx.entityId || sessionId, sessionId);
  return { materialized: true, localEntityId: sessionId };
}

async function pgApplySyncOrder(client, ctx = {}) {
  const entityType = ctx.entityType === 'folder_order' ? 'folder' : 'prompt';
  const table = entityType === 'folder' ? 'folders' : 'prompts';
  if (ctx.op !== 'reorder') return { materialized: false, unsupported: true };
  const orderedIds = Array.isArray(ctx.payload?.orderedIds || ctx.payload?.ordered_ids)
    ? (ctx.payload.orderedIds || ctx.payload.ordered_ids)
    : [];
  if (!orderedIds.length) return { materialized: false, localEntityId: ctx.entityId || '' };
  let changes = 0;
  for (let i = 0; i < orderedIds.length; i++) {
    const originId = pgSyncEntityId(orderedIds[i]);
    if (!originId) continue;
    const mapped = await pgGetSyncLocalEntityId(client, entityType, ctx.originInstanceId, originId);
    const localId = mapped || (ctx.originInstanceId === await pgCurrentHostedInstanceId(client) ? originId : '');
    if (!localId) continue;
    const result = await client.query(`UPDATE ctm.${table} SET sort_order = $1 WHERE id = $2`, [i, pgSyncInteger(localId, 0)]);
    changes += result.rowCount || 0;
  }
  return { materialized: changes > 0, localEntityId: ctx.entityId || '', changes };
}

async function pgApplySyncSnapshotDomainEntry(client, ctx = {}) {
  switch (ctx.entityType) {
    case 'folder': return pgApplySyncFolder(client, ctx);
    case 'prompt': return pgApplySyncPrompt(client, ctx);
    case 'folder_order':
    case 'prompt_order': return pgApplySyncOrder(client, ctx);
    case 'setting': return pgApplySyncSetting(client, ctx);
    case 'ctm_session': return pgApplySyncCtmSession(client, ctx);
    default: return { materialized: false, unsupported: true };
  }
}

function pgSyncFeatureEnabled(kind = '') {
  // Sync is on by CONFIGURATION —
  // CTM_SYNC_PEERS non-empty, the same rule the CTM peer worker uses — not by the
  // retired CTM_HYBRID_SYNC_ENABLED opt-in switch (the peers ARE the feature).
  const peers = String(process.env.CTM_SYNC_PEERS || '').trim();
  if (!peers || peers === '[]') return false;
  const token = String(kind || '').toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  if (!token) return true;
  return !['0', 'false', 'no', 'off'].includes(String(process.env[`CTM_SYNC_${token}_ENABLED`] || '').trim().toLowerCase());
}

function pgSyncRowIsLocal(row = {}, localInstanceId) {
  const origin = pgHostedToken(row.origin_instance_id || row.originInstanceId || '', '');
  const owner = pgHostedToken(row.current_owner_instance_id || row.currentOwnerInstanceId || '', '');
  return (!origin || origin === localInstanceId) && (!owner || owner === localInstanceId);
}

function pgSyncTimestamp(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString().slice(0, 19).replace('T', ' ') : raw.slice(0, 19).replace('T', ' ');
}

function pgSyncOutboxCreatedBefore(rowTimestamp, shippedTimestamp) {
  const last = pgSyncTimestamp(shippedTimestamp);
  if (!last) return true;
  const row = pgSyncTimestamp(rowTimestamp);
  return !!row && row > last;
}

async function pgSyncEntityLastShippedAt(client, entityType, entityId, originInstanceId) {
  const type = pgHostedToken(entityType || '', '');
  const id = pgSyncEntityId(entityId);
  const origin = pgHostedToken(originInstanceId || '', '');
  if (!type || !id) return '';
  const outbox = await client.query(
    `SELECT created_at
       FROM ctm.sync_outbox
      WHERE entity_type = $1 AND entity_id = $2 AND op != 'delete'
      ORDER BY seq DESC
      LIMIT 1`,
    [type, id],
  );
  const shipped = await client.query(
    `SELECT updated_at
       FROM ctm.synced_entities
      WHERE entity_type = $1 AND entity_id = $2 AND origin_instance_id = $3
      LIMIT 1`,
    [type, id, origin],
  );
  const outboxAt = pgSyncTimestamp(outbox.rows[0]?.created_at || '');
  const durableAt = pgSyncTimestamp(shipped.rows[0]?.updated_at || '');
  return durableAt && (!outboxAt || durableAt > outboxAt) ? durableAt : outboxAt;
}

async function pgDomainOutboxEntryIsLocal(client, entry = {}, localInstanceId) {
  const entityType = pgHostedToken(entry.entityType || entry.entity_type || '', '');
  const entityId = pgSyncEntityId(entry.entityId || entry.entity_id || '');
  const payload = entry.payload && typeof entry.payload === 'object' ? entry.payload : {};
  if (!pgSyncRowIsLocal({
    origin_instance_id: entry.originInstanceId || entry.origin_instance_id || payload.originInstanceId || payload.origin_instance_id || '',
    current_owner_instance_id: entry.currentOwnerInstanceId || entry.current_owner_instance_id || payload.currentOwnerInstanceId || payload.current_owner_instance_id || '',
  }, localInstanceId)) return false;
  const recordKey = entityType === 'folder' ? 'folder' : entityType === 'prompt' ? 'prompt' : entityType === 'ctm_session' ? 'task' : '';
  const payloadRow = pgSyncPayloadRecord(payload, recordKey);
  if (Object.keys(payloadRow).length && !pgSyncRowIsLocal(payloadRow, localInstanceId)) return false;
  if (entityType === 'setting' && entityId) {
    const mapped = await client.query(
      `SELECT origin_instance_id
         FROM ctm.sync_id_map
        WHERE entity_type = 'setting' AND local_entity_id = $1
        ORDER BY updated_at DESC
        LIMIT 1`,
      [entityId],
    );
    const origin = pgHostedToken(mapped.rows[0]?.origin_instance_id || '', '');
    if (origin && origin !== localInstanceId) return false;
  }
  return true;
}

async function pgRepairDeferredLinks(client, limit) {
  const { rows } = await client.query(
    `SELECT *
       FROM ctm.sync_peer_conflicts
      WHERE reason = 'deferred_link' AND status = 'open'
      ORDER BY last_seen_at ASC, id ASC
      LIMIT $1`,
    [Math.max(1, Math.min(1000, Number(limit) || 100))],
  );
  const repaired = [];
  for (const row of rows) {
    let detail = {};
    try { detail = JSON.parse(row.detail || '{}'); } catch { /* expected: JSON.parse of sync_peer_conflicts.detail — a malformed detail leaves every token empty, so the guard below `continue`s and the conflict row stays open for the next repair pass */ }
    const entityType = pgHostedToken(detail.entityType || detail.entity_type || '', '');
    const targetEntityType = pgHostedToken(detail.targetEntityType || detail.target_entity_type || '', '');
    const field = pgHostedToken(detail.field || '', '');
    const entityId = pgSyncEntityId(detail.entityId || detail.entity_id || '');
    const originTargetId = pgSyncEntityId(detail.originTargetId || detail.origin_target_id || '');
    const table = entityType === 'prompt' ? 'prompts' : entityType === 'folder' ? 'folders' : '';
    const allowed = entityType === 'prompt' ? new Set(['folder_id', 'parent_id']) : new Set(['parent_id']);
    if (!table || !allowed.has(field) || !targetEntityType || !entityId || !originTargetId) continue;
    const origin = pgHostedToken(row.source_instance_id || '', '');
    const localChildId = await pgGetSyncLocalEntityId(client, entityType, origin, entityId);
    const localTargetId = await pgGetSyncLocalEntityId(client, targetEntityType, origin, originTargetId);
    if (!localChildId || !localTargetId) continue;
    const update = await client.query(
      `UPDATE ctm.${table} SET ${field} = $1 WHERE id = $2`,
      [pgSyncInteger(localTargetId, 0), pgSyncInteger(localChildId, 0)],
    );
    if (!(update.rowCount || 0)) continue;
    await client.query(
      `UPDATE ctm.sync_peer_conflicts
          SET status = 'resolved', resolved_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS'),
              last_seen_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
        WHERE id = $1`,
      [row.id],
    );
    repaired.push({ entityType, entityId, field, targetEntityType, originTargetId });
  }
  return repaired;
}
// @a4-epilogue-begin
srv.$provide({
  get conversationProjectionPg() { return conversationProjectionPg; },
  get harvestStateSelect() { return harvestStateSelect; },
  get modelDefaultSelect() { return modelDefaultSelect; },
  get modelTaskScoreSelect() { return modelTaskScoreSelect; },
  get PROMOTION_STATUS_CASE() { return PROMOTION_STATUS_CASE; },
  get trainingRunSelect() { return trainingRunSelect; },
  get SKILL_ALLOWED_FIELDS() { return SKILL_ALLOWED_FIELDS; }, get sessionSelect() { return sessionSelect; },
  get ctmSessionSelect() { return ctmSessionSelect; }, get agentSessionSelect() { return agentSessionSelect; },
  get pgResolveCtmColumn() { return pgResolveCtmColumn; }, get entitySelect() { return entitySelect; },
  get entityEditDistance() { return entityEditDistance; },
  get insightGroupSelect() { return insightGroupSelect; },
  get insightSkillSelect() { return insightSkillSelect; },
  get insightRecommendationSelect() { return insightRecommendationSelect; },
  get modelProviderSelect() { return modelProviderSelect; },
  get modelProviderListSelect() { return modelProviderListSelect; },
  get modelProviderEnabledSelect() { return modelProviderEnabledSelect; },
  get modelRegistrySelect() { return modelRegistrySelect; },
  get PG_VALID_ROUTE_POLICIES() { return PG_VALID_ROUTE_POLICIES; },
  get sortModelProvidersByRoutePolicyPg() { return sortModelProvidersByRoutePolicyPg; },
  get pgValidAuthMethods() { return pgValidAuthMethods; },
  get scrollbackIdentitySelect() { return scrollbackIdentitySelect; },
  get normScrollbackIdentity() { return normScrollbackIdentity; },
  get sessionAnalysisSelect() { return sessionAnalysisSelect; },
  get analysisRunSelect() { return analysisRunSelect; },
  get pgNormalizeAgentType() { return pgNormalizeAgentType; },
  get pgMergeCtmAgent() { return pgMergeCtmAgent; },
  get pgCleanupDetachedProviderChildCtmSession() { return pgCleanupDetachedProviderChildCtmSession; },
  get pgHostedToken() { return pgHostedToken; },
  get pgCurrentHostedInstanceId() { return pgCurrentHostedInstanceId; },
  get pgSyncPayloadText() { return pgSyncPayloadText; },
  get pgParseSyncPayload() { return pgParseSyncPayload; },
  get pgRecordSyncPeerConflict() { return pgRecordSyncPeerConflict; },
  get pgApplySyncSnapshotDomainEntry() { return pgApplySyncSnapshotDomainEntry; },
  get pgSyncFeatureEnabled() { return pgSyncFeatureEnabled; },
  get pgSyncOutboxCreatedBefore() { return pgSyncOutboxCreatedBefore; },
  get pgSyncEntityLastShippedAt() { return pgSyncEntityLastShippedAt; },
  get pgDomainOutboxEntryIsLocal() { return pgDomainOutboxEntryIsLocal; },
  get pgRepairDeferredLinks() { return pgRepairDeferredLinks; },
}, 'ffffcfcfffffffffffffcffffffffffffffffffff');
}; // @a4-epilogue-end

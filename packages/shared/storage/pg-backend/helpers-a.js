// @a4-section pg-backend/helpers-a -- moved verbatim from ../pg-backend.js (V lines 24-1146) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let crypto, normalizeParams;
srv.$mirrors({
  crypto: (v) => { crypto = v; }, normalizeParams: (v) => { normalizeParams = v; },
});
// @a4-prelude-end

function intOption(value, min, max) {
  if (value == null || value === '') return null;
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n)) return null;
  return Math.max(min, Math.min(n, max));
}

function stringOption(value, max = 256) {
  if (value == null || value === '') return null;
  return String(value).slice(0, max);
}


let PG_POOL_ERROR_HANDLER_INSTALLED; srv.$step(() => { (PG_POOL_ERROR_HANDLER_INSTALLED = Symbol.for('memda.storage.pgPoolErrorHandlerInstalled')); }, 'const');
const PROJECT_JOURNAL_OPEN_WORK_LIMIT = 25;
const PREPARED_READ_OPS = new Set([
  'getSetting',
  'getKv',
  'getCheckpoint',
  'getSchedulerJobState',
  'countSessionMessageRows',
]);
const READ_CACHE_GROUP = Object.freeze({
  getSetting: 'ctm.settings',
  getKv: 'memda.kv_store',
  getCheckpoint: 'memda.loop_checkpoints',
  getSchedulerJobState: 'memda.scheduler_job_state',
  countSessionMessageRows: 'ctm.session_message_rows',
});
const WRITE_CACHE_GROUPS = Object.freeze({
  setSetting: ['ctm.settings'],
  setKv: ['memda.kv_store'],
  deleteKv: ['memda.kv_store'],
  upsertCheckpoint: ['memda.loop_checkpoints'],
  upsertSchedulerJobState: ['memda.scheduler_job_state'],
  deleteSchedulerJobState: ['memda.scheduler_job_state'],
  replaceSessionMessages: ['ctm.session_message_rows'],
  replaceSessionMessageRows: ['ctm.session_message_rows'],
  appendSessionMessageRows: ['ctm.session_message_rows'],
  appendSingleSessionMessageRow: ['ctm.session_message_rows'],
  appendSessionMessageRowsChunk: ['ctm.session_message_rows'],
});
// Audited one-statement write handlers only. Native libpq pipelining cannot
// execute handlers that need a query result to construct a later statement.
const PIPELINE_SAFE_OPS = new Set([
  'setSetting',
  'deleteFolder',
  'deleteTemplate',
  'trackPromptUsage',
  'addPermRule',
  'removePermRule',
  'setPermRuleExceptions',
  'upsertPermissionRule',
  'deletePermissionRule',
  'updateReview',
  'deleteReview',
  'updateReviewComment',
  'toggleAutoApproval',
  'deleteAutoApproval',
  'toggleApprovalRule',
  'deleteApprovalRule',
  'incrementApprovalRuleMatch',
  'setKv',
  'deleteKv',
  'setOwner',
  'supersedeOpenCodingJournals',
  'updateMemoryExtraction',
  'updateMemoryClassification',
  'upsertCheckpoint',
  'setCurrentLocation',
  'clearCurrentLocation',
  'upsertSchedulerJobState',
  'deleteSchedulerJobState',
  'insertKnowledge',
  'supersedeKnowledge',
  'updateKnowledgeStatus',
  'confirmKnowledge',
  'updateKnowledgeEntityLinks',
  'storeEmbedding',
  'insertAuthProfile',
  'toggleHook',
  'deleteHook',
  'upsertSlackThread',
  'deleteExpiredSlackThreads',
  'insertDailySummary',
  'updateWorkspace',
  'deleteWorkspace',
  'insertAgentRunnerEvaluation',
  'resolveApprovalDecision',
  'releaseChannelMessageEvent',
  'pruneChannelMessageEvents',
  'pruneChannelOutboundLocks',
  'insertCodingSession',
  'markBenchmarkGenerated',
  'updateImageAnnotations',
  'deleteImage',
  'upsertSession',
  'insertBenchmarkResult',
  'insertModelEvaluation',
  'insertQuestion',
  'answerQuestion',
  'insertPerson',
  'insertPersona',
  'clearSessionSurfacePreference',
  'insertShadowResult',
  'updateShadowResultEval',
  'insertSkill',
  'insertSkillExecution',
  'setSlackDmAlias',
  'addStartupTask',
  'updateStartupTaskLabel',
  'updateStartupTaskMcpProfile',
  'updateStartupTaskBranch',
  'updateStartupTaskCwd',
  'updateStartupTaskAgentSession',
  'removeStartupTask',
  'markStartupTaskExited',
  'markStartupTaskUserPromptInput',
  'clearStartupTasks',
  'insertChatMessage',
  'updateHarvestState',
  'setModelDefault',
  'upsertModelTaskScore',
  'insertTrainingRun',
  'updateTrainingRun',
  'removeSessionFromWorkspace',
  'archiveMemory',
  'archiveMemoryIfUnrecalled',
  'updateSkillStats',
  'expireSessions',
  'deleteAgentSessionForCtm',
  'deleteAgentSessionIdentity',
  'insertEntity',
  'upsertModelProvider',
  'setProviderAuthMethod',
  'deleteModelProvider',
  'upsertModelRegistryEntry',
  'deleteModelRegistryEntry',
  'deleteModelRegistryByProvider',
  'clearScrollbackIdentities',
  'setScrollbackIdentity',
  'upsertSessionAnalysis',
  'deleteSessionAnalysis',
  'deleteStaleAnalyses',
  'completeAnalysisRun',
  'updateSessionModel',
  'updateSessionLastFootprint',
  'appendSingleSessionMessageRow',
]);

function cacheKey(name, args) {
  try {
    return `${READ_CACHE_GROUP[name]}\t${name}\t${JSON.stringify(args, (_key, value) => (
      typeof value === 'bigint' ? value.toString() : value
    ))}`;
  } catch {
    return null;
  }
}

function cloneCacheValue(value) {
  if (typeof structuredClone === 'function') return structuredClone(value);
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function preparedQueryable(queryable, ctx, enabled) {
  if (!enabled || !ctx || !PREPARED_READ_OPS.has(ctx.name)) return queryable;
  let first = true;
  return {
    __pgPreparedTop5: true,
    query(text, params, ...rest) {
      if (!first || typeof text !== 'string') return queryable.query(text, params, ...rest);
      first = false;
      return queryable.query({
        // Named statements are deliberately limited to these five fixed SQL
        // shapes. With PgBouncer transaction pooling this opt-in requires
        // PgBouncer max_prepared_statements support (1.21+).
        name: `storage_${ctx.name.toLowerCase()}_v1`,
        text,
        values: Array.isArray(params) ? normalizeParams(params) : params,
      }, ...rest);
    },
  };
}

function pgPoolConfig(url, opts = {}) {
  const cfg = { connectionString: url };
  const max = intOption(opts.max == null ? opts.poolMax : opts.max, 1, 1024);
  const connectionTimeoutMillis = intOption(opts.connectionTimeoutMillis, 0, 24 * 60 * 60 * 1000);
  const idleTimeoutMillis = intOption(opts.idleTimeoutMillis, 0, 24 * 60 * 60 * 1000);
  const maxUses = intOption(opts.maxUses, 1, 1000000);
  const maxLifetimeSeconds = intOption(opts.maxLifetimeSeconds, 1, 24 * 60 * 60);
  const statementTimeout = intOption(opts.statement_timeout == null ? opts.statementTimeoutMillis : opts.statement_timeout, 0, 24 * 60 * 60 * 1000);
  const queryTimeout = intOption(opts.query_timeout == null ? opts.queryTimeoutMillis : opts.query_timeout, 0, 24 * 60 * 60 * 1000);
  const applicationName = stringOption(opts.application_name == null ? opts.applicationName : opts.application_name);
  if (max != null) cfg.max = max;
  if (connectionTimeoutMillis != null) cfg.connectionTimeoutMillis = connectionTimeoutMillis;
  if (idleTimeoutMillis != null) cfg.idleTimeoutMillis = idleTimeoutMillis;
  if (maxUses != null) cfg.maxUses = maxUses;
  if (maxLifetimeSeconds != null) cfg.maxLifetimeSeconds = maxLifetimeSeconds;
  if (statementTimeout != null) cfg.statement_timeout = statementTimeout;
  if (queryTimeout != null) cfg.query_timeout = queryTimeout;
  if (applicationName != null) cfg.application_name = applicationName;
  return cfg;
}

function pgPoolApplicationName(opts = {}) {
  return stringOption(opts.application_name == null ? opts.applicationName : opts.application_name) || 'postgres';
}

function pgPoolErrorMessage(err) {
  if (!err) return 'unknown error';
  const msg = err.message || String(err);
  const parts = [];
  if (err.code) parts.push(`code=${err.code}`);
  if (msg) parts.push(String(msg).slice(0, 500));
  return parts.join(': ') || 'unknown error';
}

function warnPgPoolError(logger, message) {
  try {
    const sink = logger && typeof logger.warn === 'function' ? logger : console;
    sink.warn(message);
  } catch { /* expected: logger.warn inside the pool 'error' listener — a throw here would escape node-pg's EventEmitter error path and crash the process; the pool has already evicted the failed idle client */ }
}

function defaultPgPoolErrorHandler(err, _client, opts = {}) {
  const app = pgPoolApplicationName(opts);
  warnPgPoolError(opts.logger, `[storage] ${app} pg pool idle client error ${pgPoolErrorMessage(err)}`);
}

function attachPgPoolErrorHandler(pool, opts = {}) {
  if (!pool || typeof pool.on !== 'function') return pool;
  if (opts.poolErrorHandler === false) return pool;
  if (pool[PG_POOL_ERROR_HANDLER_INSTALLED]) return pool;
  const handler = typeof opts.poolErrorHandler === 'function'
    ? opts.poolErrorHandler
    : (err, client) => defaultPgPoolErrorHandler(err, client, opts);
  pool.on('error', (err, client) => {
    try {
      const result = handler(err, client, pool);
      if (result && typeof result.catch === 'function') {
        result.catch((handlerErr) => {
          warnPgPoolError(opts.logger, `[storage] ${pgPoolApplicationName(opts)} pg pool error handler failed ${pgPoolErrorMessage(handlerErr)}`);
        });
      }
    } catch (handlerErr) {
      warnPgPoolError(opts.logger, `[storage] ${pgPoolApplicationName(opts)} pg pool error handler failed ${pgPoolErrorMessage(handlerErr)}`);
    }
  });
  try { pool[PG_POOL_ERROR_HANDLER_INSTALLED] = true; } catch { /* expected: installed-marker write on a frozen/non-extensible pool stub — the 'error' listener is already attached above; a repeat install only adds a second idempotent warn-only listener */ }
  return pool;
}

function createPgPool(url, opts = {}) {
  if (!url) throw new Error('createPgPool requires a connection url');
  const { Pool } = require('pg'); // lazy: only when Postgres is enabled
  return attachPgPoolErrorHandler(new Pool(pgPoolConfig(url, opts)), opts);
}

let ShadowBaseBehindError; srv.$step(() => { (ShadowBaseBehindError = class ShadowBaseBehindError extends Error {
  constructor(sessionId, have, want, reason = 'base-behind') {
    super(`session_message_rows base is not safe to append for ${sessionId || '(unknown)'}: have ${have}, want ${want} (${reason})`);
    this.name = 'ShadowBaseBehindError';
    this.code = 'SHADOW_BASE_BEHIND';
    this.sessionId = sessionId || '';
    this.have = Number.isFinite(Number(have)) ? Number(have) : null;
    this.want = Number.isFinite(Number(want)) ? Number(want) : null;
    this.reason = reason;
  }
}); }, 'class');

function isShadowBaseBehindError(err) {
  return !!err && (err.code === 'SHADOW_BASE_BEHIND' || err.name === 'ShadowBaseBehindError');
}

function metricQueryable(q, ctx, recorder) {
  if (!q || !recorder || q.__pgMetricSafe) return q;
  const emit = (phase, ms, opts = {}) => {
    try { recorder(ctx, phase, ms, opts); } catch { /* expected: metric recorder callback — a throwing recorder must not fail the query it timed; the query's own result/rejection is already propagating on its own path */ }
  };
  const queryDirect = async (target, text, params, rest) => {
    const start = process.hrtime.bigint();
    try {
      const result = await target.query(text, params, ...rest);
      emit('pg_query', Number(process.hrtime.bigint() - start) / 1e6);
      return result;
    } catch (e) {
      emit('pg_query', Number(process.hrtime.bigint() - start) / 1e6, { error: true });
      throw e;
    }
  };
  const wrapped = {
    __pgMetricSafe: true,
    query: async (text, params, ...rest) => {
      if (typeof q.connect !== 'function' || typeof q.release === 'function') {
        return queryDirect(q, text, params, rest);
      }
      const waitStart = process.hrtime.bigint();
      let client;
      try {
        client = await q.connect();
        emit('pg_pool_wait', Number(process.hrtime.bigint() - waitStart) / 1e6);
      } catch (e) {
        emit('pg_pool_wait', Number(process.hrtime.bigint() - waitStart) / 1e6, { error: true });
        throw e;
      }
      try {
        return await queryDirect(client, text, params, rest);
      } finally {
        client.release();
      }
    },
  };
  if (typeof q.connect === 'function' && typeof q.release !== 'function') {
    wrapped.connect = async (...a) => {
      const waitStart = process.hrtime.bigint();
      try {
        const client = await q.connect(...a);
        emit('pg_pool_wait', Number(process.hrtime.bigint() - waitStart) / 1e6);
        return metricQueryable(client, ctx, recorder);
      } catch (e) {
        emit('pg_pool_wait', Number(process.hrtime.bigint() - waitStart) / 1e6, { error: true });
        throw e;
      }
    };
  }
  if (typeof q.release === 'function') wrapped.release = (...a) => q.release(...a);
  return wrapped;
}

// Wrap a pg pool/client so every bound param array is NUL-/BigInt-normalized
// before it reaches Postgres — the same rule backfill and the comparator use, so
// a value SQLite holds but Postgres cannot (a U+0000) is stripped consistently
// instead of erroring the live write. Handlers may also call queryable.connect()
// (withPgTx) or client.release(); those are passed through, connect() returning
// a wrapped client so params inside a transaction are normalized too.
function nulSafeQueryable(q) {
  if (!q || q.__nulSafe) return q;
  const wrapped = {
    __nulSafe: true,
    query: (text, params, ...rest) => (
      Array.isArray(params)
        ? q.query(text, normalizeParams(params), ...rest)
        : q.query(text, params, ...rest)
    ),
  };
  if (typeof q.connect === 'function') {
    wrapped.connect = async (...a) => nulSafeQueryable(await q.connect(...a));
  }
  if (typeof q.release === 'function') wrapped.release = (...a) => q.release(...a);
  return wrapped;
}

// Unit-normalize a vector. sqlite-vec quantizes with 'unit' (normalize → int8),
// so the Postgres side must also operate on unit vectors for L2 KNN to rank
// consistently. Stored embeddings are expected unit-normalized too.
function unitNormalize(v) {
  let s = 0;
  for (const x of v) s += x * x;
  s = Math.sqrt(s) || 1;
  return Array.from(v, (x) => x / s);
}

const PROMPT_DOMAIN_RULES = [
  { domain: 'coding', patterns: /\b(code|function|class|method|variable|bug|test|refactor|implement|api|endpoint|import|export|module|compile|syntax|type(script)?|lint|format|regex|array|object|string|int|float|boolean|null|undefined|return|async|await|promise|callback|error handling|unit test|integration test|debug|stack trace|exception|try.catch|react|component|hook|useState|useEffect|vue|angular|svelte|html|css|dom|frontend|backend|database|sql|orm|schema|migration|git|commit|branch|merge|pr|pull.request|npm|pip|cargo|maven|gradle|python|javascript|java|rust|go|ruby|php|swift|kotlin)\b/i },
  { domain: 'ops', patterns: /\b(deploy|restart|logs?|infra|server|docker|kubernetes|k8s|ci.?cd|pipeline|monitoring|alert|incident|ssh|nginx|aws|gcp|azure|terraform|ansible|helm|flyctl|fly\.io|port|process|daemon|cron|systemd|uptime|scaling|load.?balanc)\b/i },
  { domain: 'writing', patterns: /\b(draft|edit|summarize|article|blog|essay|write|rewrite|proofread|tone|voice|grammar|style guide|outline|paragraph|headline|copy|content|narrative|story|memo|report|document|template|format|structure)\b/i },
  { domain: 'research', patterns: /\b(compare|analyz|evaluat|investigat|research|benchmark|survey|pros.?cons|tradeoff|alternative|landscape|state of the art|literature|findings|methodology|data.?analysis|data.?science|metrics|statistics)\b/i },
  { domain: 'personal', patterns: /\b(schedule|remind|preference|habit|goal|todo|task list|journal|reflection|daily|weekly|morning|evening|workout|health|finance|budget|travel|recipe)\b/i },
  { domain: 'meta', patterns: /\b(prompt|ctm|memda|claude|anthropic|skill|harvest|session|workspace|mcp|embedding|memory|brain|ingestion|agent|copilot)\b/i },
];

function classifyPromptDomain(title, content) {
  const text = `${title || ''} ${content || ''}`.toLowerCase();
  const matched = [];
  for (const { domain, patterns } of PROMPT_DOMAIN_RULES) {
    const matches = text.match(new RegExp(patterns.source, 'gi'));
    if (matches && matches.length >= 1) matched.push({ domain, score: matches.length });
  }
  matched.sort((a, b) => b.score - a.score);
  const result = matched.slice(0, 2).map((m) => m.domain);
  return result.length > 0 ? result : ['general'];
}

function promptJson(value, fallback) {
  return JSON.stringify(value === undefined ? fallback : value);
}

// code_reviews / review_comments: integer columns cast to ::int so node-pg
// returns JS numbers matching better-sqlite3 (BIGINT would come back as string).
function reviewSelect(alias = 'r') {
  const r = alias;
  return [
    `${r}.id::int AS id`, `${r}.session_id`, `${r}.project_path`, `${r}.review_type`,
    `${r}.artifact_path`, `${r}.artifact_hash`, `${r}.base_ref`, `${r}.status`, `${r}.summary`,
    `${r}.file_count::int AS file_count`, `${r}.comment_count::int AS comment_count`,
    `${r}.created_at`, `${r}.updated_at`, `${r}.submitted_at`,
  ].join(', ');
}
function reviewCommentSelect(alias = 'c') {
  const c = alias;
  return [
    `${c}.id::int AS id`, `${c}.review_id::int AS review_id`, `${c}.file_path`,
    `${c}.line_start::int AS line_start`, `${c}.line_end::int AS line_end`, `${c}.side`,
    `${c}.anchor_kind`, `${c}.block_id`, `${c}.body`, `${c}.severity`, `${c}.status`,
    `${c}.ai_generated::int AS ai_generated`, `${c}.created_at`,
  ].join(', ');
}

// Review-comment field normalizers — must match packages/ctm/db.js exactly
// so a shadow row is byte-identical to the SQLite row.
const REVIEW_COMMENT_SEVERITIES = new Set(['comment', 'suggestion', 'issue', 'nit', 'question']);
const REVIEW_COMMENT_STATUSES = new Set(['open', 'resolved']);
const REVIEW_COMMENT_SIDES = new Set(['old', 'new']);
const REVIEW_COMMENT_ANCHORS = new Set(['line', 'block', 'file', 'page']);
function normReviewSeverity(v) { v = String(v || 'comment').trim().toLowerCase(); return REVIEW_COMMENT_SEVERITIES.has(v) ? v : 'comment'; }
function normReviewStatus(v) { v = String(v || 'open').trim().toLowerCase(); return REVIEW_COMMENT_STATUSES.has(v) ? v : 'open'; }
function normReviewSide(v) { v = String(v || 'new').trim().toLowerCase(); return REVIEW_COMMENT_SIDES.has(v) ? v : 'new'; }
function normReviewAnchor(v) { v = String(v || 'line').trim().toLowerCase(); return REVIEW_COMMENT_ANCHORS.has(v) ? v : 'line'; }

function autoApprovalSelect(alias = 'a') {
  const a = alias;
  return [`${a}.id::int AS id`, `${a}.pattern`, `${a}.response`, `${a}.label`, `${a}.category`,
    `${a}.enabled::int AS enabled`, `${a}.occurrences::int AS occurrences`, `${a}.created_at`].join(', ');
}
function approvalRuleSelect(alias = 'r') {
  const r = alias;
  // Column order matches SQLite `SELECT *` (table order, ALTER-added columns last)
  // so the order-sensitive set comparator hashes identical key orders; int columns
  // are cast so node-pg returns numbers (bigint/int8 would stringify) matching SQLite.
  return [`${r}.id::int AS id`, `${r}.pattern`, `${r}.label`, `${r}.description`, `${r}.category`,
    `${r}.risk_level`, `${r}.enabled::int AS enabled`, `${r}.times_matched::int AS times_matched`,
    `${r}.created_at`, `${r}.updated_at`, `${r}.command_signature`, `${r}.auto_learned_source`].join(', ');
}
// The `taskSelect` / `taskMetaSelect` / `taskRunSelect` /
// `taskNotificationSelect` projections and their TASK_UPDATE_COLS /
// TASK_RUN_UPDATE_COLS allowlists are gone with `memda.tasks` / `memda.task_runs`
// / `memda.task_notifications` (brain migration 97 drops the tables).
// `taskEventSelect` is gone with the
// `memda.task_events` handlers below (brain migration 99 drops the table).

function promptSelect(alias = 'p') {
  const p = alias;
  return [
    `${p}.id::int AS id`,
    `${p}.title`,
    `${p}.content`,
    `${p}.content_html`,
    `${p}.folder_id::int AS folder_id`,
    `${p}.context_type`,
    `${p}.tags`,
    `${p}.is_template::int AS is_template`,
    `${p}.template_vars`,
    `${p}.starred::int AS starred`,
    `${p}.sort_order::int AS sort_order`,
    `${p}.created_at`,
    `${p}.updated_at`,
    `COALESCE(${p}.origin_instance_id, '') AS origin_instance_id`,
    `COALESCE(${p}.current_owner_instance_id, '') AS current_owner_instance_id`,
    `COALESCE(${p}.sync_status, 'local_only') AS sync_status`,
    `${p}.pinned::int AS pinned`,
    `${p}.parent_id::int AS parent_id`,
    `${p}.lifecycle_status`,
    `${p}.domain_tags`,
  ].join(', ');
}

function promptVersionSelect(alias = 'v') {
  const v = alias;
  return [
    `${v}.id::int AS id`,
    `${v}.prompt_id::int AS prompt_id`,
    `${v}.version::int AS version`,
    `${v}.title`,
    `${v}.content`,
    `${v}.content_html`,
    `${v}.tags`,
    `${v}.created_at`,
    `${v}.message`,
  ].join(', ');
}

function folderSelect(alias = 'f') {
  const f = alias;
  return [
    `${f}.id::int AS id`,
    `${f}.name`,
    `${f}.parent_id::int AS parent_id`,
    `${f}.color`,
    `${f}.sort_order::int AS sort_order`,
    `${f}.created_at`,
  ].join(', ');
}

function templateSelect(alias = 't') {
  const t = alias;
  return [
    `${t}.id::int AS id`,
    `${t}.name`,
    `${t}.description`,
    `${t}.content`,
    `${t}.content_html`,
    `${t}.variables`,
    `${t}.category`,
    `${t}.created_at`,
  ].join(', ');
}

function chainSelect(alias = 'c') {
  const c = alias;
  return [
    `${c}.id::int AS id`,
    `${c}.name`,
    `${c}.description`,
    `${c}.created_at`,
    `${c}.updated_at`,
  ].join(', ');
}

function chainNodeSelect(alias = 'n') {
  const n = alias;
  return [
    `${n}.id::int AS id`,
    `${n}.chain_id::int AS chain_id`,
    `${n}.prompt_id::int AS prompt_id`,
    `${n}.node_type`,
    `${n}.position_x::float8 AS position_x`,
    `${n}.position_y::float8 AS position_y`,
    `${n}.config`,
    `${n}.sort_order::int AS sort_order`,
  ].join(', ');
}

function chainEdgeSelect(alias = 'e') {
  const e = alias;
  return [
    `${e}.id::int AS id`,
    `${e}.chain_id::int AS chain_id`,
    `${e}.from_node_id::int AS from_node_id`,
    `${e}.to_node_id::int AS to_node_id`,
    `${e}.condition`,
    `${e}.label`,
  ].join(', ');
}

function permRuleSelect(alias = 'r') {
  const r = alias;
  return [
    `${r}.id::int AS id`,
    `${r}.rule`,
    `${r}.list_type`,
    `${r}.scope`,
    `${r}.project`,
    `${r}.created_at`,
    `${r}.always_ask::int AS always_ask`,
    `${r}.exceptions`,
  ].join(', ');
}

function permissionRuleSelect(alias = 'r') {
  const r = alias;
  return [
    `${r}.id::int AS id`,
    `${r}.tool_name`,
    `${r}.pattern`,
    `${r}.action`,
    `${r}.project_path`,
    `${r}.created_at`,
  ].join(', ');
}

function permissionLogSelect(alias = 'l') {
  const l = alias;
  return [
    `${l}.id::int AS id`,
    `${l}.session_id`,
    `${l}.action_taken`,
    `${l}.timestamp`,
  ].join(', ');
}

function memorySelect(alias = 'm') {
  const m = alias;
  return [
    `${m}.id`,
    `${m}.source`,
    `${m}.source_id`,
    `${m}.source_channel`,
    `${m}.memory_type`,
    `${m}.direction`,
    `${m}.participants`,
    `${m}.subject`,
    `${m}.content`,
    `${m}.content_raw`,
    `${m}.metadata`,
    `${m}.importance`,
    `${m}.timestamp`,
    `${m}.ingested_at`,
    `${m}.consolidated_at`,
    `${m}.archived_at`,
    `${m}.extraction_status`,
    `${m}.domain`,
    `${m}.topic`,
    `${m}.last_accessed`,
    `${m}.access_count::int AS access_count`,
    `${m}.dedup_group`,
    `${m}.trigger_hint`,
  ].join(', ');
}

// Handlers below run inside the outbox-replay path with no logger
// threaded through the HANDLERS surface (they receive only `(pool, args)`).
// A rowCount===0 "target missing" outcome there is drift (PG lags SQLite,
// e.g. the row was never backfilled/converged yet), not an application
// error — throwing marks the outbox row 'error'/'dead' forever, since a
// replay of the SAME args can never make a nonexistent row exist. Warn once
// per (op,id) and let the caller return normally so the outbox row
// completes; reconcile-live.js owns closing the actual drift.
const _missingRowDriftWarned = new Set();
function warnMissingRowDrift(op, id) {
  const key = `${op}:${id}`;
  if (_missingRowDriftWarned.has(key)) return;
  if (_missingRowDriftWarned.size > 5000) _missingRowDriftWarned.clear();
  _missingRowDriftWarned.add(key);
  console.warn(`[storage] pg_handler ${op}: target row missing (id=${id}) — treating as missing-row-drift, not an error`);
}

function knowledgeSelect(alias = 'k') {
  const k = alias;
  return [
    `${k}.id`,
    `${k}.category`,
    `${k}.subject`,
    `${k}.predicate`,
    `${k}.object`,
    `${k}.confidence::float8 AS confidence`,
    `${k}.source_memory_ids`,
    `${k}.first_seen`,
    `${k}.last_confirmed`,
    `${k}.times_confirmed::int AS times_confirmed`,
    `${k}.superseded_by`,
    `${k}.status`,
    `${k}.valid_from`,
    `${k}.valid_to`,
    `${k}.extraction_method`,
    `${k}.subject_entity_id`,
    `${k}.object_entity_id`,
  ].join(', ');
}

const CURRENT_LOCATION_STATE_ID = 'owner-current-location';

function currentStateSelect(alias = 's') {
  const s = alias;
  return [
    `${s}.id`,
    `${s}.state_type`,
    `${s}.value`,
    `${s}.priority::int AS priority`,
    `${s}.started_at`,
    `${s}.expires_at`,
    `${s}.updated_at`,
  ].join(', ');
}

function checkpointSelect(alias = 'c') {
  const c = alias;
  return [
    `${c}.loop_name`,
    `${c}.last_run_at`,
    `${c}.last_memory_at`,
    `${c}.metadata`,
    `${c}.updated_at`,
  ].join(', ');
}

function parseCheckpointMetadata(value) {
  if (!value) return {};
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function sourceForCheckpoint(loopName, metadata = {}) {
  const raw = String(metadata.source || metadata.provider || metadata.adapter || loopName || '').toLowerCase();
  if (raw.includes('imessage') || raw.includes('sms')) return 'imessage';
  if (raw.includes('slack')) return 'slack';
  if (raw.includes('gmail') || raw.includes('email') || raw.includes('mail')) return 'email';
  if (raw.includes('calendar') || raw.includes('gcal')) return 'calendar';
  if (raw.includes('drive') || raw.includes('gws') || raw.includes('workspace')) return 'google_workspace';
  if (raw.includes('claude') || raw.includes('codex') || raw.includes('session')) return 'coding_sessions';
  return raw || 'unknown';
}

function schedulerStateSelect(alias = 's') {
  const s = alias;
  return [
    `${s}.job_name`,
    `${s}.last_run_at`,
    `${s}.last_finished_at`,
    `${s}.next_eligible_at`,
    `${s}.consecutive_errors::int AS consecutive_errors`,
    `${s}.last_error`,
    `${s}.run_count::int AS run_count`,
    `${s}.error_count::int AS error_count`,
    `${s}.updated_at`,
  ].join(', ');
}

const MEMORY_STOPWORDS = new Set([
  'a','an','the','and','or','but','to','of','in','on','at','for','with','from','by','as',
  'is','are','was','were','be','been','being','it','this','that','these','those',
  'my','me','i','you','your','our','we','us','he','she','they','them','his','her','their',
  'can','could','would','should','will','shall','may','might','do','does','did','done','have','has','had',
  'please','help','write','writing','make','made','read','reads','reading','like','about',
  'search','find','history','note','notes','some','any','so','if','then','just','also',
  'get','got','want','wants','need','needs','tell','give','show','what','who','whom','when','where','why','how',
  'up','out','over','into','than','too','very','more','most','here','there','now','today',
]);

function memoryQueryTerms(query, extraTerms) {
  const raw = String(query || '').toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}.@_+-]*/gu) || [];
  if (Array.isArray(extraTerms)) {
    for (const t of extraTerms) {
      const v = String(t || '').toLowerCase().trim();
      if (v) raw.push(v);
    }
  }
  const seen = new Set();
  const all = [];
  for (const t of raw) {
    if (!seen.has(t)) {
      seen.add(t);
      all.push(t);
    }
  }
  let signal = all.filter((t) => t.length >= 2 && !MEMORY_STOPWORDS.has(t));
  if (!signal.length) signal = all;
  return signal.slice(0, 12);
}

function memoryRecallHint(metadata) {
  try {
    const parsed = typeof metadata === 'string' ? JSON.parse(metadata || '{}') : (metadata || {});
    return String(parsed?.trigger_hint || '').trim();
  } catch { return ''; }
}

function effectiveMemoryRow(row) {
  if (row && row.content_raw == null) row.content_raw = row.content;
  return row || null;
}

async function withPgTx(queryable, fn) {
  if (!queryable || typeof queryable.connect !== 'function' || typeof queryable.release === 'function') return fn(queryable);
  const client = await queryable.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* expected: ROLLBACK after a failed withPgTx transaction — fails only when the connection itself died (ECONNRESET / 57P01), in which case the server already discarded the transaction; the original error is rethrown below and the client is released in finally */ }
    throw e;
  } finally {
    client.release();
  }
}

async function runSingle(queryable, sql, params = []) {
  return (await queryable.query(sql, params)).rows;
}

function heavyStatementTimeoutMs() {
  const raw = process.env.STORAGE_PG_HEAVY_STATEMENT_TIMEOUT_MS
    || process.env.CTM_DB_PG_HEAVY_STATEMENT_TIMEOUT_MS
    || process.env.MEMDA_DB_PG_HEAVY_STATEMENT_TIMEOUT_MS;
  const n = Math.trunc(Number(raw == null || raw === '' ? 60000 : raw));
  if (!Number.isFinite(n)) return 60000;
  return Math.max(0, Math.min(n, 10 * 60 * 1000));
}

function boundedLimit(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.trunc(n), 5000) : null;
}

/*
 * PgBackend — Postgres implementation of the storage contract. Chunk 2 covers
 * the proof-of-path ops only; coverage grows op-by-op alongside the SQLite
 * await-migration.
 *
 * `pg` is required LAZILY (inside the constructor) so that simply requiring the
 * storage index — which Chunk 1's SQLite-only wiring does on every boot — never
 * needs the `pg` package installed. It is only pulled when a PgBackend is
 * actually constructed (i.e. in a pg/shadow mode, where pg is expected).
 *
 * Each handler reproduces the EXACT return shape of the corresponding db.js /
 * brain.js function so a ShadowBackend comparison is meaningful:
 *   - getSetting: JSON-parse the text value, else the caller's default
 *   - setSetting: JSON.stringify on write (SQLite stores JSON-as-text); flushWal
 *                 is SQLite-only and has no Postgres analogue (MVCC)
 *   - getKv / setKv: raw text value (no JSON)
 *   - getOwnerName: owner row keyed 'name', raw text or null
 */
// auth_profiles: all TEXT columns (uuid PK), so no ::int casts. Column order
// matches SQLite `SELECT *` (table order) so the order-sensitive set comparator
// hashes identical key orders. metadata is JSON-as-TEXT — kept as text (the
// SQLite getters never JSON.parse it).
function authProfileSelect(alias = 'a') {
  const a = alias;
  return [`${a}.id`, `${a}.name`, `${a}.type`, `${a}.credentials_kv_key`,
    `${a}.metadata`, `${a}.created_at`, `${a}.updated_at`].join(', ');
}
const AUTH_PROFILE_UPDATE_COLS = ['name', 'type', 'credentials_kv_key', 'metadata'];
function hooksSelect(alias = 'h') {
  const h = alias;
  // Column order matches SQLite `SELECT *` (CREATE TABLE hooks order) so the
  // order-sensitive set comparator hashes identical key orders; int columns cast
  // so node-pg returns numbers (bigint/int8 would stringify) matching SQLite.
  return [`${h}.id::int AS id`, `${h}.event`, `${h}.action_type`, `${h}.action_config`,
    `${h}.filter`, `${h}.enabled::int AS enabled`, `${h}.created_at`].join(', ');
}
function slackThreadSelect(alias = 't') {
  const t = alias;
  // Column order matches SQLite `SELECT *` (table order) so the order-sensitive
  // set comparator hashes identical key orders. Every column is TEXT — no int
  // casts needed (id is a client-provided `channelId:threadTs` string PK).
  return [
    `${t}.id`,
    `${t}.channel_id`,
    `${t}.thread_ts`,
    `${t}.task_id`,
    `${t}.session_id`,
    `${t}.last_activity`,
    `${t}.last_seen_ts`,
    `${t}.created_at`,
  ].join(', ');
}
// memda.daily_summaries — all TEXT columns (no int casts); column order matches
// SQLite `SELECT *` (table order) so the order-sensitive set comparator hashes
// identical key orders.
function dailySummarySelect(alias = 'd') {
  const d = alias;
  return [`${d}.id`, `${d}.date`, `${d}.summary`, `${d}.stats`, `${d}.created_at`].join(', ');
}
function workspaceSelect(alias = 'w') {
  const w = alias;
  // Column order matches SQLite `SELECT *` (table order): id, name, color,
  // position, collapsed, created_at. int columns cast so node-pg returns JS
  // numbers (int8/bigint would stringify); id is TEXT so it needs no cast.
  return [
    `${w}.id`,
    `${w}.name`,
    `${w}.color`,
    `${w}.position::int AS position`,
    `${w}.collapsed::int AS collapsed`,
    `${w}.created_at`,
  ].join(', ');
}
// approval_ai_refinement_rules: column order matches SQLite `SELECT *` (table
// order, no ALTER-added columns). id cast to ::int (small surrogate ids);
// confidence (REAL→DOUBLE PRECISION) and last_seen_at_ms (INTEGER→BIGINT, epoch
// ms up to ~1.7e12 that node-pg would stringify as int8) cast to ::float8 so
// node-pg returns JS numbers matching better-sqlite3 (whole-number epoch ms are
// exact in float8, well under 2^53).
function approvalAiRefinementRuleSelect(alias = 'r') {
  const r = alias;
  return [
    `${r}.id::int AS id`, `${r}.fingerprint`, `${r}.provider_id`, `${r}.miss_type`, `${r}.source`,
    `${r}.status`, `${r}.detector_pattern`, `${r}.question_pattern`, `${r}.yes_pattern`,
    `${r}.anchor_pattern`, `${r}.tool_name`, `${r}.command_pattern`, `${r}.warning_pattern`,
    `${r}.approve_key`, `${r}.confidence::float8 AS confidence`, `${r}.rationale`,
    `${r}.sample_redacted_tail`, `${r}.validation_status`, `${r}.validation_message`,
    `${r}.telemetry_status`, `${r}.telemetry_error`,
    `${r}.last_seen_at_ms::float8 AS last_seen_at_ms`, `${r}.created_at`, `${r}.updated_at`,
  ].join(', ');
}
function approvalDecisionSelect(alias = 'd') {
  const d = alias;
  return [`${d}.id::int AS id`, `${d}.session_id`, `${d}.decision`, `${d}.decided_by`,
    `${d}.rule_id::int AS rule_id`, `${d}.risk_level`, `${d}.created_at`,
    `${d}.memda_request_id`, `${d}.memda_session_id`, `${d}.permission_schema_version::int AS permission_schema_version`,
    `${d}.permission_context_id`, `${d}.turn_id`, `${d}.provider_turn_id`, `${d}.runtime_turn_id`,
    `${d}.action_hash`, `${d}.plan_hash`,
    `${d}.intent_hash`, `${d}.intent_revision::int AS intent_revision`, `${d}.resolution_id`,
    `${d}.resolution_decision`, `${d}.resolution_mode`, `${d}.forward_state`, `${d}.forward_updated_at`,
    `${d}.approval_option_flags::int AS approval_option_flags`, `${d}.reason_code`, `${d}.policy_revision`, `${d}.analysis_revision`,
    `${d}.state_revision::int AS state_revision`, `${d}.result_status::int AS result_status`,
    `${d}.result_code`, `${d}.result_flags::int AS result_flags`, `${d}.result_reason`].join(', ');
}

const APPROVAL_OPTION_BITS = Object.freeze({ allow_once: 1, allow_always_project: 2, allow_always_user: 4, deny: 8 });
function approvalOptionFlags(options) {
  return (Array.isArray(options) ? options : []).reduce(
    (flags, option) => flags | (APPROVAL_OPTION_BITS[String(option || '')] || 0), 0,
  );
}
function approvalActionAllowed(flags, action) {
  const bit = APPROVAL_OPTION_BITS[String(action || '')] || 0;
  return bit !== 0 && (Number(flags) & bit) === bit;
}
function approvalEnum(value, allowed, fallback = '') {
  const candidate = String(value || '').trim().toLowerCase();
  return allowed.includes(candidate) ? candidate : fallback;
}
function approvalDigest(value) {
  const text = String(value || '');
  if (!text) return '';
  return /^[a-f0-9]{64}$/i.test(text)
    ? text.toLowerCase()
    : crypto.createHash('sha256').update(text).digest('hex');
}
function approvalRescuePatternSelect(alias = 'r') {
  const r = alias;
  // Column order matches SQLite `SELECT *` (table definition order). Small counter
  // columns cast ::int (node-pg stringifies BIGINT); the *_ms epoch columns hold
  // Date.now()-scale values (~1.75e12, beyond int4) so cast ::float8 to come back as
  // a JS number (exact below 2^53) matching what better-sqlite3 returns.
  return [
    `${r}.fingerprint`,
    `${r}.provider_id`,
    `${r}.detection_source`,
    `${r}.gate_reason`,
    `${r}.status`,
    `${r}.attempts::int AS attempts`,
    `${r}.successes::int AS successes`,
    `${r}.failures::int AS failures`,
    `${r}.consecutive_failures::int AS consecutive_failures`,
    `${r}.last_decision`,
    `${r}.last_outcome`,
    `${r}.last_diagnosis`,
    `${r}.rule_label`,
    `${r}.rule_description`,
    `${r}.approval_key`,
    `${r}.requires_enter::int AS requires_enter`,
    `${r}.promoted_rule_id::int AS promoted_rule_id`,
    `${r}.cooldown_until_ms::float8 AS cooldown_until_ms`,
    `${r}.last_warning_at_ms::float8 AS last_warning_at_ms`,
    `${r}.last_seen_at_ms::float8 AS last_seen_at_ms`,
    `${r}.last_attempt_at_ms::float8 AS last_attempt_at_ms`,
    `${r}.created_at`,
    `${r}.updated_at`,
  ].join(', ');
}
// memda.channel_message_events — every column is TEXT (id is a deterministic
// `channel:sha1(...)` string PK, no int casts). Column order matches SQLite
// `SELECT *` (CREATE TABLE order) so the order-sensitive set comparator hashes
// identical key orders.
function channelMessageEventSelect(alias = 'e') {
  const e = alias;
  return [
    `${e}.id`,
    `${e}.channel`,
    `${e}.account_id`,
    `${e}.conversation_id`,
    `${e}.thread_id`,
    `${e}.message_id`,
    `${e}.direction`,
    `${e}.origin`,
    `${e}.source`,
    `${e}.delivery_id`,
    `${e}.status`,
    `${e}.payload_hash`,
    `${e}.metadata`,
    `${e}.error`,
    `${e}.created_at`,
    `${e}.updated_at`,
    `${e}.attempts::float8 AS attempts`,
  ].join(', ');
}
// Mirror of brain.js evaluateClaimRetry — keep the two in lockstep (parity
// contract requires exact-equality on claimChannelMessageEvent results).
const CHANNEL_CLAIM_RETRYABLE_STATUSES = new Set(['claimed', 'failed']);
// Mirror of brain.js CHANNEL_EVENTS_READ_LIMIT_MAX (the paging read clamp).
const CHANNEL_EVENTS_READ_LIMIT_MAX = 50;
function parseChannelLedgerTimestampMs(value) {
  if (!value) return NaN;
  const s = String(value);
  return Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s) ? `${s.replace(' ', 'T')}Z` : s);
}
function evaluateChannelClaimRetry(event, { direction = 'inbound', leaseMs, retryDelayMs, maxAttempts, nowMs } = {}) {
  if (!event) return { retry: false };
  if (String(event.direction || '') !== String(direction || 'inbound')) return { retry: false };
  const status = String(event.status || '');
  if (!CHANNEL_CLAIM_RETRYABLE_STATUSES.has(status)) return { retry: false };
  const attempts = Number(event.attempts) || 0;
  if (attempts >= maxAttempts) return { retry: false, exhausted: true };
  const ageMs = nowMs - parseChannelLedgerTimestampMs(event.updated_at || event.created_at);
  const threshold = status === 'claimed' ? leaseMs : retryDelayMs;
  if (!Number.isFinite(ageMs) || ageMs < threshold) return { retry: false };
  return { retry: true };
}
// Mirror brain.js channelMessageEventId(): `${channel}:${sha1(canonical)}` over a
// JSON.stringify of [channel, accountId(default), conversationId, messageId]. The
// TEXT PK is derived identically on both engines, so nothing is id-forwarded.
function channelMessageEventId({ channel, accountId, conversationId, messageId } = {}) {
  if (!channel || !conversationId || !messageId) {
    throw new Error('Channel message event requires channel, conversationId, and messageId');
  }
  const canonical = JSON.stringify([
    String(channel),
    String(accountId || 'default'),
    String(conversationId),
    String(messageId),
  ]);
  const digest = require('crypto').createHash('sha1').update(canonical).digest('hex');
  return `${String(channel)}:${digest}`;
}
function encodeChannelLedgerMetadata(metadata) {
  if (metadata == null) return null;
  return typeof metadata === 'string' ? metadata : JSON.stringify(metadata);
}
// Top-level helper placed at the ‹FANOUT_HELPERS› marker in pg-backend.js
// (no row-shaped read helper needed — claimOutboundSend returns {claimed,id} and
// pruneChannelOutboundLocks returns a count, so no SELECT * projection is used).
function channelOutboundLockId({ channel, accountId, conversationId, threadId, contentHash } = {}) {
  const canonical = JSON.stringify([
    String(channel),
    String(accountId || 'default'),
    String(conversationId),
    threadId == null ? '' : String(threadId),
    String(contentHash),
  ]);
  return `${String(channel)}:${require('crypto').createHash('sha1').update(canonical).digest('hex')}`;
}
function codingSessionSelect(alias = 'c') {
  const c = alias;
  // Column order matches SQLite `SELECT *` (CREATE TABLE coding_agent_sessions
  // order) so the order-sensitive set comparator hashes identical key orders.
  // turns/git_committed/benchmark_generated cast ::int so node-pg returns numbers
  // (git_committed/benchmark_generated later int→bool coerced to mirror brain.js);
  // significance_score is DOUBLE PRECISION and comes back as a JS number natively;
  return [`${c}.id`, `${c}.session_id`, `${c}.prompt`,
    `${c}.turns::int AS turns`, `${c}.git_committed::int AS git_committed`,
    `${c}.significance_score`, `${c}.benchmark_generated::int AS benchmark_generated`,
    `${c}.classified_type`, `${c}.created_at`].join(', ');
}
// ctm.images: column order matches SQLite `SELECT *` (CREATE TABLE images order,
// ALTER-added columns last) so the order-sensitive set comparator hashes identical
// key orders. int columns cast so node-pg returns numbers (bigint/int8 would
// stringify) matching SQLite; prompt_id/width/height are nullable ints (NULL::int
// stays NULL). annotations is JSON-as-TEXT — kept as text (getImage never parses it).
function imageSelect(alias = 'i') {
  const i = alias;
  return [`${i}.id::int AS id`, `${i}.prompt_id::int AS prompt_id`, `${i}.filename`,
    `${i}.mime_type`, `${i}.file_path`, `${i}.annotations`,
    `${i}.width::int AS width`, `${i}.height::int AS height`, `${i}.created_at`].join(', ');
}
// ctm.ctm_runtime_input_envelopes: column order matches SQLite `SELECT *` (table
// definition order). created_at_ms/accepted_at_ms/delivered_at_ms/updated_at_ms
// are SQLite INTEGER → PG BIGINT; parseRuntimeInputEnvelope re-numbers them in JS
// (Number()), exactly mirroring db.js `_parseRuntimeInputEnvelope`, so the read
// returns the SAME dual-key envelope object the SQLite getter returns.
function runtimeInputEnvelopeSelect(alias = 'e') {
  const e = alias;
  return [
    `${e}.input_id`, `${e}.ctm_session_id`, `${e}.agent_session_id`, `${e}.mode`,
    `${e}.source`,
    `${e}.created_at_ms::bigint AS created_at_ms`, `${e}.accepted_at_ms::bigint AS accepted_at_ms`,
    `${e}.delivered_at_ms::bigint AS delivered_at_ms`, `${e}.result`,
    `${e}.updated_at_ms::bigint AS updated_at_ms`,
  ].join(', ');
}
// Mirrors db.js `_parseRuntimeInputEnvelope` byte-for-byte (dual camel/snake keys,
// JSON-parsed attachments/metadata, Number()-coerced *_ms fields).
function parseRuntimeInputEnvelope(row) {
  if (!row) return null;
  return {
    inputId: row.input_id,
    input_id: row.input_id,
    ctmSessionId: row.ctm_session_id,
    ctm_session_id: row.ctm_session_id,
    agentSessionId: row.agent_session_id || '',
    agent_session_id: row.agent_session_id || '',
    mode: row.mode || 'mailbox',
    source: row.source || 'runtime',
    text: '',
    attachments: [],
    attachments_json: '[]',
    createdAtMs: Number(row.created_at_ms || 0),
    created_at_ms: Number(row.created_at_ms || 0),
    acceptedAtMs: Number(row.accepted_at_ms || 0),
    accepted_at_ms: Number(row.accepted_at_ms || 0),
    deliveredAtMs: Number(row.delivered_at_ms || 0),
    delivered_at_ms: Number(row.delivered_at_ms || 0),
    result: row.result || 'pending',
    resultReason: '',
    result_reason: '',
    metadata: {},
    metadata_json: '{}',
    updatedAtMs: Number(row.updated_at_ms || 0),
    updated_at_ms: Number(row.updated_at_ms || 0),
  };
}
// Mirrors db.js `normalizeInputEnvelope` (packages/ctm/lib/runtime-contract.js)
// so the row PG stores is identical to what SQLite stores for the same input.
const RIE_MODES = new Set(['inline', 'mailbox', 'steer']);
const RIE_SOURCES = new Set(['composer', 'queue', 'mobile', 'api', 'hook', 'runtime']);
const RIE_RESULTS = new Set(['pending', 'accepted', 'delivered', 'deferred', 'rejected', 'cancelled']);
function rieCleanString(v, max = 1000) { return String(v == null ? '' : v).trim().slice(0, max); }
function rieCleanNumber(v, fb = 0) { const n = Number(v); return Number.isFinite(n) ? n : fb; }
function rieEnum(v, allowed, fb) { const c = rieCleanString(v, 80).toLowerCase(); return allowed.has(c) ? c : fb; }
function normalizeRuntimeInputEnvelope(input = {}) {
  const inputId = rieCleanString(input.inputId || input.input_id || '', 200) || `input_${require('crypto').randomUUID()}`;
  return {
    inputId,
    ctmSessionId: rieCleanString(input.ctmSessionId || input.ctm_session_id || input.sessionId || input.session_id, 160),
    agentSessionId: rieCleanString(input.agentSessionId || input.agent_session_id || '', 200),
    mode: rieEnum(input.mode, RIE_MODES, 'mailbox'),
    source: rieEnum(input.source, RIE_SOURCES, 'runtime'),
    createdAtMs: rieCleanNumber(input.createdAtMs || input.created_at_ms, Date.now()),
    acceptedAtMs: rieCleanNumber(input.acceptedAtMs || input.accepted_at_ms, 0),
    deliveredAtMs: rieCleanNumber(input.deliveredAtMs || input.delivered_at_ms, 0),
    result: rieEnum(input.result, RIE_RESULTS, 'pending'),
  };
}
// @a4-epilogue-begin
srv.$provide({
  get PROJECT_JOURNAL_OPEN_WORK_LIMIT() { return PROJECT_JOURNAL_OPEN_WORK_LIMIT; },
  get READ_CACHE_GROUP() { return READ_CACHE_GROUP; }, get WRITE_CACHE_GROUPS() { return WRITE_CACHE_GROUPS; },
  get PIPELINE_SAFE_OPS() { return PIPELINE_SAFE_OPS; }, get cacheKey() { return cacheKey; },
  get cloneCacheValue() { return cloneCacheValue; }, get preparedQueryable() { return preparedQueryable; },
  get pgPoolConfig() { return pgPoolConfig; }, get warnPgPoolError() { return warnPgPoolError; },
  get attachPgPoolErrorHandler() { return attachPgPoolErrorHandler; },
  get createPgPool() { return createPgPool; }, get ShadowBaseBehindError() { return ShadowBaseBehindError; },
  get isShadowBaseBehindError() { return isShadowBaseBehindError; },
  get metricQueryable() { return metricQueryable; }, get nulSafeQueryable() { return nulSafeQueryable; },
  get unitNormalize() { return unitNormalize; }, get classifyPromptDomain() { return classifyPromptDomain; },
  get promptJson() { return promptJson; }, get reviewSelect() { return reviewSelect; },
  get reviewCommentSelect() { return reviewCommentSelect; },
  get normReviewSeverity() { return normReviewSeverity; }, get normReviewStatus() { return normReviewStatus; },
  get normReviewSide() { return normReviewSide; }, get normReviewAnchor() { return normReviewAnchor; },
  get autoApprovalSelect() { return autoApprovalSelect; },
  get approvalRuleSelect() { return approvalRuleSelect; }, get promptSelect() { return promptSelect; },
  get promptVersionSelect() { return promptVersionSelect; }, get folderSelect() { return folderSelect; },
  get templateSelect() { return templateSelect; }, get chainSelect() { return chainSelect; },
  get chainNodeSelect() { return chainNodeSelect; }, get chainEdgeSelect() { return chainEdgeSelect; },
  get permRuleSelect() { return permRuleSelect; }, get permissionRuleSelect() { return permissionRuleSelect; },
  get permissionLogSelect() { return permissionLogSelect; }, get memorySelect() { return memorySelect; },
  get warnMissingRowDrift() { return warnMissingRowDrift; }, get knowledgeSelect() { return knowledgeSelect; },
  get CURRENT_LOCATION_STATE_ID() { return CURRENT_LOCATION_STATE_ID; },
  get currentStateSelect() { return currentStateSelect; }, get checkpointSelect() { return checkpointSelect; },
  get parseCheckpointMetadata() { return parseCheckpointMetadata; },
  get sourceForCheckpoint() { return sourceForCheckpoint; },
  get schedulerStateSelect() { return schedulerStateSelect; },
  get memoryQueryTerms() { return memoryQueryTerms; }, get memoryRecallHint() { return memoryRecallHint; },
  get effectiveMemoryRow() { return effectiveMemoryRow; }, get withPgTx() { return withPgTx; },
  get runSingle() { return runSingle; }, get heavyStatementTimeoutMs() { return heavyStatementTimeoutMs; },
  get boundedLimit() { return boundedLimit; }, get authProfileSelect() { return authProfileSelect; },
  get AUTH_PROFILE_UPDATE_COLS() { return AUTH_PROFILE_UPDATE_COLS; },
  get hooksSelect() { return hooksSelect; }, get slackThreadSelect() { return slackThreadSelect; },
  get dailySummarySelect() { return dailySummarySelect; }, get workspaceSelect() { return workspaceSelect; },
  get approvalAiRefinementRuleSelect() { return approvalAiRefinementRuleSelect; },
  get approvalDecisionSelect() { return approvalDecisionSelect; },
  get APPROVAL_OPTION_BITS() { return APPROVAL_OPTION_BITS; },
  get approvalOptionFlags() { return approvalOptionFlags; },
  get approvalActionAllowed() { return approvalActionAllowed; }, get approvalEnum() { return approvalEnum; },
  get approvalDigest() { return approvalDigest; },
  get approvalRescuePatternSelect() { return approvalRescuePatternSelect; },
  get channelMessageEventSelect() { return channelMessageEventSelect; },
  get CHANNEL_EVENTS_READ_LIMIT_MAX() { return CHANNEL_EVENTS_READ_LIMIT_MAX; },
  get evaluateChannelClaimRetry() { return evaluateChannelClaimRetry; },
  get channelMessageEventId() { return channelMessageEventId; },
  get encodeChannelLedgerMetadata() { return encodeChannelLedgerMetadata; },
  get channelOutboundLockId() { return channelOutboundLockId; },
  get codingSessionSelect() { return codingSessionSelect; }, get imageSelect() { return imageSelect; },
  get runtimeInputEnvelopeSelect() { return runtimeInputEnvelopeSelect; },
  get parseRuntimeInputEnvelope() { return parseRuntimeInputEnvelope; },
  get normalizeRuntimeInputEnvelope() { return normalizeRuntimeInputEnvelope; },
}, 'ccccfffffffcfffffffffffffffffffffffffffcfffffffffffffcffffffcffffffcfffffffff');
}; // @a4-epilogue-end

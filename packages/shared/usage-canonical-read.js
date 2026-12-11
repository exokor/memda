'use strict';

// SQL is the authority for selection, paging and aggregation.  The selected
// population is evaluated once per read into a connection-private TEMP table
// and never materialized in JavaScript.
const crypto = require('node:crypto');
const { decimalAdd } = require('./usage-pricing');
const { normalizeTokenUsage } = require('./usage-contract');
const OWNERS = new Set(['ctm', 'memda']);
const SCOPES = new Set(['session', 'prompt_tree', 'agent_direct', 'agent_tree', 'task_tree', 'turn_tree']);
const VIEWS = new Set(['latest_recorded', 'original_estimate', 'explicit_reprice']);
const ID = /^[A-Za-z0-9._:@/+\-]{1,160}$/;
const EPOCH = /^[A-Za-z0-9._:@/+\-]{1,512}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const SEL_TABLE = 'temp.usage_canonical_sel';
const SEL_PREFIX = `WITH sel AS (SELECT * FROM ${SEL_TABLE})`;
const TOKENS = ['input_total','output_total','processed_total','provider_total','cache_read_input','cache_write_input','cache_write_5m_input','cache_write_1h_input','reasoning_output','input_without_cache_hit','provider_cache_read_output','provider_cache_write_output','accepted_prediction_output','rejected_prediction_output'];

const MODEL_KEY_SQL = `CASE WHEN served_model IS NOT NULL AND served_model != '' THEN json_array(served_model,COALESCE(served_model_source,'response_record'))
  WHEN requested_model IS NOT NULL AND requested_model_source='turn_configuration' THEN json_array(requested_model,'turn_configuration')
  ELSE json_array('unknown','unknown') END`;
const SORTS = new Set(['started_desc', 'started_asc']);

function text(v, n, required = false) { if (v == null || v === '') { if (required) throw new TypeError(`${n} is required`); return null; } if (typeof v !== 'string' || !ID.test(v)) throw new TypeError(`invalid ${n}`); return v; }
function time(v, n) { if (v == null) return null; if (typeof v !== 'string' || !ISO.test(v) || Number.isNaN(Date.parse(v))) throw new TypeError(`invalid ${n}`); return new Date(v).toISOString(); }
function cid(owner, source, record) { return crypto.createHash('sha256').update(JSON.stringify(['ctm-call-v1', owner, source, record])).digest('hex'); }
function digest(value) { return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
function projectionDigest(value) {
  try { const rows = JSON.parse(value); if (!Array.isArray(rows) || rows.length < 2 || rows.length > 32) return null; return digest(rows.sort((left, right) => String(left.observation_id).localeCompare(String(right.observation_id)))); } catch { return null; }
}
function linkDigest(value) {
  try { const rows = JSON.parse(value); if (!Array.isArray(rows) || rows.length < 1 || rows.length > 32) return null; return digest(rows.sort((left, right) => String(left.link_id).localeCompare(String(right.link_id)))); } catch { return null; }
}
function validate({ owner, filters, limit, after, priceView, groupLimit, executionPage }) {
  if (!OWNERS.has(owner)) throw new TypeError('invalid owner'); if (!VIEWS.has(priceView)) throw new TypeError('invalid price view');
  const f = filters && typeof filters === 'object' && !Array.isArray(filters) ? filters : {}; const allowed = new Set(['sessionId','scope','promptId','agentRunId','taskId','turnId','grouping','from','to','source','provider','servedModel','route','accountScope','project','sort','executionKey','modelGroupKey']);
  for (const key of Object.keys(f)) if (!allowed.has(key)) throw new TypeError(`unsupported filter: ${key}`);
  const sort = f.sort == null ? 'started_desc' : f.sort; if (!SORTS.has(sort)) throw new TypeError('invalid sort');
  const sessionId = text(f.sessionId, 'sessionId'); const scope = f.scope ?? 'session';
  if (!SCOPES.has(scope)) throw new TypeError('invalid scope');
  for (const [k, need] of [['promptId',scope==='prompt_tree'],['agentRunId',scope==='agent_direct'||scope==='agent_tree'],['taskId',scope==='task_tree'],['turnId',scope==='turn_tree']]) text(f[k], k, need);
  if (f.grouping != null && !['heuristics','jev'].includes(f.grouping)) throw new TypeError('invalid grouping');
  const from = time(f.from,'from'), to = time(f.to,'to'); if (from && to && from >= to) throw new TypeError('invalid interval');
  if (!sessionId && (scope !== 'session' || !from || !to || Date.parse(to) - Date.parse(from) > 366 * 86400000)) throw new TypeError('global session scope requires bounded from/to');
  for (const field of ['source','provider','servedModel','route','accountScope','project']) if (f[field] != null) text(f[field], field, true);
  const executionKey = f.executionKey == null ? null : text(f.executionKey,'executionKey',true);
  const modelGroupKey = f.modelGroupKey == null ? null : text(f.modelGroupKey,'modelGroupKey',true);
  if (executionKey && !/^[a-f0-9]{64}$/.test(executionKey)) throw new TypeError('invalid executionKey');
  if (modelGroupKey && !/^[a-f0-9]{64}$/.test(modelGroupKey)) throw new TypeError('invalid modelGroupKey');
  if (!Number.isSafeInteger(limit)||limit<1||limit>500) throw new TypeError('invalid limit'); if (!Number.isSafeInteger(groupLimit)||groupLimit<1||groupLimit>1000) throw new TypeError('invalid groupLimit');
  let key = null; if (after != null) { if (!Array.isArray(after)||after.length!==2) throw new TypeError('invalid after'); key=[time(after[0],'after'),text(after[1],'after',true)]; }
  let page = null;
  if (executionPage != null) {
    if (!['turn_tree','task_tree'].includes(scope)) throw new TypeError('executionPage requires turn_tree or task_tree scope');
    if (!executionPage || typeof executionPage !== 'object' || Array.isArray(executionPage)) throw new TypeError('executionPage must be an object');
    const parentKey = executionPage.parentKey == null ? null : text(executionPage.parentKey,'executionPage.parentKey',true);
    const pageAfter = executionPage.after == null ? null : text(executionPage.after,'executionPage.after',true);
    if (parentKey && !/^[a-f0-9]{64}$/.test(parentKey) || pageAfter && !/^[a-f0-9]{64}$/.test(pageAfter)) throw new TypeError('invalid executionPage key');
    const pageLimit = executionPage.limit == null ? 100 : executionPage.limit;
    if (!Number.isSafeInteger(pageLimit) || pageLimit < 1 || pageLimit > 500) throw new TypeError('executionPage.limit must be between 1 and 500');
    page = { parentKey, after: pageAfter, limit: pageLimit };
  }
  return { f, sessionId, scope, from, to, key, sort, executionKey, modelGroupKey, page };
}
function register(db, owner) {
  if (typeof db.function !== 'function' || typeof db.aggregate !== 'function') throw new TypeError('direct BetterSQLite handle is required');
  db.function('usage_call_id', { deterministic: true }, (rowOwner, source, record) => cid(rowOwner, source, record));
  db.function('usage_projection_digest', { deterministic: true }, projectionDigest);
  db.function('usage_link_digest', { deterministic: true }, linkDigest);
  db.function('usage_execution_key', { deterministic: true }, (rowOwner, physicalSessionId, runId, invocationId) =>
    crypto.createHash('sha256').update(JSON.stringify([rowOwner ?? null,physicalSessionId ?? null,runId ?? null,invocationId ?? null])).digest('hex'));
  db.function('usage_model_group_key', { deterministic: true }, (executionKey, provider, route, modelId, modelSource) =>
    crypto.createHash('sha256').update(JSON.stringify([executionKey ?? null,provider ?? null,route ?? null,modelId ?? null,modelSource ?? null])).digest('hex'));
  db.function('usage_same_legacy_usage', { deterministic: true }, sameLegacyUsage);
  db.aggregate('usage_decimal_sum',{start:'0',step:(sum,v)=>v==null?sum:decimalAdd(sum,String(v)),result:sum=>sum});
  db.aggregate('usage_token_sum',{start:0n,step:(sum,v)=>v==null?sum:sum+BigInt(v),result:sum=>sum.toString()});
}
// A query_only handle may write its own TEMP scratch only when the main database is opened readonly.
function withTempScratch(db, fn) {
  const guarded = db.pragma('query_only', { simple: true }) === 1;
  if (guarded && db.readonly !== true) throw Object.assign(new Error('a query_only usage read handle must be opened readonly'), { code: 'USAGE_CANONICAL_READ_HANDLE' });
  if (guarded) db.pragma('query_only = OFF');
  try { return fn(); } finally { if (guarded) db.pragma('query_only = ON'); }
}
function hasTable(db, name) { return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name); }
function taskMappingCoverage(db, { owner, sessionId, conversationEpoch }) {
  if (owner !== 'ctm' || !sessionId || !conversationEpoch || !hasTable(db, 'usage_task_mapping_coverage')) {
    return { retirement_ready: false, source_row_count: null, mapped_row_count: null, unresolved_row_count: null, exception_counts: {}, reason: 'coverage_unavailable' };
  }
  const row = db.prepare(`SELECT source_revision,source_row_count_current,receipt_source_revision,conversation_epoch,source_row_count,mapped_row_count,
    unresolved_row_count,source_digest,mapping_digest,exception_counts_json,complete
    FROM usage_task_mapping_coverage WHERE owner='ctm'`).get();
  const overrides = hasTable(db, 'usage_legacy_override_consumer_state')
    ? db.prepare(`SELECT conversation_epoch,sweep_completed FROM usage_legacy_override_consumer_state WHERE consumer='ctm'`).get() : null;
  let exceptionCounts = {};
  try { exceptionCounts = JSON.parse(row?.exception_counts_json || '{}'); } catch { exceptionCounts = null; }
  const rowCoverageValid = !!row && row.complete === 1 && row.source_revision === row.receipt_source_revision
    && row.conversation_epoch === conversationEpoch && row.source_row_count === row.source_row_count_current
    && row.source_row_count === row.mapped_row_count + row.unresolved_row_count
    && /^[a-f0-9]{64}$/.test(String(row.source_digest || '')) && /^[a-f0-9]{64}$/.test(String(row.mapping_digest || ''))
    && exceptionCounts && typeof exceptionCounts === 'object' && !Array.isArray(exceptionCounts)
    && Object.values(exceptionCounts).every((count) => Number.isSafeInteger(count) && count >= 0)
    && Object.values(exceptionCounts).reduce((sum, count) => sum + count, 0) === row.unresolved_row_count;
  const overrideSweepComplete = overrides?.conversation_epoch === conversationEpoch && overrides.sweep_completed === 1;
  const retirementReady = !!rowCoverageValid && overrideSweepComplete;
  return { retirement_ready: retirementReady, coverage_receipt_valid: !!rowCoverageValid,
    override_sweep_complete: !!overrideSweepComplete, conversation_epoch: row?.conversation_epoch || null,
    source_revision: row?.source_revision ?? null, source_row_count: row?.source_row_count ?? null,
    mapped_row_count: row?.mapped_row_count ?? null, unresolved_row_count: row?.unresolved_row_count ?? null,
    source_digest: row?.source_digest || null, mapping_digest: row?.mapping_digest || null,
    exception_counts: exceptionCounts || {}, reason: retirementReady ? null : !rowCoverageValid ? 'coverage_incomplete' : 'override_sweep_incomplete' };
}
function sameLegacyUsage(left, right) {
  try {
    const a = normalizeTokenUsage(JSON.parse(left), { shape: 'canonical' });
    const b = normalizeTokenUsage(JSON.parse(right), { shape: 'canonical' });
    return a.valid && b.valid && TOKENS.every(key => a[key] === b[key]) && JSON.stringify(a._applicability) === JSON.stringify(b._applicability) ? 1 : 0;
  } catch { return 0; }
}
function cte(input, tasks) {
  const task = tasks ? 'usage_prompt_tasks' : '(SELECT NULL owner,NULL session_id,NULL prompt_id,NULL user_task_id,NULL judge_task_id,NULL rule_task_id WHERE 0)';
  const obsColumns = (input.obsColumns || []).filter((name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name));
  const baseColumns = obsColumns.length ? [...obsColumns.filter((name) => name !== 'origin_prompt_id').map((name) => `c.${name}`), 'c.source_rn', 'c.canonical_key', 'c.canonical_rn',
    'c.origin_prompt_id'].join(',') : 'c.*';
  const effective = "CASE WHEN @grouping='jev' THEN COALESCE(t.user_task_id,t.judge_task_id,t.rule_task_id) ELSE COALESCE(t.user_task_id,t.rule_task_id) END";
  const effectiveScope = (input.taskMappingRetired === true || input.scope === 'turn_tree' || input.page != null) && input.owner === 'ctm' && input.sessionId && input.conversationEpoch != null
    && ['prompt_tree','task_tree','turn_tree'].includes(input.scope);
  const scope = effectiveScope ? '1' : input.scope==='session'?'1':input.scope==='agent_direct'?'s.agent_run_id=@agentRunId':input.scope==='agent_tree'?'s.agent_run_id IN (SELECT run_id FROM tree)':input.scope==='prompt_tree'?'s.origin_prompt_id=@promptId':`s.origin_prompt_id IN (SELECT prompt_id FROM task_prompts)`;
  // Every JSON extraction is guarded in SQL.  Ledger rows predate the canonical
  // format, and a bad historical payload must be observable rather than fatal.
  const json = (column, path) => `CASE WHEN json_valid(${column}) THEN json_extract(${column},'${path}') END`;
  return `WITH RECURSIVE
invocation_history AS (
  SELECT i.*,ROW_NUMBER() OVER(PARTITION BY i.owner,i.source,i.source_record_id
    ORDER BY COALESCE(i.source_revision,i.revision) DESC,i.revision DESC,i.observation_id DESC) invocation_rn
  FROM usage_observations i WHERE i.owner=@owner AND i.observation_type='agent_invocation'
    AND NOT EXISTS (SELECT 1 FROM usage_source_record_purge_fences f WHERE f.owner=i.owner AND f.session_id=i.session_id
      AND f.source=i.source AND f.source_record_id=i.source_record_id
      AND (f.content_generation IS NULL OR i.content_generation IS NULL OR f.content_generation>=i.content_generation))
    AND NOT EXISTS (SELECT 1 FROM usage_purge_fences f WHERE f.owner=i.owner AND f.session_id=i.session_id
      AND f.prompt_id IN (COALESCE(i.origin_prompt_id,''),'*')
      AND (f.content_generation IS NULL OR i.content_generation IS NULL OR f.content_generation>=i.content_generation))
),
invocation_edges_raw(invocation_id,caller_session_id,worker_session_id,worker_generation,worker_run_id,parent_run_id) AS (
  SELECT i.invocation_id,i.session_id,
    json_extract(CASE WHEN json_valid(i.accounting_metadata_json) THEN i.accounting_metadata_json END,'$.worker_session_id'),
    json_extract(CASE WHEN json_valid(i.accounting_metadata_json) THEN i.accounting_metadata_json END,'$.worker_generation'),
    i.agent_run_id,i.parent_agent_run_id
  FROM invocation_history i WHERE i.invocation_rn=1 AND i.invocation_id IS NOT NULL
    AND i.session_id IS NOT NULL AND i.session_id!='' AND i.correction=0
    AND COALESCE(i.event_kind,'source_usage')='source_usage'
    AND COALESCE(i.status,'') NOT IN ('revoked','conflict','cancelled','rejected')
    AND json_extract(CASE WHEN json_valid(i.accounting_metadata_json) THEN i.accounting_metadata_json END,'$.worker_session_id') IS NOT NULL
),
invocation_edges(invocation_id,caller_session_id,worker_session_id,worker_generation,worker_run_id,parent_run_id) AS (
  SELECT invocation_id,MIN(caller_session_id),MIN(worker_session_id),MIN(worker_generation),MIN(worker_run_id),MIN(parent_run_id)
  FROM invocation_edges_raw GROUP BY invocation_id
  HAVING COUNT(DISTINCT json_array(caller_session_id,worker_session_id,worker_generation,worker_run_id,parent_run_id))=1
),
admitted_sessions(session_id,depth,path) AS (
  SELECT @sessionId,0,'|'||@sessionId||'|' WHERE @sessionId IS NOT NULL
  UNION ALL SELECT e.worker_session_id,s.depth+1,s.path||e.worker_session_id||'|'
  FROM invocation_edges e JOIN admitted_sessions s ON e.caller_session_id=s.session_id
  WHERE s.depth<8 AND instr(s.path,'|'||e.worker_session_id||'|')=0
),
admitted_invocations(invocation_id,worker_session_id,worker_generation) AS (
  SELECT DISTINCT e.invocation_id,e.worker_session_id,e.worker_generation FROM invocation_edges e JOIN admitted_sessions s ON s.session_id=e.caller_session_id
),
delegated_sessions(session_id) AS (
  SELECT session_id FROM admitted_sessions WHERE session_id!=@sessionId
  UNION SELECT substr(r.agent_run_id,8) FROM usage_observations r WHERE r.owner=@owner AND @sessionId IS NOT NULL AND r.session_id=@sessionId AND r.observation_type='agent_run' AND r.agent_run_id LIKE 'worker:%' AND (r.agent_role='delegated' OR json_extract(CASE WHEN json_valid(r.accounting_metadata_json) THEN r.accounting_metadata_json END,'$.member_kind')='delegated')
),
legacy_price_only AS (SELECT o.observation_id FROM usage_observations o JOIN usage_observations prior ON prior.owner=o.owner AND prior.observation_id=CASE WHEN json_valid(o.accounting_metadata_json) THEN json_extract(o.accounting_metadata_json,'$.supersedes') END
  WHERE o.owner=@owner AND (@sessionId IS NULL OR o.session_id=@sessionId) AND o.event_kind IS NULL AND o.correction=1 AND o.correction_reason LIKE 'reprice:%' AND prior.source=o.source AND prior.source_record_id=o.source_record_id AND prior.attempt_id IS o.attempt_id AND prior.session_id IS o.session_id AND prior.origin_prompt_id IS o.origin_prompt_id AND prior.provider IS o.provider AND prior.served_model IS o.served_model AND prior.agent_run_id IS o.agent_run_id AND usage_same_legacy_usage(o.usage_json,prior.usage_json)=1),
all_source_rows AS (SELECT o.*,ROW_NUMBER() OVER(PARTITION BY o.owner,o.source,o.source_record_id ORDER BY CASE WHEN o.source_revision IS NULL THEN 1 ELSE 0 END,o.source_revision DESC,o.revision DESC,o.observation_id DESC) source_rn FROM usage_observations o WHERE o.owner=@owner AND (@sessionId IS NULL OR o.session_id=@sessionId OR (o.session_id IN (SELECT session_id FROM delegated_sessions) AND (o.invocation_id IS NULL OR EXISTS (SELECT 1 FROM admitted_invocations i WHERE i.invocation_id=o.invocation_id AND i.worker_session_id=o.session_id AND (i.worker_generation IS NULL OR i.worker_generation=json_extract(CASE WHEN json_valid(o.accounting_metadata_json) THEN o.accounting_metadata_json END,'$.worker_generation'))) OR NOT EXISTS (SELECT 1 FROM invocation_edges known WHERE known.invocation_id=o.invocation_id)))) AND o.observation_type='attempt' AND COALESCE(o.event_kind,'source_usage')!='price_correction' AND o.observation_id NOT IN(SELECT observation_id FROM legacy_price_only) AND COALESCE(o.scope,'') NOT IN ('sdk_main_loop','client_operation')),
current_physical AS (SELECT * FROM all_source_rows WHERE source_rn=1 AND source<>'usage_canonical'),
current_links AS (SELECT l.* FROM usage_call_links l JOIN (SELECT link_id,MAX(revision) revision FROM usage_call_links WHERE owner=@owner GROUP BY link_id) h ON h.link_id=l.link_id AND h.revision=l.revision WHERE l.owner=@owner AND l.status='exact'),
link_member_sources AS (SELECT l.canonical_call_id,l.proof_kind,l.session_id,l.content_generation,lo.source,lo.source_record_id,lo.provider_request_id,lo.response_id,lo.client_request_id FROM current_links l JOIN usage_observations lo ON lo.owner=@owner AND lo.observation_id=l.local_observation_id UNION ALL SELECT l.canonical_call_id,l.proof_kind,l.session_id,l.content_generation,eo.source,eo.source_record_id,eo.provider_request_id,eo.response_id,eo.client_request_id FROM current_links l JOIN usage_observations eo ON eo.owner=@owner AND eo.observation_id=l.equivalent_observation_id),
link_members AS (SELECT p.observation_id,m.canonical_call_id FROM link_member_sources m JOIN current_physical p ON p.source=m.source AND p.source_record_id=m.source_record_id AND p.session_id=m.session_id AND p.content_generation=m.content_generation WHERE (m.proof_kind='provider_request_id' AND p.provider_request_id=m.provider_request_id) OR (m.proof_kind='provider_response_id' AND p.response_id=m.response_id) OR (m.proof_kind='client_request_id' AND p.client_request_id=m.client_request_id)),
canonical_candidates AS (SELECT * FROM all_source_rows WHERE source='usage_canonical' AND source_rn=1 AND canonical_call_id=source_record_id AND length(canonical_call_id)=64 AND canonical_input_digest IS NOT NULL AND canonical_link_digest IS NOT NULL),
projection_members AS (SELECT c.observation_id canonical_observation_id,c.canonical_call_id,m.value member_observation_id,p.* FROM canonical_candidates c JOIN json_each(c.canonical_member_observation_ids_json) m LEFT JOIN current_physical p ON p.observation_id=m.value),
projection_inputs AS (SELECT canonical_observation_id,canonical_call_id,json_group_array(json_object('observation_id',member_observation_id,'source',source,'source_record_id',source_record_id,'source_revision',COALESCE(source_revision,revision),'provider_request_id',provider_request_id,'response_id',response_id,'client_request_id',client_request_id,'usage_json',usage_json)) input_rows,COUNT(*) member_count,SUM(observation_id IS NULL) missing_current FROM projection_members GROUP BY canonical_observation_id,canonical_call_id),
projection_links AS (SELECT canonical_call_id,json_group_array(json_object('link_id',link_id,'revision',revision,'proof_kind',proof_kind,'proof_digest',proof_digest,'local_observation_id',local_observation_id,'equivalent_observation_id',equivalent_observation_id)) link_rows FROM current_links GROUP BY canonical_call_id),
valid_projections AS (SELECT c.observation_id,c.canonical_call_id FROM canonical_candidates c JOIN projection_inputs i ON i.canonical_observation_id=c.observation_id JOIN projection_links l ON l.canonical_call_id=c.canonical_call_id WHERE i.member_count BETWEEN 2 AND 32 AND i.missing_current=0 AND usage_projection_digest(i.input_rows)=c.canonical_input_digest AND usage_link_digest(l.link_rows)=c.canonical_link_digest),
source_rows AS (SELECT p.* FROM current_physical p LEFT JOIN link_members m ON m.observation_id=p.observation_id WHERE NOT EXISTS (SELECT 1 FROM valid_projections v WHERE v.canonical_call_id=m.canonical_call_id) UNION ALL SELECT c.* FROM all_source_rows c JOIN valid_projections v ON v.observation_id=c.observation_id),
canonical_rows AS (SELECT *,COALESCE((SELECT m.canonical_call_id FROM link_members m WHERE m.observation_id=source_rows.observation_id LIMIT 1),canonical_call_id,usage_call_id(owner,source,source_record_id)) canonical_key FROM source_rows), canonical AS (SELECT *,ROW_NUMBER() OVER(PARTITION BY canonical_key ORDER BY CASE WHEN source='usage_canonical' THEN 0 ELSE 1 END,source,source_record_id,revision DESC,observation_id DESC) canonical_rn FROM canonical_rows), base AS (SELECT ${baseColumns} FROM canonical c WHERE canonical_rn=1 AND (@from IS NULL OR occurred_at>=@from) AND (@to IS NULL OR occurred_at<@to) AND (@provider IS NULL OR provider=@provider) AND (@servedModel IS NULL OR served_model=@servedModel) AND (@route IS NULL OR (json_valid(billing_dimensions_json) AND json_extract(billing_dimensions_json,'$.route')=@route)) AND (@accountScope IS NULL OR (json_valid(billing_dimensions_json) AND json_extract(billing_dimensions_json,'$.account_scope')=@accountScope)) AND (@project IS NULL OR (json_valid(billing_dimensions_json) AND json_extract(billing_dimensions_json,'$.project')=@project)) AND (@source IS NULL OR source=@source OR (source='usage_canonical' AND EXISTS (SELECT 1 FROM link_member_sources member WHERE member.canonical_call_id=canonical_key AND member.source=@source)))),
run_rows AS (SELECT agent_run_id,parent_agent_run_id,origin_prompt_id FROM (SELECT agent_run_id,parent_agent_run_id,origin_prompt_id,ROW_NUMBER() OVER(PARTITION BY agent_run_id ORDER BY revision DESC,observation_id DESC) rn FROM usage_observations WHERE owner=@owner AND session_id=@sessionId AND observation_type='agent_run' AND agent_run_id IS NOT NULL) WHERE rn=1), runs AS (SELECT * FROM run_rows UNION SELECT agent_run_id,MAX(parent_agent_run_id),NULL FROM base WHERE agent_run_id IS NOT NULL AND agent_run_id NOT IN(SELECT agent_run_id FROM run_rows) GROUP BY agent_run_id),
tree(run_id,path,depth) AS (SELECT @agentRunId,'|'||@agentRunId||'|',0 WHERE @agentRunId IS NOT NULL UNION ALL SELECT r.agent_run_id,t.path||r.agent_run_id||'|',t.depth+1 FROM runs r JOIN tree t ON r.parent_agent_run_id=t.run_id WHERE t.depth<8 AND instr(t.path,'|'||r.agent_run_id||'|')=0),
task_prompts(prompt_id) AS (SELECT t.prompt_id FROM ${task} t WHERE t.owner=@owner AND t.session_id=@sessionId AND ${effective}=@taskId UNION SELECT @taskId WHERE NOT EXISTS(SELECT 1 FROM ${task} t WHERE t.owner=@owner AND t.session_id=@sessionId AND t.prompt_id=@taskId)),
correction AS (SELECT usage_source_observation_id,source_revision,observation_id FROM (SELECT c.*,ROW_NUMBER() OVER(PARTITION BY usage_source_observation_id,source_revision ORDER BY revision DESC,observation_id DESC) rn FROM usage_observations c WHERE c.owner=@owner AND c.event_kind='price_correction' AND c.usage_source_observation_id IN (SELECT observation_id FROM base)) WHERE rn=1),
priced AS (
  SELECT s.*,
    CASE WHEN @sessionId IS NOT NULL AND s.session_id!=@sessionId THEN s.session_id END delegated_session_id,
    CASE WHEN @sessionId IS NOT NULL AND s.session_id!=@sessionId THEN 'delegated'
      WHEN agent_role IN('primary','subagent','unknown') THEN agent_role
      WHEN ${json('accounting_metadata_json','$.member_kind')}='main' THEN 'primary'
      WHEN ${json('accounting_metadata_json','$.member_kind')}='subagent' THEN 'subagent'
      ELSE 'unknown' END selected_role,
    ep.observation_id reprice_observation_id,ep.tariff_snapshot_id reprice_tariff_snapshot_id,ep.view reprice_view,
    ep.known_estimate_decimal reprice_amount,ep.currency reprice_currency,${json('ep.payload_json','$.billing_basis')} reprice_basis,
    ep.complete reprice_complete,${json('ep.payload_json','$.components')} reprice_components,
    op.observation_id original_observation_id,op.tariff_snapshot_id original_tariff_snapshot_id,op.view original_view,
    op.known_estimate_decimal original_amount,op.currency original_currency,${json('op.payload_json','$.billing_basis')} original_basis,
    op.complete original_complete,${json('op.payload_json','$.components')} original_components
  FROM base s
  LEFT JOIN correction c ON c.usage_source_observation_id=s.observation_id AND c.source_revision=COALESCE(s.source_revision,s.revision)
  LEFT JOIN usage_price_evidence ep ON ep.owner=@owner AND ep.observation_id=c.observation_id AND ep.view='explicit_reprice'
  LEFT JOIN usage_price_evidence op ON op.owner=@owner AND op.observation_id=s.observation_id AND op.view='original_estimate'
),
sel AS (
  SELECT *,
    CASE WHEN @priceView='explicit_reprice' THEN reprice_amount WHEN @priceView='original_estimate' THEN original_amount ELSE COALESCE(reprice_amount,original_amount) END price_amount,
    CASE WHEN @priceView='explicit_reprice' THEN reprice_currency WHEN @priceView='original_estimate' THEN original_currency ELSE COALESCE(reprice_currency,original_currency) END price_currency,
    CASE WHEN @priceView='explicit_reprice' THEN reprice_basis WHEN @priceView='original_estimate' THEN original_basis ELSE COALESCE(reprice_basis,original_basis) END price_basis,
    CASE WHEN @priceView='explicit_reprice' THEN reprice_complete WHEN @priceView='original_estimate' THEN original_complete ELSE COALESCE(reprice_complete,original_complete) END price_complete,
    CASE WHEN @priceView='explicit_reprice' THEN reprice_observation_id WHEN @priceView='original_estimate' THEN original_observation_id ELSE COALESCE(reprice_observation_id,original_observation_id) END price_observation_id,
    CASE WHEN @priceView='explicit_reprice' THEN reprice_tariff_snapshot_id WHEN @priceView='original_estimate' THEN original_tariff_snapshot_id ELSE COALESCE(reprice_tariff_snapshot_id,original_tariff_snapshot_id) END price_tariff_snapshot_id,
    CASE WHEN @priceView='explicit_reprice' THEN reprice_view WHEN @priceView='original_estimate' THEN original_view ELSE COALESCE(reprice_view,original_view) END selected_price_view,
    CASE WHEN @priceView='explicit_reprice' THEN reprice_components WHEN @priceView='original_estimate' THEN original_components ELSE COALESCE(reprice_components,original_components) END price_components
  FROM priced s WHERE ${scope}
)`;
}
function agg(from='sel') {
  const extractUsage = (path) => `CASE WHEN json_valid(${from}.usage_json) THEN json_extract(${from}.usage_json,'${path}') END`;
  const valid = (k) => `json_valid(${from}.usage_json) AND ${extractUsage('$.valid')} IS NOT 0 AND typeof(${extractUsage(`$.${k}`)})='integer' AND ${extractUsage(`$.${k}`)} BETWEEN 0 AND 9007199254740991`;
  const statusPath = (k) => k === 'cache_read_input' ? '$._applicability.cache_read'
    : ['cache_write_input','cache_write_5m_input','cache_write_1h_input'].includes(k) ? '$._applicability.cache_write'
      : k === 'reasoning_output' ? '$._applicability.reasoning' : null;
  const tokenColumns = TOKENS.map((k) => {
    const status = statusPath(k) ? extractUsage(statusPath(k)) : null;
    const isNotApplicable = status ? `${status}='not_applicable'` : '0';
    const reported = `(${valid(k)} AND NOT (${isNotApplicable}))`;
    const missing = `NOT (${valid(k)}) AND NOT (${isNotApplicable})`;
    const applicableMissing = status ? `(${missing} AND ${status} IS NOT 'unknown')` : `(${missing})`;
    const unknownApplicability = status ? `(${missing} AND ${status}='unknown')` : '0';
    return `usage_token_sum(CASE WHEN ${reported} THEN ${extractUsage(`$.${k}`)} END) tok_${k},
      SUM(CASE WHEN ${missing} THEN 1 ELSE 0 END) miss_${k},
      SUM(CASE WHEN ${reported} THEN 1 ELSE 0 END) reported_${k},
      SUM(CASE WHEN ${applicableMissing} THEN 1 ELSE 0 END) applicable_missing_${k},
      SUM(CASE WHEN ${isNotApplicable} THEN 1 ELSE 0 END) not_applicable_${k},
      SUM(CASE WHEN ${unknownApplicability} THEN 1 ELSE 0 END) unknown_applicability_${k}`;
  }).join(',');
  const invalid = `SUM(CASE WHEN NOT json_valid(${from}.usage_json) OR ${extractUsage('$.valid')} IS NOT 1 THEN 1 ELSE 0 END)`;
  return `COUNT(*) attempts,${tokenColumns},${invalid} invalid_usage_evidence,
    usage_decimal_sum(price_amount) price_total,SUM(price_amount IS NOT NULL) priced_attempts,SUM(price_amount IS NULL) unpriced_attempts,
    SUM(price_amount IS NULL OR price_complete IS NOT 1) incomplete_attempts,
    SUM(CASE WHEN price_amount IS NULL AND cost_usd IS NOT NULL THEN cost_usd ELSE 0 END) legacy_total,
    SUM(price_amount IS NULL AND cost_usd IS NOT NULL) legacy_attempts,
    MIN(${from}.occurred_at) first_call_at,MAX(${from}.occurred_at) last_call_at`;
}
function tokens(row) { const values={},known_subtotals={},missing_counts={},coverage={},diagnostics=[]; for(const k of TOKENS){const n=row[`tok_${k}`]||'0', miss=Number(row[`miss_${k}`]||0), safe=BigInt(n)<=BigInt(Number.MAX_SAFE_INTEGER); values[k]=miss===0&&safe?Number(n):null;known_subtotals[k]=safe?Number(n):null;missing_counts[k]=miss;coverage[k]={reportedCalls:Number(row[`reported_${k}`]||0),applicableMissingCalls:Number(row[`applicable_missing_${k}`]||0),notApplicableCalls:Number(row[`not_applicable_${k}`]||0),unknownApplicabilityCalls:Number(row[`unknown_applicability_${k}`]||0)};if(!safe)diagnostics.push({code:'numeric_capacity_exceeded',field:k});}return {...values,known_subtotals,missing_counts,coverage,diagnostics}; }
function money(rows) {
  // Bounded response contract: callers never receive an unbounded currency/basis map.
  if (rows.length > 32) return { money_by_currency: null, known_estimate_decimal: null, known_estimate_usd: null, basis_counts: {}, diagnostics: [{ code: 'money_bucket_capacity_exceeded', buckets: rows.length }] };
  const result = Object.create(null);
  for (const row of rows) {
    const currency = row.price_currency || 'UNKNOWN'; const basis = row.price_basis || 'unknown';
    const priced = Number(row.priced_attempts || 0);
    (result[currency] ||= Object.create(null))[basis] = {
      known_estimate_decimal: priced ? row.price_total : null,
      priced_attempts: priced, unpriced_attempts: Number(row.unpriced_attempts || 0),
      complete: Number(row.incomplete_attempts || 0) === 0,
    };
  }
  const all = Object.entries(result).flatMap(([currency, bases]) => Object.entries(bases).map(([basis, value]) => ({ currency, basis, value })));
  const one = all.length === 1 ? all[0] : null;
  const numeric = one?.currency === 'USD' && one.value.known_estimate_decimal != null && Number.isFinite(Number(one.value.known_estimate_decimal)) ? Number(one.value.known_estimate_decimal) : null;
  const basisCounts = {};
  for (const row of rows) { const priced = Number(row.priced_attempts || 0); if (priced > 0) { const basis = row.price_basis || 'unknown'; basisCounts[basis] = (basisCounts[basis] || 0) + priced; } }
  return { money_by_currency: result, known_estimate_decimal: one?.value.known_estimate_decimal ?? null, known_estimate_usd: numeric, basis_counts: basisCounts, diagnostics: [] };
}
function roll(row, monetary) {
  const tokenFields = tokens(row);
  const diagnostics = [...tokenFields.diagnostics, ...(monetary.diagnostics || [])];
  const epoch = (v) => { if (!v) return null; const n = Date.parse(v); return Number.isNaN(n) ? null : n; };
  return { attempts: Number(row.attempts || 0), firstCallAt: epoch(row.first_call_at), lastCallAt: epoch(row.last_call_at), ...tokenFields, tokens: tokenFields, ...monetary, diagnostics,
    legacy_real_subtotal: Number(row.legacy_attempts || 0) ? String(row.legacy_total) : null,
    legacy_estimate_usd: null, legacy_attempts: Number(row.legacy_attempts || 0),
    missing_pricing: Number(row.unpriced_attempts || 0), complete: Number(row.attempts || 0) > 0 && Number(row.incomplete_attempts || 0) === 0 };
}
function groups(db, prefix, key, params, limit, join = '') {
  const remainderKey = "json_array('__remainder__',json_object('kind','remainder'))";
  const q = `${prefix}, dimensional AS (SELECT sel.*,${key} group_key FROM sel ${join}),
    ranked_keys AS (SELECT group_key,ROW_NUMBER() OVER(ORDER BY COUNT(*) DESC,group_key) key_rank FROM dimensional GROUP BY group_key),
    bucketed AS (SELECT d.*,CASE WHEN r.key_rank<=@groupLimit THEN d.group_key ELSE ${remainderKey} END output_key FROM dimensional d JOIN ranked_keys r USING(group_key))`;
  const queryParams = { ...params, groupLimit: limit };
  const totals = db.prepare(`${q} SELECT output_key group_key,${agg('bucketed')} FROM bucketed GROUP BY output_key ORDER BY group_key`).all(queryParams);
  const amounts = db.prepare(`${q} SELECT output_key group_key,price_currency,price_basis,usage_decimal_sum(price_amount) price_total,SUM(price_amount IS NOT NULL) priced_attempts,SUM(price_amount IS NULL) unpriced_attempts,SUM(price_amount IS NULL OR price_complete IS NOT 1) incomplete_attempts FROM bucketed GROUP BY output_key,price_currency,price_basis`).all(queryParams);
  const moneyBy = new Map();
  for (const row of amounts) (moneyBy.get(row.group_key) || moneyBy.set(row.group_key, []).get(row.group_key)).push(row);
  return totals.map((row) => ({ id: row.group_key, remainder: row.group_key === JSON.stringify(['__remainder__', { kind: 'remainder' }]) || undefined, ...roll(row, money(moneyBy.get(row.group_key) || [])) }));
}
// One extra grouped read per displayed dimension: key = [<row key>, [model, modelSource], role].
function modelsByRow(db, prefix, rowKeySql, params, limit, join = '') {
  const byRow = new Map(); let truncated = false;
  for (const group of groups(db, prefix, `json_array(${rowKeySql},${MODEL_KEY_SQL},selected_role)`, params, limit, join)) {
    if (group.remainder) { truncated = true; continue; }
    const [rowKey, [model, modelSource], role] = JSON.parse(group.id);
    const key = rowKey !== null && typeof rowKey === 'object' ? JSON.stringify(rowKey) : String(rowKey);
    const entry = { model, modelSource, role, attempts: group.attempts, input_without_cache_hit: group.input_without_cache_hit, cache_read_input: group.cache_read_input, output_total: group.output_total,
      money_by_currency: group.money_by_currency, known_estimate_decimal: group.known_estimate_decimal, known_estimate_usd: group.known_estimate_usd, basis_counts: group.basis_counts };
    (byRow.get(key) || byRow.set(key, []).get(key)).push(entry);
  }
  for (const list of byRow.values()) list.sort((a, b) => b.attempts - a.attempts || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0) || (a.role < b.role ? -1 : a.role > b.role ? 1 : 0));
  return { byRow, truncated };
}
function attachModels(rows, read) {
  if (!Array.isArray(rows)) return rows;
  return rows.map((row) => {
    if (row.remainder) return row;
    const models = read.byRow.get(row.id) || [];
    return { ...row, models, displayModel: models[0]?.model ?? 'unknown', displayModelSource: models[0]?.modelSource ?? 'unknown' };
  });
}
// rows: the decorated array; sort: 'started_desc' | 'started_asc'. Remainder rows always last. Stable.
function orderUsageRows(rows, sort = 'started_desc') {
  const dir = sort === 'started_asc' ? 1 : -1;
  const num = (a, b) => (a == null && b == null ? 0 : a == null ? 1 : b == null ? -1 : (a - b) * dir);
  return rows.map((row, index) => ({ row, index })).sort((l, r) => {
    const a = l.row, b = r.row;
    if (!!a.remainder !== !!b.remainder) return a.remainder ? 1 : -1;
    if (a.remainder) return l.index - r.index;
    return num(a.startedAtMs, b.startedAtMs) || num(a.firstCallAt, b.firstCallAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) || l.index - r.index;
  }).map((x) => x.row);
}
function readCanonicalUsage({db,conversationDb=null,owner='ctm',filters={},limit=100,after=null,priceView='latest_recorded',groupLimit=1000,conversationEpoch=null,conversationHwm=null,executionPage=null}={}) {
  if(!db||typeof db.prepare!=='function'||typeof db.transaction!=='function')throw new TypeError('db is required');const input=validate({owner,filters,limit,after,priceView,groupLimit,executionPage});
  if(conversationEpoch!=null&&(typeof conversationEpoch!=='string'||!EPOCH.test(conversationEpoch)))throw new TypeError('invalid conversationEpoch');
  if(conversationHwm!=null&&(!Number.isSafeInteger(conversationHwm)||conversationHwm<0))throw new TypeError('invalid conversationHwm');
  if(input.page&&(!input.sessionId||conversationEpoch==null||owner!=='ctm'))throw new TypeError('executionPage requires a CTM session and conversationEpoch');
  if(input.scope==='turn_tree'&&(owner!=='ctm'||!input.sessionId||conversationEpoch==null))throw new TypeError('turn_tree requires a CTM session and valid conversationEpoch');
  const mappingCoverage=taskMappingCoverage(db,{owner,sessionId:input.sessionId,conversationEpoch});
  input.taskMappingRetired=mappingCoverage.retirement_ready;
  input.obsColumns=db.prepare('PRAGMA table_info(usage_observations)').all().map((column)=>column.name);
  input.owner=owner;input.conversationEpoch=conversationEpoch;
  register(db,owner);const params={owner,sessionId:input.sessionId,promptId:input.f.promptId||null,agentRunId:input.f.agentRunId||null,taskId:input.f.taskId||null,turnId:input.f.turnId||null,grouping:input.f.grouping||'heuristics',from:input.from,to:input.to,source:input.f.source||null,provider:input.f.provider||null,servedModel:input.f.servedModel||null,route:input.f.route||null,accountScope:input.f.accountScope||null,project:input.f.project||null,priceView,afterAt:input.key?.[0]||null,afterId:input.key?.[1]||null};const legacyTaskTable=!input.taskMappingRetired&&hasTable(db,'usage_prompt_tasks');const prefix=cte(input,legacyTaskTable);
  return withTempScratch(db, () => db.transaction(() => {
    db.exec(`DROP TABLE IF EXISTS ${SEL_TABLE}`);
    db.exec('DROP TABLE IF EXISTS temp.usage_effective_turn_sel');
    db.exec('DROP TABLE IF EXISTS temp.usage_canonical_scope_sel');
    db.exec('DROP TABLE IF EXISTS temp.usage_canonical_execution_sel');
    try {
    db.prepare(`CREATE TEMP TABLE usage_canonical_sel AS ${prefix} SELECT * FROM sel`).run(params);
    const effectiveTurnSelection=owner==='ctm'&&input.sessionId&&conversationEpoch!=null&&(input.taskMappingRetired||input.scope==='turn_tree'||input.page!=null);
    if(effectiveTurnSelection)require('./usage-effective-turn').materializeEffectiveTurnSelection(db,{owner,sessionId:input.sessionId,
      conversationEpoch,grouping:params.grouping,conversationDb});
    const effectiveScopedScope=effectiveTurnSelection&&['prompt_tree','task_tree','turn_tree'].includes(input.scope);
    if(effectiveScopedScope) {
      const effectivePredicate=input.scope==='turn_tree' ? "turn_bucket='task' AND effective_turn_id=@turnId"
        : input.scope==='prompt_tree' ? "turn_bucket='task' AND (effective_turn_id=@promptId OR effective_prompt_stable_key=@promptId)"
          : "turn_bucket='task' AND effective_task_id=@taskId";
      db.prepare(`CREATE TEMP TABLE usage_canonical_scope_sel AS SELECT * FROM temp.usage_effective_turn_sel WHERE ${effectivePredicate}`).run(params);
    }
    let callPrefix=effectiveScopedScope?'WITH sel AS (SELECT * FROM temp.usage_canonical_scope_sel)':effectiveTurnSelection?'WITH sel AS (SELECT * FROM temp.usage_effective_turn_sel)':SEL_PREFIX;
    if (input.executionKey || input.modelGroupKey) {
      const selection = [];
      if (input.executionKey) selection.push('usage_execution_key(owner,session_id,agent_run_id,invocation_id)=@executionKey');
      if (input.modelGroupKey) selection.push(`usage_model_group_key(usage_execution_key(owner,session_id,agent_run_id,invocation_id),COALESCE(provider,'unknown'),
        COALESCE(CASE WHEN json_valid(billing_dimensions_json) THEN json_extract(billing_dimensions_json,'$.route') END,'unknown'),
        json_extract(${MODEL_KEY_SQL},'$[0]'),json_extract(${MODEL_KEY_SQL},'$[1]'))=@modelGroupKey`);
      db.prepare(`CREATE TEMP TABLE usage_canonical_execution_sel AS ${callPrefix} SELECT * FROM sel WHERE ${selection.join(' AND ')}`)
        .run({ ...params, ...(input.executionKey ? { executionKey: input.executionKey } : {}), ...(input.modelGroupKey ? { modelGroupKey: input.modelGroupKey } : {}) });
      if (!db.prepare('SELECT 1 FROM temp.usage_canonical_execution_sel LIMIT 1').get()) throw Object.assign(new Error('execution selector is outside the selected scope'), { code: 'USAGE_EXECUTION_SELECTOR_SCOPE' });
      callPrefix='WITH sel AS (SELECT * FROM temp.usage_canonical_execution_sel)';
    }
    const total = db.prepare(`${callPrefix} SELECT ${agg()} FROM sel`).get(params);
    const generationRow = db.prepare(`${callPrefix} SELECT MIN(content_generation) minimum,MAX(content_generation) maximum,SUM(content_generation IS NULL) missing FROM sel`).get(params);
    const contentGeneration = total.attempts > 0 && !generationRow.missing && generationRow.minimum === generationRow.maximum ? generationRow.minimum : null;
    const mon = db.prepare(`${callPrefix} SELECT price_currency,price_basis,${agg()} FROM sel GROUP BY price_currency,price_basis`).all(params);
    const page = db.prepare(`${callPrefix} SELECT * FROM sel WHERE @afterAt IS NULL OR occurred_at>@afterAt OR (occurred_at=@afterAt AND canonical_key>@afterId) ORDER BY occurred_at,canonical_key LIMIT @n`).all({ ...params, n: limit + 1 });
    const roleRows = groups(db, callPrefix, 'selected_role', params, 4);
    const empty = roll({ attempts: 0 }, { money_by_currency: {}, known_estimate_decimal: null, known_estimate_usd: null, basis_counts: {}, diagnostics: [] });
    const byRole = ['primary', 'subagent', 'unknown', 'delegated'].map((role) => ({ role, ...(roleRows.find((row) => row.id === role) || empty) }));
    const taskJoin = legacyTaskTable ? 'LEFT JOIN usage_prompt_tasks t ON t.owner=@owner AND t.session_id=@sessionId AND t.prompt_id=sel.origin_prompt_id' : '';
    const byModel = groups(db, callPrefix, MODEL_KEY_SQL, params, groupLimit);
    const byAgent = groups(db, callPrefix, "COALESCE(agent_run_id,'unknown')", params, groupLimit);
    const promptKeySql = "COALESCE(origin_prompt_id,'unknown')";
    const taskKeySql = input.f.grouping === 'jev' ? "COALESCE(t.user_task_id,t.judge_task_id,t.rule_task_id,sel.origin_prompt_id,'unknown')" : "COALESCE(t.user_task_id,t.rule_task_id,sel.origin_prompt_id,'unknown')";
    const modelReads = [];
    const read = (rows, prefixSql, keySql, join = '') => { const r = modelsByRow(db, prefixSql, keySql, params, groupLimit, join); modelReads.push(r); return attachModels(rows, r); };
    const byPrompt = read(groups(db, callPrefix, promptKeySql, params, groupLimit), callPrefix, promptKeySql);
    const byTask = input.taskMappingRetired ? [] : read(groups(db, callPrefix, taskKeySql, params, groupLimit, taskJoin), callPrefix, taskKeySql, taskJoin);
    const effectiveGroups=effectiveTurnSelection?callPrefix:null;
    const turnKeySql="json_array(CASE WHEN effective_turn_id IS NULL THEN 'unknown' ELSE 'turn' END,effective_turn_id)";
    const taskBucketKeySql="json_array(turn_bucket,effective_task_id)";
    const byTurn=effectiveTurnSelection?read(groups(db,effectiveGroups,turnKeySql,params,groupLimit),effectiveGroups,turnKeySql).map((group)=>{
      if(group.remainder)return group;
      const [turnKind,turnId]=JSON.parse(group.id);
      return {...group,turnId:turnKind==='unknown'?null:turnId};
    }):null;
    const byEffectiveTask=effectiveTurnSelection?read(groups(db,effectiveGroups,taskBucketKeySql,params,groupLimit),effectiveGroups,taskBucketKeySql).map((group)=>{
      if(group.remainder)return group;
      const [turnBucket,effectiveTaskId]=JSON.parse(group.id);
      return {...group,turnBucket,effectiveTaskId};
    }):null;
    const joint = groups(db, callPrefix, "json_array(selected_role,COALESCE(agent_run_id,'unknown'),COALESCE(requested_model,'unknown'),COALESCE(requested_model_source,'unknown'),COALESCE(served_model,'unknown'),COALESCE(served_model_source,'unknown'),COALESCE(provider,'unknown'))", params, groupLimit).map((group) => {
      if (group.remainder) return group;
      const [agentRole, agentRunId, requestedModel, requestedModelSource, servedModel, servedModelSource, provider] = JSON.parse(group.id);
      return { ...group, agentRole, agentRunId, requestedModel, requestedModelSource, servedModel, servedModelSource, provider };
    });
    const tariffForCall = db.prepare('SELECT schema_version,provider,served_model,route,currency,captured_at,validity_kind,effective_from,effective_to,source_version FROM usage_tariff_snapshots WHERE owner=? AND id=?');
    const calls = page.slice(0, limit).map((row) => {
      let usage;
      try { usage = JSON.parse(row.usage_json); } catch { usage = { valid: false, diagnostics: [{ code: 'invalid_canonical_usage_json' }] }; }
      let billingDimensions = null;
      try { billingDimensions = row.billing_dimensions_json && JSON.parse(row.billing_dimensions_json); } catch { billingDimensions = null; }
      let metadata = null; try { metadata = row.accounting_metadata_json && JSON.parse(row.accounting_metadata_json); } catch { metadata = { diagnostic: 'invalid_accounting_metadata' }; }
      let fieldSources = null; try { fieldSources = row.canonical_field_sources_json && JSON.parse(row.canonical_field_sources_json); } catch { fieldSources = null; }
      let members = null; try { members = row.canonical_member_observation_ids_json && JSON.parse(row.canonical_member_observation_ids_json); } catch { members = null; }
      let components = null; try { const parsedComponents = row.price_components && JSON.parse(row.price_components); components = Array.isArray(parsedComponents) && parsedComponents.length <= 32 ? parsedComponents : null; } catch { components = null; }
      return {
        canonical_call_id: row.canonical_key, observation_id: row.observation_id, id: row.observation_id,
        source: row.source, source_record_id: row.source_record_id, source_revision: row.source_revision ?? row.revision, source_revision_kind: row.source_revision == null ? 'legacy_envelope_revision' : 'source_revision',
        observation_type: row.observation_type, revision: row.revision, observed_at: row.observed_at,
        event_kind: row.event_kind, usage_source_observation_id: row.usage_source_observation_id,
        occurred_at: row.occurred_at, attempt_id: row.attempt_id, session_id: row.session_id,
        origin_prompt_id: row.origin_prompt_id, agent_run_id: row.agent_run_id, parent_agent_run_id: row.parent_agent_run_id, status: row.status,
        provider_request_id: row.provider_request_id, client_request_id: row.client_request_id,
        invocation_id: row.invocation_id, parent_invocation_id: row.parent_invocation_id,
        agent_role: row.selected_role, role_source: row.role_source, delegated_session_id: row.delegated_session_id ?? null,
        requested_model: row.requested_model, requested_model_source: row.requested_model_source,
        served_model: row.served_model, served_model_source: row.served_model_source,
        provider: row.provider, billing_dimensions: billingDimensions, accounting_metadata: metadata,
        canonical_member_observation_ids: members, canonical_field_sources: fieldSources,
        usage_final: row.usage_final === null ? null : row.usage_final === 1,
        usage, price: row.price_amount == null ? null : {
          observation_id: row.price_observation_id, tariff_snapshot_id: row.price_tariff_snapshot_id,
          view: row.selected_price_view, amount: row.price_amount, complete: row.price_complete === 1,
          currency: row.price_currency, billing_basis: row.price_basis, components,
          tariff: row.price_tariff_snapshot_id ? tariffForCall.get(owner, row.price_tariff_snapshot_id) || null : null,
        }, legacy_cost_usd: row.cost_usd,
        ...(effectiveTurnSelection?{effective_turn_id:row.effective_turn_id,effective_prompt_stable_key:row.effective_prompt_stable_key,
          effective_task_id:row.effective_task_id,turn_bucket:row.turn_bucket,attribution_proof_kind:row.attribution_proof_kind}:{}),
      };
    });
    const totals = roll(total, money(mon));
    const quality = db.prepare(`${callPrefix} SELECT
      SUM(CASE WHEN served_model IS NOT NULL AND served_model_source IN ('response_record','cli_reported') THEN 1 ELSE 0 END) served_response_model,
      SUM(CASE WHEN requested_model IS NOT NULL AND requested_model_source='turn_configuration' THEN 1 ELSE 0 END) configured_requested_model,
      SUM(CASE WHEN selected_role='unknown' THEN 1 ELSE 0 END) unknown_role,
      SUM(CASE WHEN origin_prompt_id IS NULL THEN 1 ELSE 0 END) unknown_origin_prompt,
      SUM(CASE WHEN invocation_id IS NULL THEN 1 ELSE 0 END) unknown_invocation,
      SUM(CASE WHEN usage_final IS NULL THEN 1 ELSE 0 END) unknown_finality,
      SUM(CASE WHEN price_amount IS NULL THEN 1 ELSE 0 END) missing_price,
      SUM(CASE WHEN price_amount IS NOT NULL AND price_complete IS NOT 1 THEN 1 ELSE 0 END) partial_price,
      SUM(CASE WHEN price_amount IS NOT NULL AND price_complete=1 THEN 1 ELSE 0 END) complete_price,
      SUM(CASE WHEN billing_dimensions_json IS NULL THEN 1 ELSE 0 END) unknown_billing_dimensions,
      SUM(CASE WHEN CASE WHEN json_valid(accounting_metadata_json) THEN json_extract(accounting_metadata_json,'$.source_evidence_grade') END='provider_record' THEN 1 ELSE 0 END) provider_record_grade,
      SUM(CASE WHEN CASE WHEN json_valid(accounting_metadata_json) THEN json_extract(accounting_metadata_json,'$.source_evidence_grade') END='transcript_output_lower_bound' THEN 1 ELSE 0 END) transcript_lower_bound_grade,
      SUM(CASE WHEN CASE WHEN json_valid(accounting_metadata_json) THEN json_extract(accounting_metadata_json,'$.source_evidence_grade') END IS NULL OR CASE WHEN json_valid(accounting_metadata_json) THEN json_extract(accounting_metadata_json,'$.source_evidence_grade') END='unknown' THEN 1 ELSE 0 END) unknown_source_grade,
      SUM(CASE WHEN active=1 THEN 1 ELSE 0 END) active_attempts
      FROM sel`).get(params);
    const projectionPending = db.prepare(`${prefix} SELECT COUNT(*) pending FROM canonical_candidates c WHERE NOT EXISTS (SELECT 1 FROM valid_projections v WHERE v.observation_id=c.observation_id)`).get(params).pending > 0;
    const ancestry = input.scope === 'agent_tree' ? db.prepare(`${prefix} SELECT
      EXISTS(SELECT 1 FROM tree t JOIN runs r ON r.parent_agent_run_id=t.run_id WHERE instr(t.path,'|'||r.agent_run_id||'|')>0) cycle,
      EXISTS(SELECT 1 FROM tree t JOIN runs r ON r.parent_agent_run_id=t.run_id WHERE t.depth=8 AND instr(t.path,'|'||r.agent_run_id||'|')=0) truncated,
      NOT EXISTS(SELECT 1 FROM runs WHERE agent_run_id=@agentRunId) root_missing`).get(params) : null;
    const incompatibleLinks = db.prepare(`SELECT COUNT(*) n FROM usage_call_links l JOIN (SELECT link_id,MAX(revision) revision FROM usage_call_links WHERE owner=@owner GROUP BY link_id) h ON h.link_id=l.link_id AND h.revision=l.revision WHERE l.owner=@owner AND l.status='conflict' AND (@sessionId IS NULL OR l.session_id=@sessionId)`).get({ owner, sessionId: params.sessionId }).n;
    const auxiliaryScope = effectiveScopedScope ? '0' : input.scope === 'prompt_tree' ? 'a.origin_prompt_id=@promptId' : input.scope === 'agent_direct' ? 'a.agent_run_id=@agentRunId' : input.scope === 'agent_tree' ? 'a.agent_run_id IN (SELECT run_id FROM tree)' : input.scope === 'task_tree' ? 'a.origin_prompt_id IN (SELECT prompt_id FROM task_prompts)' : '1';
    const auxiliaryPrefix = `${prefix},auxiliary_history AS (
      SELECT o.*,ROW_NUMBER() OVER(PARTITION BY owner,source,source_record_id ORDER BY CASE WHEN source_revision IS NULL THEN 1 ELSE 0 END,source_revision DESC,revision DESC,observation_id DESC) auxiliary_rn
      FROM usage_observations o WHERE owner=@owner AND (@sessionId IS NULL OR session_id=@sessionId) AND COALESCE(event_kind,'source_usage')<>'price_correction' AND COALESCE(scope,'') IN ('sdk_main_loop','client_operation','sdk_tree_snapshot')
    ),auxiliary_selected AS (SELECT * FROM auxiliary_history a WHERE auxiliary_rn=1 AND ${auxiliaryScope}
      AND (@from IS NULL OR occurred_at>=@from) AND (@to IS NULL OR occurred_at<@to)
      AND (@source IS NULL OR source=@source) AND (@provider IS NULL OR provider=@provider) AND (@servedModel IS NULL OR served_model=@servedModel)
      AND (@route IS NULL OR CASE WHEN json_valid(billing_dimensions_json) THEN json_extract(billing_dimensions_json,'$.route') END=@route)
      AND (@accountScope IS NULL OR CASE WHEN json_valid(billing_dimensions_json) THEN json_extract(billing_dimensions_json,'$.account_scope') END=@accountScope)
      AND (@project IS NULL OR CASE WHEN json_valid(billing_dimensions_json) THEN json_extract(billing_dimensions_json,'$.project') END=@project))`;
    const auxiliaryTotal = db.prepare(`${auxiliaryPrefix} SELECT COUNT(*) n FROM auxiliary_selected`).get(params).n;
    const auxiliaryRows = db.prepare(`${auxiliaryPrefix} SELECT * FROM auxiliary_selected ORDER BY occurred_at,observation_id LIMIT 101`).all(params);
    const auxiliaryPlanes = auxiliaryRows.slice(0, 100).map((row) => {
      let usage = null; let cache = null; let metadata = null;
      try { usage = JSON.parse(row.usage_json); } catch { usage = { valid: false }; }
      try { cache = row.cache_json && JSON.parse(row.cache_json); } catch { cache = null; }
      try { metadata = row.accounting_metadata_json && JSON.parse(row.accounting_metadata_json); } catch { metadata = null; }
      return { observation_id: row.observation_id, source: row.source, source_record_id: row.source_record_id, source_revision: row.source_revision ?? row.revision,
        scope: row.scope || 'unknown', observation_type: row.observation_type, status: row.status || 'unknown', occurred_at: row.occurred_at, observed_at: row.observed_at,
        session_id: row.session_id, agent_run_id: row.agent_run_id, parent_agent_run_id: row.parent_agent_run_id, scope_identity: metadata?.scope_identity || null,
        usage_final: row.usage_final == null ? null : row.usage_final === 1, requested_model: row.requested_model, requested_model_source: row.requested_model_source,
        served_model: row.served_model, served_model_source: row.served_model_source, usage, cache, accounting_metadata: metadata,
        sdk_reported_estimate: metadata?.sdk_reported_cost_usd ?? null, source_grade: metadata?.source_evidence_grade || 'unknown', capabilities: metadata?.capabilities || null,
        primary_split: 'unknown', child_scope: 'unknown' };
    });
    if (incompatibleLinks > 0) {
      totals.combined_available = false; totals.known_estimate_decimal = null; totals.known_estimate_usd = null; totals.money_by_currency = null;
      for (const field of TOKENS) totals[field] = null;
      totals.complete = false;
    } else totals.combined_available = true;
    const revision = db.prepare('SELECT revision FROM usage_owner_revisions WHERE owner=?').get(owner)?.revision || 0;
    const execution_breakdown = input.page ? require('./usage-execution-projection').executionProjection({ db,conversationDb:conversationDb||db,
      requireConversationTurnIndex:conversationDb!=null, prefix: callPrefix,
      params, scopeTotals: totals, snapshot: { ownerRevision: revision, conversationEpoch, conversationHwm, contentGeneration },
      page: input.page, scope: input.scope, group: groups, aggregate: agg, roll, money, modelKeySql: MODEL_KEY_SQL }) : undefined;
    return { schema_version: 2, owner, revision, sort: input.sort, models_truncated: modelReads.some((r) => r.truncated), content_generation: contentGeneration, price_view: priceView, calls, has_more: page.length > limit,
      next_key: page.length > limit ? [calls.at(-1).occurred_at, calls.at(-1).canonical_call_id] : null,
      totals, byRole, byAgentModel: joint, byModel, byAgent, byPrompt, byTask, task_mapping_coverage: mappingCoverage,
      ...(execution_breakdown ? { execution_breakdown } : {}),
      ...(effectiveTurnSelection?{byTurn,byEffectiveTask}:{}),
      marginals: { model: byModel, agent: byAgent, prompt: byPrompt, task: byTask }, auxiliary_planes: { non_additive: true, universal_completeness: false, unsupported_visibility: 'unknown', scoped_total: Number(auxiliaryTotal || 0), has_more: auxiliaryRows.length > 100, planes: auxiliaryPlanes },
      coverage: { scoped_attempts: totals.attempts, role_complete: Number(quality.unknown_role || 0) === 0,
        model_complete: Number(quality.served_response_model || 0) === totals.attempts,
        pricing_complete: totals.complete, invalid_usage_evidence: Number(total.invalid_usage_evidence || 0),
        served_response_model: Number(quality.served_response_model || 0), configured_requested_model: Number(quality.configured_requested_model || 0),
        unknown_role: Number(quality.unknown_role || 0), unknown_origin_prompt: Number(quality.unknown_origin_prompt || 0), unknown_invocation: Number(quality.unknown_invocation || 0),
        unknown_finality: Number(quality.unknown_finality || 0), missing_price: Number(quality.missing_price || 0), partial_price: Number(quality.partial_price || 0),
        complete_price: Number(quality.complete_price || 0), unknown_billing_dimensions: Number(quality.unknown_billing_dimensions || 0),
        source_evidence_grades: { provider_record: Number(quality.provider_record_grade || 0), transcript_output_lower_bound: Number(quality.transcript_lower_bound_grade || 0), unknown: Number(quality.unknown_source_grade || 0) }, active_attempts: Number(quality.active_attempts || 0),
        universal_visibility: false, projection_pending: projectionPending, incompatible_exact_links: Number(incompatibleLinks || 0), qualified_raw_count: incompatibleLinks > 0 ? totals.attempts : 0,
        generation_quality: contentGeneration == null ? 'unknown_or_mixed' : 'known', ancestry_quality: ancestry ? (ancestry.cycle || ancestry.truncated || ancestry.root_missing ? 'incomplete' : 'bounded_explicit') : 'not_requested',
        ancestry: ancestry ? { cycle: !!ancestry.cycle, depth_truncated: !!ancestry.truncated, root_missing: !!ancestry.root_missing, max_depth: 8 } : null } };
    } finally {
      db.exec('DROP TABLE IF EXISTS temp.usage_canonical_scope_sel');
      db.exec('DROP TABLE IF EXISTS temp.usage_canonical_execution_sel');
      db.exec('DROP TABLE IF EXISTS temp.usage_effective_turn_sel');
      db.exec(`DROP TABLE IF EXISTS ${SEL_TABLE}`);
    }
  })());
}
module.exports={readCanonicalUsage,orderUsageRows,MODEL_KEY_SQL};

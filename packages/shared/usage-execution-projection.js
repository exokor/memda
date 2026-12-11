'use strict';

const crypto = require('node:crypto');

const { decimalAdd } = require('./usage-pricing');
const { readEffectiveTaskHeadMap } = require('./usage-effective-task-head');

const TOKENS = ['input_total','output_total','processed_total','provider_total','cache_read_input','cache_write_input','cache_write_5m_input',
  'cache_write_1h_input','reasoning_output','input_without_cache_hit','provider_cache_read_output','provider_cache_write_output',
  'accepted_prediction_output','rejected_prediction_output'];

function combine(rows) {
  const attempts = rows.reduce((sum, row) => sum + row.attempts, 0);
  const known_subtotals = {}; const missing_counts = {}; const coverage = {}; const diagnostics = []; const result = {};
  for (const field of TOKENS) {
    let known = 0n; let safe = true; let missing = 0;
    for (const row of rows) {
      missing += Number(row.missing_counts?.[field] || 0);
      const value = row.known_subtotals?.[field];
      if (value != null) known += BigInt(value); else safe = false;
    }
    safe &&= known <= BigInt(Number.MAX_SAFE_INTEGER);
    known_subtotals[field] = safe ? Number(known) : null;
    missing_counts[field] = missing;
    const buckets = ['reportedCalls','applicableMissingCalls','notApplicableCalls','unknownApplicabilityCalls'];
    coverage[field] = Object.fromEntries(buckets.map((bucket) => [bucket,
      rows.reduce((sum,row) => sum + Number(row.coverage?.[field]?.[bucket] || 0),0)]));
    const usable = missing === 0 && safe;
    result[field] = usable ? Number(known) : null;
    if (!safe) diagnostics.push({ code: 'numeric_capacity_exceeded', field });
  }
  if (result.input_total != null && result.output_total != null
    && BigInt(result.input_total) + BigInt(result.output_total) > BigInt(Number.MAX_SAFE_INTEGER)) {
    result.processed_total = null; known_subtotals.processed_total = null;
    diagnostics.push({ code: 'numeric_capacity_exceeded', field: 'processed_total' });
  }

  const money = Object.create(null); const basis_counts = {};
  for (const row of rows) {
    for (const [currency, bases] of Object.entries(row.money_by_currency || {})) {
      const to = (money[currency] ||= Object.create(null));
      for (const [basis, value] of Object.entries(bases)) {
        const prior = to[basis] || { known_estimate_decimal: null, priced_attempts: 0, unpriced_attempts: 0, complete: true };
        const amount = value.known_estimate_decimal;
        prior.known_estimate_decimal = amount == null ? prior.known_estimate_decimal
          : prior.known_estimate_decimal == null ? amount : decimalAdd(prior.known_estimate_decimal, amount);
        prior.priced_attempts += Number(value.priced_attempts || 0);
        prior.unpriced_attempts += Number(value.unpriced_attempts || 0);
        prior.complete &&= value.complete === true;
        to[basis] = prior;
        if (value.priced_attempts) basis_counts[basis] = (basis_counts[basis] || 0) + value.priced_attempts;
      }
    }
  }
  const currencies = Object.entries(money).flatMap(([currency, bases]) => Object.entries(bases).map(([basis, value]) => ({ currency,basis,value })));
  const one = currencies.length === 1 ? currencies[0] : null;
  const first = rows.map((row) => row.firstCallAt).filter(Number.isFinite);
  const last = rows.map((row) => row.lastCallAt).filter(Number.isFinite);
  const legacy = rows.map((row) => row.legacy_real_subtotal).filter((value) => value != null).reduce((sum,value) => sum == null ? value : decimalAdd(sum,value), null);
  return { attempts, firstCallAt: first.length ? Math.min(...first) : null, lastCallAt: last.length ? Math.max(...last) : null,
    ...result, tokens: { ...result, known_subtotals, missing_counts, coverage, diagnostics }, known_subtotals, missing_counts, coverage, diagnostics,
    money_by_currency: money, known_estimate_decimal: one?.value.known_estimate_decimal ?? null,
    known_estimate_usd: one?.currency === 'USD' && one.value.known_estimate_decimal != null ? Number(one.value.known_estimate_decimal) : null,
    basis_counts, legacy_real_subtotal: legacy, legacy_estimate_usd: null,
    legacy_attempts: rows.reduce((sum,row) => sum + Number(row.legacy_attempts || 0),0),
    missing_pricing: rows.reduce((sum,row) => sum + Number(row.missing_pricing || 0),0),
    complete: attempts > 0 && rows.every((row) => row.complete === true) };
}

function pendingInvocationMeasures() {
  const values=Object.fromEntries(TOKENS.map((field)=>[field,null]));
  const known_subtotals=Object.fromEntries(TOKENS.map((field)=>[field,null]));
  const missing_counts=Object.fromEntries(TOKENS.map((field)=>[field,0]));
  const coverage=Object.fromEntries(TOKENS.map((field)=>[field,{reportedCalls:0,applicableMissingCalls:0,notApplicableCalls:0,unknownApplicabilityCalls:0}]));
  return {attempts:0,...values,tokens:{...values,known_subtotals,missing_counts,coverage,diagnostics:[]},known_subtotals,missing_counts,coverage,
    diagnostics:[],money_by_currency:{},known_estimate_decimal:null,known_estimate_usd:null,basis_counts:{},legacy_real_subtotal:null,
    legacy_estimate_usd:null,legacy_attempts:0,missing_pricing:0,complete:false};
}

function readInvocationInventory(db,conversationDb,params,scope,conversationEpoch,execKeySql,selectedRows,requireConversationTurnIndex) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_turn_attributions'").get()
    || !conversationDb?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_text_items_v2'").get()
    || !conversationDb?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_item_placement_v2'").get()
    || (requireConversationTurnIndex&&!conversationDb?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_turn_index_v2'").get())) return [];
  const turnFilter = scope === 'turn_tree' ? 'a.turn_id=@turnId'
    : scope === 'task_tree' ? '1' : '0';
  const invocations=db.prepare(`WITH RECURSIVE current_invocations AS (
      SELECT o.*,ROW_NUMBER() OVER(PARTITION BY o.owner,o.source,o.source_record_id
        ORDER BY COALESCE(o.source_revision,o.revision) DESC,o.revision DESC,o.observation_id DESC) rn
      FROM usage_observations o WHERE o.owner=@owner AND o.observation_type='agent_invocation'
        AND o.source IN ('claude_transcript','codex_rollout','ctm-delegations') AND o.session_id IS NOT NULL
    ), invocation_edges AS (
      SELECT invocation_id,MIN(session_id) caller_session_id,
        MIN(json_extract(CASE WHEN json_valid(accounting_metadata_json) THEN accounting_metadata_json END,'$.worker_session_id')) worker_session_id,
        MIN(CAST(json_extract(CASE WHEN json_valid(accounting_metadata_json) THEN accounting_metadata_json END,'$.worker_generation') AS INTEGER)) worker_generation,
        MIN(agent_run_id) worker_run_id,MIN(parent_agent_run_id) caller_run_id
      FROM current_invocations WHERE rn=1 AND COALESCE(correction,0)=0 AND COALESCE(event_kind,'source_usage')='source_usage'
        AND COALESCE(status,'') NOT IN ('revoked','conflict','cancelled','rejected') AND invocation_id IS NOT NULL
        AND session_id IS NOT NULL AND length(COALESCE(json_extract(CASE WHEN json_valid(accounting_metadata_json) THEN accounting_metadata_json END,'$.worker_session_id'),'')) BETWEEN 1 AND 512
        AND typeof(json_extract(CASE WHEN json_valid(accounting_metadata_json) THEN accounting_metadata_json END,'$.worker_generation'))='integer'
        AND CAST(json_extract(CASE WHEN json_valid(accounting_metadata_json) THEN accounting_metadata_json END,'$.worker_generation') AS INTEGER)>0
        AND NOT EXISTS (SELECT 1 FROM usage_source_record_purge_fences f WHERE f.owner=current_invocations.owner AND f.session_id=current_invocations.session_id
          AND f.source=current_invocations.source AND f.source_record_id=current_invocations.source_record_id
          AND (f.content_generation IS NULL OR current_invocations.content_generation IS NULL OR f.content_generation>=current_invocations.content_generation))
        AND NOT EXISTS (SELECT 1 FROM usage_purge_fences f WHERE f.owner=current_invocations.owner AND f.session_id=current_invocations.session_id
          AND f.prompt_id IN (COALESCE(current_invocations.origin_prompt_id,''),'*')
          AND (f.content_generation IS NULL OR current_invocations.content_generation IS NULL OR f.content_generation>=current_invocations.content_generation))
      GROUP BY invocation_id
      HAVING COUNT(DISTINCT json_array(session_id,
        json_extract(CASE WHEN json_valid(accounting_metadata_json) THEN accounting_metadata_json END,'$.worker_session_id'),
        json_extract(CASE WHEN json_valid(accounting_metadata_json) THEN accounting_metadata_json END,'$.worker_generation'),agent_run_id,parent_agent_run_id))=1
    ), admitted_sessions(session_id,depth,path,invocation_id,worker_generation) AS (
      SELECT @sessionId,0,'|'||@sessionId||'|',NULL,NULL WHERE @sessionId IS NOT NULL
      UNION ALL SELECT edge.worker_session_id,admitted.depth+1,admitted.path||edge.worker_session_id||'|',edge.invocation_id,edge.worker_generation
      FROM invocation_edges edge JOIN admitted_sessions admitted ON admitted.session_id=edge.caller_session_id
      WHERE admitted.depth<8 AND instr(admitted.path,'|'||edge.worker_session_id||'|')=0
    ) SELECT i.source,i.source_record_id,i.source_revision,i.revision,i.observation_id,i.session_id caller_session_id,
        i.agent_run_id child_run_id,i.parent_agent_run_id caller_run_id,i.invocation_id,i.content_generation,i.provider,
        i.requested_model,i.requested_model_source,i.origin_prompt_id,
        json_extract(CASE WHEN json_valid(i.accounting_metadata_json) THEN i.accounting_metadata_json END,'$.worker_session_id') worker_session_id,
        CAST(json_extract(CASE WHEN json_valid(i.accounting_metadata_json) THEN i.accounting_metadata_json END,'$.worker_generation') AS INTEGER) worker_generation,
        a.turn_id,a.prompt_stable_key,a.state attribution_state,a.proof_kind,a.source_revision attribution_source_revision,
        a.content_generation attribution_content_generation
    FROM current_invocations i JOIN usage_turn_attributions a ON a.owner=i.owner AND a.source=i.source AND a.source_record_id=i.source_record_id
        AND a.target_session_id=@sessionId AND a.attribution_revision=(SELECT MAX(x.attribution_revision) FROM usage_turn_attributions x
          WHERE x.owner=a.owner AND x.source=a.source AND x.source_record_id=a.source_record_id AND x.target_session_id=a.target_session_id)
      WHERE i.rn=1 AND COALESCE(i.correction,0)=0 AND COALESCE(i.event_kind,'source_usage')='source_usage'
        AND COALESCE(i.status,'') NOT IN ('revoked','conflict','cancelled','rejected')
        AND NOT EXISTS (SELECT 1 FROM usage_source_record_purge_fences f WHERE f.owner=i.owner AND f.session_id=i.session_id
          AND f.source=i.source AND f.source_record_id=i.source_record_id
          AND (f.content_generation IS NULL OR i.content_generation IS NULL OR f.content_generation>=i.content_generation))
        AND NOT EXISTS (SELECT 1 FROM usage_purge_fences f WHERE f.owner=i.owner AND f.session_id=i.session_id
          AND f.prompt_id IN (COALESCE(i.origin_prompt_id,''),'*')
          AND (f.content_generation IS NULL OR i.content_generation IS NULL OR f.content_generation>=i.content_generation))
        AND a.state='resolved' AND a.conversation_epoch=@conversationEpoch
        AND a.source_revision=COALESCE(i.source_revision,i.revision) AND a.content_generation IS i.content_generation
        AND a.turn_id IS NOT NULL AND a.prompt_stable_key IS NOT NULL
        AND i.invocation_id IS NOT NULL AND length(i.invocation_id) BETWEEN 1 AND 512
        AND typeof(json_extract(CASE WHEN json_valid(i.accounting_metadata_json) THEN i.accounting_metadata_json END,'$.worker_generation'))='integer'
        AND CAST(json_extract(CASE WHEN json_valid(i.accounting_metadata_json) THEN i.accounting_metadata_json END,'$.worker_generation') AS INTEGER)>0
        AND length(COALESCE(json_extract(CASE WHEN json_valid(i.accounting_metadata_json) THEN i.accounting_metadata_json END,'$.worker_session_id'),'')) BETWEEN 1 AND 512
        AND (i.session_id=@sessionId OR (a.proof_kind='spawn_chain' AND EXISTS (
          SELECT 1 FROM admitted_sessions admitted WHERE admitted.session_id=i.session_id
            AND admitted.invocation_id=a.invocation_id AND admitted.worker_generation=a.invocation_generation)))
        AND ${turnFilter}
      ORDER BY i.source,i.source_record_id`).all({ ...params,conversationEpoch });
  const byTurn=new Map();
  for(let offset=0;offset<invocations.length;offset+=200){
    const batch=invocations.slice(offset,offset+200);
    const turnAlias=requireConversationTurnIndex?'t':'i';
    const pairs=batch.map(()=>`(${turnAlias}.turn_id=? AND ${turnAlias}.${requireConversationTurnIndex?'prompt_stable_key':'stable_key'}=?)`).join(' OR ');
    const visible=conversationDb.prepare(requireConversationTurnIndex?`SELECT t.turn_id,t.prompt_stable_key FROM conversation_turn_index_v2 t
      JOIN conversation_text_items_v2 i ON i.session_id=t.session_id AND i.turn_id=t.turn_id AND i.stable_key=t.prompt_stable_key
      JOIN conversation_item_placement_v2 p ON p.session_id=i.session_id AND p.stable_key=i.stable_key
      WHERE t.session_id=? AND t.kind='human' AND i.kind='user_prompt' AND i.provenance='human' AND p.visible=1 AND (${pairs})`:
      `SELECT i.turn_id,i.stable_key prompt_stable_key FROM conversation_text_items_v2 i
        JOIN conversation_item_placement_v2 p ON p.session_id=i.session_id AND p.stable_key=i.stable_key
        WHERE i.session_id=? AND i.kind='user_prompt' AND i.provenance='human' AND p.visible=1 AND (${pairs})`)
      .all(params.sessionId,...batch.flatMap((row)=>[row.turn_id,row.prompt_stable_key]));
    for(const row of visible)byTurn.set(`${row.turn_id}\u0000${row.prompt_stable_key}`,true);
  }
  let eligible=invocations.filter((row)=>byTurn.has(`${row.turn_id}\u0000${row.prompt_stable_key}`));
  if(scope==='task_tree'&&eligible.length){
    const taskHeads=new Map();const turnIds=[...new Set(eligible.map((row)=>row.turn_id))];
    for(let offset=0;offset<turnIds.length;offset+=1000){
      const batch=turnIds.slice(offset,offset+1000);
      for(const [turnId,head] of readEffectiveTaskHeadMap(db,{owner:params.owner,sessionId:params.sessionId,
        conversationEpoch,grouping:params.grouping||'heuristics',turnIds:batch}))taskHeads.set(turnId,head);
    }
    eligible=eligible.filter((row)=>taskHeads.get(row.turn_id)?.taskTurnId===params.taskId);
  }
  invocations.length=0;invocations.push(...eligible);
  const selectedKeys=new Set(selectedRows.map((row)=>row.execution_key));
  const runRows=new Map();
  for(const row of selectedRows){
    const key=`${row.session_id}\u0000${row.agent_run_id}`;
    (runRows.get(key)||runRows.set(key,[]).get(key)).push(row);
  }
  const output=[];
  const pushNode=(row)=>{if(!selectedKeys.has(row.execution_key)){selectedKeys.add(row.execution_key);output.push(row);}};
  for (const invocation of invocations) {
    const primaryRuns=db.prepare(`WITH current_runs AS (
        SELECT r.*,ROW_NUMBER() OVER(PARTITION BY r.owner,r.source,r.source_record_id
          ORDER BY COALESCE(r.source_revision,r.revision) DESC,r.revision DESC,r.observation_id DESC) rn
        FROM usage_observations r WHERE r.owner=@owner AND r.session_id=@workerSession AND r.observation_type='agent_run'
          AND r.agent_run_id IS NOT NULL AND COALESCE(r.correction,0)=0 AND COALESCE(r.event_kind,'source_usage')='source_usage'
      ) SELECT DISTINCT agent_run_id,parent_agent_run_id FROM current_runs WHERE rn=1
        AND json_extract(CASE WHEN json_valid(accounting_metadata_json) THEN accounting_metadata_json END,'$.member_kind')='main'
      ORDER BY agent_run_id LIMIT 3`).all({...params,workerSession:invocation.worker_session_id});
    const actualRun=primaryRuns.length===1?primaryRuns[0].agent_run_id:null;
    const childRun=actualRun||`worker:${invocation.worker_session_id}`;
    const childParent=actualRun&&primaryRuns[0].parent_agent_run_id?primaryRuns[0].parent_agent_run_id:invocation.caller_run_id;
    const matchingCalls=actualRun?db.prepare(`WITH current_attempts AS (
      SELECT o.*,ROW_NUMBER() OVER(PARTITION BY o.owner,o.source,o.source_record_id
        ORDER BY COALESCE(o.source_revision,o.revision) DESC,o.revision DESC,o.observation_id DESC) rn
      FROM usage_observations o WHERE o.owner=@owner AND o.session_id=@workerSession AND o.observation_type='attempt'
        AND o.source IN ('claude_transcript','codex_rollout') AND o.agent_run_id=@runId AND COALESCE(o.correction,0)=0
        AND COALESCE(o.event_kind,'source_usage')='source_usage'
        AND CAST(json_extract(CASE WHEN json_valid(o.accounting_metadata_json) THEN o.accounting_metadata_json END,'$.worker_generation') AS INTEGER)=@generation
        AND COALESCE(CASE WHEN json_valid(o.accounting_metadata_json) THEN json_extract(o.accounting_metadata_json,'$.canonical_duplicate') END,0)=0
        AND NOT EXISTS (SELECT 1 FROM usage_source_record_purge_fences f WHERE f.owner=o.owner AND f.session_id=o.session_id
          AND f.source=o.source AND f.source_record_id=o.source_record_id
          AND (f.content_generation IS NULL OR o.content_generation IS NULL OR f.content_generation>=o.content_generation))
        AND NOT EXISTS (SELECT 1 FROM usage_purge_fences f WHERE f.owner=o.owner AND f.session_id=o.session_id
          AND f.prompt_id IN (COALESCE(o.origin_prompt_id,''),'*')
          AND (f.content_generation IS NULL OR o.content_generation IS NULL OR f.content_generation>=o.content_generation))
    ) SELECT 1 FROM current_attempts WHERE rn=1 LIMIT 1`)
      .get({...params,workerSession:invocation.worker_session_id,runId:actualRun,generation:invocation.worker_generation}):null;
    const callKey=actualRun?(runRows.get(`${invocation.worker_session_id}\u0000${actualRun}`)||[])
      .some((row)=>Number(row.worker_generation)===Number(invocation.worker_generation)):false;
    if (matchingCalls || callKey) continue;
    const invocationKey=db.prepare('SELECT usage_execution_key(?,?,?,?) execution_key').get(params.owner,invocation.worker_session_id,childRun,invocation.invocation_id).execution_key;
    pushNode({execution_key:invocationKey,session_id:invocation.worker_session_id,agent_run_id:childRun,invocation_id:invocation.invocation_id,
      parent_count:childParent?1:0,parent_run_id:childParent||null,role:'delegated',role_source:'agent_invocation',provider:invocation.provider||'unknown',
      worker_generation:invocation.worker_generation,configured_model:invocation.requested_model??null,
      configured_model_source:invocation.requested_model_source??'unknown',configured_model_count:invocation.requested_model?1:0,
      served_model:null,served_model_source:null,served_model_count:0,inventoryKind:'pending_invocation'});
    if (invocation.caller_run_id && !runRows.has(`${invocation.caller_session_id}\u0000${invocation.caller_run_id}`)) {
      const callerMain=db.prepare(`WITH current_runs AS (
          SELECT r.*,ROW_NUMBER() OVER(PARTITION BY r.owner,r.source,r.source_record_id
            ORDER BY COALESCE(r.source_revision,r.revision) DESC,r.revision DESC,r.observation_id DESC) rn
          FROM usage_observations r WHERE r.owner=@owner AND r.session_id=@callerSession AND r.observation_type='agent_run'
            AND r.agent_run_id=@callerRun AND COALESCE(r.correction,0)=0 AND COALESCE(r.event_kind,'source_usage')='source_usage'
        ) SELECT DISTINCT agent_run_id,parent_agent_run_id FROM current_runs WHERE rn=1
          AND json_extract(CASE WHEN json_valid(accounting_metadata_json) THEN accounting_metadata_json END,'$.member_kind')='main' LIMIT 3`)
        .all({...params,callerSession:invocation.caller_session_id,callerRun:invocation.caller_run_id});
      if(callerMain.length===1){
        const structuralKey=db.prepare('SELECT usage_execution_key(?,?,?,NULL) execution_key').get(params.owner,invocation.caller_session_id,invocation.caller_run_id).execution_key;
        pushNode({execution_key:structuralKey,session_id:invocation.caller_session_id,agent_run_id:invocation.caller_run_id,invocation_id:null,
          parent_count:callerMain[0].parent_agent_run_id?1:0,parent_run_id:callerMain[0].parent_agent_run_id||null,
          role:'primary',role_source:'agent_run',provider:'unknown',worker_generation:null,configured_model_count:0,served_model_count:0,inventoryKind:'structural_zero'});
      }
    }
  }
  const invocationRuns=new Set(output.filter((row)=>row.inventoryKind==='pending_invocation')
    .map((row)=>`${row.session_id}\u0000${row.agent_run_id}`));
  return output.filter((row)=>row.inventoryKind!=='structural_zero'||!invocationRuns.has(`${row.session_id}\u0000${row.agent_run_id}`));
}

function readNativeAncestorInventory(db,params,selectedRows) {
  const output=[];const known=new Set(selectedRows.map((row)=>`${row.session_id}\u0000${row.agent_run_id}`));
  const currentRun=db.prepare(`WITH ranked AS (
      SELECT r.*,ROW_NUMBER() OVER(PARTITION BY r.owner,r.source,r.source_record_id
        ORDER BY COALESCE(r.source_revision,r.revision) DESC,r.revision DESC,r.observation_id DESC) rn,
        json_extract(CASE WHEN json_valid(r.accounting_metadata_json) THEN r.accounting_metadata_json END,'$.member_kind') member_kind,
        CAST(json_extract(CASE WHEN json_valid(r.accounting_metadata_json) THEN r.accounting_metadata_json END,'$.worker_generation') AS INTEGER) worker_generation
      FROM usage_observations r WHERE r.owner=@owner AND r.session_id=@sessionId AND r.observation_type='agent_run'
        AND r.source IN ('claude_transcript','codex_rollout') AND r.source=@source AND r.agent_run_id=@runId
    ) SELECT DISTINCT r.source,r.content_generation,r.agent_run_id,r.parent_agent_run_id,r.provider,r.member_kind,r.worker_generation
      FROM ranked r WHERE r.rn=1 AND COALESCE(r.correction,0)=0 AND COALESCE(r.event_kind,'source_usage')='source_usage'
        AND r.member_kind IN ('main','subagent') AND (@contentGeneration IS NULL OR r.content_generation=@contentGeneration)
        AND (@workerGeneration IS NULL OR r.worker_generation IS NULL OR r.worker_generation=@workerGeneration)
        AND (@provider IS NULL OR r.provider IS NULL OR r.provider=@provider)
        AND NOT EXISTS (SELECT 1 FROM usage_source_record_purge_fences f WHERE f.owner=r.owner AND f.session_id=r.session_id
          AND f.source=r.source AND f.source_record_id=r.source_record_id
          AND (f.content_generation IS NULL OR r.content_generation IS NULL OR f.content_generation>=r.content_generation))
        AND NOT EXISTS (SELECT 1 FROM usage_purge_fences f WHERE f.owner=r.owner AND f.session_id=r.session_id
          AND f.prompt_id IN (COALESCE(r.origin_prompt_id,''),'*')
          AND (f.content_generation IS NULL OR r.content_generation IS NULL OR f.content_generation>=r.content_generation))
      ORDER BY r.source,r.content_generation,r.agent_run_id,r.parent_agent_run_id,r.provider,r.member_kind,r.worker_generation LIMIT 2`);
  const makeKey=db.prepare('SELECT usage_execution_key(?,?,?,NULL) execution_key');
  for(const selected of selectedRows){
    if(!selected.agent_run_id||selected.parent_count!==1||!selected.parent_run_id
      ||Number(selected.content_generation_count||0)!==1||selected.content_generation==null
      ||Number(selected.provider_count||0)!==1||Number(selected.source_count||0)!==1||!selected.source)continue;
    let child=selected;const path=new Set([selected.agent_run_id]);
    for(let depth=0;depth<8&&child.parent_run_id;depth+=1){
      const parentRunId=child.parent_run_id;
      if(path.has(parentRunId))break;
      path.add(parentRunId);
      const candidates=currentRun.all({...params,sessionId:selected.session_id,runId:parentRunId,
        contentGeneration:selected.content_generation,workerGeneration:child.worker_generation??null,provider:selected.provider??null,source:selected.source});
      const signatures=new Map(candidates.map((row)=>[JSON.stringify([row.source,row.content_generation,row.agent_run_id,row.parent_agent_run_id,
        row.provider,row.member_kind,row.worker_generation]),row]));
      if(signatures.size!==1)break;
      const parent=[...signatures.values()][0];
      const identity=`${selected.session_id}\u0000${parent.agent_run_id}`;
      if(!known.has(identity)){
        const executionKey=makeKey.get(params.owner,selected.session_id,parent.agent_run_id).execution_key;
        output.push({execution_key:executionKey,session_id:selected.session_id,agent_run_id:parent.agent_run_id,invocation_id:null,
          parent_count:parent.parent_agent_run_id?1:0,parent_run_id:parent.parent_agent_run_id||null,
          role:parent.member_kind==='main'?'primary':'delegated',role_source:'agent_run',provider:parent.provider||selected.provider||'unknown',
          worker_generation:parent.worker_generation??null,content_generation:parent.content_generation,
          configured_model_count:0,served_model_count:0,inventoryKind:'structural_zero'});
        known.add(identity);
      }
      child={parent_run_id:parent.parent_agent_run_id,worker_generation:parent.worker_generation??null};
    }
  }
  return output;
}

function executionProjection({ db,conversationDb=db,requireConversationTurnIndex=false, prefix, params, scopeTotals, snapshot, page, scope, group, aggregate, roll, money, modelKeySql }) {
  const queryParams = { ...params };
  const execKeySql = 'usage_execution_key(owner,session_id,agent_run_id,invocation_id)';
  const groupingSql = `CASE WHEN agent_run_id IS NULL AND invocation_id IS NULL THEN '__unassigned__' ELSE ${execKeySql} END`;
  // Keep the full identity inventory. `groupLimit` bounds the legacy dimension
  // display only; execution identities are traversed by the parent keyset.
  const directRows = group(db, prefix, groupingSql, params, Number.MAX_SAFE_INTEGER);
  const byKey = new Map(directRows.filter((row) => row.id !== '__unassigned__' && !row.remainder).map((row) => [row.id,row]));
  const explicitUnassigned = directRows.find((row) => row.id === '__unassigned__') || roll({ attempts: 0 }, money([]));
  const inventoryRemainder = directRows.find((row) => row.remainder) || null;
  const unassigned = inventoryRemainder ? combine([explicitUnassigned,inventoryRemainder]) : explicitUnassigned;
  const boundedKeys = [...byKey.keys()];
  const knownExecutionCount = Number(db.prepare(`${prefix} SELECT COUNT(DISTINCT ${execKeySql}) n FROM sel
    WHERE agent_run_id IS NOT NULL OR invocation_id IS NOT NULL`).get(params)?.n || 0);
  let selectedRows = db.prepare(`${prefix} SELECT ${execKeySql} execution_key,session_id,agent_run_id,invocation_id,
      COUNT(DISTINCT COALESCE(parent_agent_run_id,'__null__')) parent_count,
      MIN(parent_agent_run_id) parent_run_id,MIN(selected_role) role,MIN(role_source) role_source,
      MIN(source) source,COUNT(DISTINCT source) source_count,MIN(provider) provider,COUNT(DISTINCT provider) provider_count,
      MIN(CASE WHEN json_valid(accounting_metadata_json) THEN json_extract(accounting_metadata_json,'$.worker_generation') END) worker_generation,
      MIN(content_generation) content_generation,COUNT(DISTINCT COALESCE(content_generation,-1)) content_generation_count,
      COUNT(DISTINCT CASE WHEN requested_model IS NOT NULL THEN json_array(requested_model,requested_model_source) END) configured_model_count,
      MIN(requested_model) configured_model,MIN(requested_model_source) configured_model_source,
      COUNT(DISTINCT CASE WHEN served_model IS NOT NULL THEN json_array(served_model,served_model_source) END) served_model_count,
      MIN(served_model) served_model,MIN(served_model_source) served_model_source
    FROM sel WHERE (agent_run_id IS NOT NULL OR invocation_id IS NOT NULL)
      AND ${execKeySql} IN (SELECT value FROM json_each(@visibleExecutionKeys)) GROUP BY execution_key`).all({ ...queryParams, visibleExecutionKeys: JSON.stringify(boundedKeys) });
  const invocationNodes = readInvocationInventory(db,conversationDb,params,scope,snapshot.conversationEpoch,execKeySql,selectedRows,requireConversationTurnIndex);
  selectedRows = [...selectedRows,...invocationNodes];
  selectedRows = [...selectedRows,...readNativeAncestorInventory(db,params,selectedRows)];
  const allKnownExecutionCount = knownExecutionCount + invocationNodes.filter((row) => row.inventoryKind === 'pending_invocation' || row.inventoryKind === 'structural_zero').length;
  const runIndex = new Map();
  for (const row of selectedRows) {
    const key = String(row.agent_run_id || '');
    if (key) (runIndex.get(key) || runIndex.set(key,[]).get(key)).push(row.execution_key);
  }
  const routeSql = "COALESCE(CASE WHEN json_valid(billing_dimensions_json) THEN json_extract(billing_dimensions_json,'$.route') END,'unknown')";
  const modelKey = modelKeySql.replace(/\bserved_model\b/g,'s.served_model').replace(/\bserved_model_source\b/g,'s.served_model_source')
    .replace(/\brequested_model\b/g,'s.requested_model').replace(/\brequested_model_source\b/g,'s.requested_model_source');
  const mPrefix = `${prefix}, model_selected AS (SELECT s.*,${execKeySql} execution_key,COALESCE(s.provider,'unknown') model_provider,
      ${routeSql.replaceAll('billing_dimensions_json','s.billing_dimensions_json')} model_route,
      json_extract(${modelKey},'$[0]') model_id,
      json_extract(${modelKey},'$[1]') model_source
    FROM sel s WHERE ${execKeySql.replaceAll('owner','s.owner').replaceAll('session_id','s.session_id').replaceAll('agent_run_id','s.agent_run_id').replaceAll('invocation_id','s.invocation_id')}
      IN (SELECT value FROM json_each(@visibleExecutionKeys))), model_dimensions AS (
      SELECT execution_key,model_provider,model_route,model_id,model_source,COUNT(*) calls FROM model_selected
      GROUP BY execution_key,model_provider,model_route,model_id,model_source),
    ranked_model_dimensions AS (SELECT *,COUNT(*) OVER(PARTITION BY execution_key) execution_model_group_count,
        ROW_NUMBER() OVER(ORDER BY execution_key COLLATE BINARY,model_provider COLLATE BINARY,model_route COLLATE BINARY,
          COALESCE(model_id,'') COLLATE BINARY,COALESCE(model_source,'') COLLATE BINARY) model_rank
      FROM model_dimensions), model_calls AS (SELECT s.*,d.execution_key,d.model_provider,d.model_route,d.model_id,d.model_source,
        d.execution_model_group_count,
        CASE WHEN d.model_rank<=1000 THEN json_array(d.model_provider,d.model_route,d.model_id,d.model_source) ELSE '__model_remainder__' END model_key
      FROM model_selected s JOIN ranked_model_dimensions d USING(execution_key,model_provider,model_route,model_id,model_source))`;
  const modelQuery = `${mPrefix} SELECT execution_key,model_key,MAX(execution_model_group_count) model_group_count,${aggregate('model_calls')} FROM model_calls GROUP BY execution_key,model_key`;
  const modelAmountQuery = `${mPrefix} SELECT execution_key,model_key,price_currency,price_basis,usage_decimal_sum(price_amount) price_total,
    SUM(price_amount IS NOT NULL) priced_attempts,SUM(price_amount IS NULL) unpriced_attempts,
    SUM(price_amount IS NULL OR price_complete IS NOT 1) incomplete_attempts FROM model_calls GROUP BY execution_key,model_key,price_currency,price_basis`;
  const modelAmounts = new Map();
  for (const row of db.prepare(modelAmountQuery).all({ ...queryParams, visibleExecutionKeys: JSON.stringify(boundedKeys) })) {
    const key = `${row.execution_key}\u0000${row.model_key}`;
    (modelAmounts.get(key) || modelAmounts.set(key,[]).get(key)).push(row);
  }
  const modelsByExecution = new Map(); const modelRemainderByExecution = new Map(); const modelGroupCountByExecution = new Map();
  for (const row of db.prepare(modelQuery).all({ ...queryParams, visibleExecutionKeys: JSON.stringify(boundedKeys) })) {
    const key = `${row.execution_key}\u0000${row.model_key}`;
    modelGroupCountByExecution.set(row.execution_key, Number(row.model_group_count || 0));
    const direct = roll(row, money(modelAmounts.get(key) || []));
    if (row.model_key === '__model_remainder__') { modelRemainderByExecution.set(row.execution_key,direct); continue; }
    const [provider,route,modelId,modelSource] = JSON.parse(row.model_key);
    const modelGroupKey = crypto.createHash('sha256').update(JSON.stringify([row.execution_key,provider,route,modelId,modelSource])).digest('hex');
    const item = { modelGroupKey,modelId,modelSource,provider,route,direct };
    (modelsByExecution.get(row.execution_key) || modelsByExecution.set(row.execution_key,[]).get(row.execution_key)).push(item);
  }
  const nodes = selectedRows.map((row) => {
    const direct = row.inventoryKind === 'pending_invocation' ? pendingInvocationMeasures()
      : byKey.get(row.execution_key) || roll({ attempts: 0 }, money([]));
    const parentCandidates = row.parent_count === 1 && row.parent_run_id != null ? runIndex.get(row.parent_run_id) || [] : [];
    const parentExecutionKey = parentCandidates.length === 1 ? parentCandidates[0] : null;
    return { executionKey: row.execution_key, runId: row.agent_run_id ?? null, invocationId: row.invocation_id ?? null,
      parentExecutionKey, role: row.role || 'unknown', roleSource: row.role_source || 'unknown',
      label: row.agent_run_id || row.invocation_id || 'Unknown execution',
      parentEvidence: row.parent_count > 1 || parentCandidates.length > 1 ? 'conflict' : parentExecutionKey ? 'exact' : 'unknown',
      sourceSessionId: row.session_id, sourceGeneration: row.worker_generation ?? null,
      direct, subtree: null, hasChildren: false,
      usageState: row.inventoryKind || (direct.attempts > 0 ? 'measured' : 'structural_zero'),
      configuredModel: Number(row.configured_model_count||0)===1 ? row.configured_model ?? null : null,
      configuredModelSource: Number(row.configured_model_count||0)===1 ? row.configured_model_source ?? null : null,
      configuredModelEvidence: Number(row.configured_model_count||0)>1?'conflict':Number(row.configured_model_count||0)===1?'exact':'unknown',
      servedModel: Number(row.served_model_count||0)===1 ? row.served_model ?? null : null,
      servedModelSource: Number(row.served_model_count||0)===1 ? row.served_model_source ?? null : null,
      servedModelEvidence: Number(row.served_model_count||0)>1?'conflict':Number(row.served_model_count||0)===1?'exact':'unknown',
      modelGroupCount: modelGroupCountByExecution.get(row.execution_key) || (modelsByExecution.get(row.execution_key) || []).length,
      models: (modelsByExecution.get(row.execution_key) || []).sort((a,b) => [a.provider,a.route,a.modelId,a.modelSource].join('\u0000')
        .localeCompare([b.provider,b.route,b.modelId,b.modelSource].join('\u0000'))),
      modelsComplete: !modelRemainderByExecution.has(row.execution_key), modelsRemainder: modelRemainderByExecution.get(row.execution_key) || null };
  });
  const nodeMap = new Map(nodes.map((node) => [node.executionKey,node]));
  for (const node of nodes) if (node.parentExecutionKey && nodeMap.has(node.parentExecutionKey)) nodeMap.get(node.parentExecutionKey).hasChildren = true;
  const visiting = new Set(); const visited = new Set(); let cycleCount = 0; let depthCount = 0;
  for (const start of nodes) {
    let current = start; const path = new Set(); let depth = 0;
    while (current?.parentExecutionKey && nodeMap.has(current.parentExecutionKey)) {
      if (path.has(current.executionKey)) { current.parentEvidence = 'conflict'; current.parentExecutionKey = null; cycleCount += 1; break; }
      path.add(current.executionKey); current = nodeMap.get(current.parentExecutionKey); depth += 1;
      if (depth >= 8 && current.parentExecutionKey) { current.parentEvidence = 'unknown'; current.parentExecutionKey = null; depthCount += 1; break; }
    }
  }
  function subtree(node, depth = 0) {
    if (visiting.has(node.executionKey)) { cycleCount += 1; return node.direct; }
    if (depth >= 8) { depthCount += 1; return node.direct; }
    if (visited.has(node.executionKey)) return node.subtree || node.direct;
    visiting.add(node.executionKey);
    const children = nodes.filter((candidate) => candidate.parentExecutionKey === node.executionKey);
    node.subtree = combine([node.direct,...children.map((child) => subtree(child,depth+1))]);
    visiting.delete(node.executionKey); visited.add(node.executionKey);
    return node.subtree;
  }
  for (const node of nodes) subtree(node);
  for (const node of nodes) if (node.parentEvidence === 'exact' && !nodeMap.has(node.parentExecutionKey)) node.parentEvidence = 'unknown';
  for (const node of nodes) node.hasChildren = false;
  for (const node of nodes) if (node.parentExecutionKey && nodeMap.has(node.parentExecutionKey)) nodeMap.get(node.parentExecutionKey).hasChildren = true;
  const children = nodes.filter((node) => page.parentKey == null ? node.parentExecutionKey == null : node.parentExecutionKey === page.parentKey)
    .sort((a,b) => a.executionKey.localeCompare(b.executionKey));
  const beforeNodes = children.filter((node) => page.after != null && node.executionKey <= page.after);
  const eligibleChildren = children.filter((node) => page.after == null || node.executionKey > page.after);
  const selectedPage = eligibleChildren.slice(0,page.limit);
  const remainderNodes = eligibleChildren.slice(page.limit);
  const childPopulationSubtree = combine(children.map((node) => node.subtree));
  const beforeSubtree = combine(beforeNodes.map((node) => node.subtree));
  const unassignedValue = { ...unassigned, byReason: {
    missing_execution_identity: explicitUnassigned.attempts,
    inventory_limit: inventoryRemainder?.attempts || 0,
  } };
  const knownDirect = combine(nodes.filter((node)=>node.usageState!=='pending_invocation').map((node) => node.direct));
  const conserved = combine([knownDirect,unassigned]);
  const stable = (value) => value == null || typeof value !== 'object' ? JSON.stringify(value)
    : Array.isArray(value) ? `[${value.map(stable).join(',')}]`
      : `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  const fields = Object.fromEntries(TOKENS.map((field) => {
    const expectedCoverage = scopeTotals?.coverage?.[field] ?? scopeTotals?.tokens?.coverage?.[field] ?? null;
    const actualCoverage = conserved.coverage?.[field] ?? null;
    const matches = conserved[field] === scopeTotals?.[field]
      && conserved.known_subtotals?.[field] === scopeTotals?.known_subtotals?.[field]
      && conserved.missing_counts?.[field] === scopeTotals?.missing_counts?.[field]
      && stable(actualCoverage) === stable(expectedCoverage);
    return [field,matches];
  }));
  const moneyConserved = stable(conserved.money_by_currency) === stable(scopeTotals?.money_by_currency)
    && stable(conserved.basis_counts) === stable(scopeTotals?.basis_counts)
    && conserved.known_estimate_decimal === scopeTotals?.known_estimate_decimal;
  const conservation = { attempts: conserved.attempts === scopeTotals?.attempts, fields, money: moneyConserved,
    all: conserved.attempts === scopeTotals?.attempts && Object.values(fields).every(Boolean) && moneyConserved };
  return { version: 1, totals: scopeTotals, unassigned: unassignedValue,
    coverage: { conflictingParents: nodes.filter((node) => node.parentEvidence === 'conflict').length, cycles: cycleCount,
      depthLimit: depthCount, unassignedAttempts: unassigned?.attempts || 0,
      omittedExecutions: Math.max(0,allKnownExecutionCount-new Set(selectedRows.map((row)=>row.execution_key)).size),
      conservation },
    nodes: selectedPage, page: { parentKey: page.parentKey, limit: page.limit, nextCursor: remainderNodes.length ? selectedPage.at(-1)?.executionKey || null : null,
      hasMore: remainderNodes.length > 0, totalNodes: children.length,
      before: { nodeCount: beforeNodes.length, subtree: beforeSubtree } },
    remainder: { nodeCount: remainderNodes.length, subtree: combine(remainderNodes.map((node) => node.subtree)) },
    childPopulation: { nodeCount: children.length, subtree: childPopulationSubtree },
    snapshot: { ...snapshot, hierarchyVersion: 1 } };
}

module.exports = { executionProjection, combine };

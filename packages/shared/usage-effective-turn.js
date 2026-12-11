'use strict';

const OWNERS = new Set(['ctm', 'memda']);
const ID = /^[A-Za-z0-9._:@/+-]{1,512}$/;
const { effectiveTaskHeadCtes } = require('./usage-effective-task-head');

function requireId(value, label) {
  if (typeof value !== 'string' || !ID.test(value)) throw new TypeError(`invalid ${label}`);
  return value;
}

function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? UNION ALL SELECT 1 FROM temp.sqlite_master WHERE type='table' AND name=? LIMIT 1").get(name, name));
}

function materializeEffectiveTurnSelection(db, { owner = 'ctm', sessionId, conversationEpoch, grouping = 'heuristics', conversationDb = null } = {}) {
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') throw new TypeError('db is required');
  if (!OWNERS.has(owner)) throw new TypeError('invalid owner');
  requireId(sessionId, 'sessionId');
  requireId(conversationEpoch, 'conversationEpoch');
  if (!['heuristics', 'jev'].includes(grouping)) throw new TypeError('invalid grouping');
  if (!db.prepare("SELECT 1 FROM temp.sqlite_master WHERE type='table' AND name='usage_canonical_sel'").get()) {
    throw new TypeError('temp.usage_canonical_sel is required');
  }
  const selectedColumns = new Set(db.prepare('PRAGMA temp.table_info(usage_canonical_sel)').all().map((column) => column.name));
  const selectedInvocationId = selectedColumns.has('invocation_id') ? 's.invocation_id' : 'NULL';
  const selectedMetadata = selectedColumns.has('accounting_metadata_json') ? 's.accounting_metadata_json' : 'NULL';

  const attributions = hasTable(db, 'usage_turn_attributions');
  const tasks = hasTable(db, 'usage_turn_tasks');
  const attributionCtes = attributions ? `
    invocation_history AS (
      SELECT current.*,json_extract(CASE WHEN json_valid(current.accounting_metadata_json) THEN current.accounting_metadata_json END,'$.worker_session_id') worker_session_id,
        json_extract(CASE WHEN json_valid(current.accounting_metadata_json) THEN current.accounting_metadata_json END,'$.worker_generation') worker_generation
      FROM (
        SELECT i.*,ROW_NUMBER() OVER(PARTITION BY i.owner,i.source,i.source_record_id
          ORDER BY COALESCE(i.source_revision,i.revision) DESC,i.revision DESC,i.observation_id DESC) invocation_rn
        FROM usage_observations i WHERE i.owner=@owner AND i.observation_type='agent_invocation'
          AND i.source IN ('claude_transcript','codex_rollout','ctm-delegations')
      ) current WHERE current.invocation_rn=1 AND COALESCE(current.correction,0)=0
        AND COALESCE(current.event_kind,'source_usage')='source_usage'
        AND COALESCE(current.status,'') NOT IN ('revoked','conflict','cancelled','rejected')
        AND NOT EXISTS (SELECT 1 FROM usage_source_record_purge_fences f WHERE f.owner=current.owner AND f.session_id=current.session_id
          AND f.source=current.source AND f.source_record_id=current.source_record_id
          AND (f.content_generation IS NULL OR current.content_generation IS NULL OR f.content_generation>=current.content_generation))
        AND NOT EXISTS (SELECT 1 FROM usage_purge_fences f WHERE f.owner=current.owner AND f.session_id=current.session_id
          AND f.prompt_id IN (COALESCE(current.origin_prompt_id,''),'*')
          AND (f.content_generation IS NULL OR current.content_generation IS NULL OR f.content_generation>=current.content_generation))
    ),
    invocation_edges(invocation_id,caller_session_id,worker_session_id,worker_generation,worker_run_id,parent_run_id) AS (
      SELECT invocation_id,MIN(session_id),MIN(worker_session_id),MIN(worker_generation),MIN(agent_run_id),MIN(parent_agent_run_id)
      FROM invocation_history WHERE invocation_rn=1 AND invocation_id IS NOT NULL AND session_id IS NOT NULL AND worker_session_id IS NOT NULL
      GROUP BY invocation_id
      HAVING COUNT(DISTINCT json_array(session_id,worker_session_id,worker_generation,agent_run_id,parent_agent_run_id))=1
    ),
    admitted_sessions(session_id,depth,path) AS (
      SELECT @sessionId,0,'|'||@sessionId||'|' WHERE @sessionId IS NOT NULL
      UNION ALL SELECT e.worker_session_id,s.depth+1,s.path||e.worker_session_id||'|'
      FROM invocation_edges e JOIN admitted_sessions s ON s.session_id=e.caller_session_id
      WHERE s.depth<8 AND instr(s.path,'|'||e.worker_session_id||'|')=0
    ),
    admitted_invocations(invocation_id,worker_session_id,worker_generation) AS (
      SELECT DISTINCT e.invocation_id,e.worker_session_id,e.worker_generation FROM invocation_edges e
      JOIN admitted_sessions s ON s.session_id=e.caller_session_id
    ),
    physical_latest AS (
      SELECT s.sel_rowid,a.turn_id,a.prompt_stable_key,a.proof_kind,a.source_revision,a.content_generation,a.session_id,a.target_session_id,
        a.invocation_id,a.invocation_generation,a.conversation_epoch,a.state
      FROM sel s JOIN usage_turn_attributions a ON a.owner=@owner AND a.source=s.source AND a.source_record_id=s.source_record_id
       AND a.target_session_id=@sessionId
       AND a.attribution_revision=(SELECT MAX(x.attribution_revision) FROM usage_turn_attributions x
         WHERE x.owner=a.owner AND x.source=a.source AND x.source_record_id=a.source_record_id AND x.target_session_id=a.target_session_id)
      WHERE s.source!='usage_canonical'
    ),
    expanded_members AS (
      SELECT s.sel_rowid,CAST(j.value AS TEXT) observation_id
      FROM sel s JOIN json_each(CASE WHEN json_valid(s.canonical_member_observation_ids_json)
        AND length(s.canonical_member_observation_ids_json)<=16384
        AND json_type(s.canonical_member_observation_ids_json)='array'
        AND json_array_length(s.canonical_member_observation_ids_json) BETWEEN 1 AND 32
        THEN s.canonical_member_observation_ids_json ELSE '[]' END) j
      WHERE s.source='usage_canonical'
    ),
    member_latest AS (
      SELECT m.sel_rowid,a.turn_id,a.prompt_stable_key,a.proof_kind,a.source_revision,a.content_generation,a.session_id,a.target_session_id,
        a.invocation_id,a.invocation_generation,a.conversation_epoch,a.state
      FROM expanded_members m
      JOIN usage_observations o ON o.owner=@owner AND o.observation_id=m.observation_id AND o.source!='usage_canonical'
      JOIN usage_turn_attributions a ON a.owner=o.owner AND a.source=o.source AND a.source_record_id=o.source_record_id
       AND a.target_session_id=@sessionId
       AND a.attribution_revision=(SELECT MAX(x.attribution_revision) FROM usage_turn_attributions x
         WHERE x.owner=a.owner AND x.source=a.source AND x.source_record_id=a.source_record_id AND x.target_session_id=a.target_session_id)
      WHERE o.observation_type='attempt' AND o.source IN ('claude_transcript','codex_rollout')
       AND COALESCE(o.correction,0)=0 AND COALESCE(o.event_kind,'source_usage')='source_usage'
       AND COALESCE(CASE WHEN json_valid(o.accounting_metadata_json) THEN json_extract(o.accounting_metadata_json,'$.canonical_duplicate') END,0)=0
       AND COALESCE(o.source_revision,o.revision)=a.source_revision AND o.content_generation IS a.content_generation
       AND o.session_id=a.session_id AND a.target_session_id=@sessionId AND a.conversation_epoch=@conversationEpoch AND a.state='resolved'
       AND (a.session_id=@sessionId OR (a.proof_kind='spawn_chain' AND o.session_id IN (SELECT session_id FROM admitted_sessions)
         AND o.invocation_id IS a.invocation_id
         AND CAST(json_extract(CASE WHEN json_valid(o.accounting_metadata_json) THEN o.accounting_metadata_json END,'$.worker_generation') AS INTEGER) IS a.invocation_generation
         AND EXISTS (SELECT 1 FROM admitted_invocations admitted WHERE admitted.invocation_id=a.invocation_id
           AND admitted.worker_session_id=o.session_id AND admitted.worker_generation=a.invocation_generation)))
       AND o.observation_id=(SELECT x.observation_id FROM usage_observations x
        WHERE x.owner=o.owner AND x.source=o.source AND x.source_record_id=o.source_record_id
         AND x.observation_type='attempt' AND x.source IN ('claude_transcript','codex_rollout')
         AND COALESCE(x.correction,0)=0 AND COALESCE(x.event_kind,'source_usage')='source_usage'
         AND COALESCE(CASE WHEN json_valid(x.accounting_metadata_json) THEN json_extract(x.accounting_metadata_json,'$.canonical_duplicate') END,0)=0
        ORDER BY COALESCE(x.source_revision,x.revision) DESC,x.revision DESC,x.observation_id DESC LIMIT 1)
    ),
    valid_proofs AS (
      SELECT p.sel_rowid,p.turn_id,p.prompt_stable_key,p.proof_kind FROM physical_latest p JOIN sel s USING(sel_rowid)
      WHERE p.state='resolved' AND p.source_revision=COALESCE(s.source_revision,s.revision)
       AND p.content_generation IS s.content_generation AND p.session_id=s.session_id
       AND p.target_session_id=@sessionId AND p.conversation_epoch=@conversationEpoch
       AND (p.session_id=@sessionId OR (p.proof_kind='spawn_chain' AND s.session_id IN (SELECT session_id FROM admitted_sessions)
         AND ${selectedInvocationId} IS p.invocation_id
         AND CAST(json_extract(CASE WHEN json_valid(${selectedMetadata}) THEN ${selectedMetadata} END,'$.worker_generation') AS INTEGER) IS p.invocation_generation
         AND EXISTS (SELECT 1 FROM admitted_invocations admitted WHERE admitted.invocation_id=p.invocation_id
           AND admitted.worker_session_id=s.session_id AND admitted.worker_generation=p.invocation_generation)))
      UNION ALL
      SELECT sel_rowid,turn_id,prompt_stable_key,proof_kind FROM member_latest
    ),
    proof_summary AS (
      SELECT s.sel_rowid,COUNT(DISTINCT p.turn_id) turn_count,
       COUNT(DISTINCT p.prompt_stable_key)+MAX(p.turn_id IS NOT NULL AND p.prompt_stable_key IS NULL) stable_count,
       MIN(p.turn_id) turn_id,MIN(p.prompt_stable_key) prompt_stable_key,COUNT(p.turn_id) proof_count,
       MIN(p.proof_kind) proof_kind
      FROM sel s LEFT JOIN valid_proofs p USING(sel_rowid) GROUP BY s.sel_rowid
    )` : `
    proof_summary AS (SELECT sel_rowid,0 turn_count,0 stable_count,NULL turn_id,NULL prompt_stable_key,0 proof_count,NULL proof_kind FROM sel)`;

  const headCtes = tasks ? `,
    chosen AS (
      SELECT s.*,p.turn_count,p.stable_count,p.turn_id proven_turn_id,p.prompt_stable_key proven_stable_key,p.proof_count,p.proof_kind,
       t.turn_kind,t.rule_task_turn_id,t.judge_task_turn_id,t.user_task_turn_id
      FROM sel s JOIN proof_summary p USING(sel_rowid)
      LEFT JOIN usage_turn_tasks t ON t.owner=@owner AND t.session_id=@sessionId AND t.turn_id=p.turn_id AND t.conversation_epoch=@conversationEpoch
    ),${effectiveTaskHeadCtes({ rootsSql: `SELECT DISTINCT proven_turn_id AS turn_id FROM chosen WHERE turn_count=1 AND stable_count=1 AND turn_kind='human'` })},
    heads AS (
      SELECT c.*,CASE WHEN c.turn_kind IN ('clear','compaction') THEN 'session_commands'
        ELSE COALESCE(res.effective_task_id,c.proven_turn_id) END effective_task_id
      FROM chosen c LEFT JOIN task_head_resolution res ON res.root_turn_id=c.proven_turn_id
    )` : `,
    heads AS (SELECT s.*,p.turn_count,p.stable_count,p.turn_id proven_turn_id,p.prompt_stable_key proven_stable_key,p.proof_count,p.proof_kind,
      NULL turn_kind,NULL rule_task_turn_id,NULL judge_task_turn_id,NULL user_task_turn_id,p.turn_id effective_task_id
      FROM sel s JOIN proof_summary p USING(sel_rowid))`;

  const sql = `WITH RECURSIVE sel AS (SELECT rowid sel_rowid,* FROM temp.usage_canonical_sel),
    ${attributionCtes}${headCtes}
    SELECT s.*,
      CASE WHEN h.turn_count=1 AND h.stable_count=1 THEN h.proven_turn_id END effective_turn_id,
      CASE WHEN h.turn_count=1 AND h.stable_count=1 THEN h.proven_stable_key END effective_prompt_stable_key,
      CASE WHEN h.turn_count!=1 OR h.stable_count!=1 THEN 'unknown'
       WHEN h.turn_kind IN ('clear','compaction') THEN 'session_commands' ELSE COALESCE(h.effective_task_id,h.proven_turn_id) END effective_task_id,
      CASE WHEN h.turn_count!=1 OR h.stable_count!=1 THEN 'no_turn_link'
       WHEN h.turn_kind IN ('clear','compaction') THEN 'session_commands' ELSE 'task' END turn_bucket,
      CASE WHEN h.turn_count!=1 OR h.stable_count!=1 THEN 'none'
       WHEN s.source='usage_canonical' THEN 'canonical_members' ELSE COALESCE(h.proof_kind,'none') END attribution_proof_kind
    FROM temp.usage_canonical_sel s JOIN heads h ON h.sel_rowid=s.rowid`;
  db.exec('DROP TABLE IF EXISTS temp.usage_effective_turn_sel');
  db.prepare(`CREATE TEMP TABLE usage_effective_turn_sel AS ${sql}`).run({ owner, sessionId, conversationEpoch, grouping });
  if (conversationDb) invalidateInvisibleTurnProofs(db,conversationDb,sessionId);
  return 'temp.usage_effective_turn_sel';
}

function invalidateInvisibleTurnProofs(db,conversationDb,sessionId) {
  const table=(name)=>!!conversationDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  for(const required of ['conversation_turn_index_v2','conversation_text_items_v2','conversation_item_placement_v2']){
    if(!table(required)){
      db.prepare(`UPDATE temp.usage_effective_turn_sel SET effective_turn_id=NULL,effective_prompt_stable_key=NULL,
        effective_task_id='unknown',turn_bucket='no_turn_link',attribution_proof_kind='none' WHERE effective_turn_id IS NOT NULL`).run();
      return;
    }
  }
  const rows=db.prepare(`SELECT rowid row_id,effective_turn_id,effective_prompt_stable_key,turn_bucket
    FROM temp.usage_effective_turn_sel WHERE effective_turn_id IS NOT NULL`).all();
  if(!rows.length)return;
  const visiblePrompts=new Set();
  const promptRows=rows.filter((row)=>row.effective_prompt_stable_key!=null);
  for(let offset=0;offset<promptRows.length;offset+=200){
    const batch=promptRows.slice(offset,offset+200);
    const pairs=batch.map(()=>'(t.turn_id=? AND t.prompt_stable_key=?)').join(' OR ');
    const values=batch.flatMap((row)=>[row.effective_turn_id,row.effective_prompt_stable_key]);
    const matches=conversationDb.prepare(`SELECT t.turn_id,t.prompt_stable_key FROM conversation_turn_index_v2 t
      JOIN conversation_text_items_v2 i ON i.session_id=t.session_id AND i.turn_id=t.turn_id AND i.stable_key=t.prompt_stable_key
      JOIN conversation_item_placement_v2 p ON p.session_id=i.session_id AND p.stable_key=i.stable_key
      WHERE t.session_id=? AND t.kind='human' AND i.kind='user_prompt' AND i.provenance='human' AND p.visible=1
        AND (${pairs})`).all(sessionId,...values);
    for(const row of matches)visiblePrompts.add(`${row.turn_id}\u0000${row.prompt_stable_key}`);
  }
  const commandIds=[...new Set(rows.filter((row)=>row.effective_prompt_stable_key==null&&row.turn_bucket==='session_commands')
    .map((row)=>row.effective_turn_id))];
  const visibleCommands=new Set();
  for(let offset=0;offset<commandIds.length;offset+=400){
    const batch=commandIds.slice(offset,offset+400);const marks=batch.map(()=>'?').join(',');
    const matches=conversationDb.prepare(`SELECT turn_id FROM conversation_turn_index_v2 WHERE session_id=?
      AND kind IN ('clear','compaction') AND turn_id IN (${marks})`).all(sessionId,...batch);
    for(const row of matches)visibleCommands.add(row.turn_id);
  }
  const invalidate=db.prepare(`UPDATE temp.usage_effective_turn_sel SET effective_turn_id=NULL,effective_prompt_stable_key=NULL,
    effective_task_id='unknown',turn_bucket='no_turn_link',attribution_proof_kind='none' WHERE rowid=?`);
  for(const row of rows){
    const visible=row.effective_prompt_stable_key!=null
      ? visiblePrompts.has(`${row.effective_turn_id}\u0000${row.effective_prompt_stable_key}`)
      : row.turn_bucket==='session_commands'&&visibleCommands.has(row.effective_turn_id);
    if(!visible)invalidate.run(row.row_id);
  }
}

module.exports = { materializeEffectiveTurnSelection, invalidateInvisibleTurnProofs };

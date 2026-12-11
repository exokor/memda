'use strict';

// The stored direct choice is deliberately kept separate from the resolved
// head. Every read surface consumes this same SQL contract so a nudge through
// a moved task head cannot make canonical totals, membership and display drift.
const MAX_HOPS = 64;

function effectiveTaskHeadCtes({ rootsSql, rootsJoin = '', ownerParam = '@owner', sessionParam = '@sessionId', epochParam = '@conversationEpoch', groupingParam = '@grouping' } = {}) {
  if (typeof rootsSql !== 'string' || !rootsSql.trim()) throw new TypeError('rootsSql is required');
  return `
    task_head_rows AS (
      SELECT t.turn_id,t.position_key,t.rule_source,t.decided_at_ms,
        CASE WHEN t.user_task_turn_id IS NOT NULL OR (${groupingParam}='jev' AND t.judge_task_turn_id IS NOT NULL) OR t.rule_task_turn_id IS NOT NULL THEN 1 ELSE 0 END has_reference,
        CASE
          WHEN t.user_task_turn_id IS NOT NULL THEN CASE WHEN u.turn_id IS NOT NULL THEN t.user_task_turn_id ELSE NULL END
          WHEN ${groupingParam}='jev' AND t.judge_task_turn_id IS NOT NULL THEN CASE WHEN j.turn_id IS NOT NULL THEN t.judge_task_turn_id ELSE NULL END
          WHEN t.rule_task_turn_id IS NOT NULL THEN CASE WHEN r.turn_id IS NOT NULL THEN t.rule_task_turn_id ELSE NULL END
          ELSE NULL
        END chosen_head_id,
        CASE
          WHEN t.user_task_turn_id IS NOT NULL THEN 'user'
          WHEN ${groupingParam}='jev' AND t.judge_task_turn_id IS NOT NULL THEN 'jev'
          WHEN t.rule_task_turn_id IS NOT NULL THEN 'rule'
          ELSE 'pending'
        END chosen_source
      FROM usage_turn_tasks t
      LEFT JOIN usage_turn_tasks u ON u.owner=t.owner AND u.session_id=t.session_id AND u.conversation_epoch=t.conversation_epoch
        AND u.turn_id=t.user_task_turn_id AND u.turn_kind='human'
        AND (u.position_key COLLATE BINARY < t.position_key COLLATE BINARY OR
          (u.position_key COLLATE BINARY=t.position_key COLLATE BINARY AND u.turn_id COLLATE BINARY<=t.turn_id COLLATE BINARY))
      LEFT JOIN usage_turn_tasks j ON j.owner=t.owner AND j.session_id=t.session_id AND j.conversation_epoch=t.conversation_epoch
        AND j.turn_id=t.judge_task_turn_id AND j.turn_kind='human'
        AND (j.position_key COLLATE BINARY < t.position_key COLLATE BINARY OR
          (j.position_key COLLATE BINARY=t.position_key COLLATE BINARY AND j.turn_id COLLATE BINARY<=t.turn_id COLLATE BINARY))
      LEFT JOIN usage_turn_tasks r ON r.owner=t.owner AND r.session_id=t.session_id AND r.conversation_epoch=t.conversation_epoch
        AND r.turn_id=t.rule_task_turn_id AND r.turn_kind='human'
        AND (r.position_key COLLATE BINARY < t.position_key COLLATE BINARY OR
          (r.position_key COLLATE BINARY=t.position_key COLLATE BINARY AND r.turn_id COLLATE BINARY<=t.turn_id COLLATE BINARY))
      WHERE t.owner=${ownerParam} AND t.session_id=${sessionParam} AND t.conversation_epoch=${epochParam} AND t.turn_kind='human'
    ),
    task_head_roots AS (${rootsSql}),
    task_head_walk(root_turn_id,cursor_turn_id,path,depth,pending,decision_source) AS (
      SELECT root.turn_id,COALESCE(root.chosen_head_id,root.turn_id),
        '|'||root.turn_id||'|'||COALESCE(root.chosen_head_id,root.turn_id)||'|',
        CASE WHEN root.chosen_head_id IS NULL THEN 0 ELSE 1 END,
        CASE WHEN root.chosen_head_id IS NULL OR (${groupingParam}='jev' AND first.chosen_source='rule' AND first.rule_source='own' AND first.decided_at_ms IS NULL) THEN 1 ELSE 0 END,
        root.chosen_source
      FROM task_head_roots roots ${rootsJoin}
      JOIN task_head_rows root ON root.turn_id=roots.turn_id
      LEFT JOIN task_head_rows first ON first.turn_id=COALESCE(root.chosen_head_id,root.turn_id)
      UNION ALL
      SELECT walk.root_turn_id,current.chosen_head_id,walk.path||current.chosen_head_id||'|',walk.depth+1,
        CASE WHEN walk.pending=1 OR (${groupingParam}='jev' AND next.chosen_source='rule' AND next.rule_source='own' AND next.decided_at_ms IS NULL) THEN 1 ELSE 0 END,
        walk.decision_source
      FROM task_head_walk walk
      JOIN task_head_rows current ON current.turn_id=walk.cursor_turn_id
      JOIN task_head_rows next ON next.turn_id=current.chosen_head_id
      WHERE current.chosen_head_id IS NOT NULL AND walk.depth<${MAX_HOPS}
        AND instr(walk.path,'|'||current.chosen_head_id||'|')=0
    ),
    task_head_resolution AS (
      SELECT walk.root_turn_id,
        CASE WHEN current.chosen_head_id IS NULL AND current.has_reference=1 THEN walk.root_turn_id
             WHEN walk.depth>=${MAX_HOPS} AND current.chosen_head_id IS NOT NULL AND current.chosen_head_id<>current.turn_id THEN walk.root_turn_id
             WHEN current.chosen_head_id IS NOT NULL AND current.chosen_head_id<>current.turn_id AND instr(walk.path,'|'||current.chosen_head_id||'|')>0 THEN walk.root_turn_id
             ELSE walk.cursor_turn_id END effective_task_id,
        CASE WHEN current.chosen_head_id IS NULL AND current.has_reference=1 THEN 1
             WHEN walk.depth>=${MAX_HOPS} AND current.chosen_head_id IS NOT NULL AND current.chosen_head_id<>current.turn_id THEN 1
             WHEN current.chosen_head_id IS NOT NULL AND current.chosen_head_id<>current.turn_id AND instr(walk.path,'|'||current.chosen_head_id||'|')>0 THEN 1
             ELSE walk.pending END pending,
        CASE WHEN current.chosen_head_id IS NULL AND current.has_reference=1 THEN 1
             WHEN walk.depth>=${MAX_HOPS} AND current.chosen_head_id IS NOT NULL AND current.chosen_head_id<>current.turn_id THEN 1
             WHEN current.chosen_head_id IS NOT NULL AND current.chosen_head_id<>current.turn_id AND instr(walk.path,'|'||current.chosen_head_id||'|')>0 THEN 1
             ELSE 0 END invalid,
        walk.decision_source
      FROM task_head_walk walk JOIN task_head_rows current ON current.turn_id=walk.cursor_turn_id
      WHERE current.chosen_head_id IS NULL OR current.chosen_head_id=current.turn_id
        OR walk.depth>=${MAX_HOPS} OR instr(walk.path,'|'||current.chosen_head_id||'|')>0
    )`;
}

function readEffectiveTaskHeadMap(db, { owner = 'ctm', sessionId, conversationEpoch, grouping = 'heuristics', turnIds = [] } = {}) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError('db is required');
  if (!Array.isArray(turnIds) || turnIds.length > 5000) throw new TypeError('invalid turnIds');
  if (!['ctm', 'memda'].includes(owner) || typeof sessionId !== 'string' || !sessionId || typeof conversationEpoch !== 'string' || !conversationEpoch || !['heuristics', 'jev'].includes(grouping)) throw new TypeError('invalid task head map request');
  const unique = [...new Set(turnIds.filter((id) => typeof id === 'string' && id))];
  if (!unique.length) return new Map();
  const sql = `WITH RECURSIVE ${effectiveTaskHeadCtes({ rootsSql: `SELECT CAST(value AS TEXT) turn_id FROM json_each(@turnIdsJson)` })}
    SELECT root_turn_id,effective_task_id,pending,invalid,decision_source FROM task_head_resolution`;
  const rows = db.prepare(sql).all({ owner, sessionId, conversationEpoch, grouping, turnIdsJson: JSON.stringify(unique) });
  return new Map(rows.map((row) => [row.root_turn_id, {
    taskTurnId: row.effective_task_id,
    decisionSource: row.decision_source,
    status: row.pending ? 'undecided' : 'decided',
    actionable: !row.invalid,
    pending: !!row.pending,
    invalid: !!row.invalid,
  }]));
}

module.exports = { MAX_HOPS, effectiveTaskHeadCtes, readEffectiveTaskHeadMap };

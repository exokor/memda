'use strict';

async function getSessionMessageRowsDensity(pool, [sessionId]) {
  const id = String(sessionId || '');
  if (!id) {
    return { checked: true, rowCount: 0, minIndex: null, maxIndex: null, dense: true, nonDense: false };
  }
  const canonical = await pool.query(
    `SELECT COUNT(*)::int AS row_count,
            MIN(i.item_id)::int AS min_index,
            MAX(i.item_id)::int AS max_index
       FROM ctm.conversation_text_items_v2 i
       JOIN ctm.conversation_item_placement_v2 p
         ON p.session_id = i.session_id AND p.stable_key = i.stable_key
      WHERE i.session_id = $1 AND p.visible = 1`,
    [id],
  );
  const canonicalRow = canonical.rows[0] || {};
  if (Number(canonicalRow.row_count || 0) > 0) {
    return {
      checked: true,
      rowCount: Number(canonicalRow.row_count || 0),
      minIndex: canonicalRow.min_index == null ? null : Number(canonicalRow.min_index),
      maxIndex: canonicalRow.max_index == null ? null : Number(canonicalRow.max_index),
      dense: true,
      nonDense: false,
    };
  }
  const legacy = await pool.query(
    `SELECT COUNT(*)::int AS row_count,
            MIN(message_index)::int AS min_index,
            MAX(message_index)::int AS max_index
       FROM ctm.session_message_rows
      WHERE ctm_session_id = $1`,
    [id],
  );
  const row = legacy.rows[0] || {};
  const rowCount = Number(row.row_count || 0);
  const minIndex = row.min_index == null ? null : Number(row.min_index);
  const maxIndex = row.max_index == null ? null : Number(row.max_index);
  const dense = rowCount === 0 || (minIndex === 0 && maxIndex === rowCount - 1);
  return { checked: true, rowCount, minIndex, maxIndex, dense, nonDense: rowCount > 0 && !dense };
}

function timestampMs(value) {
  if (!value) return 0;
  const raw = String(value).trim();
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)
    ? `${raw.replace(' ', 'T')}Z`
    : raw;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

async function loadRecoverableDeferredQueues(pool) {
  const { rows } = await pool.query(
    `SELECT ctm_session_id, mode, status,
            current_index::int AS current_index,
            idle_timeout_ms::int AS idle_timeout_ms,
            items, created_at, updated_at
       FROM ctm.prompt_queues
      WHERE status = 'done'
      ORDER BY updated_at ASC, ctm_session_id ASC`,
  );
  const candidates = [];
  for (const row of rows) {
    let items = [];
    try { items = Array.isArray(row.items) ? row.items : JSON.parse(row.items || '[]'); }
    catch { items = []; }
    const ids = items
      .filter((item) => item && item.status === 'sent'
        && item.metadata?.origin === 'history_deferred' && String(item.id || ''))
      .map((item) => String(item.id));
    if (!ids.length) continue;
    const present = await pool.query(
      `SELECT turn_id FROM ctm.ctm_runtime_turns
        WHERE ctm_session_id = $1 AND turn_id = ANY($2::text[])`,
      [row.ctm_session_id, ids],
    );
    const known = new Set(present.rows.map((entry) => String(entry.turn_id || '')));
    const recoverableItemIds = ids.filter((turnId) => !known.has(turnId));
    if (!recoverableItemIds.length) continue;
    candidates.push({
      sessionId: row.ctm_session_id,
      mode: row.mode,
      status: row.status,
      currentIndex: Number(row.current_index),
      items,
      idleTimeoutMs: Number(row.idle_timeout_ms),
      createdAt: timestampMs(row.created_at),
      updatedAt: timestampMs(row.updated_at),
      recoverableItemIds,
    });
  }
  return candidates;
}

function createPgSessionRecoveryHandlers({
  approvalDecisionSelect,
  skillExecutionSelect,
  sessionRowStats,
}) {
  const sessionContentRowsAvailable = async (pool, [sessionId]) => {
    const id = String(sessionId || '').trim();
    if (!id) return false;
    return (await sessionRowStats(pool, id)).dense;
  };
  return {
    async getApprovalDecisionsByIds(pool, [ids]) {
      const cleanIds = [...new Set((Array.isArray(ids) ? ids : [])
        .map((value) => Number(value))
        .filter((value) => Number.isSafeInteger(value) && value > 0))].slice(0, 500);
      if (!cleanIds.length) return [];
      const { rows } = await pool.query(
        `SELECT ${approvalDecisionSelect()} FROM ctm.approval_decisions d WHERE d.id = ANY($1::bigint[])`,
        [cleanIds],
      );
      return rows;
    },
    async getSkillExecution(pool, [id]) {
      const { rows } = await pool.query(
        `SELECT ${skillExecutionSelect('e')} FROM memda.skill_executions e WHERE e.id = $1`,
        [id],
      );
      return rows[0] || null;
    },
    async countSessionMessageRows(pool, [sessionId]) {
      return (await sessionRowStats(pool, sessionId)).rowCount;
    },
    sessionContentRowsAvailable,
    async sessionRowsBackfillPending(pool, [sessionId]) {
      const id = String(sessionId || '').trim();
      if (!id) return false;
      if (await sessionContentRowsAvailable(pool, [id])) return false;
      return false;
    },
    getSessionMessageRowsDensity,
    loadRecoverableDeferredQueues,
  };
}

module.exports = {
  createPgSessionRecoveryHandlers,
};

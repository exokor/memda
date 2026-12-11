'use strict';

function tableExists(db, table) {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
  } catch {
    return false;
  }
}

function loadV2FeedbackMessages(db, sourceIds) {
  if (!tableExists(db, 'conversation_text_items_v2')
      || !tableExists(db, 'conversation_item_placement_v2')) return null;
  if (!Array.isArray(sourceIds) || sourceIds.length === 0) return [];
  const ph = sourceIds.map(() => '?').join(',');
  return db.prepare(`
    SELECT CASE WHEN i.kind='user_prompt' THEN 'user' ELSE 'assistant' END AS role,
           i.text AS content,i.created_at_ms
      FROM conversation_text_items_v2 i
      JOIN conversation_item_placement_v2 p
        ON p.session_id=i.session_id AND p.stable_key=i.stable_key
     WHERE i.session_id IN (${ph}) AND p.visible=1
     ORDER BY p.position_key DESC,p.stable_key DESC
     LIMIT 24
  `).all(...sourceIds).reverse().map((row) => ({
    role: row.role,
    content: row.content,
    created_at: new Date(Math.max(0, Number(row.created_at_ms || 0))).toISOString(),
  }));
}

module.exports = { loadV2FeedbackMessages };

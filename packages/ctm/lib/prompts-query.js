'use strict';

function queryPrompts(
  d,
  { folder_id, context_type, search, starred, limit, offset, include_children, lifecycle_status } = {},
) {
  let sql = `SELECT p.*, (SELECT COUNT(*) FROM prompts c WHERE c.parent_id = p.id) as child_count, (SELECT COUNT(*) FROM prompt_usage u WHERE u.prompt_id = p.id) as use_count, (SELECT MAX(v.version) FROM prompt_versions v WHERE v.prompt_id = p.id) as version FROM prompts p WHERE 1=1`;
  const params = [];

  if (!search && !include_children) sql += ' AND p.parent_id IS NULL';
  if (folder_id !== undefined) { sql += ' AND p.folder_id = ?'; params.push(folder_id); }
  if (context_type) { sql += ' AND p.context_type = ?'; params.push(context_type); }
  if (lifecycle_status) {
    sql += ' AND (p.lifecycle_status = ? OR (? = \'draft\' AND p.lifecycle_status IS NULL))';
    params.push(lifecycle_status, lifecycle_status);
  }
  if (starred) sql += ' AND p.starred = 1';
  if (search) {
    sql += ' AND (p.title LIKE ? OR p.content LIKE ? OR p.tags LIKE ?)';
    const q = `%${search}%`;
    params.push(q, q, q);
  }

  sql += ' ORDER BY p.pinned DESC, p.sort_order ASC, p.updated_at DESC';
  if (limit) { sql += ' LIMIT ?'; params.push(limit); }
  if (offset) { sql += ' OFFSET ?'; params.push(offset); }
  return d.prepare(sql).all(...params);
}

module.exports = { queryPrompts };

'use strict';

// Shared query for /api/prompt-executions, used by BOTH the main-thread handler
// (api-prompts.js handleListExecutions) and the read-pool worker
// (read-pool-worker.js 'listPromptExecutions' op) so the two can never diverge —
// parity by construction. The .all() can return up to 10000 rows each carrying a
// large message_text, which blocks the main event loop on the request path for a
// non-trivial interval; the worker runs the exact same SQL off-thread.
function queryPromptExecutions(conn, opts = {}) {
  const limit = Math.max(1, Math.min(parseInt(opts.limit, 10) || 50, 10000));
  const order = String(opts.order || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const role = opts.role || null;
  const project = opts.project || null;
  const after = opts.after || null;
  let sql = `SELECT
    id, session_id, message_text, message_index, role,
    '[]' AS tool_uses, '[]' AS image_refs,
    project_path, cwd, source, outcome, outcome_notes, executed_at, created_at
    FROM prompt_executions WHERE 1=1`;
  const params = [];
  if (role) { sql += ' AND role = ?'; params.push(role); }
  if (project) { sql += ' AND project_path LIKE ?'; params.push('%' + project + '%'); }
  if (after) { sql += ' AND executed_at > ?'; params.push(after); }
  sql += ` ORDER BY executed_at ${order}, session_id ASC, message_index ASC LIMIT ?`;
  params.push(limit);
  return conn.prepare(sql).all(...params);
}

function queryPromptExecutionPairs(conn, opts = {}) {
  const limit = Math.max(1, Math.min(parseInt(opts.limit, 10) || 100, 500));
  const after = opts.after || null;
  const afterSessionId = opts.afterSessionId || null;
  const parsedAfterMessageIndex = Number(opts.afterMessageIndex);
  const hasCompositeCursor = Boolean(
    after
    && afterSessionId
    && Number.isInteger(parsedAfterMessageIndex)
    && parsedAfterMessageIndex >= 0
  );

  const hasSourceMessageId = conn.prepare('PRAGMA table_info(prompt_executions)').all()
    .some((column) => column.name === 'source_message_id');
  let sql = `
    SELECT
      u.session_id,
      u.message_index,
      ${hasSourceMessageId ? 'u.source_message_id' : "''"} AS source_message_id,
      u.message_text AS prompt,
      a.message_text AS response,
      u.executed_at,
      u.project_path,
      '[]' AS tool_uses
    FROM prompt_executions AS u
    JOIN prompt_executions AS a
      ON a.session_id = u.session_id
     AND a.message_index = u.message_index + 1
     AND a.role = 'assistant'
    WHERE u.role = 'user'
      AND u.executed_at IS NOT NULL
      AND u.executed_at <> ''
      AND length(u.message_text) >= 20
      AND length(a.message_text) >= 20
  `;
  const params = [];
  if (hasCompositeCursor) {
    sql += ' AND (u.executed_at, u.session_id, u.message_index) > (?, ?, ?)';
    params.push(after, afterSessionId, parsedAfterMessageIndex);
  } else if (after) {
    sql += ' AND u.executed_at > ?';
    params.push(after);
  }
  if (opts.singleTurnOnly === true || opts.singleTurnOnly === '1') {
    sql += ` AND (
      SELECT COUNT(*)
      FROM prompt_executions AS session_user
      WHERE session_user.session_id = u.session_id
        AND session_user.role = 'user'
    ) = 1`;
  }
  sql += `
    ORDER BY u.executed_at ASC, u.session_id ASC, u.message_index ASC
    LIMIT ?
  `;
  params.push(limit + 1);

  const pairs = [];
  let hasMore = false;
  for (const row of conn.prepare(sql).iterate(...params)) {
    if (pairs.length >= limit) {
      hasMore = true;
      break;
    }
    pairs.push({
      session_id: row.session_id,
      source_message_id: row.source_message_id || '',
      prompt: row.prompt,
      response: row.response,
      executed_at: row.executed_at,
      project_path: row.project_path,
      tool_uses: row.tool_uses,
      _messageIndex: Number(row.message_index),
    });
  }

  const last = pairs[pairs.length - 1] || null;
  const nextCursor = last ? {
    executedAt: last.executed_at,
    sessionId: last.session_id,
    messageIndex: last._messageIndex,
  } : null;
  for (const pair of pairs) delete pair._messageIndex;
  return { pairs, nextCursor, hasMore };
}

function queryPromptExecutionSessions(conn, opts = {}) {
  const limit = Math.max(1, Math.min(parseInt(opts.limit, 10) || 3, 10));
  const maxMessages = Math.max(4, Math.min(parseInt(opts.maxMessages, 10) || 12, 100));
  const maxMessageChars = Math.max(1, Math.min(
    parseInt(opts.maxMessageChars, 10) || 32768,
    65536,
  ));
  const after = opts.after || null;
  const afterStartedAt = opts.afterStartedAt || null;
  const afterSessionId = opts.afterSessionId || null;
  const hasPageCursor = Boolean(afterStartedAt && afterSessionId);

  let candidateSql = `
    SELECT session_id, MIN(executed_at) AS started_at
    FROM prompt_executions
    WHERE executed_at IS NOT NULL AND executed_at <> ''
  `;
  const candidateParams = [];
  if (after) {
    candidateSql += ' AND executed_at > ?';
    candidateParams.push(after);
  }
  candidateSql += `
    GROUP BY session_id
    HAVING SUM(CASE WHEN role = 'user' THEN 1 ELSE 0 END) >= 2
  `;
  if (hasPageCursor) {
    candidateSql += ' AND (MIN(executed_at), session_id) > (?, ?)';
    candidateParams.push(afterStartedAt, afterSessionId);
  }
  candidateSql += ' ORDER BY started_at ASC, session_id ASC LIMIT ?';
  candidateParams.push(limit + 1);

  const candidateRows = conn.prepare(candidateSql).all(...candidateParams);
  const hasMore = candidateRows.length > limit;
  const selected = candidateRows.slice(0, limit);
  const messagesSql = `
    SELECT session_id, substr(message_text, 1, ?) AS message_text,
           message_index, role, '[]' AS tool_uses, executed_at
    FROM prompt_executions
    WHERE session_id = ?
      ${after ? 'AND executed_at > ?' : ''}
    ORDER BY message_index ASC
    LIMIT ?
  `;
  const messagesStatement = conn.prepare(messagesSql);
  const sessions = selected.map(candidate => ({
    session_id: candidate.session_id,
    started_at: candidate.started_at,
    messages: messagesStatement.all(
      ...[maxMessageChars, candidate.session_id, ...(after ? [after] : []), maxMessages],
    ),
  }));
  const last = selected[selected.length - 1] || null;
  return {
    sessions,
    nextCursor: last ? { startedAt: last.started_at, sessionId: last.session_id } : null,
    hasMore,
  };
}

module.exports = {
  queryPromptExecutionPairs,
  queryPromptExecutionSessions,
  queryPromptExecutions,
};
